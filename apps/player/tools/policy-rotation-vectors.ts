/**
 * Writes the test vectors of a change of owners for [[../../../packages/protocol/src/modules/release/_domain/rotation.ts]]
 * to packages/protocol/test-vectors/policy-rotation-v1.json.
 * Run from the root: node apps/player/tools/policy-rotation-vectors.ts, then format the file with oxfmt.
 *
 * Persons with real key logs approve changes and resolves with anchors. Each case gives a reader: the logs that it
 * trusts, the copies that it gets, the records, `follow` and a checkpoint. The tool runs `mergeLogs`,
 * `followPolicy` and, for some cases, `checkRotation` or `checkResolve`, checks each answer against the outcome
 * of the specification and only then writes the file. Each run makes other keys, so the bytes of the file change
 * and its tests still hold.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  mergeLogs,
  verifyLog,
  type Anchor,
  type Entry,
  type Forked,
  type LogState,
  type OfferedLog,
  type Signed,
} from '@xpscapes/protocol/keylog'
import { policyId, policyOrder, type PolicyContent } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import {
  checkResolve,
  checkRotation,
  decodeResolve,
  decodeRotation,
  encodeResolve,
  encodeRotation,
  followPolicy,
  joinBytes,
  ROTATION_NAMESPACE,
  slotOf,
  type Checkpoint,
  type Join,
  type PolicyResolve,
  type PolicyRotation,
  type ResolveCheck,
  type RotationCheck,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
import { testKey, type TestKey } from '@xpscapes/protocol/testing'

const PROJECT = 'project1:policy-rotation'
const BRANCH = 'main'
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const stmt = async (word: string) => recordId('stmt1', new TextEncoder().encode(word))
/** The ID of the test release with this sequence: a statement ID made from the word `release-<n>`. */
const releaseIds = new Map<number, string>()
for (let n = 0; n < 100; n++) releaseIds.set(n, await stmt('release-' + n))
const relId = (n: number) => releaseIds.get(n)!

// ---------------------------------------------------------------- the world

type Rec = { id: string; slot: string; bytes: Uint8Array }

/** A person: a key log with one device and one rotation key, which each new entry commits again. */
class Person {
  devices: TestKey[] = [testKey()]
  log: Signed[] = []
  nextKeys: TestKey[] = [testKey('sk-ed25519')]
  id = ''

  static async make(): Promise<Person> {
    const p = new Person()
    const entry: Entry = {
      v: 1,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: p.devices.map((d) => d.publicKey),
      next: [await commitment(p.nextKeys[0]!.publicKey)],
      reveal: null,
      retain: [],
      suites: ['ssh-ed25519'],
    }
    const bytes = encodeEntry(entry)
    p.log = [{ bytes, signatures: p.devices.map((d) => d.sign(bytes, KEYLOG_NAMESPACE)) }]
    p.id = await recordId('keylog1', bytes)
    return p
  }

  head(): Promise<string> {
    return recordId('keylog1', this.log.at(-1)!.bytes)
  }

  /** An entry after entry `at - 1`, signed by `signer` (by default the rotation key that entry committed). */
  async entryAfter(
    at: number,
    o: { anchors?: Rec[]; devices?: TestKey[]; next?: TestKey; signer?: TestKey } = {},
  ): Promise<Signed> {
    const reveal = this.nextKeys[at - 1]!
    const devices = o.devices ?? this.devices
    const entry: Entry = {
      v: 1,
      kind: 'rotation',
      seq: at,
      previous: await recordId('keylog1', this.log[at - 1]!.bytes),
      devices: devices.map((d) => d.publicKey),
      next: [await commitment((o.next ?? reveal).publicKey)],
      reveal: reveal.publicKey,
      retain: [],
      suites: ['ssh-ed25519'],
    }
    if (o.anchors)
      entry.anchors = o.anchors.map(({ id, slot }): Anchor => ({ id, slot })).toSorted((a, b) => (a.id < b.id ? -1 : 1))
    const bytes = encodeEntry(entry)
    return { bytes, signatures: [(o.signer ?? reveal).sign(bytes, KEYLOG_NAMESPACE)] }
  }

  async append(o: { anchors?: Rec[]; devices?: TestKey[]; next?: TestKey } = {}): Promise<void> {
    const at = this.log.length
    this.log = [...this.log, await this.entryAfter(at, o)]
    this.nextKeys[at] = o.next ?? this.nextKeys[at - 1]!
    if (o.devices) this.devices = o.devices
  }

  anchor(...records: Rec[]): Promise<void> {
    return this.append({ anchors: records })
  }

