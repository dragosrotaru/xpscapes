/**
 * The shared cases of the walk of a scope and of the check of a release under it. Each case is defined ONE time,
 * here: its test (`scope.cases.test.ts`) and the shared vector file `packages/protocol/test-vectors/scope-walk-v1.json`
 * (written by the tool `apps/player/tools/scope-walk-vectors.ts`) run the same list, so they cannot drift apart. The
 * guide: docs/packages/protocol/scope.md, "The shared cases of the walk and the check".
 *
 * A case has a name (a plain sentence, unique), `about` (the rule that it checks), `build()` and `expect()`:
 *
 * - `build()` makes a world with the kit (`scope.testing.ts`). It returns what one reader gets (`ReaderInput`), and
 *   the facts that the assertions of the case name (IDs, the policy of the delegate, the reader after a fetch).
 * - `answersOf` runs the real functions on what the reader gets: the walk (`followScope`), the heads that its holder
 *   keeps (`holderOf`, `holdHeads`) and the check of the release (`verifyScoped`).
 * - `expect()` asserts the rule on those answers: the status, the code, the exact text, the need, the reset, and what
 *   a verified answer holds. It throws when an assertion fails.
 *
 * More cases come in further files (`scope.cases.<part>.ts`, one writer for each file). Such a file imports the types
 * and the functions of this file, and this file appends its list to `SCOPE_CASES`.
 *
 * Node only. The player never imports this file; its vector tool does.
 */
import assert from 'node:assert/strict'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { mergeLogs, verifyLog, type LogState, type OfferedLog, type Signed } from '../../identity/_domain/keylog.ts'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '../../identity/_domain/sshsig.ts'
import { testKey } from '../../identity/_domain/testing.ts'
import { recordId } from './record.ts'
import type { OwnerPolicy, ReleaseSignature } from './release.ts'
import {
  followScope,
  HEAD_NAMESPACE,
  headMissingText,
  headPlaces,
  holderOf,
  holdHeads,
  limitTopText,
  loadBootstrap,
  noGrantText,
  noHeadText,
  notCoveredEndedText,
  poolHeads,
  staleRootText,
  verifyScoped,
  type Expected,
  type HeadFile,
  type Need,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeWalk,
} from './scope.ts'
import {
  anchorAll,
  B,
  base,
  bootstrap,
  bounds,
  carry,
  day,
  delegateChange,
  firstStep,
  grant,
  head,
  headScope,
  Person,
  person,
  policy,
  REG,
  releases,
  renewal,
  revoke,
  rootChange,
  rootPolicy,
  rootRef,
  stepOf,
  SW,
  type HeadRec,
  type ReleaseRec,
  type ScopeRec,
} from './scope.testing.ts'

// ------------------------------------------------------------------ the types

/** What one reader gets in a case. The vector file holds exactly these fields of a case. */
export interface ReaderInput {
  /** The bytes of the root file (`encodeBootstrap`), or null: a build of the program with no root. */
  pin: Uint8Array | null
  project: string
  branch: string
  /**
   * The copies of key logs that the reader holds, each with its signed entries from the first. The reader holds
   * these logs and no other: nothing comes from the root file.
   */
  logs: readonly (readonly Signed[])[]
  /** Grants, revokes, changes of owners, resolves and junk, in the order given. */
  records: readonly Uint8Array[]
  /** The head files that the reader holds, in the order given. */
  heads: readonly HeadFile[]
  follow: readonly string[]
  /** The release that the reader checks: its record bytes and its signature items. */
  release: { record: Uint8Array; signatures: readonly ReleaseSignature[] }
  /** The record bytes of the other releases that the reader holds, in any order. */
  held: readonly Uint8Array[]
  /** An ordered chain of later releases for the rule of a kept release; empty when none. */
  later: readonly Uint8Array[]
  /**
   * The checkpoint as the reader gives it: null, a checkpoint `{ id, sequence, rotation, segment }`, or, in a case of
   * the form of a checkpoint, any other value of JSON. The check gets it as it is.
   */
  checkpoint: unknown
  /** The time of the reader: `YYYY-MM-DDTHH:MM:SSZ`. */
  now: string
  /** What the reader expects of the release. Only a case that has it. */
  expected?: Expected
  /**
   * `node`: the kept heads are those of a node, which follows every scope that the heads list. Absent: those of a
   * reader, which follows the one scope of the case.
   */
  holder?: 'node'
}

