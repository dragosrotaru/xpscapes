import { createHash } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { testKey } from '../../identity/_domain/testing.ts'
import { encodeRecord, recordId, type Value } from './record.ts'
import { encodeRelease, verifyRelease, type Release, type ReleaseSignature } from './release.ts'
import { change } from './rotation.testing.ts'
import type { Step } from './rotation.ts'
import {
  anchoredRootText,
  anchoredScopeText,
  boundsText,
  carryKeylogText,
  carryRecordText,
  CHECKPOINT_INVALID_TEXT,
  checkpointGrantAboveText,
  checkpointGrantKeylogText,
  checkpointGrantMissingText,
  clockText,
  cutChainCheckpointText,
  cutChainReleaseText,
  cutFollowText,
  cutNumberText,
  delegateHeadText,
  delegateWalkText,
  droppedCheckpointText,
  droppedEndedText,
  droppedOmitText,
  endedHeadText,
  endedText,
  expiredText,
  farCheckpointText,
  farReleaseText,
  FORK_OLDER_TEXT,
  forkReleaseText,
  forkSameText,
  forkText,
  futureHeadText,
  headKeylogText,
  headLogsText,
  headMissingText,
  headNoFetchText,
  headRootConflictText,
  jumpFarText,
  jumpMissingText,
  LIMIT_HEADS_TEXT,
  LIMIT_RECORDS_TEXT,
  limitTopText,
  mayKeep,
  noGrantText,
  noHeadSignersText,
  noHeadText,
  noRoleText,
  noRootText,
  notCoveredEndedText,
  notCoveredText,
  offCutDelegateText,
  offCutRootText,
  placeText,
  RELEASE_FORM_TEXT,
  RELEASE_SIGNER_TWICE_TEXT,
  RELEASE_SIZE_TEXT,
  resetChainText,
  ROOT_ROLE_TEXT,
  roleNameText,
  rootWalkText,
  scopeConflictText,
  staleDelegateText,
  staleNoneKeptText,
  staleRootText,
  usableText,
  verifyScoped,
  wrongLinkText,
  type Expected,
  type Need,
  type ScopeCheck,
  type ScopeCheckpoint,
} from './scope.ts'
import {
  anchorAll,
  B,
  base,
  bootstrap,
  bounds,
  carry,
  DAY,
  DAY0,
  day,
  delegateChange,
  firstStep,
  grant,
  head,
  headScope,
  person,
  policy,
  REG,
  release,
  releases,
  renewal,
  revoke,
  ROOT,
  rootChange,
  rootPolicy,
  rootRef,
  stepOf,
  SW,
  walkOf,
  type ReleaseRec,
  type ScopeRec,
  type View,
} from './scope.testing.ts'

const SLOW = { timeout: 300_000 }
const word = (text: string) => 'stmt1:' + createHash('sha256').update(text).digest('hex')
/** The time of the reader in most tests: day 30 of the world. A head made by `hd` ends on day 60. */
const NOW = new Date(DAY0 + 30 * DAY)
const at = (n: number) => new Date(DAY0 + Math.round(n * DAY))

type World = Awaited<ReturnType<typeof base>>
type Bytes = ReleaseRec

/** One check: the view of the reader, the release and the options. */
interface Case {
  records: View['records']
  release: { bytes: Uint8Array; signatures?: ReleaseSignature[] }
  heads?: View['heads']
  logs?: View['logs']
  follow?: string[]
  project?: string
  pin?: View['pin']
  held?: (Bytes | Uint8Array)[]
  later?: Uint8Array[]
  checkpoint?: ScopeCheckpoint | null
  now?: Date
  expected?: Expected
}

async function check(w: World, c: Case): Promise<ScopeCheck> {
  const view: View = { pin: w.boot.pin, logs: c.logs ?? [w.O, w.H, w.Ann, w.Bea, w.Cy], records: c.records }
  if (c.heads !== undefined) view.heads = c.heads
  if (c.follow !== undefined) view.follow = c.follow
  if (c.project !== undefined) view.project = c.project
  if (c.pin !== undefined) view.pin = c.pin
  const { walk } = await walkOf(view)
  return verifyScoped(c.release.bytes, c.release.signatures ?? [], walk, {
    checkpoint: c.checkpoint ?? null,
    now: c.now ?? NOW,
    held: (c.held ?? []).map((h) => (h instanceof Uint8Array ? h : h.bytes)),
    later: c.later ?? [],
    ...(c.expected !== undefined ? { expected: c.expected } : {}),
  })
}

/** A release record with no signature: the bytes of a release that the reader holds. */
async function bare(
  sequence: number,
  previous: string | null,
  step: Step,
  o: { project?: string; seed?: string } = {},
): Promise<Bytes> {
  const record: Release = {
    v: 1,
    kind: 'release',
    project: o.project ?? SW,
    branch: B,
    commit: {
      algorithm: 'sha1',
      id: createHash('sha1')
        .update(`${o.seed ?? 'bare'} ${sequence}`)
        .digest('hex'),
    },
    manifest: 'sha256:' + 'c'.repeat(64),
    previous,
    sequence,
    policy: step.policy.id,
    signers: [{ person: 'keylog1:' + 'a'.repeat(64), keylog: 'keylog1:' + 'a'.repeat(64) }],
  }
  if (step.version >= 2) record.policyVersion = step.version
  if (step.rotation !== null && step.cut?.from === sequence) record.policyRotation = step.rotation
  const bytes = encodeRelease(record)
  return { bytes, id: await recordId('stmt1', bytes), record, signatures: [] }
}

/** `count` bare releases in a row after `after`. */
async function bareChain(after: { id: string; record: Release }, count: number, step: Step, seed = 'bare') {
  const list: Bytes[] = []
  let previous = after
  for (let i = 0; i < count; i++) {
    previous = await bare(previous.record.sequence + 1, previous.id, step, { seed })
    list.push(previous as Bytes)
  }
  return list
}

/** A signed release of `step` after `previous` at `sequence` (a fork when `previous` is not the honest one). */
const signed = (
  sequence: number,
  previous: ReleaseRec | string | null,
  step: Step,
  by: Awaited<ReturnType<typeof person>>,
) => release({ sequence, previous, step, signers: [by] })

/** `count` releases of the registry scope in a row, signed by Ann under the first step of D. */
async function regReleases(w: World, count: number) {
  const list: ReleaseRec[] = []
  for (let i = 0; i < count; i++)
    list.push(await release({ sequence: i, previous: list.at(-1) ?? null, step: w.s1, signers: [w.Ann], project: REG }))
  return list
}

const cpOf = (
  r: { id: string; record: Release },
  segment: string,
  rotation: string | null = null,
): ScopeCheckpoint => ({
  id: r.id,
  sequence: r.record.sequence,
  rotation,
  segment,
})

// ------------------------------------------------------------------ every text of the table, produced by a test

/** Each text of the table of answers, by code and number. A test that gets it exactly marks it. */
const TABLE = [
  'D-ROLE 1',
  'D-ROLE 2',
  'D-ROLE 3',
  'D-NO-ROOT',
  'D-LIMIT 1',
  'D-LIMIT 2',
  'D-LIMIT 3',
  'D-ROOT 1',
  'D-ROOT 2',
  'D-CARRY-NEED 1',
  'D-CARRY-NEED 2',
  'D-CONFLICT walk',
  'D-CONFLICT head',
  'D-PLACE',
  'D-DROPPED 1',
  'D-DROPPED 2',
  'D-DROPPED 3',
  'D-ENDED',
  'D-STALE 1',
  'D-STALE 2',
  'D-STALE 3',
  'D-NONE 1',
  'D-NONE 2',
  'D-NONE 3',
  'D-NONE 4',
  'D-NOT-COVERED 1',
  'D-NOT-COVERED 2',
  'D-OFF-CUT 1',
  'D-OFF-CUT 2',
  'D-CUT-CHAIN 1',
  'D-CUT-CHAIN 1 delegate',
  'D-CUT-CHAIN 2',
  'D-CUT-CHAIN 3',
  'D-CUT-CHAIN 3 delegate',
  'D-CUT-CHAIN 4',
  'D-CUT-CHAIN 4 delegate',
  'D-CUT-CHAIN 5',
  'D-CUT-CHAIN 6',
  'D-CLOCK',
  'D-EXPIRED',
  'D-ANCHORED root',
  'D-ANCHORED scope',
  'D-NO-HEAD 1',
  'D-NO-HEAD 2',
  'D-NO-HEAD 3',
  'D-NO-HEAD 4',
  'D-NO-HEAD 5',
  'D-NO-HEAD 6',
  'D-HEAD-NEED 1 root',
  'D-HEAD-NEED 1 record',
  'D-HEAD-NEED 1 delegate',
  'D-HEAD-NEED 2 record',
  'D-HEAD-NEED 2 delegate',
  'D-HEAD-NEED 3 walk',
  'D-HEAD-NEED 3 chain',
  'D-CUT 1',
  'D-CUT 2',
  'D-CUT 3',
  'D-BOUNDS',
  'D-RELEASE 1',
  'D-RELEASE 2',
  'D-RELEASE 3',
  'D-JUMP 1',
  'D-JUMP 2',
  'D-FORK 1',
  'D-FORK 2',
  'D-FORK 3',
  'D-FORK 4',
  'D-USABLE',
] as const
type Label = (typeof TABLE)[number]
const seen = new Set<Label>()

/** The answer is exactly `want` (a reset that is absent stays absent, a null reset stays null), and marks the text. */
function expectAnswer(got: ScopeCheck, want: ScopeCheck, label: Label) {
  expect(got).toStrictEqual(want)
  seen.add(label)
}

afterAll(() => {
  // Each text of the table is produced by at least one test of this file.
  const missing = TABLE.filter((label) => !seen.has(label))
  if (missing.length) throw new Error(`No test produced these texts: ${missing.join(', ')}`)
})

// ------------------------------------------------------------------ worlds

/** The base world with releases 0 to `n - 1` of the delegate, and a fresh head over the grant. */
async function opened(n = 6, o: Parameters<typeof base>[0] = {}) {
  const w = await base(o)
  await w.publish(n)
  const h = await w.hd(w.G)
  return { w, r: w.rels, h }
}

/** The base world where grant Gnext (delegate Dc = {Cy}) supersedes G through release 4, with releases of Cy after it. */
async function superseded(through: ReleaseRec | { sequence: number; id: string } | null = null) {
  const { w, r } = await opened(6)
  const Gnext = await grant({ root: w.RR, previous: w.G, delegate: w.Dc, expires: day(365), through: through ?? r[4]! })
  await anchorAll(w.O, [Gnext])
  const c1 = firstStep(w.Dc)
  const t5 = await signed(5, (through ?? r[4]!).id, c1, w.Cy)
  const t6 = await signed(6, t5, c1, w.Cy)
  const t7 = await signed(7, t6, c1, w.Cy)
  return { w, r, Gnext, c1, t5, t6, t7, h2: await w.hd(Gnext) }
}

/** A change of the delegate to {Ann} from release `from`, after `after`, approved by Ann. */
async function changed(w: World, from: number, after: string | null, before: Step = w.s1, owners = [w.Ann]) {
  const C = await delegateChange({ before, owners, threshold: 1, from, afterId: after })
  await anchorAll(w.Ann, [C])
  return { C, step: await stepOf(C) }
}

async function closed(n = 6) {
  const { w, r } = await opened(n)
  const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
  await anchorAll(w.O, [Rv])
  return { w, r, Rv }
}

const expiryOf = (w: World, expiredAt: string | null) => ({
  role: 'software' as const,
  project: SW,
  branch: B,
  root: w.RR,
  expiredAt,
  checkpoint: null,
})

async function cutAt(after: (w: World, r: ReleaseRec[]) => Promise<{ id: string; from: number }>) {
  const { w, r, h } = await opened(5)
  const { id, from } = await after(w, r)
  const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from, afterId: id })
  await anchorAll(w.Ann, [C])
  return { w, r, h, C, step: await stepOf(C) }
}

/**
 * The root ends G at a cut at 4 with the ID that `cut` gives, and the next grant opens a segment after that cut.
 * The renewal of the next grant is the grant of the checkpoint at 6: it is dropped, and the chain of the checkpoint
 * arrives at the cut.
 */
async function droppedAfterCut(cut: (w: World, r: ReleaseRec[]) => Promise<{ id: string }>) {
  const { w, r } = await opened(5)
  const named = await cut(w, r)
  const Rv = await revoke({ root: w.RR, previous: w.G, through: { sequence: 4, id: named.id } })
  const Gnext = await grant({ root: w.RR, previous: Rv, delegate: w.Dc, expires: day(365) })
  const Rnext = await renewal({ live: Gnext, previous: Gnext, expires: day(390) })
  await anchorAll(w.O, [Rv, Gnext, Rnext])
  const c1 = firstStep(w.Dc)
  const t5 = await signed(5, named.id, c1, w.Cy)
  const t6 = await signed(6, t5, c1, w.Cy)
  const t7 = await signed(7, t6, c1, w.Cy)
  const view = { records: [w.G, Rv, Gnext, Rnext], release: t7, checkpoint: cpOf(t6, Rnext.id) }
  return { w, r, Rnext, t5, t6, view }
}

/** The answer for a grant of the checkpoint that is dropped, with no reset. */
const droppedNoReset = (id: string): ScopeCheck => ({
  status: 'invalid',
  code: 'D-DROPPED',
  reason: droppedCheckpointText(id, null),
  reset: null,
})

/** The third text of a wrong cut for a cut of the delegate at release 2, named by the change `C`. */
const delegateCutText = (C: { id: string }, cut: string): ScopeCheck => ({
  status: 'invalid',
  code: 'D-CUT',
  reason: wrongLinkText(C.id, cut, 2, SW, B),
})

/**
 * A closed segment: the delegate changes to {Ann} from release 3 (C), and with `more` to {Ann, Bea} from release 4
 * (E). The cut of the root names a release 4 under the first step, after the release at 3 that `make` gives.
 */
async function closedAfterChange(
  make: (w: World, r: ReleaseRec[], steps: Step[]) => Promise<ReleaseRec>,
  more = false,
) {
  const { w, r } = await opened(3)
  const { C, step } = await changed(w, 3, r[2]!.id)
  const steps = [w.s1, step]
  const records: View['records'] = [w.G, C]
  if (more) {
    const E = await delegateChange({ before: step, owners: [w.Ann, w.Bea], threshold: 1, from: 4, afterId: word('e3') })
    await anchorAll(w.Ann, [E])
    steps.push(await stepOf(E))
    records.push(E)
  }
  const at3 = await make(w, r, steps)
  const x4 = await signed(4, at3, w.s1, w.Ann)
  const Rv = await revoke({ root: w.RR, previous: w.G, through: x4 })
  await anchorAll(w.O, [Rv])
  return { w, r, C, at3, x4, records: [...records, Rv] }
}

// ------------------------------------------------------------------ the tests

describe('the verified answer', SLOW, () => {
  it('verifies a new release of the open segment with exactly the keys of a verified answer', async () => {
    const { w, r, h } = await opened(2)
    const got = await check(w, { records: [w.G], heads: [h], release: r[1]!, held: [r[0]!] })
    expect(got).toStrictEqual({
      status: 'verified',
      freshness: 'unknown',
      checkpoint: { id: r[1]!.id, sequence: 1, rotation: null, segment: w.G.id },
      usableUntil: day(60),
      policy: { id: w.D.id, owners: [...w.D.owners], threshold: 1 },
      warnings: [],
    })
  })

  it('gives the end of the use as the earlier of the end of the live grant and the latest covering head', async () => {
    const { w, r } = await opened(1, { life: 40 })
    const late = await w.hd(w.G, { expires: day(55) })
    const early = await w.hd(w.G, { expires: day(45) })
    const got = await check(w, { records: [w.G], heads: [late, early], release: r[0]! })
    expect(got).toMatchObject({ status: 'verified', usableUntil: day(40) })
    const longer = await check(w, { records: [w.G], heads: [early], release: r[0]!, now: at(20) })
    expect(longer).toMatchObject({ status: 'verified', usableUntil: day(40) })
    const { w: w2, r: r2 } = await opened(1)
    const got2 = await check(w2, { records: [w2.G], heads: [await w2.hd(w2.G, { expires: day(45) })], release: r2[0]! })
    expect(got2).toMatchObject({ status: 'verified', usableUntil: day(45) })
  })

  it('may keep a verified answer only before its end of use, and the text of an ended result', async () => {
    const { w, r, h } = await opened(1)
    const got = await check(w, { records: [w.G], heads: [h], release: r[0]! })
    expect(mayKeep(got, at(59))).toBe(true)
    expect(mayKeep(got, at(60))).toBe(false)
    expect(mayKeep({ ...(got as Extract<ScopeCheck, { status: 'verified' }>), usableUntil: null }, at(900))).toBe(true)
    expect(mayKeep({ status: 'invalid', code: 'D-FORK', reason: 'x' }, at(1))).toBe(false)
    // The holder shows this text when it refuses a result after its end (the text has no row of the check).
    expect(usableText(day(60))).toBe(
      'This result rests on a grant or a head that ended at 2027-03-02T00:00:00Z. Verify again before you keep it.',
    )
    seen.add('D-USABLE')
  })
})

