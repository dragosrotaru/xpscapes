/**
 * Additional shared cases for the walk of a scope, checkpoint validation, cuts, resets, segment coverage, and
 * cut-chain checks. Appended to `SCOPE_CASES` in `scope.cases.ts`. Node only.
 */
import assert from 'node:assert/strict'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  carryKeylogText,
  carryRecordText,
  CHECKPOINT_INVALID_TEXT,
  checkpointGrantAboveText,
  checkpointGrantKeylogText,
  checkpointGrantMissingText,
  cutChainCheckpointText,
  cutChainReleaseText,
  cutFollowText,
  cutNumberText,
  droppedCheckpointText,
  droppedEndedText,
  droppedOmitText,
  endedText,
  farCheckpointText,
  farReleaseText,
  forkReleaseText,
  LIMIT_HEADS_TEXT,
  LIMIT_RECORDS_TEXT,
  limitTopText,
  noRoleText,
  noRootText,
  notCoveredText,
  offCutDelegateText,
  offCutRootText,
  placeText,
  resetChainText,
  roleNameText,
  scopeConflictText,
  staleDelegateText,
  staleNoneKeptText,
  staleRootText,
  wrongLinkText,
  type ScopeCheck,
  type ScopeCheckpoint,
} from './scope.ts'
import {
  assertKept,
  assertWalk,
  bytesOf,
  cpOf,
  files,
  FRESH,
  reader,
  releaseOf,
  signed,
  word,
  type ScopeCase,
} from './scope.cases.kit.ts'
import {
  anchorAll,
  B,
  base,
  bootstrap,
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
  rootChange,
  rootPolicy,
  rootRef,
  stepOf,
  SW,
  type HeadRec,
  type ScopeRec,
} from './scope.testing.ts'

// ------------------------------------------------------------------ role, pin and input limits

const roleNoPrefix: ScopeCase<null> = {
  name: 'A project without a role prefix is refused before checking the release',
  about:
    'The project has no software or registry prefix. Both the walk and the check refuse it as an invalid role before ' +
    'reading the release.',
  async build() {
    const w = await base()
    const rel = await w.publish(1)
    return {
      ...reader({
        pin: w.boot.bytes,
        project: 'project1:aurora',
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: [],
        release: releaseOf(rel),
      }),
      facts: null,
    }
  },
  expect({ walk, check }) {
    assert.equal(walk.status, 'invalid')
    assert.equal(walk.code, 'D-ROLE')
    assert.equal(walk.reason, noRoleText('project1:aurora'))
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-ROLE', reason: noRoleText('project1:aurora') })
  },
}

const roleBadName: ScopeCase<null> = {
  name: 'A role prefix with an uppercase name is refused and never falls back to a plain project',
  about:
    'The project starts with software: but holds an uppercase letter. A role name allows only lower-case letters, ' +
    'digits, dots, underscores and hyphens.',
  async build() {
    const w = await base()
    const rel = await w.publish(1)
    return {
      ...reader({
        pin: w.boot.bytes,
        project: 'software:Bad',
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: [],
        release: releaseOf(rel),
      }),
      facts: null,
    }
  },
  expect({ walk, check }) {
    assert.equal(walk.status, 'invalid')
    assert.equal(walk.code, 'D-ROLE')
    assert.equal(walk.reason, roleNameText('software:Bad'))
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-ROLE', reason: roleNameText('software:Bad') })
  },
}

const noRootPin: ScopeCase<null> = {
  name: 'A reader with no pinned root answers cannot-verify with no need and keeps no heads',
  about:
    'The program holds no root file (pin is null). The walk and check both answer cannot-verify with D-NO-ROOT and ' +
    'no need, and the kept heads list is empty.',
  async build() {
    const w = await base()
    const rel = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: null,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel),
      }),
      facts: null,
    }
  },
  async expect({ walk, keptHeads, check }) {
    assert.equal(walk.status, 'cannot-verify')
    assert.equal(walk.code, 'D-NO-ROOT')
    await assertKept(keptHeads, [])
    assert.deepStrictEqual(check, { status: 'cannot-verify', code: 'D-NO-ROOT', reason: noRootText(SW), need: [] })
  },
}

const limitRecords: ScopeCase<null> = {
  name: 'More than 256 input records hit the input record limit before walking the root',
  about:
    'The reader receives 257 records (junk included). The walk answers cannot-verify with D-LIMIT text 1 and no need.',
  async build() {
    const w = await base()
    const rel = await w.publish(1)
    const junk = Array.from({ length: 256 }, (_, i) => new Uint8Array([i % 256, Math.floor(i / 256) + 1]))
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, ...junk],
        heads: [],
        release: releaseOf(rel),
      }),
      facts: null,
    }
  },
  expect({ walk, check }) {
    assert.equal(walk.status, 'cannot-verify')
    assert.equal(walk.code, 'D-LIMIT')
    assert.deepStrictEqual(check, { status: 'cannot-verify', code: 'D-LIMIT', reason: LIMIT_RECORDS_TEXT, need: [] })
  },
}

const limitHeadsOver64: ScopeCase<null> = {
  name: 'More than 64 head files hit the head limit before pooling or checking any signature',
  about:
    'The reader receives 65 head files. The walk answers cannot-verify with D-LIMIT text 2, and the head functions ' +
    'enforce the 64-file cap before pooling or verifying signatures so keptHeads is empty.',
  async build() {
    const w = await base()
    const rel = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: Array.from({ length: 65 }, () => fresh.file),
        release: releaseOf(rel),
      }),
      facts: null,
    }
  },
  async expect({ walk, keptHeads, check }) {
    assert.equal(walk.status, 'cannot-verify')
    assert.equal(walk.code, 'D-LIMIT')
    assert.equal(walk.reason, LIMIT_HEADS_TEXT)
    await assertKept(keptHeads, [])
    assert.deepStrictEqual(check, { status: 'cannot-verify', code: 'D-LIMIT', reason: LIMIT_HEADS_TEXT, need: [] })
  },
}

const limitTopWithRootPending: ScopeCase<{ qId: string }> = {
  name: 'A top-version record limit puts pending root needs before the next root change need',
  about:
    'The root owner approved 65 renewals of version 1 and also approved a root change adding a new owner whose key ' +
    'log the reader lacks. The root walk stays at version 1 with a pending keylog need. The scope walk hits the ' +
    '64-record top limit and lists the root pending keylog need before the next root change need. Fetching the key ' +
    'log of the new owner ends it.',
  async build() {
    const owner = await person('LimOwner')
    const joiner = await person('LimJoiner')
    const headSigner = await person('LimHead', 'ed25519')
    const ann = await person('LimAnn')
    const first = await rootPolicy([owner], 1, [headSigner])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, headSigner])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    await anchorAll(owner, [opener])
    const rot = await rootChange({
      before: firstStep(first),
      owners: [owner, joiner],
      threshold: 1,
      heads: [headSigner],
      carry: [carry(opener)],
    })
    await anchorAll(owner, [rot])
    const extra: ScopeRec[] = []
    for (let i = 0; i < 65; i++)
      extra.push(await renewal({ live: opener, previous: extra.at(-1) ?? opener, expires: day(200 + i) }))
    await anchorAll(owner, extra.slice(0, 64))
    await anchorAll(owner, extra.slice(64))
    const [rel0] = await releases(1, firstStep(del), ann)
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), headSigner.snap(), ann.snap()],
        records: [opener.bytes, rot.bytes, ...bytesOf(extra)],
        heads: [],
        release: releaseOf(rel0!),
      }),
      facts: { qId: joiner.id },
    }
  },
  expect({ walk, check }, { facts }) {
    const want: ScopeCheck = {
      status: 'cannot-verify',
      code: 'D-LIMIT',
      reason: limitTopText(SW, B),
      need: [
        { kind: 'keylog', person: facts.qId },
        { kind: 'change', version: 2 },
      ],
    }
    assert.equal(walk.status, 'cannot-verify')
    assert.deepStrictEqual(check, want)
  },
}

