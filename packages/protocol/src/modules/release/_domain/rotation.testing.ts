/**
 * A small world for tests of changes of owners, with real keys, real key logs and real record bytes: persons
 * with key logs, first policies, changes, resolves, anchors, forks of a log, and one reader (merge, then walk).
 * Node only. The player never imports this file.
 */
import { createHash } from 'node:crypto'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  anchoredAt,
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  mergeLogs,
  verifyLog,
  type Anchor,
  type Entry,
  type LogState,
  type OfferedLog,
  type Signed,
} from '../../identity/_domain/keylog.ts'
import { testKey, type TestKey } from '../../identity/_domain/testing.ts'
import { decodeRecord, recordId } from './record.ts'
import { policyId, policyOrder, type PolicyContent } from './policy.ts'
import type { OwnerPolicy } from './release.ts'
import {
  encodeResolve,
  encodeRotation,
  followPolicy,
  joinBytes,
  ROTATION_NAMESPACE,
  slotOf,
  type Carry,
  type Checkpoint,
  type Join,
  type PolicyResolve,
  type PolicyRotation,
  type Step,
  type Walk,
} from './rotation.ts'

export const PROJECT = 'project1:aurora'
export const BRANCH = 'main'

/** A device key: a test key, a hardware test key or a hybrid test key (its `sign` is async). */
export type Signer = { publicKey: string; sign: (message: Uint8Array, namespace: string) => string | Promise<string> }

/** A record of this world: its bytes, ID, slot and decoded form. */
export type Rec<T extends PolicyRotation | PolicyResolve = PolicyRotation | PolicyResolve> = {
  bytes: Uint8Array
  id: string
  slot: string
  record: T
}

export const sha256 = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
/** A statement ID in its real form, made from a word. */
export const stmt = (word: string) => 'stmt1:' + sha256(word)
/** The ID of the test release with this sequence. */
export const relId = (n: number | null): string | null => (n === null ? null : stmt('release-' + n))
/** An anchor item of an ID that no record of the world has, with a slot that no record has. */
export const junk = (id: string): Anchor => ({ id, slot: 'slot1:' + sha256('junk ' + id) })

const typeOf = (key: Signer) => key.publicKey.split(' ')[0]!

/**
 * A person with a key log. Each entry commits one rotation key; a new entry reveals it and commits the same key
 * again unless `rotateRecovery` gives a new one. `log` holds the signed entries; `state()` verifies them.
 */
export class Person {
  readonly label: string
  devices: Signer[]
  log: Signed[] = []
  /** The rotation key that each entry commits, by entry number. */
  readonly nextKeys: TestKey[] = []
  private person = ''

  private constructor(label: string, devices: Signer[]) {
    this.label = label
    this.devices = devices
  }

  /**
   * A person whose first entry lists `devices` (one plain Ed25519 key when none is given). The rotation key is
   * random, or comes from `seed`: then two calls with the same devices and the same seed make the same key log.
   */
  static async make(label: string, devices: Signer[] = [testKey()], seed?: string): Promise<Person> {
    const p = new Person(label, devices)
    const recovery = testKey('sk-ed25519', seed)
    const entry: Entry = {
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: devices.map((d) => d.publicKey).toSorted(compareUtf8),
      next: [await commitment(recovery.publicKey)],
      retain: [],
      suites: [...new Set(devices.map(typeOf))].toSorted(compareUtf8),
    }
    const bytes = encodeEntry(entry)
    p.log = [{ bytes, signatures: await Promise.all(devices.map((d) => d.sign(bytes, KEYLOG_NAMESPACE))) }]
    p.nextKeys.push(recovery)
    p.person = await recordId('keylog1', bytes)
    return p
  }

  /** The ID of the person: the ID of the first entry. */
  get id(): string {
    return this.person
  }

  /** A copy of the log as it is now. */
  snap(): Signed[] {
    return [...this.log]
  }

  /** The ID of the head entry. */
  head(): Promise<string> {
    return recordId('keylog1', this.log.at(-1)!.bytes)
  }

  /** The verified state of the log as it is now. */
  state(): Promise<LogState> {
    return verified(this.log)
  }

  /**
   * A new entry after entry `at - 1` of the log, signed by `signer` (by default the key that entry committed) and
   * by each device that it adds.
   */
  async entryAfter(
    at: number,
    options: {
      anchors?: (Rec | Anchor)[]
      devices?: Signer[]
      next?: TestKey
      signer?: TestKey
      /** Changes the entry before it is encoded and signed: a test of a form error. */
      edit?: (entry: Entry) => Entry
    } = {},
  ): Promise<Signed> {
    const before = this.log[at - 1]!
    const reveal = this.nextKeys[at - 1]!
    const devices = options.devices ?? this.devices
    const next = options.next ?? reveal
    const entry: Entry = {
      v: KEYLOG_VERSION,
      kind: 'rotation',
      seq: at,
      previous: await recordId('keylog1', before.bytes),
      devices: devices.map((d) => d.publicKey).toSorted(compareUtf8),
      next: [await commitment(next.publicKey)],
      retain: [],
      suites: [...new Set(devices.map(typeOf))].toSorted(compareUtf8),
      reveals: [reveal.publicKey],
    }
    if (options.anchors !== undefined)
      entry.anchors = options.anchors.map(({ id, slot }) => ({ id, slot })).toSorted((a, b) => (a.id < b.id ? -1 : 1))
    const final = options.edit ? options.edit(entry) : entry
    const bytes = encodeEntry(final)
    // Each device that the entry adds signs after the rotation key, in the order of the devices of the entry.
    const held = (decodeRecord(before.bytes) as unknown as Entry).devices
    const added = devices.filter((d) => final.devices.includes(d.publicKey) && !held.includes(d.publicKey))
    const signatures = [(options.signer ?? reveal).sign(bytes, KEYLOG_NAMESPACE)]
    for (const device of added) signatures.push(await device.sign(bytes, KEYLOG_NAMESPACE))
    return { bytes, signatures }
  }

