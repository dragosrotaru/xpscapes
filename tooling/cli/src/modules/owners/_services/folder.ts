import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  MAX_CHANGES,
  MAX_PROOF,
  ROTATION_NAMESPACE,
  XPSCAPES_APPLICATION,
  anchorItems,
  checkResolve,
  checkRotation,
  compareLogs,
  decodeRecord,
  followPolicy,
  joinBytes,
  readPublicKey,
  recordId,
  slotOf,
  verifyLog,
  verifySignature,
  type LogState,
  type OwnerPolicy,
  type PolicyResolve,
  type PolicyRotation,
  type ScopeGrant,
  type ScopeRevoke,
  type Signed,
  type Step,
  type Walk,
} from '../../../deps.ts'
import {
  checkpointAgrees,
  hasIdentity,
  loadIdentity,
  readCheckpoint,
  walkCheckpoint,
  type Checkpoint,
  type Identity,
} from '../../identity/_repo/home.ts'
import { logField } from '../../identity/_repo/contacts.ts'
import { nodeAddress } from '../../identity/_schemas/config.ts'
import { repoName } from '../../publish/_domain/request.ts'
import { nodeClient } from '../../publish/_services/node.ts'
import {
  byTrustOnly,
  folderTrust,
  ignoredText,
  type FolderTrust,
  type TrustSources,
} from '../../release/_services/trust.ts'
import { proofFromJson, type Trust } from '../../release/_schemas/proof.ts'
import { decodeScopeBytes, type ParsedRootFile } from '../../scope/_schemas/files.ts'
import { bootstrapSignedLogs, findRootWorkspace } from '../../scope/_services/context.ts'
import { readScopeRecords } from '../../scope/_repo/store.ts'
import { findScape, readProjectFile } from '../../scape/_repo/folder.ts'
import { policyId } from '../../scape/_schemas/project.ts'
import type { Args } from '../../shared/args.ts'
import { text } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { STATEMENT } from '../../shared/_domain/shape.ts'
import { parseJson, readText } from '../../shared/_services/files.ts'
import { REFUSE, releaseText, type Refusal } from '../_domain/plan.ts'
import {
  conflictText,
  decodeOwners,
  hasConflictMarks,
  historyRecords,
  readHistory,
  type Decoded,
  type History,
} from '../_repo/history.ts'
import { MAX_OWNERS_FILE, ownersFileFromJson } from '../_schemas/owners-file.ts'

/** Throws a refusal of `xpscapes owners` (docs/tooling/cli.md, 'Change the owners') with its exit code. */
export function refuse(r: Refusal): never {
  throw new Failure(r.text, r.exit)
}

/** The exit code of an answer of the walk that is not `valid`. */
export const walkExit = (status: string) => (status === 'cannot-verify' ? EXIT.unknown : EXIT.failed)

/** What each action of `xpscapes owners` reads: the project, the history, the trust and the walk. */
export type OwnersFolder = {
  /** The Scape folder or root folder, or nothing for `follow --trust` with no folder. */
  root: string | undefined
  /** The root bootstrap file when opened from a root folder (`root.json`), else undefined. */
  rootBootstrap?: ParsedRootFile
  /** The repository on a node (`repo` of `xpscapes.json`), or nothing with no folder. */
  repo: string | undefined
  project: string
  branch: string
  /** The first policy of the project. */
  first: OwnerPolicy
  identity: Identity | undefined
  history: History
  checkpoint: Checkpoint | undefined
  /** The merged logs, the records and the walk WITH the checkpoint (step 5 of the walk). */
  trust: FolderTrust
  /** The decoded changes and resolves of this project and branch that the reader holds, by ID. */
  changes: Map<string, PolicyRotation>
  resolves: Map<string, PolicyResolve>
  /** The bytes of each record of `changes` and `resolves`. */
  bytes: Map<string, Uint8Array>
  /** The owners file of each record that a file of the folder holds and that belongs to this branch. */
  files: Map<string, string>
  /** The plain name of a person: a contact name, your own label, or the ID. */
  name: (person: string) => string
}

/** Fills the maps of decoded records from the records that the trust holds. Junk and other branches are left out. */
async function decoded(folder: Omit<OwnersFolder, 'changes' | 'resolves' | 'bytes' | 'files'>) {
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  const bytes = new Map<string, Uint8Array>()
  const files = new Map<string, string>()
  for (const item of folder.trust.records) {
    const d = decodeOwners(item)
    if (!d.kind || d.record.project !== folder.project || d.record.branch !== folder.branch) continue
    const id = await recordId('stmt1', item)
    bytes.set(id, item)
    if (d.kind === 'change') changes.set(id, d.record)
    else resolves.set(id, d.record)
  }
  for (const entry of folder.history.entries) if (entry.belongs) files.set(entry.id, entry.file)
  return { ...folder, changes, resolves, bytes, files }
}