// ------------------------------------------------------------------ root walk, carry path and scope conflict

const rootConflictKeepsHeads: ScopeCase<{ ids: string[]; heldHead: HeadRec }> = {
  name: 'A holder with a conflicting root walk keeps its held heads unchanged and reports a root conflict',
  about:
    'Two root owners of a 1-of-2 root each approved a rival version 2 change. The root walk answers conflict with ' +
    'D-ROOT text 1, and because the holder root walk is not valid, keptHeads keeps the held head unchanged.',
  async build() {
    const ownerOne = await person('RootC1')
    const ownerTwo = await person('RootC2')
    const headSigner = await person('RootCH', 'ed25519')
    const ann = await person('RootCAnn')
    const first = await rootPolicy([ownerOne, ownerTwo], 1, [headSigner])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [ownerOne, ownerTwo, headSigner])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    const rotOne = await rootChange({
      before: firstStep(first),
      owners: [ownerOne],
      threshold: 1,
      heads: [headSigner],
      carry: [carry(opener)],
    })
    const rotTwo = await rootChange({
      before: firstStep(first),
      owners: [ownerTwo],
      threshold: 1,
      heads: [headSigner],
      carry: [carry(opener)],
    })
    await anchorAll(ownerOne, [opener, rotOne])
    await anchorAll(ownerTwo, [rotTwo])
    const [rel0] = await releases(1, firstStep(del), ann)
    const heldHead = await head({ root: ref, scopes: [headScope(opener)], expires: FRESH, by: [headSigner] })
    return {
      ...reader({
        pin: boot.bytes,
        logs: [ownerOne.snap(), ownerTwo.snap(), headSigner.snap(), ann.snap()],
        records: [opener.bytes, rotOne.bytes, rotTwo.bytes],
        heads: files([heldHead]),
        release: releaseOf(rel0!),
      }),
      facts: { ids: [rotOne.id, rotTwo.id].toSorted(compareUtf8), heldHead },
    }
  },
  async expect({ walk, keptHeads, check }, { facts }) {
    assert.equal(walk.status, 'conflict')
    assert.equal(walk.code, 'D-ROOT')
    assert.ok(walk.reason.startsWith('The root: '))
    assert.deepStrictEqual(walk.ids, facts.ids)
    await assertKept(keptHeads, [{ id: facts.heldHead.id, signatures: facts.heldHead.file.signatures }])
    assert.deepStrictEqual(check, { status: 'conflict', code: 'D-ROOT', reason: walk.reason, ids: facts.ids })
  },
}

const carryMissingRecord: ScopeCase<{ rotId: string; tipId: string; missId: string }> = {
  name: 'A carry path that names an unheld record needs that record',
  about:
    'The root change carries a second renewal whose previous renewal is not held by the reader. The walk answers ' +
    'cannot-verify with D-CARRY-NEED text 1 and needs the missing renewal record. Fetching that record ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const renewOne = await renewal({ live: w.G, previous: w.G, expires: day(380) })
    const renewTwo = await renewal({ live: w.G, previous: renewOne, expires: day(390) })
    await anchorAll(w.O, [renewOne, renewTwo])
    const rot = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(renewTwo)],
    })
    await anchorAll(w.O, [rot])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, renewTwo.bytes, rot.bytes],
        heads: [],
        release: releaseOf(rel0),
      }),
      facts: { rotId: rot.id, tipId: renewTwo.id, missId: renewOne.id },
    }
  },
  expect({ walk, check }, { facts }) {
    const want: ScopeCheck = {
      status: 'cannot-verify',
      code: 'D-CARRY-NEED',
      reason: carryRecordText(facts.rotId, facts.tipId, facts.missId),
      need: [{ kind: 'record', id: facts.missId }],
    }
    assert.equal(walk.status, 'cannot-verify')
    assert.deepStrictEqual(check, want)
  },
}

const carryKeylogNeed: ScopeCase<{ grantId: string; persons: string[] }> = {
  name: 'A carried record short of approval needs newer key logs of owners with no item in its slot',
  about:
    'The root change carries a grant, and the reader holds an old key log of the root owner from before that grant ' +
    'was anchored. The count plus owners with no item in the slot reaches the threshold, so the walk answers ' +
    'cannot-verify with D-CARRY-NEED text 2 and keylog needs. Fetching the newer owner key log ends it.',
  async build() {
    const ownerOne = await person('CarryO1')
    const ownerTwo = await person('CarryO2')
    const headSigner = await person('CarryH', 'ed25519')
    const ann = await person('CarryAnn')
    const first = await rootPolicy([ownerOne, ownerTwo], 1, [headSigner])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [ownerOne, ownerTwo, headSigner])
    const del = await policy([ann], 1)
    const opener = await grant({ root: ref, previous: null, delegate: del, expires: day(365) })
    const rot = await rootChange({
      before: firstStep(first),
      owners: [ownerTwo],
      threshold: 1,
      heads: [headSigner],
      carry: [carry(opener)],
    })
    await anchorAll(ownerOne, [rot])
    const ownerOneBefore = ownerOne.snap()
    await anchorAll(ownerOne, [opener])
    const [rel0] = await releases(1, firstStep(del), ann)
    return {
      ...reader({
        pin: boot.bytes,
        logs: [ownerOneBefore, ownerTwo.snap(), headSigner.snap(), ann.snap()],
        records: [opener.bytes, rot.bytes],
        heads: [],
        release: releaseOf(rel0!),
      }),
      facts: { grantId: opener.id, persons: [ownerOne.id, ownerTwo.id].toSorted(compareUtf8) },
    }
  },
  expect({ walk, check }, { facts }) {
    const want: ScopeCheck = {
      status: 'cannot-verify',
      code: 'D-CARRY-NEED',
      reason: carryKeylogText(0, 1, facts.grantId, facts.persons),
      need: facts.persons.map((p) => ({ kind: 'keylog', person: p })),
    }
    assert.equal(walk.status, 'cannot-verify')
    assert.deepStrictEqual(check, want)
  },
}