  async append(options: { anchors?: (Rec | Anchor)[]; devices?: Signer[]; next?: TestKey } = {}): Promise<void> {
    const at = this.log.length
    this.log = [...this.log, await this.entryAfter(at, options)]
    this.nextKeys[at] = options.next ?? this.nextKeys[at - 1]!
    if (options.devices) this.devices = options.devices
  }

  /** One entry that approves each record: an anchor item with its ID and its slot. */
  anchor(...items: (Rec | Anchor)[]): Promise<void> {
    return this.append({ anchors: items })
  }

  /** A new rotation key. It gives the old one, as a thief of it would hold it. */
  async rotateRecovery(): Promise<TestKey> {
    const old = this.nextKeys.at(-1)!
    await this.append({ next: testKey('sk-ed25519') })
    return old
  }

  setDevices(devices: Signer[]): Promise<void> {
    return this.append({ devices })
  }

  /**
   * A copy of the log cut at `at` with another entry `at`, signed by `signer` (by default the rotation key that
   * entry `at - 1` committed: the person, or a thief of that key).
   */
  async fork(at: number, options: { anchors?: (Rec | Anchor)[]; signer?: TestKey } = {}): Promise<Signed[]> {
    return [...this.log.slice(0, at), await this.entryAfter(at, options)]
  }
}

/** The state of a log that `verifyLog` accepts. It throws when the log is not valid. */
export async function verified(log: readonly Signed[]): Promise<LogState> {
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw new Error(`${result.status} at ${result.at}: ${result.reason}`)
  return result.state
}

/** The verified logs of these persons as they are now, by person. */
export async function logsOf(...persons: Person[]): Promise<Map<string, LogState>> {
  return new Map(await Promise.all(persons.map(async (p) => [p.id, await p.state()] as const)))
}

/** The IDs of `persons` in the one order of the owners of a policy. */
export const ids = (persons: readonly Person[]) => policyOrder(persons.map((p) => p.id))

export async function firstPolicy(
  owners: Person[],
  threshold: number,
  extra: Partial<PolicyContent> = {},
): Promise<OwnerPolicy> {
  const content: PolicyContent = { owners: ids(owners), threshold, ...extra }
  return { id: await policyId(content), ...content }
}

export const firstStep = (policy: OwnerPolicy): Step => ({
  version: 1,
  policy,
  rotation: null,
  cut: null,
  warnings: [],
})

async function rec<T extends PolicyRotation | PolicyResolve>(record: T, bytes: Uint8Array): Promise<Rec<T>> {
  return { bytes, id: await recordId('stmt1', bytes), slot: await slotOf(record), record }
}

/** The record of this world for a change or a resolve that a test builds by hand (for example a replayed join). */
export function recOf<T extends PolicyRotation | PolicyResolve>(record: T): Promise<Rec<T>> {
  return rec(record, record.kind === 'policy-rotate' ? encodeRotation(record) : encodeResolve(record))
}

/**
 * A change after the step `before`. The new owners (or `joiners`) join with each device of their head; `tamper`
 * may change each join after it is signed (it gets the join bytes). The change is for `branch` (by default
 * `main`), and its cut is `{ relId(from - 1), from }`.
 */
export async function change(o: {
  before: Step
  owners: Person[]
  threshold: number
  from: number
  effectiveAfter?: string | null
  project?: string
  branch?: string
  joiners?: Person[]
  extra?: Partial<PolicyContent>
  previousPolicy?: string
  previousRotation?: string | null
  version?: number
  carryDelegations?: Carry[]
  tamper?: (join: Join, bytes: Uint8Array) => Join
}): Promise<Rec<PolicyRotation>> {
  const chain = o.before.policy.chain ?? o.before.policy.id
  const version = o.version ?? o.before.version + 1
  const effectiveAfter = o.effectiveAfter !== undefined ? o.effectiveAfter : relId(o.from === 0 ? null : o.from - 1)
  const record: PolicyRotation = {
    v: 1,
    kind: 'policy-rotate',
    project: o.project ?? PROJECT,
    branch: o.branch ?? BRANCH,
    effectiveAfter,
    from: o.from,
    chain,
    version,
    previousRotation: o.previousRotation !== undefined ? o.previousRotation : o.before.rotation,
    previousPolicy: o.previousPolicy ?? o.before.policy.id,
    next: { owners: ids(o.owners), threshold: o.threshold, version, chain, ...o.extra },
    joins: [],
    carryDelegations: o.carryDelegations ?? [],
  }
  const bytes = joinBytes(record)
  const joiners = o.joiners ?? o.owners.filter((p) => !o.before.policy.owners.includes(p.id))
  const joins: Join[] = []
  for (const p of joiners) {
    const keylog = await p.head()
    for (const device of p.devices) {
      const join = {
        person: p.id,
        keylog,
        key: device.publicKey,
        signature: await device.sign(bytes, ROTATION_NAMESPACE),
      }
      joins.push(o.tamper ? o.tamper(join, bytes) : join)
    }
  }
  record.joins = joins.toSorted((a, b) => (a.person + ' ' + a.key < b.person + ' ' + b.key ? -1 : 1))
  return rec(record, encodeRotation(record))
}

