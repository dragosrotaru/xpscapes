import { createHash } from 'node:crypto'
import { constants, realpathSync, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, readlink } from 'node:fs/promises'
import {
  attributesFault,
  sortListing,
  TREE_LIMITS,
  TreeFault,
  treeFaultText,
  treeId,
  treeListingFault,
  type TreeEntry,
  type TreeFaultCode,
} from '../_domain/tree.ts'

/**
 * The copy form of `verify --source` (the guide docs/packages/protocol/tree1.md, 'The copy form'): the `tree1` ID of
 * a plain folder that holds a copy of a Git tree, made with `git archive`. It never starts Git.
 *
 * It reads the names as raw bytes, never follows a link (the root is resolved once with realpath), and keeps every
 * file: an extra file (`.DS_Store`, `._x`) changes the ID. A FIFO, a socket or a device is refused (it is never
 * opened for a read that waits: `O_NONBLOCK`). An empty folder is refused. Before any hash it reads each
 * `.gitattributes`: a setting under which `git archive` changes the bytes is refused. A file that changes while it is
 * read is refused.
 *
 * Memory: per entry the path bytes, the mode, the size and the identity of the file; one buffer of 64 KiB for the
 * reads. The limits (F1, F4-F7; tree1.md, 'Limits') are checked while the walk runs.
 */

export type CopyReadCode = 'special' | 'empty-folder' | 'attributes' | 'unstable'

/**
 * A refusal of the copy form that is not a fault of the paths (those are `TreeFault`). `path` is relative to the
 * folder (show it with `showPath`). `detail` fills the text of the CLI: `special` (V11) gives `a FIFO`, `a socket`
 * or `a device`; `attributes` (V13) gives `<attr>`; `unstable` (V14) gives `<reason>`; `empty-folder` (V12) gives ''.
 */
export class CopyReadFault extends Error {
  readonly code: CopyReadCode
  readonly path: Uint8Array
  readonly detail: string

  constructor(code: CopyReadCode, path: Uint8Array, detail: string) {
    super(code + ': ' + detail)
    this.name = 'CopyReadFault'
    this.code = code
    this.path = path
    this.detail = detail
  }
}

const READ_BYTES = 65536
const ATTRIBUTES_NAME = Buffer.from('.gitattributes')
const SLASH = Buffer.from('/')
const RECORD_FRAME_BYTES = 41
const entryBytes = (pathBytes: number) => 55 + pathBytes + String(pathBytes + 1).length

interface Item {
  path: Buffer
  mode: '100644' | '100755' | '120000'
  size: number
  dev: bigint
  ino: bigint
}

interface Walk {
  root: Buffer
  items: Item[]
  /** Each entry of each folder: files, links, folders and special files (F1). */
  entries: number
  fileBytes: number
  recordBytes: number
}

function treeFault(code: TreeFaultCode, path?: Uint8Array): TreeFault {
  return new TreeFault(code, treeFaultText(code, path))
}

function full(walk: Walk, path: Buffer): Buffer {
  return path.length === 0 ? walk.root : Buffer.concat([walk.root, SLASH, path])
}

function kindOfSpecial(stats: BigIntStats): string | null {
  if (stats.isFIFO()) return 'a FIFO'
  if (stats.isSocket()) return 'a socket'
  if (stats.isBlockDevice() || stats.isCharacterDevice()) return 'a device'
  return null
}

function unstable(path: Uint8Array, reason: string): CopyReadFault {
  return new CopyReadFault('unstable', path, reason)
}

/**
 * One folder, depth-first. The names of a folder are read as a stream (each counts toward F1 at once), then sorted
 * by bytes, so the first refusal does not depend on the order of the disk. The folder is checked with `lstat` before
 * and after its names are read: a folder that a link replaced in between is V14.
 */
async function walkFolder(walk: Walk, path: Buffer, before: BigIntStats): Promise<void> {
  const where = full(walk, path)
  const names: Buffer[] = []
  let dir
  try {
    // With the encoding 'buffer', Node gives each name as raw bytes; its types do not know this encoding.
    dir = await opendir(where, { encoding: 'buffer' as BufferEncoding })
  } catch (error) {
    throw unstable(path, 'the folder cannot be read (' + ((error as NodeJS.ErrnoException).code ?? 'error') + ')')
  }
  for await (const entry of dir) {
    const name = entry.name as unknown
    if (!Buffer.isBuffer(name)) throw new TypeError('The folder gave a name that is not bytes.')
    walk.entries++
    if (walk.entries > TREE_LIMITS.entries) throw treeFault('entries')
    names.push(name)
  }
  const after = await lstat(where, { bigint: true })
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino)
    throw unstable(path, 'the folder changed while it was read')
  // Choice where the text does not decide: an empty top folder is the empty tree (F17), as in the Git form.
  if (names.length === 0)
    throw path.length === 0 ? treeFault('empty-folder') : new CopyReadFault('empty-folder', path, '')
  names.sort(Buffer.compare)
  for (const name of names) {
    const child = path.length === 0 ? name : Buffer.concat([path, SLASH, name])
    if (child.length > TREE_LIMITS.pathBytes) throw treeFault('path-long', child)
    let stats: BigIntStats
    try {
      stats = await lstat(full(walk, child), { bigint: true })
    } catch (error) {
      throw unstable(child, 'it cannot be read (' + ((error as NodeJS.ErrnoException).code ?? 'error') + ')')
    }
    if (stats.isDirectory()) {
      await walkFolder(walk, child, stats)
      continue
    }
    const special = kindOfSpecial(stats)
    if (special !== null) throw new CopyReadFault('special', child, special)
    const link = stats.isSymbolicLink()
    if (!link && !stats.isFile()) throw new CopyReadFault('special', child, 'a device')
    const size = Number(stats.size)
    if (size > TREE_LIMITS.blobBytes) throw treeFault('file-big', child)
    walk.fileBytes += size
    if (walk.fileBytes > TREE_LIMITS.allBlobBytes) throw treeFault('files-big')
    walk.recordBytes += entryBytes(child.length)
    if (walk.recordBytes > TREE_LIMITS.recordBytes) throw treeFault('record-big')
    // Only the owner x bit counts; other bits are ignored.
    const mode = link ? '120000' : (stats.mode & 0o100n) !== 0n ? '100755' : '100644'
    walk.items.push({ path: child, mode, size, dev: stats.dev, ino: stats.ino })
  }
}

