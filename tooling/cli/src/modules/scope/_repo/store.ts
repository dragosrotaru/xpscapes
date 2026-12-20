import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_PROOF,
  MAX_RECORDS,
  compareUtf8,
  decodeRotation,
  recordId,
  verifyLog,
  type HeadFile,
  type LogState,
  type RootBootstrap,
  type RootRef,
  type ScopeGrant,
  type ScopeRevoke,
  type Signed,
} from '../../../deps.ts'
import { headsFile, recordsFile, rootFile, ruleName } from '../../identity/_repo/home.ts'
import {
  MAX_OWNERS_FILE,
  ownersFileFromJson,
  ownersFileToJson,
  type OwnersFile,
} from '../../owners/_schemas/owners-file.ts'
import { hasConflictMarks, conflictText } from '../../owners/_repo/history.ts'
import { utf8Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { jsonText, parseJson, privateDir, readText, writeNew, writeWhole } from '../../shared/_services/files.ts'
import { SCOPE_REFUSE } from '../_domain/refusals.ts'
import {
  decodeScopeBytes,
  headsToJsonObject,
  parseHeadsJson,
  parseRecordsJson,
  parseRootJson,
  recordsToJsonObject,
  rootToJsonObject,
  type ParsedRootFile,
} from '../_schemas/files.ts'

/**
 * Disk repository for private scope files (`root.json`, `heads.json`, `records.json`)
 * under `$XPSCAPES_HOME/releases/<folderName(project)>/<folderName(branch)>/` and
 * workspace scope files (`releases/scope-<12 hex>.json`).
 */

const MAX_ROOT_FILE = 4 * 1024 * 1024
const MAX_SCANNED_FOLDERS = 4096

/** Name pattern for scope record files written by `scope grant`, `scope renew`, and `scope revoke`. */
export const SCOPE_FILE_NAME = /^scope-[0-9a-f]{12}\.json$/

/** Canonical filename of a scope record file: `scope-<12 hex of record ID>.json`. */
export async function scopeFileName(bytes: Uint8Array): Promise<string> {
  const decoded = decodeScopeBytes(bytes)
  if (!decoded.kind) throw new Failure('The record is not a scope grant or a scope revoke.')
  return `scope-${(await recordId('stmt1', bytes)).slice(6, 18)}.json`
}

/** Reads a `root.json` file at an arbitrary path. */
export async function readRootAt(path: string): Promise<ParsedRootFile> {
  const text = readText(path, MAX_ROOT_FILE, 'root file')
  return parseRootJson(text, path)
}

/** Reads the stored `root.json` for `(project, branch)` in `$XPSCAPES_HOME`, or undefined when absent. */
export async function readStoredRoot(
  home: string,
  project: string,
  branch: string,
): Promise<ParsedRootFile | undefined> {
  const path = rootFile(home, project, branch)
  if (!existsSync(path)) return undefined
  return readRootAt(path)
}

const sameRoot = (a: RootRef, b: RootRef) => a.project === b.project && a.branch === b.branch && a.chain === b.chain

/**
 * Writes `root.json` for `(project, branch)` in `$XPSCAPES_HOME` (`0o600`, atomic).
 * If a `root.json` is already stored for another root, refuses with the exact root-pinning guard text.
 */
export async function writeStoredRoot(
  home: string,
  project: string,
  branch: string,
  bootstrap: RootBootstrap,
): Promise<ParsedRootFile> {
  const path = rootFile(home, project, branch)
  const text = jsonText(rootToJsonObject(bootstrap))
  const parsed = await parseRootJson(text, path)
  const incoming: RootRef = {
    project: parsed.loaded.pin.project,
    branch: parsed.loaded.pin.branch,
    chain: parsed.loaded.pin.first.id,
  }
  const existing = await readStoredRoot(home, project, branch)
  if (existing !== undefined) {
    const pinned: RootRef = {
      project: existing.loaded.pin.project,
      branch: existing.loaded.pin.branch,
      chain: existing.loaded.pin.first.id,
    }
    if (!sameRoot(pinned, incoming) || existing.hex !== parsed.hex) {
      throw new Failure(SCOPE_REFUSE.otherRoot(pinned))
    }
    return existing
  }
  privateDir(home)
  writeWhole(path, text, 0o600)
  return parsed
}

/** Reads `heads.json` for `(project, branch)` in `$XPSCAPES_HOME`, or `[]` when absent. */
export function readScopeHeads(home: string, project: string, branch: string): HeadFile[] {
  const path = headsFile(home, project, branch)
  if (!existsSync(path)) return []
  return parseHeadsJson(readText(path, MAX_PROOF, 'heads file'), path)
}

/** Writes `heads.json` for `(project, branch)` in `$XPSCAPES_HOME` (`0o600`, atomic, <= 16 heads, <= 2 MiB). */
export function writeScopeHeads(home: string, project: string, branch: string, heads: readonly HeadFile[]): void {
  const path = headsFile(home, project, branch)
  const text = jsonText(headsToJsonObject(heads))
  if (utf8Bytes(text) > MAX_PROOF) throw new Failure(`The heads file ${path} would be larger than 2 MiB.`)
  // Re-parse to guarantee exact round-trip validity before writing.
  parseHeadsJson(text, path)
  privateDir(home)
  writeWhole(path, text, 0o600)
}

/** Reads `records.json` for `(project, branch)` in `$XPSCAPES_HOME`, or `[]` when absent. */
export function readScopeRecords(home: string, project: string, branch: string): Uint8Array[] {
  const path = recordsFile(home, project, branch)
  if (!existsSync(path)) return []
  return parseRecordsJson(readText(path, MAX_PROOF, 'records file'), path)
}

/** Writes `records.json` for `(project, branch)` in `$XPSCAPES_HOME` (`0o600`, atomic, <= 192 records, <= 2 MiB). */
export function writeScopeRecords(home: string, project: string, branch: string, records: readonly Uint8Array[]): void {
  const path = recordsFile(home, project, branch)
  const text = jsonText(recordsToJsonObject(records))
  if (utf8Bytes(text) > MAX_PROOF) throw new Failure(`The records file ${path} would be larger than 2 MiB.`)
  parseRecordsJson(text, path)
  privateDir(home)
  writeWhole(path, text, 0o600)
}

/** One scope record file read from `releases/scope-*.json`. */
export type ScopeFileEntry = {
  file: string
  id: string
  bytes: Uint8Array
  record: ScopeGrant | ScopeRevoke
  logs: { log: Signed[]; state: LogState }[]
}

/** Reads all `releases/scope-*.json` files in `folder` (a root or role workspace). */
export async function readScopeFiles(
  workspaceDir: string,
  expectedRoot?: RootRef,
): Promise<{ entries: ScopeFileEntry[]; problems: { file: string; reason: string }[] }> {
  const dir = join(workspaceDir, 'releases')
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return { entries: [], problems: [] }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Failure(`${dir} is not a plain folder.`)
  }
  const names = readdirSync(dir)
    .filter((name) => SCOPE_FILE_NAME.test(name))
    .toSorted()
  if (names.length > MAX_RECORDS) {
    throw new Failure(`The folder releases holds more than ${MAX_RECORDS} scope files. This is the limit.`)
  }
  const entries: ScopeFileEntry[] = []
  const problems: { file: string; reason: string }[] = []
  for (const file of names) {
    let parsed: OwnersFile
    try {
      const content = readText(join(dir, file), MAX_OWNERS_FILE, 'scope file')
      if (hasConflictMarks(content)) {
        problems.push({ file, reason: conflictText(`releases/${file}`) })
        continue
      }
      parsed = ownersFileFromJson(parseJson(content, `scope file releases/${file}`))
    } catch (error) {
      problems.push({ file, reason: `releases/${file} is not a scope file: ${plain(reason(error), 300)}` })
      continue
    }
    const decoded = decodeScopeBytes(parsed.record)
    if (!decoded.kind) {
      problems.push({ file, reason: `releases/${file} does not hold a scope grant or revoke.` })
      continue
    }
    if (expectedRoot && !sameRoot(decoded.record.root, expectedRoot)) continue
    const id = await recordId('stmt1', parsed.record)
    const logs: { log: Signed[]; state: LogState }[] = []
    for (const log of parsed.logs) {
      const res = await verifyLog(log)
      if (res.status === 'valid' && !logs.some((l) => l.state.person === res.state.person)) {
        logs.push({ log, state: res.state })
      }
    }
    entries.push({ file, id, bytes: parsed.record, record: decoded.record, logs })
  }
  return { entries, problems }
}

