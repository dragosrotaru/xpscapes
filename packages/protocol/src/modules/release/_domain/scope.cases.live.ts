/**
 * Additional shared cases for live checks, head pooling/ranking/pruning, delegate walks and resets, release checks,
 * freshness/jump/fork rows, re-checks, closed history, and kept releases. Appended to `SCOPE_CASES` in
 * `scope.cases.ts`. Node only.
 */
import assert from 'node:assert/strict'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { testKey } from '../../identity/_domain/testing.ts'
import { encodeRecord, recordId } from './record.ts'
import type { OwnerPolicy, ReleaseSignature } from './release.ts'
import { change } from './rotation.testing.ts'
import {
  anchoredRootText,
  anchoredScopeText,
  boundsText,
  clockText,
  delegateHeadText,
  delegateWalkText,
  endedHeadText,
  expiredText,
  FORK_OLDER_TEXT,
  forkSameText,
  forkText,
  futureHeadText,
  HEAD_NAMESPACE,
  headKeylogText,
  headLogsText,
  headMissingText,
  headNoFetchText,
  headRootConflictText,
  jumpFarText,
  jumpMissingText,
  noHeadSignersText,
  noHeadText,
  notCoveredEndedText,
  RELEASE_FORM_TEXT,
  wrongLinkText,
  type HeadFile,
  type Need,
  type RootRef,
} from './scope.ts'
import {
  assertKept,
  bytesOf,
  cpOf,
  files,
  FRESH,
  NOW,
  reader,
  releaseOf,
  signed,
  verifiedAnswer,
  word,
  type ScopeCase,
} from './scope.cases.kit.ts'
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
  person,
  policy,
  REG,
  releases,
  renewal,
  revoke,
  ROOT,
  rootChange,
  rootPolicy,
  rootRef,
  stepOf,
  SW,
  type HeadRec,
  type Person,
  type ReleaseRec,
  type ScopeRec,
} from './scope.testing.ts'

async function headItem(h: HeadRec, signer: Person): Promise<ReleaseSignature> {
  const dev = signer.devices[0]!
  return { person: signer.id, key: dev.publicKey, signature: await dev.sign(h.file.bytes, HEAD_NAMESPACE) }
}

// ------------------------------------------------------------------ live checks: grant time and alarms

const grantTooFarAheadClock: ScopeCase<{ grantId: string }> = {
  name: 'A live grant ending more than 400 days after the reader clock gives D-CLOCK',
  about:
    'The live grant ends on day 450 while the reader time is day 30 (420 days ahead, over 400 days + 15 minutes). ' +
    'The live check returns cannot-verify with D-CLOCK and no need.',
  async build() {
    const w = await base({ life: 450 })
    const rel0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
      }),
      facts: { grantId: w.G.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CLOCK',
      reason: clockText(facts.grantId, NOW),
      need: [],
    })
  },
}

const grantExpired: ScopeCase<{ grantId: string; root: RootRef; end: string }> = {
  name: 'An expired live grant refuses a new acceptance with D-EXPIRED, typed expiry and a grant need',
  about:
    'The live grant ended on day 25 while the reader time is day 30. The answer is cannot-verify with D-EXPIRED, ' +
    'typed expiry naming the end date, and a grant need after the chain tip. Fetching a renewal ends it.',
  async build() {
    const w = await base({ life: 25 })
    const rel0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
      }),
      facts: { grantId: w.G.id, root: w.RR, end: day(25) },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-EXPIRED',
      reason: expiredText(SW, B, facts.end),
      need: [{ kind: 'grant', root: facts.root, project: SW, branch: B, after: facts.grantId }],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: facts.end,
        checkpoint: null,
      },
    })
  },
}

const alarmRootAnchored: ScopeCase<{ rotId: string }> = {
  name: 'A root alarm triggers D-ANCHORED when root owners approved an unheld next root change',
  about:
    'The root owner anchored the next root change in their key log, and the reader holds that log without the ' +
    'change bytes. The live check returns cannot-verify with D-ANCHORED and needs that record. Fetching it ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rot = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [rot])
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
      }),
      facts: { rotId: rot.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-ANCHORED',
      reason: anchoredRootText(facts.rotId),
      need: [{ kind: 'record', id: facts.rotId }],
    })
  },
}

const alarmScopeAnchored: ScopeCase<{ revId: string }> = {
  name: 'A scope alarm triggers D-ANCHORED when root owners approved an unheld next scope record',
  about:
    'The root owner anchored a revoke in the next scope slot, and the reader holds the owner log without the revoke ' +
    'bytes. The live check returns cannot-verify with D-ANCHORED and needs the revoke. Fetching it ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rev = await revoke({ root: w.RR, previous: w.G, through: rel0 })
    await anchorAll(w.O, [rev])
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
      }),
      facts: { revId: rev.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-ANCHORED',
      reason: anchoredScopeText(SW, B, facts.revId),
      need: [{ kind: 'record', id: facts.revId }],
    })
  },
}

// ------------------------------------------------------------------ live checks: D-NO-HEAD variants

const noHeadEndedCandidate: ScopeCase<{ root: RootRef; end: string }> = {
  name: 'An ended covering head gives D-NO-HEAD with expiredAt set to the latest end',
  about:
    'The reader holds two expired covering heads (days 20 and 28) and no fresh head at day 30. The answer is ' +
    'cannot-verify with D-NO-HEAD text 2, expiry.expiredAt set to day 28, and a head need. Fetching a fresh head ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const oldOne = await w.hd(w.G, { expires: day(20) })
    const oldTwo = await w.hd(w.G, { expires: day(28) })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([oldOne, oldTwo]),
        release: releaseOf(rel0),
      }),
      facts: { root: w.RR, end: day(28) },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: endedHeadText(SW, B, facts.end),
      need: [{ kind: 'head', root: facts.root }],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: facts.end,
        checkpoint: null,
      },
    })
  },
}

const noHeadFutureClock: ScopeCase<{ root: RootRef }> = {
  name: 'A counted head ending more than 30 days ahead with no ended candidate gives D-NO-HEAD future clock',
  about:
    'The only head ends on day 65 while the reader clock is day 30 (more than 30 days + 15 minutes ahead). The ' +
    'answer is cannot-verify with D-NO-HEAD text 3 and a head need.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const far = await w.hd(w.G, { expires: day(65) })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([far]),
        release: releaseOf(rel0),
      }),
      facts: { root: w.RR },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: futureHeadText(NOW),
      need: [{ kind: 'head', root: facts.root }],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: null,
        checkpoint: null,
      },
    })
  },
}

