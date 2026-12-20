import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { keyLine } from '@xpscapes/protocol/keylog'
import { policyId, readOwnerPolicy } from '@xpscapes/protocol/policy'
import { isPqKeyFile, readPqKeyHeader, readPqKeyPublic } from '@xpscapes/protocol/pq-signer'
import { decodeRecord } from '@xpscapes/protocol/record'
import { readerOf } from '@xpscapes/protocol/scope'
import {
  encodeRelease,
  MAX_RELEASE_SIGNATURES,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { requiredSuitesForSigner } from '@xpscapes/protocol/statement'
import {
  hasHardwareSuite,
  headHasHardwareDevice,
  isHardwareSuite,
  suiteInfo,
  suiteTypeOf,
} from '@xpscapes/protocol/suites'
import { TreeFault } from '@xpscapes/protocol/tree'
import { GitReadFault, readBareRepository } from '@xpscapes/protocol/tree-git'
import { MAX_BYTES, pack, unpack } from '@xpscapes/scape-core/package'
import { readBoundedJson, readBoundedBytes } from '@xpscapes/protocol/node/public-api'
import { openRelease, MAX_PROOF, MAX_LATER_TOTAL, MAX_LATER_PROOFS } from '@xpscapes/scape-core/proof'
import { readContent } from '@xpscapes/scape-core/scape/content'
import { header } from '@xpscapes/scape-core/scape/header'
import { readSelection } from '@xpscapes/scape-core/selection'
import { resolveHostBinary, resolveSshKeygen } from '../../../lib/host-bins.ts'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SignedResult, SignerAdapter } from '../../../lib/signer.ts'
import { decodeB64, encodeB64, ensurePrivateDir, safeVaultJoin } from '../../../lib/store.ts'
import { assertVaultPublishSuites, publicationRecords, publishTrust } from './publish-trust.ts'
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
  validatePublishObjectFormat,
  validatePublishRepoName,
  type CommitRef,
  type GitObjectFormat,
  type TreeNode,
} from '../_domain/publish.ts'
import type { CheckpointsRepo, StoredCheckpoint } from '../_repo/checkpoints-repo.ts'
import { readPublishPackage } from '../_domain/publish-package.ts'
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
  readonly reviewedPackage?: { readonly bytes: Uint8Array<ArrayBuffer>; readonly expectedManifest: string }
  readonly folderPath?: string
  readonly branch?: string
  readonly gitSignKeyPath?: string
  readonly signingKeyPaths?: readonly string[]
  readonly pqKeyPassphrase?: string
  readonly objectFormat?: GitObjectFormat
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
  readonly sourceTree: string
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
  readonly capabilities?: unknown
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
  readonly branch: string
  readonly project: string
  readonly releaseBranch: string
  readonly policy: unknown
  readonly objectFormat?: unknown
  readonly createdAt?: string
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

const PUBLISH_JSON_LIMIT = 64 * 1024
const PUBLISH_TIMEOUT_MS = 30_000
const UPLOAD_PUT_TIMEOUT_MS = 120_000

function publishFetchInit(init: RequestInit = {}, timeoutMs = PUBLISH_TIMEOUT_MS): RequestInit {
  return {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  }
}