  /** A copy of the log cut at `at` with another entry `at`. */
  async fork(at: number, o: { anchors?: Rec[]; signer?: TestKey; devices?: TestKey[] } = {}): Promise<Signed[]> {
    return [...this.log.slice(0, at), await this.entryAfter(at, o)]
  }
}

const persons = async (n: number) => Promise.all(Array.from({ length: n }, () => Person.make()))
const idsOf = (list: Person[]) => policyOrder(list.map((p) => p.id))

async function firstPolicy(owners: Person[], threshold: number, extra: Partial<PolicyContent> = {}) {
  const content: PolicyContent = { owners: idsOf(owners), threshold, ...extra }
  return { id: await policyId(content), ...content } as OwnerPolicy
}
const firstStep = (policy: OwnerPolicy): Step => ({ version: 1, policy, rotation: null, cut: null, warnings: [] })

async function rec(record: PolicyRotation | PolicyResolve): Promise<Rec> {
  const bytes = record.kind === 'policy-rotate' ? encodeRotation(record) : encodeResolve(record)
  return { id: await recordId('stmt1', bytes), slot: await slotOf(record), bytes }
}

/**
 * A change for one branch (by default `main`) after `before`: each new owner (or each of `joiners`) joins with
 * each device of the head.
 */
async function change(o: {
  before: Step
  owners: Person[]
  threshold: number
  from: number
  project?: string
  branch?: string
  joiners?: Person[]
  extra?: Partial<PolicyContent>
  previousPolicy?: string
}): Promise<Rec> {
  const chain = o.before.policy.chain ?? o.before.policy.id
  const version = o.before.version + 1
  const record: PolicyRotation = {
    v: 1,
    kind: 'policy-rotate',
    project: o.project ?? PROJECT,
    branch: o.branch ?? BRANCH,
    effectiveAfter: o.from === 0 ? null : relId(o.from - 1),
    from: o.from,
    chain,
    version,
    previousRotation: o.before.rotation,
    previousPolicy: o.previousPolicy ?? o.before.policy.id,
    next: { owners: idsOf(o.owners), threshold: o.threshold, version, chain, ...o.extra },
    joins: [],
  }
  const bytes = joinBytes(record)
  const joins: Join[] = []
  for (const p of o.joiners ?? o.owners.filter((q) => !o.before.policy.owners.includes(q.id)))
    for (const device of p.devices)
      joins.push({
        person: p.id,
        keylog: await p.head(),
        key: device.publicKey,
        signature: device.sign(bytes, ROTATION_NAMESPACE),
      })
  record.joins = joins.toSorted((a, b) => (a.person + ' ' + a.key < b.person + ' ' + b.key ? -1 : 1))
  return rec(record)
}

function resolve(before: Step, keep: string | null, drop: string[]): Promise<Rec> {
  return rec({
    v: 1,
    kind: 'policy-resolve',
    project: PROJECT,
    branch: BRANCH,
    chain: before.policy.chain ?? before.policy.id,
    version: before.version + 1,
    previousPolicy: before.policy.id,
    keep,
    drop: drop.toSorted(),
  })
}

async function stepOf(r: Rec): Promise<Step> {
  const c = decodeRotation(r.bytes)
  return {
    version: c.version,
    policy: { id: await policyId(c.next), ...c.next },
    rotation: r.id,
    cut: { effectiveAfter: c.effectiveAfter, from: c.from },
    warnings: [],
  }
}

// ---------------------------------------------------------------- the file

const logs = new Map<string, Signed[]>()
const records = new Map<string, Rec>()
const policies = new Map<string, OwnerPolicy>()

/** Keeps a copy of a log under a name and gives the name. */
const keepLog = (name: string, log: Signed[]) => {
  if (logs.has(name)) throw new Error('Two logs have the name ' + name)
  logs.set(name, [...log])
  return name
}
const keepRecord = (name: string, r: Rec) => {
  if (records.has(name)) throw new Error('Two records have the name ' + name)
  records.set(name, r)
  return r
}
const keepPolicy = (name: string, p: OwnerPolicy) => {
  policies.set(name, p)
  return p
}

type Want = {
  status: Walk['status']
  /** The name of the record of the top step, null for the first policy. */
  top?: string | null
  forked?: { at: number; kept: boolean }[]
  check?: RotationCheck['status']
  reason?: string
}
type CaseIn = {
  name: string
  policy: string
  trusted: string[]
  offered?: { log: string; source: string }[]
  records: string[]
  follow?: string[]
  checkpoint?: Checkpoint
  check?: { kind: 'rotation' | 'resolve'; record: string; before: Step; held: string[] }
  want: Want
}

