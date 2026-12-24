import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  HEAD_NAMESPACE,
  MAX_PROOF,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  ROOT_BOOTSTRAP,
  XPSCAPES_APPLICATION,
  MAX_TRUST_CHANGES,
  MAX_TRUST_LOGS,
  countedSigners,
  coversScope,
  decodeBootstrapHex,
  decodeRecord,
  decodeRelease,
  decodeRotation,
  followScope,
  loadBootstrapHex,
  mergeLogs,
  readPublicKey,
  recordId,
  verifyLog,
  verifySignature,
  type Forked,
  type HeadFile,
  type LoadedBootstrap,
  type LogState,
  type OfferedLog,
  type ReleaseSignature,
  type RootBootstrap,
  type RootRef,
  type ScopeWalkValid,
  type Signed,
} from '../../../deps.ts'
import { readKeyFile, type KeyFile } from '../../identity/_domain/keys.ts'
import { contactRecord, listContacts, logField } from '../../identity/_repo/contacts.ts'
import {
  deviceKeys,
  hasIdentity,
  loadIdentity,
  readBranchLogs,
  readFollow,
  type Identity,
} from '../../identity/_repo/home.ts'
import { nodeAddress } from '../../identity/_schemas/config.ts'
import { logFromJson } from '../../identity/_schemas/keylog.ts'
import { MAX_OWNERS_FILE, ownersFileFromJson } from '../../owners/_schemas/owners-file.ts'
import { MAX_TIP_BYTES, MAX_TIP_PROOFS } from '../../owners/_services/folder.ts'
import { nodeClient } from '../../publish/_services/node.ts'
import { proofFromJson } from '../../release/_schemas/proof.ts'
import { fromBase64 } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { PERSON } from '../../shared/_domain/shape.ts'
import { parseJson, readText } from '../../shared/_services/files.ts'
import { clockDrifted } from '../_domain/carry.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import { parseRootJson, type ParsedRootFile } from '../_schemas/files.ts'
import type { ChannelSnapshot } from '../_repo/channel.ts'
import {
  listTrackedScopePlaces,
  readRootAt,
  readScopeFiles,
  readScopeHeads,
  readScopeRecords,
  readStoredRoot,
} from '../_repo/store.ts'

/**
 * Shared services for the `xpscapes scope` command family and scoped operations in `owners`, `verify`,
 * `sign`, and `doctor`.
 */

const OWNERS_FILE_PATTERN = /^owners-[a-z0-9-]+\.json$/

/** Extracts repeated two-token flags like `--end <project> <branch>` before `readArgs`. */
export function extractPairFlag(
  argv: readonly string[],
  flag: string,
): { pairs: { project: string; branch: string }[]; rest: string[] } {
  const pairs: { project: string; branch: string }[] = []
  const rest: string[] = []
  let afterDoubleDash = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (afterDoubleDash) {
      rest.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      rest.push(token)
      continue
    }
    if (token === flag) {
      const first = argv[i + 1]
      const second = argv[i + 2]
      if (first === undefined || first.startsWith('-')) {
        throw wrongUse(`${flag} takes a project and a branch: ${flag} <project> <branch>.`)
      }
      if (second !== undefined && !second.startsWith('-')) {
        pairs.push({ project: first, branch: second })
        i += 2
        continue
      }
      const parts = first.trim().split(/\s+/)
      if (parts.length === 2) {
        pairs.push({ project: parts[0]!, branch: parts[1]! })
        i += 1
        continue
      }
      throw wrongUse(`${flag} takes a project and a branch: ${flag} <project> <branch>.`)
    }
    if (token.startsWith(flag + '=')) {
      const parts = token
        .slice(flag.length + 1)
        .trim()
        .split(/\s+/)
      if (parts.length !== 2) {
        throw wrongUse(`${flag} takes a project and a branch: ${flag} <project> <branch>.`)
      }
      pairs.push({ project: parts[0]!, branch: parts[1]! })
      continue
    }
    rest.push(token)
  }
  return { pairs, rest }
}

