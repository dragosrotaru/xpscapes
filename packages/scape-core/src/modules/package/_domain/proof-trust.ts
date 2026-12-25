/**
 * Internal shared trust and proof primitives for plain (`proof.ts`) and scoped (`scope-proof.ts`) release opening.
 * Not exported directly by package.json, so private WeakMap bindings cannot be forged from outside the package.
 *
 * All functions here are pure: no clock, no I/O.
 */
import {
  keyLine,
  localGuardianReader,
  MAX_ENTRY_BYTES,
  MAX_LOG_ENTRIES,
  verifyLog,
  type LogState,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { readOwnerPolicy } from '@xpscapes/protocol/policy'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import {
  MAX_RELEASE_BYTES,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { checkpointForm, MAX_CHANGES, MAX_FOLLOW, MAX_RECORDS, type Need, type Step } from '@xpscapes/protocol/rotation'
import { readerOf, type RootRef, type ScopeCheckpoint } from '@xpscapes/protocol/scope'
import type { readIdeas } from './ideas.ts'
import type { unpack } from './package.ts'

export const UTF8 = new TextEncoder()
/** Strict UTF-8 decoder that keeps a leading byte-order mark so exact JSON checks refuse it. */
export const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** UTF-8 byte length of `text`, returning early when UTF-16 code units already exceed `limit`. */
export function utf8ByteLength(text: string, limit: number): number {
  if (text.length > limit) return text.length
  return UTF8.encode(text).byteLength
}

export const MAX_PROOF = 2 * 1024 * 1024
/** A trust file holds at most this number of key logs. */
export const MAX_TRUST_LOGS = 64
/**
 * A trust file holds at most this number of changes and resolves: three walks. A record of another place or chain
 * never fills it (see `offeredRecords`).
 */
export const MAX_TRUST_CHANGES = 3 * MAX_CHANGES
/** A trust file holds at most this number of heads. */
export const MAX_TRUST_HEADS = 16
/** The base64 text of a record of 65 536 bytes. */
export const MAX_CHANGE_TEXT = 87_384
/** `mergeTrust` and `readTrust` take at most this number of offered copies of key logs. */
export const MAX_OFFERED = 128
/**
 * `mergeTrust` and `readTrust` check at most this number of entries of offered key logs in one call. Each
 * entry costs one or more signature checks, so this number bounds the work. A copy over it is ignored.
 */
export const MAX_OFFERED_ENTRIES = 2048
/** A source text of an offered copy, as an answer gives it: at most this number of characters. */
const MAX_SOURCE = 300
/** A source for an answer: no control character, no direction mark, a bounded length. */
export function cleanSource(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?')
  return plain.length > MAX_SOURCE ? plain.slice(0, MAX_SOURCE) + '…' : plain
}
/** `mergeTrust` and `readTrust` take at most this number of offered records, junk included: the limit of a walk. */
export const MAX_OFFERED_CHANGES = MAX_RECORDS
/** `openRelease` takes at most this number of proofs of later releases on a plain place. */
export const MAX_LATER_PROOFS = 1024
/** The proofs of later releases are at most this number of bytes together. */
export const MAX_LATER_TOTAL = 32 * 1024 * 1024
/** `keptChains` gives at most this number of chains to a kept release. */
export const MAX_LATER_CHAINS = 16

export const STATEMENT = /^stmt1:[0-9a-f]{64}$/
export const POLICY = /^policy1:[0-9a-f]{64}$/
export const TRUST_FIELDS =
  'The trust file must have the fields project, branch, policy, logs, changes, follow, root and heads. It can have checkpoint.'
export const TRUST_ROOT_POLICY = 'The first policy of the trust file does not match the chain of its root.'
const ROOT_FORM = 'The root of the trust file is null, or exactly project, branch and chain.'
const HEADS_FORM = `The list heads of the trust file holds at most ${MAX_TRUST_HEADS} heads of the form bytes and signatures.`
const HEADS_NO_ROOT = 'A trust file with no root holds no heads.'
const FIRST_POLICY = 'The trust file must hold the first policy of the project.'
export const LOG_BASE64 = 'The list logs of the trust file holds a key log that is not base64.'
export const PROOF_BASE64 = 'The proof file holds bytes that are not base64.'

/**
 * The JSON value of a trust or a proof text. Checks the 2 MiB UTF-8 byte cap before `JSON.parse`. The message of
 * `JSON.parse` holds an excerpt of the file, so a person gets a plain text that names the file and no part of it.
 */
export function read(input: string, file: 'trust' | 'proof') {
  if (typeof input !== 'string' || utf8ByteLength(input, MAX_PROOF) > MAX_PROOF)
    throw Error('The verification file is too large.')
  try {
    return JSON.parse(input) as unknown
  } catch {
    throw Error(`The ${file} file is not valid JSON.`)
  }
}

/** A JSON object or a decoded map: not null, not a list. */
export const isObject = (input: unknown): input is Record<string, unknown> =>
  typeof input === 'object' && input !== null && !Array.isArray(input)

export function fields(input: unknown, required: string[], optional: string[] = []) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !required.every((k) => Object.hasOwn(input, k)) ||
    Object.keys(input).some((k) => !required.includes(k) && !optional.includes(k))
  )
    throw Error('Invalid verification fields.')
  return input as Record<string, unknown>
}

