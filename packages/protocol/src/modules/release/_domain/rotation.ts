import {
  hasGuardianHistory,
  isDeviceAttested,
  keyLine,
  MAX_ANCHORS,
  MAX_LOG_ENTRIES,
  type LogState,
} from '../../identity/_domain/keylog.ts'
import {
  readPublicKey,
  signatureForm,
  verifySignature,
  XPSCAPES_APPLICATION,
  type Result,
} from '../../identity/_domain/sshsig.ts'
import { decodeRecord, encodeRecord, hex, recordId, type Value } from './record.ts'
import { policyId, policyProblem, policyStep, type PolicyContent } from './policy.ts'
import type { OwnerPolicy } from './release.ts'
import { roleOf } from './role.ts'
import { sharedKeys, sharedText } from './shared.ts'

/**
 * A project changes its owners.
 *
 * - A change of owners (`policy-rotate`) is for one branch. It names the policy before it, the next policy and a
 *   cut: the last release under the policy before (`effectiveAfter`) and the sequence of the first release under
 *   the next policy (`from`). Each new owner joins it: a signature of the join bytes with a device of each suite.
 *   Each branch has its own changes. It also names the scope chains that go on (`carryDelegations`).
 * - Each approving owner of the policy before ANCHORS the ID of the record and its SLOT in an entry of their key
 *   log. Only the rotation key of the person signs such an entry, so a thief of a device cannot approve.
 * - The first approval of an owner in a slot counts, read from the log alone (L2). So an owner cannot make a
 *   second rival count, and a rival that the reader does not hold changes nothing.
 * - A resolve record (`policy-resolve`) decides one version of one branch: it keeps one change or drops changes.
 *   It needs the owners of the policy before, of the kept change and of each valid change that it excludes.
 * - Each reader walks from the first policy (`followPolicy`). Two valid changes or resolves at one version stop the
 *   walk (`conflict`), until one resolve decides or the person of the reader chooses one (`follow`, L3).
 *
 * All functions here are pure: no clock, no I/O. The caller verifies each key log and merges the copies first.
 */

/** The SSHSIG namespace of a join. Only the joins are signed: the owners before approve by anchors. */
export const ROTATION_NAMESPACE = 'xpscapes-policy-rotate@1'
export const MAX_ROTATION_BYTES = 65_536
export const MAX_RESOLVE_BYTES = 65_536
/** A change holds at most this number of joins. */
export const MAX_JOINS = 64
/** The key and the signature of a join are each at most this number of characters. */
export const MAX_JOIN_TEXT = 32_768
/** The highest version of a policy. */
export const MAX_VERSION = 65_536
/** A resolve drops at most this number of changes. */
export const MAX_DROP = 16
/** A walk takes at most this number of changes and resolves for one branch, after it ignores the junk. */
export const MAX_CHANGES = 64
/** A change carries at most this number of scope chains (`carryDelegations`). */
export const MAX_CARRY = 64
/** A list `follow` holds at most this number of IDs. */
export const MAX_FOLLOW = 16
/**
 * A walk reads at most this number of records, junk included, before it decodes one. A junk record of 64 KiB
 * costs the decoder up to about 10 ms, so the limit keeps a walk to a few seconds: 4 x MAX_CHANGES.
 */
export const MAX_RECORDS = 256

export type Cut = { effectiveAfter: string | null; from: number }

/**
 * One scope chain that goes on after a change of owners of a root place: the role project and the branch of the
 * scope, and the last grant or revoke of the chain (`tip`). The reader of scopes uses this list; the walk of
 * owners only checks its form.
 */
export type Carry = { project: string; branch: string; tip: string }

/** A new owner takes part: a device of the head `keylog` signed the join bytes. */
export type Join = { person: string; keylog: string; key: string; signature: string }

export type PolicyRotation = {
  v: 1
  kind: 'policy-rotate'
  project: string
  branch: string
  /** The last release of the branch under the policy before, or null when no release exists. */
  effectiveAfter: string | null
  /** The sequence of the first release under the next policy. */
  from: number
  /** The ID of the first policy of the project. */
  chain: string
  version: number
  previousRotation: string | null
  previousPolicy: string
  next: PolicyContent
  joins: Join[]
  /** The scope chains that go on: sorted by project, then branch, as UTF-8 bytes. `[]` when none. */
  carryDelegations: Carry[]
}

export type PolicyResolve = {
  v: 1
  kind: 'policy-resolve'
  project: string
  branch: string
  chain: string
  version: number
  previousPolicy: string
  keep: string | null
  drop: string[]
}

/** What a reader must get before it can give an answer. */
export type Need =
  | { kind: 'keylog'; person: string; after?: string }
  | { kind: 'change'; version: number }
  | { kind: 'record'; id: string }

/** One policy of the walk. `cut: null` (the first step) counts as `{ effectiveAfter: null, from: 0 }`. */
export type Step = {
  version: number
  policy: OwnerPolicy
  rotation: string | null
  cut: Cut | null
  warnings: string[]
}

/**
 * The last release that a reader accepted for a branch, and the change of owners of its policy. The checkpoint has
 * one form everywhere (`ScopeCheckpoint` of the scope module): the plain reader takes only `segment: null`.
 */
export type Checkpoint = { id: string; sequence: number; rotation: string | null; segment: null }

export type Candidate = { id: string; version: number; from: number }

type CannotVerify = { status: 'cannot-verify'; reason: string; need: Need[] }
type Invalid = { status: 'invalid'; reason: string }

export type RotationCheck = { status: 'valid'; id: string; record: PolicyRotation; step: Step } | Invalid | CannotVerify

export type ResolveCheck =
  | { status: 'valid'; id: string; version: number; keep: string | null; drop: string[] }
  | Invalid
  | CannotVerify

export type Walk =
  | { status: 'valid'; steps: Step[]; pending: Need[]; candidates: Candidate[] }
  | { status: 'conflict'; version: number; ids: string[]; reason: string }
  | { status: 'cannot-verify'; reason: string; need: Need[]; reset?: Checkpoint | null }
  | Invalid

const STATEMENT = /^stmt1:[0-9a-f]{64}$/
const POLICY = /^policy1:[0-9a-f]{64}$/
const PERSON = /^keylog1:[0-9a-f]{64}$/

const ROTATION_FORM = 'The record does not have the fields of a change of owners.'
const RESOLVE_FORM = 'The record does not have the fields of a resolve record.'

const statement = (value: unknown): value is string => typeof value === 'string' && STATEMENT.test(value)
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The `name()` rule of `release.ts`: 1 to 512 characters and no control character. */
function name(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > 512) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
  }
  return true
}

const utf8 = new TextEncoder()
/** -1, 0 or 1: the order of two texts by their UTF-8 bytes (the order of the canonical form). */
function compare(a: string, b: string): number {
  if (a === b) return 0
  const x = utf8.encode(a)
  const y = utf8.encode(b)
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1
  return x.length < y.length ? -1 : 1
}
/** Strictly ascending by UTF-8 bytes, so also distinct. */
const ascending = (list: readonly string[]) => list.every((x, i) => i === 0 || compare(list[i - 1]!, x) < 0)
const sorted = (list: Iterable<string>) => [...list].toSorted(compare)

function keyForm(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_JOIN_TEXT) return false
  try {
    return keyLine(value) === value
  } catch {
    return false
  }
}

