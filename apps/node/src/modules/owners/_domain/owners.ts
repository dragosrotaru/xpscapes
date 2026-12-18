import { anchorItems, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import {
  checkRotation,
  decodeResolve,
  decodeRotation,
  followPolicy,
  slotOf,
  MAX_CHANGES,
  MAX_RESOLVE_BYTES,
  MAX_ROTATION_BYTES,
  type PolicyResolve,
  type PolicyRotation,
  type Walk,
} from '@xpscapes/protocol/rotation'
import { decodeBase64Strict, HttpError } from '../../../lib/http.ts'
import { parseWireLog, type WireSignedEntry } from '../../identities/_domain/identity.ts'

export const MAX_OWNERS_FILE_BYTES = 2 * 1024 * 1024
export const MAX_RECORD_BASE64_CHARS = 87_384
export const MAX_OFFERED_LOGS_PER_FILE = 32
export const MAX_STORED_BRANCH_CHANGES = MAX_CHANGES

export type ParsedOwnersFile = {
  readonly recordBase64: string
  readonly recordBytes: Uint8Array<ArrayBuffer>
  readonly parsed: PolicyRotation | PolicyResolve
  readonly offeredLogs: readonly {
    readonly wire: readonly WireSignedEntry[]
    readonly signed: readonly Signed[]
  }[]
}

export type StoredRepoOwners = {
  readonly repo: string
  readonly histories: Record<string, readonly string[]>
}

/**
 * Strictly validates an owners-file JSON payload `{ record, logs }` (exact 2 keys):
 * - `record`: base64 canonical `policy-rotate` or `policy-resolve` (<= 87 384 chars, <= 65 536 decoded bytes)
 * - `logs`: at most 32 wire key logs (1..=128 entries, <= 16 sigs each)
 */
export function parseOwnersFileBody(body: unknown): ParsedOwnersFile {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Expected JSON object { record, logs }.')
  }
  const obj = body as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length !== 2 || !Object.hasOwn(obj, 'record') || !Object.hasOwn(obj, 'logs')) {
    throw new HttpError(400, 'Owners file must contain exactly two fields: "record" and "logs".')
  }
  if (typeof obj.record !== 'string' || !obj.record.length || obj.record.length > MAX_RECORD_BASE64_CHARS) {
    throw new HttpError(
      400,
      `Owners record must be a non-empty base64 string of at most ${MAX_RECORD_BASE64_CHARS} chars.`,
    )
  }
  const recordBytes = decodeBase64Strict(obj.record, Math.max(MAX_ROTATION_BYTES, MAX_RESOLVE_BYTES))
  const recordBase64 = Buffer.from(recordBytes.buffer, recordBytes.byteOffset, recordBytes.byteLength).toString(
    'base64',
  )

  let parsed: PolicyRotation | PolicyResolve
  try {
    parsed = decodeRotation(recordBytes)
  } catch (rotErr) {
    try {
      parsed = decodeResolve(recordBytes)
    } catch {
      throw new HttpError(
        400,
        rotErr instanceof Error
          ? rotErr.message
          : 'The record is neither a valid change of owners nor a resolve record.',
      )
    }
  }

  if (!Array.isArray(obj.logs) || obj.logs.length > MAX_OFFERED_LOGS_PER_FILE) {
    throw new HttpError(400, `Owners file logs must be an array of at most ${MAX_OFFERED_LOGS_PER_FILE} key logs.`)
  }
  const offeredLogs = obj.logs.map((raw) => parseWireLog(raw))
  return { recordBase64, recordBytes, parsed, offeredLogs }
}

// A fresh mirror needs the resolve before the dropped records, then the replacement at that version.
// Sending the replacement alone loses the evidence for an owner's second approval.
export function orderedOwnersRecords(
  changes: ReadonlyMap<string, PolicyRotation>,
  resolves: ReadonlyMap<string, PolicyResolve>,
  encoded: ReadonlyMap<string, string>,
): string[] {
  const dropped = new Set([...resolves.values()].flatMap((r) => r.drop))
  const rows = [
    ...[...resolves].map(([id, r]) => ({ id, version: r.version, order: 0 })),
    ...[...changes].map(([id, r]) => ({ id, version: r.version, order: dropped.has(id) ? 1 : 2 })),
  ]
  return rows.toSorted((a, b) => a.version - b.version || a.order - b.order).map(({ id }) => encoded.get(id)!)
}