const noHeadSignersOnTop: ScopeCase<{ root: RootRef; rotId: string }> = {
  name: 'A root top step naming no head signers gives D-NO-HEAD with no need',
  about:
    'The root owners rotated to a step without headSigners. No head can count, so the check answers cannot-verify ' +
    'with D-NO-HEAD text 4 and an empty need list.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rot = await change({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      from: 0,
      project: ROOT,
      branch: B,
      carryDelegations: [carry(w.G)],
    })
    await anchorAll(w.O, [rot])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rot.bytes],
        heads: [],
        release: releaseOf(rel0),
      }),
      facts: { root: w.RR, rotId: rot.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: noHeadSignersText(facts.rotId),
      need: [],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: null,
        checkpoint: null,
      },
    })
  },
}

const shortHeadMissingLogGoodItem: ScopeCase<{ root: RootRef; missingPerson: string }> = {
  name: 'A short head with a valid signature from a head signer whose log is missing asks for that key log',
  about:
    'A root change adds a second head signer at threshold 2, and the reader lacks that new head signer key log. ' +
    'Because the second signer item has a good signature under its key, the check returns D-NO-HEAD needing a head ' +
    'and that key log. Fetching the missing key log ends it.',
  async build() {
    const owner = await person('MissLogO')
    const signerOne = await person('MissLogH1', 'ed25519')
    const signerTwo = await person('MissLogH2', 'ed25519')
    const ann = await person('MissLogAnn')
    const first = await rootPolicy([owner], 1, [signerOne], 1)
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, signerOne])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    await anchorAll(owner, [opener])
    const rot = await rootChange({
      before: firstStep(first),
      owners: [owner],
      threshold: 1,
      heads: [signerOne, signerTwo],
      headThreshold: 2,
      carry: [carry(opener)],
    })
    await anchorAll(owner, [rot])
    const [rel0] = await releases(1, firstStep(del), ann)
    const hd = await head({
      root: ref,
      rootTop: rot.id,
      scopes: [headScope(opener)],
      expires: FRESH,
      by: [signerOne, signerTwo],
    })
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), signerOne.snap(), ann.snap()],
        records: [opener.bytes, rot.bytes],
        heads: files([hd]),
        release: releaseOf(rel0!),
      }),
      facts: { root: ref, missingPerson: signerTwo.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: headLogsText(SW, B, [facts.missingPerson]),
      need: [
        { kind: 'head', root: facts.root },
        { kind: 'keylog', person: facts.missingPerson },
      ],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: null,
        checkpoint: null,
      },
    })
  },
}

const shortHeadMissingLogBadItem: ScopeCase<{ root: RootRef }> = {
  name: 'A short head with a bad signature from a head signer whose log is missing does not ask for that key log',
  about:
    'The same 2-of-2 head signer setup without the second key log, except the second signer item holds a forged ' +
    'signature. A bad signature never creates a keylog need, so the check answers D-NO-HEAD text 1 needing only a head.',
  async build() {
    const owner = await person('BadLogO')
    const signerOne = await person('BadLogH1', 'ed25519')
    const signerTwo = await person('BadLogH2', 'ed25519')
    const ann = await person('BadLogAnn')
    const first = await rootPolicy([owner], 1, [signerOne, signerTwo], 2)
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, signerOne, signerTwo])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    await anchorAll(owner, [opener])
    const [rel0] = await releases(1, firstStep(del), ann)
    const hd = await head({
      root: ref,
      scopes: [headScope(opener)],
      expires: FRESH,
      by: [signerOne],
      signers: [signerOne, signerTwo],
    })
    const forged: ReleaseSignature = {
      person: signerTwo.id,
      key: signerTwo.devices[0]!.publicKey,
      signature: hd.file.signatures[0]!.signature,
    }
    const file: HeadFile = { bytes: hd.file.bytes, signatures: [...hd.file.signatures, forged] }
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), signerOne.snap(), ann.snap()],
        records: [opener.bytes],
        heads: [file],
        release: releaseOf(rel0!),
      }),
      facts: { root: ref },
    }
  },
  expect({ check }, { facts }) {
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
        checkpoint: null,
      },
    })
  },
}

const noHeadDelegateOwnerOnly: ScopeCase<{ root: RootRef; head: HeadRec }> = {
  name: 'A head signed only by an allowed owner of the delegate is kept by the holder but does not cover the scope',
  about:
    'The head signer is also listed in the delegate allowedOwners of the grant. The head counts and is kept in ' +
    'keptHeads, but for this scope its signer is excluded from coverage, returning D-NO-HEAD text 6.',
  async build() {
    const owner = await person('DelHeadO')
    const shared = await person('DelHeadS', 'ed25519')
    const ann = await person('DelHeadAnn')
    const first = await rootPolicy([owner], 1, [shared])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, shared])
    const del = await policy([ann], 1)
    const opener = await grant({
      root: ref,
      previous: null,
      delegate: del,
      rotation: bounds([ann, shared]),
      expires: day(365),
    })
    await anchorAll(owner, [opener])
    const [rel0] = await releases(1, firstStep(del), ann)
    const hd = await head({ root: ref, scopes: [headScope(opener)], expires: FRESH, by: [shared] })
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), shared.snap(), ann.snap()],
        records: [opener.bytes],
        heads: files([hd]),
        release: releaseOf(rel0!),
      }),
      facts: { root: ref, head: hd },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [{ id: facts.head.id, signatures: facts.head.file.signatures }])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NO-HEAD',
      reason: delegateHeadText(SW, B),
      need: [{ kind: 'head', root: facts.root }],
      expiry: {
        role: 'software',
        project: SW,
        branch: B,
        root: facts.root,
        expiredAt: null,
        checkpoint: null,
      },
    })
  },
}

// ------------------------------------------------------------------ live checks: head needs, revoke tips, raw delegate conflict

const headTipShortKeylog: ScopeCase<{ renewId: string; ownerId: string }> = {
  name: 'A covering head over a held unapproved renewal asks for a newer root owner key log',
  about:
    'The reader holds the renewal named by a newer head, but holds an old root owner log from before the renewal ' +
    'was anchored. The check returns D-HEAD-NEED text 2 for the record and needs the owner key log. Fetching it ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const before = w.O.snap()
    const ren = await renewal({ live: w.G, previous: w.G, expires: day(380) })
    await anchorAll(w.O, [ren])
    const over = await w.hd(ren, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [before, w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, ren.bytes],
        heads: files([over]),
        release: releaseOf(rel0),
      }),
      facts: { renewId: ren.id, ownerId: w.O.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headKeylogText('record', facts.renewId, [facts.ownerId]),
      need: [{ kind: 'keylog', person: facts.ownerId }],
    })
  },
}

