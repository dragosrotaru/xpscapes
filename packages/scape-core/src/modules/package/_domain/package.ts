import { header } from '../../scape/_domain/header.ts'
import { FILE_TYPES, NAME, mediaKind, svgImage, type Media } from '../../scape/_domain/media.ts'
import type { Snapshot } from '../../scape/_domain/source.ts'

const codec = new TextEncoder()
/** For the texts that a person wrote (`scape.pal`, the `.pal` files, `book.txt`): it removes a byte-order mark. */
const utf8 = new TextDecoder('utf-8', { fatal: true })
/** For the manifest, which has one exact form: it keeps a byte-order mark, so JSON refuses it. */
const exact = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAGIC = codec.encode('XPSCAPE1')
const PREFIX = MAGIC.length + 4 + 32
export const MAX_BYTES = 256 * 1024 * 1024
const MAX_MANIFEST = 2 * 1024 * 1024
const MAX_FILES = 8192
type Entry = [path: string, id: string, size: number]
/** A row of the manifest that `unpack` checked against the bytes of the package. */
type Row = readonly [path: string, digest: string, size: number]
type Bytes = Uint8Array<ArrayBuffer>
const hex = (bytes: Uint8Array) => 'sha256:' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
async function hash(bytes: Bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}
export async function digest(bytes: Bytes) {
  return hex(await hash(bytes))
}

const STATEMENT = /^statements\/[a-z0-9_-]+\.json$/

/**
 * Whether the tool packs a file at this path of a Scape folder (a path from the folder root, with `/` between the
 * parts). These are the names that the selection takes:
 * - `scape.pal`;
 * - `content/<name><extension>`: `<name>` matches `NAME` (lower-case parts of `a-z`, `0-9`, `_` and `-`, with no dot,
 *   in folders with such names) and `<extension>` is `.pal` or a key of `FILE_TYPES`, in lower case;
 * - `statements/<name>.json` directly in `statements/`, where `<name>` has only `a-z`, `0-9`, `_` and `-`.
 * Nothing else: not `book.txt`, not `public/screens/`, not `content/notes.txt`, not `content/Tempo.pal`.
 *
 * It decides by the name only. A path alone cannot decide the rest of the selection, and the predicate does not
 * cover it: the file must be a plain file (not a link, not a folder); two files with one name (`content/a.pal` and
 * `content/a.png`) make the selection refuse the folder; `fileRole` refuses a path of more than 512 characters, and
 * the pack refuses a selection with too many files or bytes.
 */
export function isPackedPath(path: string): boolean {
  if (path === 'scape.pal') return true
  if (path.startsWith('statements/')) return STATEMENT.test(path)
  if (!path.startsWith('content/')) return false
  const dot = path.lastIndexOf('.')
  if (dot < 0) return false
  const extension = path.slice(dot)
  return (extension === '.pal' || Object.hasOwn(FILE_TYPES, extension)) && NAME.test(path.slice('content/'.length, dot))
}

export function fileRole(path: string) {
  if (path.length > 512 || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/.test(path))
    throw Error('Invalid package path.')
  if (path === 'scape.pal') return 'header'
  if (path === 'book.txt') return 'book'
  if (STATEMENT.test(path)) return 'statement'
  if (/^public\/screens\/[a-z0-9_-]+\/.+\.(html|css|js|png|jpg|jpeg|gif|webp|wav|mp3|woff2)$/.test(path))
    return 'program'
  if (path.startsWith('content/')) {
    const { name, ext } = entryName(path)
    if (NAME.test(name)) {
      if (ext === '.pal') return 'entry'
      if (Object.hasOwn(FILE_TYPES, ext)) return 'media'
    }
  }
  throw Error('Unsupported package path: ' + path)
}
function entryName(path: string) {
  const dot = path.lastIndexOf('.')
  return { name: path.slice('content/'.length, dot), ext: path.slice(dot) }
}

function check(entries: unknown): asserts entries is Entry[] {
  if (!Array.isArray(entries) || entries.length > MAX_FILES) throw Error('Invalid file count.')
  let previous = ''
  let total = 0
  const names = new Set<string>()
  const roles = new Set<string>()
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 3) throw Error('Invalid file record.')
    const [path, id, size] = entry
    if (
      typeof path !== 'string' ||
      path <= previous ||
      typeof id !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(id) ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      throw Error('Invalid or repeated file record.')
    previous = path
    const role = fileRole(path)
    roles.add(role)
    if (role === 'entry' || role === 'media') {
      const { name } = entryName(path)
      if (names.has(name)) throw Error('Two files use the name ' + name)
      names.add(name)
    }
    total += size
    if (total > MAX_BYTES || ((role === 'entry' || role === 'header') && size > 65536))
      throw Error('The selection is too large.')
  }
  if (roles.has('book')) {
    if ([...roles].some((role) => role !== 'book' && role !== 'statement'))
      throw Error('Book files must travel separately.')
  } else if (!roles.has('header')) throw Error('Select scape.pal or book.txt.')
}

