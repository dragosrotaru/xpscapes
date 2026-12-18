import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { keyLine, verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { policyId, readOwnerPolicy } from '@xpscapes/protocol/policy'
import { decodeRecord } from '@xpscapes/protocol/record'
import {
  encodeRelease,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { MAX_BYTES, pack, unpack } from '@xpscapes/scape-core/package'
import { openRelease } from '@xpscapes/scape-core/proof'
import { readContent } from '@xpscapes/scape-core/scape/content'
import { header } from '@xpscapes/scape-core/scape/header'
import { readSelection } from '@xpscapes/scape-core/selection'
import { resolveHostBinary, resolveSshKeygen } from '../../../lib/host-bins.ts'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SignerAdapter } from '../../../lib/signer.ts'
import { decodeB64, encodeB64, ensurePrivateDir, safeVaultJoin } from '../../../lib/store.ts'
import { decodeWireLog, type WireLogEntry } from '../../identity/_domain/identity.ts'
import type { IdentityService } from '../../identity/_services/identity-service.ts'
import {
  buildGitFileTree,
  encodeRepoCreateRecord,
  NODE_PROTOCOL,
  parseCommitAlgorithm,
  REPO_CREATE_NAMESPACE,
  resolveUrlOnNode,
  sanitizeMessage,
  STATEMENT_FILE_RE,
  toOwnedBytes,
  validateBase64Strict,
  validatePublishBranchName,
  validatePublishRepoName,
  type CommitRef,
  type TreeNode,
} from '../_domain/publish.ts'
import type { CheckpointsRepo, StoredCheckpoint } from '../_repo/checkpoints-repo.ts'
import { PublishedProjectsRepo, type PublishedProjectRecord } from '../_repo/published-projects-repo.ts'

export type ScapesPublishServiceOptions = {
  readonly homeDir: string
  readonly identity: IdentityService
  readonly checkpoints: CheckpointsRepo
  readonly signer: SignerAdapter
  readonly publishedProjects?: PublishedProjectsRepo
}

export type PublishScapeInput = {
  readonly repoName: string
  readonly nodeUrl: string
  readonly packageBase64?: string
  readonly folderPath?: string
  readonly branch?: string
  readonly gitSignKeyPath?: string
}

export type PublishScapeResult = {
  readonly published: true
  readonly repo: string
  readonly project: string
  readonly branch: string
  readonly releaseBranch: string
  readonly releaseId: string
  readonly sequence: number
  readonly manifest: string
  readonly commit: CommitRef
  readonly scapeUrl: string
  readonly proofUrl: string
  readonly trustUrl: string
}

type NodeHealthResponse = {
  readonly ok?: unknown
  readonly protocol?: unknown
  readonly origin?: unknown
  readonly maxPackageBytes?: unknown
  readonly requireHardware?: unknown
}

type NodeReleaseEntry = {
  readonly id: string
  readonly sequence: number
  readonly previous: string | null
  readonly manifest: string
  readonly scapeUrl: string
  readonly proofUrl: string
  readonly trustUrl: string
}

type NodeBranchSpec = {
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: unknown
}

type NodeRepoMetaResponse = {
  readonly name: string
  readonly owner: string
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: unknown
  readonly createdAt?: string
  readonly latest?: NodeReleaseEntry | null
  readonly releaseCount?: number
  readonly branches?: readonly NodeBranchSpec[]
}

type WireProof = {
  readonly bytes: string
  readonly signatures: readonly ReleaseSignature[]
}

type GitResult = {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

function buildGitEnv(homeDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    SSH_ASKPASS_REQUIRE: 'never',
    ...extra,
  }
  delete env.SSH_AUTH_SOCK
  delete env.SSH_ASKPASS
  return env
}

function runGit(
  gitBin: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdin?: Uint8Array },
): Promise<GitResult> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(gitBin, [...args], {
      env: options.env,
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8')
    })
    child.on('error', rejectDone)
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Child may exit before consuming all stdin; close event will report status.
      })
      child.stdin.end(Buffer.from(options.stdin.buffer, options.stdin.byteOffset, options.stdin.byteLength))
    }
    child.on('close', (status) => {
      resolveDone({ status, stdout, stderr })
    })
  })
}

async function runGitChecked(
  gitBin: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdin?: Uint8Array; label: string; errorStatus?: number },
): Promise<string> {
  const res = await runGit(gitBin, args, options)
  if (res.status !== 0) {
    const detail = sanitizeMessage(res.stderr || res.stdout || `exit code ${res.status ?? 'null'}`)
    throw new VaultHttpError(options.errorStatus ?? 500, `${options.label} failed: ${detail}`)
  }
  return res.stdout
}

async function readNodeError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown }
    if (typeof body?.error === 'string' && body.error.trim()) {
      return sanitizeMessage(body.error)
    }
  } catch {
    // Non-JSON error body
  }
  return `HTTP ${res.status}`
}