/** A resolve of the version after the step `before`. */
export async function resolve(o: {
  before: Step
  keep: string | null
  drop: string[]
  project?: string
  branch?: string
}): Promise<Rec<PolicyResolve>> {
  const record: PolicyResolve = {
    v: 1,
    kind: 'policy-resolve',
    project: o.project ?? PROJECT,
    branch: o.branch ?? BRANCH,
    chain: o.before.policy.chain ?? o.before.policy.id,
    version: o.before.version + 1,
    previousPolicy: o.before.policy.id,
    keep: o.keep,
    drop: o.drop.toSorted(),
  }
  return rec(record, encodeResolve(record))
}

/** The step that a valid change gives (with no warnings). */
export async function stepOf(valid: Rec<PolicyRotation>): Promise<Step> {
  return {
    version: valid.record.version,
    policy: { id: await policyId(valid.record.next), ...valid.record.next },
    rotation: valid.id,
    cut: { effectiveAfter: valid.record.effectiveAfter, from: valid.record.from },
    warnings: [],
  }
}

/**
 * One reader: it verifies each copy, merges them (`trusted` first, then `offered`) and walks from `first`. A
 * copy is a log (its source is 'offered <n>') or `{ log, source }`.
 */
export async function read(o: {
  first: OwnerPolicy
  trusted: Signed[][]
  offered?: (Signed[] | { log: Signed[]; source: string })[]
  records: (Rec | Uint8Array)[]
  follow?: string[]
  trustFollow?: string[]
  checkpoint?: Checkpoint | null
  project?: string
  branch?: string
}) {
  const trusted = new Map<string, LogState>()
  for (const log of o.trusted) {
    const state = await verified(log)
    trusted.set(state.person, state)
  }
  const offered: OfferedLog[] = []
  for (const [i, copy] of (o.offered ?? []).entries()) {
    const { log, source } = Array.isArray(copy) ? { log: copy, source: `offered ${i}` } : copy
    offered.push({ state: await verified(log), source })
  }
  const merged = mergeLogs(trusted, offered)
  const walk = await followPolicy({
    first: o.first,
    records: o.records.map((r) => (r instanceof Uint8Array ? r : r.bytes)),
    logs: merged.logs,
    project: o.project ?? PROJECT,
    branch: o.branch ?? BRANCH,
    follow: o.follow ?? [],
    ...(o.trustFollow ? { trustFollow: o.trustFollow } : {}),
    checkpoint: o.checkpoint ?? null,
  })
  return { merged, walk }
}

/** The rotation of the top step of a valid walk, `undefined` for another answer. */
export const top = (walk: Walk): string | null | undefined =>
  walk.status === 'valid' ? walk.steps.at(-1)!.rotation : undefined

/** The context of `checkRotation` and `checkResolve` for these held records. */
export function context(before: Step, logs: ReadonlyMap<string, LogState>, records: Rec[] = []) {
  const changes = new Map<string, PolicyRotation>()
  const resolves = new Map<string, PolicyResolve>()
  for (const r of records)
    if (r.record.kind === 'policy-rotate') changes.set(r.id, r.record)
    else resolves.set(r.id, r.record)
  return { project: PROJECT, branch: BRANCH, before, logs, changes, resolves }
}

/** A (1 of 1) gives the project to C with the change X, cut at release 13. A has not anchored X yet. */
export async function transfer() {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  const s1 = firstStep(first)
  const X = await change({ before: s1, owners: [C], threshold: 1, from: 13 })
  return { A, C, first, s1, X }
}

/** {A, B} 1 of 2. A anchors X (owners {A, C}); the removed B anchors the rival Y (owners {B, D}). */
export async function removedRival() {
  const A = await Person.make('A')
  const B = await Person.make('B')
  const C = await Person.make('C')
  const D = await Person.make('D')
  const first = await firstPolicy([A, B], 1)
  const s1 = firstStep(first)
  const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 13 })
  const Y = await change({ before: s1, owners: [B, D], threshold: 1, from: 13 })
  await A.anchor(X)
  await B.anchor(Y)
  return { A, B, C, D, first, s1, X, Y }
}

/** A random number generator with a seed (mulberry32), so a random world is the same at each run. */
export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!
  const shuffle = <T>(xs: readonly T[]): T[] => {
    const s = [...xs]
    for (let i = s.length - 1; i > 0; i--) {
      const j = int(0, i)
      ;[s[i], s[j]] = [s[j]!, s[i]!]
    }
    return s
  }
  const sub = <T>(xs: readonly T[], min = 1, max = xs.length): T[] =>
    shuffle(xs).slice(0, int(Math.min(min, xs.length), Math.min(max, xs.length)))
  return { next, int, pick, shuffle, sub, chance: (p: number) => next() < p }
}
export type Rng = ReturnType<typeof rng>

/** A copy of a log of a random world: a snapshot of a person, or a fork. */
export type LogRef = { person: number; snap: number } | { fork: number }

/**
 * One event of a random world. Persons, records, nodes (steps) and forks are named by their number in the world,
 * so the same events can build the world again in another form (the executable model of the specification).
 */
export type RandomEvent =
  | { kind: 'person'; person: number; label: string }
  | { kind: 'first'; owners: number[]; threshold: number }
  | {
      kind: 'change'
      record: number
      base: number
      owners: number[]
      threshold: number
      from: number
      joiners?: number[]
      after?: number
      branch?: string
    }
  | { kind: 'resolve'; record: number; base: number; keep: number | null; drop: number[] }
  | { kind: 'anchor'; person: number; records: number[] }
  | { kind: 'fork'; fork: number; person: number; at: number; anchors?: number[] }
  | { kind: 'rotate'; person: number }
  | { kind: 'snap'; snap: number }