describe('the role and the place', SLOW, () => {
  it('gives the role answer of the walk before any other row, for each of its three texts', async () => {
    const { w, r } = await opened(1)
    expectAnswer(
      await check(w, { records: [w.G], release: r[0]!, project: 'project1:aurora' }),
      { status: 'invalid', code: 'D-ROLE', reason: noRoleText('project1:aurora') },
      'D-ROLE 1',
    )
    expectAnswer(
      await check(w, { records: [w.G], release: { bytes: new Uint8Array([1]) }, project: 'software:Bad' }),
      { status: 'invalid', code: 'D-ROLE', reason: roleNameText('software:Bad') },
      'D-ROLE 2',
    )
    expectAnswer(
      await check(w, { records: [w.G], release: r[0]!, pin: { ...w.boot.pin, project: 'software:root' } }),
      { status: 'invalid', code: 'D-ROLE', reason: ROOT_ROLE_TEXT },
      'D-ROLE 3',
    )
  })

  it('refuses bytes that are not a release with the texts of the plain reader', async () => {
    const { w, r, h } = await opened(1)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: { bytes: encodeRecord({ kind: 'junk' }) } }),
      { status: 'invalid', code: 'D-RELEASE', reason: RELEASE_FORM_TEXT },
      'D-RELEASE 1',
    )
    const big = await check(w, { records: [w.G], release: { bytes: new Uint8Array(64 * 1024 + 1) } })
    expect(big).toStrictEqual({ status: 'invalid', code: 'D-RELEASE', reason: RELEASE_SIZE_TEXT })
    // A release that names one signer twice: the scoped reader and the plain reader give the same text.
    const twice = { ...r[0]!.record, signers: [...r[0]!.record.signers, ...r[0]!.record.signers] }
    const bytes = encodeRelease(twice)
    const sigs = await Promise.all(
      w.Ann.devices.map(async (d) => ({
        person: w.Ann.id,
        key: d.publicKey,
        signature: await d.sign(bytes, 'xpscapes-release@1'),
      })),
    )
    const got = await check(w, { records: [w.G], heads: [h], release: { bytes, signatures: sigs } })
    expect(got).toStrictEqual({ status: 'invalid', code: 'D-RELEASE', reason: RELEASE_SIGNER_TWICE_TEXT })
    const plain = await verifyRelease(bytes, sigs, { logs: new Map([[w.Ann.id, await w.Ann.state()]]), steps: [w.s1] })
    expect(plain.reason).toBe(RELEASE_SIGNER_TWICE_TEXT)
    expect(RELEASE_SIZE_TEXT).toBe('The release record is too large.')
    expect(RELEASE_FORM_TEXT).toBe('The record does not have the fields of a release.')
  })

  it('refuses bytes that are no canonical record with the text that the plain reader gives for them', async () => {
    const { w, h } = await opened(1)
    for (const bytes of [new Uint8Array([1, 2]), new Uint8Array([0x30, 0x3a])]) {
      const sigs = await Promise.all(
        w.Ann.devices.map(async (d) => ({
          person: w.Ann.id,
          key: d.publicKey,
          signature: await d.sign(bytes, 'xpscapes-release@1'),
        })),
      )
      const plain = await verifyRelease(bytes, sigs, {
        logs: new Map([[w.Ann.id, await w.Ann.state()]]),
        steps: [w.s1],
      })
      expect(plain.status).toBe('invalid')
      expect(plain.reason).not.toBe(RELEASE_FORM_TEXT)
      expect(await check(w, { records: [w.G], heads: [h], release: { bytes, signatures: sigs } })).toStrictEqual({
        status: 'invalid',
        code: 'D-RELEASE',
        reason: plain.reason,
      })
    }
  })

  it('refuses a release of another place, and takes a release of the scope', async () => {
    const { w, r, h } = await opened(1)
    const other = await release({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann], project: REG })
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: other }),
      { status: 'invalid', code: 'D-PLACE', reason: placeText(REG, B, SW, B) },
      'D-PLACE',
    )
    expect(placeText('a', 'b', 'c', 'd')).toBe('The release is for a b, not for c d.')
    expect((await check(w, { records: [w.G], heads: [h], release: r[0]! })).status).toBe('verified')
  })
})

describe('the answer of the walk', SLOW, () => {
  it('gives the answer of a walk that is not valid with its status, code, reason, need and IDs', async () => {
    const { w, r } = await opened(1)
    expectAnswer(
      await check(w, { records: [w.G], release: r[0]!, pin: null }),
      { status: 'cannot-verify', code: 'D-NO-ROOT', reason: noRootText(SW), need: [] },
      'D-NO-ROOT',
    )
    const junk = Array.from({ length: 257 }, (_, i) => new Uint8Array([i % 256, 1]))
    expectAnswer(
      await check(w, { records: junk, release: r[0]! }),
      { status: 'cannot-verify', code: 'D-LIMIT', reason: LIMIT_RECORDS_TEXT, need: [] },
      'D-LIMIT 1',
    )
    const hd = await w.hd(w.G)
    expectAnswer(
      await check(w, { records: [w.G], heads: Array(65).fill(hd), release: r[0]! }),
      { status: 'cannot-verify', code: 'D-LIMIT', reason: LIMIT_HEADS_TEXT, need: [] },
      'D-LIMIT 2',
    )
    const pin = { ...w.boot.pin, first: { ...w.boot.pin.first, id: 'policy1:' + '0'.repeat(64) } }
    expectAnswer(
      await check(w, { records: [w.G], release: r[0]!, pin }),
      {
        status: 'invalid',
        code: 'D-ROOT',
        reason: rootWalkText('The first policy does not have the ID of its content.'),
      },
      'D-ROOT 1',
    )
  })

  it('gives the limit of the root owners and the needs of a carry path through the check', async () => {
    const { w, r } = await opened(1)
    const chain: ScopeRec[] = [w.G]
    for (let i = 0; i < 65; i++)
      chain.push(await renewal({ live: w.G, previous: chain.at(-1)!, expires: day(366 + i) }))
    for (let i = 1; i < chain.length; i += 64) await anchorAll(w.O, chain.slice(i, i + 64))
    expectAnswer(
      await check(w, { records: chain, release: r[0]! }),
      { status: 'cannot-verify', code: 'D-LIMIT', reason: limitTopText(SW, B), need: [{ kind: 'change', version: 2 }] },
      'D-LIMIT 3',
    )
    const v = await base()
    const [r0] = await releases(1, v.s1, v.Ann)
    const X = await renewal({ live: v.G, previous: v.G, expires: day(400) })
    const Y = await renewal({ live: v.G, previous: X, expires: day(410) })
    await anchorAll(v.O, [X, Y])
    const ch = await rootChange({
      before: firstStep(v.rootFirst),
      owners: [v.O],
      threshold: 1,
      heads: [v.H, v.Cy],
      carry: [carry(Y)],
    })
    await anchorAll(v.O, [ch])
    expectAnswer(
      await check(v, { records: [v.G, Y, ch], release: r0! }),
      {
        status: 'cannot-verify',
        code: 'D-CARRY-NEED',
        reason: carryRecordText(ch.id, Y.id, X.id),
        need: [{ kind: 'record', id: X.id }],
      },
      'D-CARRY-NEED 1',
    )
  })

  it('gives the key log needs of a carry path and the conflicts of the walk through the check', async () => {
    const X = await person('X'),
      Y = await person('Y'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([X, Y], 1, [H])
    const boot = await bootstrap(rf, [X, Y, H])
    const D = await policy([Ann], 1)
    const RR = rootRef(rf)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(300) })
    const ch = await rootChange({ before: firstStep(rf), owners: [Y], threshold: 1, heads: [H], carry: [carry(G)] })
    await anchorAll(X, [ch])
    const xOld = X.snap()
    await anchorAll(X, [G])
    const [r0] = await releases(1, firstStep(D), Ann)
    const w = { boot } as unknown as World
    const got = await check(w, { records: [G, ch], logs: [xOld, Y, H, Ann], release: r0! })
    expectAnswer(
      got,
      {
        status: 'cannot-verify',
        code: 'D-CARRY-NEED',
        reason: carryKeylogText(0, 1, G.id, [X.id, Y.id].toSorted()),
        need: [X.id, Y.id].toSorted().map((who) => ({ kind: 'keylog', person: who })) as Need[],
      },
      'D-CARRY-NEED 2',
    )
    // Two approved candidates at the top, and two approved changes of the root.
    const Ga = await grant({ root: RR, previous: null, delegate: D, expires: day(200) })
    const Gb = await grant({ root: RR, previous: null, delegate: D, expires: day(201) })
    const X2 = await person('X'),
      Y2 = await person('Y')
    await anchorAll(X2, [Ga])
    await anchorAll(Y2, [Gb])
    const both = [Ga.id, Gb.id].toSorted()
    expectAnswer(
      await check(w, { records: [Ga, Gb], logs: [X2, Y2, H, Ann], release: r0! }),
      { status: 'conflict', code: 'D-CONFLICT', reason: scopeConflictText(both, SW, B), ids: both },
      'D-CONFLICT walk',
    )
    const c1 = await rootChange({ before: firstStep(rf), owners: [X], threshold: 1, heads: [H], carry: [carry(Ga)] })
    const c2 = await rootChange({ before: firstStep(rf), owners: [Y], threshold: 1, heads: [H], carry: [carry(Ga)] })
    const X3 = await person('X'),
      Y3 = await person('Y')
    await anchorAll(X3, [Ga, c1])
    await anchorAll(Y3, [c2])
    const root = await check(w, { records: [Ga, c1, c2], logs: [X3, Y3, H, Ann], release: r0! })
    expect(root).toMatchObject({ status: 'conflict', code: 'D-ROOT', ids: [c1.id, c2.id].toSorted() })
    expect(Object.keys(root).toSorted()).toEqual(['code', 'ids', 'reason', 'status'])
  })
})

describe('the grant of the checkpoint', SLOW, () => {
  it('goes on when the grant of the checkpoint opened a segment of the chain', async () => {
    const { w, r, h } = await opened(3)
    const got = await check(w, {
      records: [w.G],
      heads: [h],
      release: r[2]!,
      held: [r[1]!],
      checkpoint: cpOf(r[1]!, w.G.id),
    })
    expect(got).toMatchObject({ status: 'verified', freshness: 'next' })
  })

  it('refuses a checkpoint that is not in the form of a checkpoint of a scope', async () => {
    const { w, r, h } = await opened(3)
    const good = cpOf(r[1]!, w.G.id)
    const { segment: _segment, ...three } = good
    for (const checkpoint of [
      { ...good, segment: null },
      { ...good, sequence: -1 },
      { ...good, more: 1 } as ScopeCheckpoint,
      three as ScopeCheckpoint,
      { ...good, id: 'stmt1:' + 'A'.repeat(64) },
      { ...good, sequence: 1.5 },
      { ...good, sequence: '1' } as unknown as ScopeCheckpoint,
      { ...good, sequence: Number.MAX_SAFE_INTEGER + 1 },
      { ...good, rotation: 5 } as unknown as ScopeCheckpoint,
      { ...good, rotation: 'x' },
      { ...good, segment: w.G.id.toUpperCase() },
      'a checkpoint' as unknown as ScopeCheckpoint,
      7 as unknown as ScopeCheckpoint,
      [good.id, good.sequence, good.rotation, good.segment] as unknown as ScopeCheckpoint,
    ])
      expect(await check(w, { records: [w.G], heads: [h], release: r[2]!, checkpoint })).toStrictEqual({
        status: 'invalid',
        code: 'D-RELEASE',
        reason: CHECKPOINT_INVALID_TEXT,
      })
  })

  it('needs the newer changes of the root, with no reset, when the grant of the checkpoint is above the top', async () => {
    const { w, r, h } = await opened(3)
    const above = await grant({ root: w.RR, previous: w.G, rootVersion: 2, delegate: w.Dc, expires: day(300) })
    const cp = cpOf(r[1]!, above.id)
    expectAnswer(
      await check(w, { records: [w.G, above], heads: [h], release: r[2]!, checkpoint: cp }),
      {
        status: 'cannot-verify',
        code: 'D-NONE',
        reason: checkpointGrantAboveText(above.id),
        need: [{ kind: 'change', version: 2 }],
      },
      'D-NONE 4',
    )
    // With pending needs of the root walk, those are the needs.
    const waiting = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    expect(
      await check(w, { records: [w.G, above, waiting], heads: [h], release: r[2]!, checkpoint: cp }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: checkpointGrantAboveText(above.id),
      need: [{ kind: 'keylog', person: w.O.id, after: await w.O.head() }],
    })
  })

  it('needs newer key logs when the grant of the checkpoint is short of approval and an owner has no item', async () => {
    const { w, r, h } = await opened(3)
    const loose = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    expectAnswer(
      await check(w, { records: [w.G, loose], heads: [h], release: r[2]!, checkpoint: cpOf(r[1]!, loose.id) }),
      {
        status: 'cannot-verify',
        code: 'D-NONE',
        reason: checkpointGrantKeylogText(loose.id, [w.O.id]),
        need: [{ kind: 'keylog', person: w.O.id }],
      },
      'D-NONE 3',
    )
  })

  it('asks key logs for the grant of the checkpoint only when the owners with no item can reach the threshold', async () => {
    const O = await person('O'),
      O2 = await person('O2'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([O, O2], 2, [H])
    const boot = await bootstrap(rf, [O, O2, H])
    const D = await policy([Ann], 1)
    const RR = rootRef(rf)
    const r = await releases(3, firstStep(D), Ann)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(300) })
    await anchorAll(O, [G])
    await anchorAll(O2, [G])
    const rival = await renewal({ live: G, previous: G, expires: day(301) })
    const cg = await renewal({ live: G, previous: G, expires: day(302) })
    const before = O.snap()
    await anchorAll(O, [rival])
    await anchorAll(O, [cg])
    const w = { boot } as unknown as World
    const view = {
      records: [G, rival, cg],
      heads: [await head({ root: RR, scopes: [headScope(G)], expires: day(60), by: [H] })],
      release: r[2]!,
      checkpoint: cpOf(r[1]!, cg.id),
    }
    // O approved a rival first: only O2 can still approve, and one approval is short of two. The grant is dropped.
    expect(await check(w, { ...view, logs: [O, O2, H, Ann] })).toStrictEqual({
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(cg.id, null),
      reset: null,
    })
    // With an older log of O both owners have no item: newer key logs of both can reach the threshold.
    const both = [O.id, O2.id].toSorted()
    expect(await check(w, { ...view, logs: [before, O2, H, Ann] })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: checkpointGrantKeylogText(cg.id, both),
      need: both.map((who) => ({ kind: 'keylog', person: who })),
    })
  })

  it('answers dropped with a reset for any other held record of the scope, a renewal included', async () => {
    const { w, r } = await opened(3)
    const R = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    await anchorAll(w.O, [R])
    const hr = await w.hd(R)
    expectAnswer(
      await check(w, { records: [w.G, R], heads: [hr], release: r[2]!, checkpoint: cpOf(r[1]!, R.id) }),
      { status: 'invalid', code: 'D-DROPPED', reason: droppedCheckpointText(R.id, null), reset: null },
      'D-DROPPED 2',
    )
    // A held revoke as the segment is a record of the scope too.
    const Rv = await revoke({ root: w.RR, previous: R, through: r[2]! })
    await anchorAll(w.O, [Rv])
    expect(
      await check(w, { records: [w.G, R, Rv], release: r[1]!, held: [r[2]!], checkpoint: cpOf(r[1]!, Rv.id) }),
    ).toMatchObject({ status: 'invalid', code: 'D-DROPPED', reset: null })
  })

  it('resets to the highest cut that the chain of the checkpoint reaches, in the segment that covers it', async () => {
    const s = await superseded()
    const Rnext = await renewal({ live: s.Gnext, previous: s.Gnext, expires: day(390) })
    await anchorAll(s.w.O, [Rnext])
    const reset = { id: s.r[4]!.id, sequence: 4, rotation: null, segment: s.w.G.id }
    const common = {
      records: [s.w.G, s.Gnext, Rnext],
      heads: [await s.w.hd(Rnext)],
      release: s.t7,
      checkpoint: cpOf(s.t6, Rnext.id),
    }
    expect(await check(s.w, { ...common, held: [s.t5, s.t6] })).toStrictEqual({
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(Rnext.id, reset),
      reset,
    })
    // A missing release on the walk: the need, no reset.
    expectAnswer(
      await check(s.w, { ...common, held: [s.t6] }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: resetChainText(4, 6, SW, B),
        need: [{ kind: 'record', id: s.t5.id }],
      },
      'D-CUT-CHAIN 5',
    )
  })

  it('gives no reset when the walk of the reset meets held bytes that are not the release before', async () => {
    const s = await superseded()
    const Rnext = await renewal({ live: s.Gnext, previous: s.Gnext, expires: day(390) })
    await anchorAll(s.w.O, [Rnext])
    const odd = await bare(6, s.w.G.id, s.c1)
    const got = await check(s.w, {
      records: [s.w.G, s.Gnext, Rnext],
      release: s.t7,
      held: [odd],
      checkpoint: cpOf(odd, Rnext.id),
    })
    expect(got).toStrictEqual({
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(Rnext.id, null),
      reset: null,
    })
  })

  it('skips a cut that names a held release under another number', async () => {
    const { w, r } = await opened(6)
    const Gnext = await grant({
      root: w.RR,
      previous: w.G,
      delegate: w.Dc,
      expires: day(365),
      through: { sequence: 4, id: r[3]!.id },
    })
    await anchorAll(w.O, [Gnext])
    const Rnext = await renewal({ live: Gnext, previous: Gnext, expires: day(390) })
    await anchorAll(w.O, [Rnext])
    const c1 = firstStep(w.Dc)
    const t5 = await signed(5, r[3]!.id, c1, w.Cy)
    const t6 = await signed(6, t5, c1, w.Cy)
    const records = [w.G, Gnext, Rnext]
    const got = await check(w, { records, release: t6, held: [t5, r[3]!], checkpoint: cpOf(t6, Rnext.id) })
    expect(got).toMatchObject({ status: 'invalid', code: 'D-DROPPED', reset: null })
    // Without the held release the cut is not known to be wrong, and the walk reaches it.
    const known = await check(w, { records, release: t6, held: [t5], checkpoint: cpOf(t6, Rnext.id) })
    expect(known).toMatchObject({ code: 'D-DROPPED', reset: { id: r[3]!.id, sequence: 4, segment: w.G.id } })
  })

  it('skips a cut whose held bytes are no release of this place, so that a reset never names such bytes', async () => {
    // Bytes that are no release, as a record of the input.
    const J = await noRelease(5)
    const a = await droppedAfterCut(async () => J)
    expect(await check(a.w, { ...a.view, records: [...a.view.records, J.bytes], held: [a.t5, a.t6] })).toStrictEqual(
      droppedNoReset(a.Rnext.id),
    )
    // A checkpoint at that cut is no reset either.
    expect(
      await check(a.w, {
        ...a.view,
        records: [...a.view.records, J.bytes],
        checkpoint: { id: J.id, sequence: 4, rotation: null, segment: a.Rnext.id },
      }),
    ).toStrictEqual(droppedNoReset(a.Rnext.id))
    // A release of another place under the ID of the cut.
    let other: Bytes | undefined
    const b = await droppedAfterCut(
      async (w) => (other = await bare(4, word('another place 3'), w.s1, { project: REG })),
    )
    expect(await check(b.w, { ...b.view, held: [b.t5, b.t6, other!] })).toStrictEqual(droppedNoReset(b.Rnext.id))
    // The release of this place with the number of the cut: the reset is that cut.
    const c = await droppedAfterCut(async (_w, r) => r[4]!)
    const reset = { id: c.r[4]!.id, sequence: 4, rotation: null, segment: c.w.G.id }
    expect(await check(c.w, { ...c.view, held: [c.t5, c.t6, c.r[4]!] })).toStrictEqual({
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(c.Rnext.id, reset),
      reset,
    })
  })

  it('goes on to the next lower cut after a cut whose held bytes are no release of this place', async () => {
    // Gmid supersedes G at release 2, the root revokes Gmid at a cut at 4 whose bytes are no release, and Glast
    // opens a segment after it. The checkpoint at 5 is on a chain that passes another release at 4 down to release 2.
    const { w, r } = await opened(3)
    const J = await noRelease(6)
    const Gmid = await grant({ root: w.RR, previous: w.G, delegate: w.Dc, expires: day(365), through: r[2]! })
    const Rv = await revoke({ root: w.RR, previous: Gmid, through: { sequence: 4, id: J.id } })
    const Glast = await grant({ root: w.RR, previous: Rv, delegate: w.Dc, expires: day(365) })
    const Rlast = await renewal({ live: Glast, previous: Glast, expires: day(390) })
    await anchorAll(w.O, [Gmid, Rv, Glast, Rlast])
    const c1 = firstStep(w.Dc)
    const z3 = await bare(3, r[2]!.id, c1, { seed: 'below' })
    const y4 = await bare(4, z3.id, c1, { seed: 'below' })
    const t5 = await bare(5, y4.id, c1, { seed: 'below' })
    const reset = { id: r[2]!.id, sequence: 2, rotation: null, segment: w.G.id }
    expect(
      await check(w, {
        records: [w.G, Gmid, Rv, Glast, Rlast, J.bytes],
        release: r[1]!,
        held: [z3, y4, t5],
        checkpoint: cpOf(t5, Rlast.id),
      }),
    ).toStrictEqual({ status: 'invalid', code: 'D-DROPPED', reason: droppedCheckpointText(Rlast.id, reset), reset })
  })

  it('skips a cut more than 1,024 releases below the checkpoint', async () => {
    const s = await superseded()
    const Rnext = await renewal({ live: s.Gnext, previous: s.Gnext, expires: day(390) })
    await anchorAll(s.w.O, [Rnext])
    const tail = await bareChain(s.t5, 1024, s.c1, 'tail')
    const near = tail[1022]! // release 1028: 1,024 above the cut at 4
    const far = tail[1023]! // release 1029
    const records = [s.w.G, s.Gnext, Rnext]
    const reset = { id: s.r[4]!.id, sequence: 4, rotation: null, segment: s.w.G.id }
    const one = await check(s.w, {
      records,
      release: s.t6,
      held: [s.t5, ...tail.slice(0, 1023)],
      checkpoint: cpOf(near, Rnext.id),
    })
    expect(one).toMatchObject({ code: 'D-DROPPED', reset })
    const two = await check(s.w, {
      records,
      release: s.t6,
      held: [s.t5, ...tail.slice(0, 1024)],
      checkpoint: cpOf(far, Rnext.id),
    })
    expect(two).toMatchObject({ code: 'D-DROPPED', reset: null })
  })

  it('needs the grant of the checkpoint when the reader does not hold it', async () => {
    const { w, r, h } = await opened(3)
    const id = word('a grant that the reader does not hold')
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r[2]!, checkpoint: cpOf(r[1]!, id) }),
      {
        status: 'cannot-verify',
        code: 'D-NONE',
        reason: checkpointGrantMissingText(id),
        need: [{ kind: 'record', id }],
      },
      'D-NONE 2',
    )
  })

  it('refuses the checkpoint when the reader holds bytes for its grant that are no record of this scope', async () => {
    const { w, r, h } = await opened(3)
    const junk = encodeRecord({ kind: 'junk' })
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [],
    })
    const want: ScopeCheck = { status: 'invalid', code: 'D-RELEASE', reason: CHECKPOINT_INVALID_TEXT }
    expectAnswer(
      await check(w, {
        records: [w.G, junk],
        heads: [h],
        release: r[2]!,
        checkpoint: cpOf(r[1]!, await recordId('stmt1', junk)),
      }),
      want,
      'D-RELEASE 3',
    )
    expect(
      await check(w, { records: [w.G, ch], heads: [h], release: r[2]!, checkpoint: cpOf(r[1]!, ch.id) }),
    ).toStrictEqual(want)
    expect(
      await check(w, { records: [w.G], heads: [h], release: r[2]!, held: [r[0]!], checkpoint: cpOf(r[1]!, r[0]!.id) }),
    ).toStrictEqual(want)
  })
})