function joinsForm(value: unknown): value is Join[] {
  if (!Array.isArray(value) || value.length > MAX_JOINS) return false
  const heads = new Map<string, string>()
  for (let i = 0; i < value.length; i++) {
    const join: unknown = value[i]
    if (!record(join) || Object.keys(join).length !== 4) return false
    const { person, keylog, key, signature } = join
    if (typeof person !== 'string' || !PERSON.test(person) || typeof keylog !== 'string' || !PERSON.test(keylog))
      return false
    if (!keyForm(key) || typeof signature !== 'string' || signature.length > MAX_JOIN_TEXT || !signatureForm(signature))
      return false
    // All joins of one person name one head of their log.
    if ((heads.get(person) ?? keylog) !== keylog) return false
    heads.set(person, keylog)
    if (i > 0) {
      const before = value[i - 1] as Join
      const order = compare(before.person, person) || compare(before.key, key)
      if (order >= 0) return false
    }
  }
  return true
}

/**
 * The form of `carryDelegations`: 0 to 64 items of exactly `{ project, branch, tip }`. The project is a role
 * project (`roleOf`), the branch has the name rule of a release and the tip is a statement ID. The items are
 * strictly ascending by project, then by branch, as UTF-8 bytes, so each place is in the list one time.
 */
function carryForm(value: unknown): value is Carry[] {
  if (!Array.isArray(value) || value.length > MAX_CARRY) return false
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i]
    if (!record(item) || Object.keys(item).length !== 3) return false
    const { project, branch, tip } = item
    if (typeof project !== 'string' || roleOf(project) === null || !name(branch) || !statement(tip)) return false
    if (i > 0) {
      const before = value[i - 1] as Carry
      const order = compare(before.project, project) || compare(before.branch, branch)
      if (order >= 0) return false
    }
  }
  return true
}

/** Reads the record bytes, or nothing when they are not canonical: the size check comes before. */
function canonical(bytes: Uint8Array): unknown {
  try {
    return decodeRecord(bytes)
  } catch {
    return undefined
  }
}

/** The fields of a change: exactly 13. It throws the reason of the refusal. */
function rotationFields(r: unknown): PolicyRotation {
  if (
    !record(r) ||
    Object.keys(r).length !== 13 ||
    r.v !== 1 ||
    r.kind !== 'policy-rotate' ||
    !name(r.project) ||
    !name(r.branch) ||
    (r.effectiveAfter !== null && !statement(r.effectiveAfter)) ||
    !Number.isSafeInteger(r.from) ||
    (r.from as number) < 0 ||
    (r.effectiveAfter === null) !== (r.from === 0) ||
    typeof r.chain !== 'string' ||
    !POLICY.test(r.chain) ||
    !Number.isSafeInteger(r.version) ||
    (r.version as number) < 2 ||
    (r.version as number) > MAX_VERSION ||
    (r.previousRotation !== null && !statement(r.previousRotation)) ||
    (r.previousRotation === null) !== (r.version === 2) ||
    typeof r.previousPolicy !== 'string' ||
    !POLICY.test(r.previousPolicy) ||
    (r.previousPolicy === r.chain) !== (r.version === 2) ||
    !record(r.next) ||
    !joinsForm(r.joins) ||
    !carryForm(r.carryDelegations)
  )
    throw new Error(ROTATION_FORM)
  const problem = policyProblem(r.next)
  if (problem !== undefined) throw new Error('The next policy is not valid. ' + problem)
  if (r.next.version !== r.version || r.next.chain !== r.chain) throw new Error(ROTATION_FORM)
  return r as unknown as PolicyRotation
}

/** The fields of a resolve: exactly 9. It throws the reason of the refusal. */
function resolveFields(r: unknown): PolicyResolve {
  if (
    !record(r) ||
    Object.keys(r).length !== 9 ||
    r.v !== 1 ||
    r.kind !== 'policy-resolve' ||
    !name(r.project) ||
    !name(r.branch) ||
    typeof r.chain !== 'string' ||
    !POLICY.test(r.chain) ||
    !Number.isSafeInteger(r.version) ||
    (r.version as number) < 2 ||
    typeof r.previousPolicy !== 'string' ||
    !POLICY.test(r.previousPolicy) ||
    (r.keep !== null && !statement(r.keep)) ||
    !Array.isArray(r.drop) ||
    r.drop.length < 1 ||
    r.drop.length > MAX_DROP
  )
    throw new Error(RESOLVE_FORM)
  const drop = r.drop as unknown[]
  for (let i = 0; i < drop.length; i++) if (!statement(drop[i])) throw new Error(RESOLVE_FORM)
  if (!ascending(drop as string[]) || (r.keep !== null && drop.includes(r.keep))) throw new Error(RESOLVE_FORM)
  return r as unknown as PolicyResolve
}

/**
 * Reads a change of owners. It checks the size first, then the canonical bytes, then each field. A change has
 * exactly 13 fields. It throws with the reason of the refusal.
 */
export function decodeRotation(bytes: Uint8Array): PolicyRotation {
  if (!(bytes instanceof Uint8Array)) throw new Error(ROTATION_FORM)
  if (bytes.byteLength > MAX_ROTATION_BYTES) throw new Error('The change of owners is too large.')
  const r = canonical(bytes)
  if (r === undefined) throw new Error(ROTATION_FORM)
  return rotationFields(r)
}

/** Reads a resolve record: size first, then the canonical bytes, then exactly 9 fields. It throws the reason. */
export function decodeResolve(bytes: Uint8Array): PolicyResolve {
  if (!(bytes instanceof Uint8Array)) throw new Error(RESOLVE_FORM)
  if (bytes.byteLength > MAX_RESOLVE_BYTES) throw new Error('The resolve record is too large.')
  const r = canonical(bytes)
  if (r === undefined) throw new Error(RESOLVE_FORM)
  return resolveFields(r)
}

/** The bytes of a change. A writer decodes them again to check the form. */
export function encodeRotation(change: PolicyRotation): Uint8Array {
  return encodeRecord(change as unknown as Value)
}

export function encodeResolve(resolve: PolicyResolve): Uint8Array {
  return encodeRecord(resolve as unknown as Value)
}

/**
 * The bytes that each new owner signs: the change with `joins: []`. They are also the bytes of the proposal, and
 * for a change with no new owner the bytes of the final record.
 */
export function joinBytes(change: PolicyRotation): Uint8Array {
  return encodeRecord({ ...change, joins: [] } as unknown as Value)
}

/** `slot1:` and the hex SHA-256 of `{ kind, project, branch, chain, version, after }`. */
async function slotHash(
  kind: string,
  project: string,
  branch: string,
  chain: string,
  version: number,
  after: string | null,
) {
  return 'slot1:' + (await hex('SHA-256', encodeRecord({ kind, project, branch, chain, version, after })))
}

/**
 * The slot of a record: the place that it takes. A change gives its branch, its chain and the change before it; a
 * resolve gives its branch, its chain and the policy before it. An anchor item counts for a record only with this
 * slot, so every reader sees from the log alone which approval an owner made first for one place of one branch.
 * The chain is in the slot, so two chains of one branch (two first policies) never share a slot: an approval in
 * one chain never uses up an approval in the other.
 */
export function slotOf(change: PolicyRotation | PolicyResolve): Promise<string> {
  return change.kind === 'policy-rotate'
    ? slotHash(change.kind, change.project, change.branch, change.chain, change.version, change.previousRotation)
    : slotHash(change.kind, change.project, change.branch, change.chain, change.version, change.previousPolicy)
}