export function value(input: unknown, max = 32768) {
  if (typeof input !== 'string' || !input.length || input.length > max) throw Error('Invalid verification text.')
  return input
}

/** The bytes of a base64 text in its one form. `reason` names the list: the text of `atob` names nothing. */
export function fromBase64(s: string, reason: string) {
  let binary: string
  try {
    binary = atob(s)
  } catch {
    throw Error(reason)
  }
  if (btoa(binary) !== s) throw Error(reason)
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
}

export function bytes(input: unknown, reason: string) {
  return fromBase64(value(input, 262144), reason)
}

export function toBase64(data: Uint8Array) {
  let binary = ''
  // In parts: a spread of a large list overflows the stack.
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(binary)
}

export function list(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || input.length > max) throw Error('Invalid verification list.')
  return input
}

export function readSignature(input: unknown): ReleaseSignature {
  const s = fields(input, ['person', 'key', 'signature'])
  return { person: value(s.person, 160), key: value(s.key), signature: value(s.signature) }
}

export function signed(input: unknown, reason: string): Signed {
  const s = fields(input, ['bytes', 'signatures'])
  return { bytes: bytes(s.bytes, reason), signatures: list(s.signatures, 16).map((x) => value(x)) }
}

/** The one reader of a policy is `readOwnerPolicy` of the protocol package. This adds the messages of this file. */
export async function readPolicy(input: unknown): Promise<OwnerPolicy> {
  try {
    return await readOwnerPolicy(input)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (reason === 'The ID of the policy is not the ID of its content.')
      throw Error('Policy ID does not match the hash of its owners, threshold, and requirements.', { cause: error })
    throw Error('Invalid ownership policy. ' + reason, { cause: error })
  }
}

/**
 * Exactly `{ id, sequence, rotation, segment }`. Under no root it is the one form of the plain readers
 * (`checkpointForm` of the protocol package, segment null); under a root the segment is a statement ID (the grant
 * of the release).
 */
function checkpointOf(input: unknown, root: RootRef | null): ScopeCheckpoint | undefined {
  if (input === undefined) return undefined
  if (root === null) {
    if (!checkpointForm(input)) throw Error('Invalid checkpoint.')
    return { id: input.id, sequence: input.sequence, rotation: input.rotation, segment: null }
  }
  let c: Record<string, unknown>
  try {
    c = fields(input, ['id', 'sequence', 'rotation', 'segment'])
  } catch {
    throw Error('Invalid checkpoint.')
  }
  const { id, sequence, rotation, segment } = c
  if (
    typeof id !== 'string' ||
    !STATEMENT.test(id) ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    (rotation !== null && (typeof rotation !== 'string' || !STATEMENT.test(rotation))) ||
    typeof segment !== 'string' ||
    !STATEMENT.test(segment)
  )
    throw Error('Invalid checkpoint.')
  return { id, sequence, rotation, segment }
}