function namer(identity: Identity | undefined, names: ReadonlyMap<string, string>) {
  return (person: string) => {
    const name = names.get(person) ?? (identity?.config.person === person ? identity.config.label : undefined)
    return name ? plain(name, 120) : person
  }
}

/**
 * Opens the Scape folder of the working folder: `xpscapes.json` (the first policy), the owners files of
 * `releases/`, the checkpoint and `follow.json` of this branch, the trusted logs and the offered logs, merged
 * (docs/packages/protocol/policy-change.md, rule L1), and the walk. `needIdentity`: refuse when this computer has no
 * identity.
 */
export async function openFolder(
  env: Env,
  needIdentity: boolean,
  files?: TrustSources['files'],
  explicitRoot?: string,
): Promise<OwnersFolder> {
  if (explicitRoot !== undefined) {
    const foundRoot = await findRootWorkspace(env.cwd, explicitRoot)
    if (!foundRoot) throw new Failure(`No root file found at ${plain(explicitRoot)}.`)
    return openRootWorkspace(env, foundRoot.workspaceDir, foundRoot.root, needIdentity, files)
  }
  let scapeRoot: string | undefined
  let scapeError: unknown
  try {
    scapeRoot = findScape(env.cwd)
  } catch (error) {
    scapeError = error
  }
  if (scapeRoot === undefined) {
    const foundRoot = await findRootWorkspace(env.cwd)
    if (foundRoot) return openRootWorkspace(env, foundRoot.workspaceDir, foundRoot.root, needIdentity, files)
    throw scapeError
  }
  const project = readProjectFile(scapeRoot)
  if (!project) {
    const foundRoot = await findRootWorkspace(env.cwd)
    if (foundRoot) return openRootWorkspace(env, foundRoot.workspaceDir, foundRoot.root, needIdentity, files)
    throw new Failure('This Scape has no xpscapes.json. Run xpscapes new --here in its folder first.')
  }
  if (!project.policy) throw new Failure('xpscapes.json has no ownership policy. Run xpscapes sign first.')
  const first = project.policy
  const identity = needIdentity || hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const history = await readHistory(scapeRoot, project.project, project.branch)
  const checkpoint = readCheckpoint(env.home, project.project, project.branch)
  const point = walkCheckpoint(checkpoint)
  await checkpointAgrees(env.home, checkpoint, first, historyRecords(history))
  const trust = await folderTrust({
    home: env.home,
    identity,
    project: project.project,
    branch: project.branch,
    first,
    history,
    ...(files?.length ? { files } : {}),
    checkpoint: point,
  })
  return decoded({
    root: scapeRoot,
    repo: project.repo,
    project: project.project,
    branch: project.branch,
    first,
    identity,
    history,
    checkpoint,
    trust,
    name: namer(identity, trust.names),
  })
}

async function openRootWorkspace(
  env: Env,
  workspaceDir: string,
  rootBootstrap: ParsedRootFile,
  needIdentity: boolean,
  files?: TrustSources['files'],
): Promise<OwnersFolder> {
  const { pin } = rootBootstrap.loaded
  const first = pin.first
  const identity = needIdentity || hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const history = await readHistory(workspaceDir, pin.project, pin.branch)
  const checkpoint = readCheckpoint(env.home, pin.project, pin.branch)
  const point = walkCheckpoint(checkpoint)
  const storedRecords = readScopeRecords(env.home, pin.project, pin.branch)
  await checkpointAgrees(env.home, checkpoint, first, [...historyRecords(history), ...storedRecords])
  const bootLogs = (await bootstrapSignedLogs(rootBootstrap.bootstrap)).map((item) => item.log)
  const extraFiles: NonNullable<TrustSources['files']> = [
    ...(bootLogs.length ? [{ source: 'root.json', logs: bootLogs }] : []),
    ...storedRecords
      .filter((record) => decodeOwners(record).kind !== undefined)
      .map((record) => ({ source: 'records.json', record, logs: [] as Signed[][] })),
    ...(files ?? []),
  ]
  const trust = await folderTrust({
    home: env.home,
    identity,
    project: pin.project,
    branch: pin.branch,
    first,
    history,
    ...(extraFiles.length ? { files: extraFiles } : {}),
    checkpoint: point,
  })
  return decoded({
    root: workspaceDir,
    rootBootstrap,
    repo: undefined,
    project: pin.project,
    branch: pin.branch,
    first,
    identity,
    history,
    checkpoint,
    trust,
    name: namer(identity, trust.names),
  })
}