const scopeWalkConflict: ScopeCase<{ ids: string[] }> = {
  name: 'Two approved grants at the same chain position without follow give a scope conflict',
  about:
    'Two owners of a 1-of-2 root each approved a different grant at the start of the chain, and follow names neither. ' +
    'The walk answers conflict with D-CONFLICT and both grant IDs sorted.',
  async build() {
    const ownerOne = await person('ConfO1')
    const ownerTwo = await person('ConfO2')
    const headSigner = await person('ConfH', 'ed25519')
    const ann = await person('ConfAnn')
    const first = await rootPolicy([ownerOne, ownerTwo], 1, [headSigner])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [ownerOne, ownerTwo, headSigner])
    const del = await policy([ann], 1)
    const grantOne = await grant({ root: ref, previous: null, delegate: del, expires: day(300) })
    const grantTwo = await grant({ root: ref, previous: null, delegate: del, expires: day(301) })
    await anchorAll(ownerOne, [grantOne])
    await anchorAll(ownerTwo, [grantTwo])
    const [rel0] = await releases(1, firstStep(del), ann)
    return {
      ...reader({
        pin: boot.bytes,
        logs: [ownerOne.snap(), ownerTwo.snap(), headSigner.snap(), ann.snap()],
        records: [grantOne.bytes, grantTwo.bytes],
        heads: [],
        release: releaseOf(rel0!),
      }),
      facts: { ids: [grantOne.id, grantTwo.id].toSorted(compareUtf8) },
    }
  },
  expect({ walk, check }, { facts }) {
    const want: ScopeCheck = {
      status: 'conflict',
      code: 'D-CONFLICT',
      reason: scopeConflictText(facts.ids, SW, B),
      ids: facts.ids,
    }
    assert.equal(walk.status, 'conflict')
    assert.deepStrictEqual(check, want)
  },
}

const headTipConflict: ScopeCase<{ ids: string[]; chosenId: string }> = {
  name: 'A covering head naming an approved rival grant chosen against by follow gives a scope conflict',
  about:
    'The reader chose grant A via follow at a contested chain position. A covering head names the approved rival ' +
    'grant B at that position. The last live row reports conflict with D-CONFLICT and both IDs.',
  async build() {
    const ownerOne = await person('HeadConfO1')
    const ownerTwo = await person('HeadConfO2')
    const headSigner = await person('HeadConfH', 'ed25519')
    const ann = await person('HeadConfAnn')
    const first = await rootPolicy([ownerOne, ownerTwo], 1, [headSigner])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [ownerOne, ownerTwo, headSigner])
    const del = await policy([ann], 1)
    const grantOne = await grant({ root: ref, previous: null, delegate: del, expires: day(300) })
    const grantTwo = await grant({ root: ref, previous: null, delegate: del, expires: day(301) })
    await anchorAll(ownerOne, [grantOne])
    await anchorAll(ownerTwo, [grantTwo])
    const [rel0] = await releases(1, firstStep(del), ann)
    const headOne = await head({ root: ref, scopes: [headScope(grantOne)], expires: FRESH, by: [headSigner] })
    const headTwo = await head({ root: ref, scopes: [headScope(grantTwo)], expires: day(43), by: [headSigner] })
    return {
      ...reader({
        pin: boot.bytes,
        logs: [ownerOne.snap(), ownerTwo.snap(), headSigner.snap(), ann.snap()],
        records: [grantOne.bytes, grantTwo.bytes],
        heads: files([headOne, headTwo]),
        follow: [grantOne.id],
        release: releaseOf(rel0!),
      }),
      facts: { ids: [grantOne.id, grantTwo.id].toSorted(compareUtf8), chosenId: grantOne.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.chosenId], kept: facts.ids })
    assert.deepStrictEqual(check, {
      status: 'conflict',
      code: 'D-CONFLICT',
      reason: scopeConflictText(facts.ids, SW, B),
      ids: facts.ids,
    })
  },
}

const releaseWrongPlace: ScopeCase<{ grantId: string }> = {
  name: 'A release for another project is refused with D-PLACE before the walk answer',
  about: 'The release names the registry project while the reader checks the software scope. The answer is D-PLACE.',
  async build() {
    const w = await base()
    const other = await signed(0, null, w.s1, w.Ann, REG)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(other),
      }),
      facts: { grantId: w.G.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [facts.grantId] })
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-PLACE', reason: placeText(REG, B, SW, B) })
  },
}

// ------------------------------------------------------------------ checkpoint form and checkpoint grant rows

const checkpointNullSegment: ScopeCase<{ grantId: string }> = {
  name: 'A scope checkpoint with segment null is refused as an invalid checkpoint without a reset',
  about:
    'A scope checkpoint must carry a statement ID in segment. Passing segment null returns invalid D-RELEASE text 3 ' +
    'with no reset and never throws.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: { id: rel0.id, sequence: 0, rotation: null, segment: null },
      }),
      facts: { grantId: w.G.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [facts.grantId] })
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-RELEASE', reason: CHECKPOINT_INVALID_TEXT })
  },
}

const checkpointExtraKey: ScopeCase<{ grantId: string }> = {
  name: 'A scope checkpoint with an extra field is refused as an invalid checkpoint without a reset',
  about: 'A checkpoint must hold exactly the four keys id, sequence, rotation and segment. An extra key is refused.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: { id: rel0.id, sequence: 0, rotation: null, segment: w.G.id, extra: true },
      }),
      facts: { grantId: w.G.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [facts.grantId] })
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-RELEASE', reason: CHECKPOINT_INVALID_TEXT })
  },
}

const checkpointSegmentNonScopeBytes: ScopeCase<{ grantId: string }> = {
  name: 'A checkpoint whose segment names held bytes that are not a scope record is invalid without a reset',
  about:
    'The reader holds a root change of owners whose statement ID matches checkpoint.segment. Because those bytes are ' +
    'not a grant or revoke of this scope, the checkpoint is invalid with D-RELEASE and no reset.',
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
    const fresh = await w.hd(w.G, { rootTop: rot.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rot.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: { id: rel0.id, sequence: 0, rotation: null, segment: rot.id },
      }),
      facts: { grantId: w.G.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [] })
    assert.deepStrictEqual(check, { status: 'invalid', code: 'D-RELEASE', reason: CHECKPOINT_INVALID_TEXT })
  },
}

const checkpointSegmentHeldRevoke: ScopeCase<{ grantId: string; revId: string; reset: ScopeCheckpoint }> = {
  name: 'A checkpoint whose segment names a held revoke is treated as dropped with a reset to the lower cut',
  about:
    'A revoke is a held scope record that never opens a segment. Naming it as checkpoint.segment returns invalid ' +
    'D-DROPPED text 2 with a reset to the highest reachable cut on the chain of the checkpoint.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[2]! })
    await anchorAll(w.O, [rev])
    const fresh = await w.hd(rev, { expires: FRESH })
    const reset: ScopeCheckpoint = { id: r[2]!.id, sequence: 2, rotation: null, segment: w.G.id }
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: files([fresh]),
        release: releaseOf(r[2]!),
        held: bytesOf(r.slice(0, 5)),
        checkpoint: cpOf(r[4]!, rev.id),
      }),
      facts: { grantId: w.G.id, revId: rev.id, reset },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId, facts.revId], kept: [facts.grantId, facts.revId] })
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(facts.revId, facts.reset),
      reset: facts.reset,
    })
  },
}