/** Splits repeated or comma/space-delimited list options (e.g. `--heads`, `--head-signers`, `--bounds-owners`). */
export function splitListValues(values: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of values) {
    for (const part of raw.split(/[,\s]+/)) {
      const trimmed = part.trim()
      if (trimmed) out.push(trimmed)
    }
  }
  return out
}

/** Extracts multi-token list flags (e.g. `--heads a.json b.json`) while keeping `--heads a.json --heads b.json` valid. */
export function normalizeListFlags(argv: readonly string[], flags: readonly string[]): string[] {
  const flagSet = new Set(flags)
  const out: string[] = []
  let afterDoubleDash = false
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (afterDoubleDash) {
      out.push(token)
      continue
    }
    if (token === '--') {
      afterDoubleDash = true
      out.push(token)
      continue
    }
    if (flagSet.has(token)) {
      let consumed = 0
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) {
        out.push(token, argv[i + 1]!)
        i++
        consumed++
      }
      if (consumed === 0) out.push(token)
      continue
    }
    out.push(token)
  }
  return out
}

/** Reads a verified key log from `me`, a `keylog1:` contact ID, or a file path. */
export async function readKeyLogArg(
  env: Env,
  arg: string,
): Promise<{ person: string; log: Signed[]; state: LogState }> {
  if (arg === 'me') {
    const id = await loadIdentity(env.home)
    return { person: id.config.person, log: id.log, state: id.state }
  }
  if (PERSON.test(arg)) {
    if (hasIdentity(env.home)) {
      const id = await loadIdentity(env.home)
      if (id.config.person === arg) return { person: id.config.person, log: id.log, state: id.state }
    }
    const contact = await contactRecord(env.home, arg)
    if (!contact) {
      throw new Failure(
        `You do not have the key log of ${arg}. Add this person with xpscapes contact add, or pass their key log file.`,
      )
    }
    return { person: contact.person, log: contact.log, state: contact.state }
  }
  const fullPath = resolve(env.cwd, arg)
  const content = readText(fullPath, MAX_PROOF, 'key log file')
  const parsed = parseJson(content, `key log file ${plain(arg)}`)
  let log: Signed[]
  try {
    if (Array.isArray(parsed)) {
      log = logFromJson(parsed)
    } else if (typeof parsed === 'object' && parsed !== null && 'log' in parsed) {
      log = logField(parsed)
    } else if (typeof parsed === 'object' && parsed !== null && 'keylog' in parsed) {
      log = logFromJson((parsed as Record<string, unknown>).keylog)
    } else {
      throw new Error('The file holds no key log array.')
    }
  } catch (error) {
    throw new Failure(`The key log file ${plain(arg)} cannot be read: ${plain(reason(error))}`)
  }
  const checked = await verifyLog(log)
  if (checked.status !== 'valid') {
    throw new Failure(`The key log in ${plain(arg)} is not valid: ${plain(checked.reason)}`)
  }
  return { person: checked.state.person, log, state: checked.state }
}

/** Loads a `ParsedRootFile` from a canonical bootstrap hex string. */
export async function parsedFromBootstrapHex(hex: string): Promise<ParsedRootFile> {
  const bytes = decodeBootstrapHex(hex)
  const loaded = await loadBootstrapHex(hex)
  const bootstrap = decodeRecord(bytes) as unknown as RootBootstrap
  return { bootstrap, bytes, hex: Buffer.from(bytes).toString('hex'), loaded }
}

