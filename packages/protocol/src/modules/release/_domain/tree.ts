import { domainSha256, MAX_CANONICAL_BYTES } from '../../canonical/_domain/canonical.ts'
import { ASSIGNED, ESCAPE_DI, FOLD, GEORGIAN, HFS_IGNORABLE, NTFS_FOLD } from '../_constants/unicode-16.ts'

/**
 * `tree1`: the digest of the source tree of a release.
 *
 * The record is `(tree1 (:entries ((path kind sha256 size) ...)) (:v 1))` in csexp1. Each entry is a file (`f`), an
 * executable file (`x`) or a link (`l`, its bytes are the target), with the SHA-256 and the length of its bytes. The
 * entries come in the order of the bytes of their paths, the order of a Git tree. No Git object ID is in it, so a
 * SHA-1 and a SHA-256 repository give one ID. The ID is `tree1:` and the SHA-256 of `xpscapes:tree1`, a NUL byte and
 * the record. Only the ID is published.
 *
 * The rules of the paths make sure that each signed tree can be checked out on each disk: one path for each file
 * after the disk folds case, the Unicode form and the characters that it ignores, and no name that Git or Windows
 * refuses. The Unicode data is frozen at 16.0 in packages/protocol/data/unicode-16.0.0.json.
 *
 * All functions here are pure: no Node import, WebCrypto only, so a page runs them. The caller reads each file and
 * hashes its bytes as a stream.
 */

export const TREE_ID = /^tree1:[0-9a-f]{64}$/

export const TREE_LIMITS = {
  /** Every entry of every Git tree object: files, links, submodules and folders. */
  entries: 100000,
  pathBytes: 1024,
  /** NAME_MAX of APFS and ext4. */
  partBytes: 255,
  blobBytes: 1073741824,
  allBlobBytes: 4294967296,
  recordBytes: 16777216,
  /** A `.gitattributes` file that a copy or an archive holds. */
  attributesBytes: 65536,
  /** One pax header body of a tar archive. */
  paxBytes: 8192,
  /** A tar archive: all blob bytes, and per entry at most 9 727 bytes of headers and padding. */
  tarBytes: 5368709120,
} as const satisfies Record<string, number>

export type TreeFaultCode =
  | 'unicode'
  | 'entries'
  | 'submodule'
  | 'mode'
  | 'path-long'
  | 'file-big'
  | 'files-big'
  | 'record-big'
  | 'empty-folder'
  | 'utf8'
  | 'absolute'
  | 'control'
  | 'backslash'
  | 'unassigned'
  | 'nfc'
  | 'empty-part'
  | 'dot-part'
  | 'part-long'
  | 'git-name'
  | 'windows-name'
  | 'link-nul'
  | 'tree-name'
  | 'order'
  | 'collision'

/** A path that a release cannot hold, with the text for a person. */
export class TreeFault extends Error {
  readonly code: TreeFaultCode
  readonly text: string

  constructor(code: TreeFaultCode, text: string) {
    super(text)
    this.name = 'TreeFault'
    this.code = code
    this.text = text
  }
}

/** One file or link of a tree. `mode` is `100644`, `100755` or `120000`; `sha256` is the digest of its bytes. */
export interface TreeEntry {
  path: Uint8Array
  mode: string
  size: number
  sha256: Uint8Array
}

/** One entry of a listing in walk order. `mode` is the raw mode of the tree entry; `size` is null when unknown. */
export interface TreeListingItem {
  path: Uint8Array
  mode: string
  size: number | null
}

const FILE_MODES: ReadonlyMap<string, string> = new Map([
  ['100644', 'f'],
  ['100755', 'x'],
  ['120000', 'l'],
])
const FOLDER_MODE = '40000'
const SUBMODULE_MODE = '160000'

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const encoder = new TextEncoder()