async function stateOf(name: string): Promise<LogState> {
  const result = await verifyLog(logs.get(name)!)
  if (result.status !== 'valid') throw new Error(`The log ${name} is not valid: ${result.reason}`)
  return result.state
}

const caseOut: unknown[] = []
async function run(c: CaseIn) {
  const trusted = new Map<string, LogState>()
  for (const name of c.trusted) {
    const state = await stateOf(name)
    trusted.set(state.person, state)
  }
  const offered: OfferedLog[] = []
  for (const { log, source } of c.offered ?? []) offered.push({ state: await stateOf(log), source })
  const merged = mergeLogs(trusted, offered)
  const follow = (c.follow ?? []).map((name) => records.get(name)!.id).toSorted()
  const walk = await followPolicy({
    first: policies.get(c.policy)!,
    records: c.records.map((name) => records.get(name)!.bytes),
    logs: merged.logs,
    project: PROJECT,
    branch: BRANCH,
    follow,
    checkpoint: c.checkpoint ?? null,
  })
  let check: RotationCheck | ResolveCheck | undefined
  if (c.check) {
    const changes = new Map<string, PolicyRotation>()
    const resolves = new Map<string, PolicyResolve>()
    for (const name of c.check.held) {
      const r = records.get(name)!
      try {
        changes.set(r.id, decodeRotation(r.bytes))
      } catch {
        resolves.set(r.id, decodeResolve(r.bytes))
      }
    }
    const context = { project: PROJECT, branch: BRANCH, before: c.check.before, logs: merged.logs, changes, resolves }
    const bytes = records.get(c.check.record)!.bytes
    check = c.check.kind === 'rotation' ? await checkRotation(bytes, context) : await checkResolve(bytes, context)
  }
  // The outcome that the specification promises.
  const w = c.want
  const fail = (what: string) => {
    throw new Error(`${c.name}: ${what}: ${JSON.stringify({ walk, check, forked: merged.forked }).slice(0, 600)}`)
  }
  if (walk.status !== w.status) fail('walk ' + walk.status)
  if (w.top !== undefined) {
    const want = w.top === null ? null : records.get(w.top)!.id
    if (walk.status !== 'valid' || walk.steps.at(-1)!.rotation !== want) fail('another top')
  }
  const forked = merged.forked.map((f) => ({ at: f.at, kept: f.kept }))
  if (JSON.stringify(forked) !== JSON.stringify(w.forked ?? [])) fail('forked')
  if (w.check && check?.status !== w.check) fail('check')
  if (w.reason !== undefined) {
    const reason = check && 'reason' in check ? check.reason : 'reason' in walk ? walk.reason : ''
    if (reason !== w.reason) fail('reason')
  }
  caseOut.push({
    name: c.name,
    input: {
      policy: c.policy,
      trusted: c.trusted,
      offered: c.offered ?? [],
      records: c.records,
      follow,
      checkpoint: c.checkpoint ?? null,
    },
    mergeLogs: {
      logs: Object.fromEntries([...merged.logs].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([p, s]) => [p, s.head])),
      forked: merged.forked satisfies Forked[],
    },
    followPolicy: walk,
    ...(c.check ? { check: { ...c.check, answer: check } } : {}),
  })
}

// ---------------------------------------------------------------- the cases