/** A sorted list of explicit paths binds the raw bytes. Store equal bodies only once. */
export async function pack(files: ReadonlyMap<string, Bytes>) {
  const records: Entry[] = []
  const objects = new Map<string, Bytes>()
  let total = 0
  for (const path of [...files.keys()].toSorted()) {
    const data = files.get(path)!
    total += data.byteLength
    if (total > MAX_BYTES || records.length >= MAX_FILES) throw Error('The selection is too large.')
    const id = await digest(data)
    if (!objects.has(id)) objects.set(id, data)
    records.push([path, id, data.length])
  }
  check(records)
  const manifest = codec.encode(JSON.stringify(records))
  const size = PREFIX + manifest.length + [...objects.values()].reduce((sum, x) => sum + x.length, 0)
  if (manifest.length > MAX_MANIFEST || size > MAX_BYTES) throw Error('The package is too large.')
  const data = new Uint8Array(size)
  data.set(MAGIC)
  new DataView(data.buffer).setUint32(MAGIC.length, manifest.length)
  const pin = await hash(manifest)
  data.set(pin, MAGIC.length + 4)
  data.set(manifest, PREFIX)
  let offset = PREFIX + manifest.length
  for (const body of objects.values()) {
    data.set(body, offset)
    offset += body.length
  }
  return { data, id: hex(pin) }
}

/** A pin from outside the file checks the selection. A checksum alone cannot name the author. */
export async function unpack(data: Bytes, expected?: string) {
  if (data.length < PREFIX || data.length > MAX_BYTES || !MAGIC.every((b, i) => b === data[i]))
    throw Error('Unknown package format.')
  const size = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(MAGIC.length)
  if (size > MAX_MANIFEST || PREFIX + size > data.length) throw Error('Invalid manifest size.')
  const manifest = data.subarray(PREFIX, PREFIX + size)
  const id = await digest(manifest)
  if (id !== hex(data.subarray(MAGIC.length + 4, PREFIX)) || (expected !== undefined && id !== expected))
    throw Error('Manifest digest mismatch.')
  const raw = exact.decode(manifest)
  let entries: unknown
  try {
    entries = JSON.parse(raw)
  } catch {
    // The message of JSON.parse holds an excerpt of the file: a person gets a plain text.
    throw Error('The manifest of the package is not valid JSON.')
  }
  check(entries)
  if (JSON.stringify(entries) !== raw) throw Error('Invalid manifest encoding.')
  const files = new Map<string, Bytes>(),
    objects = new Map<string, Bytes>(),
    programs = new Map<string, Bytes>()
  let offset = PREFIX + size
  for (const [path, key, length] of entries) {
    let body = objects.get(key)
    if (!body) {
      if (offset + length > data.length) throw Error('Incomplete file.')
      body = data.subarray(offset, offset + length)
      if ((await digest(body)) !== key) throw Error('File digest mismatch for ' + path)
      objects.set(key, body)
      offset += length
    }
    if (body.length !== length) throw Error('File length mismatch.')
    files.set(path, body)
    if (fileRole(path) === 'program') programs.set(path, body)
  }
  if (offset !== data.length) throw Error('Unexpected data at end of package.')
  const book = files.has('book.txt') ? utf8.decode(files.get('book.txt')) : undefined
  // The rows `[path, digest, size]` of the manifest after the checks, in its order. Frozen: a caller cannot change them.
  const rows: readonly Row[] = Object.freeze(entries.map((entry) => Object.freeze([...entry] as const)))
  return { id, files, programs, book, rows }
}

/** At most `LIST_PATHS` paths of a list, in the order of their bytes, and the count of the other paths. */
export interface Bounded {
  paths: string[]
  more: number
}

/** The files of a package against the files of a source tree. Each path is in at most one list. */
export interface PackageAgainstSource {
  /** The number of rows of the package. */
  files: number
  /** The rows whose path is a file of the source with the same SHA-256 and size. */
  same: number
  /** The rows whose path the source does not hold. */
  absent: Bounded
  /** The rows whose path is a file of the source with other bytes or another size. */
  differs: Bounded
  /** The paths where the source holds a link: at the path of a row, or at a packed path that is no row. */
  link: Bounded
  /** The files of the source at a packed path that is no row. */
  omitted: Bounded
}

const LIST_PATHS = 20
const MAX_SOURCE_ENTRIES = 100_000
const FILE_MODES = new Set(['100644', '100755'])
const LINK_MODE = '120000'