/** What a test sees of a random world: each event, and each reader with its answer. */
export type RandomWatch = {
  event?: (event: RandomEvent, world: RandomWorld) => void | Promise<void>
  read?: (read: RandomRead, answer: Answer, world: RandomWorld) => void | Promise<void>
}

/** The input of one reader of a random world. */
export type RandomRead = {
  label: string
  trusted: LogRef[]
  offered: LogRef[]
  records: number[]
  follow: number[]
  checkpoint: { sequence: number; rotation: number } | null
}

/**
 * A random world with real keys, real key logs and real record bytes. It takes its decisions from the order of
 * creation of persons and records, never from the order of their IDs, so one seed gives one world at each run.
 * `watch` sees each event and each reader with its answer (a differential test replays them in a model).
 */
export class RandomWorld {
  readonly persons: Person[] = []
  readonly records: Rec[] = []
  /** The steps that the records of the world would give: node 0 is the first step, then one for each change. */
  readonly nodes: { step: Step; record: number | null }[] = []
  readonly forks: Signed[][] = []
  /** For each snapshot, the log of each person at that time. */
  readonly snaps: Signed[][][] = []
  first!: OwnerPolicy
  private readonly states = new WeakMap<Signed, LogState | null>()

  readonly r: Rng
  readonly watch: RandomWatch

  constructor(r: Rng, watch: RandomWatch = {}) {
    this.r = r
    this.watch = watch
  }

  private emit(event: RandomEvent) {
    return this.watch.event?.(event, this)
  }

  get changes(): number[] {
    return this.records.flatMap((item, i) => (item.record.kind === 'policy-rotate' ? [i] : []))
  }

  /** The records for `main`: each resolve, and each change that is not for another branch. */
  get main(): number[] {
    return this.records.flatMap((item, i) => (item.record.branch === BRANCH ? [i] : []))
  }

  get resolves(): number[] {
    return this.records.flatMap((item, i) => (item.record.kind === 'policy-resolve' ? [i] : []))
  }

  /** The persons with these IDs, in the order of creation. An ID twice gives the person twice. */
  personsOf(list: readonly string[]): number[] {
    return list
      .flatMap((id) => {
        const i = this.persons.findIndex((p) => p.id === id)
        return i < 0 ? [] : [i]
      })
      .toSorted((a, b) => a - b)
  }

  async person(label: string): Promise<number> {
    const i = this.persons.length
    this.persons.push(await Person.make(label))
    await this.emit({ kind: 'person', person: i, label })
    return i
  }

  async firstPolicy(owners: number[], threshold: number): Promise<void> {
    this.first = await firstPolicy(
      owners.map((i) => this.persons[i]!),
      threshold,
    )
    this.nodes.push({ step: firstStep(this.first), record: null })
    await this.emit({ kind: 'first', owners, threshold })
  }

  /**
   * A change after the node `base`. Its cut is `{ relId(after), from }` (by default `after = from - 1`). It gives
   * the number of the record, or nothing when it would change nothing. A change for another branch than `main`
   * gives no node: the walks of the world are for `main`.
   */
  async change(
    base: number,
    owners: number[],
    threshold: number,
    from: number,
    joiners?: number[],
    after?: number,
    branch: string = BRANCH,
  ) {
    const before = this.nodes[base]!.step
    const next = ids(owners.map((i) => this.persons[i]!))
    if (next.join() === before.policy.owners.join() && threshold === before.policy.threshold) return undefined
    const made = await change({
      before,
      owners: owners.map((i) => this.persons[i]!),
      threshold,
      from,
      ...(after === undefined ? {} : { effectiveAfter: relId(after) }),
      ...(joiners ? { joiners: joiners.map((i) => this.persons[i]!) } : {}),
      branch,
    })
    const record = this.records.length
    this.records.push(made)
    if (branch === BRANCH) this.nodes.push({ step: await stepOf(made), record })
    await this.emit({
      kind: 'change',
      record,
      base,
      owners,
      threshold,
      from,
      ...(joiners ? { joiners } : {}),
      ...(after === undefined ? {} : { after }),
      ...(branch === BRANCH ? {} : { branch }),
    })
    return record
  }

  async resolve(base: number, keep: number | null, drop: number[]): Promise<number> {
    const made = await resolve({
      before: this.nodes[base]!.step,
      keep: keep === null ? null : this.records[keep]!.id,
      drop: drop.map((i) => this.records[i]!.id),
    })
    const record = this.records.length
    this.records.push(made)
    await this.emit({ kind: 'resolve', record, base, keep, drop })
    return record
  }

  /** One entry of `person` that anchors each record. */
  async anchor(person: number, records: number[]): Promise<void> {
    await this.persons[person]!.anchor(...records.map((i) => this.records[i]!))
    await this.emit({ kind: 'anchor', person, records })
  }

  /** One entry that anchors the record, unless the log anchors it already (two equal records have one ID). */
  async approve(person: number, record: number): Promise<void> {
    if (!this.anchored(person, record)) await this.anchor(person, [record])
  }

  /** The records of the list that the log of the person does not anchor, one for each ID. */
  fresh(person: number, records: number[]): number[] {
    const id = (i: number) => this.records[i]!.id
    return records.filter((i, n, list) => list.findIndex((j) => id(j) === id(i)) === n && !this.anchored(person, i))
  }

  /** Is the record anchored in the log of the person? */
  anchored(person: number, record: number): boolean {
    const id = this.records[record]!.id
    return this.persons[person]!.log.some(({ bytes }) => {
      const anchors = (decodeRecord(bytes) as { anchors?: Anchor[] }).anchors ?? []
      return anchors.some((a) => a.id === id)
    })
  }

