import { signerAt, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from './record.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATIONS } from '../../identity/_domain/sshsig.ts'

/**
 * A checkpoint says "I have seen these records". The author signs it, and friends can cosign it as witnesses.
 *
 * It gives three things that a single signature does not:
 * - A reader who compares checkpoints with a friend finds a split view: two answers for one sequence.
 * - A record that was in a witnessed checkpoint stays provable after its own signature key is broken, as long as
 *   the checkpoint has a signature that is still safe, as a post-quantum one. So checkpoints start early.
 * - A file can carry the checkpoint and a short proof that its record is in it, for a reader with no network.
 *
 * The records are the leaves of a Merkle tree (the form of RFC 6962: 0x00 before a leaf, 0x01 before a node).
 */

export const CHECKPOINT_NAMESPACE = 'xpscapes-checkpoint@1'

export type Checkpoint = {
  v: 1
  kind: 'checkpoint'
  /** The branch or the person that the records belong to. */
  subject: string
  sequence: number
  previous: string | null
  /** The number of records and the root of their tree. */
  size: number
  root: string
  /** A date that the author claims. A reader shows it as a claim, never as a proof of time. */
  claimed: string
}

export type CheckpointSignature = { person: string; keylog: string; key: string; signature: string }

const enc = new TextEncoder()

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
}

function join(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

const leaf = (id: string) => sha256(join(new Uint8Array([0]), enc.encode(id)))
const node = (a: Uint8Array, b: Uint8Array) => sha256(join(new Uint8Array([1]), a, b))
const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16))

/** The root of the tree of the record IDs, in their order. */
async function rootOf(hashes: Uint8Array[]): Promise<Uint8Array> {
  if (hashes.length === 1) return hashes[0]!
  // The left part has the largest power of two that is less than the size (RFC 6962, section 2.1).
  let k = 1
  while (k * 2 < hashes.length) k *= 2
  return node(await rootOf(hashes.slice(0, k)), await rootOf(hashes.slice(k)))
}

export async function merkleRoot(ids: readonly string[]): Promise<string> {
  if (!ids.length) return 'sha256:' + (await hex('SHA-256', new Uint8Array()))
  return 'sha256:' + toHex(await rootOf(await Promise.all(ids.map(leaf))))
}

/** The hashes that prove that the record at `index` is in the tree. */
export async function inclusionProof(ids: readonly string[], index: number): Promise<string[]> {
  const hashes = await Promise.all(ids.map(leaf))
  const path: string[] = []
  const walk = async (part: Uint8Array[], at: number): Promise<void> => {
    if (part.length === 1) return
    let k = 1
    while (k * 2 < part.length) k *= 2
    if (at < k) {
      await walk(part.slice(0, k), at)
      path.push(toHex(await rootOf(part.slice(k))))
    } else {
      await walk(part.slice(k), at - k)
      path.push(toHex(await rootOf(part.slice(0, k))))
    }
  }
  await walk(hashes, index)
  return path
}

/** Checks that `id` is the record at `index` of a tree of `size` records with this root. */
export async function verifyInclusion(
  root: string,
  size: number,
  index: number,
  id: string,
  proof: readonly string[],
): Promise<boolean> {
  if (index < 0 || index >= size) return false
  // Rebuild the path from the leaf up, as the tree splits at powers of two.
  const sides: boolean[] = []
  const sizes: [number, number][] = []
  let [at, n] = [index, size]
  while (n > 1) {
    let k = 1
    while (k * 2 < n) k *= 2
    if (at < k) {
      sides.push(true)
      sizes.push([k, n])
      n = k
    } else {
      sides.push(false)
      sizes.push([k, n])
      at -= k
      n -= k
    }
  }
  if (sides.length !== proof.length) return false
  let hash = await leaf(id)
  for (let i = sides.length - 1, p = 0; i >= 0; i--, p++) {
    const sibling = proof[p]!
    if (!/^[0-9a-f]{64}$/.test(sibling)) return false
    const other = fromHex(sibling)
    hash = sides[i] ? await node(hash, other) : await node(other, hash)
  }
  return 'sha256:' + toHex(hash) === root
}

export function encodeCheckpoint(checkpoint: Checkpoint): Uint8Array {
  return encodeRecord(checkpoint as unknown as Value)
}

export type CheckpointCheck = {
  status: 'valid' | 'invalid' | 'cannot-verify'
  reason?: string
  id?: string
  /** The persons whose signatures are good, the author first when it signed. */
  signers: string[]
}

/**
 * Checks the signatures of a checkpoint. Each person counts once. The reader decides how many witnesses it
 * wants; `author` must be among the signers.
 */
export async function verifyCheckpoint(
  bytes: Uint8Array,
  signatures: readonly CheckpointSignature[],
  options: { logs: ReadonlyMap<string, LogState>; author: string; witnesses?: number },
): Promise<CheckpointCheck> {
  let checkpoint: Checkpoint
  try {
    checkpoint = decodeRecord(bytes) as unknown as Checkpoint
    if (
      checkpoint.v !== 1 ||
      checkpoint.kind !== 'checkpoint' ||
      Object.keys(checkpoint).length !== 8 ||
      typeof checkpoint.subject !== 'string' ||
      !checkpoint.subject ||
      !Number.isSafeInteger(checkpoint.sequence) ||
      checkpoint.sequence < 0 ||
      (checkpoint.previous !== null && (typeof checkpoint.previous !== 'string' || !checkpoint.previous)) ||
      !Number.isSafeInteger(checkpoint.size) ||
      checkpoint.size < 0 ||
      typeof checkpoint.root !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(checkpoint.root) ||
      typeof checkpoint.claimed !== 'string' ||
      Number.isNaN(Date.parse(checkpoint.claimed))
    )
      throw new Error('The record is not a checkpoint.')
  } catch (error) {
    return { status: 'invalid', reason: error instanceof Error ? error.message : String(error), signers: [] }
  }
  const id = await recordId('stmt1', bytes)
  const good = new Set<string>()
  let unknown: string | undefined
  for (const s of signatures) {
    const log = options.logs.get(s.person)
    if (!log) {
      unknown = 'The reader does not have the key log of a signer.'
      continue
    }
    if (signerAt(log, s.keylog, s.key, id).status !== 'valid') continue
    const result = await verifySignature(s.signature, bytes, {
      namespace: CHECKPOINT_NAMESPACE,
      key: readPublicKey(s.key).blob,
      application: XPSCAPES_APPLICATIONS,
      present: true,
      verified: true,
    })
    if (result.status === 'valid') good.add(s.person)
    if (result.status === 'unsupported') unknown = result.reason
  }
  const signers = [...good].toSorted((a, b) =>
    a === options.author ? -1 : b === options.author ? 1 : a.localeCompare(b),
  )
  const witnesses = [...good].filter((p) => p !== options.author).length
  if (good.has(options.author) && witnesses >= (options.witnesses ?? 0)) return { status: 'valid', id, signers }
  if (unknown) return { status: 'cannot-verify', reason: unknown, id, signers }
  return { status: 'invalid', reason: 'The author or enough witnesses did not sign.', id, signers }
}