async function readNodeError(res: Response): Promise<string> {
  const reader = res.body?.getReader()
  if (reader) {
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > PUBLISH_JSON_LIMIT) {
          void reader.cancel().catch(() => {})
          return `HTTP ${res.status}`
        }
        chunks.push(value)
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(merged)) as {
        error?: unknown
      }
      if (typeof body?.error === 'string' && body.error.trim()) {
        return sanitizeMessage(body.error)
      }
    } catch {
      // Non-JSON or truncated error body
    } finally {
      reader.releaseLock()
    }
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
    const requestedObjectFormat = validatePublishObjectFormat(input.objectFormat)
    if (input.pqKeyPassphrase !== undefined && typeof input.pqKeyPassphrase !== 'string') {
      throw new VaultHttpError(400, 'pqKeyPassphrase must be a string.')
    }
    if (input.signingKeyPaths !== undefined) {
      if (
        !Array.isArray(input.signingKeyPaths) ||
        input.signingKeyPaths.length > 16 ||
        !input.signingKeyPaths.every((p) => typeof p === 'string' && p.trim().length > 0 && !/[\0\r\n]/.test(p))
      ) {
        throw new VaultHttpError(400, 'signingKeyPaths must be an array of valid key file paths.')
      }
    }

    const hasBase64 = typeof input.packageBase64 === 'string' && input.packageBase64.length > 0
    const hasFolder = typeof input.folderPath === 'string' && input.folderPath.trim().length > 0
    const reviewed = input.reviewedPackage
    if ([hasBase64, hasFolder, !!reviewed].filter(Boolean).length !== 1)
      throw new VaultHttpError(400, 'Choose exactly one package or folder.')
    if (reviewed && !/^sha256:[0-9a-f]{64}$/.test(reviewed.expectedManifest))
      throw new VaultHttpError(400, 'Check the package ID before publishing.')

    // Re-read the selected bytes against the reviewed manifest before any signing or network I/O.
    const pkg = reviewed
      ? await readPublishPackage(reviewed.bytes, repoName, reviewed.expectedManifest)
      : hasBase64
        ? await readPublishPackage(validateBase64Strict(input.packageBase64!, MAX_BYTES), repoName)
        : await loadPackageFromFolder(input.folderPath!.trim())
    const manifestHex = pkg.manifest.slice('sha256:'.length)

    // 2. Load verified local identity + enforce a FIDO2 hardware key BEFORE invoking signer.sign().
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
    if (!headHasHardwareDevice(headEntry)) {
      throw new VaultHttpError(403, 'Publishing requires a FIDO2 hardware key in your identity key log.')
    }
    const primaryPubPath = `${primaryKeyPath}.pub`
    if (existsSync(primaryPubPath)) {
      let pubLine: string
      try {
        pubLine = keyLine(readFileSync(primaryPubPath, 'utf8'))
      } catch {
        throw new VaultHttpError(400, 'Configured primaryKeyPath.pub is not a valid SSH public key.')
      }
      if (!isHardwareSuite(pubLine)) {
        throw new VaultHttpError(
          403,
          'Primary signing key must be a FIDO2 hardware key; refusing non-hardware key before signing.',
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

    const configuredPqKeyPath = idStatus.config.pqKeyPath?.trim() || undefined
    if (configuredPqKeyPath && /[\0\r\n]/.test(configuredPqKeyPath)) {
      throw new VaultHttpError(400, 'Configure a valid pqKeyPath in Identity settings before publishing.')
    }
    const configuredBackupKeyPath = idStatus.config.backupKeyPath?.trim() || undefined
    if (configuredBackupKeyPath && /[\0\r\n]/.test(configuredBackupKeyPath)) {
      throw new VaultHttpError(400, 'Configure a valid backupKeyPath in Identity settings before publishing.')
    }

    const candidateKeyPaths: string[] = []
    const seenCandidatePaths = new Set<string>()
    for (const rawPath of [
      primaryKeyPath,
      configuredPqKeyPath,
      configuredBackupKeyPath,
      ...(input.signingKeyPaths ?? []),
    ]) {
      if (!rawPath) continue
      const trimmed = rawPath.trim()
      if (!trimmed || seenCandidatePaths.has(trimmed)) continue
      seenCandidatePaths.add(trimmed)
      candidateKeyPaths.push(trimmed)
    }

    const resolveSigningKeysForSuites = (requiredSuites: readonly string[]): Map<string, string> => {
      assertVaultPublishSuites(requiredSuites)
      const suiteToKeyPath = new Map<string, string>()
      for (const candidate of candidateKeyPaths) {
        let pubLine: string | undefined
        const pubPath = `${candidate}.pub`
        if (existsSync(pubPath)) {
          try {
            pubLine = keyLine(readFileSync(pubPath, 'utf8'))
          } catch {
            continue
          }
        } else if (isPqKeyFile(candidate)) {
          try {
            pubLine = readPqKeyPublic(candidate)
          } catch {
            continue
          }
        }
        if (!pubLine || !headEntry.devices.includes(pubLine)) continue
        const suite = suiteTypeOf(pubLine)
        if (suite && !suiteToKeyPath.has(suite)) {
          suiteToKeyPath.set(suite, candidate)
        }
      }

      // Preserve backward compatibility for mock SignerAdapter tests without on-disk `.pub` files.
      const hwSuites = requiredSuites.filter(isHardwareSuite)
      if (
        hwSuites.length === 1 &&
        !suiteToKeyPath.has(hwSuites[0]!) &&
        !existsSync(`${primaryKeyPath}.pub`) &&
        !isPqKeyFile(primaryKeyPath)
      ) {
        suiteToKeyPath.set(hwSuites[0]!, primaryKeyPath)
      }
      const pqSuites = requiredSuites.filter((suite) => suiteInfo(suite)?.isCoSignPq === true)
      if (
        pqSuites.length === 1 &&
        !suiteToKeyPath.has(pqSuites[0]!) &&
        configuredPqKeyPath !== undefined &&
        configuredPqKeyPath !== primaryKeyPath &&
        !existsSync(`${configuredPqKeyPath}.pub`) &&
        !isPqKeyFile(configuredPqKeyPath)
      ) {
        suiteToKeyPath.set(pqSuites[0]!, configuredPqKeyPath)
      }

      const resolved = new Map<string, string>()
      for (const suite of requiredSuites) {
        const keyPath = suiteToKeyPath.get(suite)
        if (!keyPath) {
          const hint = suiteInfo(suite)?.isCoSignPq
            ? 'Configure pqKeyPath in Identity settings or use the creator CLI.'
            : 'Configure a matching hardware signing key in Identity settings or use the creator CLI.'
          throw new VaultHttpError(403, `This release requires a ${suite} signature. ${hint}`)
        }
        if (isPqKeyFile(keyPath)) {
          let pqHeader: ReturnType<typeof readPqKeyHeader>
          try {
            pqHeader = readPqKeyHeader(keyPath)
          } catch {
            throw new VaultHttpError(403, `Configured PQ key file for ${suite} is invalid or unreadable.`)
          }
          if (pqHeader.cipher !== 'aes-256-gcm') {
            throw new VaultHttpError(
              403,
              'Vault refuses unencrypted PQ key files at rest. Encrypt your PQ key file with a passphrase before publishing.',
            )
          }
          if (!input.pqKeyPassphrase) {
            throw new VaultHttpError(
              400,
              'Enter the passphrase for your encrypted PQ key file to publish this release.',
            )
          }
        }
        resolved.set(suite, keyPath)
      }
      return resolved
    }

    // Pre-flight check of the signer's own key-log head suites BEFORE any network call or hardware touch.
    resolveSigningKeysForSuites(requiredSuitesForSigner(headEntry.suites))

    const signHardware = async (bytes: Uint8Array, namespace: string): Promise<{ key: string; signature: string }> => {
      const signed = await this.signer.sign({ keyPath: primaryKeyPath, bytes, namespace })
      let normalizedKey: string
      try {
        normalizedKey = keyLine(signed.key)
      } catch {
        throw new VaultHttpError(403, 'Signer returned an invalid SSH public key.')
      }
      if (!isHardwareSuite(normalizedKey)) {
        throw new VaultHttpError(
          403,
          'Primary signing key must be a FIDO2 hardware key; refusing non-hardware signature.',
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

    const signRequiredSuites = async (
      bytes: Uint8Array,
      namespace: string,
      requiredSuites: readonly string[],
      keyPathsBySuite: ReadonlyMap<string, string>,
    ): Promise<ReleaseSignature[]> => {
      const signatures: ReleaseSignature[] = []
      const seenKeys = new Set<string>()
      for (const suite of requiredSuites) {
        const keyPath = keyPathsBySuite.get(suite)
        if (!keyPath) {
          throw new VaultHttpError(
            403,
            `This release requires a ${suite} signature. Configure pqKeyPath in Identity settings or use the creator CLI.`,
          )
        }
        const isPqSuite = suiteInfo(suite)?.isCoSignPq === true
        let signed: SignedResult
        try {
          signed = await this.signer.sign({
            keyPath,
            bytes,
            namespace,
            ...(isPqSuite && input.pqKeyPassphrase !== undefined ? { passphrase: input.pqKeyPassphrase } : {}),
          })
        } catch (error) {
          if (error instanceof VaultHttpError) throw error
          const message = error instanceof Error ? error.message : ''
          if (isPqSuite && /passphrase|decrypt|tampered|unencrypted pq key/i.test(message)) {
            throw new VaultHttpError(
              403,
              'Could not unlock the post-quantum signing key. Check your PQ key passphrase and try again.',
            )
          }
          throw error
        }
        let normalizedKey: string
        try {
          normalizedKey = keyLine(signed.key)
        } catch {
          throw new VaultHttpError(403, 'Signer returned an invalid SSH public key.')
        }
        if (suiteTypeOf(normalizedKey) !== suite) {
          throw new VaultHttpError(
            403,
            `Signer returned a ${suiteTypeOf(normalizedKey) ?? 'unknown'} key, expected required suite ${suite}.`,
          )
        }
        if (seenKeys.has(normalizedKey)) {
          throw new VaultHttpError(403, 'Duplicate signing key returned across required suites.')
        }
        seenKeys.add(normalizedKey)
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
          throw new VaultHttpError(
            403,
            `Signature verification failed for ${suite}: ${sigCheck.reason ?? sigCheck.status}`,
          )
        }
        signatures.push({ person, key: normalizedKey, signature: signed.signature })
      }
      if (!signatures.some((s) => isHardwareSuite(s.key))) {
        throw new VaultHttpError(403, 'Release publication requires at least one FIDO2 hardware key signature.')
      }
      return signatures
    }

    // 3. Step 1 of xpscapes-node@1 sequence: GET /api/v1/health (verify protocol, origin, maxPackageBytes).
    const healthRes = await fetch(`${nodeUrl}/api/v1/health`, publishFetchInit())
    if (!healthRes.ok) {
      throw new VaultHttpError(502, `Node health check failed (${await readNodeError(healthRes)}).`)
    }
    const health = (await readBoundedJson(healthRes, PUBLISH_JSON_LIMIT)) as NodeHealthResponse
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
    if (health.requireHardware === true && !hasHardwareSuite(headEntry.suites)) {
      throw new VaultHttpError(403, 'Node requires a hardware key suite in the head of your identity key log.')
    }

    // 4. Step 2: POST /api/v1/identities to ensure our identity key log is up-to-date on node.
    const idRes = await fetch(
      `${nodeUrl}/api/v1/identities`,
      publishFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: loaded.wire }),
      }),
    )
    if (idRes.status === 409) {
      throw new VaultHttpError(409, `Node holds a newer or conflicting key log: ${await readNodeError(idRes)}`)
    }
    if (!idRes.ok) {
      throw new VaultHttpError(idRes.status, `Node rejected identity registration: ${await readNodeError(idRes)}`)
    }
    void idRes.body?.cancel().catch(() => {})

    // 5. Step 3: Check GET /api/v1/repos/${repoName}/meta; create repo if absent.
    const metaRes = await fetch(`${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/meta`, publishFetchInit())
    let repoExistedOnNode = false
    const targetBranch = requestedBranch
    let isPrimary = true
    let createdAt = new Date().toISOString()
    let targetProject: string
    let targetReleaseBranch: string
    let targetPolicy: OwnerPolicy
    let targetObjectFormat: GitObjectFormat
    let nodeLatest: NodeReleaseEntry | null = null

    const localMeta = this.publishedProjects.get(repoName)

    if (metaRes.status === 404) {
      targetObjectFormat = requestedObjectFormat ?? localMeta?.objectFormat ?? 'sha1'
      if (
        targetObjectFormat === 'sha256' &&
        (!Array.isArray(health.capabilities) || !health.capabilities.includes('git-sha256'))
      ) {
        throw new VaultHttpError(400, 'This node does not advertise Git SHA-256 repository support.')
      }
      if (localMeta && localMeta.branch === requestedBranch) {
        if (
          !localMeta.policy.owners.includes(person) ||
          this.checkpoints.get(localMeta.project, localMeta.releaseBranch)
        )
          throw new VaultHttpError(
            409,
            'The published branch is missing from this node. Restore it before publishing another release.',
          )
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

      // Ensure all required signing suites for this policy resolve locally before touching the hardware key.
      resolveSigningKeysForSuites(requiredSuitesForSigner(headEntry.suites, targetPolicy.requiredSuites))

      const createRecordBytes = encodeRepoCreateRecord({
        node: nodeOrigin,
        issued: new Date().toISOString(),
        name: repoName,
        owner: person,
        branch: targetBranch,
        project: targetProject,
        releaseBranch: targetReleaseBranch,
        policy: targetPolicy,
        ...(targetObjectFormat === 'sha256' ? { objectFormat: 'sha256' as const } : {}),
      })
      const createSig = await signHardware(createRecordBytes, REPO_CREATE_NAMESPACE)
      const createRes = await fetch(
        `${nodeUrl}/api/v1/repos`,
        publishFetchInit({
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
        }),
      )
      if (createRes.status !== 201) {
        throw new VaultHttpError(
          createRes.status,
          `Node rejected repository creation for ${repoName}: ${await readNodeError(createRes)}`,
        )
      }
      const created = (await readBoundedJson(createRes, PUBLISH_JSON_LIMIT)) as { createdAt?: string }
      this.publishedProjects.save({
        repo: repoName,
        project: targetProject,
        branch: targetBranch,
        releaseBranch: targetReleaseBranch,
        policy: targetPolicy,
        nodeUrl,
        createdAt: typeof created.createdAt === 'string' ? created.createdAt : new Date().toISOString(),
        objectFormat: targetObjectFormat,
      })
    } else if (metaRes.status === 200) {
      repoExistedOnNode = true
      const remoteMeta = (await readBoundedJson(metaRes, MAX_PROOF)) as NodeRepoMetaResponse
      if (remoteMeta.objectFormat === undefined) {
        targetObjectFormat = 'sha1'
      } else if (remoteMeta.objectFormat === 'sha1' || remoteMeta.objectFormat === 'sha256') {
        targetObjectFormat = remoteMeta.objectFormat
      } else {
        throw new VaultHttpError(502, 'Node returned an invalid Git objectFormat for this repository.')
      }
      if (requestedObjectFormat !== undefined && requestedObjectFormat !== targetObjectFormat) {
        throw new VaultHttpError(
          409,
          `Repository ${repoName} uses Git object format "${targetObjectFormat}", which conflicts with requested "${requestedObjectFormat}".`,
        )
      }
      const matches = [remoteMeta, ...(remoteMeta.branches ?? [])].filter((b) => b.branch === requestedBranch)
      const selected = matches[0]
      if (remoteMeta.name !== repoName || !selected || matches.length !== 1)
        throw new VaultHttpError(409, 'Select a single existing Git branch of this repository.')
      isPrimary = selected === remoteMeta
      targetProject = selected.project
      targetReleaseBranch = selected.releaseBranch
      targetPolicy = await readOwnerPolicy(selected.policy)
      if (typeof remoteMeta.createdAt === 'string') createdAt = remoteMeta.createdAt
    } else {
      throw new VaultHttpError(
        metaRes.status,
        `Could not inspect repository ${repoName} on node: ${await readNodeError(metaRes)}`,
      )
    }

    if (readerOf(targetProject) !== 'plain') {
      throw new VaultHttpError(
        422,
        'Vault does not sign releases under a grant yet. Use the creator CLI to sign releases for a role project.',
      )
    }
    // The repository's latest release can belong to another branch. Always select the exact stream.
    const target = {
      repo: repoName,
      project: targetProject,
      branch: targetBranch,
      releaseBranch: targetReleaseBranch,
      policy: targetPolicy,
      isPrimary,
      nodeUrl,
    }
    const publisher = { person, head }
    const evidence = repoExistedOnNode
      ? await publicationRecords(this.checkpoints, target, localMeta, person)
      : undefined
    if (repoExistedOnNode) {
      const response = await fetch(
        `${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/releases?branch=${encodeURIComponent(targetReleaseBranch)}&limit=1`,
        { redirect: 'error', signal: AbortSignal.timeout(15000) },
      )
      const index = (await readBoundedJson(response, MAX_PROOF)) as { latest?: unknown; total?: number }
      nodeLatest = index.latest ? parseNodeReleaseEntry(index.latest) : null
      if (index.total !== (nodeLatest ? nodeLatest.sequence + 1 : 0))
        throw new VaultHttpError(409, 'The server returned an incomplete release history for this branch.')
    }

    let authority = await publishTrust(this.checkpoints, target, publisher, evidence)
    const activeCheckpoint = await this.resolveNextReleasePointer(target, authority, nodeLatest)
    const sequence = activeCheckpoint ? activeCheckpoint.sequence + 1 : 0
    const previous = activeCheckpoint?.id ?? null
    if (activeCheckpoint && activeCheckpoint.segment !== null) {
      throw new VaultHttpError(
        422,
        'Vault does not sign releases under a grant yet. Use the creator CLI to sign releases for a role project.',
      )
    }
    const fields = authority.fields(
      activeCheckpoint
        ? {
            id: activeCheckpoint.id,
            sequence: activeCheckpoint.sequence,
            rotation: activeCheckpoint.rotation,
            segment: null,
          }
        : null,
    )
    authority.state.unchanged()
    if (authority.checkpoint && activeCheckpoint && authority.checkpoint.id !== activeCheckpoint.id) {
      // All intervening signed releases checked out. Commit only the final checkpoint.
      this.checkpoints.save(targetProject, targetReleaseBranch, activeCheckpoint)
      authority = await publishTrust(this.checkpoints, target, publisher, evidence)
    }

    // Resolve concrete signing keys for EVERY required suite BEFORE touching Git or the hardware signer.
    const releaseKeyPaths = resolveSigningKeysForSuites(authority.requiredSuites)

    // 7. Manage hidden bare Git repo, fetch from mirror if repo existed, commit unpacked.files via pure plumbing, push --signed.
    const gitBin = resolveHostBinary('git')
    const sshKeygenBin = resolveSshKeygen()
    const gitEnv = buildGitEnv(this.homeDir)
    const bareDir = safeVaultJoin(this.publishReposDir, `${repoName}.git`)

    if (!existsSync(join(bareDir, 'HEAD'))) {
      ensurePrivateDir(bareDir)
      await runGitChecked(
        gitBin,
        [
          'init',
          '--bare',
          '--quiet',
          `--object-format=${targetObjectFormat}`,
          `--initial-branch=${targetBranch}`,
          bareDir,
        ],
        {
          env: gitEnv,
          label: 'git init --bare',
        },
      )
      chmodSync(bareDir, 0o700)
    } else {
      const existingFormat = (
        await runGitChecked(gitBin, ['-C', bareDir, 'rev-parse', '--show-object-format'], {
          env: gitEnv,
          label: 'git rev-parse --show-object-format',
        })
      ).trim()
      if (existingFormat !== targetObjectFormat) {
        throw new VaultHttpError(
          409,
          `Local publish repository for ${repoName} uses Git object format "${existingFormat}", expected "${targetObjectFormat}".`,
        )
      }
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
      if (fetchRes.status !== 0 && nodeLatest !== null) {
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
    if (commit.algorithm !== targetObjectFormat) {
      throw new VaultHttpError(
        500,
        `Git commit used object format "${commit.algorithm}", expected "${targetObjectFormat}".`,
      )
    }

    const refName = `refs/heads/${targetBranch}`
    const updateRefArgs = parentCommit
      ? ['-C', bareDir, 'update-ref', refName, commit.id, parentCommit]
      : ['-C', bareDir, 'update-ref', refName, commit.id]
    await runGitChecked(gitBin, updateRefArgs, { env: gitEnv, label: 'git update-ref' })

    // Compute canonical SHA-256 tree1 sourceTree from the exact bare Git objects before pushing.
    let sourceTree: string
    try {
      sourceTree = (await readBareRepository(bareDir, commit.id, { algorithm: commit.algorithm })).tree
    } catch (error) {
      if (parentCommit) {
        await runGit(gitBin, ['-C', bareDir, 'update-ref', refName, parentCommit, commit.id], { env: gitEnv })
      } else {
        await runGit(gitBin, ['-C', bareDir, 'update-ref', '-d', refName, commit.id], { env: gitEnv })
      }
      if (error instanceof TreeFault) {
        throw new VaultHttpError(400, error.text || error.message)
      }
      if (error instanceof GitReadFault) {
        throw new VaultHttpError(500, error.message)
      }
      throw error
    }

    // Step 4: Signed Git push to node smart-HTTP endpoint.
    authority.state.unchanged()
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
      sourceTree,
      manifest: pkg.manifest,
      previous,
      sequence,
      ...fields,
      signers: [{ person, keylog: head }],
    }
    const releaseBytes = encodeRelease(releaseRecord)
    authority.state.unchanged()
    const releaseSigs = await signRequiredSuites(
      releaseBytes,
      RELEASE_NAMESPACE,
      authority.requiredSuites,
      releaseKeyPaths,
    )
    const proof: WireProof = {
      bytes: encodeB64(releaseBytes),
      signatures: releaseSigs,
    }

    // Self-verify release proof locally before uploading to the node.
    const localCheck = await verifyRelease(releaseBytes, proof.signatures, {
      ...authority.verify,
      ...(activeCheckpoint
        ? {
            checkpoint: {
              id: activeCheckpoint.id,
              sequence: activeCheckpoint.sequence,
              rotation: activeCheckpoint.rotation,
              segment: null,
            },
          }
        : {}),
      expected: {
        project: targetProject,
        branch: targetReleaseBranch,
        manifest: pkg.manifest,
        commit: { algorithm: commit.algorithm, id: commit.id },
        sourceTree,
      },
    })
    if (
      localCheck.status !== 'verified' ||
      !localCheck.id ||
      localCheck.rotation !== authority.top.rotation ||
      (activeCheckpoint && localCheck.freshness !== 'next')
    ) {
      throw new VaultHttpError(
        500,
        `Local release verification failed before upload: ${localCheck.reason ?? localCheck.status}`,
      )
    }
    authority.state.unchanged()
    const expectedReleaseId = localCheck.id

    // 8a. POST /api/v1/repos/${repoName}/uploads
    const uploadRes = await fetch(
      `${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/uploads`,
      publishFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof }),
      }),
    )
    if (uploadRes.status !== 201) {
      throw new VaultHttpError(uploadRes.status, `Node refused upload ticket: ${await readNodeError(uploadRes)}`)
    }
    const ticket = (await readBoundedJson(uploadRes, PUBLISH_JSON_LIMIT)) as {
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
    const putRes = await fetch(
      putUrl,
      publishFetchInit(
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: pkg.packageBytes,
        },
        UPLOAD_PUT_TIMEOUT_MS,
      ),
    )
    if (putRes.status !== 201) {
      throw new VaultHttpError(putRes.status, `Node rejected package upload: ${await readNodeError(putRes)}`)
    }
    const staged = (await readBoundedJson(putRes, PUBLISH_JSON_LIMIT)) as { manifest?: unknown; bytes?: unknown }
    if (staged.manifest !== pkg.manifest || staged.bytes !== pkg.packageBytes.byteLength) {
      throw new VaultHttpError(502, 'Node returned mismatched package upload confirmation.')
    }

    // 8c. POST /api/v1/repos/${repoName}/releases
    authority.state.unchanged()
    const relRes = await fetch(
      `${nodeUrl}/api/v1/repos/${encodeURIComponent(repoName)}/releases`,
      publishFetchInit({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof }),
      }),
    )
    if (relRes.status !== 201 && relRes.status !== 200) {
      throw new VaultHttpError(relRes.status, `Node rejected release publication: ${await readNodeError(relRes)}`)
    }
    const storedEntry = parseNodeReleaseEntry(await readBoundedJson(relRes, MAX_PROOF))
    if (
      storedEntry.id !== expectedReleaseId ||
      storedEntry.manifest !== pkg.manifest ||
      storedEntry.sequence !== sequence ||
      storedEntry.previous !== previous
    ) {
      throw new VaultHttpError(502, 'Node returned a release entry that does not match the signed release.')
    }

    // 9. Step 6: Fetch stored proof + trust from node, verify locally with openRelease(), advance CheckpointsRepo.
    const scapeUrl = resolveUrlOnNode(storedEntry.scapeUrl, nodeUrl)
    const proofUrl = resolveUrlOnNode(storedEntry.proofUrl, nodeUrl)
    const trustUrl = resolveUrlOnNode(storedEntry.trustUrl, nodeUrl)

    const [storedProofRes, storedTrustRes] = await Promise.all([
      fetch(proofUrl, publishFetchInit()),
      fetch(trustUrl, publishFetchInit()),
    ])
    if (!storedProofRes.ok || !storedTrustRes.ok) {
      throw new VaultHttpError(502, 'Could not fetch stored proof and trust artifacts from node after publish.')
    }
    const [storedProofText, storedTrust] = await Promise.all([
      readBoundedBytes(storedProofRes, MAX_PROOF).then((bytes) =>
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      ),
      readBoundedJson(storedTrustRes, MAX_PROOF),
    ])
    if (!storedTrust || typeof storedTrust !== 'object' || Array.isArray(storedTrust))
      throw new VaultHttpError(502, 'The server returned an invalid release trust file.')
    authority.state.unchanged()
    const confirmed = await publishTrust(
      this.checkpoints,
      target,
      publisher,
      evidence,
      storedTrust as Record<string, unknown>,
    )
    const confirmNow = new Date()
    let opened
    try {
      opened = await openRelease(pkg.packageBytes, storedProofText, confirmed.state.reading.trust, pkg.manifest, {
        chosenHere: confirmed.state.follow,
        now: confirmNow,
      })
    } catch (error) {
      throw new VaultHttpError(
        502,
        `Post-publish openRelease verification failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (
      opened.release.id !== expectedReleaseId ||
      opened.rotation !== authority.top.rotation ||
      opened.policy.id !== fields.policy ||
      opened.release.sequence !== sequence ||
      opened.release.sourceTree !== sourceTree ||
      opened.item.id !== pkg.manifest ||
      opened.project !== targetProject ||
      opened.branch !== targetReleaseBranch
    ) {
      throw new VaultHttpError(502, 'Post-publish verified release does not match the published claim.')
    }

    authority.state.unchanged()
    await confirmed.state.accept(opened, confirmNow)
    if (repoExistedOnNode && !localMeta)
      this.publishedProjects.save({
        repo: repoName,
        project: targetProject,
        branch: targetBranch,
        releaseBranch: targetReleaseBranch,
        policy: targetPolicy,
        nodeUrl,
        createdAt,
        objectFormat: targetObjectFormat,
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
      sourceTree,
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

  private async resolveNextReleasePointer(
    target: { nodeUrl: string; repo: string; project: string; releaseBranch: string },
    authority: Awaited<ReturnType<typeof publishTrust>>,
    latest: NodeReleaseEntry | null,
  ): Promise<StoredCheckpoint | null> {
    const { nodeUrl, repo, project, releaseBranch: branch } = target
    const saved = this.checkpoints.get(project, branch)
    if (saved && (!latest || latest.sequence < saved.sequence))
      throw new VaultHttpError(409, 'The server is behind the saved release. Refusing rollback.')
    if (!latest) return null
    if (saved && saved.sequence === latest.sequence && (saved.id !== latest.id || saved.manifest !== latest.manifest))
      throw new VaultHttpError(409, 'The server and Vault have conflicting releases at the same sequence.')

    const entries: NodeReleaseEntry[] = []
    const signal = AbortSignal.timeout(120000)
    if (saved && latest.sequence > saved.sequence + 1) {
      if (latest.sequence - saved.sequence > MAX_LATER_PROOFS)
        throw new VaultHttpError(409, 'Verify and accept an intermediate release in Vault before publishing.')
      let cursor = saved.sequence
      while (cursor < latest.sequence) {
        const url = `${nodeUrl}/api/v1/repos/${encodeURIComponent(repo)}/releases?branch=${encodeURIComponent(branch)}&cursor=${cursor}&limit=100`
        const page = (await readBoundedJson(await fetch(url, { redirect: 'error', signal }), MAX_PROOF)) as {
          releases?: unknown[]
          nextCursor?: number | null
        }
        if (!Array.isArray(page.releases) || !page.releases.length || page.releases.length > 100)
          throw new VaultHttpError(409, 'The release history is incomplete.')
        for (const raw of page.releases) {
          const entry = parseNodeReleaseEntry(raw)
          if (entry.sequence !== cursor + 1 || entry.sequence > latest.sequence)
            throw new VaultHttpError(409, 'The release history skips a release or changed during publication.')
          cursor = entry.sequence
          entries.push(entry)
        }
        if (page.nextCursor !== (cursor === latest.sequence ? null : cursor))
          throw new VaultHttpError(409, 'The release history changed. Check it again.')
      }
      if (entries.at(-1)?.id !== latest.id || entries.at(-1)?.manifest !== latest.manifest)
        throw new VaultHttpError(409, 'The release history ends at a different release.')
    } else entries.push(latest)

    const proofs: { bytes: Uint8Array<ArrayBuffer>; signatures: readonly ReleaseSignature[] }[] = []
    let remaining = MAX_LATER_TOTAL
    for (const entry of entries) {
      const url = resolveUrlOnNode(entry.proofUrl, nodeUrl)
      const proof = (await readBoundedJson(await fetch(url, { redirect: 'error', signal }), MAX_PROOF, (n) => {
        remaining -= n
        if (remaining < 0)
          throw new VaultHttpError(409, 'Verify an intermediate release first. The proofs exceed 32 MiB.')
      })) as Partial<WireProof>
      if (
        typeof proof.bytes !== 'string' ||
        !Array.isArray(proof.signatures) ||
        !proof.signatures.length ||
        proof.signatures.length > MAX_RELEASE_SIGNATURES
      )
        throw new VaultHttpError(502, 'The server returned a malformed release proof.')
      proofs.push({ bytes: decodeB64(proof.bytes), signatures: proof.signatures })
    }

    let checkpoint = saved
    for (const [i, entry] of entries.entries()) {
      const proof = proofs[i]!
      if (checkpoint && checkpoint.segment !== null) {
        throw new VaultHttpError(
          422,
          'Vault does not sign releases under a grant yet. Use the creator CLI to sign releases for a role project.',
        )
      }
      const check = await verifyRelease(proof.bytes, proof.signatures, {
        ...authority.verify,
        expected: { project, branch, manifest: entry.manifest },
        checkpoint: checkpoint
          ? { id: checkpoint.id, sequence: checkpoint.sequence, rotation: checkpoint.rotation, segment: null }
          : undefined,
        later: proofs.slice(i + 1).map((p) => p.bytes),
      })
      if (
        check.status !== 'verified' ||
        check.id !== entry.id ||
        !check.policy ||
        check.rotation === undefined ||
        (checkpoint && !['same', 'next', 'resolved'].includes(check.freshness))
      )
        throw new VaultHttpError(
          409,
          'Cannot verify the previous release. Check the ownership records and saved release.',
        )
      const claim = decodeRecord(proof.bytes) as unknown as Release
      if (claim.sequence !== entry.sequence || claim.previous !== entry.previous)
        throw new VaultHttpError(409, 'The release list differs from the signed history.')
      checkpoint = {
        project,
        branch,
        policy: check.policy.id,
        rotation: check.rotation,
        segment: null,
        id: check.id,
        sequence: claim.sequence,
        manifest: entry.manifest,
        updatedAt: new Date().toISOString(),
      }
    }
    return checkpoint
  }
}