const headDelegateShortKeylog: ScopeCase<{ dchId: string; persons: string[]; need: Need[] }> = {
  name: 'A covering head over a held unapproved delegate change asks for newer delegate owner key logs',
  about:
    'The reader holds a delegate change named by a covering head, but holds old key logs of Ann and Bea from before ' +
    'it was anchored. The check returns D-HEAD-NEED text 2 for the delegate and needs their key logs. Fetching them ends it.',
  async build() {
    const w = await base()
    await w.publish(2)
    const annBefore = w.Ann.snap()
    const beaBefore = w.Bea.snap()
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 2, afterId: w.rels[1]!.id })
    await anchorAll(w.Ann, [dch])
    const over = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), annBefore, beaBefore],
        records: [w.G.bytes, dch.bytes],
        heads: files([over]),
        release: releaseOf(w.rels[0]!),
      }),
      facts: {
        dchId: dch.id,
        persons: [w.Ann.id, w.Bea.id].toSorted(compareUtf8),
        need: [
          { kind: 'keylog' as const, person: w.Ann.id, after: w.Ann.id },
          { kind: 'keylog' as const, person: w.Bea.id, after: w.Bea.id },
        ].toSorted((a, b) => compareUtf8(a.person, b.person)),
      },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headKeylogText('delegate', facts.dchId, facts.persons),
      need: facts.need,
    })
  },
}

const headTipPathOver64BeforeMissing: ScopeCase<{ tipId: string; root: RootRef }> = {
  name: 'A head tip off the chain with 64 held records hits the 64-step limit before looking up a missing previous ID',
  about:
    'A covering head names a tip leading back through 64 held off-chain renewals to an unheld ID. The 64-step limit ' +
    'runs before the lookup, returning D-HEAD-NEED text 3 needing a newer head rather than the unheld ID.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const unheld = word('unheld 65th record before limit')
    const chain64: ScopeRec[] = []
    for (let i = 0; i < 64; i++)
      chain64.push(await renewal({ live: w.G, previous: chain64.at(-1) ?? unheld, expires: day(400 + i) }))
    const good = await w.hd(w.G, { expires: FRESH })
    const longHead = await w.hd(chain64[63]!, { expires: day(43) })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, ...bytesOf(chain64)],
        heads: files([good, longHead]),
        release: releaseOf(rel0),
      }),
      facts: { tipId: chain64[63]!.id, root: w.RR },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('record', facts.tipId),
      need: [{ kind: 'head', root: facts.root }],
    })
  },
}

const headRevokeTipCurrentWithNull: ScopeCase<{
  revHead: HeadRec
  oldHead: HeadRec
  cutId: string
}> = {
  name: 'A head over a revoke tip with delegateTop null ranks current even after the closed delegate rotates',
  about:
    'A revoke closes the segment of G while the closed delegate rotates owners. A revoke tip has no segment and ' +
    'expects delegateTop null, so the head over the revoke with delegateTop null ranks current ahead of a longer-lived ' +
    'stale head over G.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 2, afterId: r[1]!.id })
    await anchorAll(w.Ann, [dch])
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[3]! })
    await anchorAll(w.O, [rev])
    const oldHead = await w.hd(w.G, { delegateTop: dch.id, expires: day(55) })
    const oldHeadTwo = await w.hd(w.G, { delegateTop: dch.id, expires: day(54) })
    const revHead = await w.hd(rev, { delegateTop: null, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, dch.bytes, rev.bytes],
        heads: files([oldHead, oldHeadTwo, revHead]),
        release: releaseOf(r[4]!),
      }),
      facts: { revHead, oldHead, cutId: r[3]!.id },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [
      { id: facts.revHead.id, signatures: facts.revHead.file.signatures },
      { id: facts.oldHead.id, signatures: facts.oldHead.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-NOT-COVERED',
      reason: notCoveredEndedText(SW, B, 3, facts.cutId),
    })
  },
}

const headRevokeTipNonNullUnmet: ScopeCase<{
  dchId: string
  root: RootRef
  badHead: HeadRec
  goodHead: HeadRec
}> = {
  name: 'A covering head over a revoke tip with a non-null delegateTop ranks unmet and asks for a newer head',
  about:
    'A revoke closes G and a second grant opens a new segment. A covering head names the revoke tip with a non-null ' +
    'delegateTop. Because a revoke tip has no segment, that head ranks unmet and gives D-HEAD-NEED text 3.',
  async build() {
    const w = await base()
    await w.publish(4)
    const r = w.rels
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 2, afterId: r[1]!.id })
    await anchorAll(w.Ann, [dch])
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[2]! })
    const nextGrant = await grant({ root: w.RR, previous: rev, delegate: w.Dc, expires: day(365) })
    await anchorAll(w.O, [rev, nextGrant])
    const rel3 = await signed(3, r[2]!, firstStep(w.Dc), w.Cy)
    const goodHead = await w.hd(nextGrant, { expires: day(50) })
    const badHead = await w.hd(rev, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, dch.bytes, rev.bytes, nextGrant.bytes],
        heads: files([goodHead, badHead]),
        release: releaseOf(rel3),
        held: [r[2]!.bytes],
      }),
      facts: { dchId: dch.id, root: w.RR, badHead, goodHead },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [
      { id: facts.badHead.id, signatures: facts.badHead.file.signatures },
      { id: facts.goodHead.id, signatures: facts.goodHead.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headNoFetchText('delegate', facts.dchId),
      need: [{ kind: 'head', root: facts.root }],
    })
  },
}

