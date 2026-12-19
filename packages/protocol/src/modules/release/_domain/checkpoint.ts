import { parseIsoMs } from '../../../lib/iso.ts'
import { keyLine, signerAt, type LogState } from '../../identity/_domain/keylog.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from './record.ts'
import { KEY_TYPES, readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import { MAX_POLICY_SUITES } from './policy.ts'
import { MAX_RELEASE_BYTES, MAX_RELEASE_SIGNATURES } from './release.ts'
import { sharedKeys, sharedText } from './shared.ts'

/**
 * A checkpoint says "I have seen these records". The author signs it, and friends can cosign it as witnesses.
 *
 * It gives three things that a single signature does not:
 * - A reader who compares checkpoints with a friend finds a split view: two answers for one sequence.
 * - A record that was in a witnessed checkpoint stays provable after its own signature key is broken, as long as
 *   a signature of the checkpoint is still safe, as a post-quantum one. `verifyCheckpoint` counts a person only
 *   with a good signature for each suite of the entry of their key log at the head that they name. So a person
 *   with a post-quantum suite in that entry counts only with a post-quantum signature. To get this promise for
 *   EACH signer, also for a person whose entry has no post-quantum suite, the reader gives the post-quantum suite
 *   in `requiredSuites`. Without it, a checkpoint of signers with classical suites only is valid with classical
 *   signatures only, and a broken classical key can forge it.
 * - A file can carry the checkpoint and a short proof that its record is in it, for a reader with no network.
 *
 * The records are the leaves of a Merkle tree (the form of RFC 6962: 0x00 before a leaf, 0x01 before a node).
 */

export const CHECKPOINT_NAMESPACE = 'xpscapes-checkpoint@1'
/**
 * A checkpoint record is at most this number of bytes: the limit of a release record. A checkpoint has 8 short
 * fields, so it is far below. A larger record is refused before any hash.
 */
export const MAX_CHECKPOINT_BYTES = MAX_RELEASE_BYTES
/** A checkpoint has at most this number of signatures: the limit of a release. Each one costs a signature check. */
export const MAX_CHECKPOINT_SIGNATURES = MAX_RELEASE_SIGNATURES
/**
 * Each text of a signature item is at most this number of characters: the limit of the key and the signature of
 * a join (`MAX_JOIN_TEXT`). An armored hybrid post-quantum signature is about 5,000 characters.
 */
export const MAX_CHECKPOINT_TEXT = 32_768
/** The subject of a checkpoint is at most this number of characters: the limit of a name of a release. */
export const MAX_CHECKPOINT_SUBJECT = 512
/**
 * The roster of a reader (`verifyCheckpoint`, `roster`) holds at most this number of persons. The check of a
 * signature reads the roster as a set, so its size costs one pass.
 */
export const MAX_CHECKPOINT_ROSTER = 4096
/**
 * A tree has at most this number of records. `merkleRoot`, `inclusionProof` and `verifyInclusion` refuse more
 * before any hash, and `verifyCheckpoint` refuses a checkpoint with a larger `size`.
 *
 * Measured on Node 24 (a shared computer, so the times vary by a factor of 3 or more between runs), with the same
 * algorithm and no limit: 100,000 records take 2 to 5 s for `merkleRoot` and for `inclusionProof` each, with a peak
 * of about 760 MiB of memory (about 6 KiB for each record, most of it for the hashes of the leaves that run at the
 * same time). At the limit, 65,536 records take about 1.2 s each and a peak of about 570 MiB. The memory grows
 * linearly (25,000: 280 MiB; 200,000: 1,360 MiB). The recursion is at most 16 levels deep (log2 of the limit), and
 * each level copies each hash once, so the copies are (records) x 16. No input makes them recurse deeper or copy
 * quadratic memory, so the algorithm stays as it is.
 */
export const MAX_CHECKPOINT_RECORDS = 65_536

export type Checkpoint = {
  v: 1
  kind: 'checkpoint'
  /** The branch or the person that the records belong to. At most MAX_CHECKPOINT_SUBJECT characters. */
  subject: string
  sequence: number
  /**
   * The ID of the checkpoint before (`stmt1:` and 64 hex digits, the `id` that `verifyCheckpoint` gives for its
   * bytes), or null.
   */
  previous: string | null
  /** The number of records and the root of their tree. At most MAX_CHECKPOINT_RECORDS. */
  size: number
  root: string
  /**
   * A date that the author claims, in one spelling of the ISO 8601 form of the other records (`parseIsoMs`):
   * UTC with seconds and no fraction, for example `2026-12-17T10:00:00Z`. So one time has one form of bytes. A
   * reader shows it as a claim, never as a proof of time.
   */
  claimed: string
}

export type CheckpointSignature = { person: string; keylog: string; key: string; signature: string }

const KEYLOG_ID = /^keylog1:[0-9a-f]{64}$/
const STATEMENT_ID = /^stmt1:[0-9a-f]{64}$/
/** The armor of `ssh-keygen -Y sign`: base64 lines between the two marks. */
const ARMOR = /^-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+-----END SSH SIGNATURE-----\n?$/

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

/** A list of record IDs within the limit. It throws before any hash. */
function checkIds(ids: readonly string[]): void {
  if (!Array.isArray(ids) || ids.length > MAX_CHECKPOINT_RECORDS)
    throw new Error(`A tree of a checkpoint has at most ${MAX_CHECKPOINT_RECORDS} records.`)
}

/** The root of the tree of the record IDs, in their order. */
async function rootOf(hashes: Uint8Array[]): Promise<Uint8Array> {
  if (hashes.length === 1) return hashes[0]!
  // The left part has the largest power of two that is less than the size (RFC 6962, section 2.1).
  let k = 1
  while (k * 2 < hashes.length) k *= 2
  return node(await rootOf(hashes.slice(0, k)), await rootOf(hashes.slice(k)))
}

export async function merkleRoot(ids: readonly string[]): Promise<string> {
  checkIds(ids)
  if (!ids.length) return 'sha256:' + (await hex('SHA-256', new Uint8Array()))
  return 'sha256:' + toHex(await rootOf(await Promise.all(ids.map(leaf))))
}

/** The hashes that prove that the record at `index` is in the tree. */
export async function inclusionProof(ids: readonly string[], index: number): Promise<string[]> {
  checkIds(ids)
  if (!Number.isSafeInteger(index) || index < 0 || index >= ids.length)
    throw new Error('The index is not the place of a record of the tree.')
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

/**
 * Checks that `id` is the record at `index` of a tree of `size` records with this root. Give the `size` and the
 * `root` of one signed checkpoint: the proof does not bind the size. With another size, a hash of a node can take
 * the place of a hash of a leaf, so a record of the tree can show true at another index. A size or an index that
 * is not a whole number in the limit gives false before any hash. Without this check, a size of NaN gave a path
 * of no step, so a proof with no hash for a tree of one record, and a size of Infinity gave a path of 1,024 steps.
 */
export async function verifyInclusion(
  root: string,
  size: number,
  index: number,
  id: string,
  proof: readonly string[],
): Promise<boolean> {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_CHECKPOINT_RECORDS) return false
  if (!Number.isSafeInteger(index) || index < 0 || index >= size) return false
  if (!Array.isArray(proof) || typeof id !== 'string' || typeof root !== 'string') return false
  // Rebuild the path from the leaf up, as the tree splits at powers of two. At most log2(size) + 1 steps.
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
    if (typeof sibling !== 'string' || !/^[0-9a-f]{64}$/.test(sibling)) return false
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
  /** The persons who count, the author first when it counts. */
  signers: string[]
  /** For each person of `signers`, in the same order: the head of the key log and the suites that signed. */
  signed: { person: string; keylog: string; suites: string[] }[]
  /** Each person with a good signature who does not count because suites are missing, in the order of the IDs. */
  incomplete: { person: string; keylog: string; missing: string[] }[]
}

const SIGNATURE_FORM = 'A signature of the checkpoint does not have the fields person, keylog, key and signature.'
const NO_SIGNATURE = 'The author or enough witnesses did not sign.'

/** A refusal before the ID of the bytes: no person counts. */
const refuse = (reason: string): CheckpointCheck => ({
  status: 'invalid',
  reason,
  signers: [],
  signed: [],
  incomplete: [],
})

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A device key: a `.pub` line with no comment, at most MAX_CHECKPOINT_TEXT characters. It reads no hash. */
function keyForm(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_CHECKPOINT_TEXT) return false
  try {
    return keyLine(value) === value
  } catch {
    return false
  }
}