/** The trust of a `--trust` file for `owners follow`: no Scape folder, the project and branch of the file. */
export async function openTrust(env: Env, trust: Trust): Promise<OwnersFolder> {
  const identity = hasIdentity(env.home) ? await loadIdentity(env.home) : undefined
  const checkpoint = readCheckpoint(env.home, trust.project, trust.branch)
  const point = walkCheckpoint(checkpoint)
  const history: History = { entries: [], problems: [] }
  const folder = await folderTrust({
    home: env.home,
    identity,
    project: trust.project,
    branch: trust.branch,
    first: trust.policy,
    trust,
    checkpoint: point,
  })
  return decoded({
    root: undefined,
    repo: undefined,
    project: trust.project,
    branch: trust.branch,
    first: trust.policy,
    identity,
    history,
    checkpoint,
    trust: folder,
    name: namer(identity, folder.names),
  })
}

/**
 * Prints the texts of `mergeLogs` for copies of a key log that differ (rule L1). A text holds a source and a name as
 * the caller gave them, so it passes through `plain()`. `owners status` puts them in its report instead.
 */
export function warnForked(env: Env, folder: OwnersFolder): void {
  for (const fork of folder.trust.forked) env.io.err(plain(fork.reason, 2000))
  const ignored = ignoredText(folder.trust)
  if (ignored) env.io.err(plain(ignored))
}

/** The walk of the folder with another list `follow`, and no checkpoint. */
export function walkWith(folder: OwnersFolder, follow: readonly string[]): Promise<Walk> {
  return followPolicy({
    first: folder.first,
    records: folder.trust.records,
    logs: folder.trust.logs,
    project: folder.project,
    branch: folder.branch,
    follow: [...new Set(follow)].toSorted(),
    trustFollow: byTrustOnly(folder.trust),
  })
}

/**
 * The steps of the walk before its first stop. A valid walk gives all its steps. At a conflict the steps before
 * the version of the conflict do not depend on any pick at that version or later: the walk runs again with one
 * rival picked at each conflict (at most 64 times) and keeps the steps before the first conflict. The walk runs
 * without the checkpoint: a reset (step 5 of the walk) does not change the steps. Nothing for `cannot-verify` and
 * `invalid`.
 */
export async function pathOf(
  folder: OwnersFolder,
): Promise<{ steps: Step[]; conflict?: { version: number; ids: string[]; reason: string } } | undefined> {
  let walk = await walkWith(folder, folder.trust.follow)
  const first = walk.status === 'conflict' ? walk : undefined
  let follow = [...folder.trust.follow]
  for (let i = 0; i <= MAX_CHANGES && walk.status === 'conflict'; i++) {
    const ids = walk.ids
    follow = [...follow.filter((id) => !ids.includes(id)), ids[0]!]
    walk = await walkWith(folder, follow)
  }
  if (walk.status !== 'valid') return undefined
  if (!first) return { steps: walk.steps }
  return {
    steps: walk.steps.filter((step) => step.version < first.version),
    conflict: { version: first.version, ids: first.ids, reason: first.reason },
  }
}

/** The context of `checkRotation`, `checkResolve` and `approvedBy` against the step `before`. */
export function contextOf(folder: OwnersFolder, before: Step, logs: ReadonlyMap<string, LogState> = folder.trust.logs) {
  return {
    project: folder.project,
    branch: folder.branch,
    before,
    logs,
    changes: folder.changes,
    resolves: folder.resolves,
  }
}

/** A policy of a change, with its ID. */
export function policyOf(change: PolicyRotation): OwnerPolicy {
  const next = { ...change.next, owners: [...change.next.owners] } as Omit<OwnerPolicy, 'id'>
  return { id: policyId(next), ...next } as OwnerPolicy
}

/** The step that a change makes when it counts. */
export function stepOf(id: string, change: PolicyRotation): Step {
  return {
    version: change.version,
    policy: policyOf(change),
    rotation: id,
    cut: { effectiveAfter: change.effectiveAfter, from: change.from },
    warnings: [],
  }
}

/**
 * The step before a record, from the records that the reader holds: the first policy, the step of the change that
 * a change names, or for a resolve a step of `path` (or of a held change) with the policy that it names. Nothing
 * when the reader holds no such step.
 */