describe('the cut of the root above the checkpoint', SLOW, () => {
  it('is stale at or above the cut when it is not the cut, and resets to the cut', async () => {
    const { w, r } = await opened(7)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    const reset = { id: r[4]!.id, sequence: 4, rotation: null, segment: w.G.id }
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[3]!, held: [r[4]!], checkpoint: cpOf(r[6]!, w.G.id) }),
      {
        status: 'invalid',
        code: 'D-STALE',
        reason: staleRootText(w.G.id, 4, r[4]!.id, 6, r[6]!.id, reset),
        reset,
      },
      'D-STALE 1',
    )
    // The cut itself is not stale: a re-check of it is the same release.
    const same = await check(w, { records: [w.G, Rv], release: r[4]!, held: [r[3]!], checkpoint: cpOf(r[4]!, w.G.id) })
    expect(same).toMatchObject({ status: 'verified', freshness: 'same', usableUntil: null })
  })

  it('keeps none of a segment ended with no release, and resets into the segment before it', async () => {
    const { w, r } = await opened(4)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: null })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[2]!, checkpoint: cpOf(r[2]!, w.G.id) }),
      {
        status: 'invalid',
        code: 'D-STALE',
        reason: staleNoneKeptText(w.G.id, 2, r[2]!.id, null),
        reset: null,
      },
      'D-STALE 2',
    )
    // Two grants: A covers 0 to 4, B starts at 5 and ends with no release kept: the reset is release 4 under A.
    const s = await superseded()
    const Rv2 = await revoke({ root: s.w.RR, previous: s.Gnext, through: null })
    await anchorAll(s.w.O, [Rv2])
    const reset = { id: s.r[4]!.id, sequence: 4, rotation: null, segment: s.w.G.id }
    expect(
      await check(s.w, {
        records: [s.w.G, s.Gnext, Rv2],
        release: s.r[3]!,
        held: [s.r[4]!],
        checkpoint: cpOf(s.t5, s.Gnext.id),
      }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleNoneKeptText(s.Gnext.id, 5, s.t5.id, reset),
      reset,
    })
  })

  it('refuses a cut that names a held release under another number', async () => {
    const { w, r } = await opened(7)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: { sequence: 4, id: r[3]!.id } })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[1]!, held: [r[3]!], checkpoint: cpOf(r[2]!, w.G.id) }),
      { status: 'invalid', code: 'D-CUT', reason: cutNumberText(SW, B, r[3]!.id, 4, 3) },
      'D-CUT 2',
    )
  })

  it('is not stale below the cut on its chain, and a release of the closed segment verifies with no head', async () => {
    const { w, r } = await opened(6)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    const got = await check(w, {
      records: [w.G, Rv],
      release: r[3]!,
      held: [r[4]!, r[2]!],
      checkpoint: cpOf(r[2]!, w.G.id),
      now: at(900),
    })
    expect(got).toMatchObject({ status: 'verified', freshness: 'next', usableUntil: null })
  })

  it('needs a missing release on the walk from the cut down to the checkpoint, never "not stale"', async () => {
    const { w, r } = await opened(6)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[3]!, held: [r[4]!], checkpoint: cpOf(r[1]!, w.G.id) }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: cutChainCheckpointText(1, 4, SW, B, r[4]!.id),
        need: [{ kind: 'record', id: r[2]!.id }],
      },
      'D-CUT-CHAIN 2',
    )
  })

  it('cannot check a checkpoint more than 1,024 releases below the cut, and can at 1,024', async () => {
    const { w, r } = await opened(7)
    const tail = await bareChain(r[6]!, 1024, w.s1, 'cut') // releases 7 to 1030
    const Rv = await revoke({ root: w.RR, previous: w.G, through: tail.at(-1)! })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[6]!, held: tail, checkpoint: cpOf(r[5]!, w.G.id) }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: farCheckpointText(5, tail.at(-1)!.id, w.G.id, SW, B),
        need: [],
      },
      'D-CUT-CHAIN 4',
    )
    const same = await check(w, { records: [w.G, Rv], release: r[6]!, held: tail, checkpoint: cpOf(r[6]!, w.G.id) })
    expect(same).toMatchObject({ status: 'verified', freshness: 'same' })
  })

  it('refuses held bytes on the walk down that are not the release before, with no need', async () => {
    const { w, r } = await opened(4)
    const x5 = await bare(5, w.G.id, w.s1)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: x5 })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[2]!, held: [x5], checkpoint: cpOf(r[3]!, w.G.id) }),
      { status: 'invalid', code: 'D-CUT', reason: wrongLinkText(x5.id, w.G.id, 4, SW, B) },
      'D-CUT 3',
    )
  })

  it('resets a fork below the cut to the release one number below the accepted one on the chain of the cut', async () => {
    const { w, r } = await opened(6)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[5]! })
    await anchorAll(w.O, [Rv])
    const t3 = await signed(3, r[2]!, w.s1, w.Bea)
    const reset = { id: r[2]!.id, sequence: 2, rotation: null, segment: w.G.id }
    const records = [w.G, Rv]
    expect(
      await check(w, { records, release: r[1]!, held: [r[5]!, r[4]!, r[3]!], checkpoint: cpOf(t3, w.G.id) }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(w.G.id, 5, r[5]!.id, 3, t3.id, reset),
      reset,
    })
    // The release at the accepted height is missing: its need, no reset.
    expectAnswer(
      await check(w, { records, release: r[1]!, held: [r[5]!, r[4]!], checkpoint: cpOf(t3, w.G.id) }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: forkReleaseText(3, r[3]!.id, SW, B),
        need: [{ kind: 'record', id: r[3]!.id }],
      },
      'D-CUT-CHAIN 6',
    )
    // A fork at release 0 resets to no checkpoint.
    const t0 = await signed(0, null, w.s1, w.Bea)
    expect(await check(w, { records, release: r[1]!, held: r.slice(1), checkpoint: cpOf(t0, w.G.id) })).toMatchObject({
      code: 'D-STALE',
      reset: null,
    })
  })

  it('refuses held bytes at the accepted height of a fork that are not that release', async () => {
    const { w, r } = await opened(4)
    const y4 = await bare(4, w.G.id, w.s1)
    const y5 = await bare(5, y4.id, w.s1)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: y5 })
    await anchorAll(w.O, [Rv])
    const t3 = await signed(3, r[2]!, w.s1, w.Bea)
    expect(
      await check(w, { records: [w.G, Rv], release: r[1]!, held: [y5, y4], checkpoint: cpOf(t3, w.G.id) }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(y4.id, w.G.id, 3, SW, B),
    })
  })

  it('resets to no checkpoint when no segment covers the number below a fork at the first release of the grant', async () => {
    // A registry scope of the base world: its first grant starts at release 3.
    const w = await base()
    const r = await regReleases(w, 6)
    const G = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(365),
      through: r[2]!,
      project: REG,
    })
    await anchorAll(w.O, [G])
    const Rv = await revoke({ root: w.RR, previous: G, through: r[5]!, project: REG })
    await anchorAll(w.O, [Rv])
    const t3 = await release({ sequence: 3, previous: r[2]!, step: w.s1, signers: [w.Bea], project: REG })
    const got = await check(w, {
      records: [G, Rv],
      project: REG,
      release: r[4]!,
      held: [r[5]!, r[3]!],
      checkpoint: cpOf(t3, G.id),
    })
    expect(got).toMatchObject({ code: 'D-STALE', reset: null })
  })
})

describe('the cuts of the delegate above the checkpoint', SLOW, () => {
  it('is stale at or above a later cut of the delegate, with the reset to that cut', async () => {
    const { w, r, h } = await opened(5)
    const { C } = await changed(w, 5, r[4]!.id)
    const x6 = await bare(6, word('x5'), w.s1)
    const reset = { id: r[4]!.id, sequence: 4, rotation: null, segment: w.G.id }
    expectAnswer(
      await check(w, { records: [w.G, C], heads: [h], release: r[3]!, checkpoint: cpOf(x6, w.G.id) }),
      { status: 'invalid', code: 'D-STALE', reason: staleDelegateText(5, 6, x6.id, reset), reset },
      'D-STALE 3',
    )
  })

  it('tests every later cut of the delegate, not only the nearest', async () => {
    const { w, r, h } = await opened(5)
    const { C, step } = await changed(w, 5, r[4]!.id)
    const t2 = await bare(2, r[1]!.id, w.s1, { seed: 'other' })
    const ts = await bareChain(t2, 5, w.s1, 'other') // releases 3 to 7 after t2
    const Cnext = await delegateChange({
      before: step,
      owners: [w.Ann, w.Bea],
      threshold: 1,
      from: 8,
      afterId: ts.at(-1)!.id,
    })
    await anchorAll(w.Ann, [Cnext])
    const reset = { id: r[1]!.id, sequence: 1, rotation: null, segment: w.G.id }
    const got = await check(w, {
      records: [w.G, C, Cnext],
      heads: [h],
      release: r[3]!,
      held: [r[4]!, r[2]!, t2, ...ts],
      checkpoint: cpOf(r[2]!, w.G.id),
    })
    expect(got).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleDelegateText(8, 2, r[2]!.id, reset),
      reset,
    })
  })

  it('cannot check a checkpoint more than 1,024 releases below a cut of the delegate', async () => {
    const { w, r, h } = await opened(2)
    const tail = await bareChain(r[1]!, 1024, w.s1, 'd') // releases 2 to 1025
    const { C } = await changed(w, 1026, tail.at(-1)!.id)
    expectAnswer(
      await check(w, { records: [w.G, C], heads: [h], release: r[1]!, held: tail, checkpoint: cpOf(r[0]!, w.G.id) }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: farCheckpointText(0, tail.at(-1)!.id, null, SW, B),
        need: [],
      },
      'D-CUT-CHAIN 4 delegate',
    )
  })

  it('refuses held bytes at a later cut of the delegate that are not the release before the change, with no reset', async () => {
    // The delegate changes from release 3 after the ID of a cut. The checkpoint at 5 lies above the cut.
    // Bytes that are no release, as a record of the input: never a stale answer with a reset to them.
    const J = await noRelease(7)
    const a = await cutAt(async () => ({ id: J.id, from: 3 }))
    const x5 = await bare(5, word('x4'), a.w.s1)
    const view = { heads: [a.h], release: a.r[1]!, checkpoint: cpOf(x5, a.w.G.id) }
    expect(await check(a.w, { ...view, records: [a.w.G, a.C, J.bytes] })).toStrictEqual(delegateCutText(a.C, J.id))
    // A checkpoint that is that ID is no release either.
    const atCut = { id: J.id, sequence: 2, rotation: null, segment: a.w.G.id }
    expect(await check(a.w, { ...view, records: [a.w.G, a.C, J.bytes], checkpoint: atCut })).toStrictEqual(
      delegateCutText(a.C, J.id),
    )
    // Below the cut the walk from the cut down meets the same bytes.
    expect(
      await check(a.w, { ...view, records: [a.w.G, a.C, J.bytes], checkpoint: cpOf(a.r[1]!, a.w.G.id) }),
    ).toStrictEqual(delegateCutText(a.C, J.id))
    // With no bytes for the cut the checkpoint above it is stale, with the reset to the cut.
    const reset = { id: J.id, sequence: 2, rotation: null, segment: a.w.G.id }
    expect(await check(a.w, { ...view, records: [a.w.G, a.C] })).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleDelegateText(3, 5, x5.id, reset),
      reset,
    })
    // A release of another place under the ID of the cut.
    let other: Bytes | undefined
    const b = await cutAt(async (w) => ({
      id: (other = await bare(2, word('another place 1'), w.s1, { project: REG })).id,
      from: 3,
    }))
    expect(
      await check(b.w, {
        records: [b.w.G, b.C],
        heads: [b.h],
        release: b.r[1]!,
        held: [other!],
        checkpoint: cpOf(x5, b.w.G.id),
      }),
    ).toStrictEqual(delegateCutText(b.C, other!.id))
    // A release of this place with another number under the ID of the cut.
    const c = await cutAt(async (_w, r) => ({ id: r[1]!.id, from: 3 }))
    expect(
      await check(c.w, {
        records: [c.w.G, c.C],
        heads: [c.h],
        release: c.r[0]!,
        held: [c.r[1]!],
        checkpoint: cpOf(x5, c.w.G.id),
      }),
    ).toStrictEqual(delegateCutText(c.C, c.r[1]!.id))
    // The release of this place with the number of the cut: stale, with the reset to it.
    const d = await cutAt(async (_w, r) => ({ id: r[2]!.id, from: 3 }))
    const back = { id: d.r[2]!.id, sequence: 2, rotation: null, segment: d.w.G.id }
    expect(
      await check(d.w, {
        records: [d.w.G, d.C],
        heads: [d.h],
        release: d.r[1]!,
        held: [d.r[2]!],
        checkpoint: cpOf(x5, d.w.G.id),
      }),
    ).toStrictEqual({ status: 'invalid', code: 'D-STALE', reason: staleDelegateText(3, 5, x5.id, back), reset: back })
  })

  it('leaves a checkpoint that is the cut release of its closed segment to the release check', async () => {
    const { w, r } = await opened(3)
    const { C, step } = await changed(w, 3, r[2]!.id)
    const c3 = await signed(3, r[2]!, step, w.Ann)
    const c4 = await signed(4, c3, step, w.Ann)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: c4 })
    await anchorAll(w.O, [Rv])
    // The checkpoint names the cut release under the first step: the release check refuses it, not a cut of the delegate.
    const got = await check(w, { records: [w.G, C, Rv], release: c4, held: [c3], checkpoint: cpOf(c4, w.G.id) })
    expect(got).toMatchObject({ status: 'invalid', code: 'D-RELEASE' })
    expect((got as { reason: string }).reason).toContain('This reader accepted release 4 under the policy before')
  })

  it('leaves a checkpoint whose rotation is not a step of the bounded walk to the release check of its segment', async () => {
    const { w, r, h } = await opened(4)
    const X = await delegateChange({ before: w.s1, owners: [w.Cy], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [X])
    const got = await check(w, {
      records: [w.G, X],
      heads: [h],
      release: r[1]!,
      checkpoint: cpOf(r[0]!, w.G.id, X.id),
    })
    expect(got).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-RELEASE',
      reason:
        'The change of owners of the last accepted release is not on the chain that you hold. Give the changes of owners from the first policy.',
      need: [{ kind: 'record', id: X.id }],
    })
  })
})