/** The form of one signature item: the four fields, each a text in its form and within its limit. */
function signatureForm(value: unknown): value is CheckpointSignature {
  if (!record(value) || Object.keys(value).length !== 4) return false
  const { person, keylog, key, signature } = value
  return (
    typeof person === 'string' &&
    KEYLOG_ID.test(person) &&
    typeof keylog === 'string' &&
    KEYLOG_ID.test(keylog) &&
    keyForm(key) &&
    typeof signature === 'string' &&
    signature.length <= MAX_CHECKPOINT_TEXT &&
    ARMOR.test(signature)
  )
}

/**
 * The time form of the other records of the protocol (`parseIsoMs`), with a real date, in its one spelling: UTC,
 * with seconds, with no fraction. `parseIsoMs` also takes `10:00Z`, `10:00:00.000Z` and `11:00:00+01:00` for one
 * time; those are refused here.
 */
function claimed(value: unknown): boolean {
  try {
    const { ms } = parseIsoMs(value, 'claimed')
    return new Date(ms).toISOString().slice(0, 19) + 'Z' === value
  } catch {
    return false
  }
}

/** The fields of a checkpoint: exactly 8. It throws the reason of the refusal. */
function decodeCheckpoint(bytes: Uint8Array): Checkpoint {
  const checkpoint = decodeRecord(bytes) as unknown as Checkpoint
  if (
    !record(checkpoint) ||
    Object.keys(checkpoint).length !== 8 ||
    checkpoint.v !== 1 ||
    checkpoint.kind !== 'checkpoint' ||
    typeof checkpoint.subject !== 'string' ||
    !checkpoint.subject ||
    checkpoint.subject.length > MAX_CHECKPOINT_SUBJECT ||
    !Number.isSafeInteger(checkpoint.sequence) ||
    checkpoint.sequence < 0 ||
    (checkpoint.previous !== null &&
      (typeof checkpoint.previous !== 'string' || !STATEMENT_ID.test(checkpoint.previous))) ||
    !Number.isSafeInteger(checkpoint.size) ||
    checkpoint.size < 0 ||
    // A tree above the limit has no proof that `verifyInclusion` checks, so its checkpoint proves nothing.
    checkpoint.size > MAX_CHECKPOINT_RECORDS ||
    typeof checkpoint.root !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(checkpoint.root) ||
    !claimed(checkpoint.claimed)
  )
    throw new Error('The record is not a checkpoint.')
  return checkpoint
}