/** Searches `explicitRoot` or `cwd` and its parent directories for a `root.json` file. */
export async function findRootWorkspace(
  cwd: string,
  explicitRoot?: string,
): Promise<{ workspaceDir: string; rootPath: string; root: ParsedRootFile } | undefined> {
  if (explicitRoot !== undefined) {
    const rootPath = resolve(cwd, explicitRoot)
    const root = await readRootAt(rootPath)
    return { workspaceDir: dirname(rootPath), rootPath, root }
  }
  let dir = resolve(cwd)
  while (true) {
    const candidate = join(dir, 'root.json')
    if (existsSync(candidate)) {
      const root = await readRootAt(candidate)
      return { workspaceDir: dir, rootPath: candidate, root }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Resolves the root bootstrap for READER commands (`verify`, `verify --reset`, `scope fetch`, `scope status`,
 * and reader checks in `doctor`).
 *
 * One-source root rule: readers take the root ONLY from the built-in root (`env.bootstrap` in automated tests,
 * else `ROOT_BOOTSTRAP`). Readers NEVER accept `--root`, NEVER read `root.json` from `cwd` or ancestor folders,
 * and NEVER use a stored `root.json` as a root source.
 *
 * A stored `$XPSCAPES_HOME/releases/<project>/<branch>/root.json` acts ONLY as a guard: if one already exists
 * for another root, this refuses with the exact stored-root mismatch message and writes nothing.
 */
export async function resolveReaderBootstrap(
  env: Env,
  project?: string,
  branch?: string,
): Promise<{ root: ParsedRootFile; source: 'built-in' } | null> {
  const hex = env.bootstrap !== undefined ? env.bootstrap : ROOT_BOOTSTRAP
  if (hex === null) return null
  const builtIn = await parsedFromBootstrapHex(hex)
  const checkProject = project ?? builtIn.loaded.pin.project
  const checkBranch = branch ?? builtIn.loaded.pin.branch
  const stored = await readStoredRoot(env.home, checkProject, checkBranch)
  if (stored !== undefined) {
    const pinned: RootRef = {
      project: stored.loaded.pin.project,
      branch: stored.loaded.pin.branch,
      chain: stored.loaded.pin.first.id,
    }
    const incoming: RootRef = {
      project: builtIn.loaded.pin.project,
      branch: builtIn.loaded.pin.branch,
      chain: builtIn.loaded.pin.first.id,
    }
    const same =
      pinned.project === incoming.project &&
      pinned.branch === incoming.branch &&
      pinned.chain === incoming.chain &&
      stored.hex === builtIn.hex
    if (!same) throw new Failure(SCOPE_REFUSE.otherRoot(pinned))
  }
  return { root: builtIn, source: 'built-in' }
}

/**
 * Resolves the root bootstrap for AUTHOR commands (`sign` in a role project, which authors records and never
 * accepts a release). Official registry (`registry:xpscapes`, `main`) remains pinned to the built-in root and
 * refuses `--root` overrides.
 */
export async function resolveAuthorBootstrap(
  env: Env,
  project: string,
  branch: string,
  explicitRoot?: string,
): Promise<{ root: ParsedRootFile; source: string } | null> {
  if (project === OFFICIAL_REGISTRY_PROJECT && branch === OFFICIAL_REGISTRY_BRANCH) {
    if (explicitRoot !== undefined) {
      throw new Failure('The official registry root is pinned in this program and cannot be overridden with --root.')
    }
    const hex = env.bootstrap !== undefined ? env.bootstrap : ROOT_BOOTSTRAP
    if (hex === null) return null
    return { root: await parsedFromBootstrapHex(hex), source: 'built-in' }
  }
  if (explicitRoot !== undefined) {
    const rootPath = resolve(env.cwd, explicitRoot)
    return { root: await readRootAt(rootPath), source: plain(explicitRoot) }
  }
  const hex = env.bootstrap !== undefined ? env.bootstrap : ROOT_BOOTSTRAP
  if (hex !== null) return { root: await parsedFromBootstrapHex(hex), source: 'built-in' }
  const stored = await readStoredRoot(env.home, project, branch)
  if (stored !== undefined) return { root: stored, source: 'stored root.json' }
  const found = await findRootWorkspace(env.cwd)
  if (found !== undefined) return { root: found.root, source: found.rootPath }
  return null
}

/** Resolves the root file and workspace directory for `xpscapes scope` management commands. */
export async function resolveRootForCommand(
  env: Env,
  explicitRoot?: string,
  targetScope?: { project: string; branch: string },
): Promise<{ workspaceDir: string; rootPath?: string; root: ParsedRootFile }> {
  const found = await findRootWorkspace(env.cwd, explicitRoot)
  if (found) return found
  if (targetScope) {
    const stored = await readStoredRoot(env.home, targetScope.project, targetScope.branch)
    if (stored) return { workspaceDir: env.cwd, root: stored }
  }
  const tracked = await listTrackedScopePlaces(env.home)
  const distinctRoots = new Map<string, ParsedRootFile>()
  for (const place of tracked) distinctRoots.set(place.root.hex, place.root)
  if (distinctRoots.size === 1) {
    return { workspaceDir: env.cwd, root: [...distinctRoots.values()][0]! }
  }
  const hex = env.bootstrap !== undefined ? env.bootstrap : ROOT_BOOTSTRAP
  if (hex !== null) {
    return { workspaceDir: env.cwd, root: await parsedFromBootstrapHex(hex) }
  }
  throw new Failure('No root.json found. Run this command in a root folder, or pass --root <file>.')
}

/** Reads every `owners-*.json` record file in `workspaceDir/releases/` regardless of branch (for root + delegate records). */
async function readAllOwnersFiles(
  workspaceDir: string,
): Promise<{ records: Uint8Array[]; logs: { log: Signed[]; state: LogState; source: string }[] }> {
  const dir = join(workspaceDir, 'releases')
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat?.isDirectory()) return { records: [], logs: [] }
  const records: Uint8Array[] = []
  const logs: { log: Signed[]; state: LogState; source: string }[] = []
  for (const name of readdirSync(dir)
    .filter((f) => OWNERS_FILE_PATTERN.test(f))
    .toSorted()) {
    try {
      const content = readText(join(dir, name), MAX_OWNERS_FILE, 'owners file')
      const parsed = ownersFileFromJson(parseJson(content, `releases/${name}`))
      records.push(parsed.record)
      for (const entries of parsed.logs) {
        const checked = await verifyLog(entries)
        if (checked.status === 'valid') logs.push({ log: entries, state: checked.state, source: `releases/${name}` })
      }
    } catch {
      // Malformed file ignored here; dedicated commands report file problems.
    }
  }
  return { records, logs }
}

/** Extracts the verified first-entry key logs from a `RootBootstrap`. */
export async function bootstrapSignedLogs(bootstrap: RootBootstrap): Promise<{ log: Signed[]; state: LogState }[]> {
  const out: { log: Signed[]; state: LogState }[] = []
  for (const item of bootstrap.logs) {
    const entries: Signed[] = [{ bytes: fromBase64(item.bytes), signatures: [...item.signatures] }]
    const checked = await verifyLog(entries)
    if (checked.status === 'valid') out.push({ log: entries, state: checked.state })
  }
  return out
}

export interface ScopeWorkspace {
  pin: LoadedBootstrap['pin']
  rootRef: RootRef
  records: Uint8Array[]
  recordsById: Map<string, Uint8Array>
  heads: HeadFile[]
  logs: Map<string, LogState>
  signed: Map<string, Signed[]>
  trusted: Map<string, LogState>
  forked: Forked[]
  names: Map<string, string>
  follow: string[]
  rootFollow: string[]
}

/**
 * Loads all trusted and offered key logs, records, heads, and follow picks for a root and optional target scope.
 * Merges every key log copy through `mergeLogs` (keeping trusted copies and continuing offered copies only).
 */
export async function loadScopeWorkspace(
  env: Env,
  root: ParsedRootFile,
  options: {
    workspaceDir?: string
    project?: string
    branch?: string
    identity?: Identity
    channel?: ChannelSnapshot
    extraRecords?: readonly Uint8Array[]
    extraHeads?: readonly HeadFile[]
    extraLogs?: readonly { log: readonly Signed[]; state: LogState; source: string }[]
  } = {},
): Promise<ScopeWorkspace> {
  const { pin } = root.loaded
  const rootRef: RootRef = { project: pin.project, branch: pin.branch, chain: pin.first.id }
  const identity = options.identity ?? (hasIdentity(env.home) ? await loadIdentity(env.home) : undefined)

  const trusted = new Map<string, LogState>()
  const offered: OfferedLog[] = []
  const signedByKey = new Map<string, Signed[]>()
  const names = new Map<string, string>()

  const rememberSigned = (state: LogState, log: readonly Signed[]) => {
    const key = `${state.person} ${state.head}`
    if (!signedByKey.has(key)) signedByKey.set(key, [...log])
  }
  const addTrusted = (state: LogState, log: readonly Signed[], source: string) => {
    rememberSigned(state, log)
    if (!trusted.has(state.person)) {
      trusted.set(state.person, state)
    } else {
      offered.push({ state, source })
    }
  }
  const addOffered = (state: LogState, log: readonly Signed[], source: string) => {
    rememberSigned(state, log)
    offered.push({ state, source })
  }

  // 1. Trusted logs: own identity, contacts, branch logs.json (root & scope), bootstrap first entries.
  if (identity) addTrusted(identity.state, identity.log, 'your key log')
  for (const contact of await listContacts(env.home)) {
    if ('problem' in contact) continue
    if (contact.name) names.set(contact.person, contact.name)
    addTrusted(contact.state, contact.log, 'your contacts')
  }
  for (const item of await readBranchLogs(env.home, rootRef.project, rootRef.branch)) {
    addTrusted(item.state, item.log, 'root logs.json')
  }
  if (options.project && options.branch) {
    for (const item of await readBranchLogs(env.home, options.project, options.branch)) {
      addTrusted(item.state, item.log, 'scope logs.json')
    }
  }
  for (const item of await bootstrapSignedLogs(root.bootstrap)) {
    addTrusted(item.state, item.log, 'root.json')
  }

  // 2. Offered logs & records from channel, private store, workspace releases/, and extras.
  const recordsById = new Map<string, Uint8Array>()
  const addRecord = async (raw: Uint8Array) => {
    const id = await recordId('stmt1', raw)
    if (!recordsById.has(id)) recordsById.set(id, raw)
  }

  for (const raw of readScopeRecords(env.home, rootRef.project, rootRef.branch)) await addRecord(raw)
  if (options.project && options.branch) {
    for (const raw of readScopeRecords(env.home, options.project, options.branch)) await addRecord(raw)
  }

  if (options.channel) {
    for (const raw of options.channel.records) await addRecord(raw)
    for (const item of options.channel.logs) addOffered(item.state, item.log, 'root-acts channel')
  }

  if (options.workspaceDir) {
    const ownersFiles = await readAllOwnersFiles(options.workspaceDir)
    for (const raw of ownersFiles.records) await addRecord(raw)
    for (const item of ownersFiles.logs) addOffered(item.state, item.log, item.source)

    const scopeFiles = await readScopeFiles(options.workspaceDir, rootRef)
    for (const entry of scopeFiles.entries) {
      await addRecord(entry.bytes)
      for (const item of entry.logs) addOffered(item.state, item.log, `releases/${entry.file}`)
    }
  }

  for (const raw of options.extraRecords ?? []) await addRecord(raw)
  for (const item of options.extraLogs ?? []) addOffered(item.state, item.log, item.source)

  const merged = mergeLogs(trusted, offered)
  const signed = new Map<string, Signed[]>()
  for (const [person, state] of merged.logs) {
    const copy = signedByKey.get(`${person} ${state.head}`)
    if (copy) signed.set(person, copy)
  }

  // Heads from private root store, scope store, and extras (deduplicated by statement ID + signatures).
  const heads: HeadFile[] = [
    ...readScopeHeads(env.home, rootRef.project, rootRef.branch),
    ...(options.project && options.branch ? readScopeHeads(env.home, options.project, options.branch) : []),
    ...(options.extraHeads ?? []),
  ]

  const rootFollow = readFollow(env.home, rootRef.project, rootRef.branch)
  const scopeFollow = options.project && options.branch ? readFollow(env.home, options.project, options.branch) : []
  const follow = [...new Set([...rootFollow, ...scopeFollow])].toSorted()

  return {
    pin,
    rootRef,
    records: [...recordsById.values()],
    recordsById,
    heads,
    logs: merged.logs,
    signed,
    trusted,
    forked: merged.forked,
    names,
    follow,
    rootFollow,
  }
}

/** Resolves deduplicated, validated node addresses for a scope command. */
export function nodesForScope(
  env: Env,
  identity: Identity | undefined,
  explicitNodes: readonly string[],
  offline: boolean,
  extraNodes: readonly string[] = [],
): string[] {
  if (offline) {
    if (explicitNodes.length) throw wrongUse('--offline does not go with --node.')
    return []
  }
  const seedRaw = env.vars.XPSCAPES_SEED_NODES ?? ''
  const seeds = seedRaw ? splitListValues([seedRaw]) : []
  const raw = [...explicitNodes, ...(identity?.config.nodes ?? []), ...extraNodes, ...seeds]
  const out: string[] = []
  for (const item of raw) {
    let addr: string
    try {
      addr = nodeAddress(item)
    } catch (error) {
      throw wrongUse(reason(error))
    }
    if (!out.includes(addr)) out.push(addr)
  }
  return out
}

/**
 * Checks local clock against each reachable node's clock (from `Date` header or `/api/v1/health`).
 * Refuses with the exact 5-minute clock-skew message whenever any reachable node differs by more than 5 minutes.
 */
export async function checkNodesClock(
  env: Env,
  nodes: readonly string[],
  options: { ignoreUnreachable?: boolean } = {},
): Promise<void> {
  const localNow = env.now()
  for (const node of nodes) {
    let nodeMs: number | undefined
    try {
      nodeMs = await nodeClient(env.fetch, node).clock()
    } catch (error) {
      if (options.ignoreUnreachable) continue
      throw error
    }
    if (nodeMs !== undefined && clockDrifted(localNow, nodeMs)) {
      throw new Failure(SCOPE_REFUSE.clockSkew())
    }
  }
}

/** One held release found in a `releases/*.proof.json` file. */
export interface HeldRelease {
  id: string
  sequence: number
  manifest: string
  bytes: Uint8Array
  signatures: ReleaseSignature[]
  file: string
}

/**
 * Finds a release of `(project, branch)` with ID `releaseId` in `releases/*.proof.json` of `searchDirs`.
 * Refuses with the exact cut-not-held text when no matching proof is held locally.
 */
export async function findHeldRelease(
  searchDirs: readonly string[],
  project: string,
  branch: string,
  releaseId: string,
): Promise<HeldRelease> {
  const checkedDirs = new Set<string>()
  for (const base of searchDirs) {
    const folder = join(resolve(base), 'releases')
    if (checkedDirs.has(folder)) continue
    checkedDirs.add(folder)
    let names: string[]
    try {
      names = readdirSync(folder).filter((item) => item.endsWith('.proof.json'))
    } catch {
      continue
    }
    if (names.length > MAX_TIP_PROOFS) continue
    let total = 0
    for (const name of names) {
      const full = join(folder, name)
      const stat = lstatSync(full, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MAX_PROOF) continue
      total += stat.size
      if (total > MAX_TIP_BYTES) break
      try {
        const proof = proofFromJson(parseJson(readText(full, MAX_PROOF, 'proof'), `proof ${name}`))
        const id = await recordId('stmt1', proof.bytes)
        if (id !== releaseId) continue
        const release = decodeRelease(proof.bytes)
        if (release.project !== project || release.branch !== branch) continue
        return {
          id,
          sequence: release.sequence,
          manifest: release.manifest,
          bytes: proof.bytes,
          signatures: proof.signatures,
          file: full,
        }
      } catch {
        // Ignore unreadable proof files while scanning.
      }
    }
  }
  throw new Failure(SCOPE_REFUSE.cutNotHeld())
}

/**
 * Signs canonical head bytes using `HEAD_NAMESPACE` (`xpscapes-scope-head@1`).
 * Head signing is an unattended/non-human act, so verification uses `present: false, verified: false`.
 */
export async function signHeadBytes(
  env: Env,
  identity: Identity,
  headBytes: Uint8Array,
  explicitKeyPath?: string,
): Promise<HeadFile> {
  const devices = identity.state.entries.at(-1)!.entry.devices
  let key: KeyFile | undefined
  if (explicitKeyPath !== undefined) {
    const candidate = readKeyFile(resolve(env.cwd, explicitKeyPath))
    if (!devices.includes(candidate.line)) {
      throw new Failure(`${plain(candidate.path)} is not a device key at the head of your key log.`)
    }
    key = candidate
  } else {
    key = deviceKeys(identity).find((candidate) => devices.includes(candidate.line) && env.signer.holds(candidate))
  }
  if (!key) {
    throw new Failure('No usable device key file is configured on this computer to sign a scope head.')
  }
  if (!env.signer.holds(key)) {
    throw new Failure(`The private key file ${plain(key.path)} is not on this computer.`)
  }
  const refusal = env.signer.refusal?.(key)
  if (refusal !== undefined) throw new Failure(refusal)
  const signature = await env.signer.sign(key, HEAD_NAMESPACE, headBytes)
  const checked = await verifySignature(signature, headBytes, {
    namespace: HEAD_NAMESPACE,
    key: readPublicKey(key.line).blob,
    application: XPSCAPES_APPLICATION,
    present: false,
    verified: false,
  })
  if (checked.status !== 'valid') {
    throw new Failure(`The head signature of ${plain(key.path)} is not good: ${plain(checked.reason)}`)
  }
  return {
    bytes: headBytes,
    signatures: [{ person: identity.config.person, key: key.line, signature }],
  }
}

/** Returns all configured local public key lines of `identity` (primary, backup, pq) for key-separation warnings. */
export function localKeyLines(identity: Identity | undefined): string[] {
  if (!identity) return []
  const lines: string[] = []
  for (const key of deviceKeys(identity)) lines.push(key.line)
  return lines
}

/** Returns a map of person -> current device key lines across all merged logs. */
export function personDeviceMap(logs: ReadonlyMap<string, LogState>): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const [person, state] of logs) {
    const devices = state.entries.at(-1)?.entry.devices ?? []
    out.set(person, [...devices])
  }
  return out
}