/** Writes a `releases/scope-<12 hex>.json` file (`{ record, logs }`). */
export async function writeScopeFile(workspaceDir: string, file: OwnersFile, fresh: boolean): Promise<string> {
  const name = await scopeFileName(file.record)
  const text = jsonText(ownersFileToJson(file))
  if (utf8Bytes(text) > MAX_OWNERS_FILE) throw new Failure(`The scope file ${name} would be larger than 2 MiB.`)
  const dir = join(workspaceDir, 'releases')
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Failure(`${dir} is a symbolic link. Make it a plain folder.`)
  const path = join(dir, name)
  if (fresh) {
    mkdirSync(dir, { recursive: true })
    writeNew(path, text)
  } else {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Failure(`releases/${name} is a symbolic link. Make it a plain file.`)
    }
    writeWhole(path, text, 0o644)
  }
  return name
}

/** Discovers all distinct `(project, branch)` scopes mentioned by `records` under `root`. */
export function discoverScopes(records: readonly Uint8Array[], root: RootRef): { project: string; branch: string }[] {
  const found = new Map<string, { project: string; branch: string }>()
  for (const raw of records) {
    const decoded = decodeScopeBytes(raw)
    if (decoded.kind && sameRoot(decoded.record.root, root)) {
      found.set(JSON.stringify([decoded.record.project, decoded.record.branch]), {
        project: decoded.record.project,
        branch: decoded.record.branch,
      })
      continue
    }
    try {
      const rot = decodeRotation(raw)
      if (rot.project === root.project && rot.branch === root.branch && rot.chain === root.chain) {
        for (const item of rot.carryDelegations) {
          found.set(JSON.stringify([item.project, item.branch]), { project: item.project, branch: item.branch })
        }
      }
    } catch {
      // Not a rotation record.
    }
  }
  return [...found.values()].toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch))
}