  async fork(person: number, at: number, anchors?: number[]): Promise<void> {
    const fork = this.forks.length
    this.forks.push(
      await this.persons[person]!.fork(at, anchors ? { anchors: anchors.map((i) => this.records[i]!) } : {}),
    )
    await this.emit({ kind: 'fork', fork, person, at, ...(anchors ? { anchors } : {}) })
  }

  async rotate(person: number): Promise<void> {
    await this.persons[person]!.rotateRecovery()
    await this.emit({ kind: 'rotate', person })
  }

  /** A snapshot of the log of each person. It gives its number. */
  async snap(): Promise<number> {
    const snap = this.snaps.length
    this.snaps.push(this.persons.map((p) => p.snap()))
    await this.emit({ kind: 'snap', snap })
    return snap
  }

  log(ref: LogRef): Signed[] {
    return 'fork' in ref ? this.forks[ref.fork]! : this.snaps[ref.snap]![ref.person]!
  }

  /** The verified state of a copy, or null when `verifyLog` refuses it. A log is known by its last entry. */
  async state(log: readonly Signed[]): Promise<LogState | null> {
    const last = log.at(-1)!
    if (this.states.has(last)) return this.states.get(last)!
    const result = await verifyLog(log)
    const state = result.status === 'valid' ? result.state : null
    this.states.set(last, state)
    return state
  }

  /**
   * One reader: the trusted copies (each valid), the offered copies that `verifyLog` accepts (the caller drops
   * the others, rule L1 of docs/packages/protocol/policy-change.md), then the walk.
   */
  async read(o: RandomRead) {
    const trusted = new Map<string, LogState>()
    for (const ref of o.trusted) {
      const state = (await this.state(this.log(ref)))!
      trusted.set(state.person, state)
    }
    const offered: OfferedLog[] = []
    for (const ref of o.offered) {
      const state = await this.state(this.log(ref))
      // The source names the copy, not its place in the list, so a text does not depend on the order.
      const source = 'fork' in ref ? `fork ${ref.fork}` : `snapshot ${ref.snap} of person ${ref.person}`
      if (state) offered.push({ state, source })
    }
    const merged = mergeLogs(trusted, offered)
    const follow = o.follow.map((i) => this.records[i]!.id).toSorted()
    const checkpoint = o.checkpoint && {
      id: relId(o.checkpoint.sequence)!,
      sequence: o.checkpoint.sequence,
      rotation: this.records[o.checkpoint.rotation]!.id,
      segment: null,
    }
    const walk = await followPolicy({
      first: this.first,
      records: o.records.map((i) => this.records[i]!.bytes),
      logs: merged.logs,
      project: PROJECT,
      branch: BRANCH,
      follow,
      checkpoint,
    })
    const answer = { merged, walk }
    await this.watch.read?.(o, answer, this)
    return answer
  }

  /** The record numbers of these IDs, in the order of creation (an ID of two equal records gives the first). */
  recordsOf(list: readonly string[]): number[] {
    return list.map((id) => this.records.findIndex((item) => item.id === id)).toSorted((a, b) => a - b)
  }
}

/**
 * Random events of the free generator of the model (persons, owners, thresholds, changes with or without joins,
 * anchors, resolves, forks of logs, new recovery keys). The first call makes 3 to 5 persons and a first policy.
 */
export async function freeEvents(w: RandomWorld, events?: number, dense = false): Promise<void> {
  const r = w.r
  if (!w.persons.length) {
    const n = r.int(3, 5)
    for (let i = 0; i < n; i++) await w.person('P' + i)
    const owners = r.sub(
      w.persons.map((_, i) => i),
      1,
      3,
    )
    await w.firstPolicy(
      owners.toSorted((a, b) => a - b),
      r.int(1, owners.length),
    )
    await w.snap()
  }
  const persons = w.persons.map((_, i) => i)
  // `dense`: more resolves and anchors, so resolves that disagree, CONTESTED drops and picks are common.
  const k = events ?? (dense ? r.int(10, 24) : r.int(6, 18))
  const kinds = dense
    ? ['change', 'change', 'anchor', 'anchor', 'anchor', 'anchor', 'anchor', 'resolve', 'resolve', 'fork', 'rotate']
    : ['change', 'change', 'anchor', 'anchor', 'anchor', 'resolve', 'fork', 'rotate']
  for (let e = 0; e < k; e++) {
    const kind = r.pick(kinds)
    if (kind === 'change') {
      const base = r.chance(0.5) ? 0 : r.int(0, w.nodes.length - 1)
      const owners = r.sub(persons, 1, 3).toSorted((a, b) => a - b)
      const threshold = r.int(1, owners.length)
      const from = (w.nodes[base]!.step.cut?.from ?? 0) + r.int(0, 3)
      const joiners = r.chance(0.9) ? undefined : []
      // Dense: some cuts name another release before `from` (step 4.3 of the walk compares `effectiveAfter` at one
      // `from`).
      const after = dense && from > 1 && r.chance(0.15) ? from - 2 : undefined
      // Some changes are for the branch dev: they take another slot, so they never touch a walk of main (I5).
      const branch = r.chance(0.15) ? 'dev' : BRANCH
      if ((await w.change(base, owners, threshold, from, joiners, after, branch)) === undefined) continue
    } else if (kind === 'anchor') {
      const recs = [...w.changes, ...w.resolves]
      if (!recs.length) continue
      const chosen = r.pick(recs)
      const record = w.records[chosen]!.record
      // Most anchors come from an owner of the policy before, or of a policy that a resolve keeps or drops.
      const before = w.nodes.find((n) => n.step.policy.id === record.previousPolicy)?.step.policy.owners ?? []
      const extra =
        record.kind === 'policy-resolve'
          ? w.changes
              .filter((c) => record.drop.includes(w.records[c]!.id) || record.keep === w.records[c]!.id)
              .flatMap((c) => (w.records[c]!.record as PolicyRotation).next.owners)
          : []
      const pool = w.personsOf([...before, ...extra])
      const p = pool.length && r.chance(0.85) ? r.pick(pool) : r.pick(persons)
      const fresh = w.fresh(p, [chosen, ...(r.chance(0.2) ? [r.pick(recs)] : [])])
      if (fresh.length) await w.anchor(p, fresh)
    } else if (kind === 'resolve') {
      const base = r.int(0, w.nodes.length - 1)
      const at = w.changes.filter((c) => w.records[c]!.record.version === w.nodes[base]!.step.version + 1)
      if (!at.length) continue
      const keep = r.chance(0.5) ? r.pick(at) : null
      const rest = at.filter((c) => c !== keep)
      if (!rest.length) continue
      await w.resolve(base, keep, r.sub(rest, 1, 2))
    } else if (kind === 'fork') {
      const p = r.pick(persons)
      const length = w.persons[p]!.log.length
      if (length < 2) continue
      const recs = w.changes
      const at = r.int(1, length - 1)
      await w.fork(p, at, recs.length && r.chance(0.6) ? [r.pick(recs)] : undefined)
    } else await w.rotate(r.pick(persons))
    await w.snap()
  }
}