/** Null, or exactly `{ project, branch, chain }`: two names and the ID of the first policy of the root. */
function rootOf(input: unknown): RootRef | null {
  if (input === null) return null
  try {
    const r = fields(input, ['project', 'branch', 'chain'])
    const chain = value(r.chain, 80)
    if (!POLICY.test(chain)) throw Error('chain')
    return { project: value(r.project, 512), branch: value(r.branch, 512), chain }
  } catch {
    throw Error(ROOT_FORM)
  }
}

/** A head as a trust file holds it: the bytes of the record and the signatures of the head signers. */
export type TrustHead = { bytes: Uint8Array; signatures: readonly ReleaseSignature[] }

/**
 * At most 16 heads, each exactly `{ bytes, signatures }` with 1 to 16 signatures. A trust file with no root holds
 * none.
 */
function headsOf(input: unknown, root: RootRef | null): TrustHead[] {
  let heads: TrustHead[]
  try {
    heads = list(input, MAX_TRUST_HEADS).map((item) => {
      const h = fields(item, ['bytes', 'signatures'])
      const signatures = list(h.signatures, 16).map(readSignature)
      if (!signatures.length) throw Error('no signature')
      return { bytes: bytes(h.bytes, HEADS_FORM), signatures }
    })
  } catch {
    throw Error(HEADS_FORM)
  }
  if (root === null && heads.length) throw Error(HEADS_NO_ROOT)
  return heads
}

/** At most 16 statement IDs, sorted. The IDs are ASCII, so the order of `<` is the order of their UTF-8 bytes. */
function followOf(input: unknown): string[] {
  const valid =
    Array.isArray(input) &&
    input.length <= MAX_FOLLOW &&
    input.every((id, i) => typeof id === 'string' && STATEMENT.test(id) && (i === 0 || input[i - 1] < id))
  // The first sentence is the text of docs/packages/protocol/policy-change.md, 'The trust file'. The second names the
  // limit.
  if (!valid) throw Error(`The list follow is not valid. It holds at most ${MAX_FOLLOW} statement IDs, sorted.`)
  return [...(input as string[])]
}

/** The JSON form of a trust file, with each limit checked. It reads no signature and no policy ID. */
type TrustForm = {
  project: string
  branch: string
  policy: unknown
  logs: Signed[][]
  changes: Uint8Array[]
  follow: string[]
  root: RootRef | null
  heads: TrustHead[]
  checkpoint?: ScopeCheckpoint
}

function trustForm(input: unknown): TrustForm {
  let t: Record<string, unknown>
  try {
    t = fields(input, ['project', 'branch', 'policy', 'logs', 'changes', 'follow', 'root', 'heads'], ['checkpoint'])
  } catch {
    throw Error(TRUST_FIELDS)
  }
  const project = value(t.project, 512),
    branch = value(t.branch, 512)
  // A trust file starts each walk at the first policy, so a reader never takes a later policy on trust.
  if (t.policy && typeof t.policy === 'object' && Object.hasOwn(t.policy, 'version')) throw Error(FIRST_POLICY)
  if (!Array.isArray(t.logs)) throw Error('The list logs of the trust file is not a list.')
  if (t.logs.length > MAX_TRUST_LOGS)
    throw Error(`The list logs of the trust file holds more than ${MAX_TRUST_LOGS} key logs.`)
  const logs: Signed[][] = []
  for (let i = 0; i < t.logs.length; i++) {
    const entries: unknown = t.logs[i]
    if (!Array.isArray(entries)) throw Error('A key log of the list logs is not a list.')
    if (entries.length > MAX_LOG_ENTRIES)
      throw Error(`A key log of the list logs holds more than ${MAX_LOG_ENTRIES} entries.`)
    const log: Signed[] = []
    for (let k = 0; k < entries.length; k++) log.push(signed(entries[k], LOG_BASE64))
    logs.push(log)
  }
  if (!Array.isArray(t.changes)) throw Error('The list changes of the trust file is not a list.')
  if (t.changes.length > MAX_TRUST_CHANGES)
    throw Error(`The list changes of the trust file holds more than ${MAX_TRUST_CHANGES} records.`)
  const changes: Uint8Array[] = []
  const notRecord = `A record of the list changes is not a base64 text of at most ${MAX_CHANGE_TEXT} characters.`
  for (let i = 0; i < t.changes.length; i++) {
    const text: unknown = t.changes[i]
    if (typeof text !== 'string' || !text.length || text.length > MAX_CHANGE_TEXT) throw Error(notRecord)
    changes.push(fromBase64(text, notRecord))
  }
  const follow = followOf(t.follow)
  const root = rootOf(t.root)
  const heads = headsOf(t.heads, root)
  const checkpoint = checkpointOf(t.checkpoint, root)
  return {
    project,
    branch,
    policy: t.policy,
    logs,
    changes,
    follow,
    root,
    heads,
    ...(checkpoint ? { checkpoint } : {}),
  }
}