// A (1 of 1) gives the project to C with X, cut at release 13.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const first = keepPolicy('transfer', await firstPolicy([A], 1))
  const s1 = firstStep(first)
  const X = keepRecord('transfer X', await change({ before: s1, owners: [C], threshold: 1, from: 13 }))
  keepLog('transfer A before', A.log)
  keepLog('transfer C', C.log)
  await run({
    name: 'a missing anchor',
    policy: 'transfer',
    trusted: ['transfer A before', 'transfer C'],
    records: ['transfer X'],
    check: { kind: 'rotation', record: 'transfer X', before: s1, held: ['transfer X'] },
    want: { status: 'valid', top: null, check: 'cannot-verify' },
  })
  await A.anchor(X)
  keepLog('transfer A', A.log)
  await run({
    name: 'replace an owner',
    policy: 'transfer',
    trusted: ['transfer A', 'transfer C'],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X' },
  })
  // The six rows of mergeLogs: rule L1 of docs/packages/protocol/policy-change.md.
  await A.append()
  keepLog('transfer A longer', A.log)
  await run({
    name: 'a second copy of a log: the same and an older copy keep the trusted copy',
    policy: 'transfer',
    trusted: ['transfer A', 'transfer C'],
    offered: [
      { log: 'transfer A', source: 'owners file' },
      { log: 'transfer A before', source: 'node' },
    ],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X' },
  })
  await run({
    name: 'a second copy of a log: newer copies on one chain give the longest',
    policy: 'transfer',
    trusted: ['transfer A before', 'transfer C'],
    offered: [
      { log: 'transfer A', source: 'owners file' },
      { log: 'transfer A longer', source: 'node' },
    ],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X' },
  })
  keepLog('transfer A fork 1', await A.fork(1))
  await run({
    name: 'a second copy of a log: a copy that differs from the trusted copy is ignored',
    policy: 'transfer',
    trusted: ['transfer A', 'transfer C'],
    offered: [{ log: 'transfer A fork 1', source: 'owners file' }],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X', forked: [{ at: 1, kept: true }] },
  })
  keepLog('transfer A fork 2', await A.fork(2, { devices: [testKey()] }))
  await run({
    name: 'a second copy of a log: two newer copies that differ keep the entries before the fork',
    policy: 'transfer',
    trusted: ['transfer A before', 'transfer C'],
    offered: [
      { log: 'transfer A longer', source: 'node' },
      { log: 'transfer A fork 2', source: 'owners file' },
    ],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X', forked: [{ at: 2, kept: true }] },
  })
  await run({
    name: 'a second copy of a log: with no trusted copy, copies on one chain give the longest',
    policy: 'transfer',
    trusted: ['transfer C'],
    offered: [
      { log: 'transfer A before', source: 'node' },
      { log: 'transfer A', source: 'owners file' },
    ],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X' },
  })
  await run({
    name: 'a second copy of a log: with no trusted copy, two copies that differ give no log',
    policy: 'transfer',
    trusted: ['transfer C'],
    offered: [
      { log: 'transfer A', source: 'owners file' },
      { log: 'transfer A fork 1', source: 'node' },
    ],
    records: ['transfer X'],
    want: { status: 'valid', top: null, forked: [{ at: 1, kept: false }] },
  })
  // A removed device after a join: C removes the device that signed the join.
  await C.append({ devices: [testKey()] })
  keepLog('transfer C new device', C.log)
  await run({
    name: 'a removed device after a join',
    policy: 'transfer',
    trusted: ['transfer A', 'transfer C new device'],
    records: ['transfer X'],
    want: { status: 'valid', top: 'transfer X' },
  })
}

// An anchor of a used recovery key: A anchors X, then commits a new rotation key; a thief of the old one forks.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  keepPolicy('old key', await firstPolicy([A], 1))
  const X = keepRecord(
    'old key X',
    await change({ before: firstStep(policies.get('old key')!), owners: [C], threshold: 1, from: 13 }),
  )
  keepLog('old key C', C.log)
  await A.anchor(X)
  const old = A.nextKeys[0]!
  await A.append({ next: testKey('sk-ed25519') })
  keepLog('old key A', A.log)
  keepLog('old key A forged', await A.fork(1, { signer: old }))
  await run({
    name: 'an anchor of a used recovery key: a reader that trusts the copy keeps it',
    policy: 'old key',
    trusted: ['old key A', 'old key C'],
    offered: [{ log: 'old key A forged', source: 'node' }],
    records: ['old key X'],
    want: { status: 'valid', top: 'old key X', forked: [{ at: 1, kept: true }] },
  })
  await run({
    name: 'an anchor of a used recovery key: a new reader with both copies has no log',
    policy: 'old key',
    trusted: ['old key C'],
    offered: [
      { log: 'old key A', source: 'owners file' },
      { log: 'old key A forged', source: 'node' },
    ],
    records: ['old key X'],
    want: { status: 'valid', top: null, forked: [{ at: 1, kept: false }] },
  })
}

// A adds C; a null first cut.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('add', await firstPolicy([A], 1)))
  const X = keepRecord('add X', await change({ before: s1, owners: [A, C], threshold: 1, from: 0 }))
  await A.anchor(X)
  keepLog('add A', A.log)
  keepLog('add C', C.log)
  await run({
    name: 'add an owner, with a null first cut',
    policy: 'add',
    trusted: ['add A', 'add C'],
    records: ['add X'],
    want: { status: 'valid', top: 'add X' },
  })
}