/** The world of a case: what the reader gets, and the facts that the assertions of the case name. */
export type CaseWorld<F> = ReaderInput & { facts: F }

/** The real answers of a case. */
export interface CaseAnswers {
  walk: ScopeWalk
  /** The head files that the holder of the case keeps, with the kept items, in the order of service. */
  keptHeads: HeadFile[]
  check: ScopeCheck
}

/** One case of the walk of a scope and the check of a release under it. */
export interface ScopeCase<F = unknown> {
  /** A plain sentence that says the rule. Unique in the list. */
  name: string
  /** The rule that the case checks, in plain words. */
  about: string
  build(): Promise<CaseWorld<F>>
  /** The assertions of the rule on the real answers. It throws when one fails. */
  expect(answers: CaseAnswers, world: CaseWorld<F>): void | Promise<void>
}

// ------------------------------------------------------------------ the real functions

/** The logs of a reader: each copy verified as one key log (`verifyLog`), then merged with no trusted copy. */
export async function readerLogs(copies: ReaderInput['logs']): Promise<Map<string, LogState>> {
  const offered: OfferedLog[] = []
  for (const [i, copy] of copies.entries()) {
    const result = await verifyLog(copy)
    if (result.status !== 'valid') throw new Error(`The copy ${i} of a key log is not valid: ${result.reason}`)
    offered.push({ state: result.state, source: `copy ${i}` })
  }
  return mergeLogs(new Map(), offered).logs
}

/**
 * The places that the holder of a case follows: a reader follows the one scope of the case; a node follows every
 * place that the heads of the root list.
 */
async function followedPlaces(input: ReaderInput, root: RootRef): Promise<{ project: string; branch: string }[]> {
  if (input.holder !== 'node') return [{ project: input.project, branch: input.branch }]
  return headPlaces((await poolHeads(input.heads, root)).map((h) => h.head))
}

/**
 * Runs a case with the real functions of the package: the root file (`loadBootstrap`, its logs are not added), the
 * logs of the reader (`readerLogs`), the walk (`followScope`), the heads that the holder keeps (`holderOf` with the
 * places that it follows, then `holdHeads`; none with no root) and the check (`verifyScoped`).
 */
export async function answersOf(input: ReaderInput): Promise<CaseAnswers> {
  const pin = input.pin === null ? null : (await loadBootstrap(input.pin)).pin
  const logs = await readerLogs(input.logs)
  const { project, branch, records, heads, follow } = input
  const walk = await followScope({ pin, records, heads, logs, project, branch, follow })
  const now = new Date(input.now)
  let keptHeads: HeadFile[] = []
  if (pin !== null) {
    const root = { project: pin.project, branch: pin.branch, chain: pin.first.id }
    const holder = await holderOf({ pin, records, logs, follow }, await followedPlaces(input, root))
    keptHeads = await holdHeads(heads, holder, logs, now)
  }
  const check = await verifyScoped(input.release.record, input.release.signatures, walk, {
    checkpoint: input.checkpoint as ScopeCheckpoint | null,
    now,
    held: input.held,
    later: input.later,
    ...(input.expected === undefined ? {} : { expected: input.expected }),
  })
  return { walk, keptHeads, check }
}

// ------------------------------------------------------------------ assertions

/** The walk is valid with this chain and these kept records; nothing ended, nothing dropped, and this advice. */
function assertWalk(walk: ScopeWalk, want: { chain: string[]; kept: string[]; pending?: Need[] }): void {
  if (walk.status !== 'valid') assert.fail(`The walk is not valid: ${walk.code} ${walk.reason}`)
  assert.deepStrictEqual(walk.chain, want.chain)
  assert.deepStrictEqual(walk.kept, want.kept.toSorted(compareUtf8))
  assert.equal(walk.ended, null)
  assert.deepStrictEqual([...walk.dropped], [])
  assert.deepStrictEqual(walk.pending, want.pending ?? [])
}

/** The kept head files are these heads, in this order, each with exactly these kept items. */
async function assertKept(
  files: readonly HeadFile[],
  want: { id: string; signatures: readonly ReleaseSignature[] }[],
): Promise<void> {
  const got = await Promise.all(
    files.map(async (file) => ({ id: await recordId('stmt1', file.bytes), signatures: [...file.signatures] })),
  )
  assert.deepStrictEqual(
    got,
    want.map((w) => ({ id: w.id, signatures: [...w.signatures] })),
  )
}

