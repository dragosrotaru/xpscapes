/**
 * Writes the test vectors of a change of owners for [[../../../packages/protocol/src/modules/release/_domain/rotation.ts]]
 * to packages/protocol/test-vectors/policy-rotation-v1.json.
 * Run from the root: node apps/player/tools/policy-rotation-vectors.ts, then format the file with oxfmt.
 *
 * Persons with real key logs approve changes and resolves with anchors. Each case gives a reader: the logs that it
 * trusts, the copies that it gets, the records, `follow` and a checkpoint. The tool runs `mergeLogs`,
 * `followPolicy` and, for some cases, `checkRotation` or `checkResolve`, checks each answer against the outcome
 * of the specification and only then writes the file. The list `refusedLogs` holds key logs that `verifyLog` must
 * refuse, each with its reason; the tool checks each reason first.
 *
 * Two runs give the same file. Each Ed25519 key comes from a fixed seed (the number of the key in the order of the
 * run), and an Ed25519 signature has no random part. The one P-256 key comes from a fixed scalar and signs with
 * ECDSA in this file, with a nonce from HMAC-SHA-256 of the scalar and the signed bytes: WebCrypto and node:crypto
 * sign ECDSA only with a fresh random nonce. Each signature text is in the one form (`armorSignature`; P-256
 * integers minimal and positive, with a low s), as docs/packages/protocol/policy-change.md describes.
 */