/** A list that keeps its first `LIST_PATHS` paths in byte order and counts the rest. */
class BoundedList {
  private readonly kept: string[] = []
  private count = 0

  add(path: string): void {
    this.count++
    const kept = this.kept
    // The paths are ASCII, so the order of the strings is the order of the bytes.
    if (kept.length === LIST_PATHS && path >= kept[LIST_PATHS - 1]!) return
    let at = kept.length
    while (at > 0 && kept[at - 1]! > path) at--
    kept.splice(at, 0, path)
    if (kept.length > LIST_PATHS) kept.pop()
  }

  result(): Bounded {
    return { paths: [...this.kept], more: this.count - this.kept.length }
  }
}

/** The path of a source entry as a string, or null when it holds a byte above 0x7f (never a packed path). */
function asciiPath(bytes: Uint8Array): string | null {
  let text = ''
  for (const byte of bytes) {
    if (byte > 0x7f) return null
    text += String.fromCharCode(byte)
  }
  return text
}

/**
 * The files of a package against the entries of a source tree (the guide docs/tooling/cli.md, 'Check the source with
 * `verify --source`'). `rows` are `unpack().rows`. `source` holds the entries of a tree as the readers of
 * `@xpscapes/protocol/tree` give them (mode `100644`, `100755` or `120000`). It gives null when the package is not a
 * Scape (no row `scape.pal`).
 *
 * The work is about linear: one pass over the rows (at most 8 192, the package limit) and one pass over the source (at
 * most 100 000 entries, checked while it is read) with a map, and each list keeps at most 20 paths (at most 20 steps
 * for each path that it gets). A source path with a byte above 0x7f is never a packed path, and no row has one: it is
 * in no list. When the source names one path twice, the last entry counts (a reader never gives a path twice).
 */
export function packageAgainstSource(
  rows: readonly (readonly [string, string, number])[],
  source: Iterable<{ path: Uint8Array; mode: string; size: number; sha256: Uint8Array }>,
): PackageAgainstSource | null {
  if (rows.length > MAX_FILES) throw new RangeError('The package has more rows than a package can hold.')
  if (!rows.some((row) => row[0] === 'scape.pal')) return null
  const entries = new Map<string, { mode: string; size: number; sha256: Uint8Array }>()
  let read = 0
  for (const entry of source) {
    read++
    if (read > MAX_SOURCE_ENTRIES) throw new RangeError('The source has more entries than a source tree can hold.')
    const path = asciiPath(entry.path)
    if (path !== null) entries.set(path, entry)
  }
  const absent = new BoundedList()
  const differs = new BoundedList()
  const link = new BoundedList()
  const omitted = new BoundedList()
  const rowPaths = new Set<string>()
  let same = 0
  for (const [path, id, size] of rows) {
    // `unpack` never gives one path twice. Two rows with one path would put the path into two answers.
    if (rowPaths.has(path)) throw new RangeError('The package has two rows with one path.')
    rowPaths.add(path)
    const entry = entries.get(path)
    if (entry === undefined) absent.add(path)
    else if (entry.mode === LINK_MODE) link.add(path)
    // Choice where the text does not decide: an entry of another mode is never `same`; it counts as other bytes.
    else if (FILE_MODES.has(entry.mode) && entry.size === size && hex(entry.sha256) === id) same++
    else differs.add(path)
  }
  for (const [path, entry] of entries) {
    if (rowPaths.has(path) || !isPackedPath(path)) continue
    if (entry.mode === LINK_MODE) link.add(path)
    else if (FILE_MODES.has(entry.mode)) omitted.add(path)
  }
  return {
    files: rows.length,
    same,
    absent: absent.result(),
    differs: differs.result(),
    link: link.result(),
    omitted: omitted.result(),
  }
}

export function playback(item: Awaited<ReturnType<typeof unpack>>) {
  const file = item.files.get('scape.pal')
  if (!file) throw Error('This is a document.')
  const fields = header(utf8.decode(file))
  const media: Record<string, Media> = Object.create(null)
  const texts: Record<string, string> = Object.create(null)
  const close = () => {
    for (const { url } of Object.values(media)) if (url.startsWith('blob:')) URL.revokeObjectURL(url)
  }
  try {
    for (const [path, body] of item.files) {
      if (!path.startsWith('content/')) continue
      const { name, ext } = entryName(path)
      if (ext === '.pal') texts[name] = utf8.decode(body).trim()
      else {
        const mime = FILE_TYPES[ext]!
        const url = mime === FILE_TYPES['.svg'] ? svgImage(body) : URL.createObjectURL(new Blob([body], { type: mime }))
        media[name] = { url, mime, kind: mediaKind(mime) }
      }
    }
    const snapshot: Snapshot = { ...fields, texts, media }
    return { snapshot, close }
  } catch (error) {
    close()
    throw error
  }
}