/** The reader of the free generator: some trusted snapshots, each current log and fork offered, a random `follow`. */
export function freeReader(w: RandomWorld, label: string): RandomRead {
  const r = w.r
  const last = w.snaps.length - 1
  const trusted = w.persons.flatMap((_, person) => (r.chance(0.6) ? [{ person, snap: r.int(0, last) }] : []))
  const offered: LogRef[] = [
    ...w.persons.map((_, person) => ({ person, snap: last })),
    ...w.forks.map((_, fork) => ({ fork })),
  ]
  const records = [...w.changes, ...w.resolves]
  const follow = r.chance(0.4) ? r.sub(w.changes, 0, 2) : []
  return { label, trusted, offered, records, follow, checkpoint: null }
}

/**
 * The honest generator of the model: 1 to 3 changes, each approved by all owners before it, some after an
 * abandoned change that a resolve drops. A hostile owner may anchor a secret rival before the honest change.
 * Then a party below the threshold of the top step (the adversary) adds changes, anchors, resolves and forks
 * (an honest log only with an OLD recovery key). The answer names the honest records, the records of the
 * adversary, the top change and the snapshot of the honest logs.
 */
export async function honestEvents(w: RandomWorld) {
  const r = w.r
  const n = r.int(4, 6)
  for (let i = 0; i < n; i++) await w.person('H' + i)
  const persons = w.persons.map((_, i) => i)
  const owners0 = r.sub(persons, 1, 3).toSorted((a, b) => a - b)
  await w.firstPolicy(owners0, r.int(1, owners0.length))
  const honest: number[] = []
  const secret: { record: number; by: number[] }[] = []
  const hostile = new Set(persons.filter(() => r.chance(0.35)))
  let cur = 0
  const rounds = r.int(1, 3)
  const same = (owners: number[], threshold: number, step: Step) =>
    ids(owners.map((i) => w.persons[i]!)).join() === step.policy.owners.join() && threshold === step.policy.threshold
  for (let i = 0; i < rounds; i++) {
    const step = w.nodes[cur]!.step
    const before = w.personsOf(step.policy.owners)
    const from = (step.cut?.from ?? 0) + 3
    if (r.chance(0.5)) {
      // An abandoned change, then a resolve that drops it, approved by the owners before and of its next policy.
      const owners = r.sub(persons, 1, 3).toSorted((a, b) => a - b)
      const threshold = r.int(1, owners.length)
      if (!same(owners, threshold, step)) {
        const abandoned = (await w.change(cur, owners, threshold, from))!
        honest.push(abandoned)
        for (const p of r.sub(before, 1).toSorted((a, b) => a - b)) await w.approve(p, abandoned)
        const dropped = await w.resolve(cur, null, [abandoned])
        honest.push(dropped)
        const next = (w.records[abandoned]!.record as PolicyRotation).next.owners
        for (const p of [...new Set([...before, ...w.personsOf(next)])].toSorted((a, b) => a - b))
          await w.approve(p, dropped)
      }
    }
    const pre = before.filter((p) => hostile.has(p))
    if (pre.length && r.chance(0.4)) {
      const owners = r.sub([...hostile], 1, 2).toSorted((a, b) => a - b)
      if (!same(owners, 1, step)) {
        const rival = (await w.change(cur, owners, 1, from))!
        for (const p of pre) await w.approve(p, rival)
        secret.push({ record: rival, by: pre })
      }
    }
    let owners = r.sub(persons, 1, 3).toSorted((a, b) => a - b)
    let threshold = r.int(1, owners.length)
    if (same(owners, threshold, step)) {
      owners = persons
      threshold = 1
    }
    const x = (await w.change(cur, owners, threshold, from))!
    honest.push(x)
    for (const p of before) await w.approve(p, x)
    for (const p of persons) if (r.chance(0.2)) await w.rotate(p)
    cur = w.nodes.findIndex((node) => node.record === x)
  }
  const topNode = w.nodes[cur]!
  const trusted = await w.snap()
  return { honest, secret, hostile, top: topNode, trusted }
}