export function beforeOf(
  folder: OwnersFolder,
  record: PolicyRotation | PolicyResolve,
  path: readonly Step[] = [],
): Step | undefined {
  const first: Step = { version: 1, policy: folder.first, rotation: null, cut: null, warnings: [] }
  if (record.kind === 'policy-rotate') {
    if (record.previousRotation === null) return record.previousPolicy === folder.first.id ? first : undefined
    const change = folder.changes.get(record.previousRotation)
    return change ? stepOf(record.previousRotation, change) : undefined
  }
  if (record.version === 2) return record.previousPolicy === folder.first.id ? first : undefined
  const onPath = path.find((step) => step.version === record.version - 1 && step.policy.id === record.previousPolicy)
  if (onPath) return onPath
  for (const [id, change] of [...folder.changes].toSorted(([a], [b]) => (a < b ? -1 : 1)))
    if (change.version === record.version - 1 && policyOf(change).id === record.previousPolicy)
      return stepOf(id, change)
  return undefined
}

/** An open change: at version top + 1 after the top step, not `invalid`, dropped by no valid resolve. */
export type OpenChange = {
  id: string
  change: PolicyRotation
  bytes: Uint8Array
  check: Awaited<ReturnType<typeof checkRotation>>
  file?: string
}

const WAITS_FOR_JOIN = /^The new owner keylog1:[0-9a-f]{64} did not join the change\.$/

/**
 * Whether each new owner of a change JOINED: `true` when the joins of the person pass checks 8 to 10 of
 * `checkRotation`, else the reason of the check that fails, in one line (7b when the person has no join). The rules are
 * those of `checkRotation`, for one person at a time: `checkRotation` answers for the whole record only, and `owners
 * status` and the plain words show each new owner. Work: at most one signature check for each join.
 */
export async function joinedOwners(
  change: PolicyRotation,
  before: OwnerPolicy,
  logs: ReadonlyMap<string, LogState>,
): Promise<Map<string, true | string>> {
  const out = new Map<string, true | string>()
  const bytes = joinBytes(change)
  for (const p of [...new Set(change.next.owners.filter((owner) => !before.owners.includes(owner)))].toSorted()) {
    const joins = change.joins.filter((one) => one.person === p)
    if (!joins.length) {
      out.set(p, `The new owner ${p} did not join the change.`)
      continue
    }
    const log = logs.get(p)
    if (!log) {
      out.set(p, `The reader does not have the key log of the new owner ${p}.`)
      continue
    }
    const head = log.entries.find((item) => item.id === joins[0]!.keylog)
    if (!head) {
      out.set(p, `A join names a head of the key log of ${p} that this reader does not have.`)
      continue
    }
    const suites = [...new Set([...head.entry.suites, ...(change.next.requiredSuites ?? [])])].toSorted()
    let answer: true | string = true
    for (const suite of suites) {
      let found = false
      let unchecked: string | undefined
      for (const item of joins) {
        let key: ReturnType<typeof readPublicKey>
        try {
          key = readPublicKey(item.key)
        } catch {
          continue
        }
        if (key.type !== suite || !head.entry.devices.includes(item.key)) continue
        const result = await verifySignature(item.signature, bytes, {
          namespace: ROTATION_NAMESPACE,
          key: key.blob,
          application: XPSCAPES_APPLICATION,
          present: true,
          verified: true,
        })
        if (result.status === 'valid') {
          found = true
          break
        }
        if (result.status === 'unsupported') unchecked ??= result.reason
      }
      if (found) continue
      // A suite with no good join wins over a suite that this computer cannot check (as in `checkRotation`).
      if (unchecked === undefined) {
        answer = `The new owner ${p} did not sign the change with a device for each suite.`
        break
      }
      if (answer === true) answer = unchecked
    }
    out.set(p, answer)
  }
  return out
}

/** The words of `joined` for one new owner: 'yes', or 'no.' and the reason in one line. */
export function joinedText(answer: true | string | undefined): string {
  return answer === true ? 'yes' : `no. ${plain(answer ?? 'The person did not join the change.', 600)}`
}

/** Each open change after the step `top`. Work: one check of each change and resolve of that version. */
export async function openChanges(folder: OwnersFolder, top: Step): Promise<OpenChange[]> {
  const v = top.version + 1
  const context = contextOf(folder, top)
  const dropped = new Set<string>()
  for (const [id, r] of folder.resolves) {
    if (r.version !== v || r.previousPolicy !== top.policy.id) continue
    const result = await checkResolve(folder.bytes.get(id)!, context)
    if (result.status === 'valid') for (const one of result.drop) dropped.add(one)
  }
  const out: OpenChange[] = []
  for (const [id, change] of [...folder.changes].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (change.version !== v || change.previousPolicy !== top.policy.id || change.previousRotation !== top.rotation)
      continue
    if (dropped.has(id)) continue
    const bytes = folder.bytes.get(id)!
    const check = await checkRotation(bytes, context)
    // A proposal that waits for the join of a new owner is open (choice: check 7b gives `invalid` for it, but
    // the ceremony makes each change so before each new owner joins). Each other `invalid` change is not open.
    if (check.status === 'invalid' && !WAITS_FOR_JOIN.test(check.reason)) continue
    const file = folder.files.get(id)
    out.push({ id, change, bytes, check, ...(file ? { file } : {}) })
  }
  return out
}

