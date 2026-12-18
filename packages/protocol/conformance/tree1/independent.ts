/**
 * A second reader of the `tree1` vectors (packages/protocol/test-vectors/tree1-v1.json). It shares no code with
 * tree.ts or with the constants made from the Unicode data. It has its own UTF-8 decoder, its own `csexp1` writer of
 * the record, its own byte sort, its own fold key and `showPath` built from packages/protocol/data/unicode-16.0.0.json,
 * its own tar reader of the tar form (the guide docs/packages/protocol/tree1.md, 'The mapping'), and it hashes with
 * `node:crypto`. NFC and NFD come
 * from the runtime (`String.prototype.normalize`).
 *
 * It gives a code and a text for each refusal, as tree.ts and the reader of the page must give them.
 *
 * A reader that lacks a part of the data names it in `lacks`. Then it reports each case that needs that part as
 * skipped, never as passed. Without `fold` it folds only A to Z; without `normalize` it does not normalize.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export type Need = 'normalize' | 'fold'
export type Range = [number, number]

export interface UnicodeData {
  unicode: string
  assigned: Range[]
  defaultIgnorable: Range[]
  hfsIgnorable: string[]
  georgian: { ranges: Range[]; delta: number }
  fold: [string, string, string][]
  ntfs: [string, string][]
}

export interface Fault {
  code: string
  text: string
  /** For a collision: the hex of the UTF-8 of the fold key of each colliding path or folder. */
  keys?: string[]
}

/** An entry of a vector: a blob in hex (`b`), or its size and SHA-256 (`s`, `h`). A listing item may have no size. */
export interface VectorEntry {
  p: string
  m: string
  b?: string
  s?: number
  h?: string
}

export interface TreeCase {
  name: string
  /** `tree`: the entries of `treeId`. `listing`: the items of `treeListingFault`, folders (mode 40000) too. */
  form: 'tree' | 'listing'
  entries?: VectorEntry[]
  /** `count` entries; path i is the decimal i with zeros in front to `pad` digits, mode 100644, an empty blob. */
  many?: { count: number; pad: number }
  needs: Need[]
  expect: { id: string; record?: string } | Fault
}

export interface TarCase {
  name: string
  needs: Need[]
  /** The bytes up to the last block that is not zero, and the length of the whole file (zeros after the bytes). */
  tar: { length: number; base64: string }
  expect: { entries: number; id: string } | Fault
}

export interface VectorFile {
  unicodeData: string
  valid: TreeCase[]
  refused: TreeCase[]
  tar: TarCase[]
}

export interface CaseResult {
  name: string
  status: 'passed' | 'failed' | 'skipped'
  detail: string
}

const DATA_PATH = fileURLToPath(new URL('../../data/unicode-16.0.0.json', import.meta.url))

export function readUnicodeData(path = DATA_PATH): UnicodeData {
  return JSON.parse(readFileSync(path, 'utf8')) as UnicodeData
}

/** The SHA-256 of the data keys, as the vector file names it. */
export function unicodeDataHash(d: UnicodeData): string {
  const { unicode, assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs } = d
  const text = JSON.stringify({ unicode, assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs })
  return createHash('sha256').update(text).digest('hex')
}

const LIMIT = {
  entries: 100000,
  pathBytes: 1024,
  partBytes: 255,
  blobBytes: 2 ** 30,
  allBlobBytes: 2 ** 32,
  recordBytes: 16 * 2 ** 20,
  attributesBytes: 64 * 1024,
  paxBytes: 8192,
  tarBytes: 2 ** 32 + 2 ** 30,
}

const hexOf = (b: Uint8Array) => Buffer.from(b).toString('hex')
const fromHex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'))
const utf8Bytes = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'))

/** Byte order: the first byte that differs, else the shorter one first. */
function byteOrder(a: Uint8Array, b: Uint8Array): number {
  let i = 0
  while (i < a.length && i < b.length) {
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1
    i++
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
}

function within(ranges: readonly Range[], c: number): boolean {
  let lo = 0
  let hi = ranges.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (ranges[mid]![1] < c) lo = mid + 1
    else hi = mid
  }
  return lo < ranges.length && ranges[lo]![0] <= c
}

type Piece = { cp: number } | { bad: number[] }

/** The decoder of the WHATWG Encoding standard: each code point, or the bytes of each maximal invalid subpart. */
function pieces(bytes: Uint8Array): Piece[] {
  const out: Piece[] = []
  let need = 0
  let cp = 0
  let lower = 0x80
  let upper = 0xbf
  let held: number[] = []
  let i = 0
  while (i < bytes.length) {
    const byte = bytes[i]!
    if (need === 0) {
      i++
      if (byte <= 0x7f) out.push({ cp: byte })
      else if (byte >= 0xc2 && byte <= 0xdf) [need, cp, held] = [1, byte & 0x1f, [byte]]
      else if (byte >= 0xe0 && byte <= 0xef) {
        if (byte === 0xe0) lower = 0xa0
        if (byte === 0xed) upper = 0x9f
        ;[need, cp, held] = [2, byte & 0x0f, [byte]]
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        if (byte === 0xf0) lower = 0x90
        if (byte === 0xf4) upper = 0x8f
        ;[need, cp, held] = [3, byte & 0x07, [byte]]
      } else out.push({ bad: [byte] })
      continue
    }
    if (byte < lower || byte > upper) {
      // The byte is read again as the start of the next piece.
      out.push({ bad: held })
      ;[need, lower, upper, held] = [0, 0x80, 0xbf, []]
      continue
    }
    i++
    lower = 0x80
    upper = 0xbf
    cp = (cp << 6) | (byte & 0x3f)
    held.push(byte)
    if (held.length === need + 1) {
      out.push({ cp })
      need = 0
      held = []
    }
  }
  if (need !== 0) out.push({ bad: held })
  return out
}