/** The verified answer of a release of the first policy of a delegate, with no warning. */
const verifiedAnswer = (o: {
  freshness: 'unknown' | 'same' | 'next'
  release: ReleaseRec
  segment: string
  usableUntil: string | null
  policy: OwnerPolicy
}): ScopeCheck => ({
  status: 'verified',
  freshness: o.freshness,
  checkpoint: { id: o.release.id, sequence: o.release.record.sequence, rotation: null, segment: o.segment },
  usableUntil: o.usableUntil,
  policy: { id: o.policy.id, owners: [...o.policy.owners], threshold: o.policy.threshold },
  warnings: [],
})

/** After the fetch of the item that its need names, the reader of a case verifies the release. */
async function assertFetchEnds(fetched: ReaderInput): Promise<void> {
  const after = await answersOf(fetched)
  assert.equal(after.check.status, 'verified', `After the fetch: ${JSON.stringify(after.check)}`)
}

// ------------------------------------------------------------------ the worlds

/** The time of most readers: day 30 of the world. A fresh head of 14 days ends on day 44. */
const NOW = day(30)
const FRESH = day(44)

/** The fields of a reader input that most cases share. */
const reader = (
  o: Omit<ReaderInput, 'project' | 'branch' | 'follow' | 'held' | 'later' | 'checkpoint' | 'now'> &
    Partial<ReaderInput>,
): ReaderInput => ({
  project: SW,
  branch: B,
  follow: [],
  held: [],
  later: [],
  checkpoint: null,
  now: NOW,
  ...o,
})

const releaseOf = (r: ReleaseRec) => ({ record: r.bytes, signatures: r.signatures })
const files = (heads: HeadRec[]) => heads.map((h) => h.file)
const bytesOf = (records: { bytes: Uint8Array }[]) => records.map((r) => r.bytes)

/**
 * The world of an honest release: the root O (1 of 1) with the head signer H, the grant G of the software scope to
 * the delegate {Ann, Bea} (1 of 2), releases 0 and 1 of Ann, and a fresh head over G. The reader accepted release 0.
 */
async function honestWorld() {
  const w = await base()
  await w.publish(2)
  const [r0, r1] = [w.rels[0]!, w.rels[1]!]
  const fresh = await w.hd(w.G, { expires: FRESH })
  const checkpoint: ScopeCheckpoint = { id: r0.id, sequence: 0, rotation: null, segment: w.G.id }
  const input = (heads: HeadRec[]) =>
    reader({
      pin: w.boot.bytes,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      records: [w.G.bytes],
      heads: files(heads),
      release: releaseOf(r1),
      held: [r0.bytes],
      checkpoint,
    })
  return { w, r1, fresh, checkpoint, input }
}

/** The flags byte of a hardware signature with no touch and no PIN: the key signs with no person present. */
const NO_TOUCH = 0x00

/**
 * A root whose head signer is a machine that signs heads only, with one key of the kind `kind`; the grant G of the
 * software scope to {Ann} and release 0 of Ann. The machine signs a head of 14 days over G; a hardware key signs it
 * with no touch and no PIN.
 */
async function headMachineWorld(kind: 'sk-ed25519' | 'ed25519') {
  const O = await person('O')
  const key = testKey(kind, 'scope world head machine device')
  const machine = await Person.make('head machine', [key], 'scope world head machine recovery')
  const Ann = await person('Ann')
  const first = await rootPolicy([O], 1, [machine])
  const RR = rootRef(first)
  const boot = await bootstrap(first, [O, machine])
  const D = await policy([Ann], 1)
  const G = await grant({ root: RR, previous: null, delegate: D, rotation: bounds([Ann]), expires: day(365) })
  await anchorAll(O, [G])
  const [r0] = await releases(1, firstStep(D), Ann)
  const unsigned = await head({ root: RR, scopes: [headScope(G)], expires: FRESH, by: [], signers: [machine] })
  const bytes = unsigned.file.bytes
  const item: ReleaseSignature = {
    person: machine.id,
    key: key.publicKey,
    signature: kind === 'sk-ed25519' ? key.sign(bytes, HEAD_NAMESPACE, NO_TOUCH) : key.sign(bytes, HEAD_NAMESPACE),
  }
  const world = reader({
    pin: boot.bytes,
    logs: [O.snap(), machine.snap(), Ann.snap()],
    records: [G.bytes],
    heads: [{ bytes, signatures: [item] }],
    release: releaseOf(r0!),
  })
  return { world, G: G.id, head: unsigned.id, item, release: r0!, D }
}