describe('the segment of the release', SLOW, () => {
  it('refuses a registry release of a closed segment, and verifies a software release there', async () => {
    const w = await base()
    const Greg = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    await anchorAll(w.O, [Greg])
    const q: ReleaseRec[] = []
    for (let i = 0; i < 3; i++)
      q.push(await release({ sequence: i, previous: q.at(-1) ?? null, step: w.s1, signers: [w.Ann], project: REG }))
    const Rv = await revoke({ root: w.RR, previous: Greg, through: q[2]!, project: REG })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [Greg, Rv], release: q[1]!, held: [q[2]!], project: REG }),
      { status: 'invalid', code: 'D-ENDED', reason: endedText(Greg.id, REG, B, 2) },
      'D-ENDED',
    )
  })

  it('gives the end of the chain by a carry before any other cause when no segment covers the release', async () => {
    const w = await base()
    const [r0] = await releases(1, w.s1, w.Ann)
    const J = encodeRecord({ ...(w.G.record as unknown as Record<string, Value>), previous: w.G.id, rootVersion: 0 })
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [{ project: SW, branch: B, tip: await recordId('stmt1', J) }],
    })
    await anchorAll(w.O, [ch])
    expectAnswer(
      await check(w, { records: [w.G, J, ch], release: r0! }),
      { status: 'invalid', code: 'D-DROPPED', reason: droppedEndedText(ch.id, SW, B) },
      'D-DROPPED 3',
    )
  })

  it('needs a grant when the chain has no segment', async () => {
    const { w, r } = await opened(1)
    expectAnswer(
      await check(w, { records: [], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-NONE',
        reason: noGrantText(SW, B, w.RR),
        need: [{ kind: 'grant', root: w.RR, project: SW, branch: B, after: null }],
      },
      'D-NONE 1',
    )
  })

  it('adds to the grant need the key logs that can approve a short record of the top version at the start of the chain, and the next change of the root', async () => {
    const { w, r, h } = await opened(1)
    // The reader holds the grant, but the log of O from before O approved it.
    const logs = [w.O.log.slice(0, 1), w.H, w.Ann, w.Bea, w.Cy]
    const grantNeed: Need = { kind: 'grant', root: w.RR, project: SW, branch: B, after: null }
    const answer = { status: 'cannot-verify', code: 'D-NONE', reason: noGrantText(SW, B, w.RR) }
    expect(await check(w, { records: [w.G], heads: [h], logs, release: r[0]! })).toStrictEqual({
      ...answer,
      need: [grantNeed, { kind: 'keylog', person: w.O.id }],
    })
    // Two short records ask for the log of O one time.
    const second = await grant({ root: w.RR, previous: null, delegate: w.Dc, expires: day(299) })
    expect(await check(w, { records: [w.G, second], heads: [h], logs, release: r[0]! })).toStrictEqual({
      ...answer,
      need: [grantNeed, { kind: 'keylog', person: w.O.id }],
    })
    // A record above the top of the root adds the next change of the root; the needs after the first are sorted
    // (the record above the top comes after the grant in the order of the IDs).
    let above = await grant({ root: w.RR, previous: null, rootVersion: 2, delegate: w.D, expires: day(300) })
    for (let i = 1; above.id < w.G.id; i++)
      above = await grant({ root: w.RR, previous: null, rootVersion: 2, delegate: w.D, expires: day(300 + i) })
    expect(await check(w, { records: [w.G, above], heads: [h], logs, release: r[0]! })).toStrictEqual({
      ...answer,
      need: [grantNeed, { kind: 'change', version: 2 }, { kind: 'keylog', person: w.O.id }],
    })
    // A record that the owner approved second in its slot, after a rival: no key log can help.
    const rival = await grant({ root: w.RR, previous: null, delegate: w.Dc, expires: day(300) })
    const late = await w.O.fork(1, { anchors: [rival] })
    expect(
      await check(w, { records: [w.G], heads: [h], logs: [late, w.H, w.Ann, w.Bea, w.Cy], release: r[0]! }),
    ).toStrictEqual({
      ...answer,
      need: [grantNeed],
    })
  })

  it('refuses a release after the end of a segment that a revoke closed', async () => {
    const { w, r } = await opened(7)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[6]! }),
      { status: 'invalid', code: 'D-NOT-COVERED', reason: notCoveredEndedText(SW, B, 4, r[4]!.id) },
      'D-NOT-COVERED 1',
    )
  })

  it('names the last change that left the scope out for a release below the first segment', async () => {
    const { w, r } = await opened(6)
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [],
    })
    await anchorAll(w.O, [ch])
    const again = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      through: r[4]!,
      delegate: w.D,
      expires: day(300),
    })
    await anchorAll(w.O, [again])
    expectAnswer(
      await check(w, { records: [w.G, ch, again], release: r[2]! }),
      { status: 'invalid', code: 'D-DROPPED', reason: droppedOmitText(ch.id, SW, B, 2) },
      'D-DROPPED 1',
    )
  })

  it('says that no grant covers a release below the first segment when no change left the scope out', async () => {
    const w = await base()
    const r = await regReleases(w, 6)
    const G = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(365),
      through: r[4]!,
      project: REG,
    })
    await anchorAll(w.O, [G])
    expectAnswer(
      await check(w, { records: [G], release: r[2]!, project: REG }),
      { status: 'invalid', code: 'D-NOT-COVERED', reason: notCoveredText(2, REG, B) },
      'D-NOT-COVERED 2',
    )
  })
})

describe('a release of a closed segment', SLOW, () => {
  it('verifies the cut and a release on its chain', async () => {
    const { w, r, Rv } = await closed()
    expect(await check(w, { records: [w.G, Rv], release: r[4]! })).toMatchObject({ status: 'verified' })
    expect(await check(w, { records: [w.G, Rv], release: r[2]!, held: [r[4]!, r[3]!] })).toMatchObject({
      status: 'verified',
    })
  })

  it('refuses a cut with the wrong number of a held release', async () => {
    const { w, r } = await opened(6)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: { sequence: 4, id: r[3]!.id } })
    await anchorAll(w.O, [Rv])
    expect(await check(w, { records: [w.G, Rv], release: r[2]!, held: [r[3]!] })).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: cutNumberText(SW, B, r[3]!.id, 4, 3),
    })
  })

  it('refuses another release at the number of the cut, and a release off its chain', async () => {
    const { w, r, Rv } = await closed()
    const t4 = await signed(4, r[3]!, w.s1, w.Bea)
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: t4 }),
      { status: 'invalid', code: 'D-OFF-CUT', reason: offCutRootText(4, r[4]!.id, w.G.id) },
      'D-OFF-CUT 1',
    )
    const t2 = await signed(2, r[1]!, w.s1, w.Bea)
    expect(await check(w, { records: [w.G, Rv], release: t2, held: [r[4]!, r[3]!] })).toStrictEqual({
      status: 'invalid',
      code: 'D-OFF-CUT',
      reason: offCutRootText(2, r[4]!.id, w.G.id),
    })
  })

  it('needs a missing release on the walk from the cut down to the release', async () => {
    const { w, r, Rv } = await closed()
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[2]!, held: [r[4]!] }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: cutChainReleaseText(2, 4, SW, B, r[4]!.id),
        need: [{ kind: 'record', id: r[3]!.id }],
      },
      'D-CUT-CHAIN 1',
    )
  })

  it('cannot check a release more than 1,024 releases below the cut, and can at 1,024', async () => {
    const { w, r } = await opened(7)
    const tail = await bareChain(r[6]!, 1024, w.s1, 'far')
    const Rv = await revoke({ root: w.RR, previous: w.G, through: tail.at(-1)! })
    await anchorAll(w.O, [Rv])
    expectAnswer(
      await check(w, { records: [w.G, Rv], release: r[5]!, held: tail }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: farReleaseText(5, tail.at(-1)!.id, w.G.id, SW, B),
        need: [],
      },
      'D-CUT-CHAIN 3',
    )
    expect(await check(w, { records: [w.G, Rv], release: r[6]!, held: tail })).toMatchObject({ status: 'verified' })
  })

  it('refuses held bytes on the walk that are not the release before', async () => {
    const { w, r } = await opened(4)
    const x4 = await bare(4, w.G.id, w.s1)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: x4 })
    await anchorAll(w.O, [Rv])
    expect(await check(w, { records: [w.G, Rv], release: r[2]!, held: [x4] })).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(x4.id, w.G.id, 3, SW, B),
    })
  })
})

describe('the end of the chain and the re-check of the accepted release', SLOW, () => {
  it('skips the live rows for the re-check of the accepted release of a software scope, and not for a registry', async () => {
    const w = await base()
    const r = await releases(2, w.s1, w.Ann)
    const J = encodeRecord({ ...(w.G.record as unknown as Record<string, Value>), previous: w.G.id, rootVersion: 0 })
    const c2 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [c2])
    const c3 = await rootChange({
      before: await stepOf(c2),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [{ project: SW, branch: B, tip: await recordId('stmt1', J) }],
    })
    await anchorAll(w.O, [c3])
    const records = [w.G, J, c2, c3]
    const walk = (await walkOf(w.view({ records }))).walk
    expect(walk.status === 'valid' && walk.ended).toBe(c3.id)
    expect(await check(w, { records, release: r[1]!, held: [r[0]!] })).toStrictEqual({
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedEndedText(c3.id, SW, B),
    })
    const same = await check(w, {
      records,
      release: r[1]!,
      held: [r[0]!],
      checkpoint: cpOf(r[1]!, w.G.id),
      now: at(900),
    })
    expect(same).toStrictEqual({
      status: 'verified',
      freshness: 'same',
      checkpoint: cpOf(r[1]!, w.G.id),
      usableUntil: null,
      policy: { id: w.D.id, owners: [...w.D.owners], threshold: 1 },
      warnings: [],
    })
    // A registry: the re-check runs the live rows too.
    const v = await base()
    const Greg = await grant({ root: v.RR, previous: null, delegate: v.D, expires: day(365), project: REG })
    await anchorAll(v.O, [Greg])
    const q0 = await release({ sequence: 0, previous: null, step: v.s1, signers: [v.Ann], project: REG })
    const Jr = encodeRecord({ ...(Greg.record as unknown as Record<string, Value>), previous: Greg.id, rootVersion: 0 })
    const d2 = await rootChange({
      before: firstStep(v.rootFirst),
      owners: [v.O],
      threshold: 1,
      heads: [v.H, v.Cy],
      carry: [carry(Greg)],
    })
    await anchorAll(v.O, [d2])
    const d3 = await rootChange({
      before: await stepOf(d2),
      owners: [v.O],
      threshold: 1,
      heads: [v.H],
      carry: [{ project: REG, branch: B, tip: await recordId('stmt1', Jr) }],
    })
    await anchorAll(v.O, [d3])
    expect(
      await check(v, { records: [Greg, Jr, d2, d3], release: q0, project: REG, checkpoint: cpOf(q0, Greg.id) }),
    ).toStrictEqual({ status: 'invalid', code: 'D-DROPPED', reason: droppedEndedText(d3.id, REG, B) })
  })

  it('gives a registry re-check of the accepted release the end of its use', async () => {
    const w = await base()
    const Greg = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    await anchorAll(w.O, [Greg])
    const q0 = await release({ sequence: 0, previous: null, step: w.s1, signers: [w.Ann], project: REG })
    const hd = await head({ root: w.RR, scopes: [headScope(Greg)], expires: day(50), by: [w.H] })
    const got = await check(w, {
      records: [Greg],
      heads: [hd],
      release: q0,
      project: REG,
      checkpoint: cpOf(q0, Greg.id),
    })
    expect(got).toMatchObject({ status: 'verified', freshness: 'same', usableUntil: day(50) })
  })

  it('runs every other row for the re-check: a re-check whose signatures no longer count is refused', async () => {
    const { w, r, h } = await opened(2)
    const cp = cpOf(r[1]!, w.G.id)
    expect(await check(w, { records: [w.G], heads: [h], release: r[1]!, held: [r[0]!], checkpoint: cp })).toMatchObject(
      {
        status: 'verified',
        freshness: 'same',
        usableUntil: null,
      },
    )
    const none = await check(w, {
      records: [w.G],
      heads: [h],
      release: { bytes: r[1]!.bytes, signatures: [] },
      checkpoint: cp,
    })
    expect(none).toMatchObject({ status: 'invalid', code: 'D-RELEASE' })
  })
})

describe('the live checks', SLOW, () => {
  it('refuses a grant that ends too far after the time of the computer, and takes one at the limit', async () => {
    const w = await base({ life: 500 })
    const [r0] = await releases(1, w.s1, w.Ann)
    const h = await w.hd(w.G)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r0! }),
      { status: 'cannot-verify', code: 'D-CLOCK', reason: clockText(w.G.id, '2027-01-31T00:00:00Z'), need: [] },
      'D-CLOCK',
    )
    const limit = new Date(DAY0 + 500 * DAY - 400 * DAY - 15 * 60_000)
    const ok = await check(w, {
      records: [w.G],
      heads: [await w.hd(w.G, { expires: day(115) })],
      release: r0!,
      now: limit,
    })
    expect(ok.status).toBe('verified')
  })

  it('names the live grant, its last renewal, in the text of the clock', async () => {
    const w = await base()
    const [r0] = await releases(1, w.s1, w.Ann)
    const R = await renewal({ live: w.G, previous: w.G, expires: day(500) })
    await anchorAll(w.O, [R])
    const got = await check(w, { records: [w.G, R], heads: [await w.hd(R)], release: r0! })
    expect(got).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-CLOCK',
      reason: clockText(R.id, '2027-01-31T00:00:00Z'),
      need: [],
    })
  })

  it('refuses a grant that ended, with the need of a newer grant and the expiry', async () => {
    const w = await base({ life: 20 })
    const [r0] = await releases(1, w.s1, w.Ann)
    const cp = cpOf(r0!, w.G.id)
    const r1 = await signed(1, r0!, w.s1, w.Ann)
    expectAnswer(
      await check(w, { records: [w.G], heads: [await w.hd(w.G)], release: r1, checkpoint: cp }),
      {
        status: 'cannot-verify',
        code: 'D-EXPIRED',
        reason: expiredText(SW, B, day(20)),
        need: [{ kind: 'grant', root: w.RR, project: SW, branch: B, after: w.G.id }],
        expiry: { role: 'software', project: SW, branch: B, root: w.RR, expiredAt: day(20), checkpoint: cp },
      },
      'D-EXPIRED',
    )
    expect(
      (await check(w, { records: [w.G], heads: [await w.hd(w.G, { expires: day(25) })], release: r1, now: at(19.99) }))
        .status,
    ).toBe('verified')
  })

  it('refuses when the root owners approved the next change of owners of the root that the reader does not hold', async () => {
    const { w, r, h } = await opened(1)
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-ANCHORED',
        reason: anchoredRootText(ch.id),
        need: [{ kind: 'record', id: ch.id }],
      },
      'D-ANCHORED root',
    )
    // Two items of one slot in one entry count for neither: no alarm.
    const two = await base()
    const [q0] = await releases(1, two.s1, two.Ann)
    const ch2 = await rootChange({
      before: firstStep(two.rootFirst),
      owners: [two.O],
      threshold: 1,
      heads: [two.H, two.Cy],
      carry: [carry(two.G)],
    })
    const ch3 = await rootChange({
      before: firstStep(two.rootFirst),
      owners: [two.O],
      threshold: 1,
      heads: [two.H],
      carry: [carry(two.G)],
    })
    await anchorAll(two.O, [ch2, ch3])
    expect((await check(two, { records: [two.G], heads: [await two.hd(two.G)], release: q0! })).status).toBe('verified')
  })

  it('refuses when the root owners approved the next record of the chain that the reader does not hold', async () => {
    const { w, r, h } = await opened(1)
    const next = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    await anchorAll(w.O, [next])
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-ANCHORED',
        reason: anchoredScopeText(SW, B, next.id),
        need: [{ kind: 'record', id: next.id }],
      },
      'D-ANCHORED scope',
    )
    const two = await opened(1)
    const a = await renewal({ live: two.w.G, previous: two.w.G, expires: day(390) })
    const b = await renewal({ live: two.w.G, previous: two.w.G, expires: day(391) })
    await anchorAll(two.w.O, [a, b])
    expect((await check(two.w, { records: [two.w.G], heads: [two.h], release: two.r[0]! })).status).toBe('verified')
  })
})