const headRawDelegateConflict: ScopeCase<{ ids: string[]; hd: HeadRec }> = {
  name: 'A head whose raw delegate walk is in conflict ranks unmet at the holder and lets the delegate row answer',
  about:
    'Two owners of the delegate each approved a rival change. At the holder, the head over G with a non-null ' +
    'delegateTop ranks unmet. In the last live row, delegateTop is judged only when the raw delegate walk is valid, ' +
    'so that part is met and the delegate walk row answers the conflict with D-RELEASE.',
  async build() {
    const w = await base()
    await w.publish(4)
    const r = w.rels
    const chOne = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    const chTwo = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [chOne])
    await anchorAll(w.Bea, [chTwo])
    const hd = await w.hd(w.G, { delegateTop: chOne.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, chOne.bytes, chTwo.bytes],
        heads: files([hd]),
        release: releaseOf(r[1]!),
      }),
      facts: { ids: [chOne.id, chTwo.id].toSorted(compareUtf8), hd },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [{ id: facts.hd.id, signatures: facts.hd.file.signatures }])
    assert.equal(check.status, 'conflict')
    assert.equal(check.code, 'D-RELEASE')
    assert.ok(check.reason.startsWith('The delegate: '))
    assert.deepStrictEqual(check.ids, facts.ids)
  },
}

// ------------------------------------------------------------------ head pooling, ordering, conflicts and pruning

const headTwoCopiesPartialSigners: ScopeCase<{
  headId: string
  keptSigs: ReleaseSignature[]
  grantId: string
  rel0: ReleaseRec
  del: OwnerPolicy
}> = {
  name: 'Two copies of one head that each hold part of a 2-of-2 signer set pool together and verify the release',
  about:
    'Copy one holds only the first head signer signature and copy two holds only the second. Pooling merges both ' +
    'distinct items into one kept head that reaches threshold 2 and verifies the release.',
  async build() {
    const owner = await person('PoolO')
    const signerOne = await person('PoolH1', 'ed25519')
    const signerTwo = await person('PoolH2', 'ed25519')
    const ann = await person('PoolAnn')
    const first = await rootPolicy([owner], 1, [signerOne, signerTwo], 2)
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, signerOne, signerTwo])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    await anchorAll(owner, [opener])
    const [rel0] = await releases(1, firstStep(del), ann)
    const full = await head({ root: ref, scopes: [headScope(opener)], expires: FRESH, by: [signerOne, signerTwo] })
    const itemOne = await headItem(full, signerOne)
    const itemTwo = await headItem(full, signerTwo)
    const copyOne: HeadFile = { bytes: full.file.bytes, signatures: [itemOne] }
    const copyTwo: HeadFile = { bytes: full.file.bytes, signatures: [itemTwo] }
    const keptSigs = [itemOne, itemTwo].toSorted((a, b) => compareUtf8(a.person, b.person))
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), signerOne.snap(), signerTwo.snap(), ann.snap()],
        records: [opener.bytes],
        heads: [copyOne, copyTwo],
        release: releaseOf(rel0!),
      }),
      facts: { headId: full.id, keptSigs, grantId: opener.id, rel0: rel0!, del },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [{ id: facts.headId, signatures: facts.keptSigs }])
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel0,
        segment: facts.grantId,
        usableUntil: FRESH,
        policy: facts.del,
      }),
    )
  },
}

const oldHeadUnknownTipsStale: ScopeCase<{
  current: HeadRec
  oldLater: HeadRec
  grantId: string
  rel0: ReleaseRec
  del: OwnerPolicy
}> = {
  name: 'An old head under a past root step with unknown tips ranks stale and does not displace the current head',
  about:
    'The root rotated to version 2. Two old heads name rootTop null with unknown tips and longer lifetimes than the ' +
    'current head over version 2. Because rootTop is below the top, those old heads are stale at once and keep the ' +
    'current head first; the release is verified.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rot = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [rot])
    const current = await w.hd(w.G, { rootTop: rot.id, expires: FRESH })
    const oldOne = await head({
      root: w.RR,
      rootTop: null,
      scopes: [{ project: SW, branch: B, tip: word('old unknown tip one'), delegateTop: null }],
      expires: day(52),
      by: [w.H],
    })
    const oldTwo = await head({
      root: w.RR,
      rootTop: null,
      scopes: [{ project: SW, branch: B, tip: word('old unknown tip two'), delegateTop: null }],
      expires: day(55),
      by: [w.H],
    })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rot.bytes],
        heads: files([oldOne, oldTwo, current]),
        release: releaseOf(rel0),
      }),
      facts: { current, oldLater: oldTwo, grantId: w.G.id, rel0, del: w.D },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [
      { id: facts.current.id, signatures: facts.current.file.signatures },
      { id: facts.oldLater.id, signatures: facts.oldLater.file.signatures },
    ])
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel0,
        segment: facts.grantId,
        usableUntil: day(55),
        policy: facts.del,
      }),
    )
  },
}

async function twoUnmetHeadsWorld(reversed: boolean) {
  const w = await base()
  const rel0 = await w.publish(1)
  const tipOne = word('unmet tip alpha')
  const tipTwo = word('unmet tip beta')
  const good = await w.hd(w.G, { expires: FRESH })
  const headOne = await head({
    root: w.RR,
    scopes: [{ project: SW, branch: B, tip: tipOne, delegateTop: null }],
    expires: day(48),
    by: [w.H],
  })
  const headTwo = await head({
    root: w.RR,
    scopes: [{ project: SW, branch: B, tip: tipTwo, delegateTop: null }],
    expires: day(49),
    by: [w.H],
  })
  const byId = [
    { head: headOne, tip: tipOne },
    { head: headTwo, tip: tipTwo },
  ].toSorted((a, b) => compareUtf8(a.head.id, b.head.id))
  const list = reversed ? [headTwo, headOne, good] : [good, headOne, headTwo]
  const need: Need[] = [tipOne, tipTwo].toSorted(compareUtf8).map((id) => ({ kind: 'record', id }))
  return {
    ...reader({
      pin: w.boot.bytes,
      logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
      records: [w.G.bytes],
      heads: files(list),
      release: releaseOf(rel0),
    }),
    facts: { headTwo, headOne, firstTip: byId[0]!.tip, need },
  }
}

const twoUnmetHeadsOrderA: ScopeCase<Awaited<ReturnType<typeof twoUnmetHeadsWorld>>['facts']> = {
  name: 'Two unmet heads in ascending order give the text of the smaller head ID and the union of both needs',
  about:
    'The reader holds two unmet covering heads over missing tips in order A. The answer uses the text of the smaller ' +
    'head ID and the sorted union of both needs, identical to the reversed input order.',
  build: () => twoUnmetHeadsWorld(false),
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [
      { id: facts.headTwo.id, signatures: facts.headTwo.file.signatures },
      { id: facts.headOne.id, signatures: facts.headOne.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('record', facts.firstTip),
      need: facts.need,
    })
  },
}