function say(code: TreeFaultCode, p = '', q = ''): string {
  switch (code) {
    case 'unicode':
      return 'This program knows a Unicode version older than 16.0, so it cannot check the paths of a tree.'
    case 'entries':
      return 'The tree has more than 100000 entries (files and folders).'
    case 'submodule':
      return 'The path ' + p + ' is a submodule. A release cannot hold a submodule.'
    case 'mode':
      return 'The path ' + p + ' has the Git mode ' + q + '. A release holds only the modes 100644, 100755 and 120000.'
    case 'path-long':
      return 'The path ' + p + ' is longer than 1024 bytes.'
    case 'file-big':
      return 'The file ' + p + ' is larger than 1 GiB.'
    case 'files-big':
      return 'The files of the tree are larger than 4 GiB together.'
    case 'record-big':
      return 'The record of the tree is larger than 16 MiB.'
    case 'empty-folder':
      if (p === '') return 'The tree of the commit is empty. A release must hold files.'
      return (
        'The folder ' +
        p +
        ' is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.'
      )
    case 'utf8':
      return 'The path ' + p + ' is not UTF-8.'
    case 'absolute':
      return 'The path ' + p + ' starts with "/".'
    case 'control':
      return 'The path ' + p + ' holds a control character.'
    case 'backslash':
      return 'The path ' + p + ' holds a backslash.'
    case 'unassigned':
      return 'The path ' + p + ' holds a code point that Unicode 16.0 does not assign.'
    case 'nfc':
      return 'The path ' + p + ' is not in the Unicode form NFC.'
    case 'empty-part':
      return 'The path ' + p + ' has an empty part.'
    case 'dot-part':
      return 'The path ' + p + ' has a part "." or "..".'
    case 'part-long':
      return 'The path ' + p + ' has a part longer than 255 bytes.'
    case 'git-name':
      return 'The path ' + p + ' has a part that a disk can read as .git or .gitmodules.'
    case 'windows-name':
      return (
        'The path ' +
        p +
        ' has a part that Windows cannot hold: one of < > : " | ? *, a dot or space at its end, or a device name' +
        ' such as CON or COM1.'
      )
    case 'link-nul':
      return 'The link ' + p + ' holds a NUL byte in its target. No disk can hold this link.'
    case 'tree-name':
      return 'A Git tree in ' + p + ' holds a name that is empty or holds "/". Git does not make such a tree.'
    case 'order':
      return 'The tree lists ' + p + ' after ' + q + '. A Git tree lists each path once, in the order of its bytes.'
    case 'collision':
      return (
        'The paths ' +
        p +
        ' and ' +
        q +
        ' are one path on a disk that ignores case, the Unicode form or some invisible characters.'
      )
  }
}

/**
 * The text of a fault, for a reader that finds it itself (`empty-folder`, `tree-name`, `link-nul`). `path` goes
 * through `showPath`; an empty or missing path with `empty-folder` is the empty tree. `other` is the mode of
 * `mode` or the earlier path of `order` and `collision`.
 */
export function treeFaultText(code: TreeFaultCode, path?: Uint8Array, other?: Uint8Array | string): string {
  const q = other === undefined ? '' : showPath(typeof other === 'string' ? encoder.encode(other) : other)
  return say(code, path === undefined ? '' : showPath(path), q)
}

function fault(code: TreeFaultCode, p = '', q = ''): { code: TreeFaultCode; text: string } {
  return { code, text: say(code, p, q) }
}

function inRanges(ranges: readonly (readonly [number, number])[], c: number): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const r = ranges[mid]!
    if (c < r[0]) hi = mid - 1
    else if (c > r[1]) lo = mid + 1
    else return true
  }
  return false
}

const isControl = (c: number) => c <= 0x1f || (c >= 0x7f && c <= 0x9f)
// U+0000 to U+0377 are all assigned in Unicode 16.0: most paths need no search.
const isAssigned = (c: number) => c <= 0x377 || inRanges(ASSIGNED, c)
const mustEscape = (c: number) => isControl(c) || c === 0x5c || c === 0x2028 || c === 0x2029 || inRanges(ESCAPE_DI, c)

/** The length of the code point that starts at `i`, or 0 when the bytes there are not a whole valid one (WHATWG). */
function sequenceAt(b: Uint8Array, i: number): number {
  const x = b[i]!
  if (x < 0x80) return 1
  let n: number
  let lo = 0x80
  let hi = 0xbf
  if (x >= 0xc2 && x <= 0xdf) n = 2
  else if (x >= 0xe0 && x <= 0xef) {
    n = 3
    if (x === 0xe0) lo = 0xa0
    if (x === 0xed) hi = 0x9f
  } else if (x >= 0xf0 && x <= 0xf4) {
    n = 4
    if (x === 0xf0) lo = 0x90
    if (x === 0xf4) hi = 0x8f
  } else return 0
  if (i + n > b.length) return 0
  const second = b[i + 1]!
  if (second < lo || second > hi) return 0
  for (let k = 2; k < n; k++) if (b[i + k]! < 0x80 || b[i + k]! > 0xbf) return 0
  return n
}