import { createHash, createHmac } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareUtf8 } from '../../../packages/protocol/src/modules/canonical/_domain/canonical.ts'
import {
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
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
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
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
  type Carry,
  type Checkpoint,
  type Join,
  type PolicyResolve,
  type PolicyRotation,
  type ResolveCheck,
  type RotationCheck,
  type Step,
  type Walk,
} from '@xpscapes/protocol/rotation'
import { armorSignature, fingerprint, KEY_TYPES, readPublicKey, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { testKey, type TestKey } from '@xpscapes/protocol/testing'
import { refusedCheckpoints } from './checkpoint-forms.ts'

/** The keys of the run, each from a fixed seed: its number in the order in which the tool makes it. */
let made = 0
const fixedKey = (kind: 'ed25519' | 'sk-ed25519' = 'ed25519') => testKey(kind, `policy-rotation ${made++}`)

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
  devices: TestKey[] = [fixedKey()]
  log: Signed[] = []
  nextKeys: TestKey[] = [fixedKey('sk-ed25519')]
  id = ''

  static async make(): Promise<Person> {
    const p = new Person()
    const entry: Entry = {
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: p.devices.map((d) => d.publicKey).toSorted(compareUtf8),
      next: [await commitment(p.nextKeys[0]!.publicKey)],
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

  /**
   * An entry after entry `at - 1`, signed by `signer` (by default the rotation key that entry committed) and by
   * each device that it adds.
   */
  async entryAfter(
    at: number,
    o: { anchors?: Rec[]; devices?: TestKey[]; next?: TestKey; signer?: TestKey; suites?: string[] } = {},
  ): Promise<Signed> {
    const reveal = this.nextKeys[at - 1]!
    const devices = o.devices ?? this.devices
    const entry: Entry = {
      v: KEYLOG_VERSION,
      kind: 'rotation',
      seq: at,
      previous: await recordId('keylog1', this.log[at - 1]!.bytes),
      devices: devices.map((d) => d.publicKey).toSorted(compareUtf8),
      next: [await commitment((o.next ?? reveal).publicKey)],
      retain: [],
      suites: (o.suites ?? ['ssh-ed25519']).toSorted(compareUtf8),
      reveals: [reveal.publicKey],
    }
    if (o.anchors)
      entry.anchors = o.anchors.map(({ id, slot }): Anchor => ({ id, slot })).toSorted((a, b) => (a.id < b.id ? -1 : 1))
    const bytes = encodeEntry(entry)
    // Each device that the entry adds signs after the rotation key, in the order of the devices of the entry.
    const held = new Set(this.devicesAt(at - 1))
    const added = devices.filter((d) => !held.has(d.publicKey))
    return {
      bytes,
      signatures: [
        (o.signer ?? reveal).sign(bytes, KEYLOG_NAMESPACE),
        ...added.map((d) => d.sign(bytes, KEYLOG_NAMESPACE)),
      ],
    }
  }

  /** The device keys of entry `at` of the log. */
  devicesAt(at: number): string[] {
    return (decodeRecord(this.log[at]!.bytes) as unknown as Entry).devices
  }

  async append(o: { anchors?: Rec[]; devices?: TestKey[]; next?: TestKey; suites?: string[] } = {}): Promise<void> {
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
  carryDelegations?: Carry[]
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
    carryDelegations: o.carryDelegations ?? [],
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
  /** Copied as the case has it: null stays null, and a case with no field has none. */
  checkpoint?: Checkpoint | null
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
    ...('checkpoint' in c ? { checkpoint: c.checkpoint } : {}),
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
      ...('checkpoint' in c ? { checkpoint: c.checkpoint } : {}),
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
  keepLog('transfer A fork 2', await A.fork(2, { devices: [fixedKey()] }))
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
  await C.append({ devices: [fixedKey()] })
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
  await A.append({ next: fixedKey('sk-ed25519') })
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
    checkpoint: { id: relId(14), sequence: 14, rotation: Y.id, segment: null },
    want: { status: 'cannot-verify' },
  })
  // A checkpoint that is null and no checkpoint give the same walk.
  await run({
    name: 'two rivals, follow one, with a checkpoint that is null',
    policy: 'rivals',
    trusted,
    records: ['rivals X', 'rivals Y'],
    follow: ['rivals X'],
    checkpoint: null,
    want: { status: 'valid', top: 'rivals X' },
  })
  // The plain walk takes only a checkpoint of the one form, with `segment: null` (the same cases as for
  // verifyRelease in release-policy-v1.json). A checkpoint of a scope, or one with no key `segment`, does not have
  // the form of a checkpoint for this reader.
  for (const [what, checkpoint] of refusedCheckpoints({ id: relId(14), sequence: 14, rotation: X.id, segment: null }))
    await run({
      name: 'a checkpoint of a wrong form: ' + what,
      policy: 'rivals',
      trusted,
      records: ['rivals X', 'rivals Y'],
      follow: ['rivals X'],
      checkpoint: checkpoint as never,
      want: { status: 'invalid', reason: 'The checkpoint of the reader is not valid.' },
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
    checkpoint: { id: relId(14), sequence: 14, rotation: Y.id, segment: null },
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

/** A list carryDelegations as one text, the same for each order of the keys of an item. */
const carryText = (list: Carry[]) => list.map((c) => [c.project, c.branch, c.tip].join(' ')).join(', ')

// A change of a root place carries two scope chains: the walk of owners reads only the form of the list.
{
  const [A, C] = (await persons(2)) as [Person, Person]
  const s1 = firstStep(keepPolicy('carry', await firstPolicy([A], 1)))
  const carryDelegations: Carry[] = [
    { project: 'registry:xpscapes', branch: 'main', tip: await stmt('registry grant') },
    { project: 'software:xpscapes-cli', branch: 'main', tip: await stmt('software grant') },
  ]
  const X = keepRecord('carry X', await change({ before: s1, owners: [C], threshold: 1, from: 13, carryDelegations }))
  if (carryText(decodeRotation(X.bytes).carryDelegations) !== carryText(carryDelegations))
    throw new Error('The change does not keep its list carryDelegations.')
  await A.anchor(X)
  keepLog('carry A', A.log)
  keepLog('carry C', C.log)
  await run({
    name: 'a change that carries scope chains',
    policy: 'carry',
    trusted: ['carry A', 'carry C'],
    records: ['carry X'],
    want: { status: 'valid', top: 'carry X' },
  })
}

// Two chains of one branch: A owns two first policies of main (the second also needs attested devices). X1 and X2
// take the same place in their chains (version 2 after no change), but each slot holds its chain. A approves both in
// one entry: each counts in its own chain. Then 64 changes of the second chain do not use the limit of a walk of the
// first chain: the walk ignores them before it counts.
{
  const [A, C, D] = (await persons(3)) as [Person, Person, Person]
  const one = firstStep(keepPolicy('chain one', await firstPolicy([A], 1)))
  const two = firstStep(keepPolicy('chain two', await firstPolicy([A], 1, { requireSourceTree: true })))
  const X1 = keepRecord('chain one X', await change({ before: one, owners: [C], threshold: 1, from: 13 }))
  const X2 = keepRecord(
    'chain two X',
    await change({ before: two, owners: [D], threshold: 1, from: 13, extra: { requireSourceTree: true } }),
  )
  if (X1.slot === X2.slot) throw new Error('The slot of a change names its chain.')
  await A.anchor(X1, X2)
  keepLog('chain A', A.log)
  keepLog('chain C', C.log)
  keepLog('chain D', D.log)
  await run({
    name: 'a slot with another chain: the first chain',
    policy: 'chain one',
    trusted: ['chain A', 'chain C', 'chain D'],
    records: ['chain one X', 'chain two X'],
    check: { kind: 'rotation', record: 'chain one X', before: one, held: ['chain one X', 'chain two X'] },
    want: { status: 'valid', top: 'chain one X', check: 'valid' },
  })
  await run({
    name: 'a slot with another chain: the second chain',
    policy: 'chain two',
    trusted: ['chain A', 'chain C', 'chain D'],
    records: ['chain one X', 'chain two X'],
    want: { status: 'valid', top: 'chain two X' },
  })
  const names: string[] = []
  for (let i = 0; i < 64; i++) {
    const name = `chain two ${i}`
    keepRecord(
      name,
      await change({ before: two, owners: [D], threshold: 1, from: 14 + i, extra: { requireSourceTree: true } }),
    )
    names.push(name)
  }
  await run({
    name: '64 records of another chain do not count',
    policy: 'chain one',
    trusted: ['chain A', 'chain C', 'chain D'],
    records: ['chain one X', 'chain two X', ...names],
    want: { status: 'valid', top: 'chain one X' },
  })
}

// One device key, one person (docs/packages/protocol/policy-change.md, "One device key, one person"). C and D each
// add one device key K to their key logs, and K signs each of those entries (the proof of possession). A key with
// good joins for two complete new owners counts for none of them.
{
  const [A, C, D] = (await persons(3)) as [Person, Person, Person]
  const K = fixedKey()
  const s1 = firstStep(keepPolicy('shared key', await firstPolicy([A], 1)))
  await C.append({ devices: [K] })
  await D.append({ devices: [K] })
  const X = keepRecord('shared key X', await change({ before: s1, owners: [C, D], threshold: 1, from: 13 }))
  await A.anchor(X)
  keepLog('shared key A', A.log)
  keepLog('shared key C', C.log)
  keepLog('shared key D', D.log)
  const print = await fingerprint(readPublicKey(K.publicKey).blob)
  const pair = idsOf([C, D])
  await run({
    name: 'a device key that two new owners share counts for none of them',
    policy: 'shared key',
    trusted: ['shared key A', 'shared key C', 'shared key D'],
    records: ['shared key X'],
    check: { kind: 'rotation', record: 'shared key X', before: s1, held: ['shared key X'] },
    want: {
      status: 'valid',
      top: null,
      check: 'invalid',
      reason:
        `The device key ${print} has signatures for 2 new owners (${pair.join(', ')}). It counts for none. ` +
        `The new owner ${pair[0]} did not sign the change with a device for each suite.`,
    },
  })
}
// The same, and each of them also holds an own second device: each counts through it, and the change is valid.
{
  const [A, C, D] = (await persons(3)) as [Person, Person, Person]
  const K = fixedKey()
  const s1 = firstStep(keepPolicy('shared key, own devices', await firstPolicy([A], 1)))
  await C.append({ devices: [K, fixedKey()] })
  await D.append({ devices: [K, fixedKey()] })
  const Y = keepRecord(
    'shared key, own devices Y',
    await change({ before: s1, owners: [C, D], threshold: 1, from: 13 }),
  )
  await A.anchor(Y)
  keepLog('shared key, own devices A', A.log)
  keepLog('shared key, own devices C', C.log)
  keepLog('shared key, own devices D', D.log)
  await run({
    name: 'new owners who share a device key count through their own second devices',
    policy: 'shared key, own devices',
    trusted: ['shared key, own devices A', 'shared key, own devices C', 'shared key, own devices D'],
    records: ['shared key, own devices Y'],
    check: {
      kind: 'rotation',
      record: 'shared key, own devices Y',
      before: s1,
      held: ['shared key, own devices Y'],
    },
    want: { status: 'valid', top: 'shared key, own devices Y', check: 'valid' },
  })
}

// ---------------------------------------------------------------- the key logs that a reader refuses

const P256 = 'sk-ecdsa-sha2-nistp256@openssh.com'
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (b: Buffer | string) => Buffer.concat([u32(Buffer.from(b).length), Buffer.from(b)])
const sha = (alg: string, b: Buffer) => createHash(alg).update(b).digest()

// P-256 in BigInt arithmetic: a point is [x, y], null is the point at infinity. Slow, but the tool signs a few times.
const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n
const G: [bigint, bigint] = [
  0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
]
const mod = (a: bigint, m: bigint) => ((a % m) + m) % m
function power(base: bigint, exp: bigint, m: bigint): bigint {
  let out = 1n
  for (let b = mod(base, m), e = exp; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) out = (out * b) % m
  return out
}
const inverse = (a: bigint, m: bigint) => power(a, m - 2n, m)
type Point = [bigint, bigint] | null
function addPoints(a: Point, b: Point): Point {
  if (!a) return b
  if (!b) return a
  if (a[0] === b[0] && mod(a[1] + b[1], P) === 0n) return null
  const l =
    a[0] === b[0]
      ? mod((3n * a[0] * a[0] - 3n) * inverse(2n * a[1], P), P)
      : mod((b[1] - a[1]) * inverse(b[0] - a[0], P), P)
  const x = mod(l * l - a[0] - b[0], P)
  return [x, mod(l * (a[0] - x) - a[1], P)]
}
function times(k: bigint, point: Point): Point {
  let out: Point = null
  for (let add = point, e = k; e > 0n; e >>= 1n, add = addPoints(add, add)) if (e & 1n) out = addPoints(out, add)
  return out
}
const big = (b: Buffer) => BigInt('0x' + (b.toString('hex') || '0'))
const bytes32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex')
/** A positive number as a minimal SSH integer: no needless zero byte, a zero byte before a top bit. */
const mpint = (n: bigint) => {
  let hexText = n.toString(16)
  if (hexText.length % 2) hexText = '0' + hexText
  const body = Buffer.from(hexText, 'hex')
  return body[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), body]) : body
}

/**
 * One hardware P-256 key from a fixed scalar, in its two spellings: its point uncompressed (65 bytes, the one form)
 * and compressed (33 bytes, refused at the door). ECDSA with SHA-256; the nonce is HMAC-SHA-256 of the scalar and
 * the signed bytes, so a signature is the same on each run.
 */
function p256Spellings(): [TestKey, TestKey] {
  const d = big(sha('sha256', Buffer.from('policy-rotation p256'))) % N
  const [qx, qy] = times(d, G)!
  const x = bytes32(qx)
  const y = bytes32(qy)
  const points = [Buffer.concat([Buffer.from([4]), x, y]), Buffer.concat([Buffer.from([2 + (y[31]! & 1)]), x])]
  return points.map((point) => {
    const blob = Buffer.concat([str(P256), str('nistp256'), str(point), str(XPSCAPES_APPLICATION)])
    return {
      publicKey: P256 + ' ' + blob.toString('base64'),
      sign: (message: Uint8Array, namespace: string, flags = 0x05, counter = 1) => {
        const data = Buffer.concat([
          Buffer.from('SSHSIG'),
          str(namespace),
          str(''),
          str('sha512'),
          str(sha('sha512', Buffer.from(message))),
        ])
        const signed = Buffer.concat([
          sha('sha256', Buffer.from(XPSCAPES_APPLICATION)),
          Buffer.from([flags]),
          u32(counter),
          sha('sha256', data),
        ])
        const e = big(sha('sha256', signed))
        const k = (big(createHmac('sha256', bytes32(d)).update(signed).digest()) % (N - 1n)) + 1n
        const r = mod(times(k, G)![0], N)
        const high = mod(inverse(k, N) * (e + r * d), N)
        // The one form of a P-256 signature: minimal positive integers and a low s (n - s for a high s).
        const s = high > (N - 1n) / 2n ? N - high : high
        const signature = Buffer.concat([
          str(P256),
          str(Buffer.concat([str(mpint(r)), str(mpint(s))])),
          Buffer.from([flags]),
          u32(counter),
        ])
        const all = Buffer.concat([
          Buffer.from('SSHSIG'),
          u32(1),
          str(blob),
          str(namespace),
          str(''),
          str('sha512'),
          str(signature),
        ])
        return armorSignature(all)
      },
    }
  }) as [TestKey, TestKey]
}

type Refused = { name: string; about: string; log: Signed[]; reason: string }
const refused: Refused[] = []
/** Keeps a key log that `verifyLog` must refuse, after the tool checked the reason. */
async function keepRefused(name: string, about: string, log: Signed[], reason: string) {
  const result = await verifyLog(log)
  if (result.status !== 'invalid' || result.reason !== reason)
    throw new Error(`${name}: ${JSON.stringify(result).slice(0, 300)}`)
  if (refused.some((r) => r.name === name)) throw new Error('Two refused logs have the name ' + name)
  refused.push({ name, about, log, reason })
}

/** A first entry with these device lines and next keys, signed by `signers`. */
async function firstEntry(devices: string[], next: TestKey[], signers: (TestKey | string)[], suites = ['ssh-ed25519']) {
  const bytes = encodeEntry({
    v: KEYLOG_VERSION,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: [...devices].toSorted(compareUtf8),
    next: (await Promise.all(next.map((k) => commitment(k.publicKey)))).toSorted(compareUtf8),
    retain: [],
    suites: [...suites].toSorted(compareUtf8),
  })
  return { bytes, signatures: signers.map((k) => (typeof k === 'string' ? k : k.sign(bytes, KEYLOG_NAMESPACE))) }
}
/** A rotation after `before` that reveals `reveal`, signed by `signers`. */
async function rotationEntry(
  before: Signed,
  seq: number,
  reveal: TestKey,
  devices: TestKey[],
  next: TestKey[],
  signers: TestKey[],
): Promise<Signed> {
  const bytes = encodeEntry({
    v: KEYLOG_VERSION,
    kind: 'rotation',
    seq,
    previous: await recordId('keylog1', before.bytes),
    devices: devices.map((d) => d.publicKey).toSorted(compareUtf8),
    next: (await Promise.all(next.map((k) => commitment(k.publicKey)))).toSorted(compareUtf8),
    retain: [],
    suites: ['ssh-ed25519'],
    reveals: [reveal.publicKey],
  })
  return { bytes, signatures: signers.map((k) => k.sign(bytes, KEYLOG_NAMESPACE)) }
}

{
  const laptop = fixedKey()
  const phone = fixedKey()
  const paper = fixedKey('sk-ed25519')
  const spare = fixedKey('sk-ed25519')
  const later = fixedKey('sk-ed25519')
  const e0 = await firstEntry([laptop.publicKey], [paper], [laptop])
  // The proof of possession in a rotation (docs/packages/protocol/policy-change.md, "A key log entry").
  const add = await rotationEntry(e0, 1, paper, [laptop, phone], [spare], [paper])
  await keepRefused(
    'an added device with no signature',
    'Entry 1 adds the device phone, and only the rotation key signs it. The signers of a rotation are the rotation key and each added device.',
    [e0, add],
    'The entry has the wrong number of signatures.',
  )
  await keepRefused(
    'the signature of the rotation key twice',
    'Entry 1 adds the device phone. The rotation key signs twice in place of the rotation key and the device.',
    [e0, { bytes: add.bytes, signatures: [add.signatures[0]!, add.signatures[0]!] }],
    'A signature of the entry is missing or bad.',
  )
  // The rotation keys and the device keys of one log never meet.
  await keepRefused(
    'the reveal as a device of its entry',
    'Entry 1 reveals the rotation key paper and lists it as a device. Both signatures are good.',
    [e0, await rotationEntry(e0, 1, paper, [laptop, paper], [spare], [paper, paper])],
    'The rotation key of an entry cannot be one of its device keys.',
  )
  const e1 = await rotationEntry(e0, 1, paper, [laptop], [spare], [paper])
  await keepRefused(
    'an earlier reveal as a device',
    'Entry 1 reveals paper. Entry 2 reveals spare and adds paper as a device. Each signature is good.',
    [e0, e1, await rotationEntry(e1, 2, spare, [laptop, paper], [later], [spare, paper])],
    'A key that rotated the log cannot be a device key.',
  )
  // One device key one time in an entry.
  await keepRefused(
    'a device twice in a first entry',
    'The first entry names laptop twice, and laptop signs twice. Duplicate devices fail the strict sorted-entry form check.',
    [await firstEntry([laptop.publicKey, laptop.publicKey], [paper], [laptop, laptop])],
    'The entry does not have the fields of a key log entry.',
  )
  await keepRefused(
    'a device twice in a rotation',
    'Entry 1 adds phone twice, and phone signs twice. Duplicate devices fail the strict sorted-entry form check.',
    [e0, await rotationEntry(e0, 1, paper, [laptop, phone, phone], [spare], [paper, phone, phone])],
    'The entry does not have the fields of a key log entry.',
  )
  // The limits of an entry, one above each edge. The edges themselves are valid logs in `logs`.
  const sixteen = Array.from({ length: 16 }, () => fixedKey())
  const extra = fixedKey()
  const nexts = Array.from({ length: 17 }, () => fixedKey('sk-ed25519'))
  keepLog('limit: 16 device keys and 16 signatures', [
    await firstEntry(
      sixteen.map((k) => k.publicKey),
      [paper],
      sixteen,
    ),
  ])
  keepLog('limit: 16 next rotation keys', [await firstEntry([laptop.publicKey], nexts.slice(0, 16), [laptop])])
  await keepRefused(
    'an entry with 113 signatures',
    'The first entry has 113 signatures, one above MAX_ENTRY_SIGNATURES (112). The number of signatures is checked before any decode or signature.',
    [
      await firstEntry(
        sixteen.map((k) => k.publicKey),
        [paper],
        [...sixteen, ...Array.from({ length: 97 }, () => laptop)],
      ),
    ],
    'An entry has more than 112 signatures.',
  )
  await keepRefused(
    'an entry with 17 device keys',
    'The first entry names 17 devices; 16 of them sign.',
    [
      await firstEntry(
        [...sixteen, extra].map((k) => k.publicKey),
        [paper],
        sixteen,
      ),
    ],
    'An entry names more than 16 device keys.',
  )
  await keepRefused(
    'an entry with 17 next rotation keys',
    'The first entry commits to 17 next rotation keys.',
    [await firstEntry([laptop.publicKey], nexts, [laptop])],
    'An entry names more than 16 next rotation keys.',
  )
  // One device line with a long comment pads the entry to an exact size. The comment is refused only at step 9, so
  // the entry of 65,536 bytes shows that the size passes, and the entry of 65,537 bytes is refused first.
  const padded = async (size: number) => {
    let pad = 1
    let entry = await firstEntry([laptop.publicKey + ' ' + 'x'.repeat(pad)], [paper], [laptop])
    while (entry.bytes.length !== size) {
      pad += size - entry.bytes.length
      entry = await firstEntry([laptop.publicKey + ' ' + 'x'.repeat(pad)], [paper], [laptop])
    }
    return entry
  }
  await keepRefused(
    'an entry of 65536 bytes',
    'The first entry has exactly 65,536 bytes: the size passes. Its device line has a long comment, which step 9 refuses.',
    [await padded(65_536)],
    'A device key must be a .pub line with no comment.',
  )
  await keepRefused(
    'an entry of 65537 bytes',
    'The same first entry with 65,537 bytes. The size is checked before the bytes are decoded.',
    [await padded(65_537)],
    'An entry of the key log is too large.',
  )
  const good = await firstEntry([laptop.publicKey], [paper], [laptop])
  await keepRefused(
    'a signature of 32768 characters',
    'The first entry has the good signature of laptop and a second text of 32,768 characters: the size passes, and the number of signatures is wrong.',
    [{ bytes: good.bytes, signatures: [...good.signatures, 'x'.repeat(32_768)] }],
    'The entry has the wrong number of signatures.',
  )
  await keepRefused(
    'a signature of 32769 characters',
    'The same entry with a second text of 32,769 characters. The size of each signature is checked in step 2.',
    [{ bytes: good.bytes, signatures: [...good.signatures, 'x'.repeat(32_769)] }],
    'A signature of the entry is too long.',
  )
  // The limit of a log (128 entries), checked before any work.
  await keepRefused(
    'a log of 129 entries',
    'A log of 129 entries, each the byte 00 with no signature. The number of entries is checked before any entry is read.',
    Array.from({ length: 129 }, () => ({ bytes: new Uint8Array(1), signatures: [] })),
    'The key log has more than 128 entries.',
  )
  // The one spelling of a key.
  const oldName = 'ssh-mldsa44-ed25519@openssh.com'
  const hybridKeys = Buffer.concat([
    Buffer.concat(
      Array.from({ length: 41 }, (_, i) => sha('sha256', Buffer.from('policy-rotation ml-dsa ' + i))),
    ).subarray(0, 1312),
    Buffer.from(readPublicKey(phone.publicKey).blob.subarray(-32)),
  ])
  const oldLine = oldName + ' ' + Buffer.concat([str(oldName), str(hybridKeys)]).toString('base64')
  await keepRefused(
    'a device under the hybrid type name of OpenSSH 10.5',
    'The first entry lists a hybrid device under the name ssh-mldsa44-ed25519@openssh.com. Step 9 reads the device line and refuses the name; no signature is read.',
    [await firstEntry([laptop.publicKey, oldLine], [paper], [laptop, laptop])],
    'The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.',
  )
  // A reveal in another spelling of its key: one rotation would have one entry ID for each spelling.
  {
    const bytes = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'rotation',
      seq: 1,
      previous: await recordId('keylog1', e0.bytes),
      devices: [laptop.publicKey],
      next: [await commitment(spare.publicKey)],
      retain: [],
      suites: ['ssh-ed25519'],
      reveals: [paper.publicKey + ' comment'],
    })
    await keepRefused(
      'a reveal with a comment',
      'Entry 1 reveals paper as its key line with a comment. paper signs, and the entry before committed to it.',
      [e0, { bytes, signatures: [paper.sign(bytes, KEYLOG_NAMESPACE)] }],
      'A rotation key must be a .pub line with no comment.',
    )
  }
  // A device of small order: R = the identity point and S = 0 is a signature of each message for it.
  {
    const identity = Buffer.alloc(32)
    identity[0] = 1
    const blob = Buffer.concat([str('ssh-ed25519'), str(identity)])
    const bytes = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: ['ssh-ed25519 ' + blob.toString('base64')],
      next: [await commitment(paper.publicKey)],
      retain: [],
      suites: ['ssh-ed25519'],
    })
    const all = Buffer.concat([
      Buffer.from('SSHSIG'),
      u32(1),
      str(blob),
      str(KEYLOG_NAMESPACE),
      str(''),
      str('sha512'),
      str(Buffer.concat([str('ssh-ed25519'), str(Buffer.concat([identity, Buffer.alloc(32)]))])),
    ])
    await keepRefused(
      'a device of small order',
      'The first entry names the Ed25519 identity point as its device, with the signature R = identity point, S = 0, which checks for each message. No person holds a private key for it.',
      [
        {
          bytes,
          signatures: [armorSignature(all)],
        },
      ],
      'The Ed25519 key is a point of small order. Any person can sign for it.',
    )
  }
  // The case of one P-256 key in two spellings: the log that lists the compressed point is refused at the door.
  const [long, short] = p256Spellings()
  const [C, D] = (await persons(2)) as [Person, Person]
  await C.append({ devices: [long], suites: [P256] })
  await D.append({ devices: [short], suites: [P256] })
  keepLog('one P-256 key, uncompressed', C.log)
  await keepRefused(
    'K1: a compressed P-256 point',
    'Entry 1 adds a hardware P-256 key with its point compressed (33 bytes). The same key, uncompressed, is in the log "one P-256 key, uncompressed". Each signature is good.',
    D.log,
    'A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.',
  )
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
    'A project changes its owners. Each case gives a reader: the key logs that it trusts (`trusted`), the copies that it gets with their sources (`offered`), the records of changes and resolves, `follow` and a checkpoint. A reader verifies each log, merges the copies (`mergeLogs`), then walks from the first policy (`followPolicy`); some cases also check one record against the step before it (`check`). Entries and records are hex csexp1; an ID is the prefix and the hex SHA-256 of "xpscapes:<prefix>", a zero byte and the bytes. A release ID `relId(n)` is the stmt1 ID of the text "release-<n>". Anchors approve a record with its ID and slot. The slot of a record is "slot1:" and the hex SHA-256 of the csexp1 bytes of { kind, project, branch, chain, version, after }: `after` is `previousRotation` for a change and `previousPolicy` for a resolve, so two chains of one branch never share a slot. A change has exactly 13 fields; `carryDelegations` holds 0 to 64 items of exactly { project, branch, tip }: `project` is software:<name> or registry:<name> (name: 1 to 64 of a-z, 0-9, ".", "_", "-", the first a-z or 0-9), `branch` follows the name rule of a release, `tip` is a stmt1 ID, and the items are strictly ascending by project, then branch, as UTF-8 bytes; any other form gives "The record does not have the fields of a change of owners.". A walk ignores each record whose `chain` is not the ID of its first policy, before it counts its limit of 64 records. A checkpoint is exactly { id, sequence, rotation, segment }; the walk takes only `segment: null`, and any other checkpoint (also one with no key `segment`) gives "The checkpoint of the reader is not valid."; a `reset` of the walk has the same 4 keys. Each log of `logs` is valid. Each log of `refusedLogs` (name, about, log as the entries of `logs`, reason) is refused by `verifyLog` with exactly `reason`. A log of more than 128 entries is refused before any entry is read: "The key log has more than 128 entries." Else the entries are read in order, and the checks of an entry run in this order; the reason is that of the first check that fails: (1) at most 65,536 bytes: "An entry of the key log is too large."; (2) at most 112 signatures: "An entry has more than 112 signatures.", then each signature at most 32,768 characters: "A signature of the entry is too long.", and total signature text at most 1,048,576 characters: "The signatures of the entry are too large in total."; (3) the fields of an entry: "The entry does not have the fields of a key log entry."; (4) seq is the number of the entry: "The entry has the wrong number."; the first entry anchors nothing: "The first entry cannot anchor a record. Only a rotation key can.", and is an inception with nothing before it: "The first entry must be an inception with nothing before it."; a later entry is a rotation that names the entry before it and reveals a key: "A later entry must be a rotation that names the entry before it."; (5) devices, next and suites are not empty: "An entry needs device keys, next rotation keys and suites."; (6) at most 16 devices: "An entry names more than 16 device keys.", then at most 16 next keys: "An entry names more than 16 next rotation keys."; (7) no device text twice: "An entry names one device key twice."; (8) each suite is a known key type: "The suite <suite> is not known.", and a device has it: "No device can sign the suite <suite>."; (9) for each device in order: the key is read (else the text of the key reader), the device is its key line: "A device key must be a .pub line with no comment.", and its commitment is not in next: "A device key is also a next rotation key."; for a rotation: (10) the reveal is read (else the text of the key reader), it is its key line: "A rotation key must be a .pub line with no comment.", and the entry before commits to it: "The rotation key was not committed in the entry before. A device key cannot change the log."; (11) it was never a device: "A key that is or was a device key cannot rotate the log."; (12) it is not a device of the entry: "The rotation key of an entry cannot be one of its device keys."; (13) no earlier reveal is a device of the entry: "A key that rotated the log cannot be a device key."; then (14) no ID anchored in two entries: "The key log anchors one record twice."; (15) the number of signatures is the number of signers: "The entry has the wrong number of signatures."; (16) each signer has a good signature among them: "A signature of the entry is missing or bad.". The signers of the first entry are its devices; the signers of a rotation are the reveal, then each device that is not a device of the entry before. A signature is an armored SSHSIG of the entry bytes in the namespace xpscapes-keylog@1 with the hash sha512; a hardware key has the application ssh:xpscapes and its flags show the touch (0x01) and the PIN (0x04). The commitment of a key is sha384: and the hex SHA-384 of its key blob. The known key types are ' +
    KEY_TYPES.map((type) => `"${type}"`).join(', ') +
    '. The key reader refuses a key in another form with its own text: the hybrid type name ssh-mldsa44-ed25519@openssh.com: "The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later."; a P-256 point that is not uncompressed: "A P-256 key must have its point uncompressed: 65 bytes that start with 0x04."; an Ed25519 point of small order: "The Ed25519 key is a point of small order. Any person can sign for it.". A key line is the type, one space and the base64 of the key blob with padding. A key log entry after the first one is signed by the rotation key that it reveals and by each device key that it adds (a key that is not a device of the entry before it). An entry never lists as a device the rotation key that it reveals or one that an earlier entry revealed, and it names a device key once. A log has at most 128 entries; an entry at most 65,536 bytes, 112 signatures of at most 32,768 characters each (1,048,576 total), 16 device keys and 16 next rotation keys. Each key has one form: a key in another form (the hybrid type name ssh-mldsa44-ed25519@openssh.com, a compressed P-256 point) is refused where it is read, and a device or a reveal is its key line, so two keys are the same key when their lines are equal. One device key counts for one person: in check 10, a key with good joins for two or more new owners who each have a good join for each suite counts for none of them, and each new owner then needs another key for each suite. The reason starts with one sentence for each such key, in the order of the fingerprints: "The device key <SHA256 fingerprint> has signatures for <n> new owners (<IDs, sorted, joined by ", ">). It counts for none."',
  project: PROJECT,
  branch: BRANCH,
  logs: logsOut,
  records: recordsOut,
  policies: Object.fromEntries(policies),
  cases: caseOut,
  refusedLogs: refused.map(({ name, about, log, reason }) => ({
    name,
    about,
    log: log.map((entry) => ({ bytes: hex(entry.bytes), signatures: entry.signatures })),
    reason,
  })),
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
process.stdout.write(
  `${caseOut.length} cases, ${logs.size} logs, ${refused.length} refused logs, ${records.size} records, written to ${out}\n`,
)