describe('the heads of the live check, when none covers the scope', SLOW, () => {
  it('says that the top step of the root names no head signers, with no need', async () => {
    const { w, r } = await opened(1)
    const ch = await change({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      from: 0,
      project: ROOT,
      carryDelegations: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    expectAnswer(
      await check(w, { records: [w.G, ch], heads: [await w.hd(w.G, { rootTop: ch.id })], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-NO-HEAD',
        reason: noHeadSignersText(ch.id),
        need: [],
        expiry: expiryOf(w, null),
      },
      'D-NO-HEAD 4',
    )
  })

  it('asks for the key log of a head signer who signed a head that falls short', async () => {
    const { w, r, h } = await opened(1)
    const headNeed: Need = { kind: 'head', root: w.RR }
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], logs: [w.O, w.Ann, w.Bea, w.Cy], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-NO-HEAD',
        reason: headLogsText(SW, B, [w.H.id]),
        need: [headNeed, { kind: 'keylog', person: w.H.id }],
        expiry: expiryOf(w, null),
      },
      'D-NO-HEAD 5',
    )
    // A signature that is not good asks for nothing.
    const forged = {
      bytes: h.file.bytes,
      signatures: [{ ...h.file.signatures[0]!, signature: h.file.signatures[0]!.signature.replace(/A/g, 'B') }],
    }
    const got = await check(w, { records: [w.G], heads: [forged], logs: [w.O, w.Ann, w.Bea, w.Cy], release: r[0]! })
    expect(got).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: noHeadText(SW, B),
      need: [headNeed],
      expiry: expiryOf(w, null),
    })
    seen.add('D-NO-HEAD 1')
  })

  it('never asks for the key log of a head signer of an older step whom the top step no longer lists', async () => {
    const { w, r } = await opened(1)
    // The change of the root replaces the head signer H by Cy. The reader lacks the log of H.
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const byH = await w.hd(w.G, { rootTop: ch.id })
    expect(
      await check(w, { records: [w.G, ch], heads: [byH], logs: [w.O, w.Ann, w.Bea, w.Cy], release: r[0]! }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: noHeadText(SW, B),
      need: [{ kind: 'head', root: w.RR }],
      expiry: expiryOf(w, null),
    })
    // A head signer of the top step whose log the reader lacks is asked for.
    const byCy = await w.hd(w.G, { rootTop: ch.id, by: [w.Cy] })
    expect(
      await check(w, { records: [w.G, ch], heads: [byCy], logs: [w.O, w.H, w.Ann, w.Bea], release: r[0]! }),
    ).toMatchObject({
      reason: headLogsText(SW, B, [w.Cy.id]),
      need: [
        { kind: 'head', root: w.RR },
        { kind: 'keylog', person: w.Cy.id },
      ],
    })
  })

  it('says that the clock is wrong for a counted head from the future, unless an ended head lists the scope', async () => {
    const { w, r } = await opened(1)
    const future = await w.hd(w.G, { expires: day(70) })
    const headNeed: Need = { kind: 'head', root: w.RR }
    expectAnswer(
      await check(w, { records: [w.G], heads: [future], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-NO-HEAD',
        reason: futureHeadText('2027-01-31T00:00:00Z'),
        need: [headNeed],
        expiry: expiryOf(w, null),
      },
      'D-NO-HEAD 3',
    )
    const old = await w.hd(w.G, { expires: day(20) })
    const older = await w.hd(w.G, { expires: day(10) })
    expectAnswer(
      await check(w, { records: [w.G], heads: [future, older, old], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-NO-HEAD',
        reason: endedHeadText(SW, B, day(20)),
        need: [headNeed],
        expiry: expiryOf(w, day(20)),
      },
      'D-NO-HEAD 2',
    )
  })

  it('says that a head signed only by an owner of the delegate does not count', async () => {
    const { w, r } = await opened(1)
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.Ann],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const byAnn = await w.hd(w.G, { rootTop: ch.id, by: [w.Ann] })
    expectAnswer(
      await check(w, { records: [w.G, ch], heads: [byAnn], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-NO-HEAD',
        reason: delegateHeadText(SW, B),
        need: [{ kind: 'head', root: w.RR }],
        expiry: expiryOf(w, null),
      },
      'D-NO-HEAD 6',
    )
  })
})

describe('every counted head is met', SLOW, () => {
  it('gives a conflict when a counted head follows a rival change of the root', async () => {
    const { w, r } = await opened(1)
    const c1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const rival = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [c1])
    const good = await w.hd(w.G, { rootTop: c1.id })
    const theirs = await w.hd(w.G, { rootTop: rival.id })
    const ids = [c1.id, rival.id].toSorted()
    expectAnswer(
      await check(w, { records: [w.G, c1, rival], heads: [good, theirs], release: r[0]! }),
      { status: 'conflict', code: 'D-ROOT', reason: headRootConflictText(rival.id, c1.id), ids },
      'D-ROOT 2',
    )
  })

  it('needs the next change of the root and the key logs of the top owners for a head above the top', async () => {
    const { w, r, h } = await opened(1)
    const c1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const ahead = await w.hd(w.G, { rootTop: c1.id })
    expectAnswer(
      await check(w, { records: [w.G, c1], heads: [h, ahead], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headMissingText('root', c1.id),
        need: [
          { kind: 'change', version: 2 },
          { kind: 'keylog', person: w.O.id },
        ],
      },
      'D-HEAD-NEED 1 root',
    )
    // A rootTop that the reader does not hold: the record.
    const id = word('a change that nobody holds')
    expect(
      await check(w, { records: [w.G], heads: [h, await w.hd(w.G, { rootTop: id })], release: r[0]! }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('root', id),
      need: [{ kind: 'record', id }],
    })
    // A rootTop whose bytes the reader holds and that is no change of this root: a newer head.
    expectAnswer(
      await check(w, { records: [w.G], heads: [h, await w.hd(w.G, { rootTop: w.G.id })], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headNoFetchText('root', w.G.id),
        need: [{ kind: 'head', root: w.RR }],
      },
      'D-HEAD-NEED 3 walk',
    )
  })

  it('adds the pending needs of the root walk for a head above the top, except a key log of a top owner that is listed', async () => {
    const { w, r, h } = await opened(1)
    // The next change of the root adds the owner Q. The root owner approved it; the reader lacks the log of Q.
    const Q = await person('Q')
    const c1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Q],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const before = w.O.snap()
    await anchorAll(w.O, [c1])
    const ahead = await w.hd(w.G, { rootTop: c1.id })
    expect(await check(w, { records: [w.G, c1], heads: [h, ahead], release: r[0]! })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('root', c1.id),
      need: [
        { kind: 'change', version: 2 },
        { kind: 'keylog', person: Q.id },
      ],
    })
    // The root walk asks a newer log of O too, with the head that it holds; O is listed already, one time.
    const c2 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Q],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    const ahead2 = await w.hd(w.G, { rootTop: c2.id })
    const got = await check(w, {
      records: [w.G, c2],
      heads: [h, ahead2],
      logs: [before, w.H, w.Ann, w.Bea, w.Cy, Q],
      release: r[0]!,
    })
    expect(got).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('root', c2.id),
      need: [
        { kind: 'change', version: 2 },
        { kind: 'keylog', person: w.O.id },
      ],
    })
  })

  it('tests the root part of a counted head that does not cover the scope', async () => {
    const { w, r, h } = await opened(1)
    const Greg = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    const id = word('a change of the root that nobody holds')
    const other = await head({ root: w.RR, rootTop: id, scopes: [headScope(Greg)], expires: day(60), by: [w.H] })
    expect(await check(w, { records: [w.G], heads: [h, other], release: r[0]! })).toMatchObject({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      need: [{ kind: 'record', id }],
    })
  })

  it('meets a covering head under an older root step on its root alone', async () => {
    const { w, r } = await opened(1)
    const c1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [c1])
    const oldHead = await head({
      root: w.RR,
      rootTop: null,
      scopes: [{ project: SW, branch: B, tip: word('an old tip'), delegateTop: word('an old top') }],
      expires: day(60),
      by: [w.H],
    })
    expect(await check(w, { records: [w.G, c1], heads: [oldHead], release: r[0]! })).toMatchObject({
      status: 'verified',
    })
  })

  it('needs the record that a tip of a covering head names, and asks a newer key log for a short one', async () => {
    const { w, r, h } = await opened(1)
    const id = word('a tip that nobody holds')
    const unknown = await head({
      root: w.RR,
      scopes: [{ project: SW, branch: B, tip: id, delegateTop: null }],
      expires: day(60),
      by: [w.H],
    })
    expectAnswer(
      await check(w, { records: [w.G], heads: [h, unknown], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headMissingText('record', id),
        need: [{ kind: 'record', id }],
      },
      'D-HEAD-NEED 1 record',
    )
    const next = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    expectAnswer(
      await check(w, { records: [w.G, next], heads: [h, await w.hd(next)], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headKeylogText('record', next.id, [w.O.id]),
        need: [{ kind: 'keylog', person: w.O.id }],
      },
      'D-HEAD-NEED 2 record',
    )
    // Held junk as the tip: a newer head.
    const junk = encodeRecord({ kind: 'junk', n: 2 })
    const jid = await recordId('stmt1', junk)
    const jh = await head({
      root: w.RR,
      scopes: [{ project: SW, branch: B, tip: jid, delegateTop: null }],
      expires: day(60),
      by: [w.H],
    })
    expectAnswer(
      await check(w, { records: [w.G, junk], heads: [h, jh], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headNoFetchText('record', jid),
        need: [{ kind: 'head', root: w.RR }],
      },
      'D-HEAD-NEED 3 chain',
    )
  })

  it('gives a conflict when a tip joins the chain where the reader chose another approved record', async () => {
    const O = await person('O'),
      O2 = await person('O2'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([O, O2], 1, [H])
    const boot = await bootstrap(rf, [O, O2, H])
    const D = await policy([Ann], 1)
    const RR = rootRef(rf)
    const Ga = await grant({ root: RR, previous: null, delegate: D, expires: day(200) })
    const Gb = await grant({ root: RR, previous: null, delegate: D, expires: day(201) })
    await anchorAll(O, [Ga])
    await anchorAll(O2, [Gb])
    const [r0] = await releases(1, firstStep(D), Ann)
    const ha = await head({ root: RR, scopes: [headScope(Ga)], expires: day(60), by: [H] })
    const hb = await head({ root: RR, scopes: [headScope(Gb)], expires: day(60), by: [H] })
    const w = { boot } as unknown as World
    const ids = [Ga.id, Gb.id].toSorted()
    expectAnswer(
      await check(w, { records: [Ga, Gb], heads: [ha, hb], logs: [O, O2, H, Ann], follow: [Ga.id], release: r0! }),
      { status: 'conflict', code: 'D-CONFLICT', reason: scopeConflictText(ids, SW, B), ids },
      'D-CONFLICT head',
    )
  })

  it('asks a newer head for a tip that breaks the rules of a chain', async () => {
    const s = await superseded()
    const bad = await grant({ root: s.w.RR, previous: s.Gnext, delegate: s.w.D, expires: day(300), through: s.r[3]! })
    await anchorAll(s.w.O, [bad])
    const got = await check(s.w, {
      records: [s.w.G, s.Gnext, bad],
      heads: [s.h2, await s.w.hd(bad)],
      release: s.t5,
    })
    expect(got).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('record', bad.id),
      need: [{ kind: 'head', root: s.w.RR }],
    })
  })

  it('needs the change of the delegate that a covering head names, or the key logs that can approve it', async () => {
    const { w, r, h } = await opened(5)
    const id = word('a delegate change that nobody holds')
    expectAnswer(
      await check(w, { records: [w.G], heads: [h, await w.hd(w.G, { delegateTop: id })], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headMissingText('delegate', id),
        need: [{ kind: 'record', id }],
      },
      'D-HEAD-NEED 1 delegate',
    )
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 5, afterId: r[4]!.id })
    expectAnswer(
      await check(w, { records: [w.G, C], heads: [h, await w.hd(w.G, { delegateTop: C.id })], release: r[0]! }),
      {
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headKeylogText('delegate', C.id, [w.Ann.id, w.Bea.id].toSorted()),
        need: (
          [
            { kind: 'keylog', person: w.Ann.id, after: await w.Ann.head() },
            { kind: 'keylog', person: w.Bea.id, after: await w.Bea.head() },
          ] as Need[]
        ).toSorted((a, b) => ((a as { person: string }).person < (b as { person: string }).person ? -1 : 1)),
      },
      'D-HEAD-NEED 2 delegate',
    )
    // Held bytes that are no change of the delegate: a newer head.
    expect(
      await check(w, { records: [w.G], heads: [h, await w.hd(w.G, { delegateTop: w.G.id })], release: r[0]! }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('delegate', w.G.id),
      need: [{ kind: 'head', root: w.RR }],
    })
  })

  it('asks a newer head when no owner of the delegate is left who can approve its change', async () => {
    const { w, r, h } = await opened(5)
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 5, afterId: r[4]!.id })
    const rival = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 5, afterId: r[4]!.id })
    await anchorAll(w.Ann, [rival])
    await anchorAll(w.Bea, [rival])
    await anchorAll(w.Ann, [C])
    await anchorAll(w.Bea, [C])
    const got = await check(w, {
      records: [w.G, C, rival],
      heads: [h, await w.hd(w.G, { delegateTop: C.id })],
      release: r[0]!,
    })
    expect(got).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('delegate', C.id),
      need: [{ kind: 'head', root: w.RR }],
    })
  })

  it('asks a newer head when the owners of the delegate who can still approve its change cannot reach the threshold', async () => {
    const w = await base({ wide: true })
    // The delegate {Ann, Bea} at 2 of 2. Ann approved a rival change first; Bea approved nothing.
    const pair = await policy([w.Ann, w.Bea], 2)
    const Gpair = await grant({
      root: w.RR,
      previous: null,
      delegate: pair,
      rotation: bounds([w.Ann, w.Bea]),
      expires: day(365),
    })
    const O2 = await person('O')
    await anchorAll(O2, [Gpair])
    const s1 = firstStep(pair)
    const r0 = await release({ sequence: 0, previous: null, step: s1, signers: [w.Ann, w.Bea] })
    const C = await delegateChange({ before: s1, owners: [w.Ann, w.Bea], threshold: 1, from: 1, afterId: r0.id })
    const rival = await delegateChange({ before: s1, owners: [w.Ann], threshold: 1, from: 1, afterId: r0.id })
    await anchorAll(w.Ann, [rival])
    await anchorAll(w.Ann, [C])
    const hd = (delegateTop: string | null) =>
      head({ root: w.RR, scopes: [headScope(Gpair, delegateTop)], expires: day(60), by: [w.H] })
    const records = [Gpair, C, rival]
    const logs = [O2, w.H, w.Ann, w.Bea]
    expect(await check(w, { records, logs, heads: [await hd(null), await hd(C.id)], release: r0 })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('delegate', C.id),
      need: [{ kind: 'head', root: w.RR }],
    })
    // With an older log of Ann both owners can still approve it: the key logs as the walk of owners asks them.
    const annBefore = w.Ann.log.slice(0, 1)
    expect(
      await check(w, {
        records,
        logs: [O2, w.H, annBefore, w.Bea],
        heads: [await hd(null), await hd(C.id)],
        release: r0,
      }),
    ).toMatchObject({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headKeylogText('delegate', C.id, [w.Ann.id, w.Bea.id].toSorted()),
    })
  })

  it('gives the same answer for any order of the heads: the text of the first unmet head by ID, the needs of all', async () => {
    const { w, r, h } = await opened(1)
    const a = word('root A')
    const t = word('tip T')
    const ha = await w.hd(w.G, { rootTop: a })
    const ht = await head({
      root: w.RR,
      scopes: [{ project: SW, branch: B, tip: t, delegateTop: null }],
      expires: day(59),
      by: [w.H],
    })
    const one = await check(w, { records: [w.G], heads: [h, ha, ht], release: r[0]! })
    const two = await check(w, { records: [w.G], heads: [ht, ha, h], release: r[0]! })
    expect(two).toStrictEqual(one)
    const first = ha.id < ht.id ? headMissingText('root', a) : headMissingText('record', t)
    expect(one).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: first,
      need: [
        { kind: 'record', id: a },
        { kind: 'record', id: t },
      ],
    })
  })

  it('gives the conflict of any head before the needs of another', async () => {
    const { w, r } = await opened(1)
    const c1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const rival = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [c1])
    const good = await w.hd(w.G, { rootTop: c1.id })
    const theirs = await w.hd(w.G, { rootTop: rival.id, expires: day(58) })
    const unmet = await w.hd(w.G, { rootTop: word('nobody'), expires: day(57) })
    const got = await check(w, { records: [w.G, c1, rival], heads: [unmet, good, theirs], release: r[0]! })
    expect(got).toMatchObject({ status: 'conflict', code: 'D-ROOT' })
  })
})

describe('the first release of a segment', SLOW, () => {
  it('takes the release after the cut, and refuses another one', async () => {
    const s = await superseded()
    const records = [s.w.G, s.Gnext]
    expect(await check(s.w, { records, heads: [s.h2], release: s.t5 })).toMatchObject({ status: 'verified' })
    // The release before the segment, held: a release of this place with its number.
    expect(await check(s.w, { records, heads: [s.h2], release: s.t5, held: [s.r[4]!] })).toMatchObject({
      status: 'verified',
    })
    const other = await signed(5, s.r[3]!, s.c1, s.w.Cy)
    expectAnswer(
      await check(s.w, { records, heads: [s.h2], release: other }),
      { status: 'invalid', code: 'D-CUT', reason: cutFollowText(s.Gnext.id, s.r[4]!.id) },
      'D-CUT 1',
    )
  })

  it('refuses a cut before the segment that names a held release under another number', async () => {
    const { w, r } = await opened(6)
    const Gafter = await grant({
      root: w.RR,
      previous: w.G,
      delegate: w.Dc,
      expires: day(365),
      through: { sequence: 4, id: r[3]!.id },
    })
    await anchorAll(w.O, [Gafter])
    const t5 = await signed(5, r[3]!, firstStep(w.Dc), w.Cy)
    expect(
      await check(w, { records: [w.G, Gafter], heads: [await w.hd(Gafter)], release: t5, held: [r[3]!] }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: cutNumberText(SW, B, r[3]!.id, 4, 3),
    })
  })
})

/** Bytes that are no release, and their ID. */
async function noRelease(n: number) {
  const bytes = encodeRecord({ kind: 'junk', n })
  return { bytes, id: await recordId('stmt1', bytes) }
}