// {A, B} 2 of 2 goes to 1 of 2.
{
  const [A, B] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('threshold', await firstPolicy([A, B], 2)))
  const X = keepRecord('threshold X', await change({ before: s1, owners: [A, B], threshold: 1, from: 5 }))
  await A.anchor(X)
  await B.anchor(X)
  keepLog('threshold A', A.log)
  keepLog('threshold B', B.log)
  await run({
    name: 'a threshold change',
    policy: 'threshold',
    trusted: ['threshold A', 'threshold B'],
    records: ['threshold X'],
    want: { status: 'valid', top: 'threshold X' },
  })
}

// Form checks: each needs no anchor.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  keepLog('form A', A.log)
  keepLog('form C', C.log)
  const forms: [string, Partial<PolicyContent>, Partial<Parameters<typeof change>[0]>, string][] = [
    ['a missing join', {}, { owners: [C], joiners: [] }, `The new owner ${C.id} did not join the change.`],
    [
      'a floor: requireAttested',
      { requireAttested: true },
      { owners: [A, C] },
      'The change turns off requireAttested. A change can never turn it off.',
    ],
    [
      'a floor: requireSourceTree',
      { requireSourceTree: true },
      { owners: [A, C] },
      'The change turns off requireSourceTree. A change can never turn it off.',
    ],
    [
      'a floor: forbidGuardians',
      {},
      { owners: [A, C], extra: { forbidGuardians: false } },
      'The change allows guardians. A change can never allow them again.',
    ],
    ['a change that changes nothing', {}, { owners: [A] }, 'The change does not change the policy.'],
    ['another project', {}, { owners: [C], project: 'project1:other' }, 'The change of owners is for another project.'],
    ['another branch', {}, { owners: [C], branch: 'dev' }, 'The change of owners is not for this branch.'],
  ]
  for (const [name, firstExtra, o, reason] of forms) {
    const s1 = firstStep(keepPolicy(name, await firstPolicy([A], 1, firstExtra)))
    keepRecord(name, await change({ before: s1, owners: [], threshold: 1, from: 13, ...o }))
    await run({
      name,
      policy: name,
      trusted: ['form A', 'form C'],
      records: [name],
      check: { kind: 'rotation', record: name, before: s1, held: [name] },
      want: { status: 'valid', top: null, check: 'invalid', reason },
    })
  }
}

// A gap and a wrong order: X2 then X3; a reader that lacks X2 stays at version 1.
{
  const [A, C, E] = (await persons(3)) as [Person, Person, Person]
  const s1 = firstStep(keepPolicy('order', await firstPolicy([A], 1)))
  const X2 = keepRecord('order X2', await change({ before: s1, owners: [A, C], threshold: 1, from: 5 }))
  const X3 = keepRecord(
    'order X3',
    await change({ before: await stepOf(X2), owners: [A, C, E], threshold: 1, from: 9 }),
  )
  const back = keepRecord(
    'order X3 back',
    await change({ before: await stepOf(X2), owners: [A, E], threshold: 1, from: 3 }),
  )
  await A.anchor(X2)
  await A.anchor(X3)
  keepLog('order A', A.log)
  keepLog('order C', C.log)
  keepLog('order E', E.log)
  const trusted = ['order A', 'order C', 'order E']
  await run({
    name: 'a gap',
    policy: 'order',
    trusted,
    records: ['order X3'],
    check: { kind: 'rotation', record: 'order X3', before: s1, held: ['order X3'] },
    want: {
      status: 'valid',
      top: null,
      check: 'invalid',
      reason: 'The change of owners does not come after the policy that this reader holds.',
    },
  })
  await run({
    name: 'a wrong order of the records',
    policy: 'order',
    trusted,
    records: ['order X3', 'order X2'],
    want: { status: 'valid', top: 'order X3' },
  })
  // Another entry 2 of A approves the change whose cut goes back.
  keepLog('order A back', [...A.log.slice(0, 2), await A.entryAfter(2, { anchors: [back] })])
  await run({
    name: 'a cut that goes back',
    policy: 'order',
    trusted: ['order A back', 'order C', 'order E'],
    records: ['order X2', 'order X3 back'],
    want: { status: 'valid', top: 'order X2' },
  })
}

