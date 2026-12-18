import type { EditRecord } from '../../../deps.ts'
import { plain } from '../../shared/_domain/plain.ts'

/**
 * The list of files that a release changes, and the marks of the history on it.
 *
 * The list comes from the bytes alone: the files of the new package and the files of the last release that the
 * person accepted. The history of the live folder gives only marks. Each program on this computer can write the
 * history and give each label, so a mark is a hint and never proof.
 */

export type ChangeKind = 'added' | 'changed' | 'removed'
export type Change = { path: string; change: ChangeKind; marks: string[] }

/** The SHA-256 of the bytes of each file, from the package path to `sha256:<64 hex>`. */
export type FileHashes = ReadonlyMap<string, string>

/** Where the old files came from. */
export type Base =
  | { kind: 'first' }
  | { kind: 'release'; sequence: number; manifest: string; from: 'package' | 'git'; where: string }

/** Each path that was added, changed or removed, sorted by path. With no old files, each file is new. */
export function compareFiles(before: FileHashes | undefined, after: FileHashes): Array<Omit<Change, 'marks'>> {
  const out: Array<Omit<Change, 'marks'>> = []
  for (const [path, hash] of after) {
    const old = before?.get(path)
    if (old === undefined) out.push({ path, change: 'added' })
    else if (old !== hash) out.push({ path, change: 'changed' })
  }
  if (before) for (const path of before.keys()) if (!after.has(path)) out.push({ path, change: 'removed' })
  // Code unit order, as the manifest of a package sorts its paths.
  return out.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/**
 * The name of the entry of a package path, or undefined for a path that is not an entry. The package and the
 * player read `.PAL` as an entry too.
 */
export function entryOf(path: string): string | undefined {
  if (!path.startsWith('content/') || !path.toLowerCase().endsWith('.pal')) return undefined
  return path.slice('content/'.length, -'.pal'.length) || undefined
}

/**
 * The records since the last release that the person accepted: those after the last `release` record that names
 * its manifest. All records when no such record exists, or when there is no accepted release.
 */
export function sinceRelease(records: readonly EditRecord[], manifest: string | undefined): EditRecord[] {
  if (manifest === undefined) return [...records]
  let at = -1
  records.forEach((record, index) => {
    if (record.kind === 'release' && record.manifest === manifest) at = index
  })
  return records.slice(at + 1)
}

/** The mark of the writer of one record. */
function writerMark(record: EditRecord): string {
  if (record.via === 'file') return 'file change'
  if (record.by === null) return 'no label'
  if (record.by === 'player') return 'the player'
  return 'label ' + record.by
}

/**
 * The marks of one entry. `now` is the hash of the trimmed text of the file in the new package: null when the
 * release removes it, undefined when the store cannot hold its text. `hashOf` gives the hash of a text. A record
 * whose `text` does not have its `after` hash lies, and its `after` counts for nothing.
 */
export function entryMarks(
  name: string,
  records: readonly EditRecord[],
  now: string | null | undefined,
  hashOf: (text: string) => string,
): string[] {
  const own = records.filter((record) => record.kind === 'entry' && record.name === name)
  const marks = [...new Set(own.map(writerMark))]
  const last = own.at(-1)
  const honest =
    last !== undefined &&
    now !== undefined &&
    last.after === now &&
    (last.text === undefined ? last.after === null : hashOf(last.text) === last.after)
  if (!honest) marks.push('no record')
  return marks
}

/**
 * The changes with their marks. `texts` gives, for each entry path of the new package, the hash of its trimmed
 * text (undefined: the store cannot hold it). Only entries get marks: a media file and the header have none.
 */
export function markChanges(
  changes: ReadonlyArray<Omit<Change, 'marks'>>,
  records: readonly EditRecord[],
  texts: ReadonlyMap<string, string | undefined>,
  hashOf: (text: string) => string,
): Change[] {
  return changes.map((item) => {
    const name = entryOf(item.path)
    if (name === undefined) return { ...item, marks: [] }
    const now = item.change === 'removed' ? null : texts.get(item.path)
    return { ...item, marks: entryMarks(name, records, now, hashOf) }
  })
}

/** One line for each change. Each text from a file name or the history passes through `plain`. */
export function changeLines(base: Base, changes: readonly Change[]): string[] {
  const head =
    base.kind === 'first'
      ? `  Changes   you accepted no release of this branch before, so each file is new: ${changes.length} files`
      : changes.length === 0
        ? `  Changes   no file changed since release ${base.sequence} that you accepted`
        : `  Changes   ${changes.length} files since release ${base.sequence} that you accepted (${plain(base.manifest)}, ` +
          `old files from ${base.from === 'package' ? 'the package' : 'Git commit'} ${plain(base.where)})`
  return [head, ...changes.map(line)]
}

function line(item: Change): string {
  const marks = item.marks.length ? '  (' + item.marks.map((mark) => plain(mark, 100)).join(', ') + ')' : ''
  return `    ${item.change.padEnd(8)} ${plain(item.path, 600)}${marks}`
}

/** The lines when the old files are not on this computer: each file of the new package, with no comparison. */
export function unlistedLines(sequence: number, paths: readonly string[]): string[] {
  return [
    `  Changes   the files of release ${sequence} that you accepted are not on this computer: the list below is each file of this release`,
    ...paths.map((path) => `    file     ${plain(path, 600)}`),
  ]
}