const checkpointGrantMissing: ScopeCase<{ grantId: string; missingId: string }> = {
  name: 'A checkpoint whose grant is not held cannot be verified and needs that record without a reset',
  about:
    'The reader does not hold any bytes for checkpoint.segment. The check answers cannot-verify with D-NONE text 2, ' +
    'needs the missing record, and carries no reset. Fetching the grant ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const missingId = word('unheld checkpoint grant')
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, missingId),
      }),
      facts: { grantId: w.G.id, missingId },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [facts.grantId] })
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: checkpointGrantMissingText(facts.missingId),
      need: [{ kind: 'record', id: facts.missingId }],
    })
  },
}

const checkpointGrantShortKeylog: ScopeCase<{ grantId: string; ownerId: string }> = {
  name: 'A checkpoint whose held grant lacks approval needs newer key logs without a reset',
  about:
    'The reader holds the checkpoint grant, but holds an old key log of the root owner from before approval. Because ' +
    'the missing owner can still reach the threshold, the answer is cannot-verify with D-NONE text 3 and a keylog ' +
    'need, with no reset. Fetching the newer owner key log ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.log.slice(0, 1), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: { grantId: w.G.id, ownerId: w.O.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [], kept: [facts.grantId], pending: [{ kind: 'keylog', person: facts.ownerId }] })
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: checkpointGrantKeylogText(facts.grantId, [facts.ownerId]),
      need: [{ kind: 'keylog', person: facts.ownerId }],
    })
  },
}

const checkpointGrantAboveRootNoPending: ScopeCase<{ grantId: string; futureId: string }> = {
  name: 'A checkpoint grant above the root top without root pending needs asks for the next root change',
  about:
    'The checkpoint names a held grant of root version 2 while the reader root walk is at version 1 with no pending ' +
    'needs. The check answers cannot-verify with D-NONE text 4, needs change version 2, and gives no reset. Fetching ' +
    'the root change ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const futureGrant = await grant({ root: w.RR, previous: w.G, rootVersion: 2, delegate: w.D, expires: day(365) })
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, futureGrant.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, futureGrant.id),
      }),
      facts: { grantId: w.G.id, futureId: futureGrant.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [facts.grantId], pending: [{ kind: 'change', version: 2 }] })
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: checkpointGrantAboveText(facts.futureId),
      need: [{ kind: 'change', version: 2 }],
    })
  },
}

const checkpointGrantAboveRootWithPending: ScopeCase<{ grantId: string; futureId: string; qId: string }> = {
  name: 'A checkpoint grant above the root top with root pending needs returns those root pending needs',
  about:
    'The reader holds root change version 2 adding a new owner whose key log it lacks, plus a version 2 grant named ' +
    'by its checkpoint. The check answers cannot-verify with D-NONE text 4 and the pending keylog need of the root ' +
    'walk, with no reset. Fetching the new owner key log ends it.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const joiner = await person('AboveJoiner')
    const rot = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, joiner],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [rot])
    const futureGrant = await grant({ root: w.RR, previous: w.G, rootVersion: 2, delegate: w.D, expires: day(365) })
    const fresh = await w.hd(w.G, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rot.bytes, futureGrant.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, futureGrant.id),
      }),
      facts: { grantId: w.G.id, futureId: futureGrant.id, qId: joiner.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assertWalk(walk, { chain: [facts.grantId], kept: [facts.grantId], pending: [{ kind: 'change', version: 2 }] })
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-NONE',
      reason: checkpointGrantAboveText(facts.futureId),
      need: [{ kind: 'keylog', person: facts.qId }],
    })
  },
}

const checkpointVoidResetMissingRelease: ScopeCase<{ missId: string }> = {
  name: 'A dropped checkpoint grant missing a release on the reset walk asks for that release without a reset',
  about:
    'The checkpoint names a renewal (not an opener). A lower cut exists at release 2. Walking back from accepted ' +
    'release 5 misses release 4, so the check answers cannot-verify with D-CUT-CHAIN text 5, needs release 4, and ' +
    'gives no reset. Fetching release 4 ends the need.',
  async build() {
    const w = await base()
    await w.publish(6)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[2]! })
    const nextGrant = await grant({ root: w.RR, previous: rev, delegate: w.Dc, expires: day(365) })
    const nextRenew = await renewal({ live: nextGrant, previous: nextGrant, expires: day(380) })
    await anchorAll(w.O, [rev, nextGrant, nextRenew])
    const c1 = firstStep(w.Dc)
    const rel3 = await signed(3, r[2]!, c1, w.Cy)
    const rel4 = await signed(4, rel3, c1, w.Cy)
    const rel5 = await signed(5, rel4, c1, w.Cy)
    const rel6 = await signed(6, rel5, c1, w.Cy)
    const fresh = await w.hd(nextRenew, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, rev.bytes, nextGrant.bytes, nextRenew.bytes],
        heads: files([fresh]),
        release: releaseOf(rel6),
        held: [rel5.bytes, rel3.bytes, r[2]!.bytes],
        checkpoint: cpOf(rel5, nextRenew.id),
      }),
      facts: { missId: rel4.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: resetChainText(2, 5, SW, B),
      need: [{ kind: 'record', id: facts.missId }],
    })
  },
}

const checkpointVoidResetWrongLink: ScopeCase<{ renewId: string }> = {
  name: 'A wrong link on the reset walk of a dropped checkpoint grant leaves no reachable cut and resets to null',
  about:
    'The checkpoint names a dropped renewal at release 5. Walking back toward a lower cut at release 2 meets a held ' +
    'grant record instead of release 4, so no lower cut can be reached and the answer is invalid D-DROPPED with ' +
    'reset null.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[2]! })
    const nextGrant = await grant({ root: w.RR, previous: rev, delegate: w.Dc, expires: day(365) })
    const nextRenew = await renewal({ live: nextGrant, previous: nextGrant, expires: day(380) })
    await anchorAll(w.O, [rev, nextGrant, nextRenew])
    const c1 = firstStep(w.Dc)
    const rel5 = await signed(5, w.G.id, c1, w.Cy)
    const rel6 = await signed(6, rel5, c1, w.Cy)
    const fresh = await w.hd(nextRenew, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, rev.bytes, nextGrant.bytes, nextRenew.bytes],
        heads: files([fresh]),
        release: releaseOf(rel6),
        held: [rel5.bytes, r[2]!.bytes],
        checkpoint: cpOf(rel5, nextRenew.id),
      }),
      facts: { renewId: nextRenew.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedCheckpointText(facts.renewId, null),
      reset: null,
    })
  },
}

// ------------------------------------------------------------------ checkpoint staleness, cuts and resets