// {A, B} 1 of 2: A approves X (owners {A, C}), the removed B approves the rival Y (owners {B, D}).
{
  const [A, B, C, D] = (await persons(4)) as [Person, Person, Person, Person]
  const s1 = firstStep(keepPolicy('rivals', await firstPolicy([A, B], 1)))
  const X = keepRecord('rivals X', await change({ before: s1, owners: [A, C], threshold: 1, from: 13 }))
  const Y = keepRecord('rivals Y', await change({ before: s1, owners: [B, D], threshold: 1, from: 13 }))
  await A.anchor(X)
  await B.anchor(Y)
  const trusted = ['rivals A', 'rivals B', 'rivals C', 'rivals D']
  keepLog('rivals A', A.log)
  keepLog('rivals B', B.log)
  keepLog('rivals C', C.log)
  keepLog('rivals D', D.log)
  await run({
    name: 'two rivals (conflict)',
    policy: 'rivals',
    trusted,
    records: ['rivals X', 'rivals Y'],
    want: { status: 'conflict' },
  })
  await run({
    name: 'two rivals, follow one',
    policy: 'rivals',
    trusted,
    records: ['rivals X', 'rivals Y'],
    follow: ['rivals X'],
    want: { status: 'valid', top: 'rivals X' },
  })
  await run({
    name: 'two rivals, follow one, with a checkpoint under the other',
    policy: 'rivals',
    trusted,
    records: ['rivals X', 'rivals Y'],
    follow: ['rivals X'],
    checkpoint: { id: relId(14), sequence: 14, rotation: Y.id },
    want: { status: 'cannot-verify' },
  })
  const R = keepRecord('rivals R keep X', await resolve(s1, X.id, [Y.id]))
  for (const p of [A, B, C, D]) await p.anchor(R)
  await run({
    name: 'a resolve that keeps one',
    policy: 'rivals',
    trusted: [
      keepLog('rivals A resolved', A.log),
      keepLog('rivals B resolved', B.log),
      keepLog('rivals C resolved', C.log),
      keepLog('rivals D resolved', D.log),
    ],
    records: ['rivals X', 'rivals Y', 'rivals R keep X'],
    want: { status: 'valid', top: 'rivals X' },
  })
  await run({
    name: 'a resolve drops the accepted change',
    policy: 'rivals',
    trusted: ['rivals A resolved', 'rivals B resolved', 'rivals C resolved', 'rivals D resolved'],
    records: ['rivals X', 'rivals Y', 'rivals R keep X'],
    checkpoint: { id: relId(14), sequence: 14, rotation: Y.id },
    want: { status: 'cannot-verify' },
  })
}

// Rule L2 for one owner: A (1 of 1) approves X, then Y; and a seller who anchored a hidden Y before X.
{
  const [A, C, D] = (await persons(3)) as [Person, Person, Person]
  const s1 = firstStep(keepPolicy('second', await firstPolicy([A], 1)))
  const X = keepRecord('second X', await change({ before: s1, owners: [C], threshold: 1, from: 13 }))
  const Y = keepRecord('second Y', await change({ before: s1, owners: [D], threshold: 1, from: 13 }))
  keepLog('second C', C.log)
  keepLog('second D', D.log)
  const base = A.log
  await A.anchor(X)
  await A.anchor(Y)
  keepLog('second A', A.log)
  await run({
    name: 'a second approval of one owner in a slot does not count',
    policy: 'second',
    trusted: ['second A', 'second C', 'second D'],
    records: ['second X', 'second Y'],
    check: { kind: 'rotation', record: 'second Y', before: s1, held: ['second X', 'second Y'] },
    want: { status: 'valid', top: 'second X', check: 'cannot-verify' },
  })
  A.log = base
  await A.anchor(Y)
  await A.anchor(X)
  keepLog('second A hidden', A.log)
  await run({
    name: 'a hidden earlier rival: X does not count without the record of the rival',
    policy: 'second',
    trusted: ['second A hidden', 'second C', 'second D'],
    records: ['second X'],
    check: { kind: 'rotation', record: 'second X', before: s1, held: ['second X'] },
    want: { status: 'valid', top: null, check: 'cannot-verify' },
  })
  await run({
    name: 'a hidden earlier rival: shown later, it changes nothing for X',
    policy: 'second',
    trusted: ['second A hidden', 'second C', 'second D'],
    records: ['second X', 'second Y'],
    want: { status: 'valid', top: 'second Y' },
  })
}