/** One owners file that the person names on the command line. */
export type Given = {
  /** The path as the person gave it. */
  arg: string
  bytes: Uint8Array
  id: string
  decoded: Exclude<Decoded, { kind?: undefined }>
  logs: Signed[][]
}

/**
 * Reads an owners file that the person names: the Git conflict marks, the form of an owners file (policy-change.md,
 * 'The owners file'), a change or a resolve of this project, and the branch of the folder. Each refusal comes before
 * any touch.
 */
export async function readGiven(env: Env, folder: OwnersFolder, arg: string): Promise<Given> {
  const path = resolve(env.cwd, arg)
  let content: string
  try {
    content = readText(path, MAX_OWNERS_FILE, 'owners file')
  } catch (error) {
    if (error instanceof Failure) throw new Failure(plain(error.message, 2000), error.exit)
    throw error
  }
  if (hasConflictMarks(content)) throw new Failure(conflictText(plain(arg)))
  // The message of the parser quotes the file: `parseJson` gives a plain text that names the file only.
  const value = parseJson(content, `owners file ${plain(arg)}`)
  let parsed: ReturnType<typeof ownersFileFromJson>
  try {
    parsed = ownersFileFromJson(value)
  } catch (error) {
    throw new Failure(`${plain(arg)} is not an owners file: ${plain(reason(error))}`)
  }
  const d = decodeOwners(parsed.record)
  if (!d.kind) throw new Failure(`${plain(arg)} holds no change of owners and no resolve record.`)
  if (d.record.project !== folder.project)
    throw new Failure(
      d.kind === 'change'
        ? 'The change of owners is for another project.'
        : 'The resolve record is for another project or branch.',
    )
  if (d.record.branch !== folder.branch) refuse(REFUSE.otherBranch(d.record.branch, folder.branch))
  return { arg, bytes: parsed.record, id: await recordId('stmt1', parsed.record), decoded: d, logs: parsed.logs }
}

/** One owners file or scope record file that the person names on the command line (`owners approve`). */
export type GivenAny =
  | Given
  | {
      arg: string
      bytes: Uint8Array
      id: string
      decoded: { kind: 'grant'; record: ScopeGrant } | { kind: 'revoke'; record: ScopeRevoke }
      logs: Signed[][]
    }

/**
 * Reads an owners file OR a scope record file (`releases/scope-*.json`) for `owners approve`.
 * Validates Git conflict marks, JSON structure, and that the record belongs to this folder's project/branch or root.
 */
export async function readAnyGiven(env: Env, folder: OwnersFolder, arg: string): Promise<GivenAny> {
  const path = resolve(env.cwd, arg)
  let content: string
  try {
    content = readText(path, MAX_OWNERS_FILE, 'owners file')
  } catch (error) {
    if (error instanceof Failure) throw new Failure(plain(error.message, 2000), error.exit)
    throw error
  }
  if (hasConflictMarks(content)) throw new Failure(conflictText(plain(arg)))
  const value = parseJson(content, `owners file ${plain(arg)}`)
  let parsed: ReturnType<typeof ownersFileFromJson>
  try {
    parsed = ownersFileFromJson(value)
  } catch (error) {
    throw new Failure(`${plain(arg)} is not an owners file: ${plain(reason(error))}`)
  }
  const d = decodeOwners(parsed.record)
  if (d.kind) {
    if (d.record.project !== folder.project)
      throw new Failure(
        d.kind === 'change'
          ? 'The change of owners is for another project.'
          : 'The resolve record is for another project or branch.',
      )
    if (d.record.branch !== folder.branch) refuse(REFUSE.otherBranch(d.record.branch, folder.branch))
    return { arg, bytes: parsed.record, id: await recordId('stmt1', parsed.record), decoded: d, logs: parsed.logs }
  }
  const s = decodeScopeBytes(parsed.record)
  if (s.kind) {
    const r = s.record.root
    if (r.project !== folder.project || r.branch !== folder.branch || r.chain !== folder.first.id) {
      throw new Failure(
        `The scope record in ${plain(arg)} is for another root (${plain(r.project)} ${plain(r.branch)} ${r.chain}).`,
      )
    }
    return { arg, bytes: parsed.record, id: await recordId('stmt1', parsed.record), decoded: s, logs: parsed.logs }
  }
  throw new Failure(`${plain(arg)} holds no change of owners, resolve record, scope grant, or scope revoke.`)
}