/** The adversary of the honest generator: below the threshold of the top step. */
export async function adversaryEvents(w: RandomWorld, h: Awaited<ReturnType<typeof honestEvents>>) {
  const r = w.r
  const persons = w.persons.map((_, i) => i)
  const topOwners = w.personsOf(h.top.step.policy.owners)
  let adv = persons.filter((p) => h.hostile.has(p))
  while (adv.filter((p) => topOwners.includes(p)).length >= h.top.step.policy.threshold)
    adv = adv.filter((p) => !topOwners.includes(p) || r.chance(0.3)).slice(0, -1)
  const advSet = new Set(adv)
  const advRecords = h.secret.filter((s) => s.by.every((p) => advSet.has(p))).map((s) => s.record)
  const forks: number[] = []
  const nodes = w.nodes.map((_, i) => i)
  const count = r.int(3, 8)
  for (let a = 0; a < count && adv.length; a++) {
    const kind = r.pick(['change', 'anchor', 'anchor', 'resolve', 'fork'])
    if (kind === 'change') {
      const base = r.pick(nodes)
      const step = w.nodes[base]!.step
      const pool = [...new Set([...adv, ...w.personsOf(step.policy.owners)])].toSorted((x, y) => x - y)
      const o = r.sub(pool, 1, 2).toSorted((x, y) => x - y)
      const joiners = o.filter((p) => !step.policy.owners.includes(w.persons[p]!.id) && advSet.has(p))
      const from = (step.cut?.from ?? 0) + r.int(0, 3)
      const made = await w.change(base, o, 1, from, joiners)
      if (made === undefined) continue
      advRecords.push(made)
      nodes.push(w.nodes.length - 1)
    } else if (kind === 'anchor') {
      const recs = [...advRecords, ...h.honest]
      const p = r.pick(adv)
      const fresh = w.fresh(p, r.sub(recs, 1, 2))
      if (fresh.length) await w.anchor(p, fresh)
    } else if (kind === 'resolve') {
      const base = r.pick(nodes)
      const version = w.nodes[base]!.step.version + 1
      const at = [...h.honest, ...advRecords].filter((i) => {
        const record = w.records[i]!.record
        return record.kind === 'policy-rotate' && record.version === version
      })
      if (!at.length) continue
      const keep = r.chance(0.5) ? r.pick(at) : null
      const rest = at.filter((i) => i !== keep)
      if (!rest.length) continue
      const made = await w.resolve(base, keep, r.sub(rest, 1, 2))
      advRecords.push(made)
      for (const p of adv) if (r.chance(0.8)) await w.approve(p, made)
    } else {
      // A fork of an honest log needs an OLD recovery key; the adversary forks its own logs at any entry.
      const p = r.pick(persons)
      const person = w.persons[p]!
      if (person.log.length < 2) continue
      const at = r.int(1, person.log.length - 1)
      if (!advSet.has(p) && person.nextKeys[at - 1] === person.nextKeys.at(-1)) continue
      const recs = advRecords
      forks.push(w.forks.length)
      await w.fork(p, at, recs.length ? [r.pick(recs)] : undefined)
    }
  }
  const current = await w.snap()
  return { adv, advRecords, forks, current }
}

type Answer = { merged: ReturnType<typeof mergeLogs>; walk: Walk }

/** The answer of a reader in a form that does not depend on the order of a map: the merged heads and the walk. */
export const answerText = (a: Answer) =>
  JSON.stringify({
    logs: [...a.merged.logs].map(([person, state]) => [person, state.head]).toSorted(),
    forked: a.merged.forked,
    walk: a.walk,
  })

/**
 * The text of the reason of a step 5 answer tells its case. `off-chain`: a link is not held; `dropped`: a
 * resolve drops it; `unpicked`: the person follows another rival; `no-longer`: else.
 */
export function step5(walk: Walk): 'off-chain' | 'dropped' | 'unpicked' | 'no-longer' | undefined {
  if (walk.status !== 'cannot-verify') return undefined
  if (walk.reason.startsWith('The change of owners of the last accepted release is not on the chain'))
    return 'off-chain'
  if (walk.reason.startsWith('A resolve record drops the change of owners')) return 'dropped'
  if (walk.reason.startsWith('You accepted a release under the change of owners')) return 'unpicked'
  if (/^The change of owners stmt1:[0-9a-f]{64} that you accepted no longer counts here\./.test(walk.reason))
    return 'no-longer'
  return undefined
}

/**
 * One world of the free generator and its invariants on the real code. A fault or a note about an invariant starts
 * with its name in this list (`I4` alone for both I4a and I4b):
 * - I1: each step of a valid walk has anchors of a threshold of the owners of the step before.
 * - I3: the answer (also each text) does not depend on the order of the trusted copies, the offered copies and
 *   the records.
 * - I4a: at a conflict, `owners follow` of a rival is accepted, and the walk with that pick has no conflict at
 *   that version. I4b (counted only, not a fault): later records make a conflict again there.
 * - I5: the changes for the branch dev change nothing for a reader of main, also when the owners anchored them.
 */