const fromHexCode = (h: string) => parseInt(h, 16)

const ASCII_FOLD: [string, string, string][] = []
for (let c = 0x41; c <= 0x5a; c++)
  ASCII_FOLD.push([c.toString(16).toUpperCase(), 'C', (c + 0x20).toString(16).toUpperCase()])

// F19: the device names. The digit after com and lpt is 1 to 9 or a superscript one, two or three.
const DEVICES = new Set(['con', 'prn', 'aux', 'nul', 'conin$', 'conout$'])
for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '\u00B9', '\u00B2', '\u00B3'])
  DEVICES.add('com' + d).add('lpt' + d)

type Tree = { id: string; record: Uint8Array } | Fault
type Item = { path: Uint8Array; mode: string; size: number | null }
export type TarEntry = { path: Uint8Array; mode: string; size: number; sha256: Uint8Array }
/** An entry of a tree case. A listing item may have no size; an entry of `treeId` always has one. */
export type CaseEntry = { path: Uint8Array; mode: string; size: number | null; sha256: Uint8Array }
/** The listing of a tar archive after step 9 before `treeId`, or the first refusal. */
export type TarListing = { entries: TarEntry[] } | Fault

export class Tree1Reader {
  readonly lacks: ReadonlySet<Need>
  private readonly assigned: Range[]
  private readonly escape: Range[]
  private readonly ignored: Set<number>
  private readonly fold: Map<number, number[]>
  private readonly ntfs: Map<number, number>
  private readonly georgian: { ranges: Range[]; delta: number }
  private readonly keys = new Map<string, string>()

  constructor(data: UnicodeData = readUnicodeData(), lacks: readonly Need[] = []) {
    this.lacks = new Set(lacks)
    const folds = this.lacks.has('fold')
    this.assigned = data.assigned
    this.escape = data.defaultIgnorable
    this.ignored = new Set(folds ? [] : data.hfsIgnorable.map(fromHexCode))
    this.fold = new Map(
      (folds ? ASCII_FOLD : data.fold).map(([c, , t]) => [fromHexCode(c), t.split(' ').map(fromHexCode)]),
    )
    this.ntfs = new Map(folds ? [] : data.ntfs.map(([c, t]) => [fromHexCode(c), fromHexCode(t)]))
    this.georgian = folds ? { ranges: [], delta: 0 } : data.georgian
  }

  private nfd(s: string): string {
    return this.lacks.has('normalize') ? s : s.normalize('NFD')
  }

  private nfc(s: string): string {
    return this.lacks.has('normalize') ? s : s.normalize('NFC')
  }

  /** The fold key of one part: NFD, drop the HFS+ ignorables, fold, NTFS, Georgian, NFC. */
  foldPart(part: string): string {
    const known = this.keys.get(part)
    if (known !== undefined) return known
    const out: number[] = []
    for (const ch of this.nfd(part)) {
      const c = ch.codePointAt(0)!
      if (this.ignored.has(c)) continue
      for (const t of this.fold.get(c) ?? [c]) {
        const n = this.ntfs.get(t) ?? t
        out.push(within(this.georgian.ranges, n) ? n + this.georgian.delta : n)
      }
    }
    const key = this.nfc(String.fromCodePoint(...out))
    this.keys.set(part, key)
    return key
  }

  showPath(bytes: Uint8Array): string {
    let s = ''
    for (const piece of pieces(bytes)) {
      if ('bad' in piece) {
        for (const b of piece.bad) s += '\\x' + b.toString(16).toUpperCase().padStart(2, '0')
        continue
      }
      const c = piece.cp
      const escaped =
        c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x5c || c === 0x2028 || c === 0x2029 || within(this.escape, c)
      s += escaped ? '\\u{' + c.toString(16).toUpperCase() + '}' : String.fromCodePoint(c)
    }
    return s
  }