/**
 * A root with two scopes: the grant G of the software scope and the grant Gr of the registry scope, both to the
 * delegate {Ann, Bea}. Ann publishes releases 0 to 5 of the software scope, and the root owner O revokes G through
 * release 3. Two old heads of 29 days (signed on days 20 and 19.5) name the old tip G; a newer head of 14 days
 * (signed on day 30) names the revoke. Each head lists both scopes. The time is day 40.
 */
async function twoScopesWorld() {
  const w = await base()
  const Gr = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
  await anchorAll(w.O, [Gr])
  await w.publish(6)
  const r = w.rels
  const Rv = await revoke({ root: w.RR, previous: w.G, through: r[3]! })
  const beforeRevoke = w.O.snap()
  await anchorAll(w.O, [Rv])
  const both = (tip: ScopeRec, expires: string) =>
    head({ root: w.RR, scopes: [headScope(tip), headScope(Gr)], expires, by: [w.H] })
  const old1 = await both(w.G, day(49))
  const old2 = await both(w.G, day(48.5))
  const newer = await both(Rv, day(44))
  const heads = files([old1, old2, newer])
  return { w, r, Gr, Rv, beforeRevoke, old1, old2, newer, heads }
}

// ------------------------------------------------------------------ the first cases

/** An honest release under a grant with a fresh head. */
const honest: ScopeCase<{ G: string; r1: ReleaseRec; head: HeadRec; D: OwnerPolicy }> = {
  name: 'An honest release under a grant with a fresh head is verified until the head ends',
  about:
    'The root owner approved the grant of the scope, and the head signer signed a fresh head over it. The reader ' +
    'accepted release 0 and checks release 1, which follows it. The answer is verified, with the policy of the ' +
    'delegate and the next checkpoint. Its end of use is the earlier of the end of the live grant and the end of ' +
    'the latest covering head: here the head.',
  async build() {
    const { w, r1, fresh, input } = await honestWorld()
    return { ...input([fresh]), facts: { G: w.G.id, r1, head: fresh, D: w.D } }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    assertWalk(walk, { chain: [facts.G], kept: [facts.G] })
    await assertKept(keptHeads, [{ id: facts.head.id, signatures: facts.head.file.signatures }])
    assert.deepStrictEqual(
      check,
      verifiedAnswer({ freshness: 'next', release: facts.r1, segment: facts.G, usableUntil: FRESH, policy: facts.D }),
    )
  },
}

/** The same world with no head. */
const noHead: ScopeCase<{ G: string; root: RootRef; checkpoint: ScopeCheckpoint }> = {
  name: 'With no head the same release cannot be verified, and the answer needs a head',
  about:
    'The world of the honest release, but the reader holds no head. A new release of the open segment needs a ' +
    'covering head, so the answer is cannot-verify with the text of no head. The need is a head of the root. The ' +
    'answer carries the expiry: the role, the place, the root, no end (no head ended) and the checkpoint of the ' +
    'reader.',
  async build() {
    const { w, checkpoint, input } = await honestWorld()
    return { ...input([]), facts: { G: w.G.id, root: w.RR, checkpoint } }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    assertWalk(walk, { chain: [facts.G], kept: [facts.G] })
    await assertKept(keptHeads, [])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: noHeadText(SW, B),
      need: [{ kind: 'head', root: facts.root }],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: null,
        checkpoint: facts.checkpoint,
      },
    })
  },
}