const twoUnmetHeadsOrderB: ScopeCase<Awaited<ReturnType<typeof twoUnmetHeadsWorld>>['facts']> = {
  name: 'Two unmet heads in reversed order give the same kept heads, reason and union of needs',
  about:
    'The same two unmet heads passed in reversed order produce byte-identical keptHeads and the exact same D-HEAD-NEED ' +
    'reason and need list.',
  build: () => twoUnmetHeadsWorld(true),
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(keptHeads, [
      { id: facts.headTwo.id, signatures: facts.headTwo.file.signatures },
      { id: facts.headOne.id, signatures: facts.headOne.file.signatures },
    ])
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: headMissingText('record', facts.firstTip),
      need: facts.need,
    })
  },
}

const headRootNeedBeforeScopeNeed: ScopeCase<{ rootId: string; tipId: string; firstReason: string }> = {
  name: 'A head with a root need beside a head with a scope need lists the root need first',
  about:
    'One counted head names an unheld root change and another names an unheld scope tip whose ID sorts before the ' +
    'root change ID. The union puts root needs before scope needs.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rootId = word('root-need-id-0')
    let tipId = word('scope-need-id-0')
    for (let i = 1; compareUtf8(tipId, rootId) >= 0; i++) tipId = word(`scope-need-id-${i}`)
    const good = await w.hd(w.G, { expires: FRESH })
    const headRoot = await w.hd(w.G, { rootTop: rootId, expires: day(48) })
    const headTip = await head({
      root: w.RR,
      scopes: [{ project: SW, branch: B, tip: tipId, delegateTop: null }],
      expires: day(47),
      by: [w.H],
    })
    const firstReason =
      compareUtf8(headRoot.id, headTip.id) < 0 ? headMissingText('root', rootId) : headMissingText('record', tipId)
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([good, headTip, headRoot]),
        release: releaseOf(rel0),
      }),
      facts: { rootId, tipId, firstReason },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-HEAD-NEED',
      reason: facts.firstReason,
      need: [
        { kind: 'record', id: facts.rootId },
        { kind: 'record', id: facts.tipId },
      ],
    })
  },
}

const headConflictInSecondHeadById: ScopeCase<{ rotId: string; rivalId: string }> = {
  name: 'A root conflict in the second head by ID takes precedence over an unmet first head',
  about:
    'The first counted head by ID names an unheld root change (unmet), while the second names a held rival root ' +
    'change of the reader top version (conflict). Conflicts take precedence over needs, giving D-ROOT text 2.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rot = await rootChange({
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
    await anchorAll(w.O, [rot])
    const good = await w.hd(w.G, { rootTop: rot.id, expires: FRESH })
    const theirs = await w.hd(w.G, { rootTop: rival.id, expires: day(45) })
    let unmetHead = await w.hd(w.G, { rootTop: word('smaller-unmet-0'), expires: day(46) })
    for (let i = 1; compareUtf8(unmetHead.id, theirs.id) >= 0; i++)
      unmetHead = await w.hd(w.G, { rootTop: word(`smaller-unmet-${i}`), expires: day(46) })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rot.bytes, rival.bytes],
        heads: files([unmetHead, good, theirs]),
        release: releaseOf(rel0),
      }),
      facts: { rotId: rot.id, rivalId: rival.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'conflict',
      code: 'D-ROOT',
      reason: headRootConflictText(facts.rivalId, facts.rotId),
      ids: [facts.rotId, facts.rivalId].toSorted(compareUtf8),
    })
  },
}

const headPruneMoreThanTwoPerSet: ScopeCase<{
  kept: HeadRec[]
  grantId: string
  rel0: ReleaseRec
  del: OwnerPolicy
}> = {
  name: 'More than two heads for one signer set keep only the two with the latest end dates',
  about:
    'Three current heads from the same signer set end on days 44, 52 and 48. The holder keeps at most two per signer ' +
    'set: day 52 first, then day 48.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const early = await w.hd(w.G, { expires: FRESH })
    const late = await w.hd(w.G, { expires: day(52) })
    const mid = await w.hd(w.G, { expires: day(48) })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([early, late, mid]),
        release: releaseOf(rel0),
      }),
      facts: { kept: [late, mid], grantId: w.G.id, rel0, del: w.D },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    await assertKept(
      keptHeads,
      facts.kept.map((h) => ({ id: h.id, signatures: h.file.signatures })),
    )
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel0,
        segment: facts.grantId,
        usableUntil: day(52),
        policy: facts.del,
      }),
    )
  },
}

const headPruneMoreThanSixteenSets: ScopeCase<{
  keptIds: string[]
  latestEnd: string
  grantId: string
  rel0: ReleaseRec
  del: OwnerPolicy
}> = {
  name: 'More than sixteen distinct signer sets for one root keep only sixteen heads ordered by latest end',
  about:
    'Seventeen non-empty subsets of five head signers each sign a current head with increasing end dates. The holder ' +
    'keeps sixteen heads (dropping the earliest set) in descending order of expires.',
  async build() {
    const owner = await person('Set17O')
    const ann = await person('Set17Ann')
    const signers: Person[] = []
    for (let i = 0; i < 5; i++) signers.push(await person(`Set17H${i}`, 'ed25519'))
    const first = await rootPolicy([owner], 1, signers, 1)
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, ...signers])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    await anchorAll(owner, [opener])
    const [rel0] = await releases(1, firstStep(del), ann)
    const allHeads: HeadRec[] = []
    for (let mask = 1; allHeads.length < 17; mask++) {
      const by = signers.filter((_, i) => (mask & (1 << i)) !== 0)
      allHeads.push(
        await head({
          root: ref,
          scopes: [headScope(opener)],
          expires: day(40 + allHeads.length * 0.5),
          by,
        }),
      )
    }
    const keptIds = allHeads
      .toReversed()
      .slice(0, 16)
      .map((h) => h.id)
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), ann.snap(), ...signers.map((s) => s.snap())],
        records: [opener.bytes],
        heads: files(allHeads),
        release: releaseOf(rel0!),
      }),
      facts: { keptIds, latestEnd: day(40 + 16 * 0.5), grantId: opener.id, rel0: rel0!, del },
    }
  },
  async expect({ keptHeads, check }, { facts }) {
    const gotIds = await Promise.all(keptHeads.map((f) => recordId('stmt1', f.bytes)))
    assert.deepStrictEqual(gotIds, facts.keptIds)
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel0,
        segment: facts.grantId,
        usableUntil: facts.latestEnd,
        policy: facts.del,
      }),
    )
  },
}