  /** The text of each refusal of tree1.md, 'The rules of the paths' (`p` and `q` are shown already). */
  private say(code: string, p = '', q = ''): Fault {
    const texts: Record<string, string> = {
      unicode: 'This program knows a Unicode version older than 16.0, so it cannot check the paths of a tree.',
      entries: 'The tree has more than 100000 entries (files and folders).',
      submodule: `The path ${p} is a submodule. A release cannot hold a submodule.`,
      mode: `The path ${p} has the Git mode ${q}. A release holds only the modes 100644, 100755 and 120000.`,
      'path-long': `The path ${p} is longer than 1024 bytes.`,
      'file-big': `The file ${p} is larger than 1 GiB.`,
      'files-big': 'The files of the tree are larger than 4 GiB together.',
      'record-big': 'The record of the tree is larger than 16 MiB.',
      'empty-folder':
        p === ''
          ? 'The tree of the commit is empty. A release must hold files.'
          : `The folder ${p} is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again.`,
      utf8: `The path ${p} is not UTF-8.`,
      absolute: `The path ${p} starts with "/".`,
      control: `The path ${p} holds a control character.`,
      backslash: `The path ${p} holds a backslash.`,
      unassigned: `The path ${p} holds a code point that Unicode 16.0 does not assign.`,
      nfc: `The path ${p} is not in the Unicode form NFC.`,
      'empty-part': `The path ${p} has an empty part.`,
      'dot-part': `The path ${p} has a part "." or "..".`,
      'part-long': `The path ${p} has a part longer than 255 bytes.`,
      'git-name': `The path ${p} has a part that a disk can read as .git or .gitmodules.`,
      'windows-name': `The path ${p} has a part that Windows cannot hold: one of < > : " | ? *, a dot or space at its end, or a device name such as CON or COM1.`,
      'link-nul': `The link ${p} holds a NUL byte in its target. No disk can hold this link.`,
      order: `The tree lists ${p} after ${q}. A Git tree lists each path once, in the order of its bytes.`,
      collision: `The paths ${p} and ${q} are one path on a disk that ignores case, the Unicode form or some invisible characters.`,
    }
    const text = texts[code]
    if (text === undefined) throw new Error('No text for ' + code)
    return { code, text }
  }

