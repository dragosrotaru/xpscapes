import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { MAX_PROOF, MAX_RELEASE_BYTES, decodeRecord, recordId } from '../../../deps.ts'
import { proofFromJson } from '../_schemas/proof.ts'

/** The command reads no more proof files of one folder than this. */
export const MAX_FOLDER_PROOFS = 10_000

/** It gives no more chains than this: one for each way that the folder splits after the release. */
export const MAX_CHAINS = 16

/** A release that follows another one: its ID, the bytes of its record and the text of its proof file. */
export type Follower = { id: string; bytes: Uint8Array; text: string }

type Node = Follower & { project: string; branch: string; sequence: number; previous: string }

/** The fields of a release that a chain needs. A record that is not a release gives nothing. */
function chainFields(bytes: Uint8Array): Omit<Node, keyof Follower> | undefined {
  if (bytes.byteLength > MAX_RELEASE_BYTES) return undefined
  const record = decodeRecord(bytes) as Record<string, unknown>
  const { project, branch, sequence, previous } = record
  if (
    typeof project !== 'string' ||
    typeof branch !== 'string' ||
    typeof previous !== 'string' ||
    !Number.isSafeInteger(sequence)
  )
    return undefined
  return { project, branch, sequence: sequence as number, previous }
}

/** The proofs of a folder that can follow a release. A file that is not a plain proof file is skipped. */
async function readFolder(folder: string): Promise<Node[]> {
  let names: string[]
  try {
    names = readdirSync(folder)
  } catch {
    return []
  }
  const nodes = new Map<string, Node>()
  for (const name of names
    .filter((item) => item.endsWith('.proof.json'))
    .toSorted()
    .slice(0, MAX_FOLDER_PROOFS)) {
    try {
      const path = join(folder, name)
      // lstat: a link is not a plain file, so the command never follows it.
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size > MAX_PROOF) continue
      const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))
      const { bytes } = proofFromJson(JSON.parse(text))
      const fields = chainFields(bytes)
      if (!fields) continue
      const id = await recordId('stmt1', bytes)
      if (!nodes.has(id)) nodes.set(id, { id, bytes, text, ...fields })
    } catch {
      // Not a proof: the folder can hold other files.
    }
  }
  return [...nodes.values()]
}

type Start = { id: string; project: string; branch: string; sequence: number }

/**
 * The chains from the release `start` to each release of `nodes` that a key log keeps (`retained`), the longest
 * one first. The walk goes back by `previous`: each release names one release before it, so a side chain that
 * someone adds to the folder cannot hide the chain of a kept release.
 */
function keptChains(start: Start, nodes: readonly Node[], retained: ReadonlySet<string>): Follower[][] {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  // For each release that a walk saw: does the walk back from it reach `start`?
  const reaches = new Map<string, boolean>()
  const walk = (tip: Node): boolean => {
    const path: Node[] = []
    let ok = false
    // The number goes down by one at each step, so the walk ends.
    for (let node: Node | undefined = tip; node;) {
      const known = reaches.get(node.id)
      if (known !== undefined) {
        ok = known
        break
      }
      path.push(node)
      if (node.previous === start.id) {
        ok = node.sequence === start.sequence + 1
        break
      }
      const before: Node | undefined = byId.get(node.previous)
      node = before && before.sequence + 1 === node.sequence ? before : undefined
    }
    for (const item of path) reaches.set(item.id, ok)
    return ok
  }
  const tips = nodes
    .filter((node) => retained.has(node.id) && walk(node))
    .toSorted((a, b) => b.sequence - a.sequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const chains: Follower[][] = []
  const used = new Set<string>()
  for (const tip of tips) {
    if (chains.length >= MAX_CHAINS) break
    // A kept release in a chain that is in the list already needs no chain of its own.
    if (used.has(tip.id)) continue
    const path: Node[] = []
    for (let node = tip; ; node = byId.get(node.previous)!) {
      path.push(node)
      used.add(node.id)
      if (node.previous === start.id) break
    }
    chains.push(path.toReversed().map(({ id, bytes, text }) => ({ id, bytes, text })))
  }
  return chains
}

/**
 * The chains of releases in the folder of `proofFile` that follow the release `bytes`: each one in order, the next
 * release first. A release follows another one when it names its ID as `previous`, its number is one more, and it
 * has the same project and branch. The reader checks the chain again by hashes: this list is only a hint.
 *
 * With `retained` (the IDs that the key logs of the reader keep) the list holds only the chains to a kept release:
 * a chain that holds no kept release cannot change the answer. Without it the folder can split after the release
 * (two releases that follow one release). Then there is one chain for each way, the longest one first, at most
 * `MAX_CHAINS`. No chain gives an empty list.
 */
export async function laterChains(
  proofFile: string,
  bytes: Uint8Array,
  retained?: ReadonlySet<string>,
): Promise<Follower[][]> {
  let start: Start
  try {
    const record = decodeRecord(bytes) as Record<string, unknown>
    const { project, branch, sequence } = record
    if (typeof project !== 'string' || typeof branch !== 'string' || !Number.isSafeInteger(sequence)) return []
    start = { id: await recordId('stmt1', bytes), project, branch, sequence: sequence as number }
  } catch {
    return []
  }
  const nodes = (await readFolder(dirname(proofFile))).filter(
    (node) => node.project === start.project && node.branch === start.branch && node.sequence > start.sequence,
  )
  if (retained) return keptChains(start, nodes, retained)
  const next = new Map<string, Node[]>()
  for (const node of nodes) {
    const list = next.get(node.previous) ?? []
    list.push(node)
    next.set(node.previous, list)
  }
  const after = (id: string, sequence: number) => (next.get(id) ?? []).filter((node) => node.sequence === sequence + 1)
  // The length of the longest chain from each release. A later release has a higher number, so it comes first.
  const depth = new Map<string, number>()
  for (const node of nodes.toSorted((a, b) => b.sequence - a.sequence))
    depth.set(node.id, 1 + Math.max(0, ...after(node.id, node.sequence).map((child) => depth.get(child.id) ?? 0)))
  const order = (list: Node[]) =>
    list.toSorted((a, b) => depth.get(b.id)! - depth.get(a.id)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  // A walk with a stack, not a recursion: a chain can hold thousands of releases.
  const chains: Follower[][] = []
  const path: Node[] = []
  const stack: Node[][] = [order(after(start.id, start.sequence))]
  while (stack.length && chains.length < MAX_CHAINS) {
    const options = stack.at(-1)!
    const node = options.shift()
    if (!node) {
      stack.pop()
      path.pop()
      continue
    }
    path.push(node)
    const children = order(after(node.id, node.sequence))
    if (children.length) stack.push(children)
    else {
      chains.push(path.map(({ id, bytes: data, text }) => ({ id, bytes: data, text })))
      path.pop()
    }
  }
  return chains
}