/**
 * Checks the signatures of a checkpoint. The reader decides how many witnesses it wants; `author` must be among
 * the persons who count.
 *
 * The order: the limits and the form of each signature item, the ID of the bytes, the signatures over the raw
 * bytes, and only then the record. Bytes that no person who counts signed are never decoded.
 *
 * A person counts once, and only with a good signature of a device for EACH suite of the entry of their key log at
 * the head that the signatures name, and for each suite of `requiredSuites`. The head of a signature item is not
 * signed, so the person counts at the latest head whose signatures have all of this; the signatures of other heads
 * never mix in. A person with all of this is COMPLETE. One device key, one person ("One device key, one person" in
 * docs/packages/protocol/policy-change.md): a key with good
 * signatures for two or more complete persons counts for none of them, so the author is never its own witness;
 * then each person counts only with the signatures of the other keys. Keys are compared as key lines: each key
 * has one line (`readPublicKey` refuses each other form). A person who is not complete never takes part, so one key
 * still counts for one person at most. Only the author and the persons of `roster` take part (the roster). A person of
 * the roster whose key log the reader does not have can share a key: its good signatures remove that key from the
 * count with no sentence, and the answer is `cannot-verify` when the count then falls short. Work: at most MAX_CHECKPOINT_SIGNATURES signature
 * checks, then at most (signatures) x (signatures) steps for the shared keys and for the count.
 */