/**
 * Returns the `expires` timestamp of the newest counted head covering the open segment of `walk`,
 * or `null` when none covers it. When `onlyLiveAt` is provided, skips expired heads.
 */
export async function newestCoveringHeadExpires(
  walk: ScopeWalkValid,
  logs: ReadonlyMap<string, LogState>,
  onlyLiveAt?: Date,
): Promise<string | null> {
  const open = walk.segments.find((seg) => seg.closedBy === null)
  if (!open) return null
  const headSigners = walk.rootSteps.at(-1)?.policy.headSigners
  if (!headSigners) return null
  let newest: string | null = null
  let newestMs = -Infinity
  for (const h of walk.heads) {
    const ms = Date.parse(h.head.expires)
    if (onlyLiveAt !== undefined && ms <= onlyLiveAt.getTime()) continue
    const count = await countedSigners(h.head, h.signatures, logs, headSigners)
    if (!coversScope(h.head, count.counted, headSigners, walk.input.project, walk.input.branch, open)) continue
    if (ms > newestMs) {
      newestMs = ms
      newest = h.head.expires
    }
  }
  return newest
}

/** Helper to check if a `root.json` file exists directly in `dir`. */
export function hasRootFile(dir: string): boolean {
  return existsSync(join(dir, 'root.json'))
}