// ------------------------------------------------------------------ delegate walk resets and bounds

const delegateFollowDropsCheckpointResetSet: ScopeCase<{ grantId: string; r2Id: string }> = {
  name: 'Follow dropping the delegate change of the checkpoint carries the delegate reset with segment added',
  about:
    'Two rival delegate changes start at release 3 after release 2. The reader accepted release 3 under the first ' +
    'change and now follows the second. The check answers cannot-verify with D-RELEASE and a reset to release 2 ' +
    'carrying the segment opener.',
  async build() {
    const w = await base()
    await w.publish(4)
    const r = w.rels
    const chOne = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: r[2]!.id })
    const chTwo = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [chOne])
    await anchorAll(w.Bea, [chTwo])
    const fresh = await w.hd(w.G, { delegateTop: chTwo.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, chOne.bytes, chTwo.bytes],
        heads: files([fresh]),
        follow: [chTwo.id],
        release: releaseOf(r[1]!),
        checkpoint: cpOf(r[3]!, w.G.id, chOne.id),
      }),
      facts: { grantId: w.G.id, r2Id: r[2]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.equal(check.status, 'cannot-verify')
    assert.equal(check.code, 'D-RELEASE')
    assert.ok(check.reason.startsWith('The delegate: '))
    assert.deepStrictEqual(check.need, [])
    assert.deepStrictEqual(check.reset, { id: facts.r2Id, sequence: 2, rotation: null, segment: facts.grantId })
  },
}

const delegateFollowDropsCheckpointResetNull: ScopeCase<null> = {
  name: 'Follow dropping a delegate change from release zero carries an explicit null reset',
  about:
    'Two rival delegate changes start at release 0 (effectiveAfter null). The reader accepted release 0 under the ' +
    'first change and now follows the second. The check answers cannot-verify with D-RELEASE and reset null.',
  async build() {
    const w = await base()
    await w.publish(2)
    const r = w.rels
    const chOne = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 0, afterId: null })
    const chTwo = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 0, afterId: null })
    await anchorAll(w.Ann, [chOne])
    await anchorAll(w.Bea, [chTwo])
    const fresh = await w.hd(w.G, { delegateTop: chTwo.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, chOne.bytes, chTwo.bytes],
        heads: files([fresh]),
        follow: [chTwo.id],
        release: releaseOf(r[1]!),
        checkpoint: cpOf(r[0]!, w.G.id, chOne.id),
      }),
      facts: null,
    }
  },
  expect({ check }) {
    assert.equal(check.status, 'cannot-verify')
    assert.equal(check.code, 'D-RELEASE')
    assert.ok(check.reason.startsWith('The delegate: '))
    assert.deepStrictEqual(check.need, [])
    assert.equal('reset' in check, true)
    assert.equal(check.reset, null)
  },
}

const delegateCheckpointMissingResetAbsent: ScopeCase<{ missingId: string }> = {
  name: 'An unheld delegate change named by the checkpoint needs that record with no reset key',
  about:
    'The checkpoint names a delegate rotation that the reader does not hold. The delegate walk returns cannot-verify ' +
    'with a record need and no reset key. Fetching that delegate change ends it.',
  async build() {
    const w = await base()
    await w.publish(2)
    const r = w.rels
    const missingId = word('unheld delegate checkpoint rotation')
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(r[1]!),
        checkpoint: cpOf(r[0]!, w.G.id, missingId),
      }),
      facts: { missingId },
    }
  },
  expect({ check }, { facts }) {
    assert.equal(check.status, 'cannot-verify')
    assert.equal(check.code, 'D-RELEASE')
    assert.equal(
      check.reason,
      delegateWalkText(
        'The change of owners of the last accepted release is not on the chain that you hold. Give the changes of ' +
          'owners from the first policy.',
      ),
    )
    assert.deepStrictEqual(check.need, [{ kind: 'record', id: facts.missingId }])
    assert.equal('reset' in check, false)
  },
}

const delegateOutOfBounds: ScopeCase<{ chId: string; grantId: string }> = {
  name: 'A release at or after a delegate change outside the grant bounds is refused with D-BOUNDS',
  about:
    'The grant bounds allow only Ann and Bea, but the delegate rotated to include Cy from release 3. Checking ' +
    'release 3 returns invalid D-BOUNDS naming the offending change and the grant opener.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const dch = await delegateChange({ before: w.s1, owners: [w.Cy], threshold: 1, from: 3, afterId: r[2]!.id })
    await anchorAll(w.Ann, [dch])
    const rel3 = await signed(3, r[2]!, await stepOf(dch), w.Cy)
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(rel3),
        held: bytesOf(r),
      }),
      facts: { chId: dch.id, grantId: w.G.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-BOUNDS',
      reason: boundsText(facts.chId, facts.grantId),
    })
  },
}

// ------------------------------------------------------------------ release check, jump and fork rows

const releaseBadForm: ScopeCase<null> = {
  name: 'Bytes that are not a release record are refused with D-RELEASE and the plain release form text',
  about:
    'The release record bytes are canonical csexp1 junk without release fields. The check refuses it with invalid ' +
    'D-RELEASE and the plain reader form text.',
  async build() {
    const w = await base()
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: { record: encodeRecord({ kind: 'not-a-release' }), signatures: [] },
      }),
      facts: null,
    }
  },
  expect({ check }) {
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-RELEASE', reason: RELEASE_FORM_TEXT })
  },
}

const releaseMissingSignerLogAddsKeylogNeed: ScopeCase<{ annId: string }> = {
  name: 'A release signed by a delegate owner whose key log is missing adds a keylog need to D-RELEASE',
  about:
    'The reader holds the root and head logs but lacks Ann key log. The plain release check answers cannot-verify, ' +
    'and the scoped reader appends the keylog need for Ann. Fetching Ann key log ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
      }),
      facts: { annId: w.Ann.id },
    }
  },
  expect({ check }, { facts }) {
    assert.equal(check.status, 'cannot-verify')
    assert.equal(check.code, 'D-RELEASE')
    assert.deepStrictEqual(check.need, [{ kind: 'keylog', person: facts.annId }])
  },
}