const chainOf = (step: Step) => step.policy.chain ?? step.policy.id
const cutOf = (step: Step): Cut => step.cut ?? { effectiveAfter: null, from: 0 }
const invalid = (reason: string): Invalid => ({ status: 'invalid', reason })
const cannot = (reason: string, need: Need[]): CannotVerify => ({ status: 'cannot-verify', reason, need })

/** The key of a need, for a list with no duplicate in one order. */
const needKey = (need: Need) =>
  need.kind === 'keylog'
    ? `keylog ${need.person} ${need.after ?? ''}`
    : need.kind === 'record'
      ? `record ${need.id}`
      : `change ${need.version}`
function needs(list: readonly Need[]): Need[] {
  const byKey = new Map(list.map((need) => [needKey(need), need]))
  return sorted(byKey.keys()).map((key) => byKey.get(key)!)
}

/** Each anchor item of one log, by ID and by slot. Items of one slot are in log order, then by ID. */
type AnchorIndex = {
  byId: Map<string, { at: number; slot: string }>
  bySlot: Map<string, { at: number; id: string }[]>
}

/**
 * `full`: the rule L2 with its exception (a valid resolve between the two approvals excuses the first one).
 * `plain`: L2 without the exception. `checkResolve` applies `plain` when it decides an exception: one level, no
 * recursion.
 */
type Level = 'full' | 'plain'

/** The joins of one new owner: the suites that it needs, its good joins, and a reason for each unsupported suite. */
type Ready = {
  status: 'ready'
  suites: string[]
  /** `key`: the key line, the form in which the rule one device key, one person compares keys. */
  good: { key: string; suite: string }[]
  unchecked: Map<string, string>
}
type OwnerJoin = Ready | CannotVerify

/**
 * The work of one check or one walk, done once. The logs and the held records do not change during a walk, and a
 * step is known by its rotation (each change gives one step), so a key of an ID and a rotation is exact.
 */
class Session {
  readonly project: string
  readonly branch: string
  readonly logs: ReadonlyMap<string, LogState>
  readonly changes: ReadonlyMap<string, PolicyRotation>
  readonly resolves: ReadonlyMap<string, PolicyResolve>
  private readonly memo = new Map<string, Promise<unknown>>()
  private readonly indexes = new Map<string, AnchorIndex>()

  constructor(context: {
    project: string
    branch: string
    logs: ReadonlyMap<string, LogState>
    changes: ReadonlyMap<string, PolicyRotation>
    resolves: ReadonlyMap<string, PolicyResolve>
  }) {
    this.project = context.project
    this.branch = context.branch
    this.logs = context.logs
    this.changes = context.changes
    this.resolves = context.resolves
  }

  once<T>(key: string, work: () => Promise<T>): Promise<T> {
    let done = this.memo.get(key) as Promise<T> | undefined
    if (!done) {
      done = work()
      this.memo.set(key, done)
    }
    return done
  }

  slot(id: string, change: PolicyRotation | PolicyResolve): Promise<string> {
    return this.once(`slot ${id}`, () => slotOf(change))
  }

  /** The anchor items of the log of `person`. Work: the items of the log (at most 128 x 64), once. */
  index(person: string, log: LogState): AnchorIndex {
    let index = this.indexes.get(person)
    if (index) return index
    index = { byId: new Map(), bySlot: new Map() }
    log.entries.forEach(({ entry }, at) => {
      for (const { id, slot } of entry.anchors ?? []) {
        index!.byId.set(id, { at, slot })
        const list = index!.bySlot.get(slot) ?? []
        list.push({ at, id })
        index!.bySlot.set(slot, list)
      }
    })
    // An entry holds its items sorted by ID, so each list is in the order (entry, ID).
    this.indexes.set(person, index)
    return index
  }
}

const stepKey = (step: Step) => step.rotation ?? 'first'
const ids = (map: ReadonlyMap<string, unknown>) => sorted(map.keys())

/**
 * Checks 8 and 9 for the new owner `p`, and each join signature of `p` (check 10 reads them). They depend only on
 * the record and the log of `p`, so they run once for each record and owner. Each join of `p` with a key that is a
 * device at the named head is checked once, also a join of a suite that `p` does not need: each good join takes
 * part in the rule one device key, one person. Work: at most MAX_JOINS signature checks for one record.
 */
function ownerJoin(s: Session, id: string, change: PolicyRotation, p: string): Promise<OwnerJoin> {
  return s.once(`join ${id} ${p}`, async () => {
    const log = s.logs.get(p)
    if (!log)
      return cannot(`The reader does not have the key log of the new owner ${p}.`, [{ kind: 'keylog', person: p }])
    const joins = change.joins.filter((join) => join.person === p)
    // A join is checked against the head that it names, never with `signerAt`: a later device removal of the new
    // owner does not change the change.
    const head = log.entries.find((e) => e.id === joins[0]!.keylog)
    if (!head)
      return cannot(`A join names a head of the key log of ${p} that this reader does not have.`, [
        { kind: 'keylog', person: p, after: log.head },
      ])
    const bytes = joinBytes(change)
    const suites = sorted(new Set([...head.entry.suites, ...(change.next.requiredSuites ?? [])]))
    const good: Ready['good'] = []
    const unchecked = new Map<string, string>()
    for (const join of joins) {
      if (!head.entry.devices.includes(join.key)) continue
      const { type, blob } = readPublicKey(join.key)
      const result = await s.once<Result>(`signature ${id} ${p} ${join.key}`, () =>
        verifySignature(join.signature, bytes, {
          namespace: ROTATION_NAMESPACE,
          key: blob,
          application: XPSCAPES_APPLICATION,
          present: true,
          verified: true,
        }),
      )
      if (result.status === 'valid') good.push({ key: join.key, suite: type })
      if (result.status === 'unsupported' && !unchecked.has(type)) unchecked.set(type, result.reason)
    }
    return { status: 'ready', suites, good, unchecked }
  })
}

/**
 * Checks 8 to 10 for each new owner, by its place in `added` (the order of the IDs), with the rule one device key,
 * one person. A new owner is COMPLETE with a good join for each suite of the head and of `next.requiredSuites`. A
 * key with good joins for two or more complete new owners counts for none of them; then each new owner needs, for
 * each suite, a good join with another key. A new owner who is not complete, or whose key log or named head this
 * reader does not have, never takes part, so one key still counts for one new owner at most. `keys`: the items of
 * that rule (each good join of a complete new owner). A new owner with no join gets the text of check 7b. Work: at
 * most MAX_JOINS items.
 */
async function joinStates(
  s: Session,
  id: string,
  change: PolicyRotation,
  added: readonly string[],
): Promise<{ answers: (true | Invalid | CannotVerify)[]; keys: { person: string; key: string }[] }> {
  const answers: (true | Invalid | CannotVerify)[] = []
  const ready: { at: number; p: string; join: Ready }[] = []
  for (const [at, p] of added.entries()) {
    if (!change.joins.some((join) => join.person === p)) {
      answers[at] = invalid(`The new owner ${p} did not join the change.`)
      continue
    }
    const join = await ownerJoin(s, id, change, p)
    if (join.status === 'cannot-verify') answers[at] = join
    else ready.push({ at, p, join })
  }
  const covers = (good: Ready['good'], suite: string) => good.some((g) => g.suite === suite)
  const keys = ready
    .filter(({ join }) => join.suites.every((suite) => covers(join.good, suite)))
    .flatMap(({ p, join }) => join.good.map((g) => ({ person: p, key: g.key })))
  const shared = sharedKeys(keys)
  for (const { at, p, join } of ready) answers[at] = await joinAnswer(s, change, p, join, shared)
  return { answers, keys }
}