// One branch for each change: A (1 of 1) approves a change for dev, then X for main, then a rival Y for main.
{
  const [A, C, D] = (await persons(3)) as [Person, Person, Person]
  const s1 = firstStep(keepPolicy('branch', await firstPolicy([A], 1)))
  const dev = keepRecord('branch dev', await change({ before: s1, owners: [D], threshold: 1, from: 4, branch: 'dev' }))
  const X = keepRecord('branch X', await change({ before: s1, owners: [C], threshold: 1, from: 13 }))
  const Y = keepRecord('branch Y', await change({ before: s1, owners: [D], threshold: 1, from: 20 }))
  if (dev.slot === X.slot || Y.slot !== X.slot) throw new Error('The slot of a change names one branch.')
  keepLog('branch C', C.log)
  keepLog('branch D', D.log)
  await A.anchor(dev)
  await A.anchor(X)
  keepLog('branch A', A.log)
  await run({
    name: 'a change for another branch has another slot',
    policy: 'branch',
    trusted: ['branch A', 'branch C', 'branch D'],
    records: ['branch dev', 'branch X'],
    check: { kind: 'rotation', record: 'branch X', before: s1, held: ['branch dev', 'branch X'] },
    want: { status: 'valid', top: 'branch X', check: 'valid' },
  })
  await A.anchor(Y)
  keepLog('branch A rival', A.log)
  await run({
    name: 'a rival for the same branch after an approval does not count',
    policy: 'branch',
    trusted: ['branch A rival', 'branch C', 'branch D'],
    records: ['branch dev', 'branch X', 'branch Y'],
    check: { kind: 'rotation', record: 'branch Y', before: s1, held: ['branch dev', 'branch X', 'branch Y'] },
    want: {
      status: 'valid',
      top: 'branch X',
      check: 'cannot-verify',
      reason:
        '0 of 1 owners of the policy before approved the change in their key logs. ' +
        `${A.id} approved another change for version 2 first: ${X.id}. That approval counts, not this one.`,
    },
  })
}

// The first policy: a walk refuses a first policy that a reader of a policy refuses, or with another ID.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('first', await firstPolicy([A], 1)))
  keepRecord('first X', await change({ before: s1, owners: [C], threshold: 1, from: 13 }))
  await A.anchor(records.get('first X')!)
  keepLog('first A', A.log)
  keepLog('first C', C.log)
  const zero: PolicyContent = { owners: [A.id], threshold: 0 }
  keepPolicy('first threshold 0', { id: await policyId(zero), ...zero } as OwnerPolicy)
  keepPolicy('first with another ID', { ...policies.get('first')!, id: (await firstPolicy([C], 1)).id })
  for (const [name, policy, reason] of [
    [
      'a first policy with threshold 0',
      'first threshold 0',
      'The first policy is not valid. The threshold is not a whole number from 1 to the number of owners.',
    ],
    [
      'a first policy with another ID',
      'first with another ID',
      'The first policy does not have the ID of its content.',
    ],
  ] as const)
    await run({
      name,
      policy,
      trusted: ['first A', 'first C'],
      records: ['first X'],
      want: { status: 'invalid', reason },
    })
}

// A resolve is for one place: checked against the step after its version, it is not valid.
{
  const [A, B, C, D] = (await persons(4)) as [Person, Person, Person, Person]
  const s1 = firstStep(keepPolicy('place', await firstPolicy([A, B], 1)))
  const X = keepRecord('place X', await change({ before: s1, owners: [A, C], threshold: 1, from: 13 }))
  const Y = keepRecord('place Y', await change({ before: s1, owners: [B, D], threshold: 1, from: 13 }))
  await A.anchor(X)
  await B.anchor(Y)
  const R = keepRecord('place R drop Y', await resolve(s1, null, [Y.id]))
  for (const p of [A, B, D]) await p.anchor(R)
  const trusted = [
    keepLog('place A', A.log),
    keepLog('place B', B.log),
    keepLog('place C', C.log),
    keepLog('place D', D.log),
  ]
  await run({
    name: 'a resolve of another version against a step',
    policy: 'place',
    trusted,
    records: ['place X', 'place Y', 'place R drop Y'],
    check: {
      kind: 'resolve',
      record: 'place R drop Y',
      before: await stepOf(X),
      held: ['place X', 'place Y', 'place R drop Y'],
    },
    want: {
      status: 'valid',
      top: 'place X',
      check: 'invalid',
      reason: 'The resolve record does not come after the policy that this reader holds.',
    },
  })
}

// Drop with a resolve, then approve again: {A, B} 2 of 2.
{
  const [A, B, C] = (await persons(3)) as [Person, Person, Person]
  const s1 = firstStep(keepPolicy('drop', await firstPolicy([A, B], 2)))
  const W = keepRecord('drop W', await change({ before: s1, owners: [A, B, C], threshold: 2, from: 13 }))
  await A.anchor(W)
  const R = keepRecord('drop R', await resolve(s1, null, [W.id]))
  await A.anchor(R)
  await B.anchor(R)
  const X = keepRecord('drop X', await change({ before: s1, owners: [A, C], threshold: 1, from: 13 }))
  await A.anchor(X)
  await B.anchor(X)
  keepLog('drop A', A.log)
  keepLog('drop B', B.log)
  keepLog('drop C', C.log)
  await run({
    name: 'drop with a resolve, then approve again',
    policy: 'drop',
    trusted: ['drop A', 'drop B', 'drop C'],
    records: ['drop W', 'drop R', 'drop X'],
    want: { status: 'valid', top: 'drop X' },
  })
}