const checkpointSameIdHigherSeqRootCut: ScopeCase<{ grantId: string; cutId: string }> = {
  name: 'A checkpoint with the root cut ID but a higher sequence number is not the cut and is stale',
  about:
    'A checkpoint matches a root cut only when both its ID and its sequence equal the cut. Naming the cut ID with ' +
    'sequence 5 against a cut at sequence 4 is stale with a reset to release 4.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [rev])
    const fresh = await w.hd(rev, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: files([fresh]),
        release: releaseOf(r[4]!),
        held: bytesOf(r.slice(0, 4)),
        checkpoint: { id: r[4]!.id, sequence: 5, rotation: null, segment: w.G.id },
      }),
      facts: { grantId: w.G.id, cutId: r[4]!.id },
    }
  },
  expect({ check }, { facts }) {
    const reset: ScopeCheckpoint = { id: facts.cutId, sequence: 4, rotation: null, segment: facts.grantId }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(facts.grantId, 4, facts.cutId, 5, facts.cutId, reset),
      reset,
    })
  },
}

const checkpointSameIdHigherSeqDelegateCut: ScopeCase<{ grantId: string; cutId: string }> = {
  name: 'A checkpoint with the delegate cut ID but a higher sequence number is not the cut and is stale',
  about:
    'A checkpoint matches a delegate cut only when both its ID and its sequence equal the cut. Naming effectiveAfter ' +
    'with sequence 4 against a change from release 4 (cut at 3) is stale with a reset to release 3.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 4, afterId: r[3]!.id })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(r[3]!),
        held: bytesOf(r.slice(0, 3)),
        checkpoint: { id: r[3]!.id, sequence: 4, rotation: null, segment: w.G.id },
      }),
      facts: { grantId: w.G.id, cutId: r[3]!.id },
    }
  },
  expect({ check }, { facts }) {
    const reset: ScopeCheckpoint = { id: facts.cutId, sequence: 3, rotation: null, segment: facts.grantId }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleDelegateText(4, 4, facts.cutId, reset),
      reset,
    })
  },
}

const resetAcrossTwoGrants: ScopeCase<{ grantA: string; grantB: string; r4Id: string; t5Id: string; rotA: string }> = {
  name: 'A revoke keeping no releases of the second grant resets across into the first grant segment and rotation',
  about:
    'Grant A covers releases 0 to 4 with a delegate change active at release 4. Grant B starts at release 5 and is ' +
    'revoked with validThrough null after the reader accepted release 5. The checkpoint is stale with D-STALE text 2, ' +
    'and the reset names release 4 with Grant A as segment and Grant A delegate rotation at 4.',
  async build() {
    const w = await base()
    await w.publish(3)
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 3, afterId: w.rels[2]!.id })
    await anchorAll(w.Ann, [dch])
    const s2 = await stepOf(dch)
    const r3 = await signed(3, w.rels[2]!, s2, w.Ann)
    const r4 = await signed(4, r3, s2, w.Ann)
    const grantB = await grant({ root: w.RR, previous: w.G, delegate: w.Dc, expires: day(365), through: r4 })
    const revB = await revoke({ root: w.RR, previous: grantB, through: null })
    await anchorAll(w.O, [grantB, revB])
    const t5 = await signed(5, r4, firstStep(w.Dc), w.Cy)
    const fresh = await w.hd(revB, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, dch.bytes, grantB.bytes, revB.bytes],
        heads: files([fresh]),
        release: releaseOf(t5),
        held: [r4.bytes, r3.bytes, ...bytesOf(w.rels)],
        checkpoint: cpOf(t5, grantB.id),
      }),
      facts: { grantA: w.G.id, grantB: grantB.id, r4Id: r4.id, t5Id: t5.id, rotA: dch.id },
    }
  },
  expect({ check }, { facts }) {
    const reset: ScopeCheckpoint = { id: facts.r4Id, sequence: 4, rotation: facts.rotA, segment: facts.grantA }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleNoneKeptText(facts.grantB, 5, facts.t5Id, reset),
      reset,
    })
  },
}

const firstGrantAboveZeroNullReset: ScopeCase<{ grantId: string; r5Id: string }> = {
  name: 'A revoke keeping none of a first grant that starts above zero gives a null reset',
  about:
    'The first grant starts at release 5 (validThrough release 4) and is revoked keeping no release. No segment ' +
    'covers release 4, so the checkpoint at release 5 is stale with D-STALE text 2 and reset null.',
  async build() {
    const w = await base()
    const anchor4 = word('release 4 before first grant')
    const firstAbove = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(365),
      through: { sequence: 4, id: anchor4 },
    })
    const rev = await revoke({ root: w.RR, previous: firstAbove, through: null })
    const o2 = await person('Above0O')
    const h2 = await person('Above0H', 'ed25519')
    const first = await rootPolicy([o2], 1, [h2])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [o2, h2])
    const gA = await grant({
      root: ref,
      previous: null,
      delegate: w.D,
      expires: day(365),
      through: { sequence: 4, id: anchor4 },
    })
    const rvA = await revoke({ root: ref, previous: gA, through: null })
    await anchorAll(o2, [gA, rvA])
    const r5 = await signed(5, anchor4, w.s1, w.Ann)
    const fresh = await head({ root: ref, scopes: [headScope(rvA)], expires: FRESH, by: [h2] })
    void firstAbove
    void rev
    return {
      ...reader({
        pin: boot.bytes,
        logs: [o2.snap(), h2.snap(), w.Ann.snap()],
        records: [gA.bytes, rvA.bytes],
        heads: files([fresh]),
        release: releaseOf(r5),
        checkpoint: cpOf(r5, gA.id),
      }),
      facts: { grantId: gA.id, r5Id: r5.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleNoneKeptText(facts.grantId, 5, facts.r5Id, null),
      reset: null,
    })
  },
}

const delegateCutOtherIdWithBytes: ScopeCase<{ grantId: string; cutId: string; rivalId: string }> = {
  name: 'Another release ID at the exact number of a later delegate cut is stale when the cut bytes are held',
  about:
    'The delegate changed from release 4 after release 3. The reader accepted a rival release 3 and holds the cut ' +
    'release 3 bytes. The checkpoint is stale with D-STALE text 3 and resets to the cut release 3.',
  async build() {
    const w = await base()
    await w.publish(4)
    const r = w.rels
    const rival3 = await signed(3, r[2]!, w.s1, w.Bea)
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 4, afterId: r[3]!.id })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(r[3]!),
        held: bytesOf(r),
        checkpoint: cpOf(rival3, w.G.id),
      }),
      facts: { grantId: w.G.id, cutId: r[3]!.id, rivalId: rival3.id },
    }
  },
  expect({ check }, { facts }) {
    const reset: ScopeCheckpoint = { id: facts.cutId, sequence: 3, rotation: null, segment: facts.grantId }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleDelegateText(4, 3, facts.rivalId, reset),
      reset,
    })
  },
}