/** A conflict has one agreed parent. The report gives its policy without enabling writes. */
export function sharedPolicy(
  walk: Walk,
  changes: ReadonlyMap<string, PolicyRotation>,
  resolves: ReadonlyMap<string, PolicyResolve>,
) {
  if (walk.status !== 'conflict' || !walk.ids.length) return
  const previousOf = (id: string) => (changes.get(id) ?? resolves.get(id))?.previousPolicy
  const id = previousOf(walk.ids[0]!)
  return id && walk.ids.every((rival) => previousOf(rival) === id) ? id : undefined
}

/** Storage of evidence and acceptance of a policy are separate decisions. Only followPolicy selects the path. */
export async function retainedEvidence(
  file: ParsedOwnersFile,
  id: string,
  first: OwnerPolicy,
  walk: Extract<Walk, { status: 'valid' | 'conflict' }>,
  logs: ReadonlyMap<string, LogState>,
  changes: ReadonlyMap<string, PolicyRotation>,
  resolves: ReadonlyMap<string, PolicyResolve>,
  current?: Walk,
) {
  const record = file.parsed
  async function hasApproval(owners: readonly string[]) {
    const slot = await slotOf(record)
    return owners.some((owner) => {
      const log = logs.get(owner)
      return log && anchorItems(log).some((item) => item.id === id && item.slot === slot)
    })
  }
  if (record.kind === 'policy-resolve') {
    // At a conflict the rivals share a policy immediately before the disputed step.
    // Use that policy for evidence only. Git writes remain blocked until the operator chooses.
    async function policyOwners(targetPolicyId: string | undefined) {
      if (!targetPolicyId) return []
      if (targetPolicyId === first.id) return first.owners
      for (const change of changes.values()) {
        if ((await policyId(change.next)) === targetPolicyId) return change.next.owners
      }
      return []
    }
    const active =
      current?.status === 'valid'
        ? (current.steps.at(-1)?.policy.owners ?? [])
        : await policyOwners(current && sharedPolicy(current, changes, resolves))
    const owners = await policyOwners(record.previousPolicy)
    // Only someone who belongs to both policies may add a partial decision. Do not take
    // the new record or the submitted logs into account when finding the current owners.
    const eligible = owners.filter((owner) => active.includes(owner))
    if (eligible.length && (await hasApproval(eligible))) return { status: 'stored' }
    throw new HttpError(
      422,
      'A current owner who also held the earlier policy must approve this decision in their key history.',
    )
  }
  // An explicitly dropped change is required even when it would fail its own checks.
  for (const resolve of resolves.values()) {
    if (resolve.keep === id || resolve.drop.includes(id)) return { status: 'stored' }
  }
  if (walk.status === 'valid' && walk.candidates.some((item) => item.id === id)) {
    const before = walk.steps.at(-1)!
    const approved = await hasApproval(before.policy.owners)
    const check = await checkRotation(file.recordBytes, {
      project: record.project,
      branch: record.branch,
      before,
      logs,
      changes,
      resolves,
    })
    if (check.status === 'cannot-verify') {
      const { status, reason, need } = check
      if (!approved) {
        const message = 'A current owner must approve the proposed change before the node can store it.'
        throw new HttpError(422, message, { status, reason: message, need })
      }
      if (need.length && need.every((item) => item.kind === 'keylog' && item.after !== undefined))
        return { status, reason, need }
      throw new HttpError(422, reason, { status, reason, need })
    }
  }
  throw new HttpError(
    422,
    'The change of owners is no step, no rival and no candidate of this branch, and no stored resolve names it.',
  )
}

/** Find the conflict the operator can answer, including a choice they want to change.
 * A version may have two stops: a conflict between resolves, then one between changes.
 * Keep earlier decisions while testing each stop, as the CLI does for owners follow.
 */
export async function conflictForChoice(
  id: string,
  input: Parameters<typeof followPolicy>[0],
  changes: ReadonlyMap<string, PolicyRotation>,
  resolves: ReadonlyMap<string, PolicyResolve>,
) {
  const versionOf = (pick: string) => changes.get(pick)?.version ?? resolves.get(pick)?.version
  const version = versionOf(id)
  if (version === undefined) return
  const picks = input.follow.filter((pick) => versionOf(pick) === version)
  const follow = input.follow.filter((pick) => versionOf(pick) !== version)
  for (let i = 0; i <= picks.length; i++) {
    const walk = await followPolicy({ ...input, follow })
    if (walk.status !== 'conflict' || walk.version !== version) return
    if (walk.ids.includes(id)) return walk
    const earlier = picks.find((pick) => walk.ids.includes(pick) && !follow.includes(pick))
    if (!earlier) return
    follow.push(earlier)
  }
  return undefined
}