const hexUpper = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, '0')

/**
 * A path as a person can read it. Valid UTF-8 shows as text, except that each control character, `\`, U+2028,
 * U+2029 and each Default_Ignorable code point shows as `\u{X}`. Each byte of an invalid part shows as `\xHH`. The
 * invalid parts are the maximal subparts of WHATWG decoding: their bytes after the first are continuation bytes,
 * which never start a code point, so a byte at a time gives the same split.
 */
export function showPath(path: Uint8Array): string {
  let out = ''
  let i = 0
  while (i < path.length) {
    const n = sequenceAt(path, i)
    if (n === 0) {
      out += '\\x' + hexUpper(path[i]!, 2)
      i += 1
      continue
    }
    const c = utf8.decode(path.subarray(i, i + n)).codePointAt(0)!
    out += mustEscape(c) ? '\\u{' + c.toString(16).toUpperCase() + '}' : String.fromCodePoint(c)
    i += n
  }
  return out
}

/**
 * The key under which a disk that ignores case, the Unicode form and some invisible characters stores a name: NFD;
 * drop the 16 code points that HFS+ ignores; full case folding (statuses C and F) of Unicode 16.0, and dotless i to
 * i as NTFS does (the `ntfs` row of the data file: this also refuses `.gıt`); Nuskhuri to Mkhedruli as HFS+ does; NFC.
 */
export function foldKey(path: string): string {
  let out = ''
  for (const ch of path.normalize('NFD')) {
    const c = ch.codePointAt(0)!
    if (HFS_IGNORABLE.has(c)) continue
    const folded = NTFS_FOLD.get(c) ?? FOLD.get(c) ?? ch
    for (const g of folded) {
      const k = g.codePointAt(0)!
      out += inRanges(GEORGIAN.ranges, k) ? String.fromCodePoint(k + GEORGIAN.delta) : g
    }
  }
  return out.normalize('NFC')
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return a.length - b.length
}

/** A new array in the order of the bytes of the paths (the order of `tree1`). */
export function sortListing<T extends { path: Uint8Array }>(listing: readonly T[]): T[] {
  return listing.toSorted((a, b) => compareBytes(a.path, b.path))
}

const decimalDigits = (n: number) => String(n).length

/** The bytes that one entry adds to the record: `(`, the path atom, `2:tf`, `33:b` + 32, `9:i` + 8, `)`. */
const entryBytes = (pathBytes: number) => 55 + pathBytes + decimalDigits(pathBytes + 1)
/** The header `(6:stree1(8:kentries(` and the tail `))(2:kv9:i<8>))`. */
const RECORD_FRAME_BYTES = 41

function utf8Length(text: string): number {
  let n = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)!
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4
  }
  return n
}