export async function freeRun(seed: number, watch: RandomWatch = {}, dense = false) {
  const w = new RandomWorld(rng(dense ? seed * 104_729 + 7 : seed), watch)
  const r = w.r
  const faults: string[] = []
  const notes: string[] = []
  await freeEvents(w, undefined, dense)
  const reader = freeReader(w, 'base')
  const base = await w.read(reader)
  const shuffled = async (o: RandomRead, times: number) => {
    const first = answerText(await w.read(o))
    for (let t = 0; t < times; t++) {
      const other = answerText(
        await w.read({
          ...o,
          label: 'shuffled',
          trusted: r.shuffle(o.trusted),
          offered: r.shuffle(o.offered),
          records: r.shuffle(o.records),
        }),
      )
      if (other !== first) {
        faults.push(`I3: another order gives another answer: ${first.slice(0, 300)} / ${other.slice(0, 300)}`)
        return
      }
    }
  }
  await shuffled(reader, 4)
  if (w.main.length < reader.records.length) {
    notes.push('I5 tried')
    const main = await w.read({
      ...reader,
      label: 'main only',
      records: reader.records.filter((i) => w.main.includes(i)),
    })
    if (answerText(main) !== answerText(base)) faults.push('I5: a change for dev changes the walk of main')
  }
  if (dense && w.changes.length) {
    // A reader with a checkpoint under a random change and a random pick of changes and resolves.
    const c = r.pick(w.changes)
    const from = (w.records[c]!.record as PolicyRotation).from
    await shuffled(
      {
        ...reader,
        label: 'checkpoint',
        follow: r.sub([...w.changes, ...w.resolves], 0, 3),
        checkpoint: { sequence: from + r.int(0, 2), rotation: c },
      },
      2,
    )
  }
  if (base.walk.status === 'valid') {
    const steps = base.walk.steps
    for (let i = 1; i < steps.length; i++) {
      const before = steps[i - 1]!.policy
      const n = before.owners.filter((o) => {
        const log = base.merged.logs.get(o)
        return log !== undefined && anchoredAt(log, steps[i]!.rotation!) >= 0
      }).length
      if (n < before.threshold) faults.push(`I1: step ${i} has ${n} anchors, below ${before.threshold}`)
    }
  }
  const free = await w.read({ ...reader, label: 'no follow', follow: [] })
  if (free.walk.status === 'conflict') {
    const conflict = free.walk
    notes.push('I4 tried')
    const pick = r.pick(w.recordsOf(conflict.ids))
    // `owners follow <id>`: the pick replaces each other ID of its version; the walk without a pick at that
    // version must answer `conflict` there with the pick as a rival.
    const version = w.records[pick]!.record.version
    const without = reader.follow.filter((i) => w.records[i]!.record.version !== version && i !== pick)
    const check = await w.read({ ...reader, label: 'follow check', follow: without })
    if (
      check.walk.status !== 'conflict' ||
      check.walk.version !== version ||
      !check.walk.ids.includes(w.records[pick]!.id)
    )
      faults.push(`I4a: owners follow refuses the rival ${w.records[pick]!.id} of version ${version}`)
    else {
      const follow = [...without, pick]
      const after = await w.read({ ...reader, label: 'after follow', follow })
      if (after.walk.status === 'conflict' && after.walk.version === version) {
        // The pick must end its own conflict. A resolve conflict, then a conflict of two changes at the same
        // version, needs a second pick of that version, which `owners follow` cannot write: counted.
        if (after.walk.ids.includes(w.records[pick]!.id))
          faults.push(`I4a: after owners follow, the same conflict at version ${version}: ${after.walk.reason}`)
        else notes.push('I4a second conflict at the version')
      }
      await freeEvents(w, r.int(2, 6), dense)
      const last = w.snaps.length - 1
      const later = await w.read({
        ...reader,
        label: 'later',
        offered: [...w.persons.map((_, person) => ({ person, snap: last })), ...w.forks.map((_, fork) => ({ fork }))],
        records: [...w.changes, ...w.resolves],
        follow,
      })
      if (later.walk.status === 'conflict' && later.walk.version === version) notes.push('I4b conflict again')
    }
  }
  notes.push('A ' + base.walk.status)
  return { faults, notes }
}

/**
 * One world of the honest generator and the invariant I2 on the real code: a party below the threshold of the
 * top step T never moves a reader off T. With a checkpoint under T the walk is never valid without T, never
 * stops for ever (a link that is not held) and never resets; without a checkpoint it is never valid without T.
 */
export async function honestRun(seed: number, watch: RandomWatch = {}) {
  const w = new RandomWorld(rng(seed * 7919 + 13), watch)
  const r = w.r
  const faults: string[] = []
  const notes: string[] = []
  const h = await honestEvents(w)
  const trusted = w.persons.map((_, person) => ({ person, snap: h.trusted }))
  const honest = await w.read({
    label: 'honest',
    trusted,
    offered: [],
    records: h.honest,
    follow: [],
    checkpoint: null,
  })
  if (top(honest.walk) !== h.top.step.rotation) {
    notes.push('B honest walk not at the top')
    return { faults, notes }
  }
  const a = await adversaryEvents(w, h)
  const offered: LogRef[] = [
    ...w.persons.map((_, person) => ({ person, snap: a.current })),
    ...a.forks.map((fork) => ({ fork })),
  ]
  const all = [...h.honest, ...a.advRecords]
  const T = h.top.step
  const withCheckpoint = await w.read({
    label: 'checkpoint under T',
    trusted,
    offered,
    records: r.shuffle(all),
    follow: [],
    checkpoint: { sequence: T.cut!.from, rotation: h.top.record! },
  })
  const without = await w.read({
    label: 'no checkpoint',
    trusted,
    offered,
    records: r.shuffle(all),
    follow: [],
    checkpoint: null,
  })
  const on = (walk: Walk) => walk.status === 'valid' && walk.steps.some((s) => s.rotation === T.rotation)
  if (withCheckpoint.walk.status === 'valid' && !on(withCheckpoint.walk)) faults.push('I2move: the walk left T')
  const kind = step5(withCheckpoint.walk)
  if (kind === 'off-chain') faults.push('I2permStop: ' + (withCheckpoint.walk as { reason: string }).reason)
  if (kind === 'dropped' || kind === 'unpicked')
    faults.push('I2resetMove: ' + (withCheckpoint.walk as { reason: string }).reason)
  if (without.walk.status === 'valid' && !on(without.walk)) faults.push('I2moveNoCp: the walk left T')
  notes.push('B ' + withCheckpoint.walk.status)
  return { faults, notes }
}
