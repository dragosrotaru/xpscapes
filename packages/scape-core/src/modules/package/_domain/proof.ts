import {
  anchorItems,
  keyLine,
  MAX_LOG_ENTRIES,
  mergeLogs,
  verifyLog,
  type Forked,
  type LogState,
  type OfferedLog,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { policyId, readOwnerPolicy, type HeadSigners } from '@xpscapes/protocol/policy'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import {
  MAX_RELEASE_BYTES,
  MAX_RELEASE_SIGNATURES,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import {
  approvedBy,
  decodeResolve,
  decodeRotation,
  checkpointForm,
  followPolicy,
  MAX_CHANGES,
  MAX_FOLLOW,
  MAX_RECORDS,
  staleCheckpoint,
  type Carry,
  type Checkpoint,
  type Cut,
  type Need,
  type PolicyResolve,
  type PolicyRotation,
  type StaleCheckpoint,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
import { checkpointMoves, UNDER_ROOT, type RootRef, type ScopeCheckpoint } from '@xpscapes/protocol/scope'
import { readIdeas } from './ideas.ts'
import { unpack } from './package.ts'

/**
 * The two JSON files beside a package, and the reader of a release.
 *
 * - The proof `{ bytes, signatures }`: the bytes of the release record and the signatures of the owners. The
 *   author gives it.
 * - The trust file `{ project, branch, policy, logs, changes, follow, root, heads, checkpoint? }`: what the READER
 *   accepts. One form for every place. `policy` is the FIRST policy of the project. `logs` are the key logs that
 *   the reader trusts, of any person. `changes` are the changes of owners and the resolve records of the branch.
 *   `follow` holds the changes or resolves that the person of the reader chose at a conflict. `root` is null on a
 *   plain place; on a scope it names the root place and its chain. `heads` is `[]` on a plain place. `checkpoint`
 *   is the last release that the reader accepted: `{ id, sequence, rotation, segment }`, with `segment: null` on a
 *   plain place and the ID of a grant on a scope. A trust file from a stranger can name anyone as the owner.
 * - This version reads a trust file under a root by its form only: `openRelease`, `readTrust` and `mergeTrust`
 *   refuse it first (`UNDER_ROOT`), so it never reaches the plain reader. `acceptedTrust` takes only an answer of
 *   `openRelease`.
 */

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
function cleanSource(text: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?')
  return plain.length > MAX_SOURCE ? plain.slice(0, MAX_SOURCE) + '…' : plain
}
/** `mergeTrust` and `readTrust` take at most this number of offered records, junk included: the limit of a walk. */
export const MAX_OFFERED_CHANGES = MAX_RECORDS
/** `openRelease` takes at most this number of proofs of later releases. */
export const MAX_LATER_PROOFS = 1024
/** The proofs of later releases are at most this number of characters together. */
export const MAX_LATER_TOTAL = 32 * 1024 * 1024
/** `keptChains` gives at most this number of chains to a kept release. */
export const MAX_LATER_CHAINS = 16

const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
export const TRUST_FIELDS =
  'The trust file must have the fields project, branch, policy, logs, changes, follow, root and heads. It can have checkpoint.'
const ROOT_FORM = 'The root of the trust file is null, or exactly project, branch and chain.'
const HEADS_FORM = `The list heads of the trust file holds at most ${MAX_TRUST_HEADS} heads of the form bytes and signatures.`
const HEADS_NO_ROOT = 'A trust file with no root holds no heads.'
const FIRST_POLICY = 'The trust file must hold the first policy of the project.'
const LOG_BASE64 = 'The list logs of the trust file holds a key log that is not base64.'
const PROOF_BASE64 = 'The proof file holds bytes that are not base64.'

/**
 * The JSON value of a trust or a proof text. The message of `JSON.parse` holds an excerpt of the file, so a
 * person gets a plain text that names the file and no part of it.
 */
function read(input: string, file: 'trust' | 'proof') {
  if (typeof input !== 'string' || input.length > MAX_PROOF) throw Error('The verification file is too large.')
  try {
    return JSON.parse(input) as unknown
  } catch {
    throw Error(`The ${file} file is not valid JSON.`)
  }
}
/** A JSON object or a decoded map: not null, not a list. */
const isObject = (input: unknown): input is Record<string, unknown> =>
  typeof input === 'object' && input !== null && !Array.isArray(input)
function fields(input: unknown, required: string[], optional: string[] = []) {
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
function value(input: unknown, max = 32768) {
  if (typeof input !== 'string' || !input.length || input.length > max) throw Error('Invalid verification text.')
  return input
}
/** The bytes of a base64 text in its one form. `reason` names the list: the text of `atob` names nothing. */
function fromBase64(s: string, reason: string) {
  let binary: string
  try {
    binary = atob(s)
  } catch {
    throw Error(reason)
  }
  if (btoa(binary) !== s) throw Error(reason)
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
}
function bytes(input: unknown, reason: string) {
  return fromBase64(value(input, 262144), reason)
}
function toBase64(data: Uint8Array) {
  let binary = ''
  // In parts: a spread of a large list overflows the stack.
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(binary)
}
function list(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || input.length > max) throw Error('Invalid verification list.')
  return input
}
function readSignature(input: unknown): ReleaseSignature {
  const s = fields(input, ['person', 'key', 'signature'])
  return { person: value(s.person, 160), key: value(s.key), signature: value(s.signature) }
}
function signed(input: unknown, reason: string): Signed {
  const s = fields(input, ['bytes', 'signatures'])
  return { bytes: bytes(s.bytes, reason), signatures: list(s.signatures, 16).map((x) => value(x)) }
}
/** The one reader of a policy is `readOwnerPolicy` of the protocol package. This adds the messages of this file. */
async function readPolicy(input: unknown): Promise<OwnerPolicy> {
  try {
    return await readOwnerPolicy(input)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (reason === 'The ID of the policy is not the ID of its content.')
      throw Error('Policy ID does not match the hash of its owners, threshold, and requirements.', { cause: error })
    throw Error('Invalid ownership policy. ' + reason, { cause: error })
  }
}
/** A reader accepts these answers when it holds a checkpoint. */
const ACCEPTED: readonly string[] = ['same', 'next', 'resolved']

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
export type TrustHead = { bytes: Uint8Array; signatures: ReleaseSignature[] }

/**
 * At most 16 heads, each exactly `{ bytes, signatures }` with 1 to 16 signatures. This version reads only their
 * form; a trust file with no root holds none.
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

/** Refuses a trust under a root before any plain reader sees it. */
function plainOnly(trust: { root: RootRef | null }): void {
  if (trust.root !== null) throw Error(UNDER_ROOT)
}

/** The checkpoint of a trust with no root, in the form of the plain walk. */
function plainCheckpoint(checkpoint: ScopeCheckpoint | undefined): Checkpoint | undefined {
  if (!checkpoint) return undefined
  if (checkpoint.segment !== null) throw Error(UNDER_ROOT)
  return { id: checkpoint.id, sequence: checkpoint.sequence, rotation: checkpoint.rotation, segment: null }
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
  /** The first policy of the project: it has no `version`. */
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
 * Reads a trust file. It checks the form and each limit, then the first policy and its ID, then each key log
 * with `verifyLog`. Each log is TRUSTED (policy-change.md, rule L1): one for each person, any person. It throws the
 * reason.
 */
export async function trustFromJson(text: string): Promise<Trust> {
  const form = trustForm(read(text, 'trust'))
  const policy = await readPolicy(form.policy)
  const keylogs = new Map<string, LogState>()
  for (const entries of form.logs) {
    const result = await verifyLog(entries)
    if (result.status !== 'valid') throw Error(result.status + ' — ' + result.reason)
    const log = result.state
    if (keylogs.has(log.person)) throw Error('Unexpected or duplicate key log.')
    keylogs.set(log.person, log)
  }
  return { ...form, policy, keylogs }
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
  for (const key of Object.keys(policy)) if (!(key in out)) out[key] = (policy as Record<string, unknown>)[key]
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
  if (text.length > MAX_PROOF) throw Error('The trust file is larger than 2 MiB.')
  return text
}

/** A copy of a key log that a node or a file gives: the JSON form of one log of `logs`, and its source. */
export type OfferedCopy = { log: unknown; source: string }

/** A change or a resolve record that a node or a file gives: the base64 text of its bytes, and its source. */
export type OfferedChange = { record: string; source: string }

/** What a node or a file offers beside a trust: copies of key logs and records of changes of owners. */
export type Offered = { logs?: readonly OfferedCopy[]; changes?: readonly OfferedChange[] }

/** The decoded change or resolve of `raw`, or undefined for junk. */
function decodeAny(raw: Uint8Array): PolicyRotation | PolicyResolve | undefined {
  try {
    return decodeRotation(raw)
  } catch {
    try {
      return decodeResolve(raw)
    } catch {
      return undefined
    }
  }
}

/** An offered record that decodes for the project and the branch of the trust. */
type Fresh = { raw: Uint8Array; record: PolicyRotation | PolicyResolve }

/**
 * The offered records, read: each change or resolve that decodes for the project, the branch and the chain (the
 * ID of the first policy) of the trust and that the trust does not hold yet (by record ID), by ID. A record needs
 * no trust: the walk checks it against the trusted logs. Each other one is ignored (junk, another project, branch
 * or chain, a copy). `sources` holds the source of each offered copy of each record of the branch and chain, also
 * of a record that the trust holds.
 * The limits before any work: the number of offered records and the size of each one. Work: one decode and one
 * hash for each offered record (at most 256).
 */
async function offeredRecords(
  trust: Trust,
  offered: readonly OfferedChange[] | undefined,
): Promise<{ fresh: Map<string, Fresh>; ignored: number; sources: Map<string, Set<string>> }> {
  const sources = new Map<string, Set<string>>()
  if (offered === undefined) return { fresh: new Map(), ignored: 0, sources }
  if (!Array.isArray(offered)) throw Error('The offered changes of owners are not a list.')
  if (offered.length > MAX_OFFERED_CHANGES)
    throw Error(`The list of offered changes of owners holds more than ${MAX_OFFERED_CHANGES} records.`)
  for (const item of offered as readonly unknown[])
    if (isObject(item) && typeof item.record === 'string' && item.record.length > MAX_CHANGE_TEXT)
      throw Error(`An offered change of owners is larger than ${MAX_CHANGE_TEXT} characters.`)
  const held = new Set<string>()
  for (const raw of trust.changes) held.add(await recordId('stmt1', raw))
  const fresh = new Map<string, Fresh>()
  let ignored = 0
  for (const item of offered as readonly unknown[]) {
    let raw: Uint8Array
    let source: string
    try {
      if (!isObject(item) || typeof item.source !== 'string' || typeof item.record !== 'string') throw Error('junk')
      source = cleanSource(item.source)
      raw = fromBase64(item.record, 'junk')
    } catch {
      ignored++
      continue
    }
    // A record of another place or chain is junk here, dropped before any limit counts it, as the walk does.
    const record = decodeAny(raw)
    if (
      !record ||
      record.project !== trust.project ||
      record.branch !== trust.branch ||
      record.chain !== trust.policy.id
    ) {
      ignored++
      continue
    }
    const id = await recordId('stmt1', raw)
    sources.set(id, (sources.get(id) ?? new Set<string>()).add(source))
    if (held.has(id) || fresh.has(id)) ignored++
    else fresh.set(id, { raw, record })
  }
  return { fresh, ignored, sources }
}

/** The answer of a merge: the merged trust, the texts of each fork, the counts and the source of each record. */
type Merged = {
  trust: Trust
  forked: Forked[]
  changesAdded: number
  changesIgnored: number
  logsIgnored: number
  /** The sources of the offered copies of each record of the branch, by record ID. */
  sources: Map<string, Set<string>>
}

/** The JSON text of a log in a trust file. */
const logText = (entries: readonly Signed[]) =>
  JSON.stringify(entries.map((entry) => ({ bytes: toBase64(entry.bytes), signatures: entry.signatures })))

/**
 * Merges what a node or a file offers into a trust. Offered material never stops a reader: only the trust's OWN
 * content can break a limit of a trust file. Offered material is taken by priority up to the limits (64 records,
 * 64 key logs, 2 MiB of JSON text); the rest is counted as ignored.
 *
 * - Key logs (L1, `mergeLogs`): a copy that continues a trusted log is taken, a copy that differs from it is
 *   ignored, and a person with two offered copies that differ and no trusted copy gets no log. A copy that
 *   `verifyLog` refuses is ignored. `forked` holds the texts for the person. Work: `verifyLog` of each copy, then
 *   (copies) x (entries).
 * - Records (see `offeredRecords`): they go after the records of the trust.
 *
 * The priority, each group in the order of the IDs:
 * 1. each longer copy of a trusted log that `mergeLogs` takes (no new log);
 * 2. each offered record that a merged key log anchors (an anchor item with its ID), or that a held or offered
 *    resolve names in `drop` or `keep`;
 * 3. the log of each new person that the first policy names or that the next policy of a record of group 2
 *    names (choice: also of a change that the trust holds: its new owners are on the path too);
 * 4. each other offered record of the branch;
 * 5. each other new log.
 * An item that makes the text larger than 2 MiB is left out, and the next one is tried. A left-out longer copy
 * leaves the trusted copy. The limits before work stay plain refusals: the caller chose that input.
 * Work after the merge: each anchor item of each merged log once (at most 192 logs of 128 entries with 64 items
 * each), then each offered record and each new person once for each group, with a check against at most 64 taken
 * persons (64 x 192).
 *
 * The answer is a trust whose logs and records are the merged ones: a reader that accepts a release under it
 * trusts them from then on. It does not depend on the order of the offered lists.
 */
async function merged(trust: Trust, offered: Offered): Promise<Merged> {
  if (!isObject(offered)) throw Error('The offered logs and changes are not an object.')
  const offeredLogs: unknown = offered.logs === undefined ? [] : offered.logs
  if (!Array.isArray(offeredLogs)) throw Error('The offered key logs are not a list.')
  if (offeredLogs.length > MAX_OFFERED)
    throw Error(`The list of offered key logs holds more than ${MAX_OFFERED} copies.`)
  const { fresh, ignored, sources } = await offeredRecords(trust, offered.changes)
  type Copy = { state: LogState; entries: readonly Signed[] }
  // `trustFromJson` verified each log of `logs` in order and filed it in `keylogs` in the same order.
  const states = [...trust.keylogs.values()]
  const own = new Map(trust.logs.map((entries, i) => [states[i]!.person, entries] as const))
  const copies: Copy[] = []
  const offeredStates: OfferedLog[] = []
  let logsIgnored = 0
  // Each offered copy in a form that can be read, with the person that its first entry gives. The order of the
  // work must not depend on the order of the input, and the work has a bound (`MAX_OFFERED_ENTRIES`): the copies
  // of a person of the trust come first, then the other persons by their ID, a longer copy before a shorter one.
  type Read = { person: string; entries: Signed[]; source: string; text: string }
  const readable: Read[] = []
  for (const copy of offeredLogs as readonly unknown[]) {
    try {
      if (!isObject(copy) || typeof copy.source !== 'string') throw Error('junk')
      const entries = list(copy.log, MAX_LOG_ENTRIES).map((entry) => signed(entry, LOG_BASE64))
      if (!entries.length) throw Error('junk')
      const person = await recordId('keylog1', entries[0]!.bytes)
      readable.push({ person, entries, source: cleanSource(copy.source), text: JSON.stringify(copy.log) })
    } catch {
      logsIgnored++
    }
  }
  const rank = (item: Read) => (trust.keylogs.has(item.person) ? 0 : 1)
  readable.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.person < b.person ? -1 : a.person > b.person ? 1 : 0) ||
      b.entries.length - a.entries.length ||
      (a.text < b.text ? -1 : a.text > b.text ? 1 : 0) ||
      (a.source < b.source ? -1 : a.source > b.source ? 1 : 0),
  )
  let checked = 0
  const done = new Map<string, LogState | null>()
  for (const item of readable) {
    // The same copy from two sources is checked one time.
    const key = item.person + '\n' + item.text
    let state = done.get(key)
    if (state === undefined) {
      if (checked + item.entries.length > MAX_OFFERED_ENTRIES) {
        logsIgnored++
        continue
      }
      checked += item.entries.length
      const result = await verifyLog(item.entries)
      state = result.status === 'valid' ? result.state : null
      done.set(key, state)
    }
    if (state === null) {
      logsIgnored++
      continue
    }
    copies.push({ state, entries: item.entries })
    offeredStates.push({ state, source: item.source })
  }
  const result = mergeLogs(trust.keylogs, offeredStates)
  const signedOf = (state: LogState): Signed[] => {
    const n = state.entries.length
    const copy = copies.find((c) => c.state.person === state.person && c.state.entries[n - 1]?.id === state.head)!
    return copy.entries.slice(0, n)
  }
  /** The offered copies of a person: the count when the limits leave the log of that person out. */
  const copiesOf = (person: string) => copies.filter((c) => c.state.person === person).length

  // The budget of the JSON text. The trust's own text fits (`trustFromJson` read it): its limits are its own.
  let room = MAX_PROOF - trustToJson(trust).length
  const logs = new Map<string, Signed[]>([...own].map(([person, entries]) => [person, [...entries]]))
  const keylogs = new Map(trust.keylogs)

  // Group 1: a longer copy of a trusted log replaces it, when it fits.
  for (const person of [...trust.keylogs.keys()].toSorted()) {
    const state = result.logs.get(person)!
    if (state.head === trust.keylogs.get(person)!.head) continue
    const entries = signedOf(state)
    const cost = logText(entries).length - logText(own.get(person)!).length
    if (cost > room) {
      logsIgnored += copiesOf(person)
      continue
    }
    room -= cost
    logs.set(person, entries)
    keylogs.set(person, state)
  }

  // Groups 2 and 4: the records. Each item of a JSON list costs its text and one comma.
  const anchored = new Set<string>()
  const anchoredBy = new Map<string, Set<string>>()
  for (const state of result.logs.values())
    for (const item of anchorItems(state)) {
      anchored.add(item.id)
      anchoredBy.set(item.id, (anchoredBy.get(item.id) ?? new Set<string>()).add(state.person))
    }
  const named = new Set<string>()
  const namesOf = (record: PolicyRotation | PolicyResolve | undefined): string[] =>
    record?.kind === 'policy-resolve' && record.project === trust.project && record.branch === trust.branch
      ? [...record.drop, ...(record.keep === null ? [] : [record.keep])]
      : []
  const ownRecords = trust.changes.map(decodeAny)
  const resolves = [...ownRecords, ...[...fresh.values()].map((f) => f.record)]
  for (const record of resolves) for (const id of namesOf(record)) named.add(id)
  const ids = [...fresh.keys()].toSorted()
  // Choice (the decision orders group 2 by ID only): a stranger can anchor junk in their own log or write a junk
  // resolve that names junk, and then 64 junk records with lower IDs push out a change of an owner. So group 2
  // first takes the records on the path: each one that a log of an owner on the path anchors (an owner of the first
  // policy or of the next policy of a held change or of a record of this part), or that a held resolve or a
  // resolve of this part names. Then the other records of group 2. Work: at most 256 rounds of 256 records.
  const pathOwners = new Set(trust.policy.owners)
  for (const record of ownRecords)
    if (record?.kind === 'policy-rotate' && record.project === trust.project && record.branch === trust.branch)
      for (const owner of record.next.owners) pathOwners.add(owner)
  const pathNamed = new Set(ownRecords.flatMap(namesOf))
  const pathIds = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    for (const id of ids) {
      if (pathIds.has(id)) continue
      if (!pathNamed.has(id) && ![...(anchoredBy.get(id) ?? [])].some((person) => pathOwners.has(person))) continue
      pathIds.add(id)
      grew = true
      const record = fresh.get(id)!.record
      if (record.kind === 'policy-rotate') for (const owner of record.next.owners) pathOwners.add(owner)
      for (const name of namesOf(record)) pathNamed.add(name)
    }
  }
  const first = [
    ...ids.filter((id) => pathIds.has(id)),
    ...ids.filter((id) => !pathIds.has(id) && (anchored.has(id) || named.has(id))),
  ]
  const rest = ids.filter((id) => !anchored.has(id) && !named.has(id))
  const added: string[] = []
  // A plain trust takes offered records up to the limit of ONE walk (64), counted over the records of its own
  // place and chain: more records of its chain would stop the walk (step 3), and a record of another place or
  // chain is never counted. The form of a trust file allows 192 records (three walks).
  const ownCount = ownRecords.filter(
    (r) => r && r.project === trust.project && r.branch === trust.branch && r.chain === trust.policy.id,
  ).length
  const takeRecords = (group: readonly string[]) => {
    for (const id of group) {
      const cost = toBase64(fresh.get(id)!.raw).length + 3
      if (
        ownCount + added.length >= MAX_CHANGES ||
        trust.changes.length + added.length >= MAX_TRUST_CHANGES ||
        cost > room
      )
        continue
      room -= cost
      added.push(id)
    }
  }

  // Groups 3 and 5: the logs of new persons.
  const fresher = [...result.logs.keys()].filter((person) => !trust.keylogs.has(person)).toSorted()
  const newPersons: string[] = []
  const takeLogs = (group: readonly string[]) => {
    for (const person of group) {
      if (newPersons.includes(person)) continue
      const entries = signedOf(result.logs.get(person)!)
      const cost = logText(entries).length + 1
      if (logs.size >= MAX_TRUST_LOGS || cost > room) continue
      room -= cost
      newPersons.push(person)
      logs.set(person, entries)
      keylogs.set(person, result.logs.get(person)!)
    }
  }
  takeRecords(first)
  const onPath = new Set(trust.policy.owners)
  const pathRecords = [
    ...trust.changes.map(decodeAny),
    ...first.filter((id) => added.includes(id)).map((id) => fresh.get(id)!.record),
  ]
  for (const record of pathRecords)
    if (record?.kind === 'policy-rotate' && record.project === trust.project && record.branch === trust.branch)
      for (const owner of record.next.owners) onPath.add(owner)
  takeLogs(fresher.filter((person) => onPath.has(person)))
  takeRecords(rest)
  takeLogs(fresher)
  for (const person of fresher) if (!newPersons.includes(person)) logsIgnored += copiesOf(person)

  // The trusted persons first, in the order of the file, then each new person by ID.
  const order = [...trust.keylogs.keys(), ...newPersons.toSorted()]
  const taken = added.toSorted()
  return {
    trust: {
      ...trust,
      logs: order.map((person) => logs.get(person)!),
      keylogs: new Map(order.map((p) => [p, keylogs.get(p)!])),
      changes: [...trust.changes, ...taken.map((id) => fresh.get(id)!.raw)],
    },
    forked: result.forked,
    changesAdded: taken.length,
    changesIgnored: ignored + fresh.size - taken.length,
    logsIgnored,
    sources,
  }
}

/**
 * The trust file with what a node or a file offers merged in (see `merged`), as JSON text, the texts of each fork
 * and the counts of the offered records that it added and ignored and of the offered copies of key logs that it
 * ignored. A caller that holds logs or records from a node or a file calls this before `openRelease`:
 * `openRelease` does not merge, because each log of a trust file is trusted. Offered material never makes it
 * throw; only the form of the trust and the limits before work do (see `merged`).
 */
export async function mergeTrust(
  trustJSON: string,
  offered: Offered,
): Promise<{ trust: string; forked: Forked[]; changesAdded: number; changesIgnored: number; logsIgnored: number }> {
  const trust = await trustFromJson(trustJSON)
  plainOnly(trust)
  const result = await merged(trust, offered)
  return {
    trust: trustToJson(result.trust),
    forked: result.forked,
    changesAdded: result.changesAdded,
    changesIgnored: result.changesIgnored,
    logsIgnored: result.logsIgnored,
  }
}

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
function laterLimits(texts: readonly string[]) {
  if (!Array.isArray(texts)) throw Error('The proofs of the later releases are not a list.')
  if (texts.length > MAX_LATER_PROOFS)
    throw Error(`Give at most ${MAX_LATER_PROOFS} proofs of later releases. This list holds ${texts.length}.`)
  let total = 0
  for (const text of texts as readonly unknown[]) {
    if (typeof text !== 'string') continue
    if (text.length > MAX_PROOF) throw Error('A proof of a later release is larger than 2 MiB.')
    total += text.length
  }
  if (total > MAX_LATER_TOTAL) throw Error('The proofs of the later releases are larger than 32 MiB together.')
}

/** A release after the release under check: its ID and the bytes of its record. */
export type LaterRelease = { id: string; bytes: Uint8Array }

/**
 * The chains from the release `release` (its record bytes) to each kept release among `texts`, the longest one
 * first: each chain in order, the next release first.
 *
 * - `texts` holds proof JSON texts in ANY order. A text that is not a proof of a release of the same project and
 *   branch with a higher sequence is ignored, also a copy.
 * - `kept` holds the IDs that the trusted key logs keep (each `retain` item of each entry).
 *
 * The walk goes back from each kept release by `previous`: each release names one release before it, so a side
 * chain in the list cannot hide the chain of a kept release. A kept release on a chain in the answer already gets
 * no chain of its own. The answer depends only on the set of releases, never on the order of `texts`. It is a
 * hint: `verifyRelease` checks each chain again by hashes.
 *
 * Limits, checked before any work: at most MAX_LATER_PROOFS texts, MAX_PROOF characters for one, MAX_LATER_TOTAL
 * together. More than MAX_LATER_CHAINS chains is refused. Work: one parse, decode and hash for each text, then
 * each release once on the way back (a memo).
 */
export async function keptChains(
  release: Uint8Array,
  texts: readonly string[],
  kept: Iterable<string>,
): Promise<LaterRelease[][]> {
  laterLimits(texts)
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
  for (const text of texts) {
    try {
      const raw = bytes(fields(read(text, 'proof'), ['bytes', 'signatures']).bytes, PROOF_BASE64)
      const link = linkFields(raw)
      if (!link || link.project !== start.project || link.branch !== start.branch || link.sequence <= start.sequence)
        continue
      const id = await recordId('stmt1', raw)
      if (!byId.has(id)) byId.set(id, { id, bytes: raw, ...link })
    } catch {
      // Not a proof of a release: the list can hold other files.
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

/** The IDs that the trusted key logs keep: each `retain` item of each entry. */
function keptIds(logs: ReadonlyMap<string, LogState>): Set<string> {
  const kept = new Set<string>()
  for (const log of logs.values()) for (const item of log.entries) for (const id of item.entry.retain) kept.add(id)
  return kept
}

/** True when a later entry of the key log of a signer removed the key of a signature. */
function removedKey(signatures: readonly ReleaseSignature[], logs: ReadonlyMap<string, LogState>): boolean {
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
 * The one rule for the proofs of later releases (step 4 of `openRelease` in docs/packages/protocol/policy-change.md):
 * which check of a release gives the answer. `check` runs `verifyRelease` on the release, with the record bytes of a
 * chain of later releases or with none.
 *
 * - With no `later`, or when no later entry of a key log removed a key of a signature, the plain check runs alone:
 *   a later release cannot change the answer then.
 * - Else each chain of `keptChains` to a release that a trusted key log keeps is a separate check, in that order,
 *   and the first one that verifies gives the answer. When none verifies, the first chain gives the answer. Only
 *   with no chain the plain check gives it. A later release can also take an approval away (one device key counts
 *   for one person), so a plain check that verifies never replaces the answer of a chain.
 *
 * `chain` is the chain of the answer (undefined for the plain check). The limits of `keptChains` throw.
 */
export async function checkWithLater(
  release: Uint8Array,
  signatures: readonly ReleaseSignature[],
  logs: ReadonlyMap<string, LogState>,
  later: readonly string[] | undefined,
  check: (chain?: readonly LaterRelease[]) => Promise<ReleaseCheck>,
): Promise<{ answer: ReleaseCheck; chain?: readonly LaterRelease[] }> {
  if (later !== undefined && removedKey(signatures, logs)) {
    let first: { answer: ReleaseCheck; chain: readonly LaterRelease[] } | undefined
    for (const chain of await keptChains(release, later, keptIds(logs))) {
      const answer = await check(chain)
      if (answer.status === 'verified') return { answer, chain }
      first ??= { answer, chain }
    }
    if (first) return first
  }
  return { answer: await check() }
}

/**
 * The walk of a trust (`followPolicy`) with its own checkpoint. `chosenHere` holds the IDs of `follow` that the
 * person of this computer chose: each other pick of the trust is one that the trust file chooses (the walk,
 * policy-change.md).
 */
function walkOf(trust: Trust, chosenHere: readonly string[] = []): Promise<Walk> {
  const here = new Set(Array.isArray(chosenHere) ? chosenHere : [])
  return followPolicy({
    first: trust.policy,
    records: trust.changes,
    logs: trust.keylogs,
    project: trust.project,
    branch: trust.branch,
    follow: trust.follow,
    trustFollow: trust.follow.filter((id) => !here.has(id)),
    checkpoint: plainCheckpoint(trust.checkpoint) ?? null,
  })
}

/** What `acceptedTrust` reads of an answer: copies made by `openRelease`, never the fields of the answer. */
type Bound = { trust: string; project: string; branch: string; checkpoint: Checkpoint }
const opened = new WeakMap<object, Bound>()

/**
 * Opens a release with the trust of the reader (policy-change.md, `openRelease`).
 *
 * The reader supplies the first policy, the logs, the changes of owners and its choices separately. The package
 * cannot choose them. Each log of the trust file is trusted: a caller that holds offered logs merges them first
 * (`mergeTrust`). The walk from the first policy (`followPolicy`) gives the steps; an answer of the walk that is
 * not `valid` throws '<status> — <reason>'. Then `verifyRelease` checks the release against the steps.
 *
 * `options.later` holds the proof JSON texts of later releases of the branch, in ANY order (see `keptChains`). A
 * device removal that keeps one of them also keeps this release. `checkWithLater` decides which check gives the
 * answer. With no `later` a removed device keeps only the releases that the removing entry lists itself.
 *
 * `options.chosenHere` holds the IDs of `follow` that the person of this computer chose. The warning of each
 * other pick of the trust says 'because your trust file chooses it.' (the walk). A page gives none.
 *
 * Each field of the answer comes from verified data: the signed bytes that `verifyRelease` accepted and the steps
 * of the walk. `steps` holds the steps from the first policy to the step of the release; `need` holds the needs
 * of the walk when it has changes that it cannot check yet (else []).
 */
export async function openRelease(
  data: Uint8Array<ArrayBuffer>,
  proofJSON: string,
  trustJSON: string,
  pin?: string,
  options?: { later?: readonly string[]; chosenHere?: readonly string[] },
) {
  const proof = fields(read(proofJSON, 'proof'), ['bytes', 'signatures'])
  const trust = await trustFromJson(trustJSON)
  // A trust under a root never reaches the plain reader: no signature and no record is read.
  plainOnly(trust)
  const { project, branch, policy } = trust
  const checkpoint = plainCheckpoint(trust.checkpoint)
  const record = bytes(proof.bytes, PROOF_BASE64)
  const signatures = list(proof.signatures, MAX_RELEASE_SIGNATURES).map(readSignature)
  const later = options?.later
  if (later !== undefined) laterLimits(later)
  const walk = await walkOf(trust, options?.chosenHere)
  if (walk.status !== 'valid') throw Error(walk.status + ' — ' + walk.reason)
  const check = (chain?: readonly LaterRelease[]) =>
    verifyRelease(record, signatures, {
      steps: walk.steps,
      logs: trust.keylogs,
      checkpoint,
      expected: { project, branch },
      pending: walk.pending,
      candidates: walk.candidates,
      records: trust.changes,
      ...(chain === undefined ? {} : { later: chain.map((item) => item.bytes) }),
    })
  const release = (await checkWithLater(record, signatures, trust.keylogs, later, check)).answer
  if (
    release.status !== 'verified' ||
    !release.manifest ||
    !release.id ||
    !release.policy ||
    release.rotation === undefined
  )
    throw Error(release.status + ' — ' + (release.reason ?? 'Incomplete proof.'))
  const claim = decodeRecord(record) as unknown as Release
  if (release.freshness === 'rollback' || release.freshness === 'conflict')
    throw Error('Release ' + release.freshness + '. Keep the last accepted release.')
  if (release.freshness === 'fork')
    throw Error(
      'Release fork. The release is not the next one after the release that you accepted: it follows another release. Keep the last accepted release.',
    )
  // `jump`: the release skips releases. The command-line tool reads this exact text and asks for the releases between.
  if (checkpoint && !ACCEPTED.includes(release.freshness)) throw Error('Missing chain from the last accepted release.')
  if (pin !== undefined && pin !== release.manifest) throw Error('Expected digest differs from the signed selection.')
  const item = await unpack(data, release.manifest)
  const rotation = release.rotation
  const at = walk.steps.findIndex((step) => step.rotation === rotation)
  const answer = {
    item,
    ideas: await readIdeas(item.files),
    // The fields of the claim come from the bytes that `verifyRelease` accepted, never from a text beside them.
    release: {
      ...release,
      id: release.id,
      previous: claim.previous,
      sequence: claim.sequence,
      commit: claim.commit,
      ...(claim.policyVersion === undefined ? {} : { policyVersion: claim.policyVersion }),
      ...(claim.policyRotation === undefined ? {} : { policyRotation: claim.policyRotation }),
      ...(claim.sourceTree === undefined ? {} : { sourceTree: claim.sourceTree }),
      ...(claim.resolves === undefined ? {} : { resolves: [claim.resolves[0], claim.resolves[1]] as const }),
    },
    project,
    branch,
    /** The ID of the first policy of the trust: the walk starts there. */
    first: policy.id,
    /** The policy of the step of the release, and the change of owners that made it (null: the first policy). */
    policy: release.policy,
    rotation,
    warnings: release.warnings ?? [],
    /** The steps of the walk from the first policy to the step of the release. */
    steps: walk.steps.slice(0, at + 1),
    /** The needs of the walk when it holds changes or key logs that it cannot check yet. */
    need: walk.pending.length || walk.candidates.length ? [...(release.need ?? walk.pending)] : ([] as Need[]),
  }
  opened.set(answer, {
    trust: trustJSON,
    project,
    branch,
    checkpoint: { id: release.id, sequence: claim.sequence, rotation, segment: null },
  })
  return answer
}

/** The answer of `openRelease`. */
export type OpenedRelease = Awaited<ReturnType<typeof openRelease>>

/**
 * The NEXT trust file of a reader that accepts a release: the same project, branch, first policy, logs, changes
 * and follow, with the checkpoint `{ id, sequence, rotation, segment: null }` of the release. A browser and a tool
 * use this one function, so that none of them writes a checkpoint by hand.
 *
 * The checkpoint comes from the VERIFIED answer that `openRelease` made with this exact trust text, never from
 * the text of the release or of the old trust. It refuses an answer that `openRelease` did not make (also a copy
 * of one), an answer for another trust text, project or branch. The checkpoint only moves forward by the one
 * guard `checkpointMoves` that `writeCheckpoint` of the command-line tool also uses: a lower sequence is refused;
 * the same sequence with any other key is refused (a conflict); the same checkpoint keeps the file; a move from a
 * change of owners back to the first policy is refused.
 */
export async function acceptedTrust(trustJSON: string, answer: OpenedRelease): Promise<string> {
  const bound = typeof answer === 'object' && answer !== null ? opened.get(answer) : undefined
  if (!bound) throw Error('This answer does not come from openRelease. Open the release again.')
  if (bound.trust !== trustJSON) throw Error('The answer is for another trust file. Open the release with this one.')
  // `openRelease` made the answer with this exact text, so the trust has no root.
  const trust = await trustFromJson(trustJSON)
  if (bound.project !== trust.project || bound.branch !== trust.branch)
    throw Error('This release belongs to another project or branch.')
  const next = bound.checkpoint
  // The one guard of a checkpoint (`checkpointMoves`), as the command-line tool uses it.
  const refusal = checkpointMoves(trust.checkpoint ?? null, next)
  if (refusal !== null) throw Error(refusal)
  return trustToJson({ ...trust, checkpoint: { ...next } })
}

/** A change of owners as a page shows it. Each field comes from a record that the walk found valid. */
export type ChangeView = {
  kind: 'change'
  id: string
  version: number
  /** The ID of the next policy, its owners and its threshold. */
  policy: string
  owners: string[]
  threshold: number
  requiredSuites?: string[]
  /** The new owners who joined the change. */
  joined: string[]
  /** The cut for this branch: the last release under the policy before, and the first under the next one. */
  cut: Cut
  /** The scope chains that go on after the change, as the record names them. `[]` when none. */
  carryDelegations: Carry[]
  /** The head signers of the next policy. Absent when the next policy names none. */
  headSigners?: HeadSigners
  /** The owners of the policy before whose approval counts (check 11 of `checkRotation`). */
  approvedBy: string[]
  /** Where the record comes from: 'trust' for a record of the trust itself, and the source of each offered copy. */
  sources: string[]
}

/** A resolve record as a page shows it. */
export type ResolveView = {
  kind: 'resolve'
  id: string
  version: number
  keep: string | null
  drop: string[]
  /** The owners of the policy before who anchored it with its slot (step 4a of `checkResolve`). */
  approvedBy: string[]
  /** Where the record comes from: 'trust' for a record of the trust itself, and the source of each offered copy. */
  sources: string[]
}

/** A rival of a conflict, or of a choice of `follow`: `chosen` when `follow` picks it. */
export type RivalView = (ChangeView | ResolveView) & { chosen: boolean }

export type TrustReading = {
  project: string
  branch: string
  /** The ID of the first policy: the walk starts there. */
  first: string
  /** The first policy. */
  policy: OwnerPolicy
  /** The answer of the walk (`followPolicy`) with the checkpoint of the trust. */
  walk: Walk
  /** With a `valid` walk: the change of each step after the first, in order. */
  changes: ChangeView[]
  /** At a `conflict`: each rival. With a `valid` walk: each rival of a version where `follow` picked one. */
  rivals: RivalView[]
  /** The texts of the copies of key logs that differ (`mergeLogs`), when the caller gave offered copies. */
  forked: Forked[]
  /** The number of offered records that the trust took, and the number that it ignored (see `mergeTrust`). */
  changesAdded: number
  changesIgnored: number
  /** The number of offered copies of key logs that the trust did not take (see `mergeTrust`). */
  logsIgnored: number
  /**
   * With a `valid` walk: the checkpoint of the trust sits at or past the cut of the next step (row 7 of
   * `verifyRelease`). Each release check then fails; the person goes back with `reset`. Else null.
   */
  stale: StaleCheckpoint | null
  /** The trust that was walked, as JSON text: with the offered copies merged in. */
  trust: string
}

/** The follow warning of the walk: the rivals of one version and the pick. */
const FOLLOW =
  /^\d+ changes of owners have version (\d+): (stmt1:[0-9a-f]{64}(?:, stmt1:[0-9a-f]{64})*)\. You follow (stmt1:[0-9a-f]{64}) because/

/**
 * Reads a trust and gives its WALK as data, without a release: a page shows the path of the owners, a conflict,
 * the choices and the needs, and never reads the JSON of a trust itself.
 *
 * - `options.first`: the ID of the first policy that the caller got from a separate, trusted place. A trust that
 *   starts at another first policy is refused before the walk.
 * - `options.offered`: copies of key logs and records of changes of owners from a node or a file. They are merged
 *   first (`mergeTrust`); `forked` holds the texts, `changesAdded` and `changesIgnored` the counts of the records,
 *   `logsIgnored` the count of the copies of key logs, and `trust` the merged trust for `openRelease`. Offered
 *   material never makes it throw.
 * - `options.chosenHere`: as for `openRelease`.
 *
 * It throws only for a trust that does not have the form (and for another first policy): a conflict, a need or
 * an invalid record is an answer of the walk. Each view comes from a record that the walk found valid, and its
 * approvals from the trusted logs. Work: one walk, then for each step and rival one check of its approvals.
 */
export async function readTrust(
  trustJSON: string,
  options: { first?: string; offered?: Offered; chosenHere?: readonly string[] } = {},
): Promise<TrustReading> {
  let trust = await trustFromJson(trustJSON)
  plainOnly(trust)
  if (options.first !== undefined && trust.policy.id !== options.first)
    throw Error(
      `The trust file starts at the first policy ${trust.policy.id}. You expect the first policy ${options.first}.`,
    )
  let forked: Forked[] = []
  let changesAdded = 0
  let changesIgnored = 0
  let logsIgnored = 0
  let offeredSources = new Map<string, Set<string>>()
  const own = new Set<string>()
  for (const raw of trust.changes) own.add(await recordId('stmt1', raw))
  if (options.offered !== undefined)
    ({
      trust,
      forked,
      changesAdded,
      changesIgnored,
      logsIgnored,
      sources: offeredSources,
    } = await merged(trust, options.offered))
  const sourcesOf = (id: string) =>
    [...new Set([...(own.has(id) ? ['trust'] : []), ...(offeredSources.get(id) ?? [])])].toSorted()
  const walk = await walkOf(trust, options.chosenHere)
  const { project, branch } = trust
  // The held records of this branch and chain, decoded: the walk ignores the others in the same way (step 2 of the
  // walk), before it counts them.
  const held = new Map<string, { bytes: Uint8Array; record: PolicyRotation | PolicyResolve }>()
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  for (const raw of trust.changes) {
    let record: PolicyRotation | PolicyResolve
    try {
      record = decodeRotation(raw)
    } catch {
      try {
        record = decodeResolve(raw)
      } catch {
        continue
      }
    }
    // A record of another chain is not held, so it is never in a view and never counts for an approval.
    if (record.project !== project || record.branch !== branch || record.chain !== trust.policy.id) continue
    const id = await recordId('stmt1', raw)
    held.set(id, { bytes: raw, record })
    if (record.kind === 'policy-rotate') changes.set(id, record)
    else resolves.set(id, record)
  }
  const context = (before: Step) => ({ project, branch, before, logs: trust.keylogs, changes, resolves })
  const view = async (id: string, before: Step): Promise<ChangeView | ResolveView> => {
    const { bytes: raw, record } = held.get(id)!
    const approved = await approvedBy(raw, context(before))
    if (record.kind === 'policy-resolve')
      return {
        kind: 'resolve',
        id,
        version: record.version,
        keep: record.keep,
        drop: [...record.drop],
        approvedBy: approved,
        sources: sourcesOf(id),
      }
    return {
      kind: 'change',
      id,
      version: record.version,
      policy: await policyId(record.next),
      owners: [...record.next.owners],
      threshold: record.next.threshold,
      ...(record.next.requiredSuites ? { requiredSuites: [...record.next.requiredSuites] } : {}),
      joined: [...new Set(record.joins.map((join) => join.person))],
      cut: { effectiveAfter: record.effectiveAfter, from: record.from },
      carryDelegations: record.carryDelegations.map((item) => ({ ...item })),
      ...(record.next.headSigners
        ? {
            headSigners: {
              owners: [...record.next.headSigners.owners],
              threshold: record.next.headSigners.threshold,
            },
          }
        : {}),
      approvedBy: approved,
      sources: sourcesOf(id),
    }
  }
  const out: ChangeView[] = []
  const rivals: RivalView[] = []
  if (walk.status === 'valid') {
    for (let i = 1; i < walk.steps.length; i++)
      out.push((await view(walk.steps[i]!.rotation!, walk.steps[i - 1]!)) as ChangeView)
    for (const step of walk.steps)
      for (const warning of step.warnings) {
        const match = FOLLOW.exec(warning)
        if (!match) continue
        const version = Number(match[1])
        for (const id of match[2]!.split(', '))
          if (held.has(id)) rivals.push({ ...(await view(id, walk.steps[version - 2]!)), chosen: id === match[3] })
      }
  } else if (walk.status === 'conflict') {
    const before = await stepBefore(walk.ids, walk.version, trust.policy, held)
    if (before) for (const id of walk.ids) rivals.push({ ...(await view(id, before)), chosen: false })
  }
  return {
    project,
    branch,
    first: trust.policy.id,
    policy: trust.policy,
    walk,
    changes: out,
    rivals,
    forked,
    changesAdded,
    changesIgnored,
    logsIgnored,
    stale: walk.status === 'valid' ? (staleCheckpoint(walk.steps, plainCheckpoint(trust.checkpoint)) ?? null) : null,
    trust: options.offered === undefined ? trustJSON : trustToJson(trust),
  }
}

/** The step that a valid change makes (with no warnings: an approval does not read them). */
async function stepOf(id: string, change: PolicyRotation): Promise<Step> {
  return {
    version: change.version,
    policy: { id: await policyId(change.next), ...change.next },
    rotation: id,
    cut: { effectiveAfter: change.effectiveAfter, from: change.from },
    warnings: [],
  }
}

/**
 * The step before a conflict at `version`: the walk gives no steps with a conflict. Each rival is valid against
 * that step, so a rival change names it (its `previousRotation`, a change on the walk) and a rival resolve names
 * its policy (`previousPolicy`). Approvals read only the version, the policy and the rotation of this step.
 */
async function stepBefore(
  ids: readonly string[],
  version: number,
  first: OwnerPolicy,
  held: ReadonlyMap<string, { record: PolicyRotation | PolicyResolve }>,
): Promise<Step | undefined> {
  const firstStep: Step = { version: 1, policy: first, rotation: null, cut: null, warnings: [] }
  for (const id of ids) {
    const record = held.get(id)?.record
    if (record?.kind !== 'policy-rotate') continue
    if (record.previousRotation === null) return firstStep
    const before = held.get(record.previousRotation)?.record
    if (before?.kind === 'policy-rotate') return stepOf(record.previousRotation, before)
  }
  // Only resolves: find the policy that they name. One ID is one content, so any change with it gives it.
  const resolve = ids.map((id) => held.get(id)?.record).find((r) => r?.kind === 'policy-resolve')
  if (!resolve) return undefined
  if (resolve.previousPolicy === first.id) return firstStep
  for (const [id, { record }] of held)
    if (
      record.kind === 'policy-rotate' &&
      record.version === version - 1 &&
      (await policyId(record.next)) === resolve.previousPolicy
    )
      return stepOf(id, record)
  return undefined
}