const delegateCutOtherIdWithoutBytes: ScopeCase<{ grantId: string; cutId: string; rivalId: string }> = {
  name: 'Another release ID at the exact number of a later delegate cut is stale without holding the cut bytes',
  about:
    'The delegate changed from release 4 after release 3. The reader accepted a rival release 3 and does not hold ' +
    'the cut release 3 bytes. Because the checkpoint is at the cut height, no walk is needed: it is stale with ' +
    'D-STALE text 3 and resets to the cut release 3.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const cutId = word('unheld delegate cut release 3')
    const rival3 = await signed(3, r[2]!, w.s1, w.Bea)
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 4, afterId: cutId })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(rival3),
        held: bytesOf(r),
        checkpoint: cpOf(rival3, w.G.id),
      }),
      facts: { grantId: w.G.id, cutId, rivalId: rival3.id },
    }
  },
  expect({ check }, { facts }) {
    const reset: ScopeCheckpoint = { id: facts.cutId, sequence: 3, rotation: null, segment: facts.grantId }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleDelegateText(4, 3, facts.rivalId, reset),
      reset,
    })
  },
}

const checkpointBelowCutMissingRelease: ScopeCase<{ cutId: string; missId: string }> = {
  name: 'A checkpoint below a root cut missing an intermediate release needs that release without a reset',
  about:
    'The reader accepted release 1, and a revoke cuts the segment at release 4. Release 3 is missing, so the check ' +
    'answers cannot-verify with D-CUT-CHAIN text 2, needs release 3, and gives no reset. Fetching release 3 ends it.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(r[2]!),
        held: [r[4]!.bytes, r[1]!.bytes],
        checkpoint: cpOf(r[1]!, w.G.id),
      }),
      facts: { cutId: r[4]!.id, missId: r[3]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: cutChainCheckpointText(1, 4, SW, B, facts.cutId),
      need: [{ kind: 'record', id: facts.missId }],
    })
  },
}

const checkpointTooFarBelowRootCut: ScopeCase<{ grantId: string; cutId: string }> = {
  name: 'A checkpoint more than 1,024 releases below a root cut cannot be verified and has no reset',
  about:
    'The distance between the root cut at release 1,025 and the checkpoint at release 0 exceeds 1,024. The distance ' +
    'test runs before any walk and answers cannot-verify with D-CUT-CHAIN text 4, no need, and no reset.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const cutId = word('root cut 1025')
    const rev = await revoke({ root: w.RR, previous: w.G, through: { sequence: 1025, id: cutId } })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: { grantId: w.G.id, cutId },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: farCheckpointText(0, facts.cutId, facts.grantId, SW, B),
      need: [],
    })
  },
}

const checkpointTooFarBelowDelegateCut: ScopeCase<{ cutId: string }> = {
  name: 'A checkpoint more than 1,024 releases below a delegate cut cannot be verified with delegate cut wording',
  about:
    'The delegate changed from release 1,026 (cut at 1,025) while the checkpoint is at release 0. The answer is ' +
    'cannot-verify with D-CUT-CHAIN text 4 naming the delegate change, no need, and no reset.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const cutId = word('delegate cut 1025')
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 1026, afterId: cutId })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
        checkpoint: cpOf(rel0, w.G.id),
      }),
      facts: { cutId },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: farCheckpointText(0, facts.cutId, null, SW, B),
      need: [],
    })
  },
}

const forkResetMissingAtCheckpointHeight: ScopeCase<{ otherId: string }> = {
  name: 'A fork below a root cut whose rival release at the checkpoint height is not held asks for that release',
  about:
    'The walk down from the cut at release 3 reaches another release ID at height 2 whose bytes the reader does not ' +
    'hold. The check answers cannot-verify with D-CUT-CHAIN text 6, needs that release ID, and gives no reset. ' +
    'Fetching release 2 ends the need.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const other2 = word('unheld rival release 2')
    const cut3 = await signed(3, other2, w.s1, w.Ann)
    const rev = await revoke({ root: w.RR, previous: w.G, through: cut3 })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(cut3),
        held: [cut3.bytes],
        checkpoint: cpOf(r[2]!, w.G.id),
      }),
      facts: { otherId: other2 },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: forkReleaseText(2, facts.otherId, SW, B),
      need: [{ kind: 'record', id: facts.otherId }],
    })
  },
}

const forkResetPredecessorNotHeld: ScopeCase<{
  grantId: string
  cutId: string
  cpId: string
  prevId: string
}> = {
  name: 'A fork reset names the predecessor ID when the reader holds no bytes for that predecessor',
  about:
    'The reader accepted a fork at release 2 below a cut at release 3. It holds the rival release 2 on the cut chain ' +
    'but holds no bytes for its previous ID. The answer is invalid D-STALE text 1 with a reset naming that previous ID.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const prevId = word('unheld fork predecessor 1')
    const rival2 = await signed(2, prevId, w.s1, w.Ann)
    const cut3 = await signed(3, rival2, w.s1, w.Ann)
    const rev = await revoke({ root: w.RR, previous: w.G, through: cut3 })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(cut3),
        held: [cut3.bytes, rival2.bytes],
        checkpoint: cpOf(r[2]!, w.G.id),
      }),
      facts: { grantId: w.G.id, cutId: cut3.id, cpId: r[2]!.id, prevId },
    }
  },
  expect({ check }, { facts }) {
    const reset: ScopeCheckpoint = { id: facts.prevId, sequence: 1, rotation: null, segment: facts.grantId }
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-STALE',
      reason: staleRootText(facts.grantId, 3, facts.cutId, 2, facts.cpId, reset),
      reset,
    })
  },
}

const forkResetPredecessorHeldNonRelease: ScopeCase<{ rival2Id: string; badId: string }> = {
  name: 'A fork reset whose held predecessor bytes are not a release gives D-CUT wrong link with no reset',
  about:
    'The reader accepted a fork at release 2 below a cut at release 3. The rival release 2 names the grant record ' +
    'as its previous ID, which is not release 1. A reset never names bytes that are not that release, so the answer ' +
    'is invalid D-CUT with no reset.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const rival2 = await signed(2, w.G.id, w.s1, w.Ann)
    const cut3 = await signed(3, rival2, w.s1, w.Ann)
    const rev = await revoke({ root: w.RR, previous: w.G, through: cut3 })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(cut3),
        held: [cut3.bytes, rival2.bytes],
        checkpoint: cpOf(r[2]!, w.G.id),
      }),
      facts: { rival2Id: rival2.id, badId: w.G.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(facts.rival2Id, facts.badId, 1, SW, B),
    })
  },
}

// ------------------------------------------------------------------ segment coverage, closed segments and cuts

const droppedBelowFirstSegmentAfterOmission: ScopeCase<{ rotId: string; nextGrantId: string; oldGrantId: string }> = {
  name: 'A release below the first segment after a root omission is refused as dropped',
  about:
    'A root change left out the scope, voiding the first grant. A new grant after the omission starts at release 5. ' +
    'Checking release 2 gives invalid D-DROPPED text 1 naming the omitting root change.',
  async build() {
    const w = await base()
    await w.publish(3)
    const rot = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [],
    })
    await anchorAll(w.O, [rot])
    const afterOmit = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      delegate: w.D,
      expires: day(365),
      through: { sequence: 4, id: word('release 4 after omission') },
    })
    await anchorAll(w.O, [afterOmit])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rot.bytes, afterOmit.bytes],
        heads: [],
        release: releaseOf(w.rels[2]!),
      }),
      facts: { rotId: rot.id, nextGrantId: afterOmit.id, oldGrantId: w.G.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assert.equal(walk.status, 'valid')
    assert.deepStrictEqual(walk.chain, [facts.nextGrantId])
    assert.equal(walk.dropped.get(facts.oldGrantId), facts.rotId)
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedOmitText(facts.rotId, SW, B, 2),
    })
  },
}

