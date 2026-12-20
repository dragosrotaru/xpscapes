import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_RECORDS,
  decodeResolve,
  decodeRotation,
  joinBytes,
  recordId,
  verifyLog,
  type LogState,
  type PolicyResolve,
  type PolicyRotation,
  type Signed,
} from '../../../deps.ts'
import { utf8Bytes } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import { jsonText, readText, writeNew, writeWhole } from '../../shared/_services/files.ts'
import { MAX_OWNERS_FILE, ownersFileFromJson, ownersFileToJson, type OwnersFile } from '../_schemas/owners-file.ts'

/**
 * The owners files of a Scape folder: `releases/owners-v<version>-<12 hex>.json` for a change of owners (the 12
 * hex of the ID of the proposal, the change with no joins, so the name stays when joins are added), and
 * `releases/owners-v<version>-resolve-<12 hex>.json` for a resolve (the 12 hex of its ID). One record per file.
 *
 * Git carries the files, and anyone can write one. So a reader takes each record to the walk (the walk ignores
 * junk and the records of another branch), but OFFERS the key logs of a file only when its record decodes for
 * this project and branch and its name agrees with the record (docs/packages/protocol/policy-change.md,
 * 'The owners file'). A file that cannot be read gives a problem
 * in place of a record; the command that needs the file shows it.
 */

/** The name of an owners file. */
export const OWNERS_NAME = /^owners-v[0-9]+(-resolve)?-[0-9a-f]{12}\.json$/

/** The text for a file that Git could not merge (docs/tooling/cli.md, 'The steps'). */
export const conflictText = (file: string) =>
  `Git could not merge ${file}. Take the other side: git checkout --theirs ${file}. Then run this command again.`

/** The marks that Git writes into a file that it could not merge, each at the start of a line. */
const MARKS = /^(<{7}|={7}|>{7})( |$)/m

/** True when the text of a file holds the marks of a merge that Git could not finish. */
export const hasConflictMarks = (text: string) => MARKS.test(text)

/** A record of an owners file, decoded. `kind` is absent for junk. */
export type Decoded =
  | { kind: 'change'; record: PolicyRotation }
  | { kind: 'resolve'; record: PolicyResolve }
  | { kind?: undefined }

/** One owners file that could be read. */
export type OwnersEntry = {
  /** The name in `releases/`. */
  file: string
  bytes: Uint8Array
  /** The ID of the record. */
  id: string
  decoded: Decoded
  /** True when the record is a change or a resolve of this project and branch, and the name agrees with it. */
  belongs: boolean
  /** The verified key logs of the file, one for each person. Empty when the file does not belong. */
  logs: { log: Signed[]; state: LogState }[]
  /** Why the file does not belong, or why some of its logs are not offered. */
  problem?: string
}

/** The owners files of a folder: those that could be read, and the problem of each one that could not. */
export type History = { entries: OwnersEntry[]; problems: { file: string; reason: string }[] }