/** The answer of check 10 for the new owner `p`, with the keys that count for none (`shared`). */
async function joinAnswer(
  s: Session,
  change: PolicyRotation,
  p: string,
  join: Ready,
  shared: ReadonlyMap<string, readonly string[]>,
): Promise<true | Invalid | CannotVerify> {
  const covers = (good: Ready['good'], suite: string) => good.some((g) => g.suite === suite)
  const counted = join.good.filter((g) => !shared.has(g.key))
  // A suite with no good join is `invalid`, also when another suite cannot be checked here.
  let unsupported: string | undefined
  for (const suite of join.suites) {
    if (covers(counted, suite)) continue
    const unchecked = join.unchecked.get(suite)
    if (unchecked === undefined)
      return invalid(
        [
          ...(await sharedText(shared, 'new owners')),
          `The new owner ${p} did not sign the change with a device for each suite.`,
        ].join(' '),
      )
    unsupported ??= unchecked
  }
  if (unsupported !== undefined) return cannot(unsupported, [])
  if (change.next.requireAttested === true) {
    const log = s.logs.get(p)!
    if (!counted.some((g) => isDeviceAttested(log, g.key))) {
      if (counted.some((g) => log.unrecognizedAttestations?.has(g.key) === true))
        return cannot(`This reader does not recognize the hardware attestation root of the new owner ${p}.`, [])
      return invalid(
        [
          ...(await sharedText(shared, 'new owners')),
          `The new owner ${p} did not join the change with an attested hardware device.`,
        ].join(' '),
      )
    }
  }
  return true
}

/**
 * Check 10 for each new owner, in the order of their IDs (`joinStates`). The first `invalid` (the lowest owner ID)
 * wins; its text starts with the sentence of each shared key. Else `cannot-verify` with the needs of all.
 */
async function joinsCheck(
  s: Session,
  id: string,
  change: PolicyRotation,
  added: readonly string[],
): Promise<Invalid | CannotVerify | undefined> {
  const { answers } = await joinStates(s, id, change, added)
  const failed = answers.filter((answer) => answer !== true)
  const first = failed.find((answer) => answer.status === 'invalid')
  if (first) return first
  const wait = failed.filter((answer) => answer.status === 'cannot-verify')
  return wait.length ? cannot(wait.map((w) => w.reason).join(' '), needs(wait.flatMap((w) => w.need))) : undefined
}

/**
 * The excuses of `owner` against the step `before`: for each ID that a valid resolve of the owner drops, the
 * entries where the owner anchored such a resolve. Only a held resolve for this place (this version after this
 * policy), anchored with its own slot and valid WITHOUT the exception, excuses. Built once for each owner and
 * step: at most 64 resolves of 16 IDs each.
 */
function excuses(s: Session, owner: string, index: AnchorIndex, before: Step): Promise<Map<string, number[]>> {
  return s.once(`excuses ${owner} ${stepKey(before)}`, async () => {
    const map = new Map<string, number[]>()
    for (const rid of ids(s.resolves)) {
      const resolve = s.resolves.get(rid)!
      const item = index.byId.get(rid)
      if (!item || resolve.version !== before.version + 1 || resolve.previousPolicy !== before.policy.id) continue
      if (item.slot !== (await s.slot(rid, resolve))) continue
      if ((await resolveCheck(s, rid, resolve, before, 'plain')).status !== 'valid') continue
      if (!(await excuseGap(s, rid, resolve, before)).stable) continue
      for (const dropped of resolve.drop) map.set(dropped, [...(map.get(dropped) ?? []), item.at])
    }
    return map
  })
}

/**
 * An excuse must not change when the reader gets more records or logs (docs/packages/protocol/policy-change.md,
 * 'The second approval of an owner (rule L2)', rule 3). A rival that a resolve drops
 * adds the owners of its next policy to the resolve only when it is valid, and a hidden rival, or one whose
 * evidence the reader lacks, can become valid later. So a resolve excuses only when the reader holds each change
 * of its `drop` and the owners of the next policy of each one approved the resolve at its threshold, valid or
 * not. `need`: the records of `drop` that the reader lacks and the key logs of the owners with no anchor of the
 * resolve. Work: at most 16 changes of 16 owners.
 */
function excuseGap(
  s: Session,
  rid: string,
  resolve: PolicyResolve,
  before: Step,
): Promise<{ stable: boolean; need: Need[] }> {
  return s.once(`gap ${rid} ${stepKey(before)}`, async () => {
    let stable = true
    const need: Need[] = []
    const slot = await s.slot(rid, resolve)
    for (const did of resolve.drop) {
      const change = s.changes.get(did)
      if (!change) {
        stable = false
        need.push({ kind: 'record', id: did })
        continue
      }
      const approved = resolveApprovals(s, rid, slot, change.next)
      if (approved.count < change.next.threshold) {
        stable = false
        need.push(...approved.need)
      }
    }
    return { stable, need }
  })
}

/** The owners of `policy` whose log anchors the resolve `rid` with its slot. No rule L2 for a resolve. */
function resolveApprovals(s: Session, rid: string, slot: string, policy: PolicyContent) {
  const forbidGuardians = policy.forbidGuardians !== false
  let count = 0
  const disqualified: string[] = []
  const missing: string[] = []
  const need: Need[] = []
  for (const owner of sorted(new Set(policy.owners))) {
    const log = s.logs.get(owner)
    if (log && forbidGuardians && hasGuardianHistory(log)) {
      disqualified.push(owner)
      continue
    }
    const item = log ? s.index(owner, log).byId.get(rid) : undefined
    if (item && item.slot === slot) {
      count++
      continue
    }
    missing.push(owner)
    need.push(log ? { kind: 'keylog', person: owner, after: log.head } : { kind: 'keylog', person: owner })
  }
  return { count, missing, disqualified, need }
}

/**
 * Check 11: the owners of the policy before whose anchor of `id` COUNTS (rule L2). Work for each owner: the items
 * of the slot up to the anchor (at most 128 x 64), each with the entries of its excuses (at most 64 x 16 in all).
 */
async function approvals(s: Session, id: string, change: PolicyRotation, before: Step, level: Level) {
  const forbidGuardians = before.policy.forbidGuardians !== false
  const slotOfChange = await s.slot(id, change)
  const resolveSlot = await slotHash(
    'policy-resolve',
    change.project,
    change.branch,
    change.chain,
    change.version,
    before.policy.id,
  )
  const counted: string[] = []
  const missing: string[] = []
  const disqualified: string[] = []
  const burned: { owner: string; other: string }[] = []
  const need: Need[] = []
  for (const owner of sorted(new Set(before.policy.owners))) {
    const log = s.logs.get(owner)
    if (!log) {
      missing.push(owner)
      need.push({ kind: 'keylog', person: owner })
      continue
    }
    if (forbidGuardians && hasGuardianHistory(log)) {
      disqualified.push(owner)
      continue
    }
    const index = s.index(owner, log)
    const item = index.byId.get(id)
    // An item with another slot is no approval of this record.
    if (!item || item.slot !== slotOfChange) {
      missing.push(owner)
      need.push({ kind: 'keylog', person: owner, after: log.head })
      continue
    }
    let first: { at: number; id: string } | undefined
    for (const other of index.bySlot.get(slotOfChange) ?? []) {
      if (other.at > item.at) break
      if (other.id === id) continue
      // An item is excused by a valid resolve that the owner anchored in an entry m, other.at < m <= item.at.
      const excusedAt = level === 'full' ? (await excuses(s, owner, index, before)).get(other.id) : undefined
      if (!excusedAt?.some((m) => m > other.at && m <= item.at)) {
        first = other
        break
      }
    }
    if (!first) {
      counted.push(owner)
      continue
    }
    burned.push({ owner, other: first.id })
    // A resolve record between the two approvals can excuse the first one: the reader needs each that it lacks,
    // and for a held one that drops the first approval, what its excuse lacks (`excuseGap`).
    for (const between of index.bySlot.get(resolveSlot) ?? []) {
      if (between.at <= first.at || between.at > item.at) continue
      const held = s.resolves.get(between.id)
      if (!held) {
        need.push({ kind: 'record', id: between.id })
        continue
      }
      if (level !== 'full' || !held.drop.includes(first.id)) continue
      if ((await s.slot(between.id, held)) !== resolveSlot) continue
      if ((await resolveCheck(s, between.id, held, before, 'plain')).status !== 'valid') continue
      need.push(...(await excuseGap(s, between.id, held, before)).need)
    }
  }
  return { count: counted.length, counted, missing, disqualified, burned, need }
}

