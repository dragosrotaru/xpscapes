import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { checkpointMoves, folderName } from '@xpscapes/protocol/scope'
import { VaultHttpError } from '../../../lib/security.ts'
import { ensurePrivateDir, safeVaultJoin, writePrivateJsonAtomic } from '../../../lib/store.ts'

export type StoredCheckpoint = {
  readonly project: string
  readonly branch: string
  readonly policy: string
  readonly id: string
  readonly sequence: number
  /** The ID of the change of owners that made the policy of this release, or null under the first policy. */
  readonly rotation: string | null
  /** The grant ID of the segment covering this release, or null on a plain place. */
  readonly segment: string | null
  readonly manifest: string
  readonly updatedAt: string
}

export type CheckpointListing = StoredCheckpoint

const CHECKPOINT_KEYS = [
  'project',
  'branch',
  'policy',
  'id',
  'sequence',
  'rotation',
  'segment',
  'manifest',
  'updatedAt',
] as const
const POLICY_RE = /^policy1:[0-9a-f]{64}$/
const STATEMENT_RE = /^stmt1:[0-9a-f]{64}$/
const MANIFEST_RE = /^sha256:[0-9a-f]{64}$/
const MAX_CHECKPOINT_BYTES = 64 * 1024
const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function safeFolder(id: string): string {
  try {
    return folderName(id)
  } catch (error) {
    throw new VaultHttpError(400, error instanceof Error ? error.message : 'Invalid folder ID.')
  }
}

function parseStrictCheckpoint(raw: unknown, status: number): StoredCheckpoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultHttpError(status, 'Malformed checkpoint: expected a JSON object.')
  }
  const obj = raw as Record<string, unknown>
  for (const required of CHECKPOINT_KEYS) {
    if (!Object.hasOwn(obj, required)) {
      throw new VaultHttpError(status, `Malformed checkpoint: missing required field "${required}".`)
    }
  }
  if (Object.keys(obj).length !== CHECKPOINT_KEYS.length) {
    throw new VaultHttpError(status, 'Malformed checkpoint: unexpected extra fields.')
  }
  const { project, branch, policy, id, sequence, rotation, segment, manifest, updatedAt } = obj
  if (typeof project !== 'string' || !project.trim() || project.length > 512) {
    throw new VaultHttpError(status, 'Malformed checkpoint: project must be a non-empty string.')
  }
  if (typeof branch !== 'string' || !branch.trim() || branch.length > 512) {
    throw new VaultHttpError(status, 'Malformed checkpoint: branch must be a non-empty string.')
  }
  if (typeof policy !== 'string' || !POLICY_RE.test(policy)) {
    throw new VaultHttpError(status, 'Malformed checkpoint: policy must be a valid policy1:<64 hex> ID.')
  }
  if (typeof id !== 'string' || !STATEMENT_RE.test(id)) {
    throw new VaultHttpError(status, 'Malformed checkpoint: id must be a valid stmt1:<64 hex> ID.')
  }
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
    throw new VaultHttpError(status, 'Malformed checkpoint: sequence must be a non-negative safe integer.')
  }
  if (rotation !== null && (typeof rotation !== 'string' || !STATEMENT_RE.test(rotation))) {
    throw new VaultHttpError(status, 'Malformed checkpoint: rotation must be a valid stmt1:<64 hex> ID or null.')
  }
  if (segment !== null && (typeof segment !== 'string' || !STATEMENT_RE.test(segment))) {
    throw new VaultHttpError(status, 'Malformed checkpoint: segment must be a valid stmt1:<64 hex> ID or null.')
  }
  if (typeof manifest !== 'string' || !MANIFEST_RE.test(manifest)) {
    throw new VaultHttpError(status, 'Malformed checkpoint: manifest must be a valid sha256:<64 hex> ID.')
  }
  if (
    typeof updatedAt !== 'string' ||
    !updatedAt.trim() ||
    updatedAt.length > 64 ||
    !Number.isFinite(Date.parse(updatedAt))
  ) {
    throw new VaultHttpError(status, 'Malformed checkpoint: updatedAt must be a valid ISO timestamp string.')
  }
  return { project, branch, policy, id, sequence, rotation, segment, manifest, updatedAt }
}

export class CheckpointsRepo {
  readonly dir: string

  readonly homeDir: string

  constructor(homeDir: string) {
    this.homeDir = homeDir
    this.dir = join(homeDir, 'releases')
    ensurePrivateDir(this.dir)
  }

  private pathFor(project: string, branch: string): string {
    return safeVaultJoin(this.dir, safeFolder(project), safeFolder(branch), 'checkpoint.json')
  }