/** A trust file in the form that `trustToJson` writes. */
export type TrustFile = {
  project: string
  branch: string
  /** The first policy of the project (or of the root on a scope): it has no `version`. */
  policy: OwnerPolicy
  logs: readonly (readonly Signed[])[]
  changes: readonly Uint8Array[]
  follow: readonly string[]
  /** Null on a plain place. On a scope: the root place and its chain. */
  root: RootRef | null
  /** `[]` on a plain place. */
  heads: readonly TrustHead[]
  /** `segment` is null on a plain place. */
  checkpoint?: ScopeCheckpoint
}

/** A trust file that `trustFromJson` read: each log verified, one for each person. */
export type Trust = TrustFile & {
  /** The verified state of each log, by person, in the order of `logs`. */
  keylogs: Map<string, LogState>
}

/**
 * Reads a trust file. It checks the form and each limit, then the first policy and its ID (matching `root.chain`
 * when `root` is set), then each key log with `verifyLog`. Each log is trusted: one for each person, any person.
 * It throws the reason.
 */
export async function trustFromJson(text: string): Promise<Trust> {
  return (await readLocalTrust(text)).trust
}

/** Only signed histories in the original trust file can supply guardian evidence during a merge. */
export async function readLocalTrust(text: string) {
  const form = trustForm(read(text, 'trust'))
  const policy = await readPolicy(form.policy)
  if (form.root !== null && policy.id !== form.root.chain) throw Error(TRUST_ROOT_POLICY)
  let checkLog: typeof verifyLog = verifyLog
  if (form.root === null && readerOf(form.project) === 'plain' && policy.forbidGuardians === false) {
    // Index by inception, independent of file order. The index is only a lookup hint.
    // The reader verifies the entire signed prefix up to each pin without another lookup.
    const histories = new Map<string, readonly Signed[]>()
    for (const entries of form.logs) {
      const first = entries[0]
      if (first && first.bytes.length <= MAX_ENTRY_BYTES) histories.set(await recordId('keylog1', first.bytes), entries)
    }
    checkLog = localGuardianReader((person) => histories.get(person))
  }
  const keylogs = new Map<string, LogState>()
  for (const entries of form.logs) {
    const result = await checkLog(entries)
    if (result.status !== 'valid') throw Error(result.status + ' — ' + result.reason)
    const log = result.state
    if (keylogs.has(log.person)) throw Error('Unexpected or duplicate key log.')
    keylogs.set(log.person, log)
  }
  const trust: Trust = { ...form, policy, keylogs }
  return { trust, checkLog }
}