  /** The rules of one path (phase 2), in the order of the table of tree1.md, 'The rules of the paths'. */
  private pathFault(path: Uint8Array): Fault | null {
    const p = this.showPath(path)
    const all = pieces(path)
    if (all.some((x) => 'bad' in x)) return this.say('utf8', p)
    const cps = all.map((x) => (x as { cp: number }).cp)
    if (cps[0] === 0x2f) return this.say('absolute', p)
    if (cps.some((c) => c <= 0x1f || (c >= 0x7f && c <= 0x9f))) return this.say('control', p)
    if (cps.includes(0x5c)) return this.say('backslash', p)
    if (cps.some((c) => !within(this.assigned, c))) return this.say('unassigned', p)
    const text = String.fromCodePoint(...cps)
    if (this.nfc(text) !== text) return this.say('nfc', p)
    const parts = text.split('/')
    if (parts.includes('')) return this.say('empty-part', p)
    if (parts.some((x) => x === '.' || x === '..')) return this.say('dot-part', p)
    if (parts.some((x) => utf8Bytes(x).length > LIMIT.partBytes)) return this.say('part-long', p)
    const gitName = (part: string) => {
      let n = this.foldPart(part)
      const colon = n.indexOf(':')
      if (colon !== -1) n = n.slice(0, colon)
      while (n.length > 0 && (n.at(-1) === '.' || n.at(-1) === ' ')) n = n.slice(0, -1)
      return n === '.git' || n === '.gitmodules' || /^(git|gitmod|gi7eba)~[0-9]+$/.test(n)
    }
    if (parts.some(gitName)) return this.say('git-name', p)
    const windowsName = (part: string) => {
      if (/[<>:"|?*]/.test(part) || part.at(-1) === '.' || part.at(-1) === ' ') return true
      // The key up to its first dot, with no spaces at its end: "CON .txt" is the device CON.
      let stem = this.foldPart(part).split('.')[0]!
      while (stem.endsWith(' ')) stem = stem.slice(0, -1)
      return DEVICES.has(stem)
    }
    if (parts.some(windowsName)) return this.say('windows-name', p)
    return null
  }

  /** The key of a path or folder: the fold key of each part, joined with "/". */
  private pathKey(path: Uint8Array): string {
    return Buffer.from(path)
      .toString('utf8')
      .split('/')
      .map((part) => this.foldPart(part))
      .join('/')
  }

  /**
   * The first fault of a listing (`folders`: items of mode 40000 are folders, as `treeListingFault` reads them; else
   * the entries of `treeId`, where 40000 is a wrong mode).
   */
  listingFault(items: readonly Item[], folders: boolean): Fault | null {
    // Phase 0.
    if (!this.lacks.has('normalize') && '\u{16D67}\u{16D67}'.normalize('NFC') !== '\u{16D68}')
      return this.say('unicode')
    if (items.length === 0) return this.say('empty-folder')
    if (items.length > LIMIT.entries) return this.say('entries')
    // Phase 1.
    let blobs = 0
    let record = 41
    for (let i = 0; i < items.length; i++) {
      const { path, mode, size } = items[i]!
      const isFolder = folders && mode === '40000'
      if (mode === '160000') return this.say('submodule', this.showPath(path))
      if (!['100644', '100755', '120000'].includes(mode) && !isFolder)
        return this.say('mode', this.showPath(path), this.showPath(utf8Bytes(mode)))
      if (path.length > LIMIT.pathBytes) return this.say('path-long', this.showPath(path))
      if (size !== null && size > LIMIT.blobBytes) return this.say('file-big', this.showPath(path))
      blobs += size ?? 0
      if (blobs > LIMIT.allBlobBytes) return this.say('files-big')
      if (!isFolder) {
        record += 55 + path.length + String(path.length + 1).length
        if (record > LIMIT.recordBytes) return this.say('record-big')
      } else {
        // The content of a folder follows it in walk order: the next item must be under it (the choice of tree.ts).
        const next = items[i + 1]?.path
        const under =
          next !== undefined &&
          next.length > path.length + 1 &&
          next[path.length] === 0x2f &&
          byteOrder(next.subarray(0, path.length), path) === 0
        if (!under) return this.say('empty-folder', this.showPath(path))
      }
    }
    const files = items.filter((x) => !(folders && x.mode === '40000'))
    // Phase 2.
    for (const { path } of files) {
      const found = this.pathFault(path)
      if (found) return found
    }
    // Phase 3.
    for (let i = 1; i < files.length; i++)
      if (byteOrder(files[i - 1]!.path, files[i]!.path) >= 0)
        return this.say('order', this.showPath(files[i]!.path), this.showPath(files[i - 1]!.path))
    // Phase 4 (tree1.md, 'The collision check (phase 4)'): a map from key to the first path or folder with it. Each
    // entry adds the folders that the entry before did not have, then its own path. Time: each part of each path is
    // folded once.
    const seen = new Map<string, { original: Uint8Array; folder: boolean }>()
    const shown = (b: Uint8Array, folder: boolean) => this.showPath(b) + (folder ? '/' : '')
    let count = 0
    let before: string[] = []
    for (const { path } of files) {
      const parts = Buffer.from(path).toString('utf8').split('/')
      let shared = 0
      while (shared < parts.length - 1 && shared < before.length - 1 && parts[shared] === before[shared]) shared++
      count += parts.length - shared
      if (count > LIMIT.entries) return this.say('entries')
      let end = 0
      for (let k = 0; k < parts.length; k++) {
        end += (k === 0 ? 0 : 1) + utf8Bytes(parts[k]!).length
        if (k < shared) continue
        const folder = k < parts.length - 1
        const original = path.subarray(0, end)
        const key = parts
          .slice(0, k + 1)
          .map((part) => this.foldPart(part))
          .join('/')
        const earlier = seen.get(key)
        if (earlier && (byteOrder(earlier.original, original) !== 0 || earlier.folder !== folder)) {
          const found = this.say('collision', shown(original, folder), shown(earlier.original, earlier.folder))
          found.keys = [hexOf(utf8Bytes(this.pathKey(original))), hexOf(utf8Bytes(this.pathKey(earlier.original)))]
          return found
        }
        if (!earlier) seen.set(key, { original, folder })
      }
      before = parts
    }
    return null
  }

  /** The record of `tree1` (csexp1), written here atom by atom. */
  record(entries: readonly CaseEntry[]): Uint8Array {
    const chunks: Buffer[] = []
    const atom = (tag: string, payload: Uint8Array) => {
      chunks.push(Buffer.from(`${payload.length + 1}:${tag}`, 'latin1'), Buffer.from(payload))
    }
    const int = (n: number) => {
      const b = Buffer.alloc(8)
      b.writeBigInt64BE(BigInt(n))
      atom('i', b)
    }
    const open = () => chunks.push(Buffer.from('('))
    const close = () => chunks.push(Buffer.from(')'))
    const kinds: Record<string, string> = { '100644': 'f', '100755': 'x', '120000': 'l' }
    open()
    atom('s', utf8Bytes('tree1'))
    open()
    atom('k', utf8Bytes('entries'))
    open()
    for (const e of entries) {
      open()
      atom('t', e.path)
      atom('t', utf8Bytes(kinds[e.mode]!))
      atom('b', e.sha256)
      if (e.size === null) throw new Error('An entry of a tree has no size.')
      int(e.size)
      close()
    }
    close()
    close()
    open()
    atom('k', utf8Bytes('v'))
    int(1)
    close()
    close()
    return new Uint8Array(Buffer.concat(chunks))
  }

  tree(entries: readonly CaseEntry[]): Tree {
    const found = this.listingFault(entries, false)
    if (found) return found
    const record = this.record(entries)
    const id = createHash('sha256').update('xpscapes:tree1\0', 'latin1').update(record).digest('hex')
    return { id: 'tree1:' + id, record }
  }

  /**
   * The tar form (tree1.md, 'The mapping') up to the listing: steps 1 to 9 before `treeId`. Bytes past `head` up to
   * `length` are zero.
   */
  tarListing(head: Uint8Array, length: number): TarListing {
    return readTar(this, head, length)
  }

  tar(head: Uint8Array, length: number): { entries: number; id: string } | Fault {
    const listing = this.tarListing(head, length)
    if (!('entries' in listing)) return listing
    const sorted = sortByBytes(listing.entries)
    const got = this.tree(sorted)
    return 'id' in got ? { entries: sorted.length, id: got.id } : got
  }

  /** A refusal of tree1.md, 'The rules of the paths', by code, for the tar reader. */
  pathText(code: string, path: Uint8Array): Fault {
    return this.say(code, this.showPath(path))
  }
}

function sortByBytes<T extends { path: Uint8Array }>(list: readonly T[]): T[] {
  return list.toSorted((a, b) => byteOrder(a.path, b.path))
}

/** The texts of the tar refusals (tree1.md, 'The refusals of the tar form'). */
function tarSay(code: string, p = '', detail = ''): Fault {
  const texts: Record<string, string> = {
    'tar-compressed': 'The file is compressed. Uncompress it (gunzip), or make it with the command below.',
    'tar-length': 'The length of the file is not a multiple of 512 bytes. The file is cut, or it is not a tar archive.',
    'tar-zero': 'The archive holds a block of zero bytes before more entries. git archive does not write this.',
    'tar-after-end': 'The archive holds bytes that are not zero after its end. git archive does not write this.',
    'tar-cut': 'The archive ends before its end mark. The file is cut. Download it or make it again.',
    'tar-magic': 'A header is not in the POSIX ustar form. git archive does not write this.',
    'tar-checksum': 'A header has a wrong checksum. The archive is damaged.',
    'tar-number': 'A header holds a number that is not plain octal. git archive does not write this.',
    'pax-global':
      'The global pax header is not the first header, comes twice, or does not hold one commit ID and nothing else.',
    'pax-key': `A pax header sets "${detail}". The page reads only the keys that git archive writes: path and linkpath, each once.`,
    'pax-big':
      'A pax header is larger than 8 KiB. The page cannot check this archive. Check a Git clone with xpscapes verify --source.',
    'pax-record': 'A pax header holds a record that is not "<length> <key>=<value>".',
    'pax-alone': 'A pax header is not followed by a file, a link or a folder.',
    'pax-name': `A pax header gives ${p}, and the header after it holds another name. git archive does not write this.`,
    'tar-size': `The link or folder ${p} has a size. git archive does not write this.`,
    'tar-type': `${p} is ${detail}. git archive writes only files, links and folders.`,
    'tar-folder': `The archive holds the folder ${p} with nothing under it. A Git tree has no empty folder, and Git writes a submodule so. A release cannot hold a submodule.`,
    'tar-twice': `The archive holds ${p} twice.`,
    'tar-attributes': `${p} sets ${detail}. git archive changes or leaves out files under this setting, so an archive cannot show the signed bytes. Check a Git clone with xpscapes verify --source.`,
    'tar-big': 'The archive is larger than 5 GiB. The files of a release are at most 4 GiB together.',
  }
  const text = texts[code]
  if (text === undefined) throw new Error('No text for ' + code)
  return { code, text }
}

/** What a header of type T16 is. Choice: K (a GNU long link name) is a GNU long name too. */
function typeName(t: number): string {
  const c = String.fromCharCode(t)
  if (c === '1') return 'a hard link'
  if (c === '3' || c === '4') return 'a device'
  if (c === '6') return 'a FIFO'
  if (c === 'L' || c === 'K') return 'a GNU long name'
  if (c === 'S') return 'a sparse file'
  // Choice: the type byte is shown as a path is shown, so NUL is \u{0}.
  return "an entry of type '" + (t < 0x20 || t >= 0x7f ? '\\u{' + t.toString(16).toUpperCase() + '}' : c) + "'"
}

/** A field up to its first NUL. */
function field(h: Uint8Array, start: number, size: number): Uint8Array {
  const f = h.subarray(start, start + size)
  const nul = f.indexOf(0)
  return nul === -1 ? f : f.subarray(0, nul)
}

/** An octal number: spaces, octal digits, then NUL, space or the end of the field. Null when it is not so. */
function octal(h: Uint8Array, start: number, size: number): number | null {
  const f = h.subarray(start, start + size)
  if (f[0]! >= 0x80) return null
  let i = 0
  while (i < f.length && f[i] === 0x20) i++
  let n = 0
  let digits = 0
  while (i < f.length && f[i]! >= 0x30 && f[i]! <= 0x37) {
    n = n * 8 + (f[i]! - 0x30)
    digits++
    i++
  }
  if (digits === 0) return null
  if (i < f.length && f[i] !== 0 && f[i] !== 0x20) return null
  return n
}

type Records = { key: Uint8Array; value: Uint8Array }[] | null

/** The records `<len> <key>=<value>` + LF of a pax body; null when one is not so. */
function paxRecords(body: Uint8Array): Records {
  const out: { key: Uint8Array; value: Uint8Array }[] = []
  let at = 0
  while (at < body.length) {
    let i = at
    while (i < body.length && body[i]! >= 0x30 && body[i]! <= 0x39) i++
    if (i === at || body[i] !== 0x20 || body[at] === 0x30) return null
    const len = Number(Buffer.from(body.subarray(at, i)).toString('latin1'))
    if (at + len > body.length || len <= i - at + 1) return null
    const rec = body.subarray(i + 1, at + len)
    if (rec.at(-1) !== 0x0a) return null
    const eq = rec.indexOf(0x3d)
    if (eq <= 0) return null
    out.push({ key: rec.subarray(0, eq), value: rec.subarray(eq + 1, rec.length - 1) })
    at += len
  }
  return out
}

const latin = (b: Uint8Array) => Buffer.from(b).toString('latin1')
const zero = (b: Uint8Array) => b.every((x) => x === 0)
const HEX_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/

function readTar(reader: Tree1Reader, head: Uint8Array, length: number): TarListing {
  // Step 1.
  if (head[0] === 0x1f && head[1] === 0x8b) return tarSay('tar-compressed')
  if (length % 512 !== 0) return tarSay('tar-length')
  if (length > LIMIT.tarBytes) return tarSay('tar-big')
  const block = (at: number, size = 512) => {
    const b = new Uint8Array(size)
    if (at < head.length) b.set(head.subarray(at, Math.min(at + size, head.length)))
    return b
  }

  const entries: TarEntry[] = []
  const folders: Uint8Array[] = []
  const attributes: { path: Uint8Array; body: Uint8Array | 'link' | 'big' }[] = []
  let pax: { path?: Uint8Array; linkpath?: Uint8Array; big: boolean } | null = null
  let blobs = 0
  let record = 41
  let at = 0
  let first = true
  for (;;) {
    // Step 2.
    if (at + 512 > length) return tarSay('tar-cut')
    const h = block(at)
    if (zero(h)) {
      if (at + 1024 > length) return tarSay('tar-cut')
      if (!zero(block(at + 512))) return tarSay('tar-zero')
      if (!zero(head.subarray(Math.min(at + 1024, head.length)))) return tarSay('tar-after-end')
      if (pax) return tarSay('pax-alone')
      break
    }
    // Step 3.
    if (latin(h.subarray(257, 265)) !== 'ustar\u000000') return tarSay('tar-magic')
    const sum = octal(h, 148, 8)
    if (sum === null) return tarSay('tar-number')
    let actual = 0
    for (let i = 0; i < 512; i++) actual += i >= 148 && i < 156 ? 0x20 : h[i]!
    if (sum !== actual) return tarSay('tar-checksum')
    const mode = octal(h, 100, 8)
    const size = octal(h, 124, 12)
    if (mode === null || size === null) return tarSay('tar-number')
    const type = h[156]!
    const isFirst = first
    first = false
    const dataAt = at + 512
    const next = dataAt + Math.ceil(size / 512) * 512
    const body = () => (next > length ? null : block(dataAt, size))
    if (pax && type !== 0x30 && type !== 0x32 && type !== 0x35) return tarSay('pax-alone')

    // Step 4.
    if (type === 0x67) {
      if (!isFirst) return tarSay('pax-global')
      if (size > LIMIT.paxBytes) return tarSay('pax-big')
      const b = body()
      if (!b) return tarSay('tar-cut')
      const recs = paxRecords(b)
      if (!recs) return tarSay('pax-record')
      const comments = recs.filter((r) => latin(r.key) === 'comment')
      const times = recs.filter((r) => latin(r.key) === 'mtime')
      if (
        comments.length !== 1 ||
        !HEX_ID.test(latin(comments[0]!.value)) ||
        times.length > 1 ||
        times.some((r) => !/^[0-9]+$/.test(latin(r.value))) ||
        recs.length !== comments.length + times.length
      )
        return tarSay('pax-global')
      at = next
      continue
    }
    // Step 5.
    if (type === 0x78) {
      if (pax) return tarSay('pax-alone')
      if (size > LIMIT.paxBytes) return tarSay('pax-big')
      const b = body()
      if (!b) return tarSay('tar-cut')
      const recs = paxRecords(b)
      if (!recs) return tarSay('pax-record')
      const got: { path?: Uint8Array; linkpath?: Uint8Array; big: boolean } = { big: false }
      let sized = false
      for (const r of recs) {
        const key = latin(r.key)
        if ((key === 'path' || key === 'linkpath') && got[key] === undefined) got[key] = r.value
        else if (
          key === 'size' &&
          !sized &&
          /^[0-9]+$/.test(latin(r.value)) &&
          Number(latin(r.value)) > LIMIT.blobBytes
        )
          [sized, got.big] = [true, true]
        // Choice: a key a second time is T10 too.
        else return tarSay('pax-key', '', reader.showPath(r.key))
      }
      pax = got
      at = next
      continue
    }

    // Step 6.
    const given = pax
    pax = null
    let path: Uint8Array
    if (given?.path) {
      path = given.path
      if (!/^([0-9a-f]{40}|[0-9a-f]{64})\.data$/.test(latin(field(h, 0, 100))) || field(h, 345, 155).length > 0)
        return tarSay('pax-name', reader.showPath(path))
    } else {
      const name = field(h, 0, 100)
      const prefix = field(h, 345, 155)
      path = prefix.length > 0 ? new Uint8Array(Buffer.concat([prefix, Buffer.from('/'), name])) : name
    }
    // Choice: with a linkpath, <p> of T14 is the linkpath.
    if (
      given?.linkpath &&
      (type !== 0x32 || !/^see ([0-9a-f]{40}|[0-9a-f]{64})\.paxheader$/.test(latin(field(h, 157, 100))))
    )
      return tarSay('pax-name', reader.showPath(given.linkpath))

    // Step 7.
    let entry: TarEntry | null = null
    let target: Uint8Array | null = null
    if (type === 0x30) {
      entry = { path, mode: mode & 0o111 ? '100755' : '100644', size, sha256: new Uint8Array(0) }
    } else if (type === 0x32) {
      if (size !== 0) return tarSay('tar-size', reader.showPath(path))
      target = given?.linkpath ?? field(h, 157, 100)
      if (target.includes(0)) return reader.pathText('link-nul', path)
      entry = {
        path,
        mode: '120000',
        size: target.length,
        sha256: new Uint8Array(createHash('sha256').update(target).digest()),
      }
    } else if (type === 0x35) {
      // Choice: T15 shows a folder with its "/".
      if (size !== 0) return tarSay('tar-size', reader.showPath(path))
      folders.push(path.at(-1) === 0x2f ? path.subarray(0, -1) : path)
    } else return tarSay('tar-type', reader.showPath(path), typeName(type))

    // Step 8, in the order of the table of the rules of the paths: F1, F4, F5, F6, F7.
    if (entries.length + folders.length + (entry ? 1 : 0) > LIMIT.entries) return reader.pathText('entries', path)
    const shownPath = entry ? path : (folders.at(-1) ?? path)
    if (shownPath.length > LIMIT.pathBytes) return reader.pathText('path-long', shownPath)
    if (entry) {
      if (given?.big || entry.size > LIMIT.blobBytes) return reader.pathText('file-big', path)
      blobs += entry.size
      if (blobs > LIMIT.allBlobBytes) return reader.pathText('files-big', path)
      record += 55 + path.length + String(path.length + 1).length
      if (record > LIMIT.recordBytes) return reader.pathText('record-big', path)
    }

    if (next > length) return tarSay('tar-cut')
    if (entry && type === 0x30) {
      const hash = createHash('sha256')
      for (let i = 0; i < size; i += 1 << 20) hash.update(block(dataAt + i, Math.min(1 << 20, size - i)))
      entry.sha256 = new Uint8Array(hash.digest())
    }
    if (entry) {
      entries.push(entry)
      const last = path.lastIndexOf(0x2f)
      if (latin(path.subarray(last + 1)) === '.gitattributes')
        attributes.push({
          path,
          body: type === 0x32 ? 'link' : size > LIMIT.attributesBytes ? 'big' : block(dataAt, size),
        })
    }
    at = next
  }

  // Step 9.
  const sorted = sortByBytes(entries)
  for (let i = 1; i < sorted.length; i++)
    if (byteOrder(sorted[i - 1]!.path, sorted[i]!.path) === 0)
      return tarSay('tar-twice', reader.showPath(sorted[i]!.path))
  for (const f of folders) {
    // The first entry at or after "f/" in byte order must start with "f/" (a binary search).
    const want = new Uint8Array([...f, 0x2f])
    let lo = 0
    let hi = sorted.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (byteOrder(sorted[mid]!.path, want) < 0) lo = mid + 1
      else hi = mid
    }
    const hit = sorted[lo]?.path
    if (!hit || hit.length <= want.length || byteOrder(hit.subarray(0, want.length), want) !== 0)
      return tarSay('tar-folder', reader.showPath(f))
  }
  for (const a of sortByBytes(attributes)) {
    if (a.body === 'link') return tarSay('tar-attributes', reader.showPath(a.path), 'attributes through a link')
    if (a.body === 'big') return tarSay('tar-attributes', reader.showPath(a.path), 'a file over 64 KiB')
    const setting = attributeSetting(a.body)
    if (setting) return tarSay('tar-attributes', reader.showPath(a.path), setting)
  }
  return { entries }
}

const CHANGING = ['filter', 'export-subst', 'export-ignore', 'text', 'eol', 'crlf', 'ident', 'working-tree-encoding']

/**
 * The first attribute in `.gitattributes` bytes under which Git changes the bytes of a file (tree1.md, 'The copy
 * form'), or null. As Git's attr.c reads a file: it skips a UTF-8 BOM at the start; a line ends at its first NUL; a
 * line that starts (after blanks) with `"` and unquotes in the C style has its pattern up to the closing quote, and the
 * attributes start right after that quote; any other line has its pattern up to the first blank.
 */
function attributeSetting(bytes: Uint8Array): string | null {
  const text = latin(bytes)
  const body = text.startsWith('\xEF\xBB\xBF') ? text.slice(3) : text
  for (const raw of body.split('\n')) {
    // Git keeps a line as a C string: the line stops at a NUL byte, and the next line is read again.
    const line = raw.split('\0')[0]!
    const lead = line.length - line.replace(/^[ \t\r]+/, '').length
    if (lead === line.length || line[lead] === '#') continue
    const close = line[lead] === '"' ? closingQuote(line, lead + 1) : -1
    const states = close >= 0 ? line.slice(close + 1) : line.slice(lead).replace(/^[^ \t\r]*/, '')
    for (const token of states.split(/[ \t\r]+/)) {
      if (token === '') continue
      const bare = token[0] === '-' || token[0] === '!' ? token.slice(1) : token
      const name = bare.split('=')[0]!
      if (CHANGING.includes(name)) return name
    }
  }
  return null
}

/**
 * The index of the quote that closes a C-style quoted text that starts at `from`, or -1 when Git's
 * unquote_c_style refuses it: no closing quote, or an escape other than \a \b \f \n \r \t \v \\ \" and
 * three octal digits whose first is 0 to 3.
 */
function closingQuote(line: string, from: number): number {
  let i = from
  while (i < line.length) {
    const c = line.charCodeAt(i)
    if (c === 0x22) return i
    if (c !== 0x5c) {
      i += 1
      continue
    }
    const next = line[i + 1] ?? ''
    if (next !== '' && 'abfnrtv\\"'.includes(next)) i += 2
    else if (/^[0-3][0-7][0-7]$/.test(line.slice(i + 1, i + 4))) i += 4
    else return -1
  }
  return -1
}

/** The entries of a tree case, made from the compact forms of the file. */
export function caseItems(c: TreeCase): CaseEntry[] {
  const empty = new Uint8Array(createHash('sha256').digest())
  if (c.many) {
    const out: CaseEntry[] = []
    for (let i = 0; i < c.many.count; i++)
      out.push({ path: utf8Bytes(String(i).padStart(c.many.pad, '0')), mode: '100644', size: 0, sha256: empty })
    return out
  }
  return (c.entries ?? []).map((e) => {
    const blob = e.b === undefined ? null : fromHex(e.b)
    const size = blob ? blob.length : (e.s ?? null)
    const sha256 = blob ? new Uint8Array(createHash('sha256').update(blob).digest()) : e.h ? fromHex(e.h) : empty
    return { path: fromHex(e.p), mode: e.m, size, sha256 }
  })
}

/** Equal as JSON values, with the keys of each object in sorted order. */
function same(a: unknown, b: unknown): boolean {
  const sorted = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .toSorted(([x], [y]) => (x < y ? -1 : 1))
            .map(([k, x]) => [k, sorted(x)]),
        )
      : Array.isArray(v)
        ? v.map(sorted)
        : v
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
}