/**
 * Reads one regular file as one stable file: opened with `O_NOFOLLOW` and `O_NONBLOCK`, the same file as the walk
 * saw (`dev`, `ino`, `size`), exactly `size` bytes, and the same `size`, `mtimeNs` and `ctimeNs` after the read.
 * `onBytes` gets each chunk.
 */
async function readStable(walk: Walk, item: Item, onBytes: (bytes: Uint8Array) => void): Promise<void> {
  let handle
  try {
    handle = await open(full(walk, item.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    throw unstable(item.path, 'it cannot be opened (' + ((error as NodeJS.ErrnoException).code ?? 'error') + ')')
  }
  try {
    const first = await handle.stat({ bigint: true })
    if (!first.isFile() || first.dev !== item.dev || first.ino !== item.ino || Number(first.size) !== item.size)
      throw unstable(item.path, 'it is not the file that the walk found')
    const buffer = Buffer.alloc(READ_BYTES)
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, READ_BYTES, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > item.size) throw unstable(item.path, 'it grew while it was read')
      onBytes(buffer.subarray(0, bytesRead))
    }
    if (total !== item.size) throw unstable(item.path, 'it holds fewer bytes than its size')
    const second = await handle.stat({ bigint: true })
    if (second.size !== first.size || second.mtimeNs !== first.mtimeNs || second.ctimeNs !== first.ctimeNs)
      throw unstable(item.path, 'it changed while it was read')
  } catch (error) {
    if (error instanceof CopyReadFault) throw error
    throw unstable(item.path, 'it cannot be read (' + ((error as NodeJS.ErrnoException).code ?? 'error') + ')')
  } finally {
    await handle.close()
  }
}

async function readLink(walk: Walk, item: Item): Promise<Buffer> {
  let target: Buffer
  try {
    target = await readlink(full(walk, item.path), { encoding: 'buffer' })
  } catch (error) {
    throw unstable(item.path, 'the link cannot be read (' + ((error as NodeJS.ErrnoException).code ?? 'error') + ')')
  }
  if (target.length !== item.size) throw unstable(item.path, 'the link changed while it was read')
  return target
}

function isAttributes(path: Buffer): boolean {
  const slash = path.lastIndexOf(0x2f)
  return path.subarray(slash + 1).equals(ATTRIBUTES_NAME)
}

/**
 * The `tree1` ID of a copy of a Git tree in `dir`, and `files`: the entries that it computed, in the order of the
 * record. It throws `TreeFault` for a fault of tree1.md, 'The rules of the paths' (the CLI shows it as V17), and
 * `CopyReadFault` for V11-V14. An empty folder at the top is F17 (the empty tree), as in the Git form.
 */
export async function readCopy(
  dir: string,
): Promise<{ tree: string; entries: number; fileBytes: number; files: readonly TreeEntry[] }> {
  const root = realpathSync.native(dir, { encoding: 'buffer' })
  const top = await lstat(root, { bigint: true })
  if (!top.isDirectory()) throw new TypeError('There is no folder at the path that was given.')
  const walk: Walk = { root, items: [], entries: 0, fileBytes: 0, recordBytes: RECORD_FRAME_BYTES }
  await walkFolder(walk, Buffer.alloc(0), top)
  const items = sortListing(walk.items)

  // Before any hash: each `.gitattributes`.
  for (const item of items) {
    if (!isAttributes(item.path)) continue
    if (item.mode === '120000') throw new CopyReadFault('attributes', item.path, 'attributes through a link')
    if (item.size > TREE_LIMITS.attributesBytes) throw new CopyReadFault('attributes', item.path, 'a file over 64 KiB')
    const parts: Uint8Array[] = []
    await readStable(walk, item, (bytes) => parts.push(Buffer.from(bytes)))
    const attr = attributesFault(Buffer.concat(parts))
    if (attr !== null) throw new CopyReadFault('attributes', item.path, attr)
  }

  const found = treeListingFault(items)
  if (found) throw new TreeFault(found.code, found.text)

  const entries: TreeEntry[] = []
  for (const item of items) {
    const sha = createHash('sha256')
    if (item.mode === '120000') sha.update(await readLink(walk, item))
    else await readStable(walk, item, (bytes) => sha.update(bytes))
    entries.push({ path: item.path, mode: item.mode, size: item.size, sha256: sha.digest() })
  }
  return { tree: await treeId(entries), entries: entries.length, fileBytes: walk.fileBytes, files: entries }
}
