import { digest, fileRole, unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'

type Body = { hash: string; size: number; text?: string }
type Index = Map<string, Body>

// Keep only hashes, byte counts and bounded text so the worker can release the first archive
// before reading the second. Never run the player or interpret a screen program.
export async function draftIndex(bytes: Uint8Array<ArrayBuffer>, pin: string) {
  if (!pin) throw Error('Choose a saved draft with a manifest ID.')
  const { files } = await unpack(bytes, pin)
  const index: Index = new Map()
  const hashes = new Map<Uint8Array, string>()
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let left = 1024 * 1024
  for (const [path, body] of files) {
    const role = fileRole(path)
    const hash = hashes.get(body) ?? (await digest(body))
    hashes.set(body, hash)
    const entry: Body = { size: body.length, hash }
    if ((role === 'header' || role === 'entry' || role === 'book') && body.length <= Math.min(left, 65536)) {
      left -= body.length
      entry.text = decode.decode(body)
    }
    index.set(path, entry)
  }
  return index
}

export function differences(from: Index, to: Index) {
  const counts = { Added: 0, Edited: 0, Removed: 0, Unchanged: 0 }
  const changes = []
  for (const path of [...new Set([...from.keys(), ...to.keys()])].toSorted()) {
    const before = from.get(path)
    const after = to.get(path)
    if (before?.hash === after?.hash) {
      counts.Unchanged++
      continue
    }
    const kind = !before ? 'Added' : !after ? 'Removed' : 'Edited'
    counts[kind]++
    changes.push({ path, kind, before, after, delta: (after?.size ?? 0) - (before?.size ?? 0) })
  }
  return { counts, changes }
}

export type DraftDiff = ReturnType<typeof differences>

// One range from the first change through the last. Compare code points to keep emoji intact.
export function changedText(before: string, after: string) {
  const a = Array.from(before)
  const b = Array.from(after)
  const limit = Math.min(a.length, b.length)
  let start = 0
  let tail = 0
  while (start < limit && a[start] === b[start]) start++
  while (tail < limit - start && a.at(-tail - 1) === b.at(-tail - 1)) tail++
  return {
    prefix: a.slice(0, start).join(''),
    removed: a.slice(start, a.length - tail).join(''),
    added: b.slice(start, b.length - tail).join(''),
    suffix: a.slice(a.length - tail).join(''),
  }
}
