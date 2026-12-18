import { Sha256 } from '../../downloads/_domain/sha256.ts'
import {
  attributesFault,
  showPath,
  sortListing,
  treeListingFault,
  treeFaultText,
  TreeFault,
  type TreeFaultCode,
  TREE_LIMITS as limit,
  type TreeEntry,
} from '../../../../../../packages/protocol/src/modules/release/_domain/tree.ts'
import { block, header, member, extensions, globalComment, zero } from '../_domain/tar.ts'
import { refuse } from '../_domain/tar-fault.ts'
import { input } from './input.ts'

function invalidTree(code: TreeFaultCode, path?: Uint8Array): never {
  throw new TreeFault(code, treeFaultText(code, path))
}

function compare(a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return a.length - b.length
}

// Directory headers are optional. Each one present must have a signed descendant.
// Find it in the sorted list without scanning the entire archive for every folder.
function checkFolders(folders: Uint8Array[], entries: TreeEntry[]) {
  for (const path of folders) {
    const prefix = new Uint8Array([...path, 47])
    let low = 0,
      high = entries.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (compare(entries[mid]!.path, prefix) < 0) low = mid + 1
      else high = mid
    }
    const first = entries[low]?.path
    if (!first || first.length <= prefix.length || compare(first.subarray(0, prefix.length), prefix))
      refuse('tar-folder', { p: showPath(path) })
  }
}

const attributes = new TextEncoder().encode('.gitattributes')
function isAttributes(path: Uint8Array) {
  const last = path.subarray(path.lastIndexOf(47) + 1)
  return last.length === attributes.length && !compare(last, attributes)
}

export async function archiveEntries(file: Blob, signal?: AbortSignal, progress?: (percent: number) => void) {
  signal?.throwIfAborted()
  const probe = treeListingFault([])
  if (probe?.code === 'unicode') throw new TreeFault(probe.code, probe.text)
  if (file.size > limit.tarBytes) refuse('tar-big')
  const source = input(file, signal, progress)
  const empty = new Sha256().digest()
  // A large tree can contain 100,000 small files. Pack paths and digests
  // into 64 KiB buffers to keep the amount of retained metadata small.
  let storage = new Uint8Array()
  let used = 0
  function keep(bytes: Uint8Array) {
    if (used + bytes.length > storage.length) {
      storage = new Uint8Array(64 * 1024)
      used = 0
    }
    const out = storage.subarray(used, used + bytes.length)
    out.set(bytes)
    used += bytes.length
    return out
  }
  const entries: TreeEntry[] = []
  const folders: Uint8Array[] = []
  let attr: { path: Uint8Array; attr: string } | undefined
  let next: ReturnType<typeof extensions> | undefined
  let comment: string | undefined
  let total = 0
  let recordBytes = 41
  try {
    const first = await source.bytes(Math.min(file.size, block))
    if (first[0] === 31 && first[1] === 139) refuse('tar-compressed')
    if (file.size % block) refuse('tar-length')
    if (!file.size) refuse('tar-cut')
    for (let index = 0; ; index++) {
      const bytes = index ? await source.bytes(block) : first
      if (zero(bytes)) {
        if (!zero(await source.bytes(block))) refuse('tar-zero')
        await source.take(source.remaining, (chunk) => {
          if (!zero(chunk)) refuse('tar-after-end')
        })
        if (next) refuse('pax-alone')
        break
      }
      const item = header(bytes)
      if (item.flag === 'g' || item.flag === 'x') {
        if (next) refuse('pax-alone')
        if (item.flag === 'g' && index !== 0) refuse('pax-global')
        if (item.size > limit.paxBytes) refuse('pax-big')
        const data = await source.bytes(item.size)
        if (item.flag === 'g') comment = globalComment(data)
        else next = extensions(data)
        await source.padding(item.size)
        continue
      }
      const { path: raw, target } = member(item, next)
      const large = next?.large
      next = undefined
      const folder = item.flag === '5'
      const link = item.flag === '2'
      const path = folder && raw.at(-1) === 47 ? raw.subarray(0, -1) : raw
      const size = link ? target.length : item.size
      if (link && target.includes(0)) invalidTree('link-nul', path)
      if (entries.length + folders.length >= limit.entries) invalidTree('entries')
      if (path.length > limit.pathBytes) invalidTree('path-long', path)
      if (large || size > limit.blobBytes) invalidTree('file-big', path)
      total += size
      if (total > limit.allBlobBytes) invalidTree('files-big')
      // csexp1 has a fixed header and trailer, plus a length prefix on every path.
      if (!folder) recordBytes += 55 + path.length + String(path.length + 1).length
      if (recordBytes > limit.recordBytes) invalidTree('record-big')
      if (folder) {
        folders.push(keep(path))
        continue
      }
      const mode = link ? '120000' : item.mode & 0o111 ? '100755' : '100644'
      // Keep the first problem in byte order, even if the input is unsorted.
      const checkAttributes = isAttributes(path) && (!attr || compare(path, attr.path) < 0)
      if (!size && !checkAttributes) {
        entries.push({ path: keep(path), mode, size, sha256: keep(empty) })
        continue
      }
      const hash = new Sha256()
      let issue: string | null = null
      if (link) {
        if (checkAttributes) issue = 'attributes through a link'
        hash.update(target)
      } else if (checkAttributes && size <= limit.attributesBytes) {
        const data = await source.bytes(size)
        issue = attributesFault(data)
        hash.update(data)
      } else {
        if (checkAttributes) issue = 'a file over 64 KiB'
        await source.take(size, (chunk) => hash.update(chunk))
      }
      if (issue) attr = { path: path.slice(), attr: issue }
      entries.push({ path: keep(path), mode, size, sha256: keep(hash.digest()) })
      await source.padding(item.size)
    }
  } finally {
    source.close()
  }
  signal?.throwIfAborted()
  const sorted = sortListing(entries)
  for (let i = 1; i < sorted.length; i++)
    if (!compare(sorted[i - 1]!.path, sorted[i]!.path)) refuse('tar-twice', { p: showPath(sorted[i]!.path) })
  checkFolders(folders, sorted)
  if (attr) refuse('tar-attributes', { p: showPath(attr.path), attr: attr.attr })
  return { entries: sorted, comment }
}