/** Adds the records of the given files to the maps of the folder: a file can be outside `releases/`. */
export function hold(folder: OwnersFolder, given: readonly GivenAny[]): void {
  for (const g of given) {
    folder.bytes.set(g.id, g.bytes)
    if (g.decoded.kind === 'change') folder.changes.set(g.id, g.decoded.record)
    else if (g.decoded.kind === 'resolve') folder.resolves.set(g.id, g.decoded.record)
  }
}

/**
 * The folder again, with the owners files that the person named outside `releases/`: their key logs and
 * records are OFFERED for this run and merged with rule L1 before each check. A file of `releases/` that
 * the history read is offered already. With no such file the folder stays as it is.
 */
export async function withGiven(
  env: Env,
  folder: OwnersFolder,
  given: readonly GivenAny[],
  explicitRoot?: string,
): Promise<OwnersFolder> {
  const releases = folder.root === undefined ? undefined : join(folder.root, 'releases')
  const read = new Set(folder.history.entries.map((entry) => entry.file))
  const outside = given.filter((g) => {
    const path = resolve(env.cwd, g.arg)
    return releases === undefined || dirname(path) !== releases || !read.has(basename(path))
  })
  if (!outside.length) return folder
  return openFolder(
    env,
    folder.identity !== undefined,
    outside.map((g) => ({
      source: plain(g.arg),
      ...(g.decoded.kind === 'change' || g.decoded.kind === 'resolve' ? { record: g.bytes } : {}),
      logs: g.logs,
    })),
    explicitRoot,
  )
}

/** The logs of a file with the log of one person put in place of the copy that the file had. */
export async function withLog(logs: readonly Signed[][], person: string, log: Signed[]): Promise<Signed[][]> {
  const out: Signed[][] = []
  for (const item of logs) {
    const result = await verifyLog(item)
    // A log that is not valid is left out: a reader takes nothing of it.
    if (result.status !== 'valid' || result.state.person === person) continue
    out.push(item)
  }
  return [...out, log]
}

/** The nodes of the identity and those of --node. --offline asks none. */
export function nodesOf(identity: Identity, args: Args): string[] {
  if (args.flag('offline')) {
    if (args.texts('node').length) throw wrongUse('--offline does not go with --node.')
    return []
  }
  return [
    ...new Set([
      ...identity.config.nodes,
      ...args.texts('node').map((node) => {
        try {
          return nodeAddress(node)
        } catch (error) {
          throw wrongUse(reason(error))
        }
      }),
    ]),
  ]
}

/** A node that cannot answer stops the command: the tool cannot check what the node holds. */
async function ask<T>(node: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw new Failure(`The tool cannot ask the node ${node}: ${plain(reason(error))} Try again, or add --offline.`)
  }
}

type Release = { id: string; sequence: number }

/** The same release: the same ID and the same number. A cut names both, and a change must agree in both. */
const sameRelease = (a: Release | null, b: Release | null) =>
  a === null ? b === null : b !== null && a.id === b.id && a.sequence === b.sequence

/** The tip check reads at most this number of proof files of `releases/`. */
export const MAX_TIP_PROOFS = 4096

/** The tip check reads at most this number of bytes of proof files together. */
export const MAX_TIP_BYTES = 64 * 1024 * 1024

/**
 * The newest releases of this project and branch in the proofs of `releases/`: each one with the highest number.
 * The tool reads the record only to refuse: a planted proof can only stop a change, never make one count.
 *
 * It reads the sizes first: more than MAX_TIP_PROOFS proof files, or more than MAX_TIP_BYTES of plain proof files
 * together, is refused before it reads one. A link, a folder and a file over 2 MiB are no proof here. Then it
 * reads each one, so the answer holds the highest release numbers whatever the names are.
 */