/** A checkpoint above the cut of a revoke. */
const staleAboveCut: ScopeCase<{ G: string; Rv: string; head: HeadRec; r4: string; r6: string }> = {
  name: 'A checkpoint above the cut of a revoke is stale, and its reset goes back to the cut',
  about:
    'The root owner revoked the grant through release 4. The reader accepted release 6 before it got the revoke, ' +
    'and now checks release 6 again. The checkpoint lies above the cut and is not the cut, so it is stale: invalid ' +
    'with the stale text of a cut of the root that keeps a release. The reset is a checkpoint: release 4, with the ' +
    'segment of the grant that covers it and the step of the delegate at that number.',
  async build() {
    const w = await base()
    await w.publish(7)
    const r = w.rels
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    const fresh = await w.hd(Rv, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, Rv.bytes],
        heads: files([fresh]),
        release: releaseOf(r[6]!),
        held: bytesOf(r.slice(0, 6)),
        checkpoint: { id: r[6]!.id, sequence: 6, rotation: null, segment: w.G.id },
      }),
      facts: { G: w.G.id, Rv: Rv.id, head: fresh, r4: r[4]!.id, r6: r[6]!.id },
    }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    assertWalk(walk, { chain: [facts.G, facts.Rv], kept: [facts.G, facts.Rv] })
    await assertKept(keptHeads, [{ id: facts.head.id, signatures: facts.head.file.signatures }])
    const reset = { id: facts.r4, sequence: 4, rotation: null, segment: facts.G }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(facts.G, 4, facts.r4, 6, facts.r6, reset),
      reset,
    })
  },
}

type MachineFacts = Omit<Awaited<ReturnType<typeof headMachineWorld>>, 'world'>

/** The check of the case of a head machine: the head counts, and the release is verified until the head ends. */
async function expectMachine({ walk, keptHeads, check }: CaseAnswers, { facts }: CaseWorld<MachineFacts>) {
  assertWalk(walk, { chain: [facts.G], kept: [facts.G] })
  await assertKept(keptHeads, [{ id: facts.head, signatures: [facts.item] }])
  assert.deepStrictEqual(
    check,
    verifiedAnswer({
      freshness: 'unknown',
      release: facts.release,
      segment: facts.G,
      usableUntil: FRESH,
      policy: facts.D,
    }),
  )
}

/** A head of a machine with a hardware key and no touch. */
const hardwareHead: ScopeCase<MachineFacts> = {
  name: 'A head that a machine signs with a hardware key and no touch counts, and the release is verified',
  about:
    'The head signer of the root is an always-on machine that signs heads only. Its key is a hardware key, and it ' +
    'signs the head with the flags byte 0: no touch and no PIN. A head is not a human act, so the signature counts ' +
    'with or without these flags. The head covers the scope, and the release is verified until the head ends.',
  async build() {
    const { world, ...facts } = await headMachineWorld('sk-ed25519')
    return { ...world, facts }
  },
  async expect(answers, world) {
    // The signature of the head has neither flag: a check that needs a touch refuses it.
    const { item } = world.facts
    const signed = {
      namespace: HEAD_NAMESPACE,
      key: readPublicKey(item.key).blob,
      application: XPSCAPES_APPLICATION,
    }
    const bytes = world.heads[0]!.bytes
    const free = await verifySignature(item.signature, bytes, { ...signed, present: false, verified: false })
    if (free.status !== 'valid') assert.fail(`The signature of the head is not good: ${free.reason}`)
    assert.equal(free.flags, NO_TOUCH)
    assert.equal((await verifySignature(item.signature, bytes, { ...signed, present: true })).status, 'invalid')
    await expectMachine(answers, world)
  },
}

/** A head of a machine with a software key. */
const softwareHead: ScopeCase<MachineFacts> = {
  name: 'A head that a machine signs with a software key counts, and the release is verified',
  about:
    'The same world as the head of a hardware key with no touch, but the key of the machine is a software key ' +
    '(ssh-ed25519), whose signature has no flags. The signature counts, the head covers the scope, and the release ' +
    'is verified until the head ends.',
  async build() {
    const { world, ...facts } = await headMachineWorld('ed25519')
    return { ...world, facts }
  },
  async expect(answers, world) {
    assert.match(world.facts.item.key, /^ssh-ed25519 /)
    await expectMachine(answers, world)
  },
}

type TwoScopes = Awaited<ReturnType<typeof twoScopesWorld>>

/** The answer for release 5 when the revoke is on the chain: it lies after the end of the last segment. */
const notCovered = (t: TwoScopes): ScopeCheck => ({
  status: 'invalid',
  code: 'D-NOT-COVERED',
  reason: notCoveredEndedText(SW, B, 3, t.r[3]!.id),
})