/** Reads `root.json` directly in `dir` if present. */
export async function readRootInDir(dir: string): Promise<ParsedRootFile | undefined> {
  const path = join(dir, 'root.json')
  if (!existsSync(path)) return undefined
  return parseRootJson(readText(path, 4 * 1024 * 1024, 'root file'), path)
}

/**
 * The key logs and the records of a scoped trust file of `project` `branch`, within the limits of a trust file
 * (MAX_TRUST_LOGS logs, MAX_TRUST_CHANGES records), with the ones that the walk needs first: the owners and head
 * signers of the root and of each root step, the owners of the delegate and the bounds of each grant, the owners of
 * each change of owners of the root and of this place, and `signers` (the signers of a release). Then the others:
 * the logs in the order of the person IDs, the records as the workspace holds them. `verify` builds its trust file
 * with them, and a role `sign` counts with the same logs, so both give the same answer. `essential` says which
 * ones a trust file may never drop to fit its size.
 */
export async function trustMaterial(
  ws: ScopeWorkspace,
  project: string,
  branch: string,
  signers: readonly string[] = [],
): Promise<{
  persons: string[]
  records: Uint8Array[]
  essentialPersons: Set<string>
  essentialRecords: Set<Uint8Array>
}> {
  const persons = new Set<string>([...ws.pin.first.owners, ...(ws.pin.first.headSigners?.owners ?? []), ...signers])
  const ids = new Set<string>(ws.follow)
  const walk = await followScope({
    pin: ws.pin,
    records: ws.records,
    heads: ws.heads,
    logs: ws.logs,
    project,
    branch,
    follow: ws.follow,
  })
  if (walk.status === 'valid') {
    for (const step of walk.rootSteps) {
      for (const owner of step.policy.owners) persons.add(owner)
      for (const owner of step.policy.headSigners?.owners ?? []) persons.add(owner)
      if (step.rotation !== null) ids.add(step.rotation)
    }
    for (const id of walk.chain) ids.add(id)
    for (const segment of walk.segments) {
      for (const owner of segment.delegate.owners) persons.add(owner)
      for (const owner of segment.rotation?.allowedOwners ?? []) persons.add(owner)
    }
  }
  const places = new Set([`${ws.rootRef.project} ${ws.rootRef.branch}`, `${project} ${branch}`])
  for (const [id, bytes] of ws.recordsById) {
    let change: ReturnType<typeof decodeRotation>
    try {
      change = decodeRotation(bytes)
    } catch {
      continue
    }
    if (!places.has(`${change.project} ${change.branch}`)) continue
    ids.add(id)
    for (const owner of change.next.owners) persons.add(owner)
    for (const owner of change.next.headSigners?.owners ?? []) persons.add(owner)
  }
  const held = [...ws.signed.keys()]
  const orderedPersons = [...held.filter((p) => persons.has(p)), ...held.filter((p) => !persons.has(p))]
  const idOf = new Map<Uint8Array, string>()
  for (const [id, bytes] of ws.recordsById) idOf.set(bytes, id)
  const essentialRecords = new Set<Uint8Array>()
  for (const bytes of ws.records) {
    const id = idOf.get(bytes) ?? (await recordId('stmt1', bytes))
    if (ids.has(id)) essentialRecords.add(bytes)
  }
  const orderedRecords = [
    ...ws.records.filter((bytes) => essentialRecords.has(bytes)),
    ...ws.records.filter((bytes) => !essentialRecords.has(bytes)),
  ]
  return {
    persons: orderedPersons.slice(0, MAX_TRUST_LOGS),
    records: orderedRecords.slice(0, MAX_TRUST_CHANGES),
    essentialPersons: persons,
    essentialRecords,
  }
}