const droppedCarryEndedOpenSegment: ScopeCase<{ rotId: string }> = {
  name: 'A new release in an open segment of a chain ended by a bad carry is refused as dropped',
  about:
    'Root change version 2 carries the first grant so its segment is open. Root change version 3 carries a grant ' +
    'whose previous is null instead of leading to the chain tip, ending the chain while the segment is open. A new ' +
    'release in that open segment is refused with invalid D-DROPPED.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const rotOne = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [rotOne])
    const disconnected = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      delegate: w.D,
      expires: day(370),
    })
    const rotTwo = await rootChange({
      before: await stepOf(rotOne),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(disconnected)],
    })
    await anchorAll(w.O, [disconnected, rotTwo])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rotOne.bytes, disconnected.bytes, rotTwo.bytes],
        heads: [],
        release: releaseOf(rel0),
      }),
      facts: { rotId: rotTwo.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assert.equal(walk.status, 'valid')
    assert.equal(walk.ended, facts.rotId)
    assert.equal(walk.segments.length, 1)
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedEndedText(facts.rotId, SW, B),
    })
  },
}

const droppedCarryEndedUncovered: ScopeCase<{ rotId: string }> = {
  name: 'An uncovered release after a chain ended by a bad carry is refused as dropped',
  about:
    'The root change carries a grant whose rootVersion does not match the carried version, ending an empty chain. ' +
    'Checking release 0 hits the uncovered branch and returns invalid D-DROPPED.',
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
    const rot = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(wrongVer)],
    })
    await anchorAll(w.O, [rot])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [wrongVer.bytes, rot.bytes],
        heads: [],
        release: releaseOf(rel0),
      }),
      facts: { rotId: rot.id },
    }
  },
  expect({ walk, check }, { facts }) {
    assert.equal(walk.status, 'valid')
    assert.equal(walk.ended, facts.rotId)
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-DROPPED',
      reason: droppedEndedText(facts.rotId, SW, B),
    })
  },
}

const registryClosedSegmentEnded: ScopeCase<{ grantId: string }> = {
  name: 'A registry release in a closed segment is refused with D-ENDED',
  about:
    'A registry release counts only under the live open grant. Checking a release in a closed segment gives D-ENDED.',
  async build() {
    const w = await base()
    const regGrant = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    const reg0 = await signed(0, null, w.s1, w.Ann, REG)
    const regRev = await revoke({ root: w.RR, previous: regGrant, through: reg0, project: REG })
    await anchorAll(w.O, [regGrant, regRev])
    return {
      ...reader({
        pin: w.boot.bytes,
        project: REG,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [regGrant.bytes, regRev.bytes],
        heads: [],
        release: releaseOf(reg0),
      }),
      facts: { grantId: regGrant.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-ENDED',
      reason: endedText(facts.grantId, REG, B, 0),
    })
  },
}

const notCoveredBelowFirstGrant: ScopeCase<{ grantId: string }> = {
  name: 'A release below the start of the first grant with no omission is not covered',
  about:
    'The first grant starts at release 5 and no root change omitted the scope. Checking release 2 gives invalid ' +
    'D-NOT-COVERED text 2.',
  async build() {
    const owner = await person('NC2O')
    const headSigner = await person('NC2H', 'ed25519')
    const ann = await person('NC2Ann')
    const first = await rootPolicy([owner], 1, [headSigner])
    const ref = rootRef(first)
    const boot = await bootstrap(first, [owner, headSigner])
    const del = await policy([ann], 1)
    const opener = await grant({
      root: ref,
      previous: null,
      delegate: del,
      expires: day(365),
      through: { sequence: 4, id: word('before first grant') },
    })
    await anchorAll(owner, [opener])
    const rels = await releases(3, firstStep(del), ann)
    return {
      ...reader({
        pin: boot.bytes,
        logs: [owner.snap(), headSigner.snap(), ann.snap()],
        records: [opener.bytes],
        heads: [],
        release: releaseOf(rels[2]!),
      }),
      facts: { grantId: opener.id },
    }
  },
  expect({ check }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-NOT-COVERED',
      reason: notCoveredText(2, SW, B),
    })
  },
}

const offCutRootClosedSegment: ScopeCase<{ grantId: string; cutId: string }> = {
  name: 'A release off the chain of the root cut of a closed segment is refused as off the cut',
  about:
    'A revoke ends the segment at honest release 4. Checking a rival release 2 that does not lie on the chain ' +
    'ending in release 4 returns invalid D-OFF-CUT text 1.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const rival2 = await signed(2, r[1]!, w.s1, w.Bea)
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(rival2),
        held: [r[4]!.bytes, r[3]!.bytes, r[2]!.bytes],
      }),
      facts: { grantId: w.G.id, cutId: r[4]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-OFF-CUT',
      reason: offCutRootText(2, facts.cutId, facts.grantId),
    })
  },
}

const offCutLaterDelegateCut: ScopeCase<{ cutId: string }> = {
  name: 'A release off the chain of a later delegate cut is refused as off the delegate cut',
  about:
    'A delegate change starts at release 5 after honest release 4. Checking a rival release 2 that does not lie on ' +
    'the chain ending in release 4 returns invalid D-OFF-CUT text 2.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const rival2 = await signed(2, r[1]!, w.s1, w.Bea)
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 5, afterId: r[4]!.id })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Bea.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(rival2),
        held: [r[4]!.bytes, r[3]!.bytes, r[2]!.bytes],
      }),
      facts: { cutId: r[4]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-OFF-CUT',
      reason: offCutDelegateText(2, facts.cutId),
    })
  },
}

const cutChainMissingReleaseRoot: ScopeCase<{ cutId: string; missId: string }> = {
  name: 'A missing release on the walk down from a root cut asks for that release',
  about:
    'The reader checks release 1 in a closed segment ending at release 4, without holding release 3. The check ' +
    'answers cannot-verify with D-CUT-CHAIN text 1 and needs release 3. Fetching release 3 ends it.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: r[4]! })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(r[1]!),
        held: [r[4]!.bytes],
      }),
      facts: { cutId: r[4]!.id, missId: r[3]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: cutChainReleaseText(1, 4, SW, B, facts.cutId),
      need: [{ kind: 'record', id: facts.missId }],
    })
  },
}

const cutChainMissingReleaseDelegate: ScopeCase<{ cutId: string; missId: string }> = {
  name: 'A missing release on the walk down from a later delegate cut asks for that release',
  about:
    'The delegate changed from release 5 after release 4. Checking release 1 without holding release 3 returns ' +
    'cannot-verify with D-CUT-CHAIN text 1 and needs release 3. Fetching release 3 ends it.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 5, afterId: r[4]!.id })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(r[1]!),
        held: [r[4]!.bytes],
      }),
      facts: { cutId: r[4]!.id, missId: r[3]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: cutChainReleaseText(1, 4, SW, B, facts.cutId),
      need: [{ kind: 'record', id: facts.missId }],
    })
  },
}