/** The fields of a policy in one order: the ID, then the fields of `PolicyContent` that it has. */
function policyJson(policy: OwnerPolicy): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of [
    'id',
    'version',
    'chain',
    'owners',
    'threshold',
    'requiredSuites',
    'requireAttested',
    'requireSourceTree',
    'forbidGuardians',
    'headSigners',
  ] as const)
    if (policy[key] !== undefined) out[key] = policy[key]
  // A field that is not known stays, so that the reader refuses it with its own text.
  for (const key of Object.keys(policy))
    if (!Object.hasOwn(out, key)) out[key] = (policy as Record<string, unknown>)[key]
  return out
}

/**
 * Writes a trust file: the fields in a fixed order, each list as it is. It checks the same form and limits as
 * `trustFromJson`, so a writer cannot make a file that a reader refuses for its form or its size.
 */
export function trustToJson(trust: TrustFile): string {
  const json = {
    project: trust.project,
    branch: trust.branch,
    policy: policyJson(trust.policy),
    logs: trust.logs.map((log) => log.map((entry) => ({ bytes: toBase64(entry.bytes), signatures: entry.signatures }))),
    changes: trust.changes.map(toBase64),
    follow: trust.follow,
    // An object of the form before has no root or no heads: the key stays absent, and the check of the form
    // below refuses it with the text of a trust file of the wrong form. No key is filled in.
    ...(trust.root === undefined
      ? {}
      : {
          root:
            trust.root === null
              ? null
              : { project: trust.root.project, branch: trust.root.branch, chain: trust.root.chain },
        }),
    ...(Array.isArray(trust.heads)
      ? {
          heads: (trust.heads as readonly TrustHead[]).map((head) => ({
            bytes: toBase64(head.bytes),
            signatures: head.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
          })),
        }
      : {}),
    ...(trust.checkpoint
      ? {
          checkpoint: {
            id: trust.checkpoint.id,
            sequence: trust.checkpoint.sequence,
            rotation: trust.checkpoint.rotation,
            segment: trust.checkpoint.segment,
          },
        }
      : {}),
  }
  trustForm(json)
  const text = JSON.stringify(json)
  if (utf8ByteLength(text, MAX_PROOF) > MAX_PROOF) throw Error('The trust file is larger than 2 MiB.')
  return text
}

// ------------------------------------------------------------------ later releases and kept chains

/** The fields of a release that a chain needs. */
type Link = {
  id: string
  bytes: Uint8Array
  project: string
  branch: string
  sequence: number
  previous: string | null
}

/** The fields of a chain of a release record. A record that is not a release gives nothing. */
function linkFields(raw: Uint8Array): Omit<Link, 'id' | 'bytes'> | undefined {
  if (raw.byteLength > MAX_RELEASE_BYTES) return undefined
  const r: unknown = decodeRecord(raw)
  if (!isObject(r) || r.kind !== 'release') return undefined
  const { project, branch, sequence, previous } = r
  if (
    typeof project !== 'string' ||
    typeof branch !== 'string' ||
    (previous !== null && typeof previous !== 'string') ||
    !Number.isSafeInteger(sequence)
  )
    return undefined
  return { project, branch, sequence: sequence as number, previous }
}

/** The limits of the list of later proofs, before any work. Each one throws a plain text. */
export function laterLimits(texts: readonly string[], maxCount = MAX_LATER_PROOFS) {
  if (!Array.isArray(texts)) throw Error('The proofs of the later releases are not a list.')
  if (texts.length > maxCount)
    throw Error(`Give at most ${maxCount} proofs of later releases. This list holds ${texts.length}.`)
  let total = 0
  for (const text of texts as readonly unknown[]) {
    if (typeof text !== 'string') continue
    const size = utf8ByteLength(text, MAX_PROOF)
    if (size > MAX_PROOF) throw Error('A proof of a later release is larger than 2 MiB.')
    total += size
  }
  if (total > MAX_LATER_TOTAL) throw Error('The proofs of the later releases are larger than 32 MiB together.')
}

/** A release after the release under check: its ID and the bytes of its record. */
export type LaterRelease = { id: string; bytes: Uint8Array }