// A resolve that drops a valid change with no approval of its next owners (the seller reclaims).
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('reclaim', await firstPolicy([A], 1)))
  const X = keepRecord('reclaim X', await change({ before: s1, owners: [C], threshold: 1, from: 13 }))
  await A.anchor(X)
  const R = keepRecord('reclaim R', await resolve(s1, null, [X.id]))
  await A.anchor(R)
  keepLog('reclaim A', A.log)
  keepLog('reclaim C', C.log)
  await run({
    name: 'a resolve that drops a valid change with no approval of its next owners',
    policy: 'reclaim',
    trusted: ['reclaim A', 'reclaim C'],
    records: ['reclaim X', 'reclaim R'],
    check: { kind: 'resolve', record: 'reclaim R', before: s1, held: ['reclaim X', 'reclaim R'] },
    want: { status: 'valid', top: 'reclaim X', check: 'cannot-verify' },
  })
}

// A contested change: A adds C (X2), C removes A (X3), then A drops X2.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('contested', await firstPolicy([A], 1)))
  const X2 = keepRecord('contested X2', await change({ before: s1, owners: [A, C], threshold: 1, from: 5 }))
  await A.anchor(X2)
  const X3 = keepRecord('contested X3', await change({ before: await stepOf(X2), owners: [C], threshold: 1, from: 9 }))
  await C.anchor(X3)
  keepRecord('contested R', await resolve(s1, null, [X2.id]))
  await A.anchor(records.get('contested R')!)
  keepLog('contested A', A.log)
  keepLog('contested C', C.log)
  const input = {
    policy: 'contested',
    trusted: ['contested A', 'contested C'],
    records: ['contested X2', 'contested X3', 'contested R'],
  }
  await run({ name: 'a contested change', ...input, want: { status: 'conflict' } })
  await run({
    name: 'a contested change, follow the older step',
    ...input,
    follow: ['contested X2'],
    want: { status: 'valid', top: 'contested X3' },
  })
}

// 65 records.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('many', await firstPolicy([A], 1)))
  const names: string[] = []
  for (let i = 0; i < 65; i++) {
    const name = `many ${i}`
    keepRecord(name, await change({ before: s1, owners: [C], threshold: 1, from: 13 + i }))
    names.push(name)
  }
  keepLog('many A', A.log)
  keepLog('many C', C.log)
  await run({
    name: '65 records',
    policy: 'many',
    trusted: ['many A', 'many C'],
    records: names,
    want: { status: 'cannot-verify' },
  })
}

const recordsOut = Object.fromEntries(
  [...records].map(([name, r]) => [name, { id: r.id, slot: r.slot, bytes: hex(r.bytes) }]),
)
const logsOut = Object.fromEntries(
  await Promise.all(
    [...logs].map(async ([name, log]) => [
      name,
      {
        person: (await stateOf(name)).person,
        entries: log.map((entry) => ({ bytes: hex(entry.bytes), signatures: entry.signatures })),
      },
    ]),
  ),
)
const file = {
  version: 1,
  about:
    'A project changes its owners. Each case gives a reader: the key logs that it trusts (`trusted`), the copies that it gets with their sources (`offered`), the records of changes and resolves, `follow` and a checkpoint. A reader verifies each log, merges the copies (`mergeLogs`), then walks from the first policy (`followPolicy`); some cases also check one record against the step before it (`check`). Entries and records are hex csexp1; an ID is the prefix and the hex SHA-256 of "xpscapes:<prefix>", a zero byte and the bytes. A release ID `relId(n)` is the stmt1 ID of the text "release-<n>". Anchors approve a record with its ID and slot.',
  project: PROJECT,
  branch: BRANCH,
  logs: logsOut,
  records: recordsOut,
  policies: Object.fromEntries(policies),
  cases: caseOut,
}
const out = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packages',
  'protocol',
  'test-vectors',
  'policy-rotation-v1.json',
)
writeFileSync(out, JSON.stringify(file, null, 2) + '\n')
process.stdout.write(`${caseOut.length} cases, ${logs.size} logs, ${records.size} records, written to ${out}\n`)