async function newestProofs(root: string, project: string, branch: string): Promise<Release[]> {
  const folder = join(root, 'releases')
  let names: string[]
  try {
    names = readdirSync(folder).filter((item) => item.endsWith('.proof.json'))
  } catch {
    return []
  }
  if (names.length > MAX_TIP_PROOFS)
    throw new Failure(
      `The folder releases holds more than ${MAX_TIP_PROOFS} proof files. Move the proofs of old releases to ` +
        'another folder, then run this command again.',
    )
  const plainFiles: string[] = []
  let total = 0
  for (const name of names) {
    const stat = lstatSync(join(folder, name), { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > MAX_PROOF) continue
    total += stat.size
    plainFiles.push(name)
  }
  if (total > MAX_TIP_BYTES)
    throw new Failure(
      'The proof files of the folder releases are larger than 64 MiB together. Move the proofs of old releases ' +
        'to another folder, then run this command again.',
    )
  let top: Release[] = []
  for (const name of plainFiles) {
    try {
      // `readText` opens the file with no follow of a link and reads at most the limit.
      const { bytes } = proofFromJson(JSON.parse(readText(join(folder, name), MAX_PROOF, 'proof')))
      const release = decodeRecord(bytes) as Record<string, unknown>
      if (release.kind !== 'release' || release.project !== project || release.branch !== branch) continue
      const sequence = release.sequence
      if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence)) continue
      const one = { id: await recordId('stmt1', bytes), sequence }
      if (!top.length || sequence > top[0]!.sequence) top = [one]
      else if (sequence === top[0]!.sequence && !top.some((item) => item.id === one.id)) top.push(one)
    } catch {
      // Not a proof of a release.
    }
  }
  return top
}

/** The last release in an answer of a node: null for none. */
function latestOf(value: unknown): Release | null {
  if (value === null || value === undefined) return null
  const latest = value as Record<string, unknown>
  if (typeof latest.id !== 'string' || !STATEMENT.test(latest.id) || !Number.isSafeInteger(latest.sequence))
    throw Error('The node gives a last release that is not in the right form.')
  return { id: latest.id, sequence: latest.sequence as number }
}

/** The last release of the branch on a node, from `/meta` (or `/branches` for a branch that is not the first). */
async function nodeTip(env: Env, node: string, repo: string, branch: string): Promise<Release | null | undefined> {
  const client = nodeClient(env.fetch, node)
  const name = repoName(repo)
  const found = await client.repo(name)
  if (!found) return undefined
  if (found.releaseBranch === branch) {
    const meta = parseJson(
      text(await client.download(`/api/v1/repos/${name}/meta`, 'the repository', 1024 * 1024)),
      `answer of ${node}`,
    )
    return latestOf((meta as Record<string, unknown> | null)?.latest)
  }
  const answer = parseJson(
    text(await client.download(`/api/v1/repos/${name}/branches`, 'the branches of the repository', 1024 * 1024)),
    `answer of ${node}`,
  ) as { branches?: unknown } | null
  const list = Array.isArray(answer?.branches) ? (answer.branches as Record<string, unknown>[]) : []
  const item = list.find((one) => typeof one === 'object' && one !== null && one.releaseBranch === branch)
  return item ? latestOf(item.latest) : undefined
}

/**
 * The TIP CHECK of `propose` and `approve` (cli.md, 'The steps', 'The last release'), before the touch: the release
 * after which a change starts (`after`, null for no release) must be the last accepted release (the checkpoint), the
 * newest release of the proofs of the folder, and the last release of the branch on each node. With --offline the nodes
 * are not asked, with a warning. `top`: the step that the change comes after. A change that starts before the cut of
 * `top` is `invalid` in the walk (step 4.3), and an approval of it would use the slot of its version (L2).
 */
export async function tipCheck(
  env: Env,
  folder: OwnersFolder,
  after: Release | null,
  top: Step,
  nodes: readonly string[],
  offline: boolean,
): Promise<void> {
  const cp = folder.checkpoint
  const accepted: Release | null = cp ? { id: cp.id, sequence: cp.sequence } : null
  // A cut that names the last accepted release with another number is not after it.
  if (after !== null && accepted !== null && after.id === accepted.id && after.sequence !== accepted.sequence)
    refuse(REFUSE.notAfterTop())
  if (!sameRelease(accepted, after)) {
    // The change starts after a release that this computer did not accept: accept it first. A change that
    // starts before the last accepted release is stale.
    if (after !== null && (accepted === null || accepted.sequence < after.sequence))
      refuse(REFUSE.tip(releaseText(accepted), 'the folder', releaseText(after)))
    refuse(REFUSE.notAfterTop())
  }
  // The release after which the step `top` starts. Choice: the text names it as a release that the folder has,
  // because the change of owners in the folder names it.
  const named: Release | null =
    top.cut && top.cut.effectiveAfter !== null ? { id: top.cut.effectiveAfter, sequence: top.cut.from - 1 } : null
  if (
    named !== null &&
    (after === null || after.sequence < named.sequence || (after.sequence === named.sequence && after.id !== named.id))
  )
    refuse(REFUSE.tip(releaseText(accepted), 'the folder', releaseText(named)))
  if (folder.root !== undefined)
    for (const found of await newestProofs(folder.root, folder.project, folder.branch))
      if (!sameRelease(found, after)) refuse(REFUSE.tip(releaseText(accepted), 'the folder', releaseText(found)))
  if (offline) {
    env.io.err('You gave --offline: the tool did not compare the last release with the nodes.')
    return
  }
  for (const node of folder.repo === undefined ? [] : nodes) {
    const tip = await ask(node, () => nodeTip(env, node, folder.repo!, folder.branch))
    if (tip === undefined) continue
    if (!sameRelease(tip, after)) refuse(REFUSE.tip(releaseText(accepted), `the node ${node}`, releaseText(tip)))
  }
}