async function rotationCheck(
  s: Session,
  id: string,
  change: PolicyRotation,
  before: Step,
  level: Level,
): Promise<RotationCheck> {
  return s.once(`rotation ${id} ${stepKey(before)} ${level}`, async () => {
    if (change.project !== s.project) return invalid('The change of owners is for another project.')
    if (change.branch !== s.branch) return invalid('The change of owners is not for this branch.')
    if (change.chain !== chainOf(before)) return invalid('The change of owners is for another chain of policies.')
    if (
      change.version !== before.version + 1 ||
      change.previousPolicy !== before.policy.id ||
      change.previousRotation !== before.rotation
    )
      return invalid('The change of owners does not come after the policy that this reader holds.')
    const step = policyStep(before.policy, change.next)
    if (step.status === 'invalid') return invalid(step.reason)
    const added = sorted(new Set(change.next.owners.filter((owner) => !before.policy.owners.includes(owner))))
    if (change.joins.some((join) => !added.includes(join.person)))
      return invalid('The change has a signature of a person who is not a new owner.')
    for (const p of added)
      if (!change.joins.some((join) => join.person === p)) return invalid(`The new owner ${p} did not join the change.`)
    // Checks 8 to 10 for each new owner, in the order of their IDs: the first `invalid` (the lowest owner ID)
    // wins, else `cannot-verify` with the needs of all. So the answer does not depend on the order.
    const joined = await joinsCheck(s, id, change, added)
    if (joined) return joined
    if (change.next.forbidGuardians !== false) {
      for (const owner of change.next.owners) {
        const log = s.logs.get(owner)
        if (log && hasGuardianHistory(log)) {
          return invalid(`The policy forbids guardians, and owner ${owner} has guardian history.`)
        }
      }
    }
    const { count, missing, disqualified, burned, need } = await approvals(s, id, change, before, level)
    const threshold = before.policy.threshold
    if (count < threshold) {
      if (disqualified.length && count + missing.length < threshold) {
        return invalid(
          `${count} of ${threshold} eligible owners of the policy before approved the change because the policy forbids guardians.`,
        )
      }
      // No newer key log can help an owner whose approval does not count: the sentence names only the others.
      let reason = `${count} of ${threshold} owners of the policy before approved the change in their key logs.`
      if (missing.length) reason += ` The reader needs newer key logs of: ${missing.join(', ')}.`
      for (const { owner, other } of burned)
        reason +=
          ` ${owner} approved another change for version ${change.version} first: ${other}. ` +
          'That approval counts, not this one.'
      return cannot(reason, needs(need))
    }
    const policy: OwnerPolicy = { id: await policyId(change.next), ...change.next }
    return {
      status: 'valid',
      id,
      record: change,
      step: {
        version: change.version,
        policy,
        rotation: id,
        cut: { effectiveAfter: change.effectiveAfter, from: change.from },
        warnings: step.warnings,
      },
    }
  })
}

/** The changes that a resolve excludes: with `keep`, each other held change of its place and `drop`; else `drop`. */
function excludedBy(s: Session, resolve: PolicyResolve): string[] {
  if (resolve.keep === null) return [...resolve.drop]
  const others = [...s.changes]
    .filter(
      ([cid, c]) =>
        cid !== resolve.keep && c.version === resolve.version && c.previousPolicy === resolve.previousPolicy,
    )
    .map(([cid]) => cid)
  // The `drop` IDs stay excluded also when the reader does not hold them (step 5 of the walk reads them).
  return sorted(new Set([...resolve.drop, ...others]))
}

async function resolveCheck(
  s: Session,
  id: string,
  resolve: PolicyResolve,
  before: Step,
  level: Level,
): Promise<ResolveCheck> {
  return s.once(`resolve ${id} ${stepKey(before)} ${level}`, async () => {
    if (resolve.project !== s.project || resolve.branch !== s.branch || resolve.chain !== chainOf(before))
      return invalid('The resolve record is for another project or branch.')
    if (resolve.version !== before.version + 1 || resolve.previousPolicy !== before.policy.id)
      return invalid('The resolve record does not come after the policy that this reader holds.')
    if (resolve.keep !== null && !s.changes.has(resolve.keep))
      return cannot(`The reader does not have the change ${resolve.keep} that the resolve record keeps.`, [
        { kind: 'record', id: resolve.keep },
      ])
    const excluded = excludedBy(s, resolve)
    const groups: [string, PolicyContent][] = [['the policy before', before.policy]]
    if (resolve.keep !== null) groups.push(['the kept policy', s.changes.get(resolve.keep)!.next])
    // A resolve never drops a valid change without the owners of its next policy. A change that is not valid
    // needs no more.
    for (const cid of excluded) {
      const change = s.changes.get(cid)
      if (!change) continue
      if ((await rotationCheck(s, cid, change, before, level)).status === 'valid')
        groups.push([`the policy of change ${cid}`, change.next])
    }
    const slotOfResolve = await s.slot(id, resolve)
    // No rule L2 for resolves: two valid resolves that disagree are a conflict of the walk.
    for (const [label, policy] of groups) {
      const { count, missing, disqualified, need } = resolveApprovals(s, id, slotOfResolve, policy)
      if (count < policy.threshold) {
        if (disqualified.length && count + missing.length < policy.threshold) {
          return invalid(
            `${count} of ${policy.threshold} eligible owners of ${label} approved the resolve record because the policy forbids guardians.`,
          )
        }
        return cannot(
          `${count} of ${policy.threshold} owners of ${label} approved the resolve record.` +
            (missing.length ? ` The reader needs newer key logs of: ${missing.join(', ')}.` : ''),
          needs(need),
        )
      }
    }
    return { status: 'valid', id, version: resolve.version, keep: resolve.keep, drop: excluded }
  })
}

type Context = {
  project: string
  branch: string
  before: Step
  logs: ReadonlyMap<string, LogState>
  /** The held changes of `branch`, by ID. */
  changes: ReadonlyMap<string, PolicyRotation>
  /** The held resolves of `branch`, by ID. */
  resolves: ReadonlyMap<string, PolicyResolve>
}

/**
 * Checks one change of owners against the step before it: the form checks 1 to 7b first (`invalid`), then the
 * evidence checks 8 to 11 (`cannot-verify` when evidence is missing).
 */