/** A reader of one of two scopes, and the newer head over a revoke that it lacks. */
const readerOfOneScope: ScopeCase<TwoScopes & { fetched: ReaderInput }> = {
  name: 'A reader of one of two scopes keeps first the newer head that names a revoke it lacks, and needs the revoke',
  about:
    'A root with a software scope and a registry scope. The root owner revoked the software scope through release ' +
    '3. The reader of the software scope holds its grant, a key log of the root owner from before the revoke, and ' +
    'three heads that list both scopes: two old heads of 29 days over the old tip (they end on days 49 and 48.5) and ' +
    'a newer head of 14 days over the revoke (it ends on day 44). A reader follows only its own scope, so the ' +
    'registry items play no part in the rank: the newer head is unmet (its tip is not on the chain of the reader) ' +
    'and the old heads are current. The reader keeps two heads of the one set of signers: the newer head first, then ' +
    'the old head with the later end. The last live row reads each counted head: the old heads are met, and the ' +
    'newer head needs the revoke. A fetch gives the revoke and the newer key log of the root owner, which approves ' +
    'it: then release 5 is not covered, as at a node.',
  async build() {
    const t = await twoScopesWorld()
    const input = (owner: Signed[], records: Uint8Array[]) =>
      reader({
        pin: t.w.boot.bytes,
        logs: [owner, t.w.H.snap(), t.w.Ann.snap()],
        records,
        heads: t.heads,
        release: releaseOf(t.r[5]!),
        now: day(40),
      })
    return {
      ...input(t.beforeRevoke, [t.w.G.bytes]),
      facts: { ...t, fetched: input(t.w.O.snap(), [t.w.G.bytes, t.Rv.bytes]) },
    }
  },
  async expect({ walk, keptHeads, check }, { facts: t }) {
    assertWalk(walk, { chain: [t.w.G.id], kept: [t.w.G.id] })
    await assertKept(keptHeads, [
      { id: t.newer.id, signatures: t.newer.file.signatures },
      { id: t.old1.id, signatures: t.old1.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('record', t.Rv.id),
      need: [{ kind: 'record', id: t.Rv.id }],
    })
    assert.deepStrictEqual((await answersOf(t.fetched)).check, notCovered(t))
  },
}

/** The same heads at a node that holds both scopes. */
const nodeOfBothScopes: ScopeCase<TwoScopes> = {
  name: 'A node that holds both scopes keeps the head over the revoke as current and the old heads as stale',
  about:
    'The world of the reader of one of two scopes, at a node that holds the records of both scopes and the newest ' +
    'key log of the root owner. A node follows every scope that the heads list, so each listed item decides: the ' +
    'newer head names both chain tips and is current; the old heads name an older tip of the software scope and ' +
    'are stale. The node keeps the same two heads in the same order. The node holds the revoke, so release 5 lies ' +
    'after the end of the last segment, which a revoke closed: it is not covered.',
  async build() {
    const t = await twoScopesWorld()
    return {
      ...reader({
        pin: t.w.boot.bytes,
        logs: [t.w.O.snap(), t.w.H.snap(), t.w.Ann.snap()],
        records: [t.w.G.bytes, t.Rv.bytes, t.Gr.bytes],
        heads: t.heads,
        release: releaseOf(t.r[5]!),
        now: day(40),
        holder: 'node',
      }),
      facts: t,
    }
  },
  async expect({ walk, keptHeads, check }, { facts: t }) {
    assertWalk(walk, { chain: [t.w.G.id, t.Rv.id], kept: [t.w.G.id, t.Rv.id] })
    await assertKept(keptHeads, [
      { id: t.newer.id, signatures: t.newer.file.signatures },
      { id: t.old1.id, signatures: t.old1.file.signatures },
    ])
    assert.deepStrictEqual(check, notCovered(t))
  },
}

// ------------------------------------------------------------------ four answers that a fetch must end

/** More than 64 records of a retired owner at a reader that is behind the root. */
const behindTheRoot: ScopeCase<{ head: HeadRec; fetched: ReaderInput }> = {
  name: 'A reader behind the root with more than 64 records of a retired owner needs the next change of the root',
  about:
    'The root owner X approved the grant, then a change of owners of the root to Y that carries the grant. X ' +
    'keeps his recovery key and, after the change, approves 65 renewals of the grant under the old version 1. The ' +
    'reader does not hold the change, so its root walk is behind: X is an owner of its top, and 66 records of its ' +
    'top version count. The walk answers the limit of the root owners, and its need is the pending needs of the root ' +
    'walk (none here), then the next change of the root (version 2). The fetch of the change ends it: then the ' +
    'renewals lie below the top and are void (only the carry path of the change counts), the head names the top, ' +
    'and the release is verified.',
  async build() {
    const X = await person('X')
    const Y = await person('Y')
    const H = await person('H', 'ed25519')
    const Ann = await person('Ann')
    const first = await rootPolicy([X], 1, [H])
    const RR = rootRef(first)
    const boot = await bootstrap(first, [X, H])
    const D = await policy([Ann], 1)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
    await anchorAll(X, [G])
    const change = await rootChange({
      before: firstStep(first),
      owners: [Y],
      threshold: 1,
      heads: [H],
      carry: [carry(G)],
    })
    await anchorAll(X, [change])
    // The retired owner approves 65 renewals of version 1, each after the one before.
    const old: ScopeRec[] = []
    for (let i = 0; i < 65; i++) old.push(await renewal({ live: G, previous: old.at(-1) ?? G, expires: day(200 + i) }))
    await anchorAll(X, old.slice(0, 64))
    await anchorAll(X, old.slice(64))
    const [r0] = await releases(1, firstStep(D), Ann)
    const over = await head({ root: RR, rootTop: change.id, scopes: [headScope(G)], expires: FRESH, by: [H] })
    const input = (records: Uint8Array[]) =>
      reader({
        pin: boot.bytes,
        logs: [X.snap(), Y.snap(), H.snap(), Ann.snap()],
        records,
        heads: files([over]),
        release: releaseOf(r0!),
      })
    const held = [G.bytes, ...bytesOf(old)]
    return { ...input(held), facts: { head: over, fetched: input([...held, change.bytes]) } }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    const answer: ScopeCheck = {
      status: 'cannot-verify',
      code: 'D-LIMIT',
      reason: limitTopText(SW, B),
      need: [{ kind: 'change', version: 2 }],
    }
    if (walk.status === 'valid') assert.fail('The walk is valid.')
    const { input: _input, ...refused } = walk
    assert.deepStrictEqual(refused, { ...answer, ids: [] })
    // The reader keeps the head over the change that it lacks: its root top is not on the walk, so it is unmet.
    await assertKept(keptHeads, [{ id: facts.head.id, signatures: facts.head.file.signatures }])
    // The check gives the answer of the walk.
    assert.deepStrictEqual(check, answer)
    await assertFetchEnds(facts.fetched)
  },
}

/** No grant: the reader holds the grant with an old key log of the root owner. */
const oldOwnerLog: ScopeCase<{ G: string; O: string; root: RootRef; head: HeadRec; fetched: ReaderInput }> = {
  name: 'A reader that holds the grant with an old key log of the root owner needs the newer key log too',
  about:
    'The reader holds the grant G, but a key log of the root owner O from before O approved it. The chain has no ' +
    'segment, so the answer is no grant. Its need is the grant after the empty chain, then a newer key log of each ' +
    'owner of the top step with no item in the slot of a short record of the top version at the start of the ' +
    'chain: here O. The advice of the walk names O too. A fetch of the grant alone would not change the answer. The ' +
    'newer key log of O ends it: with it the grant counts, and the release is verified.',
  async build() {
    const w = await base()
    const r0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    const input = (owner: Signed[]) =>
      reader({
        pin: w.boot.bytes,
        logs: [owner, w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(r0),
      })
    return {
      ...input(w.O.log.slice(0, 1)),
      facts: { G: w.G.id, O: w.O.id, root: w.RR, head: fresh, fetched: input(w.O.snap()) },
    }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    const keylog: Need = { kind: 'keylog', person: facts.O }
    assertWalk(walk, { chain: [], kept: [facts.G], pending: [keylog] })
    // The tip of the head is not on the chain of the reader: unmet, and kept.
    await assertKept(keptHeads, [{ id: facts.head.id, signatures: facts.head.file.signatures }])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: noGrantText(SW, B, facts.root),
      need: [{ kind: 'grant', root: facts.root, project: SW, branch: B, after: null }, keylog],
    })
    await assertFetchEnds(facts.fetched)
  },
}