  get(project: string, branch: string): StoredCheckpoint | null {
    const filePath = this.pathFor(project, branch)
    let info
    try {
      info = lstatSync(filePath)
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw new VaultHttpError(409, 'Malformed checkpoint file on disk: unreadable file.')
    }
    if (!info.isFile() || info.size > MAX_CHECKPOINT_BYTES) {
      throw new VaultHttpError(409, 'Malformed checkpoint file on disk: invalid file.')
    }
    let raw: unknown
    try {
      const bytes = readFileSync(filePath)
      if (bytes.byteLength > MAX_CHECKPOINT_BYTES) {
        throw new Error('oversized')
      }
      raw = JSON.parse(EXACT_UTF8.decode(bytes)) as unknown
    } catch {
      throw new VaultHttpError(409, 'Malformed checkpoint file on disk: invalid JSON.')
    }
    const checkpoint = parseStrictCheckpoint(raw, 409)
    if (checkpoint.project !== project || checkpoint.branch !== branch) {
      throw new VaultHttpError(
        409,
        `Checkpoint file mismatch: stored (${checkpoint.project}, ${checkpoint.branch}) differs from requested (${project}, ${branch}).`,
      )
    }
    return checkpoint
  }

  /**
   * Validates the checkpoint move with `checkpointMoves` and Vault's same-segment policy rule,
   * returning a commit thunk so multi-file saves can validate everything before writing.
   */
  prepareSave(project: string, branch: string, checkpoint: StoredCheckpoint): () => void {
    const normalized = parseStrictCheckpoint(checkpoint, 400)
    if (normalized.project !== project || normalized.branch !== branch) {
      throw new VaultHttpError(
        409,
        `Checkpoint mismatch: payload (${normalized.project}, ${normalized.branch}) differs from target (${project}, ${branch}).`,
      )
    }
    const existing = this.get(project, branch)
    if (existing) {
      const refusal = checkpointMoves(
        {
          id: existing.id,
          sequence: existing.sequence,
          rotation: existing.rotation,
          segment: existing.segment,
        },
        {
          id: normalized.id,
          sequence: normalized.sequence,
          rotation: normalized.rotation,
          segment: normalized.segment,
        },
      )
      if (refusal) {
        throw new VaultHttpError(409, refusal)
      }
      if (
        existing.segment === normalized.segment &&
        existing.policy !== normalized.policy &&
        existing.rotation === normalized.rotation
      ) {
        throw new VaultHttpError(409, 'Checkpoint policy changed without an ownership change.')
      }
      if (normalized.sequence === existing.sequence && normalized.manifest !== existing.manifest) {
        throw new VaultHttpError(409, 'Checkpoint conflict refused: same sequence names different release details.')
      }
    }
    const filePath = this.pathFor(project, branch)
    return () => writePrivateJsonAtomic(filePath, normalized)
  }

  /**
   * The shared reader checks the signed path.
   * Uses the shared protocol guard (`checkpointMoves`) and keeps Vault's same-segment policy check.
   */
  save(project: string, branch: string, checkpoint: StoredCheckpoint): void {
    this.prepareSave(project, branch, checkpoint)()
  }

  /** Only the confirmed reset path may move back. Keep the old checkpoint beside its replacement. */
  reset(from: StoredCheckpoint, to: StoredCheckpoint | null) {
    const { project, branch } = from
    const file = this.pathFor(project, branch)
    if (JSON.stringify(this.get(project, branch)) !== JSON.stringify(from) || !lstatSync(file).isFile())
      throw new VaultHttpError(409, 'The checkpoint changed. Review it again.')
    const archive = join(
      this.dir,
      safeFolder(project),
      safeFolder(branch),
      'checkpoint-before-reset-' + randomUUID() + '.json',
    )
    if (to === null) {
      renameSync(file, archive)
      return
    }
    const checked = parseStrictCheckpoint(to, 409)
    if (checked.project !== project || checked.branch !== branch || checked.sequence >= from.sequence)
      throw new VaultHttpError(409, 'A reset must go back to an earlier release on this branch.')
    writePrivateJsonAtomic(archive, from)
    writePrivateJsonAtomic(file, checked)
  }

  list(): CheckpointListing[] {
    if (!existsSync(this.dir)) return []
    const items: CheckpointListing[] = []
    for (const projEntry of readdirSync(this.dir, { withFileTypes: true })) {
      if (!projEntry.isDirectory()) continue
      const encProject = projEntry.name
      const projDir = safeVaultJoin(this.dir, encProject)
      for (const branchEntry of readdirSync(projDir, { withFileTypes: true })) {
        if (!branchEntry.isDirectory()) continue
        const encBranch = branchEntry.name
        const filePath = safeVaultJoin(projDir, encBranch, 'checkpoint.json')
        if (!existsSync(filePath)) continue
        try {
          const info = lstatSync(filePath)
          if (!info.isFile() || info.size > MAX_CHECKPOINT_BYTES) continue
          const bytes = readFileSync(filePath)
          if (bytes.byteLength > MAX_CHECKPOINT_BYTES) continue
          const raw = JSON.parse(EXACT_UTF8.decode(bytes)) as unknown
          const checkpoint = parseStrictCheckpoint(raw, 409)
          if (folderName(checkpoint.project) !== encProject || folderName(checkpoint.branch) !== encBranch) {
            continue
          }
          items.push(checkpoint)
        } catch {
          continue
        }
      }
    }
    return items
  }
}