export async function checkRotation(bytes: Uint8Array, context: Context): Promise<RotationCheck> {
  let change: PolicyRotation
  try {
    change = decodeRotation(bytes)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error))
  }
  const s = new Session(context)
  return rotationCheck(s, await recordId('stmt1', bytes), change, context.before, 'full')
}

/** Checks one resolve record against the step before the version that it decides. */
export async function checkResolve(bytes: Uint8Array, context: Context): Promise<ResolveCheck> {
  let resolve: PolicyResolve
  try {
    resolve = decodeResolve(bytes)
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error))
  }
  const s = new Session(context)
  return resolveCheck(s, await recordId('stmt1', bytes), resolve, context.before, 'full')
}

/**
 * The owners of the policy of `context.before` whose approval of the record counts, sorted: for a change, each
 * owner whose anchor COUNTS (check 11 of `checkRotation`: the rule L2 with its exception); for a resolve, each
 * owner who anchors it with its slot (step 4a of `checkResolve`). A page shows them. It checks no other rule, so it
 * never says that the record is valid: call it for a record that the walk found valid, with the step before that
 * record. A record that does not decode gives []. Work: as check 11 of one record.
 */
export async function approvedBy(bytes: Uint8Array, context: Context): Promise<string[]> {
  let decoded: PolicyRotation | PolicyResolve
  try {
    decoded = anyRecord(bytes)
  } catch {
    return []
  }
  const s = new Session(context)
  const id = await recordId('stmt1', bytes)
  if (decoded.kind === 'policy-rotate') return (await approvals(s, id, decoded, context.before, 'full')).counted
  const { missing } = resolveApprovals(s, id, await s.slot(id, decoded), context.before.policy)
  return sorted(new Set(context.before.policy.owners)).filter((owner) => !missing.includes(owner))
}

/**
 * The answer of checks 8 to 10 for each new owner of a change (`joinStates`), by ID: `true` when the joins of the
 * owner count, after the rule one device key, one person and `requireAttested`, else its status and its reason in
 * one line (`invalid` with the text of check 7b when the owner has no join). `keys`: the items of that rule, each good join of a complete new
 * owner. A tool shows the answer for each new owner, and reads `keys` before a device of a new owner signs a join:
 * a key in `keys` for another new owner would count for none of them. It checks no other rule, so it never says
 * that the change is valid. A record that does not decode gives no answer. Work: as check 10 of one record.
 */
export async function joinAnswers(
  bytes: Uint8Array,
  context: Context,
): Promise<{
  owners: Map<string, true | { status: 'invalid' | 'cannot-verify'; reason: string }>
  keys: { person: string; key: string }[]
}> {
  let change: PolicyRotation
  try {
    change = decodeRotation(bytes)
  } catch {
    return { owners: new Map(), keys: [] }
  }
  const s = new Session(context)
  const added = sorted(new Set(change.next.owners.filter((owner) => !context.before.policy.owners.includes(owner))))
  const { answers, keys } = await joinStates(s, await recordId('stmt1', bytes), change, added)
  return {
    owners: new Map(
      added.map((p, at) => {
        const answer = answers[at]!
        return [p, answer === true ? true : { status: answer.status, reason: answer.reason }]
      }),
    ),
    keys,
  }
}

/** A change or a resolve, by its `kind`. It throws the reason of the refusal. */
function anyRecord(bytes: Uint8Array): PolicyRotation | PolicyResolve {
  const r = bytes.byteLength > MAX_RESOLVE_BYTES ? undefined : canonical(bytes)
  return record(r) && r.kind === 'policy-resolve' ? decodeResolve(bytes) : decodeRotation(bytes)
}

function followForm(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_FOLLOW) return false
  for (let i = 0; i < value.length; i++) if (!statement(value[i])) return false
  return ascending(value as string[])
}

/**
 * The one form of a checkpoint at a plain reader (`followPolicy`, `verifyRelease` and the trust file of a plain
 * place): exactly the 4 own keys `id` (a statement ID), `sequence` (a safe integer >= 0), `rotation` (a statement
 * ID or null) and `segment` (null). A checkpoint with a segment belongs to a scope: it does not have this form.
 */
export function checkpointForm(value: unknown): value is Checkpoint {
  return (
    record(value) &&
    Object.keys(value).length === 4 &&
    Object.hasOwn(value, 'segment') &&
    value.segment === null &&
    statement(value.id) &&
    Number.isSafeInteger(value.sequence) &&
    (value.sequence as number) >= 0 &&
    (value.rotation === null || statement(value.rotation))
  )
}

/** Each item passes `test`. A loop over each index: `every` skips a hole of a sparse list. */
function each(value: unknown, test: (item: unknown) => boolean): boolean {
  if (!Array.isArray(value)) return false
  for (let i = 0; i < value.length; i++) if (!test(value[i])) return false
  return true
}

const text = (item: unknown) => typeof item === 'string'

/** The fields of an entry that the walk reads: `devices`, `suites` and `anchors` (absent or 1 to 64 items). */
function entryForm(value: unknown): boolean {
  if (!record(value) || typeof value.id !== 'string' || !record(value.entry)) return false
  const { devices, suites, anchors } = value.entry
  if (!each(devices, text) || !each(suites, text)) return false
  if (anchors === undefined) return true
  return (
    Array.isArray(anchors) &&
    anchors.length >= 1 &&
    anchors.length <= MAX_ANCHORS &&
    each(anchors, (item) => record(item) && typeof item.id === 'string' && typeof item.slot === 'string')
  )
}

/**
 * Each key of the map is the person of its log, and each log has the form of a state of `verifyLog`: 1 to 128
 * entries, the head is the ID of the last one, and each entry has the fields that the walk reads. A caller that
 * mixes two persons or gives a log that `verifyLog` did not make gets `invalid`, never a crash. This does not
 * verify a signature: the caller verifies each log (`verifyLog`) and merges the copies (`mergeLogs`) first. Work:
 * each item of each log, once.
 */
function logsForm(value: unknown): value is ReadonlyMap<string, LogState> {
  if (!(value instanceof Map)) return false
  for (const [person, state] of value as Map<unknown, unknown>) {
    if (!record(state) || state.person !== person || !Array.isArray(state.entries)) return false
    const entries: unknown[] = state.entries
    if (entries.length < 1 || entries.length > MAX_LOG_ENTRIES || !each(entries, entryForm)) return false
    if (state.head !== (entries.at(-1) as { id: string }).id) return false
  }
  return true
}

/** A project or a branch of the reader: a `name` in the form NFC, as each text of a record is (`decodeRecord`). */
const readerName = (value: unknown): boolean => name(value) && value.normalize('NFC') === value

/**
 * Step 1 of the walk: the first policy and each input of the caller. A caller error is `invalid` with a plain
 * reason, never `valid` and never a crash. A caller that uses the walk alone (the node route, `owners status`)
 * must not get `valid` from a first policy that a reader of a policy refuses.
 */