/** The folder `releases/`. A link in its place would make the tool read or write somewhere else. */
function releasesFolder(root: string): string {
  const folder = join(root, 'releases')
  const stat = lstatSync(folder, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Failure(`${folder} is a symbolic link. Make it a plain folder.`)
  if (stat && !stat.isDirectory()) throw new Failure(`${folder} is not a folder.`)
  return folder
}

export function decodeOwners(bytes: Uint8Array): Decoded {
  try {
    return { kind: 'change', record: decodeRotation(bytes) }
  } catch {
    // Not a change: maybe a resolve.
  }
  try {
    return { kind: 'resolve', record: decodeResolve(bytes) }
  } catch {
    return {}
  }
}

/**
 * The name of the owners file of a record: the version and the 12 hex of the ID of the proposal (a change with
 * no joins), or of the resolve. It throws for bytes that are neither a change nor a resolve.
 */
export async function ownersFileName(bytes: Uint8Array): Promise<string> {
  const decoded = decodeOwners(bytes)
  if (decoded.kind === 'change')
    return `owners-v${decoded.record.version}-${(await recordId('stmt1', joinBytes(decoded.record))).slice(6, 18)}.json`
  if (decoded.kind === 'resolve')
    return `owners-v${decoded.record.version}-resolve-${(await recordId('stmt1', bytes)).slice(6, 18)}.json`
  throw new Failure('The record is not a change of owners and not a resolve record.')
}

/** Why a decoded record does not belong to this project and branch, or nothing. */
async function notHere(file: string, bytes: Uint8Array, decoded: Decoded, project: string, branch: string) {
  if (decoded.kind === undefined) return 'Its record is not a change of owners and not a resolve record.'
  if (decoded.record.project !== project) return 'Its record is for another project.'
  if (decoded.record.branch !== branch) return `Its record is for branch ${plain(decoded.record.branch, 200)}.`
  if ((await ownersFileName(bytes)) !== file) return 'Its name does not agree with its record.'
  return undefined
}

/**
 * Reads each owners file of `releases/` in the order of the names. A link, a file over 2 MiB, a file with Git
 * conflict marks or a file not in the form of an owners file (policy-change.md, 'The owners file') gives a problem. At
 * most `MAX_RECORDS` (256) files: the walk reads no more. Worst case: 256 files of 2 MiB, and `verifyLog` of at most 32
 * logs of 128 entries each.
 */
export async function readHistory(root: string, project: string, branch: string): Promise<History> {
  const folder = releasesFolder(root)
  if (!existsSync(folder)) return { entries: [], problems: [] }
  const names = readdirSync(folder)
    .filter((name) => OWNERS_NAME.test(name))
    .toSorted()
  if (names.length > MAX_RECORDS)
    throw new Failure(
      `The folder releases holds more than ${MAX_RECORDS} owners files. This is the limit. Remove the owners ` +
        'files that do not belong.',
    )
  const entries: OwnersEntry[] = []
  const problems: { file: string; reason: string }[] = []
  for (const file of names) {
    let parsed: OwnersFile
    try {
      // `readText` opens the file with no follow of a link and reads at most the limit.
      const text = readText(join(folder, file), MAX_OWNERS_FILE, 'owners file')
      if (MARKS.test(text)) {
        problems.push({ file, reason: conflictText(`releases/${file}`) })
        continue
      }
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        // The message of the parser quotes the file: the person gets a plain text that names the file only.
        problems.push({ file, reason: `releases/${file} is not an owners file: it is not valid JSON.` })
        continue
      }
      parsed = ownersFileFromJson(value)
    } catch (error) {
      problems.push({ file, reason: `releases/${file} is not an owners file: ${plain(reason(error), 300)}` })
      continue
    }
    const decoded = decodeOwners(parsed.record)
    const id = await recordId('stmt1', parsed.record)
    const why = await notHere(file, parsed.record, decoded, project, branch)
    if (why !== undefined) {
      entries.push({ file, bytes: parsed.record, id, decoded, belongs: false, logs: [], problem: why })
      continue
    }
    const valid: OwnersEntry['logs'] = []
    let problem: string | undefined
    for (const log of parsed.logs) {
      const result = await verifyLog(log)
      if (result.status === 'valid') valid.push({ log, state: result.state })
      else problem ??= `A key log of the file is not valid: ${plain(result.reason, 300)}`
    }
    // One log for each person: the file gives no log of a person with two.
    const count = new Map<string, number>()
    for (const { state } of valid) count.set(state.person, (count.get(state.person) ?? 0) + 1)
    const twice = [...count].filter(([, n]) => n > 1).map(([person]) => person)
    if (twice.length) problem ??= `The file holds two key logs of ${twice[0]}.`
    const logs = valid.filter(({ state }) => count.get(state.person) === 1)
    entries.push({ file, bytes: parsed.record, id, decoded, belongs: true, logs, ...(problem ? { problem } : {}) })
  }
  return { entries, problems }
}

/** Each record of the folder for the walk, junk included: the walk ignores what does not belong. */
export function historyRecords(history: History): Uint8Array[] {
  return history.entries.map((entry) => entry.bytes)
}

/** The logs that the owners files OFFER: only those of files that belong. The source is the path of the file. */
export function offeredLogs(history: History): { state: LogState; log: Signed[]; source: string }[] {
  return history.entries.flatMap((entry) =>
    entry.belongs ? entry.logs.map(({ state, log }) => ({ state, log, source: `releases/${entry.file}` })) : [],
  )
}

/**
 * Writes an owners file under the name of its record. `fresh` makes a new file and refuses a file that is there
 * (a proposal); else the file is replaced in one step (a join or an approval). It gives the name.
 */
export async function writeOwnersFile(root: string, file: OwnersFile, fresh: boolean): Promise<string> {
  const name = await ownersFileName(file.record)
  const text = jsonText(ownersFileToJson(file))
  if (utf8Bytes(text) > MAX_OWNERS_FILE) throw new Failure(`The owners file ${name} would be larger than 2 MiB.`)
  const folder = releasesFolder(root)
  const path = join(folder, name)
  if (fresh) {
    mkdirSync(folder, { recursive: true })
    // `writeNew` refuses a file and a link that are there.
    writeNew(path, text)
  } else {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Failure(`releases/${name} is a symbolic link. Make it a plain file.`)
    writeWhole(path, text, 0o644)
  }
  return name
}