describe('the end of a walk is a link like every other', SLOW, () => {
  it('refuses held bytes at the ID of the checkpoint at the end of the walk to it that are not that release', async () => {
    const { w, r, h } = await opened(2)
    const J = await noRelease(1)
    const odd = await signed(2, J.id, w.s1, w.Ann)
    const cp = { id: J.id, sequence: 1, rotation: null, segment: w.G.id }
    const want = { status: 'invalid', code: 'D-FORK', reason: wrongLinkText(odd.id, J.id, 1, SW, B) }
    // The bytes as a held release, and as a record of the input.
    expect(await check(w, { records: [w.G], heads: [h], release: odd, held: [J.bytes], checkpoint: cp })).toStrictEqual(
      want,
    )
    expect(await check(w, { records: [w.G, J.bytes], heads: [h], release: odd, checkpoint: cp })).toStrictEqual(want)
    // With no bytes for the ID the equal ID is the proof, and nothing is asked.
    expect(await check(w, { records: [w.G], heads: [h], release: odd, checkpoint: cp })).toMatchObject({
      status: 'verified',
      freshness: 'next',
    })
    // The release that the checkpoint names is that release: verified.
    expect(
      await check(w, { records: [w.G], heads: [h], release: r[1]!, held: [r[0]!], checkpoint: cpOf(r[0]!, w.G.id) }),
    ).toMatchObject({ status: 'verified', freshness: 'next' })
  })

  it('refuses held bytes at the ID of the checkpoint at the end of a walk from a cut down to it', async () => {
    const { w } = await opened(3)
    const J = await noRelease(2)
    const r4 = await signed(4, J.id, w.s1, w.Ann)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r4 })
    const Gnext = await grant({ root: w.RR, previous: Rv, delegate: w.Dc, expires: day(365) })
    await anchorAll(w.O, [Rv, Gnext])
    const t5 = await signed(5, r4, firstStep(w.Dc), w.Cy)
    const cp = { id: J.id, sequence: 3, rotation: null, segment: w.G.id }
    const records = [w.G, Rv, Gnext]
    expect(
      await check(w, { records, heads: [await w.hd(Gnext)], release: t5, held: [r4, J.bytes], checkpoint: cp }),
    ).toStrictEqual({ status: 'invalid', code: 'D-CUT', reason: wrongLinkText(r4.id, J.id, 3, SW, B) })
  })

  it('refuses held bytes at the ID of a cut of the root that are no release of this place, also above the cut', async () => {
    const { w, r } = await opened(6)
    const J = await noRelease(3)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: { sequence: 4, id: J.id } })
    await anchorAll(w.O, [Rv])
    const want = { status: 'invalid', code: 'D-CUT', reason: wrongLinkText(Rv.id, J.id, 4, SW, B) }
    for (const cp of [cpOf(r[5]!, w.G.id), { id: J.id, sequence: 4, rotation: null, segment: w.G.id }])
      expect(await check(w, { records: [w.G, Rv, J.bytes], release: r[2]!, checkpoint: cp })).toStrictEqual(want)
    // A segment that a revoke ends with no kept release: its cut is the release before it, named by the record
    // that named that release as a cut.
    const Gnext = await grant({ root: w.RR, previous: Rv, delegate: w.Dc, expires: day(365) })
    const Rnext = await revoke({ root: w.RR, previous: Gnext, through: null })
    await anchorAll(w.O, [Gnext, Rnext])
    const t5 = await signed(5, J.id, firstStep(w.Dc), w.Cy)
    expect(
      await check(w, { records: [w.G, Rv, Gnext, Rnext, J.bytes], release: r[2]!, checkpoint: cpOf(t5, Gnext.id) }),
    ).toStrictEqual(want)
    // With no bytes for the ID of the cut the checkpoint above it is stale, with the reset to the cut.
    const reset = { id: J.id, sequence: 4, rotation: null, segment: w.G.id }
    expect(await check(w, { records: [w.G, Rv], release: r[2]!, checkpoint: cpOf(r[5]!, w.G.id) })).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(w.G.id, 4, J.id, 5, r[5]!.id, reset),
      reset,
    })
  })
})

/**
 * A root whose first grant G keeps releases from `number + 1` on, after the release `after` with the number
 * `number`, and the first release of that segment.
 */
async function firstGrantAfter(after: string, number = 2) {
  const O = await person('O'),
    H = await person('H', 'ed25519'),
    Ann = await person('Ann')
  const rf = await rootPolicy([O], 1, [H])
  const RR = rootRef(rf)
  const D = await policy([Ann], 1)
  const G = await grant({
    root: RR,
    previous: null,
    delegate: D,
    expires: day(365),
    through: { sequence: number, id: after },
  })
  await anchorAll(O, [G])
  return {
    w: { boot: await bootstrap(rf, [O, H]) } as unknown as World,
    logs: [O, H, Ann],
    records: [G] as View['records'],
    heads: [await head({ root: RR, scopes: [headScope(G)], expires: day(60), by: [H] })],
    first: await signed(number + 1, after, firstStep(D), Ann),
    G,
    O,
    H,
    Ann,
    D,
    RR,
  }
}

describe('the release before a segment', SLOW, () => {
  it('refuses the first release of a segment when the reader holds bytes for the release before it that are no release of this place', async () => {
    const J = await noRelease(4)
    const a = await firstGrantAfter(J.id)
    // The grant that opens the segment names those bytes as its cut.
    expect(await check(a.w, { ...a, records: [...a.records, J.bytes], release: a.first })).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(a.G.id, J.id, 2, SW, B),
    })
    // No bytes for it: the equal ID is the proof.
    expect(await check(a.w, { ...a, release: a.first })).toMatchObject({ status: 'verified' })
    // A release of another place under that ID is no release of this place either.
    const other = await bare(2, word('r1'), firstStep(await policy([await person('Ann')], 1)), { project: REG })
    const b = await firstGrantAfter(other.id)
    expect(await check(b.w, { ...b, release: b.first, held: [other] })).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(b.G.id, other.id, 2, SW, B),
    })
  })

  it('names the record that names the release before a later segment as its cut, never the release that is checked', async () => {
    const J = await noRelease(9)
    const cutText = (namer: string, number: number) => ({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(namer, J.id, number, SW, B),
    })
    // A revoke closed the segment before at the cut, and a new grant opens the next segment after it.
    const a = await opened(1)
    const Rv = await revoke({ root: a.w.RR, previous: a.w.G, through: { sequence: 4, id: J.id } })
    const Ga = await grant({ root: a.w.RR, previous: Rv, delegate: a.w.Dc, expires: day(365) })
    await anchorAll(a.w.O, [Rv, Ga])
    const ta = await signed(5, J.id, firstStep(a.w.Dc), a.w.Cy)
    expect(
      await check(a.w, { records: [a.w.G, Rv, Ga, J.bytes], heads: [await a.w.hd(Ga)], release: ta }),
    ).toStrictEqual(cutText(Rv.id, 4))
    // A grant that supersedes the one before closes its segment at the cut and opens the next one.
    const b = await opened(1)
    const Gb = await grant({
      root: b.w.RR,
      previous: b.w.G,
      delegate: b.w.Dc,
      expires: day(365),
      through: { sequence: 4, id: J.id },
    })
    await anchorAll(b.w.O, [Gb])
    const tb = await signed(5, J.id, firstStep(b.w.Dc), b.w.Cy)
    expect(await check(b.w, { records: [b.w.G, Gb, J.bytes], heads: [await b.w.hd(Gb)], release: tb })).toStrictEqual(
      cutText(Gb.id, 4),
    )
    // A revoke that keeps none of its segment: the release before the next segment is the cut of the first grant.
    const c = await firstGrantAfter(J.id)
    const Rc = await revoke({ root: c.RR, previous: c.G, through: null })
    const Gc = await grant({ root: c.RR, previous: Rc, delegate: c.D, expires: day(365) })
    await anchorAll(c.O, [Rc, Gc])
    const hc = await head({ root: c.RR, scopes: [headScope(Gc)], expires: day(60), by: [c.H] })
    expect(
      await check(c.w, { logs: c.logs, records: [c.G, Rc, Gc, J.bytes], heads: [hc], release: c.first }),
    ).toStrictEqual(cutText(c.G.id, 2))
    // Two records name the same ID as a cut at two numbers: the namer is the record that names it at this number.
    const d = await firstGrantAfter(J.id, 1)
    const Rd = await revoke({ root: d.RR, previous: d.G, through: { sequence: 5, id: J.id } })
    const Gd = await grant({ root: d.RR, previous: Rd, delegate: d.D, expires: day(365) })
    await anchorAll(d.O, [Rd, Gd])
    const hd = await head({ root: d.RR, scopes: [headScope(Gd)], expires: day(60), by: [d.H] })
    const s6 = await signed(6, J.id, firstStep(d.D), d.Ann)
    expect(await check(d.w, { logs: d.logs, records: [d.G, Rd, Gd, J.bytes], heads: [hd], release: s6 })).toStrictEqual(
      cutText(Rd.id, 5),
    )
  })
})

describe('the walk of the delegate and its bounds', SLOW, () => {
  it('refuses a release under a change of the delegate outside the bounds, and at or after its cut', async () => {
    const { w, r, h } = await opened(3)
    const X = await delegateChange({ before: w.s1, owners: [w.Cy], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [X])
    const x3 = await signed(3, r[2]!, await stepOf(X), w.Cy)
    expectAnswer(
      await check(w, { records: [w.G, X], heads: [h], release: x3 }),
      { status: 'invalid', code: 'D-BOUNDS', reason: boundsText(X.id, w.G.id) },
      'D-BOUNDS',
    )
    const r3 = await signed(3, r[2]!, w.s1, w.Ann)
    expect(await check(w, { records: [w.G, X], heads: [h], release: r3 })).toStrictEqual({
      status: 'invalid',
      code: 'D-BOUNDS',
      reason: boundsText(X.id, w.G.id),
    })
    expect(await check(w, { records: [w.G, X], heads: [h], release: r[2]! })).toMatchObject({ status: 'verified' })
  })

  it('answers the bounds by the number of the release alone, whatever policy version it claims', async () => {
    const { w, r, h } = await opened(3)
    const X = await delegateChange({ before: w.s1, owners: [w.Cy], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [X])
    // Below the cut of the change out of bounds, a release that claims its version gets the plain release check.
    const x2 = await signed(2, r[1]!, await stepOf(X), w.Cy)
    const plain = await verifyRelease(x2.bytes, x2.signatures, {
      logs: new Map([[w.Cy.id, await w.Cy.state()]]),
      steps: [w.s1],
    })
    expect(plain.status).toBe('cannot-verify')
    expect(await check(w, { records: [w.G, X], heads: [h], release: x2 })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-RELEASE',
      reason: plain.reason,
      need: plain.need,
    })
  })

  it('uses no step after the first when the grant has no bounds', async () => {
    const { w, r, h } = await opened(3, { bounds: false })
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [C])
    const c3 = await signed(3, r[2]!, await stepOf(C), w.Ann)
    expect(await check(w, { records: [w.G, C], heads: [h], release: c3 })).toMatchObject({ code: 'D-BOUNDS' })
  })

  it('takes a change of the delegate inside the bounds', async () => {
    const { w, r, h } = await opened(3)
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [C])
    const c3 = await signed(3, r[2]!, await stepOf(C), w.Ann)
    const got = await check(w, {
      records: [w.G, C],
      heads: [h],
      release: c3,
      checkpoint: cpOf(r[2]!, w.G.id),
      held: [r[2]!],
    })
    expect(got).toMatchObject({ status: 'verified', freshness: 'next', checkpoint: { rotation: C.id } })
  })

  it('gives a conflict of the walk of the delegate with the text of the delegate', async () => {
    const { w, r, h } = await opened(3)
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    const Cnext = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [C])
    await anchorAll(w.Bea, [Cnext])
    const got = await check(w, {
      records: [w.G, C, Cnext],
      heads: [h],
      release: r[1]!,
      checkpoint: cpOf(r[0]!, w.G.id),
    })
    expect(got).toMatchObject({ status: 'conflict', code: 'D-RELEASE', ids: [C.id, Cnext.id].toSorted() })
    expect((got as { reason: string }).reason.startsWith('The delegate: ')).toBe(true)
    seen.add('D-RELEASE 2')
    expect(delegateWalkText('x')).toBe('The delegate: x')
  })

  it('carries the reset of the walk of the delegate as it is, with the segment that covers it', async () => {
    const { w, r, h } = await opened(4)
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    const Cnext = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [C])
    await anchorAll(w.Bea, [Cnext])
    const got = await check(w, {
      records: [w.G, C, Cnext],
      heads: [h],
      follow: [Cnext.id],
      release: r[1]!,
      checkpoint: cpOf(r[3]!, w.G.id, C.id),
    })
    expect(got).toMatchObject({
      status: 'cannot-verify',
      code: 'D-RELEASE',
      need: [],
      reset: { id: r[2]!.id, sequence: 2, rotation: null, segment: w.G.id },
    })
    // From release 0 the reset of the walk is null.
    const Z = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 0, afterId: null })
    const Z2 = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 0, afterId: null })
    await anchorAll(w.Ann, [Z])
    await anchorAll(w.Bea, [Z2])
    const z = await check(w, {
      records: [w.G, Z, Z2],
      heads: [h],
      follow: [Z2.id],
      release: r[1]!,
      checkpoint: cpOf(r[0]!, w.G.id, Z.id),
    })
    expect(z).toMatchObject({ status: 'cannot-verify', code: 'D-RELEASE', reset: null })
    // A change that the reader does not hold: the need, and no reset key.
    const id = word('a delegate change that nobody holds')
    const none = await check(w, { records: [w.G], heads: [h], release: r[1]!, checkpoint: cpOf(r[0]!, w.G.id, id) })
    expect(none).toMatchObject({ status: 'cannot-verify', code: 'D-RELEASE', need: [{ kind: 'record', id }] })
    expect('reset' in none).toBe(false)
  })
})

describe('each later cut of the delegate above the release', SLOW, () => {
  it('takes a release on the chain of the cut, and refuses one off it', async () => {
    const d = await cutAt(async (_w, r) => ({ id: r[4]!.id, from: 5 }))
    expect(
      await check(d.w, { records: [d.w.G, d.C], heads: [d.h], release: d.r[2]!, held: [d.r[4]!, d.r[3]!] }),
    ).toMatchObject({
      status: 'verified',
    })
    const t2 = await signed(2, d.r[1]!, d.w.s1, d.w.Bea)
    expectAnswer(
      await check(d.w, { records: [d.w.G, d.C], heads: [d.h], release: t2, held: [d.r[4]!, d.r[3]!] }),
      { status: 'invalid', code: 'D-OFF-CUT', reason: offCutDelegateText(2, d.r[4]!.id) },
      'D-OFF-CUT 2',
    )
  })

  it('needs a missing release on the walk from the cut of the delegate', async () => {
    const d = await cutAt(async (_w, r) => ({ id: r[4]!.id, from: 5 }))
    expectAnswer(
      await check(d.w, { records: [d.w.G, d.C], heads: [d.h], release: d.r[2]!, held: [d.r[4]!] }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: cutChainReleaseText(2, 4, SW, B, d.r[4]!.id),
        need: [{ kind: 'record', id: d.r[3]!.id }],
      },
      'D-CUT-CHAIN 1 delegate',
    )
  })

  it('cannot check a release more than 1,024 releases below a cut of the delegate', async () => {
    let tail: Bytes[] = []
    const d = await cutAt(async (w, r) => {
      tail = await bareChain(r[4]!, 1025, w.s1, 'dcut')
      return { id: tail.at(-1)!.id, from: 1031 }
    })
    expectAnswer(
      await check(d.w, { records: [d.w.G, d.C], heads: [d.h], release: d.r[4]!, held: tail }),
      {
        status: 'cannot-verify',
        code: 'D-CUT-CHAIN',
        reason: farReleaseText(4, tail.at(-1)!.id, null, SW, B),
        need: [],
      },
      'D-CUT-CHAIN 3 delegate',
    )
  })

  it('refuses held bytes on the walk from the cut of the delegate that are not the release before', async () => {
    let x4: Bytes | undefined
    const d = await cutAt(async (w) => {
      x4 = await bare(4, w.G.id, w.s1)
      return { id: x4.id, from: 5 }
    })
    expect(await check(d.w, { records: [d.w.G, d.C], heads: [d.h], release: d.r[2]!, held: [x4!] })).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(x4!.id, d.w.G.id, 3, SW, B),
    })
  })

  it('tests each later cut of the delegate, not only the nearest', async () => {
    const d = await cutAt(async (_w, r) => ({ id: r[4]!.id, from: 5 }))
    const t2 = await bare(2, d.r[1]!.id, d.w.s1, { seed: 'fork' })
    const ts = await bareChain(t2, 5, d.w.s1, 'fork') // 3 to 7
    const Cnext = await delegateChange({
      before: d.step,
      owners: [d.w.Ann, d.w.Bea],
      threshold: 1,
      from: 8,
      afterId: ts.at(-1)!.id,
    })
    await anchorAll(d.w.Ann, [Cnext])
    const got = await check(d.w, {
      records: [d.w.G, d.C, Cnext],
      heads: [d.h],
      release: d.r[2]!,
      held: [d.r[4]!, d.r[3]!, t2, ...ts],
    })
    expect(got).toStrictEqual({ status: 'invalid', code: 'D-OFF-CUT', reason: offCutDelegateText(2, ts.at(-1)!.id) })
  })
})

describe('the release check of the plain reader', SLOW, () => {
  it('gives the answer of the plain reader under the code of the release check', async () => {
    const { w, r, h } = await opened(1)
    const byCy = await signed(1, r[0]!, w.s1, w.Cy)
    expect(await check(w, { records: [w.G], heads: [h], release: byCy })).toStrictEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: '0 of 1 owners approved it.',
    })
  })

  it('adds a key log need for each named owner whose log is missing or does not reach the named head', async () => {
    const { w, r, h } = await opened(1)
    expect(await check(w, { records: [w.G], heads: [h], logs: [w.O, w.H, w.Bea, w.Cy], release: r[0]! })).toStrictEqual(
      {
        status: 'cannot-verify',
        code: 'D-RELEASE',
        reason: 'The reader does not have the key log of an owner.',
        need: [{ kind: 'keylog', person: w.Ann.id }],
      },
    )
    const old = w.Ann.snap()
    await w.Ann.append()
    const r1 = await signed(1, r[0]!, w.s1, w.Ann)
    expect(
      await check(w, { records: [w.G], heads: [h], logs: [w.O, w.H, old, w.Bea, w.Cy], release: r1 }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-RELEASE',
      reason: 'The reader does not have the head of the key log that the release names.',
      need: [{ kind: 'keylog', person: w.Ann.id }],
    })
  })

  it('keeps a release that a removed device signed when the removal keeps a later release of the option later', async () => {
    const { w, r, h } = await opened(2)
    // Ann removes the device that signed releases 0 and 1, and keeps release 1.
    const removal = await w.Ann.entryAfter(w.Ann.log.length, {
      devices: [testKey('sk-ed25519', 'scope check later device')],
      edit: (entry) => ({ ...entry, retain: [r[1]!.id] }),
    })
    const logs = [w.O, w.H, [...w.Ann.log, removal], w.Bea, w.Cy]
    const kept = await check(w, { records: [w.G], heads: [h], logs, release: r[0]!, later: [r[1]!.bytes] })
    expect(kept).toMatchObject({ status: 'verified', freshness: 'unknown' })
    expect(await check(w, { records: [w.G], heads: [h], logs, release: r[0]! })).toStrictEqual({
      status: 'invalid',
      code: 'D-RELEASE',
      reason: '0 of 1 owners approved it.',
    })
    // A later release that does not follow it keeps nothing.
    const other = await signed(1, word('another release 0'), w.s1, w.Ann)
    expect(await check(w, { records: [w.G], heads: [h], logs, release: r[0]!, later: [other.bytes] })).toMatchObject({
      status: 'invalid',
    })
  })

  it('adds a key log need only for a named signer who is an owner of the step that the release is under', async () => {
    const { w, r, h } = await opened(3)
    // The delegate changes to {Ann} from release 3. Bea is an owner of the first step only.
    const { C, step } = await changed(w, 3, r[2]!.id)
    const old = w.Ann.snap()
    await w.Ann.append()
    const c3 = await release({ sequence: 3, previous: r[2]!, step, signers: [w.Ann, w.Bea] })
    const got = await check(w, { records: [w.G, C], heads: [h], logs: [w.O, w.H, old, w.Cy], release: c3 })
    expect(got).toMatchObject({ status: 'cannot-verify', code: 'D-RELEASE' })
    expect((got as { need: Need[] }).need).toEqual([{ kind: 'keylog', person: w.Ann.id }])
  })
})