const GIT_SHORT_NAME = /^(git|gitmod|gi7eba)~[0-9]+$/
const WINDOWS_CHARACTER = /[<>:"|?*]/
/** The device names of Windows (F19). The digit after `com` or `lpt` may be a superscript one, two or three. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00B9\u00B2\u00B3])$/

type Folder = (part: string) => string

/** A part that a disk can read as `.git` or `.gitmodules`, also by an NTFS stream name or an 8.3 short name. */
function isGitName(part: string, key: Folder): boolean {
  let n = key(part)
  const colon = n.indexOf(':')
  if (colon >= 0) n = n.slice(0, colon)
  n = n.replace(/[. ]+$/, '')
  return n === '.git' || n === '.gitmodules' || GIT_SHORT_NAME.test(n)
}

/**
 * A part that Windows cannot hold. The device test takes the fold key up to its first `.` and removes the spaces at
 * its end (`CON .txt` is the device CON). Windows and the Git check for Windows refuse these names at a checkout.
 */
function isWindowsName(part: string, key: Folder): boolean {
  if (WINDOWS_CHARACTER.test(part) || part.endsWith('.') || part.endsWith(' ')) return true
  const k = key(part)
  const dot = k.indexOf('.')
  return WINDOWS_DEVICE.test((dot < 0 ? k : k.slice(0, dot)).replace(/ +$/, ''))
}

/** Phase 2: the rules of one path. */
function pathFault(path: Uint8Array, key: Folder): { code: TreeFaultCode; text: string } | null {
  let text: string
  try {
    text = utf8.decode(path)
  } catch {
    return fault('utf8', showPath(path))
  }
  const p = () => showPath(path)
  if (path[0] === 0x2f) return fault('absolute', p())
  let control = false
  let unassigned = false
  for (const ch of text) {
    const c = ch.codePointAt(0)!
    if (isControl(c)) control = true
    else if (!isAssigned(c)) unassigned = true
  }
  if (control) return fault('control', p())
  if (path.includes(0x5c)) return fault('backslash', p())
  if (unassigned) return fault('unassigned', p())
  if (text !== text.normalize('NFC')) return fault('nfc', p())
  const parts = text.split('/')
  if (parts.some((part) => part === '')) return fault('empty-part', p())
  if (parts.some((part) => part === '.' || part === '..')) return fault('dot-part', p())
  if (parts.some((part) => part.length > TREE_LIMITS.partBytes / 4 && utf8Length(part) > TREE_LIMITS.partBytes))
    return fault('part-long', p())
  // The cache `key` holds the names of folders only: the fold key of the last part is kept for this path alone.
  const leaf = parts[parts.length - 1]!
  let leafKey: string | undefined
  const fold: Folder = (part) => (part === leaf ? (leafKey ??= foldKey(part)) : key(part))
  if (parts.some((part) => isGitName(part, fold))) return fault('git-name', p())
  if (parts.some((part) => isWindowsName(part, fold))) return fault('windows-name', p())
  return null
}

/** True when this runtime composes a pair that Unicode 16.0 added (Kirat Rai), so its NFC is 16.0 or later. */
function knowsUnicode16(): boolean {
  return '\u{16D67}\u{16D67}'.normalize('NFC') === '\u{16D68}'
}

function listingFault(
  listing: readonly TreeListingItem[],
  folders: boolean,
): { code: TreeFaultCode; text: string } | null {
  // Phase 0.
  if (!knowsUnicode16()) return fault('unicode')
  if (listing.length === 0) return fault('empty-folder')
  if (listing.length > TREE_LIMITS.entries) return fault('entries')

  // Phase 1: limits and modes, before one blob byte is read.
  let blobBytes = 0
  let recordBytes = RECORD_FRAME_BYTES
  for (let i = 0; i < listing.length; i++) {
    const { path, mode, size } = listing[i]!
    if (size !== null && !(Number.isInteger(size) && size >= 0)) throw new TypeError('A size is not a whole number.')
    const p = () => showPath(path)
    if (mode === SUBMODULE_MODE) return fault('submodule', p())
    const folder = mode === FOLDER_MODE
    if (!FILE_MODES.has(mode) && !(folders && folder)) return fault('mode', p(), showPath(encoder.encode(mode)))
    if (path.length > TREE_LIMITS.pathBytes) return fault('path-long', p())
    if (size !== null && size > TREE_LIMITS.blobBytes) return fault('file-big', p())
    blobBytes += size ?? 0
    if (blobBytes > TREE_LIMITS.allBlobBytes) return fault('files-big')
    if (!folder) {
      recordBytes += entryBytes(path.length)
      if (recordBytes > TREE_LIMITS.recordBytes) return fault('record-big')
    }
    // A listing in walk order holds the content of a folder right after it. Choice where the text does not
    // decide: a folder that the next item is not under is empty. In another order this refuses a folder that is
    // not empty, never the reverse.
    if (folder) {
      const next = listing[i + 1]?.path
      const under = next !== undefined && next.length > path.length + 1 && next[path.length] === 0x2f
      if (!under || compareBytes(next.subarray(0, path.length), path) !== 0) return fault('empty-folder', p())
    }
  }

  // Each folder item has an item under it now, so the paths of the files hold every folder. Phases 2 to 4 read the
  // files and links only.
  const files = folders ? listing.filter((item) => item.mode !== FOLDER_MODE) : listing
  const keys = new Map<string, string>()
  const key: Folder = (part) => {
    let k = keys.get(part)
    if (k === undefined) {
      k = foldKey(part)
      keys.set(part, k)
    }
    return k
  }

  // Phase 2: the rules of each path.
  for (const { path } of files) {
    const found = pathFault(path, key)
    if (found) return found
  }

  // Phase 3: strictly ascending bytes.
  for (let i = 1; i < files.length; i++)
    if (compareBytes(files[i - 1]!.path, files[i]!.path) >= 0)
      return fault('order', showPath(files[i]!.path), showPath(files[i - 1]!.path))

  // Phase 4: collisions of the fold keys, and the count of files and folders. The paths are sorted, so the entries
  // under one folder are next to each other: a folder that the entry before does not have is new. Two paths meet
  // when the fold keys of all their parts are equal (no fold key holds "/"), so a name can only meet a name in the
  // same folder: `names[k]` maps the fold key of each name seen in the k-th folder of the current path to its owner.
  // The map of a folder is dropped when the paths leave it, so the memory holds the names of the open folders only.
  // An owner is one number: item * 4096 + bytes * 2 + (1 for a folder), with bytes <= 1024. Time: each part of each
  // path is read a fixed number of times, so the work is linear in the bytes of the listing.
  const names: Map<string, number>[] = [new Map()]
  const shown = (owner: number) => {
    const item = Math.floor(owner / 4096)
    const bytes = Math.floor((owner % 4096) / 2)
    return showPath(files[item]!.path.subarray(0, bytes)) + (owner % 2 === 1 ? '/' : '')
  }
  let count = 0
  let before: string[] = []
  for (let i = 0; i < files.length; i++) {
    const path = files[i]!.path
    const parts = utf8.decode(path).split('/')
    let same = 0
    const depth = parts.length - 1
    while (same < depth && same < before.length - 1 && parts[same] === before[same]) same++
    count += depth - same + 1
    if (count > TREE_LIMITS.entries) return fault('entries')
    names.length = same + 1
    // The byte length of each folder of the path ("/" is one byte and never inside another code point).
    const ends: number[] = []
    for (let b = 0; b < path.length; b++) if (path[b] === 0x2f) ends.push(b)
    ends.push(path.length)
    for (let k = same; k <= depth; k++) {
      const folder = k < depth
      const name = folder ? key(parts[k]!) : foldKey(parts[k]!)
      const earlier = names[k]!.get(name)
      const mine = i * 4096 + ends[k]! * 2 + (folder ? 1 : 0)
      // A new folder is new to the listing (sorted), and a file path is unique (phase 3): any hit is a collision.
      if (earlier !== undefined) return fault('collision', shown(mine), shown(earlier))
      names[k]!.set(name, mine)
      if (folder) names.push(new Map())
    }
    before = parts
  }
  return null
}

/**
 * The first fault of a listing in walk order, or null. Phase 0: the Unicode version of the runtime, an empty
 * listing, the number of items. Phase 1, item by item: modes, lengths, sizes, the size of the record, an empty
 * folder. Phase 2: the rules of each path. Phase 3: the order. Phase 4: collisions and the number of files and
 * folders. A Git reader feeds this while it walks; an item with mode `40000` is a folder, and its content follows it.
 */
export function treeListingFault(listing: readonly TreeListingItem[]): { code: TreeFaultCode; text: string } | null {
  return listingFault(listing, true)
}

/**
 * The record of a tree: its files and links in the order of the bytes of their paths. It throws `TreeFault` at the
 * first fault of `treeListingFault`; a folder (mode `40000`) is not an entry, so it is the fault `mode`.
 */
export function encodeTree(entries: readonly TreeEntry[]): Uint8Array {
  for (const e of entries) {
    if (!(e.path instanceof Uint8Array) || typeof e.mode !== 'string' || typeof e.size !== 'number')
      throw new TypeError('A tree entry needs a path, a mode and a size.')
    if (!(e.sha256 instanceof Uint8Array) || e.sha256.length !== 32)
      throw new TypeError('A tree entry needs the 32 bytes of a SHA-256.')
  }
  const found = listingFault(entries, false)
  if (found) throw new TreeFault(found.code, found.text)
  let size = RECORD_FRAME_BYTES
  for (const e of entries) size += entryBytes(e.path.length)
  if (size > MAX_CANONICAL_BYTES) throw new Error('The record of the tree has a wrong size.')
  // The csexp1 bytes of `(tree1 (:entries ((path kind sha256 size) ...)) (:v 1))`, written into one array of the
  // exact size, with no object for each entry. An atom is `<1 + payload length>:<tag><payload>`. Phase 2 checked that
  // each path is UTF-8, so its bytes are the bytes of its string atom.
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  let at = 0
  const ascii = (text: string) => {
    for (let i = 0; i < text.length; i++) out[at++] = text.charCodeAt(i)
  }
  const int64 = (n: number) => {
    view.setUint32(at, Math.floor(n / 0x100000000))
    view.setUint32(at + 4, n >>> 0)
    at += 8
  }
  ascii('(6:stree1(8:kentries(')
  for (const e of entries) {
    ascii('(' + (e.path.length + 1) + ':t')
    out.set(e.path, at)
    at += e.path.length
    ascii('2:t' + FILE_MODES.get(e.mode)! + '33:b')
    out.set(e.sha256, at)
    at += 32
    ascii('9:i')
    int64(e.size)
    ascii(')')
  }
  ascii('))(2:kv9:i')
  int64(1)
  ascii('))')
  if (at !== size) throw new Error('The record of the tree has a wrong size.')
  return out
}

/** The `tree1` ID of a tree: `tree1:` and 64 hex digits. It throws `TreeFault` as `encodeTree` does. */
export async function treeId(entries: readonly TreeEntry[]): Promise<string> {
  return 'tree1:' + (await domainSha256('xpscapes:tree1', encodeTree(entries)))
}

const ATTRIBUTES = new Set([
  'filter',
  'export-subst',
  'export-ignore',
  'text',
  'eol',
  'crlf',
  'ident',
  'working-tree-encoding',
])

/**
 * The index after the closing quote of a pattern that starts with `"` at `at`, as Git's `unquote_c_style` reads it,
 * or -1 when Git does not read it as a quoted pattern (no closing quote, or an escape that Git refuses).
 */
const isOctal = (c: string | undefined) => c !== undefined && c >= '0' && c <= '7'

function quotedPatternEnd(line: string, at: number): number {
  if (line[at] !== '"') return -1
  for (let i = at + 1; i < line.length;) {
    const c = line[i]!
    if (c === '"') return i + 1
    if (c !== '\\') {
      i++
      continue
    }
    const e = line[i + 1]
    if (e !== undefined && 'abfnrtv\\"'.includes(e)) i += 2
    else if (e !== undefined && e >= '0' && e <= '3' && isOctal(line[i + 2]) && isOctal(line[i + 3])) i += 4
    else return -1
  }
  return -1
}

/**
 * The first setting of a `.gitattributes` file under which `git archive` or a checkout changes or leaves out the
 * bytes of a file, or null. Lines split on LF, and a line ends at its first NUL (`*.md export-ignore` and a NUL
 * sets export-ignore); a line whose first byte after blanks is `#` is a comment. Tokens split
 * on runs of space, TAB and CR, as Git splits them. The first token is the pattern; each later token names an
 * attribute after `-` or `!` and before `=` (an `[attr]` macro line too). Git skips a UTF-8 BOM at the start of the
 * file, and it reads a pattern that starts with `"` up to its closing quote: the attributes can follow that quote
 * with no space (`"*.txt"eol=crlf` sets eol), so they are read from there.
 */
export function attributesFault(bytes: Uint8Array): string | null {
  if (bytes.length > TREE_LIMITS.attributesBytes) return 'a file over 64 KiB'
  // Latin-1 keeps one character for each byte; the names are ASCII.
  let text = ''
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
  for (let i = start; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)))
  for (const whole of text.split('\n')) {
    // Git reads a line as a C string, so the line ends at its first NUL. The lines after it are still read: Git
    // reads them from a file in the work folder (git add, git check-attr), but not from a blob.
    const nul = whole.indexOf('\0')
    const line = nul < 0 ? whole : whole.slice(0, nul)
    const first = line.search(/[^ \t\r]/)
    if (first < 0 || line[first] === '#') continue
    const quoted = quotedPatternEnd(line, first)
    const tokens = line
      .slice(quoted >= 0 ? quoted : first)
      .split(/[ \t\r]+/)
      .filter((t) => t !== '')
    if (quoted < 0) tokens.shift()
    for (const token of tokens) {
      let name = token.startsWith('-') || token.startsWith('!') ? token.slice(1) : token
      const equals = name.indexOf('=')
      if (equals >= 0) name = name.slice(0, equals)
      if (ATTRIBUTES.has(name)) return name
    }
  }
  return null
}