async function inputProblem(input: Parameters<typeof followPolicy>[0]): Promise<string | undefined> {
  const first: unknown = input.first
  if (!record(first)) return 'The first policy is not valid. ' + policyProblem(first)
  if (first.version !== undefined) return 'The walk starts at the first policy of the project.'
  const { id, ...content } = first
  const problem = policyProblem(content)
  if (problem !== undefined) return 'The first policy is not valid. ' + problem
  if (typeof id !== 'string' || id !== (await policyId(content as PolicyContent)))
    return 'The first policy does not have the ID of its content.'
  if (!followForm(input.follow)) return 'The list follow is not valid.'
  if (input.trustFollow !== undefined && !followForm(input.trustFollow))
    return 'The list follow of the trust file is not valid.'
  if (input.checkpoint !== undefined && input.checkpoint !== null && !checkpointForm(input.checkpoint))
    return 'The checkpoint of the reader is not valid.'
  if (!logsForm(input.logs)) return 'The key logs of the reader are not a map of each person to their key log.'
  if (!Array.isArray(input.records)) return 'The records of the reader are not a list.'
  // Step 1 of the walk names this text. The reason: a record holds its texts in the form NFC, so a reader of
  // another form, or of no name, would hold no change and answer `valid` at the first policy.
  if (!readerName(input.project) || !readerName(input.branch))
    return 'The project or the branch of the reader is not a name in the form NFC.'
  return undefined
}

/**
 * The walk from the first policy of a project, through each change of owners of one branch.
 *
 * - `records` holds the raw bytes of changes and resolves, junk included: a record that does not decode, of
 *   another project or branch, or of another chain (its `chain` is not the ID of `first`), is ignored before the
 *   count.
 * - `logs` holds the VERIFIED key logs, one for each person, already merged by the caller (`mergeLogs`).
 * - `follow` holds the changes or resolves that the person of the reader chose at a conflict (L3). `trustFollow`
 *   holds the IDs of `follow` that a trust file chooses, for the text of the warning.
 *
 * The answer does not depend on the order of the records or of the logs: each list is sorted by ID. The
 * comments 4.1 to 4.6 in the loop name the steps of the walk in docs/packages/protocol/policy-change.md.
 *
 * Worst case (64 records, 64 steps, 64 logs of 128 entries with 64 anchors each, 16 owners): each change reaches
 * check 11 against one step only (check 5 binds it to the step of its `previousRotation`), at two levels. Check
 * 11 reads, for each of 16 owners, the items of one slot up to the anchor (at most 128 x 64 = 8192) and their
 * excuses (at most 64 x 16 entries, built once for each owner and step): 64 x 2 x 16 x (8192 + 1024), about 19
 * million steps. Each check of a record against a step runs once (a memo), checks 8 to 10 run once for each
 * record and new owner, and each join signature is verified at most once: at most 64 x 64 signatures. Each anchor
 * index is built once for each log (64 x 8192 items). The test 'the cost of a walk' measures a heavy case.
 */
export async function followPolicy(input: {
  first: OwnerPolicy
  records: readonly Uint8Array[]
  logs: ReadonlyMap<string, LogState>
  project: string
  branch: string
  follow: readonly string[]
  trustFollow?: readonly string[]
  checkpoint?: Checkpoint | null
}): Promise<Walk> {
  const { first, project, branch, follow } = input
  // Step 1.
  const problem = await inputProblem(input)
  if (problem !== undefined) return invalid(problem)
  const checkpoint = input.checkpoint ?? null
  if (input.records.length > MAX_RECORDS)
    return cannot(
      `The reader got more than ${MAX_RECORDS} records of changes of owners. This is the limit. ` +
        'Remove the owners files that do not belong.',
      [],
    )
  // Step 2: junk from a node or a program never stops a reader. A record of another chain is junk here: the
  // records of an old first policy of this branch never use the limit of the walk of a new one.
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  // Each record is decoded once: the decoder is the cost of junk (about 10 ms for 64 KiB of small items).
  for (const bytes of input.records) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > Math.max(MAX_ROTATION_BYTES, MAX_RESOLVE_BYTES)) continue
    const r = canonical(bytes)
    if (!record(r)) continue
    try {
      if (r.kind === 'policy-rotate') {
        const change = rotationFields(r)
        if (change.project === project && change.branch === branch && change.chain === first.id)
          changes.set(await recordId('stmt1', bytes), change)
      } else if (r.kind === 'policy-resolve') {
        const resolve = resolveFields(r)
        if (resolve.project === project && resolve.branch === branch && resolve.chain === first.id)
          resolves.set(await recordId('stmt1', bytes), resolve)
      }
    } catch {
      // Junk.
    }
  }
  // Step 3.
  if (changes.size + resolves.size > MAX_CHANGES)
    return cannot(
      `The reader got more than ${MAX_CHANGES} changes of owners for branch ${branch}. This is the limit. ` +
        'Remove the owners files that do not belong.',
      [],
    )
  const s = new Session({ project, branch, logs: input.logs, changes, resolves })
  const chosen = new Set(follow)
  const byTrust = new Set(input.trustFollow ?? [])
  const followText = (version: number, rivals: string[], pick: string) =>
    `${rivals.length} changes of owners have version ${version}: ${rivals.join(', ')}. You follow ${pick} ` +
    `because ${byTrust.has(pick) ? 'your trust file chooses it' : 'you chose it'}.`
  const steps: Step[] = [{ version: 1, policy: first, rotation: null, cut: null, warnings: [] }]
  const pending: Need[] = []
  const candidates: Candidate[] = []
  const picks: { version: number; pick: string; rivals: string[] }[] = []
  /** Each ID that a resolve of the walk drops. */
  const dropped = new Set<string>()
  // Step 4. Each pass adds one step with a new change, so at most MAX_CHANGES passes.
  for (;;) {
    const cur = steps.at(-1)!
    const v = cur.version + 1
    // 4.1
    const valid: { id: string; keep: string | null; drop: string[] }[] = []
    for (const rid of ids(resolves)) {
      const resolve = resolves.get(rid)!
      if (resolve.version !== v || resolve.previousPolicy !== cur.policy.id) continue
      const result = await resolveCheck(s, rid, resolve, cur, 'full')
      if (result.status === 'valid') valid.push(result)
      else if (result.status === 'cannot-verify') pending.push(...result.need)
    }
    const conflictOf = (rivals: string[]) => ({
      status: 'conflict' as const,
      version: v,
      ids: rivals,
      reason:
        `Resolve records decide version ${v} in different ways, or drop a change after which another change ` +
        `comes: ${rivals.join(', ')}. No record can end this conflict. Choose one: xpscapes owners follow <id>.`,
    })
    const disagree = (list: typeof valid) => {
      const keeps = new Set(list.flatMap((r) => (r.keep === null ? [] : [r.keep])))
      const drops = new Set(list.flatMap((r) => r.drop))
      return keeps.size >= 2 || [...keeps].some((keep) => drops.has(keep))
    }
    // CONTESTED: a resolve never removes a step that has a next step on its own.
    const contested: string[] = []
    for (const did of sorted(new Set(valid.flatMap((r) => r.drop)))) {
      const change = changes.get(did)
      if (!change) continue
      const result = await rotationCheck(s, did, change, cur, 'full')
      if (result.status !== 'valid') continue
      for (const nid of ids(changes)) {
        const next = changes.get(nid)!
        if (next.previousRotation !== did) continue
        if ((await rotationCheck(s, nid, next, result.step, 'full')).status === 'valid') {
          contested.push(did)
          break
        }
      }
    }
    let use = valid
    let warning: string | undefined
    if (disagree(valid) || contested.length) {
      const rivals = sorted([...valid.map((r) => r.id), ...contested])
      const picked = rivals.filter((rid) => chosen.has(rid))
      if (picked.length !== 1) return conflictOf(rivals)
      const pick = picked[0]!
      use = contested.includes(pick) ? valid.filter((r) => !r.drop.includes(pick)) : valid.filter((r) => r.id === pick)
      if (disagree(use)) return conflictOf(rivals)
      warning = followText(v, rivals, pick)
      picks.push({ version: v, pick, rivals })
    }
    const drop = new Set(use.flatMap((r) => r.drop))
    for (const did of drop) dropped.add(did)
    // 4.2 and 4.3
    const found: { id: string; step: Step }[] = []
    const waiting: Need[] = []
    const waitingCandidates: Candidate[] = []
    for (const cid of ids(changes)) {
      const change = changes.get(cid)!
      if (change.version !== v || drop.has(cid)) continue
      const result = await rotationCheck(s, cid, change, cur, 'full')
      if (result.status === 'valid') {
        const before = cutOf(cur)
        const cut = result.step.cut!
        // 'The change of owners starts before the change before it.': this change is invalid.
        if (cut.from < before.from || (cut.from === before.from && cut.effectiveAfter !== before.effectiveAfter))
          continue
        found.push({ id: cid, step: result.step })
      } else if (result.status === 'cannot-verify') {
        waiting.push(...result.need)
        waitingCandidates.push({ id: cid, version: v, from: change.from })
      }
    }
    // 4.4
    if (!found.length) {
      pending.push(...waiting)
      candidates.push(...waitingCandidates)
      break
    }
    // 4.5
    if (found.length >= 2) {
      const rivals = found.map((f) => f.id)
      const picked = rivals.filter((cid) => chosen.has(cid))
      if (picked.length !== 1)
        return {
          status: 'conflict',
          version: v,
          ids: rivals,
          reason:
            `${rivals.length} changes of owners have version ${v} for branch ${branch}: ${rivals.join(', ')}. ` +
            'Choose the one you accept: xpscapes owners follow <id>. If the owners of both changes agree, one ' +
            'resolve record can also decide. Do not trust a release under either change until then.',
        }
      const pick = picked[0]!
      const step = found.find((f) => f.id === pick)!.step
      steps.push({
        ...step,
        warnings: [...step.warnings, ...(warning ? [warning] : []), followText(v, rivals, pick)],
      })
      picks.push({ version: v, pick, rivals })
    } else {
      // 4.6
      const step = found[0]!.step
      steps.push(warning ? { ...step, warnings: [...step.warnings, warning] } : step)
    }
    if (steps.length > MAX_CHANGES) break
  }
  // Step 5: the change of the last accepted release is not on the walk.
  if (checkpoint !== null && checkpoint.rotation !== null && !steps.some((st) => st.rotation === checkpoint.rotation)) {
    const onWalk = new Set(steps.map((st) => st.rotation))
    const chain: string[] = []
    let at: string | null = checkpoint.rotation
    while (at !== null && !onWalk.has(at)) {
      const change = changes.get(at)
      if (!change || chain.length >= MAX_CHANGES)
        return cannot(
          'The change of owners of the last accepted release is not on the chain that you hold. Give the changes ' +
            'of owners from the first policy.',
          [{ kind: 'record', id: at }],
        )
      chain.push(at)
      at = change.previousRotation
    }
    const cid = chain.at(-1)!
    const change = changes.get(cid)!
    const mine: Cut = { effectiveAfter: change.effectiveAfter, from: change.from }
    const there = steps.find((st) => st.version === change.version)
    const theirs = there ? cutOf(there) : undefined
    const low = theirs && theirs.from < mine.from ? theirs : mine
    const reset =
      low.effectiveAfter === null
        ? null
        : { id: low.effectiveAfter, sequence: low.from - 1, rotation: change.previousRotation, segment: null }
    // Choice: with no release before the cut (from 0) the text names release 'none'.
    const last = low.effectiveAfter ?? 'none'
    const tail = ` Releases after release ${last} are not valid. Run xpscapes verify --reset to go back to release ${last}.`
    if (chain.some((cid2) => dropped.has(cid2)))
      return { ...cannot(`A resolve record drops the change of owners ${cid} that you accepted.` + tail, []), reset }
    const pick = picks.find((p) => p.version === change.version && p.rivals.includes(cid) && p.pick !== cid)
    if (pick)
      return {
        ...cannot(
          `You accepted a release under the change of owners ${cid}, but you chose to follow ${pick.pick}.` + tail,
          [],
        ),
        reset,
      }
    return { ...cannot(`The change of owners ${cid} that you accepted no longer counts here.` + tail, []), reset }
  }
  return {
    status: 'valid',
    steps,
    pending: needs(pending),
    candidates: candidates.toSorted((a, b) => compare(a.id, b.id)),
  }
}