describe('the freshness against the checkpoint', SLOW, () => {
  it('gives same for the accepted release with the policy of its step, and refuses a checkpoint of another step', async () => {
    const { w, r, h } = await opened(2)
    const cp = cpOf(r[1]!, w.G.id)
    const same = await check(w, { records: [w.G], heads: [h], release: r[1]!, checkpoint: cp })
    expect(same).toStrictEqual({
      status: 'verified',
      freshness: 'same',
      checkpoint: cp,
      usableUntil: null,
      policy: { id: w.D.id, owners: [...w.D.owners], threshold: 1 },
      warnings: [],
    })
    // A checkpoint of the release that names another segment of the chain is not the checkpoint of this release.
    const s = await superseded()
    const other = cpOf(s.r[1]!, s.Gnext.id)
    expect(
      await check(s.w, {
        records: [s.w.G, s.Gnext],
        heads: [s.h2],
        release: s.r[1]!,
        held: [s.r[4]!, s.r[3]!, s.r[2]!],
        checkpoint: other,
      }),
    ).toStrictEqual({ status: 'invalid', code: 'D-RELEASE', reason: CHECKPOINT_INVALID_TEXT })
  })

  it('refuses an older release and another release with the number of the checkpoint', async () => {
    const { w, r, h } = await opened(3)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r[1]!, checkpoint: cpOf(r[2]!, w.G.id) }),
      { status: 'invalid', code: 'D-FORK', reason: FORK_OLDER_TEXT },
      'D-FORK 2',
    )
    const t2 = await signed(2, r[1]!, w.s1, w.Bea)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: t2, checkpoint: cpOf(r[2]!, w.G.id) }),
      { status: 'invalid', code: 'D-FORK', reason: forkSameText(2) },
      'D-FORK 3',
    )
  })

  it('takes the next release, and refuses one that does not follow the checkpoint', async () => {
    const { w, r, h } = await opened(4)
    const next = await check(w, {
      records: [w.G],
      heads: [h],
      release: r[3]!,
      held: [r[2]!],
      checkpoint: cpOf(r[1]!, w.G.id),
    })
    expect(next).toMatchObject({ status: 'verified', freshness: 'next', checkpoint: cpOf(r[3]!, w.G.id) })
    const t3 = await signed(3, word('another release 2'), w.s1, w.Bea)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: t3, checkpoint: cpOf(r[2]!, w.G.id) }),
      { status: 'invalid', code: 'D-FORK', reason: forkText(r[2]!.id) },
      'D-FORK 1',
    )
  })

  it('needs a release between the checkpoint and the release', async () => {
    const { w, r, h } = await opened(4)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r[3]!, checkpoint: cpOf(r[0]!, w.G.id), held: [r[2]!] }),
      {
        status: 'cannot-verify',
        code: 'D-JUMP',
        reason: jumpMissingText(0, 3),
        need: [{ kind: 'record', id: r[1]!.id }],
      },
      'D-JUMP 1',
    )
  })

  it('cannot walk more than 1,024 releases after the checkpoint, and can at 1,024', async () => {
    const { w, r, h } = await opened(1)
    const tail = await bareChain(r[0]!, 1024, w.s1, 'jump') // 1 to 1024
    const r1025 = await signed(1025, tail.at(-1)!.id, w.s1, w.Ann)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: r1025, held: tail, checkpoint: cpOf(r[0]!, w.G.id) }),
      { status: 'cannot-verify', code: 'D-JUMP', reason: jumpFarText(1025, 0), need: [] },
      'D-JUMP 2',
    )
    const r1024 = await signed(1024, tail.at(-2)!.id, w.s1, w.Ann)
    expect(
      await check(w, {
        records: [w.G],
        heads: [h],
        release: r1024,
        held: tail.slice(0, 1023),
        checkpoint: cpOf(r[0]!, w.G.id),
      }),
    ).toMatchObject({ status: 'verified', freshness: 'next' })
  })

  it('refuses held bytes on the walk to the checkpoint that are not the release before', async () => {
    const { w, r, h } = await opened(2)
    const odd = await signed(3, w.G.id, w.s1, w.Ann)
    expectAnswer(
      await check(w, { records: [w.G], heads: [h], release: odd, checkpoint: cpOf(r[1]!, w.G.id) }),
      { status: 'invalid', code: 'D-FORK', reason: wrongLinkText(odd.id, w.G.id, 2, SW, B) },
      'D-FORK 4',
    )
  })
})

describe('the texts of the table', () => {
  it('writes each text with its words', () => {
    const g = 'stmt1:g'
    expect(staleRootText(g, 4, 'c', 6, 'k', null)).toBe(
      'The root owners ended grant stmt1:g at release 4 (c). You accepted release 6 (k) under it, which is not that release or before it. Run xpscapes verify --reset to remove the checkpoint.',
    )
    expect(farCheckpointText(5, 'c', null, SW, B)).toBe(
      'Your last accepted release 5 is more than 1,024 releases before c, where the owners of the delegate changed. No reader can verify it. Move the folder of software:xp-cli main aside and keep a copy. Then accept a release again.',
    )
    expect(farReleaseText(5, 'c', g, SW, B)).toBe(
      'Release 5 is more than 1,024 releases before c, the last valid release of grant stmt1:g. No reader can verify it. Use a newer release of software:xp-cli main.',
    )
    expect(jumpFarText(1025, 0)).toBe(
      'Release 1025 is more than 1,024 releases after release 0, the last release that you accepted. Accept a release between them first: one at most 1,024 releases after release 0.',
    )
    expect(headMissingText('record', 'x')).toBe(
      'A head names the record of the grants x. This reader does not have it on its chain. Get it: xpscapes verify --fetch.',
    )
    expect(headNoFetchText('root', 'x')).toBe(
      'A head names x, which no fetch can put on the walk of this reader. Get a newer head: xpscapes verify --fetch.',
    )
    expect(noHeadSignersText(null)).toBe(
      'The change of owners none of the root names no head signers. No head can count. Ask the root owners for a change of owners of the root that names head signers.',
    )
    expect(usableText('t')).toBe(
      'This result rests on a grant or a head that ended at t. Verify again before you keep it.',
    )
    // The text of a wrong link fits a release and a record (a grant, a revoke, a change of the delegate) as the namer.
    expect(wrongLinkText('stmt1:a', 'stmt1:b', 3, SW, B)).toBe(
      'The record stmt1:a names stmt1:b as release 3 of software:xp-cli main, but stmt1:b is not that release. Tell the root owners.',
    )
    expect(limitTopText(SW, B)).toBe(
      'The root owners approved more than 64 records of software:xp-cli main in one version of the root. If this reader holds an old copy of the root, get its newer changes: xpscapes verify --fetch. Else tell the root owners: only a change of owners of the root can move past this.',
    )
  })
})