/** The copy of the own key log that a node stores, or nothing when the node holds none. */
async function nodeLog(env: Env, node: string, person: string): Promise<LogState | undefined> {
  const client = nodeClient(env.fetch, node)
  const head = await client.identity(person)
  if (head === undefined) return undefined
  const bytes = await client.download('/api/v1/identities/' + encodeURIComponent(person), 'your key log', 4 << 20)
  let log: Signed[]
  let answer: unknown
  try {
    answer = JSON.parse(text(bytes))
  } catch {
    // The message of the parser quotes the answer: a node must not write on the terminal.
    throw Error('The node did not send a key log: its answer is not valid JSON.')
  }
  try {
    log = logField(answer)
  } catch (error) {
    throw Error(`The node did not send a key log: ${plain(reason(error))}.`, { cause: error })
  }
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw Error(`The key log on the node is not valid: ${plain(result.reason)}.`)
  if (result.state.person !== person) throw Error('The node sent the key log of another person.')
  return result.state
}

/**
 * The OWN-HEAD CHECK of `approve` (cli.md, 'The steps', 'Your own key log'): the head that `approve` extends must be on
 * the copy of the own log that each node stores, and no newer head may exist on a node or in an owners file. `others`:
 * the policy has other owners. A copy in an owners file that differs from this computer does not stop the command: the
 * nodes keep the first copy, and the merge (rule L1) shows the fork.
 */
export async function ownHeadCheck(
  env: Env,
  folder: OwnersFolder,
  mine: LogState,
  nodes: readonly string[],
  others: boolean,
): Promise<void> {
  for (const entry of folder.history.entries)
    for (const { state } of entry.logs)
      if (state.person === mine.person && compareLogs(state, mine) === 'ahead')
        refuse(REFUSE.newerHead(`releases/${entry.file}`, '<node>'))
  for (const node of nodes) {
    const theirs = await ask(node, () => nodeLog(env, node, mine.person))
    if (!theirs) continue
    const relation = compareLogs(theirs, mine)
    if (relation === 'ahead') refuse(REFUSE.newerHead(node, node))
    if (relation === 'conflict') {
      let at = 0
      while (mine.entries[at]?.id === theirs.entries[at]?.id) at++
      refuse(REFUSE.forkedHead(at, node, others))
    }
  }
}

/** Each copy of the log of `person` that the reader sees: merged, trusted and offered, and of each node. */
export async function copiesOf(env: Env, folder: OwnersFolder, person: string, nodes: readonly string[]) {
  const copies: LogState[] = []
  const merged = folder.trust.logs.get(person)
  const trusted = folder.trust.trusted.get(person)
  if (merged) copies.push(merged)
  if (trusted) copies.push(trusted)
  for (const entry of folder.history.entries)
    for (const { state } of entry.logs) if (state.person === person) copies.push(state)
  for (const node of nodes) {
    const state = await ask(node, () => nodeLog(env, node, person))
    if (state) copies.push(state)
  }
  return copies
}

/** True when a commit of the Git history holds the path, or when Git cannot tell: then the file stays. */
export function inGit(env: Env, root: string, path: string): boolean {
  const vars: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env.vars)) if (value !== undefined) vars[key] = value
  try {
    const out = execFileSync('git', ['log', '--all', '--format=%H', '--', path], {
      cwd: root,
      env: vars,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 << 20,
    })
    return out.trim().length > 0
  } catch {
    // Choice: no Git, or no repository. The tool cannot prove that no commit holds the file.
    return true
  }
}

/** The first item of the own log in the slot of a change, with another ID: the approval that counts (L2). */
export async function otherInSlot(state: LogState, id: string, change: PolicyRotation) {
  const slot = await slotOf(change)
  return anchorItems(state)
    .filter((item) => item.slot === slot && item.id !== id)
    .toSorted((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))[0]
}

/** The name of the owners file of a record, or the ID when the folder has no file of it. */
export const fileOrId = (folder: OwnersFolder, id: string) => {
  const file = folder.files.get(id)
  return file ? `releases/${file}` : id
}

/** The base name of a path, safe to print. */
export const shown = (path: string) => plain(basename(path))