/** The result of one tree case as the file states it: `{ id, record? }` or the fault. */
export function treeAnswer(reader: Tree1Reader, c: TreeCase): TreeCase['expect'] {
  const items = caseItems(c)
  if (c.form === 'listing') {
    const found = reader.listingFault(items, true)
    if (!found) throw new Error(c.name + ': a listing case has no fault')
    return found
  }
  const got = reader.tree(items)
  if (!('id' in got)) return got
  return 'record' in c.expect ? { id: got.id, record: hexOf(got.record) } : { id: got.id }
}

export function tarAnswer(reader: Tree1Reader, c: TarCase): TarCase['expect'] {
  return reader.tar(new Uint8Array(Buffer.from(c.tar.base64, 'base64')), c.tar.length)
}

/**
 * Checks each case of the vector file. A case that needs a part that the reader lacks is skipped. The first result
 * is the check of the Unicode data against the hash that the file names.
 */
export function checkVectors(
  file: VectorFile,
  options: { data?: UnicodeData; lacks?: readonly Need[] } = {},
): CaseResult[] {
  const data = options.data ?? readUnicodeData()
  const reader = new Tree1Reader(data, options.lacks ?? [])
  const results: CaseResult[] = []
  const hash = unicodeDataHash(data)
  results.push({
    name: 'unicode data',
    status: hash === file.unicodeData ? 'passed' : 'failed',
    detail: 'the data keys hash to ' + hash,
  })
  const run = (name: string, needs: readonly Need[], expect: unknown, answer: () => unknown) => {
    const missing = needs.filter((n) => reader.lacks.has(n))
    if (missing.length > 0) {
      results.push({ name, status: 'skipped', detail: 'needs ' + missing.join(' and ') })
      return
    }
    let got: unknown
    try {
      got = answer()
    } catch (error) {
      got = { error: error instanceof Error ? error.message : String(error) }
    }
    results.push(
      same(got, expect)
        ? { name, status: 'passed', detail: '' }
        : { name, status: 'failed', detail: 'got ' + JSON.stringify(got) },
    )
  }
  for (const c of [...file.valid, ...file.refused]) run(c.name, c.needs, c.expect, () => treeAnswer(reader, c))
  for (const c of file.tar) run(c.name, c.needs, c.expect, () => tarAnswer(reader, c))
  return results
}