const cutChainTooFarRoot: ScopeCase<{ grantId: string; cutId: string }> = {
  name: 'A release more than 1,024 releases below a root cut cannot be verified',
  about:
    'Release 0 lies 1,025 releases below the closed segment cut at release 1,025. The distance test runs first and ' +
    'answers cannot-verify with D-CUT-CHAIN text 3 and no need.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const cutId = word('far root cut 1025')
    const rev = await revoke({ root: w.RR, previous: w.G, through: { sequence: 1025, id: cutId } })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(rel0),
      }),
      facts: { grantId: w.G.id, cutId },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: farReleaseText(0, facts.cutId, facts.grantId, SW, B),
      need: [],
    })
  },
}

const cutChainTooFarDelegate: ScopeCase<{ cutId: string }> = {
  name: 'A release more than 1,024 releases below a later delegate cut cannot be verified',
  about:
    'Release 0 lies 1,025 releases below a delegate cut at from 1,026. The answer is cannot-verify with D-CUT-CHAIN ' +
    'text 3 naming the delegate change and no need.',
  async build() {
    const w = await base()
    const rel0 = await w.publish(1)
    const cutId = word('far delegate cut 1025')
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 1026, afterId: cutId })
    await anchorAll(w.Ann, [dch])
    const fresh = await w.hd(w.G, { delegateTop: dch.id, expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, dch.bytes],
        heads: files([fresh]),
        release: releaseOf(rel0),
      }),
      facts: { cutId },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'cannot-verify',
      code: 'D-CUT-CHAIN',
      reason: farReleaseText(0, facts.cutId, null, SW, B),
      need: [],
    })
  },
}

const cutFirstReleaseWrongPrevious: ScopeCase<{ nextGrantId: string; afterId: string }> = {
  name: 'The first release of a segment that does not follow the release before the segment is refused with D-CUT',
  about:
    'Grant B starts at release 5 after honest release 4. Checking a release 5 whose previous points elsewhere gives ' +
    'invalid D-CUT text 1.',
  async build() {
    const w = await base()
    await w.publish(5)
    const r = w.rels
    const nextGrant = await grant({ root: w.RR, previous: w.G, delegate: w.Dc, expires: day(365), through: r[4]! })
    await anchorAll(w.O, [nextGrant])
    const wrong5 = await signed(5, word('wrong previous 4'), firstStep(w.Dc), w.Cy)
    const fresh = await w.hd(nextGrant, { expires: FRESH })
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap(), w.Cy.snap()],
        records: [w.G.bytes, nextGrant.bytes],
        heads: files([fresh]),
        release: releaseOf(wrong5),
        held: [r[4]!.bytes],
      }),
      facts: { nextGrantId: nextGrant.id, afterId: r[4]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-CUT',
      reason: cutFollowText(facts.nextGrantId, facts.afterId),
    })
  },
}

const cutWrongSequenceNumber: ScopeCase<{ relId: string }> = {
  name: 'A root cut naming a held release under another sequence number is refused with D-CUT',
  about:
    'The revoke names held release 2 as sequence 4. Checking a release in that closed segment returns invalid D-CUT ' +
    'text 2.',
  async build() {
    const w = await base()
    await w.publish(3)
    const r = w.rels
    const rev = await revoke({ root: w.RR, previous: w.G, through: { sequence: 4, id: r[2]!.id } })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(r[1]!),
        held: [r[2]!.bytes],
      }),
      facts: { relId: r[2]!.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-CUT',
      reason: cutNumberText(SW, B, facts.relId, 4, 2),
    })
  },
}

const cutWalkDownWrongLink: ScopeCase<{ namerId: string; badId: string }> = {
  name: 'A wrong link on the walk down from a root cut is refused with D-CUT and no reset',
  about:
    'Walking down from the cut at release 3 passes through release 3 whose previous names the held grant record ' +
    'instead of release 2. The check returns invalid D-CUT naming release 3 and no reset.',
  async build() {
    const w = await base()
    await w.publish(2)
    const r = w.rels
    const cut3 = await signed(3, w.G.id, w.s1, w.Ann)
    const rev = await revoke({ root: w.RR, previous: w.G, through: cut3 })
    await anchorAll(w.O, [rev])
    return {
      ...reader({
        pin: w.boot.bytes,
        logs: [w.O.snap(), w.H.snap(), w.Ann.snap()],
        records: [w.G.bytes, rev.bytes],
        heads: [],
        release: releaseOf(r[1]!),
        held: [cut3.bytes],
      }),
      facts: { namerId: cut3.id, badId: w.G.id },
    }
  },
  expect({ check }, { facts }) {
    assert.deepStrictEqual(check, {
      status: 'invalid',
      code: 'D-CUT',
      reason: wrongLinkText(facts.namerId, facts.badId, 2, SW, B),
    })
  },
}

export const MORE_SCOPE_CASES: readonly ScopeCase[] = [
  roleNoPrefix,
  roleBadName,
  noRootPin,
  limitRecords,
  limitHeadsOver64,
  limitTopWithRootPending,
  rootConflictKeepsHeads,
  carryMissingRecord,
  carryKeylogNeed,
  scopeWalkConflict,
  headTipConflict,
  releaseWrongPlace,
  checkpointNullSegment,
  checkpointExtraKey,
  checkpointSegmentNonScopeBytes,
  checkpointSegmentHeldRevoke,
  checkpointGrantMissing,
  checkpointGrantShortKeylog,
  checkpointGrantAboveRootNoPending,
  checkpointGrantAboveRootWithPending,
  checkpointVoidResetMissingRelease,
  checkpointVoidResetWrongLink,
  checkpointSameIdHigherSeqRootCut,
  checkpointSameIdHigherSeqDelegateCut,
  resetAcrossTwoGrants,
  firstGrantAboveZeroNullReset,
  delegateCutOtherIdWithBytes,
  delegateCutOtherIdWithoutBytes,
  checkpointBelowCutMissingRelease,
  checkpointTooFarBelowRootCut,
  checkpointTooFarBelowDelegateCut,
  forkResetMissingAtCheckpointHeight,
  forkResetPredecessorNotHeld,
  forkResetPredecessorHeldNonRelease,
  droppedBelowFirstSegmentAfterOmission,
  droppedCarryEndedOpenSegment,
  droppedCarryEndedUncovered,
  registryClosedSegmentEnded,
  notCoveredBelowFirstGrant,
  offCutRootClosedSegment,
  offCutLaterDelegateCut,
  cutChainMissingReleaseRoot,
  cutChainMissingReleaseDelegate,
  cutChainTooFarRoot,
  cutChainTooFarDelegate,
  cutFirstReleaseWrongPrevious,
  cutWrongSequenceNumber,
  cutWalkDownWrongLink,
]