async function loadPackageFromFolder(folderPath: string): Promise<{
  packageBytes: Uint8Array<ArrayBuffer>
  manifest: string
  unpacked: Awaited<ReturnType<typeof unpack>>
  title: string
}> {
  const root = resolve(folderPath)
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new VaultHttpError(400, 'folderPath must be an existing non-symlink directory.')
  }
  const scapePalPath = join(root, 'scape.pal')
  const scapePalStat = lstatSync(scapePalPath, { throwIfNoEntry: false })
  if (!scapePalStat || scapePalStat.isSymbolicLink() || !scapePalStat.isFile()) {
    throw new VaultHttpError(400, 'Scape folder must contain a regular scape.pal file.')
  }

  let title: string
  try {
    title = header(readFileSync(scapePalPath, 'utf8')).title
  } catch (error) {
    throw new VaultHttpError(400, `Invalid scape.pal: ${error instanceof Error ? error.message : String(error)}`)
  }

  const paths: string[] = ['scape.pal']

  const contentDir = join(root, 'content')
  const contentStat = lstatSync(contentDir, { throwIfNoEntry: false })
  if (contentStat) {
    if (contentStat.isSymbolicLink() || !contentStat.isDirectory()) {
      throw new VaultHttpError(400, 'content/ must be a plain directory without symbolic links.')
    }
    let contentFiles: Map<string, string>
    try {
      contentFiles = readContent(contentDir).files
    } catch (error) {
      throw new VaultHttpError(
        400,
        `Invalid content/ directory: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    for (const absFile of contentFiles.values()) {
      paths.push(relative(root, absFile).split(sep).join('/'))
    }
  }

  const statementsDir = join(root, 'statements')
  const statementsStat = lstatSync(statementsDir, { throwIfNoEntry: false })
  if (statementsStat) {
    if (statementsStat.isSymbolicLink() || !statementsStat.isDirectory()) {
      throw new VaultHttpError(400, 'statements/ must be a plain directory without symbolic links.')
    }
    for (const entry of readdirSync(statementsDir, { withFileTypes: true })) {
      if (entry.isFile() && STATEMENT_FILE_RE.test(entry.name)) {
        paths.push(`statements/${entry.name}`)
      }
    }
  }

  const sortedPaths = paths.toSorted()
  let rawFiles: Map<string, Uint8Array<ArrayBuffer>>
  try {
    rawFiles = readSelection(root, sortedPaths)
  } catch (error) {
    throw new VaultHttpError(
      400,
      `Failed to read allowlisted Scape files: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const ownedFiles = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const [relPath, bytes] of rawFiles) {
    ownedFiles.set(relPath, toOwnedBytes(bytes))
  }

  try {
    const packed = await pack(ownedFiles)
    const packageBytes = toOwnedBytes(packed.data)
    const unpacked = await unpack(packageBytes, packed.id)
    return { packageBytes, manifest: packed.id, unpacked, title }
  } catch (error) {
    throw new VaultHttpError(
      400,
      `Failed to pack Scape folder: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function loadPackageFromBase64(
  packageBase64: string,
  repoName: string,
): Promise<{
  packageBytes: Uint8Array<ArrayBuffer>
  manifest: string
  unpacked: Awaited<ReturnType<typeof unpack>>
  title: string
}> {
  const packageBytes = validateBase64Strict(packageBase64, MAX_BYTES)
  let unpacked: Awaited<ReturnType<typeof unpack>>
  try {
    unpacked = await unpack(packageBytes)
  } catch (error) {
    throw new VaultHttpError(400, `Invalid .scape package: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Text pages have no header. Use the public repository name in Git's subject, never a line of the page.
  if (unpacked.book !== undefined) return { packageBytes, manifest: unpacked.id, unpacked, title: repoName }
  const scapePal = unpacked.files.get('scape.pal')
  if (!scapePal) {
    throw new VaultHttpError(400, 'Package must contain scape.pal.')
  }
  let title: string
  try {
    title = header(new TextDecoder('utf-8', { fatal: true }).decode(scapePal)).title
  } catch (error) {
    throw new VaultHttpError(
      400,
      `Invalid scape.pal in package: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { packageBytes, manifest: unpacked.id, unpacked, title }
}

function parseNodeReleaseEntry(raw: unknown): NodeReleaseEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new VaultHttpError(502, 'Node returned an invalid release entry.')
  }
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.id !== 'string' ||
    typeof obj.sequence !== 'number' ||
    !Number.isSafeInteger(obj.sequence) ||
    obj.sequence < 0 ||
    (obj.previous !== null && typeof obj.previous !== 'string') ||
    typeof obj.manifest !== 'string' ||
    typeof obj.scapeUrl !== 'string' ||
    typeof obj.proofUrl !== 'string' ||
    typeof obj.trustUrl !== 'string'
  ) {
    throw new VaultHttpError(502, 'Node returned an incomplete release entry.')
  }
  return {
    id: obj.id,
    sequence: obj.sequence,
    previous: obj.previous,
    manifest: obj.manifest,
    scapeUrl: obj.scapeUrl,
    proofUrl: obj.proofUrl,
    trustUrl: obj.trustUrl,
  }
}

/**
 * 1-Click "Publish Scape" service:
 * - Packs a local Scape folder (allowlisted `scape.pal`, `content/**`, `statements/**` ONLY) or validates raw `.scape` bytes.
 * - Manages a hidden bare Git repository under `$XPSCAPES_HOME/publish-repos/<repo>.git` using pure Git plumbing so the
 *   user's working folder is NEVER dirtied and untracked private files NEVER enter Git or `.scape` artifacts.
 * - Syncs from the node's static mirror for multi-device continuity, executes the full `xpscapes-node@1` signed publish
 *   sequence, verifies the stored proof + trust locally via `openRelease()`, and advances `CheckpointsRepo`.
 */
export class ScapesPublishService {
  readonly homeDir: string
  readonly publishReposDir: string
  readonly publishedProjects: PublishedProjectsRepo
  private readonly identity: IdentityService
  private readonly checkpoints: CheckpointsRepo
  private readonly signer: SignerAdapter
  private readonly repoLocks = new Map<string, Promise<unknown>>()

  constructor(options: ScapesPublishServiceOptions) {
    this.homeDir = options.homeDir
    this.identity = options.identity
    this.checkpoints = options.checkpoints
    this.signer = options.signer
    this.publishedProjects = options.publishedProjects ?? new PublishedProjectsRepo(options.homeDir)
    this.publishReposDir = join(options.homeDir, 'publish-repos')
    ensurePrivateDir(this.publishReposDir)
  }

  listPublishedProjects(): PublishedProjectRecord[] {
    return this.publishedProjects.list()
  }

  private withRepoLock<T>(repoName: string, task: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repoName) ?? Promise.resolve()
    const next = prev.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    const cleanup = settled.then(() => {
      if (this.repoLocks.get(repoName) === cleanup) {
        this.repoLocks.delete(repoName)
      }
    })
    this.repoLocks.set(repoName, cleanup)
    return next
  }

  async publish(input: PublishScapeInput): Promise<PublishScapeResult> {
    const repoName = validatePublishRepoName(input.repoName)
    return this.withRepoLock(repoName, () => this.publishLocked(repoName, input))
  }

  private async publishLocked(repoName: string, input: PublishScapeInput): Promise<PublishScapeResult> {
    const nodeUrl = normalizeVaultNodeOrigin(input.nodeUrl)
    const requestedBranch = validatePublishBranchName(input.branch)

    const hasBase64 = typeof input.packageBase64 === 'string' && input.packageBase64.length > 0
    const hasFolder = typeof input.folderPath === 'string' && input.folderPath.trim().length > 0
    if (hasBase64 === hasFolder) {
      throw new VaultHttpError(400, 'Provide either packageBase64 or folderPath (not both).')
    }

    // 1. Load & verify package BEFORE any signing or network I/O.
    const pkg = hasBase64
      ? await loadPackageFromBase64(input.packageBase64!, repoName)
      : await loadPackageFromFolder(input.folderPath!.trim())
    const manifestHex = pkg.manifest.slice('sha256:'.length)

    // 2. Load verified local identity + enforce hardware key (sk-*) BEFORE invoking signer.sign().
    const loaded = await this.identity.loadVerified()
    if (!loaded) {
      throw new VaultHttpError(400, 'Initialize or import your identity before publishing.')
    }
    const idStatus = await this.identity.status()
    const primaryKeyPath = idStatus.config.primaryKeyPath?.trim()
    if (!primaryKeyPath || /[\0\r\n]/.test(primaryKeyPath)) {
      throw new VaultHttpError(400, 'Configure a valid primaryKeyPath in Identity settings before publishing.')
    }
    const person = loaded.state.person
    const head = loaded.state.head
    const headEntry = loaded.state.entries.at(-1)?.entry
    if (!headEntry) {
      throw new VaultHttpError(400, 'Local identity key log is empty.')
    }
    if (!headEntry.devices.some((device) => device.startsWith('sk-'))) {
      throw new VaultHttpError(403, 'Publishing requires a FIDO2 hardware key (sk-*) in your identity key log.')
    }
    const primaryPubPath = `${primaryKeyPath}.pub`
    if (existsSync(primaryPubPath)) {
      let pubLine: string
      try {
        pubLine = keyLine(readFileSync(primaryPubPath, 'utf8'))
      } catch {
        throw new VaultHttpError(400, 'Configured primaryKeyPath.pub is not a valid SSH public key.')
      }
      if (!pubLine.startsWith('sk-')) {
        throw new VaultHttpError(
          403,
          'Primary signing key must be a FIDO2 hardware key (sk-*); refusing software key before signing.',
        )
      }
      if (!headEntry.devices.includes(pubLine)) {
        throw new VaultHttpError(
          403,
          'Configured primaryKeyPath public key is not an active device in your identity key log.',
        )
      }
    }

    const gitKeyPath = (input.gitSignKeyPath ?? primaryKeyPath).trim()
    if (!gitKeyPath || /[\0\r\n]/.test(gitKeyPath)) {
      throw new VaultHttpError(400, 'Invalid gitSignKeyPath.')
    }

    const signHardware = async (bytes: Uint8Array, namespace: string): Promise<{ key: string; signature: string }> => {
      const signed = await this.signer.sign({ keyPath: primaryKeyPath, bytes, namespace })
      let normalizedKey: string
      try {
        normalizedKey = keyLine(signed.key)
      } catch {
        throw new VaultHttpError(403, 'Signer returned an invalid SSH public key.')
      }
      if (!normalizedKey.startsWith('sk-')) {
        throw new VaultHttpError(
          403,
          'Primary signing key must be a FIDO2 hardware key (sk-*); refusing non-hardware signature.',
        )
      }
      if (!headEntry.devices.includes(normalizedKey)) {
        throw new VaultHttpError(403, 'Signing key is not an active device at the current head of your key log.')
      }
      const sigCheck = await verifySignature(signed.signature, bytes, {
        namespace,
        key: readPublicKey(normalizedKey).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      })
      if (sigCheck.status !== 'valid') {
        throw new VaultHttpError(403, `Hardware signature verification failed: ${sigCheck.reason ?? sigCheck.status}`)
      }
      return { key: normalizedKey, signature: signed.signature }
    }

    // 3. Step 1 of xpscapes-node@1 sequence: GET /api/v1/health (verify protocol, origin, maxPackageBytes).
    const healthRes = await fetch(`${nodeUrl}/api/v1/health`, { redirect: 'error' })
    if (!healthRes.ok) {
      throw new VaultHttpError(502, `Node health check failed (${await readNodeError(healthRes)}).`)
    }
    const health = (await healthRes.json()) as NodeHealthResponse
    if (health.protocol !== NODE_PROTOCOL) {
      throw new VaultHttpError(502, `Node speaks ${String(health.protocol ?? 'unknown')}, expected ${NODE_PROTOCOL}.`)
    }
    if (typeof health.origin !== 'string') {
      throw new VaultHttpError(502, 'Node health response is missing origin.')
    }
    const nodeOrigin = normalizeVaultNodeOrigin(health.origin)
    if (nodeOrigin !== nodeUrl) {
      throw new VaultHttpError(502, `Node reported origin ${nodeOrigin}, expected ${nodeUrl}.`)
    }
    if (
      typeof health.maxPackageBytes !== 'number' ||
      !Number.isSafeInteger(health.maxPackageBytes) ||
      health.maxPackageBytes <= 0
    ) {
      throw new VaultHttpError(502, 'Node health response is missing a valid maxPackageBytes limit.')
    }
    if (pkg.packageBytes.byteLength > health.maxPackageBytes) {
      throw new VaultHttpError(
        413,
        `Package (${pkg.packageBytes.byteLength} bytes) exceeds node maxPackageBytes (${health.maxPackageBytes} bytes).`,
      )
    }
    if (health.requireHardware === true && !headEntry.suites.some((s) => s.startsWith('sk-'))) {
      throw new VaultHttpError(403, 'Node requires a hardware key suite (sk-*) in the head of your identity key log.')
    }

    // 4. Step 2: POST /api/v1/identities to ensure our identity key log is up-to-date on node.
    const idRes = await fetch(`${nodeUrl}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: loaded.wire }),
      redirect: 'error',
    })
    if (idRes.status === 409) {
      throw new VaultHttpError(409, `Node holds a newer or conflicting key log: ${await readNodeError(idRes)}`)
    }
    if (!idRes.ok) {
      throw new VaultHttpError(idRes.status, `Node rejected identity registration: ${await readNodeError(idRes)}`)
    }

    // 5. Step 3: Check GET /api/v1/repos/${repoName}/meta; create repo if absent.
    const metaRes = await fetch(`${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/meta`, {
      redirect: 'error',
    })
    let repoExistedOnNode = false
    let targetBranch = requestedBranch
    let targetProject: string
    let targetReleaseBranch: string
    let targetPolicy: OwnerPolicy
    let nodeLatest: NodeReleaseEntry | null = null
    let nodeReleaseCount = 0

    const localMeta = this.publishedProjects.get(repoName)

    if (metaRes.status === 404) {
      if (localMeta && localMeta.branch === requestedBranch && localMeta.policy.owners.includes(person)) {
        targetProject = localMeta.project
        targetReleaseBranch = localMeta.releaseBranch
        targetPolicy = await readOwnerPolicy(localMeta.policy)
      } else {
        targetProject = `project1:${randomBytes(16).toString('hex')}`
        targetReleaseBranch = `branch1:${requestedBranch}`
        const genesisContent = { owners: [person], threshold: 1 } as const
        const genesisId = await policyId(genesisContent)
        // Step 1 canonical rule: genesis policy has NO `version` field.
        targetPolicy = { id: genesisId, owners: [person], threshold: 1 }
      }

      const createRecordBytes = encodeRepoCreateRecord({
        node: nodeOrigin,
        issued: new Date().toISOString(),
        name: repoName,
        owner: person,
        branch: targetBranch,
        project: targetProject,
        releaseBranch: targetReleaseBranch,
        policy: targetPolicy,
      })
      const createSig = await signHardware(createRecordBytes, REPO_CREATE_NAMESPACE)
      const createRes = await fetch(`${nodeUrl}/api/v1/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeB64(createRecordBytes),
          signer: {
            key: createSig.key,
            keylog: head,
            signature: createSig.signature,
          },
        }),
        redirect: 'error',
      })
      if (createRes.status !== 201) {
        throw new VaultHttpError(
          createRes.status,
          `Node rejected repository creation for ${repoName}: ${await readNodeError(createRes)}`,
        )
      }
      const created = (await createRes.json()) as { createdAt?: string }
      this.publishedProjects.save({
        repo: repoName,
        project: targetProject,
        branch: targetBranch,
        releaseBranch: targetReleaseBranch,
        policy: targetPolicy,
        nodeUrl,
        createdAt: typeof created.createdAt === 'string' ? created.createdAt : new Date().toISOString(),
      })
    } else if (metaRes.status === 200) {
      repoExistedOnNode = true
      const remoteMeta = (await metaRes.json()) as NodeRepoMetaResponse
      if (remoteMeta.branch === requestedBranch) {
        targetBranch = remoteMeta.branch
        targetProject = remoteMeta.project
        targetReleaseBranch = remoteMeta.releaseBranch
        targetPolicy = await readOwnerPolicy(remoteMeta.policy)
        nodeLatest = remoteMeta.latest ? parseNodeReleaseEntry(remoteMeta.latest) : null
        nodeReleaseCount = typeof remoteMeta.releaseCount === 'number' ? remoteMeta.releaseCount : nodeLatest ? 1 : 0
      } else {
        const extra = (remoteMeta.branches ?? []).find((b) => b.branch === requestedBranch)
        if (!extra) {
          throw new VaultHttpError(
            409,
            `Repository ${repoName} on node is pinned to branch ${remoteMeta.branch}, not ${requestedBranch}.`,
          )
        }
        targetBranch = extra.branch
        targetProject = extra.project
        targetReleaseBranch = extra.releaseBranch
        targetPolicy = await readOwnerPolicy(extra.policy)
        const branchIndexRes = await fetch(
          `${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/releases?branch=${encodeURIComponent(targetReleaseBranch)}`,
          { redirect: 'error' },
        )
        if (!branchIndexRes.ok) {
          throw new VaultHttpError(
            502,
            `Could not read branch releases for ${repoName}: ${await readNodeError(branchIndexRes)}`,
          )
        }
        const branchIndex = (await branchIndexRes.json()) as { latest?: unknown; total?: unknown }
        nodeLatest = branchIndex.latest ? parseNodeReleaseEntry(branchIndex.latest) : null
        nodeReleaseCount = typeof branchIndex.total === 'number' ? branchIndex.total : nodeLatest ? 1 : 0
      }

      if (!targetPolicy.owners.includes(person)) {
        throw new VaultHttpError(403, `Your identity (${person}) is not an owner of repository ${repoName}.`)
      }
      if (localMeta && localMeta.branch === targetBranch) {
        if (localMeta.project !== targetProject || localMeta.policy.id !== targetPolicy.id) {
          throw new VaultHttpError(
            409,
            `Repository ${repoName} metadata on node conflicts with locally pinned project/policy.`,
          )
        }
      } else {
        // Multi-device continuity: record pinned metadata on Device 2 when adopting an existing repo.
        this.publishedProjects.save({
          repo: repoName,
          project: targetProject,
          branch: targetBranch,
          releaseBranch: targetReleaseBranch,
          policy: targetPolicy,
          nodeUrl,
          createdAt: typeof remoteMeta.createdAt === 'string' ? remoteMeta.createdAt : new Date().toISOString(),
        })
      }
    } else {
      throw new VaultHttpError(
        metaRes.status,
        `Could not inspect repository ${repoName} on node: ${await readNodeError(metaRes)}`,
      )
    }

    // 6. Compute & verify next (sequence, previous) against local checkpoint + node releases BEFORE pushing Git!
    const { sequence, previous, activeCheckpoint, ownerLogs } = await this.resolveNextReleasePointer({
      nodeUrl,
      repoName,
      project: targetProject,
      releaseBranch: targetReleaseBranch,
      policy: targetPolicy,
      person,
      selfLogState: loaded.state,
      nodeLatest,
    })

    // 7. Manage hidden bare Git repo, fetch from mirror if repo existed, commit unpacked.files via pure plumbing, push --signed.
    const gitBin = resolveHostBinary('git')
    const sshKeygenBin = resolveSshKeygen()
    const gitEnv = buildGitEnv(this.homeDir)
    const bareDir = safeVaultJoin(this.publishReposDir, `${repoName}.git`)

    if (!existsSync(join(bareDir, 'HEAD'))) {
      ensurePrivateDir(bareDir)
      await runGitChecked(gitBin, ['init', '--bare', '--quiet', `--initial-branch=${targetBranch}`, bareDir], {
        env: gitEnv,
        label: 'git init --bare',
      })
      chmodSync(bareDir, 0o700)
    }

    if (repoExistedOnNode) {
      const mirrorUrl = `${nodeUrl}/mirrors/${encodeURIComponent(repoName)}.git`
      const fetchRes = await runGit(
        gitBin,
        [
          '-C',
          bareDir,
          '-c',
          'http.followRedirects=false',
          'fetch',
          '--quiet',
          mirrorUrl,
          `+refs/heads/${targetBranch}:refs/heads/${targetBranch}`,
        ],
        { env: gitEnv },
      )
      if (fetchRes.status !== 0 && (nodeLatest !== null || nodeReleaseCount > 0)) {
        const detail = sanitizeMessage(fetchRes.stderr || fetchRes.stdout || 'git fetch failed')
        throw new VaultHttpError(502, `Failed to fetch existing branch ${targetBranch} from node mirror: ${detail}`)
      }
    }

    const revRes = await runGit(
      gitBin,
      ['-C', bareDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}^{commit}`],
      { env: gitEnv },
    )
    const parentCommit = revRes.status === 0 && revRes.stdout.trim() ? revRes.stdout.trim() : null

    const treeRoot = buildGitFileTree(pkg.unpacked.files)
    const treeOid = await this.writeGitTree(gitBin, bareDir, treeRoot, gitEnv)

    const rawAuthorName = sanitizeMessage(idStatus.config.displayName ?? 'XP Scapes', 80).replace(/[<>]/g, '')
    const authorName = rawAuthorName || 'XP Scapes'
    const authorEmail = `${person.slice('keylog1:'.length, 'keylog1:'.length + 16)}@xpscapes.invalid`
    const commitEnv = buildGitEnv(this.homeDir, {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    })
    const commitMessage = `Publish ${sanitizeMessage(pkg.title, 120)} (seq ${sequence})`
    const commitArgs = [
      '-C',
      bareDir,
      'commit-tree',
      treeOid,
      ...(parentCommit ? ['-p', parentCommit] : []),
      '-m',
      commitMessage,
    ]
    const commitId = (await runGitChecked(gitBin, commitArgs, { env: commitEnv, label: 'git commit-tree' })).trim()
    const commit = parseCommitAlgorithm(commitId)

    const refName = `refs/heads/${targetBranch}`
    const updateRefArgs = parentCommit
      ? ['-C', bareDir, 'update-ref', refName, commit.id, parentCommit]
      : ['-C', bareDir, 'update-ref', refName, commit.id]
    await runGitChecked(gitBin, updateRefArgs, { env: gitEnv, label: 'git update-ref' })

    // Step 4: Signed Git push to node smart-HTTP endpoint.
    const pushUrl = `${nodeUrl}/git/${encodeURIComponent(repoName)}.git`
    const pushRes = await runGit(
      gitBin,
      [
        '-C',
        bareDir,
        '-c',
        'http.followRedirects=false',
        '-c',
        'gpg.format=ssh',
        '-c',
        `user.signingkey=${gitKeyPath}`,
        '-c',
        `gpg.ssh.program=${sshKeygenBin}`,
        'push',
        '--signed',
        pushUrl,
        `${refName}:${refName}`,
      ],
      { env: gitEnv },
    )
    if (pushRes.status !== 0) {
      // Restore bare ref cleanly so a failed push leaves zero dangling local commit history.
      if (parentCommit) {
        await runGit(gitBin, ['-C', bareDir, 'update-ref', refName, parentCommit, commit.id], { env: gitEnv })
      } else {
        await runGit(gitBin, ['-C', bareDir, 'update-ref', '-d', refName, commit.id], { env: gitEnv })
      }
      const detail = sanitizeMessage(pushRes.stderr || pushRes.stdout || `exit code ${pushRes.status ?? 'null'}`)
      throw new VaultHttpError(502, `Signed Git push failed: ${detail}`)
    }

    // 8. Step 5: Build & sign Release, request upload ticket, PUT package, POST release.
    const releaseRecord: Release = {
      v: 1,
      kind: 'release',
      project: targetProject,
      branch: targetReleaseBranch,
      commit: { algorithm: commit.algorithm, id: commit.id },
      manifest: pkg.manifest,
      previous,
      sequence,
      policy: targetPolicy.id,
      ...(targetPolicy.version !== undefined ? { policyVersion: targetPolicy.version } : {}),
      signers: [{ person, keylog: head }],
    }
    const releaseBytes = encodeRelease(releaseRecord)
    const releaseSig = await signHardware(releaseBytes, RELEASE_NAMESPACE)
    const proof: WireProof = {
      bytes: encodeB64(releaseBytes),
      signatures: [{ person, key: releaseSig.key, signature: releaseSig.signature }],
    }

    // Self-verify release proof locally before uploading to the node.
    const localCheck = await verifyRelease(releaseBytes, proof.signatures, {
      logs: ownerLogs,
      policy: targetPolicy,
      ...(activeCheckpoint ? { checkpoint: { id: activeCheckpoint.id, sequence: activeCheckpoint.sequence } } : {}),
      expected: {
        project: targetProject,
        branch: targetReleaseBranch,
        manifest: pkg.manifest,
        commit: { algorithm: commit.algorithm, id: commit.id },
      },
    })
    if (localCheck.status !== 'verified' || !localCheck.id) {
      throw new VaultHttpError(
        500,
        `Local release verification failed before upload: ${localCheck.reason ?? localCheck.status}`,
      )
    }
    const expectedReleaseId = localCheck.id

    // 8a. POST /api/v1/repos/${repoName}/uploads
    const uploadRes = await fetch(`${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof }),
      redirect: 'error',
    })
    if (uploadRes.status !== 201) {
      throw new VaultHttpError(uploadRes.status, `Node refused upload ticket: ${await readNodeError(uploadRes)}`)
    }
    const ticket = (await uploadRes.json()) as {
      upload?: unknown
      manifest?: unknown
      manifestHex?: unknown
    }
    if (
      typeof ticket.upload !== 'string' ||
      !ticket.upload.length ||
      ticket.manifest !== pkg.manifest ||
      ticket.manifestHex !== manifestHex
    ) {
      throw new VaultHttpError(502, 'Node returned an invalid or mismatched upload ticket.')
    }

    // 8b. PUT /api/v1/repos/${repoName}/packages/${manifestHex}.scape?upload=${ticket}
    const putUrl = `${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/packages/${manifestHex}.scape?upload=${encodeURIComponent(ticket.upload)}`
    const putRes = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pkg.packageBytes,
      redirect: 'error',
    })
    if (putRes.status !== 201) {
      throw new VaultHttpError(putRes.status, `Node rejected package upload: ${await readNodeError(putRes)}`)
    }
    const staged = (await putRes.json()) as { manifest?: unknown; bytes?: unknown }
    if (staged.manifest !== pkg.manifest || staged.bytes !== pkg.packageBytes.byteLength) {
      throw new VaultHttpError(502, 'Node returned mismatched package upload confirmation.')
    }

    // 8c. POST /api/v1/repos/${repoName}/releases
    const relRes = await fetch(`${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof }),
      redirect: 'error',
    })
    if (relRes.status !== 201 && relRes.status !== 200) {
      throw new VaultHttpError(relRes.status, `Node rejected release publication: ${await readNodeError(relRes)}`)
    }
    const storedEntry = parseNodeReleaseEntry(await relRes.json())
    if (storedEntry.id !== expectedReleaseId || storedEntry.manifest !== pkg.manifest) {
      throw new VaultHttpError(502, 'Node returned a release entry that does not match the signed release.')
    }

    // 9. Step 6: Fetch stored proof + trust from node, verify locally with openRelease(), advance CheckpointsRepo.
    const scapeUrl = resolveUrlOnNode(storedEntry.scapeUrl, nodeUrl)
    const proofUrl = resolveUrlOnNode(storedEntry.proofUrl, nodeUrl)
    const trustUrl = resolveUrlOnNode(storedEntry.trustUrl, nodeUrl)

    const [storedProofRes, storedTrustRes] = await Promise.all([
      fetch(proofUrl, { redirect: 'error' }),
      fetch(trustUrl, { redirect: 'error' }),
    ])
    if (!storedProofRes.ok || !storedTrustRes.ok) {
      throw new VaultHttpError(502, 'Could not fetch stored proof and trust artifacts from node after publish.')
    }
    const storedProofText = await storedProofRes.text()
    const storedTrustText = await storedTrustRes.text()

    let trustObj: Record<string, unknown>
    try {
      const parsedTrust = JSON.parse(storedTrustText) as unknown
      if (!parsedTrust || typeof parsedTrust !== 'object' || Array.isArray(parsedTrust)) {
        throw new Error('Trust payload is not a JSON object.')
      }
      trustObj = parsedTrust as Record<string, unknown>
    } catch (error) {
      throw new VaultHttpError(
        502,
        `Node served malformed trust JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }

    const trustPolicy = await readOwnerPolicy(trustObj.policy)
    if (
      trustObj.project !== targetProject ||
      trustObj.branch !== targetReleaseBranch ||
      trustPolicy.id !== targetPolicy.id
    ) {
      throw new VaultHttpError(502, 'Node served trust JSON that does not match the pinned project, branch, or policy.')
    }
    if (activeCheckpoint) {
      trustObj.checkpoint = { id: activeCheckpoint.id, sequence: activeCheckpoint.sequence }
    } else {
      delete trustObj.checkpoint
    }

    let opened
    try {
      opened = await openRelease(pkg.packageBytes, storedProofText, JSON.stringify(trustObj), pkg.manifest)
    } catch (error) {
      throw new VaultHttpError(
        502,
        `Post-publish openRelease verification failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (
      opened.release.id !== expectedReleaseId ||
      opened.release.sequence !== sequence ||
      opened.item.id !== pkg.manifest ||
      opened.project !== targetProject ||
      opened.branch !== targetReleaseBranch
    ) {
      throw new VaultHttpError(502, 'Post-publish verified release does not match the published claim.')
    }

    this.checkpoints.save(targetProject, targetReleaseBranch, {
      project: targetProject,
      branch: targetReleaseBranch,
      policy: targetPolicy.id,
      id: opened.release.id,
      sequence: opened.release.sequence,
      manifest: opened.item.id,
      updatedAt: new Date().toISOString(),
    })

    return {
      published: true,
      repo: repoName,
      project: targetProject,
      branch: targetBranch,
      releaseBranch: targetReleaseBranch,
      releaseId: opened.release.id,
      sequence: opened.release.sequence,
      manifest: opened.item.id,
      commit,
      scapeUrl,
      proofUrl,
      trustUrl,
    }
  }

  private async writeGitTree(
    gitBin: string,
    bareDir: string,
    node: TreeNode,
    gitEnv: NodeJS.ProcessEnv,
  ): Promise<string> {
    const entries: {
      readonly name: string
      readonly mode: string
      readonly type: 'blob' | 'tree'
      readonly oid: string
    }[] = []
    for (const [name, bytes] of node.files) {
      const oid = (
        await runGitChecked(gitBin, ['-C', bareDir, 'hash-object', '-w', '--stdin'], {
          env: gitEnv,
          stdin: bytes,
          label: `git hash-object (${name})`,
        })
      ).trim()
      entries.push({ name, mode: '100644', type: 'blob', oid })
    }
    for (const [name, subdir] of node.dirs) {
      const oid = await this.writeGitTree(gitBin, bareDir, subdir, gitEnv)
      entries.push({ name, mode: '040000', type: 'tree', oid })
    }
    const sortedEntries = entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const treeText = sortedEntries.map((e) => `${e.mode} ${e.type} ${e.oid}\t${e.name}\n`).join('')
    const treeOid = (
      await runGitChecked(gitBin, ['-C', bareDir, 'mktree'], {
        env: gitEnv,
        stdin: Buffer.from(treeText, 'utf8'),
        label: 'git mktree',
      })
    ).trim()
    return treeOid
  }

  private async loadVerifiedOwnerLogsFromTrust(
    trustUrl: string,
    policy: OwnerPolicy,
    person: string,
    selfLogState: LogState,
  ): Promise<Map<string, LogState>> {
    const logs = new Map<string, LogState>([[person, selfLogState]])
    if (policy.owners.every((owner) => logs.has(owner))) {
      return logs
    }
    const res = await fetch(trustUrl, { redirect: 'error' })
    if (!res.ok) {
      throw new VaultHttpError(502, `Could not fetch owner trust logs from node (${await readNodeError(res)}).`)
    }
    const trust = (await res.json()) as { logs?: unknown }
    if (!Array.isArray(trust.logs)) {
      throw new VaultHttpError(502, 'Node trust file is missing owner key logs.')
    }
    for (const rawLog of trust.logs) {
      if (!Array.isArray(rawLog)) continue
      const checked = await verifyLog(decodeWireLog(rawLog as WireLogEntry[]))
      if (checked.status !== 'valid') {
        throw new VaultHttpError(409, `Node served an invalid owner key log: ${checked.reason}`)
      }
      if (checked.state.person !== person && policy.owners.includes(checked.state.person)) {
        logs.set(checked.state.person, checked.state)
      }
    }
    return logs
  }

  private async fetchAndVerifyRemoteRelease(options: {
    readonly nodeUrl: string
    readonly entry: NodeReleaseEntry
    readonly policy: OwnerPolicy
    readonly project: string
    readonly releaseBranch: string
    readonly logs: ReadonlyMap<string, LogState>
    readonly checkpoint?: { readonly id: string; readonly sequence: number }
  }): Promise<{ readonly id: string; readonly sequence: number; readonly manifest: string }> {
    const proofUrl = resolveUrlOnNode(options.entry.proofUrl, options.nodeUrl)
    const res = await fetch(proofUrl, { redirect: 'error' })
    if (!res.ok) {
      throw new VaultHttpError(502, `Could not fetch existing release proof from node (${await readNodeError(res)}).`)
    }
    const rawProof = (await res.json()) as Partial<WireProof>
    if (typeof rawProof.bytes !== 'string' || !Array.isArray(rawProof.signatures) || !rawProof.signatures.length) {
      throw new VaultHttpError(502, 'Node served a malformed existing release proof.')
    }
    const proofBytes = decodeB64(rawProof.bytes)
    const check = await verifyRelease(proofBytes, rawProof.signatures, {
      logs: options.logs,
      policy: options.policy,
      ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
      expected: {
        project: options.project,
        branch: options.releaseBranch,
        manifest: options.entry.manifest,
      },
    })
    if (check.status !== 'verified' || check.id !== options.entry.id || !check.manifest) {
      throw new VaultHttpError(
        409,
        `Existing release ${options.entry.id} on node failed verification: ${check.reason ?? check.status}`,
      )
    }
    if (options.checkpoint && check.freshness !== 'next' && check.freshness !== 'resolved') {
      throw new VaultHttpError(
        409,
        `Existing release ${options.entry.id} on node has unexpected freshness (${check.freshness}) relative to local checkpoint.`,
      )
    }
    const claim = decodeRecord(proofBytes) as unknown as Release
    if (claim.sequence !== options.entry.sequence) {
      throw new VaultHttpError(409, 'Node release index sequence does not match signed release claim.')
    }
    return { id: check.id, sequence: claim.sequence, manifest: check.manifest }
  }

  private async resolveNextReleasePointer(options: {
    readonly nodeUrl: string
    readonly repoName: string
    readonly project: string
    readonly releaseBranch: string
    readonly policy: OwnerPolicy
    readonly person: string
    readonly selfLogState: LogState
    readonly nodeLatest: NodeReleaseEntry | null
  }): Promise<{
    readonly sequence: number
    readonly previous: string | null
    readonly activeCheckpoint: StoredCheckpoint | null
    readonly ownerLogs: Map<string, LogState>
  }> {
    let savedCheckpoint = this.checkpoints.get(options.project, options.releaseBranch)
    if (savedCheckpoint && savedCheckpoint.policy !== options.policy.id) {
      throw new VaultHttpError(
        409,
        `Local checkpoint for ${options.project} (${options.releaseBranch}) pins policy ${savedCheckpoint.policy}, refusing ${options.policy.id}.`,
      )
    }

    let ownerLogs = new Map<string, LogState>([[options.person, options.selfLogState]])
    if (options.nodeLatest) {
      const trustUrl = resolveUrlOnNode(options.nodeLatest.trustUrl, options.nodeUrl)
      ownerLogs = await this.loadVerifiedOwnerLogsFromTrust(
        trustUrl,
        options.policy,
        options.person,
        options.selfLogState,
      )
    }

    if (!savedCheckpoint && !options.nodeLatest) {
      return { sequence: 0, previous: null, activeCheckpoint: null, ownerLogs }
    }

    if (!savedCheckpoint && options.nodeLatest) {
      // Fresh second device adopting an existing release chain: cryptographically verify the node's tip before building seq+1.
      const verifiedTip = await this.fetchAndVerifyRemoteRelease({
        nodeUrl: options.nodeUrl,
        entry: options.nodeLatest,
        policy: options.policy,
        project: options.project,
        releaseBranch: options.releaseBranch,
        logs: ownerLogs,
      })
      return {
        sequence: verifiedTip.sequence + 1,
        previous: verifiedTip.id,
        activeCheckpoint: null,
        ownerLogs,
      }
    }

    if (savedCheckpoint && !options.nodeLatest) {
      throw new VaultHttpError(
        409,
        `Node reports no releases for ${options.repoName}, but local checkpoint is already at sequence ${savedCheckpoint.sequence}; refusing rollback.`,
      )
    }

    const latest = options.nodeLatest!
    const cp = savedCheckpoint!
    if (latest.sequence < cp.sequence) {
      throw new VaultHttpError(
        409,
        `Node release sequence (${latest.sequence}) is behind local checkpoint (${cp.sequence}); refusing rollback.`,
      )
    }
    if (latest.sequence === cp.sequence) {
      if (latest.id !== cp.id) {
        throw new VaultHttpError(
          409,
          `Node release ID (${latest.id}) conflicts with local checkpoint (${cp.id}) at sequence ${cp.sequence}.`,
        )
      }
      return {
        sequence: cp.sequence + 1,
        previous: cp.id,
        activeCheckpoint: cp,
        ownerLogs,
      }
    }

    // Node is ahead of this device's checkpoint (e.g. another device published): verify every intermediate release in order!
    const intermediate: NodeReleaseEntry[] = []
    let cursor: number | null = cp.sequence
    while (cursor !== null) {
      const url = `${options.nodeUrl}/api/v1/repos/${encodeURIComponent(options.repoName)}/releases?branch=${encodeURIComponent(options.releaseBranch)}&cursor=${cursor}&limit=100`
      const res = await fetch(url, { redirect: 'error' })
      if (!res.ok) {
        throw new VaultHttpError(502, `Could not fetch intermediate releases from node (${await readNodeError(res)}).`)
      }
      const page = (await res.json()) as { releases?: unknown[]; nextCursor?: number | null }
      for (const raw of page.releases ?? []) {
        intermediate.push(parseNodeReleaseEntry(raw))
      }
      cursor = typeof page.nextCursor === 'number' ? page.nextCursor : null
    }
    const ordered = intermediate.toSorted((a, b) => a.sequence - b.sequence)
    if (!ordered.length || ordered.at(-1)!.id !== latest.id) {
      throw new VaultHttpError(409, 'Node release chain from local checkpoint to latest tip is incomplete.')
    }

    let currentCp = cp
    for (const entry of ordered) {
      const verified = await this.fetchAndVerifyRemoteRelease({
        nodeUrl: options.nodeUrl,
        entry,
        policy: options.policy,
        project: options.project,
        releaseBranch: options.releaseBranch,
        logs: ownerLogs,
        checkpoint: { id: currentCp.id, sequence: currentCp.sequence },
      })
      const advanced: StoredCheckpoint = {
        project: options.project,
        branch: options.releaseBranch,
        policy: options.policy.id,
        id: verified.id,
        sequence: verified.sequence,
        manifest: verified.manifest,
        updatedAt: new Date().toISOString(),
      }
      this.checkpoints.save(options.project, options.releaseBranch, advanced)
      currentCp = advanced
    }
    savedCheckpoint = currentCp

    return {
      sequence: savedCheckpoint.sequence + 1,
      previous: savedCheckpoint.id,
      activeCheckpoint: savedCheckpoint,
      ownerLogs,
    }
  }
}