/** A head over a root change that adds an owner whose key log the reader lacks. */
const newRootOwner: ScopeCase<{
  G: string
  change: string
  Q: string
  old: HeadRec
  ahead: HeadRec
  fetched: ReaderInput
}> = {
  name: 'A head over a root change that adds an owner needs the key log of that new owner too',
  about:
    'The root owner O approved a change of owners of the root that adds the owner Q. The reader holds the change, ' +
    'but not the key log of Q, so its root walk cannot check the join of Q and stays at version 1. A newer head ' +
    'names the change as its root top; an older head names version 1 and is met. The answer is a head need: the ' +
    'next change of the root, the key log of each owner of the top step with no item in its slot (none: O ' +
    'approved it), and the pending needs of the root walk that name no owner listed before: the key log of Q. ' +
    'The key log of Q ends it: with it the root walk takes the change, the newer head names the top, and the ' +
    'release is verified.',
  async build() {
    const w = await base()
    const r0 = await w.publish(1)
    const Q = await person('Q')
    const change = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Q],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [change])
    const old = await w.hd(w.G, { expires: day(39) })
    const ahead = await w.hd(w.G, { rootTop: change.id, expires: day(43) })
    const input = (logs: Signed[][]) =>
      reader({
        pin: w.boot.bytes,
        logs,
        records: [w.G.bytes, change.bytes],
        heads: files([old, ahead]),
        release: releaseOf(r0),
      })
    const logs = [w.O.snap(), w.H.snap(), w.Ann.snap()]
    return {
      ...input(logs),
      facts: { G: w.G.id, change: change.id, Q: Q.id, old, ahead, fetched: input([...logs, Q.snap()]) },
    }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    assertWalk(walk, { chain: [facts.G], kept: [facts.G] })
    await assertKept(keptHeads, [
      { id: facts.ahead.id, signatures: facts.ahead.file.signatures },
      { id: facts.old.id, signatures: facts.old.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('root', facts.change),
      need: [
        { kind: 'change', version: 2 },
        { kind: 'keylog', person: facts.Q },
      ],
    })
    await assertFetchEnds(facts.fetched)
  },
}