/**
 * The chains from `release` (its record bytes) to each kept release among already-decoded `records`, the longest
 * one first: each chain in order, the next release first. Shared by plain `keptChains` and `openScoped`.
 */
export async function keptChainsFromBytes(
  release: Uint8Array,
  records: readonly Uint8Array[],
  kept: Iterable<string>,
): Promise<LaterRelease[][]> {
  let start: Link
  try {
    const link = linkFields(release)
    if (!link) return []
    start = { id: await recordId('stmt1', release), bytes: release, ...link }
  } catch {
    // The record under check is not a release: no chain follows it.
    return []
  }
  const keep = new Set(kept)
  const byId = new Map<string, Link>()
  for (const raw of records) {
    try {
      const link = linkFields(raw)
      if (!link || link.project !== start.project || link.branch !== start.branch || link.sequence <= start.sequence)
        continue
      const id = await recordId('stmt1', raw)
      if (!byId.has(id)) byId.set(id, { id, bytes: raw, ...link })
    } catch {
      // Not a release record: the list can hold other files.
    }
  }
  // For each release that a walk saw: does the walk back from it reach `start`?
  const reaches = new Map<string, boolean>()
  const reach = (tip: Link): boolean => {
    const path: Link[] = []
    let ok = false
    // The sequence goes down by one at each step, so the walk ends.
    for (let link: Link | undefined = tip; link;) {
      const known = reaches.get(link.id)
      if (known !== undefined) {
        ok = known
        break
      }
      path.push(link)
      if (link.previous === start.id) {
        ok = link.sequence === start.sequence + 1
        break
      }
      const before: Link | undefined = link.previous === null ? undefined : byId.get(link.previous)
      link = before && before.sequence + 1 === link.sequence ? before : undefined
    }
    for (const item of path) reaches.set(item.id, ok)
    return ok
  }
  const tips = [...byId.values()]
    .filter((link) => keep.has(link.id) && reach(link))
    .toSorted((a, b) => b.sequence - a.sequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const chains: LaterRelease[][] = []
  const used = new Set<string>()
  for (const tip of tips) {
    if (used.has(tip.id)) continue
    if (chains.length >= MAX_LATER_CHAINS)
      throw Error(`The proofs of the later releases hold more than ${MAX_LATER_CHAINS} chains to a kept release.`)
    const path: LaterRelease[] = []
    // `reach` found this path, so each `previous` on it up to `start` is a held release.
    for (let link = tip; ; link = byId.get(link.previous!)!) {
      path.push({ id: link.id, bytes: link.bytes })
      used.add(link.id)
      if (link.previous === start.id) break
    }
    chains.push(path.toReversed())
  }
  return chains
}

/**
 * The chains from the release `release` (its record bytes) to each kept release among `texts`, the longest one
 * first: each chain in order, the next release first.
 */
export async function keptChains(
  release: Uint8Array,
  texts: readonly string[],
  kept: Iterable<string>,
): Promise<LaterRelease[][]> {
  laterLimits(texts)
  const decoded: Uint8Array[] = []
  for (const text of texts) {
    try {
      decoded.push(bytes(fields(read(text, 'proof'), ['bytes', 'signatures']).bytes, PROOF_BASE64))
    } catch {
      // Not a proof of a release: the list can hold other files.
    }
  }
  return keptChainsFromBytes(release, decoded, kept)
}

/** The IDs that the trusted key logs keep: each `retain` item of each entry. */
export function keptIds(logs: ReadonlyMap<string, LogState>): Set<string> {
  const kept = new Set<string>()
  for (const log of logs.values()) for (const item of log.entries) for (const id of item.entry.retain) kept.add(id)
  return kept
}

/** True when a later entry of the key log of a signer removed the key of a signature. */
export function removedKey(signatures: readonly ReleaseSignature[], logs: ReadonlyMap<string, LogState>): boolean {
  for (const s of signatures) {
    const log = logs.get(s.person)
    if (!log) continue
    let key: string
    try {
      key = keyLine(s.key)
    } catch {
      continue
    }
    const first = log.entries.findIndex((item) => item.entry.devices.includes(key))
    if (first >= 0 && log.entries.slice(first + 1).some((item) => !item.entry.devices.includes(key))) return true
  }
  return false
}

/**
 * The chains that `checkWithLater` checks a release with, in its order: each kept chain when a later entry of a key
 * log removed the key of a signature, else one check with no chain (`undefined`).
 */
export async function laterChains(
  release: Uint8Array,
  signatures: readonly ReleaseSignature[],
  logs: ReadonlyMap<string, LogState>,
  later: readonly string[] | undefined,
): Promise<(readonly LaterRelease[] | undefined)[]> {
  if (later !== undefined && removedKey(signatures, logs)) {
    const chains = await keptChains(release, later, keptIds(logs))
    if (chains.length) return chains
  }
  return [undefined]
}

/**
 * The one rule for the proofs of later releases (step 4 of `openRelease` in docs/packages/protocol/policy-change.md):
 * which check of a release gives the answer. `check` runs `verifyRelease` on the release, with the record bytes of a
 * chain of later releases or with none. The first chain that verifies gives the answer, else the first chain.
 */
export async function checkWithLater(
  release: Uint8Array,
  signatures: readonly ReleaseSignature[],
  logs: ReadonlyMap<string, LogState>,
  later: readonly string[] | undefined,
  check: (chain?: readonly LaterRelease[]) => Promise<ReleaseCheck>,
): Promise<{ answer: ReleaseCheck; chain?: readonly LaterRelease[] }> {
  let first: { answer: ReleaseCheck; chain?: readonly LaterRelease[] } | undefined
  for (const chain of await laterChains(release, signatures, logs, later)) {
    const answer = await check(chain)
    const result = chain ? { answer, chain } : { answer }
    if (answer.status === 'verified') return result
    first ??= result
  }
  return first!
}

// ------------------------------------------------------------------ verified answer type and private binding

/** The verified answer returned by `openRelease` and carried in `openScoped`'s `opened`. */
export type OpenedRelease = {
  item: Awaited<ReturnType<typeof unpack>>
  ideas: Awaited<ReturnType<typeof readIdeas>>
  release: ReleaseCheck & {
    id: string
    manifest: string
    previous: string | null
    sequence: number
    commit: Release['commit']
    policyVersion?: number
    policyRotation?: string
    sourceTree?: string
    resolves?: readonly [string, string]
  }
  project: string
  branch: string
  /** The ID of the first policy of the trust: the walk starts there. */
  first: string
  /** The policy of the step of the release, and the change of owners that made it (null: the first policy). */
  policy: OwnerPolicy
  rotation: string | null
  warnings: string[]
  /** The steps of the walk from the first policy to the step of the release. */
  steps: Step[]
  /** The needs of the walk when it holds changes or key logs that it cannot check yet. */
  need: Need[]
}

/** Merged scope material (records, kept heads, key logs) bound when `openScoped` verified with an evidence offer. */
export type BoundMerged = {
  logs: readonly (readonly Signed[])[]
  changes: readonly Uint8Array[]
  heads: readonly TrustHead[]
}

/** What `acceptedTrust` reads of an answer: immutable copies bound when the release opened. */
export type BoundOpened = {
  trust: string
  project: string
  branch: string
  checkpoint: ScopeCheckpoint
  usableUntil: string | null
  scoped: boolean
  /** Present only when `openScoped` merged an evidence offer: already trimmed to trust limits and 2 MiB budget. */
  merged?: BoundMerged
}

const opened = new WeakMap<object, BoundOpened>()

/** Privately binds a verified opened answer to the trust text and checkpoint that produced it. */
export function bindOpened(answer: OpenedRelease, bound: BoundOpened): void {
  opened.set(answer, bound)
}

/** Reads the private binding of an opened answer, or undefined for any other value. */
export function boundOpened(answer: unknown): BoundOpened | undefined {
  return typeof answer === 'object' && answer !== null ? opened.get(answer) : undefined
}