const jumpMissingRelease: ScopeCase<{ missId: string }> = {
  name: 'A release ahead of the checkpoint with an unheld release between them asks for the missing release',
  about:
    'The reader accepted release 0 and checks release 2 without holding release 1. The freshness walk asks for ' +
    'release 1 with D-JUMP text 1. Fetching release 1 ends it.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(r[2]!),
        checkpoint: cpOf(r[0]!, w.G.id),
      }),
      facts: { missId: r[1]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-JUMP',
      reason: jumpMissingText(0, 2),
      need: [{ kind: 'record', id: facts.missId }],
    })
  },
}

const jumpMoreThan1024: ScopeCase<null> = {
  name: 'A release more than 1,024 releases after the checkpoint cannot be verified with D-JUMP and no need',
  about:
    'The reader accepted release 0 and checks release 1,025 (distance 1,025 > 1,024). The distance check runs before ' +
    'walking and returns cannot-verify with D-JUMP text 2 and no need.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const far1025 = await signed(1025, word('release 1024'), w.s1, w.Ann)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(far1025),
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: null,
    }
  },
  expect({ check }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-JUMP',
      reason: jumpFarText(1025, 0),
      need: [],
    })
  },
}

const forkDoesNotFollowCheckpoint: ScopeCase<{ cpId: string }> = {
  name: 'A later release on a rival chain that does not reach the checkpoint is refused as a fork',
  about:
    'The reader accepted release 0, and checks release 2 built on a rival release 1 whose previous is a rival ' +
    'release 0. The freshness walk reaches another ID at sequence 0 and returns invalid D-FORK text 1.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rival0 = await signed(0, null, w.s1, w.Bea)
    const rival1 = await signed(1, rival0, w.s1, w.Bea)
    const rival2 = await signed(2, rival1, w.s1, w.Bea)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rival2),
        held: [rival1.bytes, rival0.bytes],
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: { cpId: rel0.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-FORK', reason: forkText(facts.cpId) })
  },
}

const forkOlderThanCheckpoint: ScopeCase<null> = {
  name: 'A release with a lower sequence number than the checkpoint is refused as older than accepted',
  about: 'The reader accepted release 2 and checks release 1. The freshness row refuses it with D-FORK text 2.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(r[1]!),
        checkpoint: cpOf(r[2]!, w.G.id),
      }),
      facts: null,
    }
  },
  expect({ check }) {
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-FORK', reason: FORK_OLDER_TEXT })
  },
}

const forkSameSequenceNumber: ScopeCase<null> = {
  name: 'Another release with the same sequence number as the checkpoint is refused as a fork at that number',
  about:
    'The reader accepted release 1 by Ann and checks a rival release 1 by Bea. Two releases with one number give ' +
    'invalid D-FORK text 3.',
  async build() {
    const w = await base()
    await w.publish(2)
    const r = w.rels
    const rival1 = await signed(1, r[0]!, w.s1, w.Bea)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rival1),
        held: [r[0]!.bytes],
        checkpoint: cpOf(r[1]!, w.G.id),
      }),
      facts: null,
    }
  },
  expect({ check }) {
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-FORK', reason: forkSameText(1) })
  },
}

const forkWrongLinkFreshnessWalk: ScopeCase<{ rel2Id: string; badId: string }> = {
  name: 'A wrong link on the freshness walk is refused with D-FORK and no need or reset',
  about:
    'The reader accepted release 0 and checks release 2 whose previous names the held grant record instead of ' +
    'release 1. The freshness walk cannot use that link and returns invalid D-FORK.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rel2 = await signed(2, w.G.id, w.s1, w.Ann)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel2),
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: { rel2Id: rel2.id, badId: w.G.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-FORK',
      reason: wrongLinkText(facts.rel2Id, facts.badId, 1, SW, B),
    })
  },
}

// ------------------------------------------------------------------ verified paths: re-check, closed history, kept-release

const softwareRecheckSkipsLive: ScopeCase<{ grantId: string; rel0: ReleaseRec; del: OwnerPolicy }> = {
  name: 'Re-checking an accepted software release skips live checks and returns freshness same with usableUntil null',
  about:
    'The reader accepted release 0 of a software scope. Even with no head and after the grant expired, re-checking ' +
    'release 0 skips the live rows, still checks signatures, and returns verified with freshness same and usableUntil null.',
  async build() {
    const w = await base({ life: 20 })
    const rel0 = await w.publish(1)
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: [],
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, w.G.id),
        now: day(50),
      }),
      facts: { grantId: w.G.id, rel0, del: w.D },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'same',
        release: facts.rel0,
        segment: facts.grantId,
        usableUntil: null,
        policy: facts.del,
      }),
    )
  },
}

const registryRecheckRunsLive: ScopeCase<{ grantId: string; reg0: ReleaseRec; del: OwnerPolicy }> = {
  name: 'Re-checking an accepted registry release runs live checks and sets usableUntil',
  about:
    'A registry release is content used over time: re-checking the accepted release runs the live checks and sets ' +
    'usableUntil to the earlier of the live grant end and the covering head end.',
  async build() {
    const w = await base()
    const regGrant = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    await anchorAll(w.O, [regGrant])
    const reg0 = await signed(0, null, w.s1, w.Ann, REG)
    const fresh = await head({ root: w.RR, scopes: [headScope(regGrant)], expires: FRESH, by: [w.H] })
    return {
      ...reader({
        pin: w.boot.bytes,
        project: REG,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [regGrant.bytes],
        heads: files([fresh]),
        release: releaseOf(reg0),
        checkpoint: cpOf(reg0, regGrant.id),
      }),
      facts: { grantId: regGrant.id, reg0, del: w.D },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'same',
        release: facts.reg0,
        segment: facts.grantId,
        usableUntil: FRESH,
        policy: facts.del,
      }),
    )
  },
}

const closedSoftwareHistoryNoHead: ScopeCase<{ grantId: string; rel2: ReleaseRec; del: OwnerPolicy }> = {
  name: 'A software release in a closed segment verifies with no head and usableUntil null',
  about:
    'The segment is closed at release 3. Checking release 2 on the chain ending in release 3 needs no head and no ' +
    'clock, and verifies with usableUntil null.',
  async build() {
    const w = await base()
    await w.publish(4)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[3]! })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(r[2]!),
        held: [r[3]!.bytes],
        now: day(900),
      }),
      facts: { grantId: w.G.id, rel2: r[2]!, del: w.D },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel2,
        segment: facts.grantId,
        usableUntil: null,
        policy: facts.del,
      }),
    )
  },
}