/** A tracked scope place found in `$XPSCAPES_HOME/releases/<project>/<branch>/root.json`. */
export type TrackedScopePlace = {
  project: string
  branch: string
  root: ParsedRootFile
}

/**
 * Scans `$XPSCAPES_HOME/releases/` for private folders that hold `root.json` (and are role projects,
 * or match a decoded folder name / checkpoint). Used by `doctor` and root discovery.
 */
export async function listTrackedScopePlaces(home: string): Promise<TrackedScopePlace[]> {
  const top = join(home, 'releases')
  if (!existsSync(top)) return []
  const places: TrackedScopePlace[] = []
  let scanned = 0
  for (const projEntry of readdirSync(top, { withFileTypes: true })) {
    if (!projEntry.isDirectory() || !ruleName(projEntry.name)) continue
    for (const branchEntry of readdirSync(join(top, projEntry.name), { withFileTypes: true })) {
      if (!branchEntry.isDirectory() || !ruleName(branchEntry.name)) continue
      scanned++
      if (scanned > MAX_SCANNED_FOLDERS) return places
      const dir = join(top, projEntry.name, branchEntry.name)
      const rootPath = join(dir, 'root.json')
      if (!existsSync(rootPath)) continue
      let parsed: ParsedRootFile
      try {
        parsed = await readRootAt(rootPath)
      } catch {
        continue
      }
      // Recover project/branch names from checkpoint.json if hashed, else decodeURIComponent.
      let project: string | undefined
      let branch: string | undefined
      if (!projEntry.name.startsWith('sha256-')) {
        try {
          project = decodeURIComponent(projEntry.name)
        } catch {
          project = undefined
        }
      }
      if (!branchEntry.name.startsWith('sha256-')) {
        try {
          branch = decodeURIComponent(branchEntry.name)
        } catch {
          branch = undefined
        }
      }
      const cpPath = join(dir, 'checkpoint.json')
      if ((!project || !branch) && existsSync(cpPath)) {
        try {
          const cp = parseJson(readText(cpPath, MAX_PROOF, 'checkpoint'), 'checkpoint') as Record<string, unknown>
          if (typeof cp.project === 'string') project = cp.project
          if (typeof cp.branch === 'string') branch = cp.branch
        } catch {
          // Ignore unreadable checkpoint during discovery.
        }
      }
      if (project && branch) places.push({ project, branch, root: parsed })
    }
  }
  return places.toSorted((a, b) => compareUtf8(a.project, b.project) || compareUtf8(a.branch, b.branch))
}