/** A covering head whose delegate top rests on a change of the delegate that a node withheld. */
const withheldDelegateChange: ScopeCase<{
  G: string
  first: string
  second: string
  old: HeadRec
  over: HeadRec
  fetched: ReaderInput
}> = {
  name: 'A head whose delegate top rests on a change that a node withheld needs that change',
  about:
    'The owners of the delegate {Ann, Bea} made two changes after release 4: the first to 2 of 2, the second to ' +
    '{Ann} alone. A node withheld the first change. The reader holds the second, and a newer head names it as the ' +
    'top of the delegate. The walk of the delegate cannot take it, and the reader holds its bytes: so it walks back ' +
    'by previousRotation through the changes that it holds, and the first ID that it does not hold is the need. The ' +
    'text names the change that the head names. The fetch of the first change ends it: with it the raw walk of the ' +
    'delegate takes both changes, the head is met, and release 4 is verified.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r4 = w.rels[4]!
    const first = await delegateChange({ before: w.s1, owners: [w.Ann, w.Bea], threshold: 2, from: 5, afterId: r4.id })
    await anchorAll(w.Ann, [first])
    const second = await delegateChange({
      before: await stepOf(first),
      owners: [w.Ann],
      threshold: 1,
      from: 5,
      afterId: r4.id,
    })
    await anchorAll(w.Ann, [second])
    await anchorAll(w.Bea, [second])
    const old = await w.hd(w.G, { expires: day(39) })
    const over = await w.hd(w.G, { delegateTop: second.id, expires: day(43) })
    const input = (records: Uint8Array[]) =>
      reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records,
        heads: files([old, over]),
        release: releaseOf(r4),
      })
    return {
      ...input([w.G.bytes, second.bytes]),
      facts: {
        G: w.G.id,
        first: first.id,
        second: second.id,
        old,
        over,
        fetched: input([w.G.bytes, first.bytes, second.bytes]),
      },
    }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    assertWalk(walk, { chain: [facts.G], kept: [facts.G] })
    await assertKept(keptHeads, [
      { id: facts.over.id, signatures: facts.over.file.signatures },
      { id: facts.old.id, signatures: facts.old.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('delegate', facts.second),
      need: [{ kind: 'record', id: facts.first }],
    })
    await assertFetchEnds(facts.fetched)
  },
}

// ------------------------------------------------------------------ the list

/** Every case, in the order of the vector file. A later part appends its list here. */
export const SCOPE_CASES: readonly ScopeCase[] = [
  honest,
  noHead,
  staleAboveCut,
  hardwareHead,
  softwareHead,
  readerOfOneScope,
  nodeOfBothScopes,
  behindTheRoot,
  oldOwnerLog,
  newRootOwner,
  withheldDelegateChange,
]