/**
 * A checkpoint at or past the cut of the step after its own step (row 7 of `verifyRelease`), and where `verify --reset`
 * goes.
 */
export type StaleCheckpoint = {
  /** The text of row 7. */
  reason: string
  /**
   * The checkpoint after the reset: the last release before the cut of the next step, under the step of the
   * checkpoint. `null` when that cut starts at release 0: then no release before it exists, and the reader holds
   * no checkpoint after the reset.
   */
  reset: Checkpoint | null
}

/**
 * The one rule of row 7 of `verifyRelease`: the checkpoint sits on a step of the walk, and its sequence is at or past
 * the `from` of the next step. A pick with `follow` can make such a trust, so a page and a tool find it from the walk
 * alone, before any release. A checkpoint that is not on the walk gives nothing here: the walk answers it (step 5 of
 * the walk).
 */
export function staleCheckpoint(
  steps: readonly Step[],
  checkpoint: Checkpoint | null | undefined,
): StaleCheckpoint | undefined {
  if (!checkpoint) return undefined
  const c = steps.findIndex((step) => step.rotation === checkpoint.rotation)
  if (c < 0) return undefined
  const cut = steps[c + 1]?.cut
  if (!cut || checkpoint.sequence < cut.from) return undefined
  // Choice (as step 5 of the walk): a cut with no release before it names release 'none'.
  const last = cut.effectiveAfter ?? 'none'
  return {
    reason:
      `This reader accepted release ${checkpoint.sequence} under the policy before, but the owners changed the ` +
      `policy at release ${cut.from}. That release is not valid. Run xpscapes verify --reset to go back to ` +
      `release ${last}.`,
    reset:
      cut.effectiveAfter === null
        ? null
        : { id: cut.effectiveAfter, sequence: cut.from - 1, rotation: steps[c]!.rotation, segment: null },
  }
}

/**
 * The policy fields of the next release on the top step `T`: `s` is the sequence of the next release. The first
 * release under a step names its change; a later one does not. A change that does not start right after the last
 * accepted release is refused.
 */
export function releaseFields(
  steps: readonly Step[],
  last: { id: string; sequence: number; rotation: string | null } | null,
): { policy: string; policyVersion?: number; policyRotation?: string } {
  const top = steps.at(-1)
  if (!top) throw new Error('The steps of the walk must start at the first policy.')
  const fields: { policy: string; policyVersion?: number; policyRotation?: string } = { policy: top.policy.id }
  if (top.version >= 2) fields.policyVersion = top.version
  if ((last?.rotation ?? null) === top.rotation) return fields
  const sequence = last ? last.sequence + 1 : 0
  const cut = cutOf(top)
  if (top.rotation !== null && sequence === cut.from && (last?.id ?? null) === cut.effectiveAfter)
    return { ...fields, policyRotation: top.rotation }
  throw new Error(
    `The change of owners starts after release ${cut.effectiveAfter ?? 'none'}, but the last accepted release is ` +
      `${last?.id ?? 'none'}. Make a resolve record that drops the change, then propose it again.`,
  )
}