const keptReleaseAfterDeviceRemoval: ScopeCase<{ grantId: string; rel0: ReleaseRec; del: OwnerPolicy }> = {
  name: 'A release signed by a removed device verifies when later holds an ordered chain to a retained release',
  about:
    'Ann signed release 0 and release 1, then replaced her device key while retaining release 1. Passing release 1 ' +
    'in later lets release 0 verify under the kept-release rule.',
  async build() {
    const w = await base()
    await w.publish(2)
    const [rel0, rel1] = [w.rels[0]!, w.rels[1]!]
    const removal = await w.Ann.entryAfter(w.Ann.log.length, {
      devices: [testKey('sk-ed25519', 'kept-case-ann-new-device')],
      edit: (entry) => ({ ...entry, retain: [rel1.id] }),
    })
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), [...w.Ann.log, removal]],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        later: [rel1.bytes],
      }),
      facts: { grantId: w.G.id, rel0, del: w.D },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel0,
        segment: facts.grantId,
        usableUntil: FRESH,
        policy: facts.del,
      }),
    )
  },
}

const rootOmissionRestartsEndedChain: ScopeCase<{
  newGrantId: string
  rel0: ReleaseRec
  del: OwnerPolicy
  oldGrantId: string
  rotOmitId: string
}> = {
  name: 'A later root omission restarts a chain ended by an earlier bad carry and verifies under the new grant',
  about:
    'Root change version 2 ended the chain with a broken carry, and root change version 3 omitted the scope, voiding ' +
    'all older records and clearing the end. A new grant at version 3 opens a fresh segment and verifies release 0.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const wrongVer = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      delegate: w.D,
      expires: day(370),
    })
    const rotEnd = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(wrongVer)],
    })
    await anchorAll(w.O, [rotEnd])
    const rotOmit = await rootChange({
      before: await stepOf(rotEnd),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [],
    })
    await anchorAll(w.O, [rotOmit])
    const freshGrant = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 3,
      delegate: w.D,
      expires: day(365),
    })
    await anchorAll(w.O, [freshGrant])
    const hd = await w.hd(freshGrant, { rootTop: rotOmit.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, wrongVer.bytes, rotEnd.bytes, rotOmit.bytes, freshGrant.bytes],
        heads: files([hd]),
        release: releaseOf(rel0),
      }),
      facts: { newGrantId: freshGrant.id, rel0, del: w.D, oldGrantId: w.G.id, rotOmitId: rotOmit.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assert.equal(walk.status, 'valid')
    assert.equal(walk.ended, null)
    assert.deepStrictEqual(walk.chain, [facts.newGrantId])
    assert.equal(walk.dropped.get(facts.oldGrantId), facts.rotOmitId)
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'unknown',
        release: facts.rel0,
        segment: facts.newGrantId,
        usableUntil: FRESH,
        policy: facts.del,
      }),
    )
  },
}

const renewalWidensBoundsWithoutClosingSegment: ScopeCase<{
  openerId: string
  renewId: string
  dchId: string
  rel1: ReleaseRec
  nextDel: OwnerPolicy
}> = {
  name: 'A renewal widens delegate bounds without closing the segment so the checkpoint keeps the original opener',
  about:
    'The first grant allows only Ann and Bea. A renewal widens allowedOwners to include Cy without closing the ' +
    'segment, and the delegate rotates to Cy at release 1. Release 1 verifies with segment equal to the original opener.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const ren = await renewal({
      live: w.G,
      previous: w.G,
      rotation: bounds([w.Ann, w.Bea, w.Cy]),
      expires: day(390),
    })
    await anchorAll(w.O, [ren])
    const dch = await delegateChange({ before: w.s1, owners: [w.Cy], threshold: 1, from: 1, afterId: rel0.id })
    await anchorAll(w.Ann, [dch])
    const s2 = await stepOf(dch)
    const rel1 = await signed(1, rel0, s2, w.Cy)
    const hd = await w.hd(ren, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, ren.bytes, dch.bytes],
        heads: files([hd]),
        release: releaseOf(rel1),
        held: [rel0.bytes],
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: { openerId: w.G.id, renewId: ren.id, dchId: dch.id, rel1, nextDel: s2.policy },
    }
  },
  expect({ walk, check }, { facts }) {
    assert.equal(walk.status, 'valid')
    assert.deepStrictEqual(walk.chain, [facts.openerId, facts.renewId])
    assert.equal(walk.segments.length, 1)
    assert.equal(walk.segments[0]!.opener, facts.openerId)
    assert.equal(walk.segments[0]!.live, facts.renewId)
    assert.deepStrictEqual(
      check,
      verifiedAnswer({
        freshness: 'next',
        release: facts.rel1,
        segment: facts.openerId,
        rotation: facts.dchId,
        usableUntil: FRESH,
        policy: facts.nextDel,
      }),
    )
  },
}

export const LIVE_SCOPE_CASES: readonly ScopeCase[] = [
  grantTooFarAheadClock,
  grantExpired,
  alarmRootAnchored,
  alarmScopeAnchored,
  noHeadEndedCandidate,
  noHeadFutureClock,
  noHeadSignersOnTop,
  shortHeadMissingLogGoodItem,
  shortHeadMissingLogBadItem,
  noHeadDelegateOwnerOnly,
  headTipShortKeylog,
  headDelegateShortKeylog,
  headTipPathOver64BeforeMissing,
  headRevokeTipCurrentWithNull,
  headRevokeTipNonNullUnmet,
  headRawDelegateConflict,
  headTwoCopiesPartialSigners,
  oldHeadUnknownTipsStale,
  twoUnmetHeadsOrderA,
  twoUnmetHeadsOrderB,
  headRootNeedBeforeScopeNeed,
  headConflictInSecondHeadById,
  headPruneMoreThanTwoPerSet,
  headPruneMoreThanSixteenSets,
  delegateFollowDropsCheckpointResetSet,
  delegateFollowDropsCheckpointResetNull,
  delegateCheckpointMissingResetAbsent,
  delegateOutOfBounds,
  releaseBadForm,
  releaseMissingSignerLogAddsKeylogNeed,
  jumpMissingRelease,
  jumpMoreThan1024,
  forkDoesNotFollowCheckpoint,
  forkOlderThanCheckpoint,
  forkSameSequenceNumber,
  forkWrongLinkFreshnessWalk,
  softwareRecheckSkipsLive,
  registryRecheckRunsLive,
  closedSoftwareHistoryNoHead,
  keptReleaseAfterDeviceRemoval,
  rootOmissionRestartsEndedChain,
  renewalWidensBoundsWithoutClosingSegment,
]