describe('more sides of the rows', SLOW, () => {
  it('reads at most 1,025 held releases', async () => {
    const { w, r, h } = await opened(4)
    const other = await bare(0, null, w.s1, { seed: 'other place', project: REG })
    const filler = [other, ...(await bareChain(other, 1100, w.s1, 'other place'))].map((x) => x.bytes)
    const cp = cpOf(r[0]!, w.G.id)
    const within = await check(w, {
      records: [w.G],
      heads: [h],
      release: r[3]!,
      held: [...filler.slice(0, 1023), r[2]!, r[1]!],
      checkpoint: cp,
    })
    expect(within).toMatchObject({ status: 'verified', freshness: 'next' })
    const over = await check(w, {
      records: [w.G],
      heads: [h],
      release: r[3]!,
      held: [...filler.slice(0, 1025), r[2]!, r[1]!],
      checkpoint: cp,
    })
    expect(over).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-JUMP',
      reason: jumpMissingText(0, 3),
      need: [{ kind: 'record', id: r[2]!.id }],
    })
  })

  it('holds an item larger than a release can be as bytes that can never be used', async () => {
    const { w, r, h } = await opened(2)
    // A record in the form of release 1 with 600 named signers: larger than a release can be.
    const big: Release = {
      ...r[1]!.record,
      signers: Array.from({ length: 600 }, (_, i) => {
        const id = 'keylog1:' + createHash('sha256').update(`signer ${i}`).digest('hex')
        return { person: id, keylog: id }
      }).toSorted((a, b) => (a.person < b.person ? -1 : 1)),
    }
    const bytes = encodeRelease(big)
    expect(bytes.byteLength).toBeGreaterThan(64 * 1024)
    const id = await recordId('stmt1', bytes)
    const r2 = await signed(2, id, w.s1, w.Ann)
    expect(
      await check(w, { records: [w.G], heads: [h], release: r2, held: [bytes], checkpoint: cpOf(r[0]!, w.G.id) }),
    ).toStrictEqual({ status: 'invalid', code: 'D-FORK', reason: wrongLinkText(r2.id, id, 1, SW, B) })
  })

  it('gives the release check what the reader expects', async () => {
    const { w, r, h } = await opened(1)
    const got = await check(w, {
      records: [w.G],
      heads: [h],
      release: r[0]!,
      expected: { manifest: 'sha256:' + 'f'.repeat(64) },
    })
    expect(got).toStrictEqual({ status: 'invalid', code: 'D-RELEASE', reason: 'The release names another package.' })
  })

  it('answers dropped for a grant of the checkpoint that is short of approval when no owner can add one', async () => {
    const { w, r } = await opened(3)
    const Gx = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    const loose = await renewal({ live: w.G, previous: w.G, expires: day(391) })
    await anchorAll(w.O, [Gx])
    const got = await check(w, {
      records: [w.G, Gx, loose],
      heads: [await w.hd(Gx)],
      release: r[2]!,
      checkpoint: cpOf(r[1]!, loose.id),
    })
    expect(got).toStrictEqual({
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(loose.id, null),
      reset: null,
    })
  })

  it('is stale at the number of the cut when the checkpoint is another release, and resets to the cut', async () => {
    const { w, r } = await opened(6)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    const t4 = await signed(4, r[3]!, w.s1, w.Bea)
    const reset = { id: r[4]!.id, sequence: 4, rotation: null, segment: w.G.id }
    expect(
      await check(w, { records: [w.G, Rv], release: r[2]!, held: [r[4]!, r[3]!], checkpoint: cpOf(t4, w.G.id) }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(w.G.id, 4, r[4]!.id, 4, t4.id, reset),
      reset,
    })
  })

  it('writes in a reset the step of the bounded walk of the delegate at the number of the reset', async () => {
    const { w, r } = await opened(3)
    const { C, step } = await changed(w, 3, r[2]!.id)
    const c3 = await signed(3, r[2]!, step, w.Ann)
    const c4 = await signed(4, c3, step, w.Ann)
    const c5 = await signed(5, c4, step, w.Ann)
    const c6 = await signed(6, c5, step, w.Ann)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: c4 })
    await anchorAll(w.O, [Rv])
    const got = await check(w, { records: [w.G, C, Rv], release: c3, held: [c4], checkpoint: cpOf(c6, w.G.id, C.id) })
    expect(got).toMatchObject({ code: 'D-STALE', reset: { id: c4.id, sequence: 4, rotation: C.id, segment: w.G.id } })
  })

  it('gives no reset when the walk of the delegate of the segment of the reset is not valid: the answer of that walk', async () => {
    const { w, r } = await opened(6)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [Rv])
    // Two approved changes of the delegate for one version, and no choice: the walk of the delegate is a conflict.
    const C = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    const Cnext = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [C])
    await anchorAll(w.Bea, [Cnext])
    const records = [w.G, Rv, C, Cnext]
    // The row of the delegate walk gives this answer for a release of the segment.
    const row = await check(w, { records, release: r[2]!, held: [r[4]!, r[3]!] })
    expect(row).toMatchObject({ status: 'conflict', code: 'D-RELEASE', ids: [C.id, Cnext.id].toSorted() })
    // A checkpoint above the cut is stale, but its reset needs the step of that walk: the same answer, no reset.
    const stale = await check(w, { records, release: r[2]!, held: [r[4]!, r[3]!], checkpoint: cpOf(r[5]!, w.G.id) })
    expect(stale).toStrictEqual(row)
    // The same for the reset of a fork below the cut.
    const fork = await signed(3, r[2]!, w.s1, w.Bea)
    expect(
      await check(w, { records, release: r[2]!, held: [r[4]!, r[3]!], checkpoint: cpOf(fork, w.G.id) }),
    ).toStrictEqual(row)
    // And for the reset of a checkpoint whose grant is not on the chain: the cut that its chain reaches is in G.
    const Gnext = await grant({ root: w.RR, previous: Rv, delegate: w.Dc, expires: day(365) })
    const loose = await renewal({ live: w.G, previous: w.G, expires: day(390) })
    await anchorAll(w.O, [Gnext])
    await anchorAll(w.O, [loose])
    const c1 = firstStep(w.Dc)
    const t5 = await signed(5, r[4]!, c1, w.Cy)
    const t6 = await signed(6, t5, c1, w.Cy)
    expect(
      await check(w, {
        records: [...records, Gnext, loose],
        heads: [await w.hd(Gnext)],
        release: t6,
        held: [t5],
        checkpoint: cpOf(t5, loose.id),
      }),
    ).toStrictEqual(row)
    // A walk of the delegate that cannot verify (more changes than it reads): its answer, and no reset.
    const many: Awaited<ReturnType<typeof delegateChange>>[] = []
    for (let i = 0; i < 65; i++)
      many.push(
        await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 6 + i, afterId: word(`a ${i}`) }),
      )
    const more = [w.G, Rv, ...many]
    const limit = await check(w, { records: more, release: r[2]!, held: [r[4]!, r[3]!] })
    expect(limit).toMatchObject({ status: 'cannot-verify', code: 'D-RELEASE', need: [] })
    expect(
      await check(w, { records: more, release: r[2]!, held: [r[4]!, r[3]!], checkpoint: cpOf(r[5]!, w.G.id) }),
    ).toStrictEqual(limit)
  })

  it('ends a grant at its end date exactly', async () => {
    const w = await base({ life: 20 })
    const [r0] = await releases(1, w.s1, w.Ann)
    const got = await check(w, {
      records: [w.G],
      heads: [await w.hd(w.G, { expires: day(25) })],
      release: r0!,
      now: at(20),
    })
    expect(got).toMatchObject({ status: 'cannot-verify', code: 'D-EXPIRED' })
  })

  it('does not call a head from the future that does not count, and does not count an ended head', async () => {
    const { w, r, h } = await opened(1)
    const future = await w.hd(w.G, { expires: day(70) })
    const forged = {
      bytes: future.file.bytes,
      signatures: [{ ...future.file.signatures[0]!, key: w.Cy.devices[0]!.publicKey }],
    }
    expect(await check(w, { records: [w.G], heads: [forged], release: r[0]! })).toMatchObject({
      reason: noHeadText(SW, B),
    })
    const endedUnmet = await w.hd(w.G, { rootTop: word('nobody'), expires: day(20) })
    expect(await check(w, { records: [w.G], heads: [h, endedUnmet], release: r[0]! })).toMatchObject({
      status: 'verified',
    })
  })

  it('gives the conflict of a head even when an unmet head comes first by ID', async () => {
    const { w, r } = await opened(1)
    const c1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const rival = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [c1])
    const good = await w.hd(w.G, { rootTop: c1.id })
    const theirs = await w.hd(w.G, { rootTop: rival.id, expires: day(58) })
    let unmet = await w.hd(w.G, { rootTop: word('nobody 0'), expires: day(57) })
    for (let i = 1; unmet.id > theirs.id; i++)
      unmet = await w.hd(w.G, { rootTop: word(`nobody ${i}`), expires: day(57) })
    const got = await check(w, { records: [w.G, c1, rival], heads: [unmet, good, theirs], release: r[0]! })
    expect(got).toMatchObject({ status: 'conflict', code: 'D-ROOT', ids: [c1.id, rival.id].toSorted() })
  })

  it('puts the needs of the root before the needs of the scope', async () => {
    const { w, r, h } = await opened(1)
    const a = word('root 0')
    let t = word('tip 0')
    for (let i = 1; t > a; i++) t = word(`tip ${i}`)
    const ha = await w.hd(w.G, { rootTop: a })
    const ht = await head({
      root: w.RR,
      scopes: [{ project: SW, branch: B, tip: t, delegateTop: null }],
      expires: day(59),
      by: [w.H],
    })
    const got = await check(w, { records: [w.G], heads: [h, ha, ht], release: r[0]! })
    expect((got as { need: Need[] }).need).toEqual([
      { kind: 'record', id: a },
      { kind: 'record', id: t },
    ])
  })

  it('takes no step of the delegate that starts below the start of its segment', async () => {
    const { w, r } = await opened(6)
    const Gnext = await grant({
      root: w.RR,
      previous: w.G,
      delegate: w.Dc,
      expires: day(365),
      through: r[4]!,
      rotation: { minThreshold: 1, allowedOwners: [w.Ann.id, w.Cy.id].toSorted() },
    })
    await anchorAll(w.O, [Gnext])
    const c1 = firstStep(w.Dc)
    const early = await delegateChange({ before: c1, owners: [w.Ann, w.Cy], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Cy, [early])
    const t5 = await signed(5, r[4]!, c1, w.Cy)
    const got = await check(w, { records: [w.G, Gnext, early], heads: [await w.hd(Gnext)], release: t5 })
    expect(got).toStrictEqual({ status: 'invalid', code: 'D-BOUNDS', reason: boundsText(early.id, Gnext.id) })
  })

  it('takes no step of the delegate that starts after the end of a closed segment', async () => {
    const { w, r } = await opened(6)
    const { C, step } = await changed(w, 6, r[5]!.id)
    // The cut release claims the step of the change, so only the start of the step keeps it out of the walk.
    const x4 = await bare(4, r[3]!.id, step)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: x4 })
    await anchorAll(w.O, [Rv])
    expect(await check(w, { records: [w.G, C, Rv], release: r[2]!, held: [x4, r[3]!] })).toMatchObject({
      status: 'verified',
    })
  })

  it('ends the walk of the delegate of a closed segment at the step of the held cut release', async () => {
    const { w, r } = await opened(3)
    // The delegate changes to {Ann} from release 3, but the cut of the root names a release 4 under the first step.
    const { C, step } = await changed(w, 3, r[2]!.id)
    const c3 = await signed(3, r[2]!, step, w.Ann)
    const x4 = await signed(4, c3, w.s1, w.Ann)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: x4 })
    await anchorAll(w.O, [Rv])
    // The walk ends at the first step: the cut release verifies under it.
    expect(await check(w, { records: [w.G, C, Rv], release: x4 })).toMatchObject({
      status: 'verified',
      checkpoint: { id: x4.id, sequence: 4, rotation: null, segment: w.G.id },
    })
  })

  it('refuses a release of a closed segment that claims a step after the step of the held cut release, when the walk of the delegate has that step', async () => {
    // A release under C: the walk ends at the first step, and the reader holds C. The bounds answer, with no need.
    const a = await closedAfterChange((w, r, steps) => signed(3, r[2]!, steps[1]!, w.Ann))
    expect(await check(a.w, { records: a.records, release: a.at3, held: [a.x4] })).toStrictEqual({
      status: 'invalid',
      code: 'D-BOUNDS',
      reason: boundsText(a.C.id, a.w.G.id),
    })
    // The cut release and a release of the first step below it verify.
    expect(await check(a.w, { records: a.records, release: a.x4, held: [a.at3] })).toMatchObject({
      status: 'verified',
    })
    expect(await check(a.w, { records: a.records, release: a.r[1]!, held: [a.x4, a.at3, a.r[2]!] })).toMatchObject({
      status: 'verified',
    })
    // A release that claims the version of E: the text names C, the first step after the step of the cut release.
    const b = await closedAfterChange((w, r, steps) => signed(3, r[2]!, steps[2]!, w.Ann), true)
    expect(await check(b.w, { records: b.records, release: b.at3, held: [b.x4] })).toStrictEqual({
      status: 'invalid',
      code: 'D-BOUNDS',
      reason: boundsText(b.C.id, b.w.G.id),
    })
    // A version that the walk of the delegate does not have: the need of the release check stands.
    const c = await closedAfterChange((w, r, steps) => signed(3, r[2]!, { ...steps[1]!, version: 3 }, w.Ann))
    const plain = await verifyRelease(c.at3.bytes, c.at3.signatures, {
      logs: new Map([[c.w.Ann.id, await c.w.Ann.state()]]),
      steps: [c.w.s1],
    })
    expect(plain).toMatchObject({ status: 'cannot-verify', need: [{ kind: 'change', version: 2 }] })
    expect(await check(c.w, { records: c.records, release: c.at3, held: [c.x4] })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-RELEASE',
      reason: plain.reason,
      need: plain.need,
    })
  })

  it('takes the plain release check for a release of a closed segment under a step that starts after the end', async () => {
    // The delegate changes from release 5, after the end of the segment at 4: the walk never takes that step, so
    // the cut release does not end it, and a release that claims the version of the change gets the plain answer.
    const { w, r } = await opened(5)
    const { C, step } = await changed(w, 5, r[4]!.id)
    const c3 = await signed(3, r[2]!, step, w.Ann)
    const x4 = await signed(4, c3, w.s1, w.Ann)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: x4 })
    await anchorAll(w.O, [Rv])
    const plain = await verifyRelease(c3.bytes, c3.signatures, {
      logs: new Map([[w.Ann.id, await w.Ann.state()]]),
      steps: [w.s1],
    })
    expect(await check(w, { records: [w.G, C, Rv], release: c3, held: [x4] })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-RELEASE',
      reason: plain.reason,
      need: plain.need,
    })
  })

  it('refuses a release under a step of the delegate that carries scopes or names head signers', async () => {
    for (const extra of [{ carry: true }, { heads: true }]) {
      const { w, r, h } = await opened(3)
      const C = await change({
        before: w.s1,
        owners: [w.Ann],
        threshold: 1,
        from: 3,
        effectiveAfter: r[2]!.id,
        project: SW,
        carryDelegations: extra.carry ? [carry(w.G)] : [],
        ...(extra.heads ? { extra: { headSigners: { owners: [w.H.id], threshold: 1 } } } : {}),
      })
      await anchorAll(w.Ann, [C])
      const c3 = await signed(3, r[2]!, await stepOf(C), w.Ann)
      expect(await check(w, { records: [w.G, C], heads: [h], release: c3 })).toStrictEqual({
        status: 'invalid',
        code: 'D-BOUNDS',
        reason: boundsText(C.id, w.G.id),
      })
    }
  })

  it('walks back at most 64 records from a tip that is not on the chain, then asks a newer head', async () => {
    const { w, r, h } = await opened(1)
    // 65 records off the chain, each after the one before, from G; no owner approved them.
    const path: ScopeRec[] = []
    for (let i = 0; i < 65; i++)
      path.push(await renewal({ live: w.G, previous: path.at(-1) ?? w.G, expires: day(366 + i) }))
    const tipAt = (n: number) => head({ root: w.RR, scopes: [headScope(path[n - 1]!)], expires: day(59), by: [w.H] })
    // 64 records: the first one off the chain is short, and a newer key log of O can approve it.
    expect(await check(w, { records: [w.G, ...path], heads: [h, await tipAt(64)], release: r[0]! })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headKeylogText('record', path[0]!.id, [w.O.id]),
      need: [{ kind: 'keylog', person: w.O.id }],
    })
    // 65 records: no fetch can make the path shorter.
    expect(await check(w, { records: [w.G, ...path], heads: [h, await tipAt(65)], release: r[0]! })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('record', path[64]!.id),
      need: [{ kind: 'head', root: w.RR }],
    })
    // 64 held off-chain records whose previous is an unheld ID: the 64-step limit comes BEFORE the missing-ID lookup.
    const unheld = word('unheld 65th off-chain record')
    const chain64: ScopeRec[] = []
    for (let i = 0; i < 64; i++)
      chain64.push(await renewal({ live: w.G, previous: chain64.at(-1) ?? unheld, expires: day(500 + i) }))
    const h64 = await head({ root: w.RR, scopes: [headScope(chain64[63]!)], expires: day(59), by: [w.H] })
    expect(await check(w, { records: [w.G, ...chain64], heads: [h, h64], release: r[0]! })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('record', chain64[63]!.id),
      need: [{ kind: 'head', root: w.RR }],
    })
    // 63 held off-chain records whose previous is unheld: below 64, so the missing-ID lookup runs.
    const h63 = await head({ root: w.RR, scopes: [headScope(chain64[62]!)], expires: day(59), by: [w.H] })
    expect(await check(w, { records: [w.G, ...chain64], heads: [h, h63], release: r[0]! })).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('record', unheld),
      need: [{ kind: 'record', id: unheld }],
    })
  })

  it('judges delegateTop in the last live row only when the raw delegate walk of the tip segment is valid', async () => {
    const { w, r } = await opened(4)
    const changeA = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    const changeB = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [changeA])
    await anchorAll(w.Bea, [changeB])
    const headA = await w.hd(w.G, { delegateTop: changeA.id })
    // Raw delegate walk is in conflict: the last live row treats delegateTop as met so the delegate row answers.
    const got = await check(w, { records: [w.G, changeA, changeB], heads: [headA], release: r[1]! })
    expect(got).toMatchObject({ status: 'conflict', code: 'D-RELEASE', ids: [changeA.id, changeB.id].toSorted() })
    expect((got as { reason: string }).reason.startsWith('The delegate: ')).toBe(true)
    // When the raw delegate walk is valid with a pending join log, delegateTop still runs and reports D-HEAD-NEED.
    const Q = await person('Q-del')
    const w2 = await base({ wide: true })
    await w2.publish(4)
    const changeQ = await delegateChange({
      before: w2.s1,
      owners: [w2.Ann, Q],
      threshold: 1,
      from: 3,
      afterId: w2.rels[2]!.id,
    })
    await anchorAll(w2.Ann, [changeQ])
    const headQ = await w2.hd(w2.G, { delegateTop: changeQ.id })
    const gotValid = await check(w2, {
      records: [w2.G, changeQ],
      logs: [w2.O, w2.H, w2.Ann, w2.Bea],
      heads: [headQ],
      release: w2.rels[1]!,
    })
    expect(gotValid).toMatchObject({ status: 'cannot-verify', code: 'D-HEAD-NEED' })
  })

  it('refuses a covering head over a revoke tip with a non-null delegateTop in the live check', async () => {
    const { w, r } = await opened(6)
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [dch])
    const Rv = await revoke({ root: w.RR, previous: w.G, through: r[3]! })
    const grantTwo = await grant({ root: w.RR, previous: Rv, delegate: w.Dc, expires: day(365) })
    await anchorAll(w.O, [Rv, grantTwo])
    const t4 = await signed(4, r[3]!, firstStep(w.Dc), w.Cy)
    const good = await w.hd(grantTwo, { expires: day(55) })
    // A revoke tip has no segment: delegateTop null is met, while a non-null delegateTop cannot be put on a walk.
    const rvNull = await w.hd(Rv, { delegateTop: null, expires: day(54) })
    expect(
      await check(w, { records: [w.G, Rv, grantTwo, dch], heads: [good, rvNull], release: t4, held: [r[3]!] }),
    ).toMatchObject({ status: 'verified' })
    const rvNonNull = await w.hd(Rv, { delegateTop: dch.id, expires: day(54) })
    expect(
      await check(w, { records: [w.G, Rv, grantTwo, dch], heads: [good, rvNonNull], release: t4, held: [r[3]!] }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('delegate', dch.id),
      need: [{ kind: 'head', root: w.RR }],
    })
  })

  it('matches a checkpoint to a cut only when both ID and sequence equal the cut', async () => {
    // Root cut at release 4 (r[4].id): a checkpoint with id = r[4].id and sequence = 5 is NOT the cut -> stale!
    const { w, r, Rv } = await closed(6)
    const badRootCp: ScopeCheckpoint = { id: r[4]!.id, sequence: 5, rotation: null, segment: w.G.id }
    const rootReset: ScopeCheckpoint = { id: r[4]!.id, sequence: 4, rotation: null, segment: w.G.id }
    expect(
      await check(w, { records: [w.G, Rv], release: r[4]!, checkpoint: badRootCp, held: r.slice(0, 5) }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(w.G.id, 4, r[4]!.id, 5, r[4]!.id, rootReset),
      reset: rootReset,
    })
    // Delegate cut at from = 4 (effectiveAfter = r[3].id, cutNumber = 3): checkpoint with id = r[3].id and sequence = 4 -> stale!
    const { w: w2, r: r2, h: h2 } = await opened(5)
    const { C } = await changed(w2, 4, r2[3]!.id)
    const badDelCp: ScopeCheckpoint = { id: r2[3]!.id, sequence: 4, rotation: null, segment: w2.G.id }
    const delReset: ScopeCheckpoint = { id: r2[3]!.id, sequence: 3, rotation: null, segment: w2.G.id }
    expect(
      await check(w2, {
        records: [w2.G, C],
        heads: [h2],
        release: r2[3]!,
        checkpoint: badDelCp,
        held: r2.slice(0, 4),
      }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleDelegateText(4, 4, r2[3]!.id, delReset),
      reset: delReset,
    })
  })

  it('refuses a fork reset whose held predecessor bytes are not the expected release with D-CUT text 3 and no reset', async () => {
    const { w, r } = await opened(5)
    // Honest chain has r[0] -> r[1] -> r[2] -> r[3]; create a rival release at 2 whose previous is held junk bytes,
    // and close the segment at a cut release 3 after that rival release 2!
    const junk = encodeRecord({ kind: 'junk-predecessor' })
    const junkId = await recordId('stmt1', junk)
    const bad2 = await signed(2, junkId, w.s1, w.Ann)
    const cut3 = await signed(3, bad2, w.s1, w.Ann)
    const Rv = await revoke({ root: w.RR, previous: w.G, through: cut3 })
    await anchorAll(w.O, [Rv])
    // Reader accepted r[2] (fork below cut3). Without junk held, fork reset names junkId (sequence 1).
    const resetNoBytes: ScopeCheckpoint = { id: junkId, sequence: 1, rotation: null, segment: w.G.id }
    expect(
      await check(w, {
        records: [w.G, Rv],
        release: cut3,
        checkpoint: cpOf(r[2]!, w.G.id),
        held: [cut3, bad2],
      }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(w.G.id, 3, cut3.id, 2, r[2]!.id, resetNoBytes),
      reset: resetNoBytes,
    })
    // When the reader HOLDS junk bytes for junkId (not a release of this place at sequence 1), D-CUT text 3, no reset!
    expect(
      await check(w, {
        records: [w.G, Rv, junk],
        release: cut3,
        checkpoint: cpOf(r[2]!, w.G.id),
        held: [cut3, bad2],
      }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(bad2.id, junkId, 1, SW, B),
    })
    // Also when held bytes are a real release of this place with a WRONG sequence number (e.g. r[0] at sequence 0 instead of 1):
    const w3 = await base()
    await w3.publish(3)
    const ws2 = await signed(2, w3.rels[0]!.id, w3.s1, w3.Ann)
    const ws3 = await signed(3, ws2, w3.s1, w3.Ann)
    const Rws = await revoke({ root: w3.RR, previous: w3.G, through: ws3 })
    await anchorAll(w3.O, [Rws])
    expect(
      await check(w3, {
        records: [w3.G, Rws],
        release: ws3,
        checkpoint: cpOf(w3.rels[2]!, w3.G.id),
        held: [ws3, ws2, w3.rels[0]!],
      }),
    ).toStrictEqual({
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(ws2.id, w3.rels[0]!.id, 1, SW, B),
    })
  })

  it('gives a conflict of a tip only for an approved record of the top version that the rules of a chain allow', async () => {
    const O = await person('O'),
      O2 = await person('O2'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([O, O2], 1, [H])
    const boot = await bootstrap(rf, [O, O2, H])
    const D = await policy([Ann], 1)
    const RR = rootRef(rf)
    const r = await releases(6, firstStep(D), Ann)
    const w = { boot } as unknown as World
    // The rules of a chain refuse the first record off the chain: never a conflict, also when follow names the
    // record that the chain holds at that position.
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(300) })
    const Rv = await revoke({ root: RR, previous: G, through: r[4]! })
    const Gafter = await grant({ root: RR, previous: Rv, delegate: D, expires: day(300) })
    const bad = await grant({ root: RR, previous: Rv, delegate: D, expires: day(301), through: r[4]! })
    await anchorAll(O, [G, Rv, Gafter])
    await anchorAll(O2, [bad])
    const good = await head({ root: RR, scopes: [headScope(Gafter)], expires: day(60), by: [H] })
    const hb = await head({ root: RR, scopes: [headScope(bad)], expires: day(59), by: [H] })
    const noFetch = (id: string, root: typeof RR) => ({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('record', id),
      need: [{ kind: 'head', root }],
    })
    expect(
      await check(w, {
        records: [G, Rv, Gafter, bad],
        logs: [O, O2, H, Ann],
        follow: [Gafter.id],
        heads: [good, hb],
        release: r[5]!,
      }),
    ).toStrictEqual(noFetch(bad.id, RR))
    // A first record off the chain of an older root version: a carried position has no rival. The owners of the
    // top approve it too, and follow names the record of the chain at that position.
    const P = await person('P')
    const Q = await person('Q')
    const pf = await rootPolicy([P, Q], 1, [H])
    const pboot = await bootstrap(pf, [P, Q, H])
    const PR = rootRef(pf)
    const Gp = await grant({ root: PR, previous: null, delegate: D, expires: day(300) })
    const Xp = await renewal({ live: Gp, previous: Gp, expires: day(310) })
    const Yp = await renewal({ live: Gp, previous: Gp, expires: day(311) })
    await anchorAll(P, [Gp, Xp])
    await anchorAll(Q, [Yp])
    const K = await person('K', 'ed25519')
    const ch = await rootChange({
      before: firstStep(pf),
      owners: [P, Q],
      threshold: 1,
      heads: [H, K],
      carry: [carry(Xp)],
    })
    await anchorAll(P, [ch])
    const pw = { boot: pboot } as unknown as World
    const top = await head({ root: PR, rootTop: ch.id, scopes: [headScope(Xp)], expires: day(60), by: [H] })
    const old = await head({ root: PR, rootTop: ch.id, scopes: [headScope(Yp)], expires: day(59), by: [H] })
    expect(
      await check(pw, {
        records: [Gp, Xp, Yp, ch],
        logs: [P, Q, H, Ann],
        follow: [Xp.id],
        heads: [top, old],
        release: r[0]!,
      }),
    ).toStrictEqual(noFetch(Yp.id, PR))
  })

  it('asks a newer head, never a key log, for a tip that the reader chose against or that breaks the rules of a chain', async () => {
    const O = await person('O'),
      O2 = await person('O2'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([O, O2], 1, [H])
    const boot = await bootstrap(rf, [O, O2, H])
    const D = await policy([Ann], 1)
    const RR = rootRef(rf)
    const s1 = firstStep(D)
    const r = await releases(6, s1, Ann)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(300) })
    const Rv = await revoke({ root: RR, previous: G, through: r[4]! })
    const Gafter = await grant({ root: RR, previous: Rv, delegate: D, expires: day(300) })
    const bad = await grant({ root: RR, previous: Rv, delegate: D, expires: day(301), through: r[4]! })
    const loose = await grant({ root: RR, previous: Rv, delegate: D, expires: day(302), through: r[4]! })
    await anchorAll(O, [G, Rv, Gafter])
    const before = O2.snap()
    await anchorAll(O2, [bad])
    const w = { boot } as unknown as World
    const view = { records: [G, Rv, Gafter, bad, loose], logs: [O, O2, H, Ann] }
    const good = await head({ root: RR, scopes: [headScope(Gafter)], expires: day(60), by: [H] })
    for (const tip of [bad, loose]) {
      const hb = await head({ root: RR, scopes: [headScope(tip)], expires: day(59), by: [H] })
      expect(await check(w, { ...view, heads: [good, hb], release: r[5]! })).toStrictEqual({
        status: 'cannot-verify',
        code: 'D-HEAD-NEED',
        reason: headNoFetchText('record', tip.id),
        need: [{ kind: 'head', root: RR }],
      })
    }
    // An owner with no item could approve the loose record, but it breaks the rules of a chain: no key log helps.
    const hl = await head({ root: RR, scopes: [headScope(loose)], expires: day(59), by: [H] })
    expect(
      await check(w, { records: [G, Rv, Gafter, loose], logs: [O, before, H, Ann], heads: [good, hl], release: r[5]! }),
    ).toStrictEqual({
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('record', loose.id),
      need: [{ kind: 'head', root: RR }],
    })
  })
})