export async function verifyCheckpoint(
  bytes: Uint8Array,
  signatures: readonly CheckpointSignature[],
  options: {
    logs: ReadonlyMap<string, LogState>
    author: string
    witnesses?: number
    /**
     * The suites that the reader demands of each signer, as a post-quantum one. A person whose entry at the named
     * head lacks one of them does not count.
     */
    requiredSuites?: readonly string[]
    /**
     * The persons that the reader accepts as witnesses: at most MAX_CHECKPOINT_ROSTER key log IDs. A signature of a
     * person who is not in it and is not the author never counts and never takes part in the rule one device key,
     * one person. With no roster, each person of `logs` can count: the caller must then give only the key logs of
     * the persons that it trusts as witnesses, and of the author.
     */
    roster?: readonly string[]
  },
): Promise<CheckpointCheck> {
  // The limits, before any hash.
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_CHECKPOINT_BYTES)
    return refuse('The checkpoint record is too large.')
  if (!Array.isArray(signatures) || signatures.length > MAX_CHECKPOINT_SIGNATURES)
    return refuse('The checkpoint has too many signatures.')
  if (!signatures.every(signatureForm)) return refuse(SIGNATURE_FORM)
  const required = options.requiredSuites ?? []
  if (
    !Array.isArray(required) ||
    required.length > MAX_POLICY_SUITES ||
    new Set(required).size !== required.length ||
    !required.every((suite) => (KEY_TYPES as readonly string[]).includes(suite))
  )
    return refuse(`The required suites are not at most ${MAX_POLICY_SUITES} distinct key types.`)
  const roster = options.roster
  if (
    roster !== undefined &&
    (!Array.isArray(roster) ||
      roster.length > MAX_CHECKPOINT_ROSTER ||
      !roster.every((person) => typeof person === 'string' && KEYLOG_ID.test(person)))
  )
    return refuse(`The roster is not a list of at most ${MAX_CHECKPOINT_ROSTER} key log IDs.`)
  const pool = roster === undefined ? undefined : new Set([...roster, options.author])
  const id = await recordId('stmt1', bytes)
  // The signatures over the raw bytes, each from a device of the person at the head that it names. `key`: the key
  // line, the form in which the rule one device key, one person compares keys.
  const good: { person: string; keylog: string; key: string; suite: string }[] = []
  // The good signatures of a person of the roster whose key log this reader does not have: they never count, but a
  // reader with that log can see a key in them that another person shares (one device key, one person).
  const loose: { person: string; key: string }[] = []
  let unknown: string | undefined
  for (const s of signatures) {
    // A person outside the roster never counts: its signature is not checked.
    if (pool && !pool.has(s.person)) continue
    const log = options.logs.get(s.person)
    if (!log) {
      unknown = 'The reader does not have the key log of a signer.'
      // With no roster, the persons of `logs` are the pool: a person with no log there takes no part.
      if (!pool) continue
      const result = await verifySignature(s.signature, bytes, {
        namespace: CHECKPOINT_NAMESPACE,
        key: readPublicKey(s.key).blob,
        application: XPSCAPES_APPLICATION,
        present: true,
        verified: true,
      })
      if (result.status === 'valid') loose.push({ person: s.person, key: s.key })
      continue
    }
    if (signerAt(log, s.keylog, s.key, id).status !== 'valid') continue
    const { type, blob } = readPublicKey(s.key)
    const result = await verifySignature(s.signature, bytes, {
      namespace: CHECKPOINT_NAMESPACE,
      key: blob,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
    })
    if (result.status === 'valid') good.push({ person: s.person, keylog: s.keylog, key: s.key, suite: type })
    if (result.status === 'unsupported') unknown = result.reason
  }
  const problems: string[] = []
  /**
   * The head at which `items` of `person` count. The `keylog` of a signature item is not signed, so any party can
   * copy a good signature with another head of the same log. A person therefore counts at the latest head whose
   * items have each suite that it needs, each from a device of a suite of that head; else the person is not
   * complete, and the latest head of its items says what it lacks. Items of the other heads never mix in. Work:
   * (heads of the items) x (items).
   */
  const at = (person: string, items: readonly (typeof good)[number][]) => {
    const log = options.logs.get(person)!
    // `signerAt` was valid, so each head is in the log.
    const heads = [...new Set(items.map((g) => g.keylog))]
      .map((keylog) => ({ keylog, index: log.entries.findIndex((e) => e.id === keylog) }))
      .toSorted((a, b) => b.index - a.index)
    let latest: { keylog: string; entry: (typeof log.entries)[number]['entry']; missing: string[] } | undefined
    for (const { keylog, index } of heads) {
      const entry = log.entries[index]!.entry
      const suites = new Set(items.filter((g) => g.keylog === keylog).map((g) => g.suite))
      const missing = [...new Set([...entry.suites, ...required])]
        .filter((suite) => !suites.has(suite) || !entry.suites.includes(suite))
        .toSorted()
      if (!missing.length) return { keylog, entry, missing, suites: [...suites].toSorted() }
      latest ??= { keylog, entry, missing }
    }
    return { ...latest!, suites: undefined }
  }
  const persons = [...new Set(good.map((g) => g.person))].toSorted()
  const complete = persons.filter(
    (person) =>
      at(
        person,
        good.filter((g) => g.person === person),
      ).suites,
  )
  // One device key, one person. A rotation adds a device key only with its signature, so a key is in two
  // key logs only when its holder signed both. The keys of `loose` can be shared too for a reader with their logs:
  // they remove a key from the count, never add a sentence, and `unknown` is set.
  const sure = good.filter((g) => complete.includes(g.person))
  const shared = sharedKeys(sure)
  problems.push(...(await sharedText(shared, 'persons')))
  const lost = sharedKeys([...sure, ...loose])
  const counted = good.filter((g) => !lost.has(g.key))
  // The count: each person once, with each suite of their head and of the reader.
  const signed: CheckpointCheck['signed'] = []
  const incomplete: CheckpointCheck['incomplete'] = []
  for (const person of [...new Set(counted.map((g) => g.person))].toSorted()) {
    const { keylog, missing, suites } = at(
      person,
      counted.filter((g) => g.person === person),
    )
    if (!suites) {
      incomplete.push({ person, keylog, missing })
      problems.push(`The signatures of ${person} do not have the suites ${missing.join(', ')}.`)
      continue
    }
    signed.push({ person, keylog, suites })
  }
  signed.sort((a, b) =>
    a.person === options.author ? -1 : b.person === options.author ? 1 : a.person.localeCompare(b.person),
  )
  const signers = signed.map((s) => s.person)
  const result = (status: CheckpointCheck['status'], reason?: string): CheckpointCheck => ({
    status,
    ...(reason === undefined ? {} : { reason }),
    id,
    signers,
    signed,
    incomplete,
  })
  const why = (text: string) => [...problems, text].join(' ')
  // No person counts: the record is not read, and the answer says nothing about its form.
  if (!signed.length) return unknown ? result('cannot-verify', why(unknown)) : result('invalid', why(NO_SIGNATURE))
  try {
    decodeCheckpoint(bytes)
  } catch (error) {
    return { ...result('invalid', error instanceof Error ? error.message : String(error)), signers: [], signed: [] }
  }
  const witnesses = signers.filter((p) => p !== options.author).length
  if (signers.includes(options.author) && witnesses >= (options.witnesses ?? 0)) return result('valid')
  if (unknown) return result('cannot-verify', why(unknown))
  return result('invalid', why(NO_SIGNATURE))
}
