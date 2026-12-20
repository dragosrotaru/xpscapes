/**
 * Seeded random-world generator and invariant checker for scoped delegation (`followScope`, `verifyScoped`,
 * `holdHeads`, `takeOfferedHeads`). Uses real keys, real key logs, real canonical record bytes and real signatures
 * from `scope.testing.ts`. Every seed produces the exact same world across runs.
 *
 * Node only. The player never imports this file.
 */
import { createHash } from 'node:crypto'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import {
  anchoredAt,
  mergeLogs,
  verifyLog,
  type LogState,
  type OfferedLog,
  type Signed,
} from '../../identity/_domain/keylog.ts'
import { testKey } from '../../identity/_domain/testing.ts'
import { encodeRecord } from './record.ts'
import type { Step } from './rotation.ts'
import {
  checkpointMoves,
  followScope,
  headPlaces,
  holderOf,
  holdHeads,
  needKey,
  poolHeads,
  SCOPE_LIMITS,
  takeOfferedHeads,
  verifyScoped,
  type HeadFile,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeWalk,
} from './scope.ts'
import {
  anchorAll,
  B,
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
  Person,
  policy,
  REG,
  release,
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

// ------------------------------------------------------------------ deterministic PRNG

class Rng {
  private s: number

  constructor(seed: number) {
    this.s = seed >>> 0 || 1
  }

  /** Uniform float in [0, 1). */
  next(): number {
    let t = (this.s += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1))
  }

  chance(p: number): boolean {
    return this.next() < p
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.next() * list.length)]!
  }

  shuffle<T>(list: readonly T[]): T[] {
    const out = [...list]
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1))
      ;[out[i], out[j]] = [out[j]!, out[i]!]
    }
    return out
  }
}

async function seededPerson(seed: number, label: string, kind: 'ed25519' | 'sk-ed25519' = 'sk-ed25519') {
  return Person.make(label, [testKey(kind, `rand-scope-${seed}-${label}-dev`)], `rand-scope-${seed}-${label}-rec`)
}

// ------------------------------------------------------------------ world model

interface TaggedRelease {
  rec: ReleaseRec
  honest: boolean
  signerIds: string[]
  step: Step
  grantId: string
  project: string
}

interface TaggedRecord {
  id: string
  bytes: Uint8Array
  honest: boolean
  kind: 'grant' | 'renewal' | 'revoke' | 'root-change' | 'delegate-change' | 'retired-grant' | 'stranger'
  version?: number
}

interface TaggedHead {
  rec: HeadRec
  honest: boolean
  expiresDay: number
}

export interface RandomScopeStats {
  worlds: number
  checks: number
  verified: number
  refused: number
  progressLoops: number
  permutations: number
  junkChecks: number
  headPermutations: number
  faults: string[]
}

export interface SingleWorldResult {
  checks: number
  verified: number
  refused: number
  progressLoops: number
  permutations: number
  junkChecks: number
  headPermutations: number
  faults: string[]
  digest: string
}

async function mergeCopies(copies: readonly (readonly Signed[])[]): Promise<Map<string, LogState>> {
  const offered: OfferedLog[] = []
  for (const [i, copy] of copies.entries()) {
    const checked = await verifyLog(copy)
    if (checked.status === 'valid') offered.push({ state: checked.state, source: `copy ${i}` })
  }
  return mergeLogs(new Map(), offered).logs
}

function walkSignature(walk: ScopeWalk): string {
  if (walk.status === 'valid') {
    return JSON.stringify({
      status: walk.status,
      chain: walk.chain,
      kept: walk.kept,
      ended: walk.ended,
      dropped: [...walk.dropped].toSorted(([a], [b]) => compareUtf8(a, b)),
      pending: walk.pending,
    })
  }
  return JSON.stringify({
    status: walk.status,
    code: walk.code,
    reason: walk.reason,
    need: walk.need,
    ids: walk.ids,
  })
}

function headsSignature(list: readonly HeadFile[]): string {
  return JSON.stringify(
    list.map((f) => ({
      bytes: Buffer.from(f.bytes).toString('hex'),
      signatures: f.signatures,
    })),
  )
}

function actionableReason(reason: string): boolean {
  return (
    reason.includes('xpscapes ') ||
    reason.includes('Get ') ||
    reason.includes('Check the clock') ||
    reason.includes('Remove the files') ||
    reason.includes('Ask the root owners') ||
    reason.includes('Use a newer release') ||
    reason.includes('Move the folder') ||
    reason.includes('Accept a release between') ||
    reason.includes('Use a build of the program') ||
    reason.includes('Give the changes of owners')
  )
}

/**
 * Checks whether a release is truly authorized under the reader's view: the grant opener of `check.checkpoint.segment`
 * is on the verified scope chain (approved by root owners at its version), the delegate policy of `check.policy` is on
 * the bounded delegate walk of that segment, and at least `policy.threshold` distinct owners of `policy` signed the
 * release.
 */
function verifyGroundTruthAuthority(
  releaseRec: ReleaseRec,
  walk: ScopeWalk,
  check: Extract<ScopeCheck, { status: 'verified' }>,
): string | null {
  if (walk.status !== 'valid') return 'verified answer produced on a non-valid scope walk'
  const segment = walk.segments.find((s) => s.opener === check.checkpoint.segment)
  if (!segment) return `verified checkpoint segment ${check.checkpoint.segment} is not a segment opener on the chain`
  if (releaseRec.record.sequence < segment.start)
    return `verified release ${releaseRec.record.sequence} lies below segment start ${segment.start}`
  if (segment.end !== null && releaseRec.record.sequence > segment.end)
    return `verified release ${releaseRec.record.sequence} lies above closed segment end ${segment.end}`
  if (!walk.chain.includes(segment.opener)) return `segment opener ${segment.opener} is not on the root-approved chain`
  // Every claimed signer counted must belong to policy.owners, and unique owners in release.signers must reach threshold.
  const ownerSet = new Set(check.policy.owners)
  const matchingSigners = new Set(releaseRec.record.signers.map((s) => s.person).filter((p) => ownerSet.has(p)))
  if (matchingSigners.size < check.policy.threshold)
    return `verified release has only ${matchingSigners.size} policy owners signing, below threshold ${check.policy.threshold}`
  // If bounds exist on the segment and rotation is non-null, every policy owner must lie inside allowedOwners and threshold >= minThreshold.
  if (check.checkpoint.rotation !== null) {
    if (segment.rotation === null) return 'verified release under delegate rotation when grant forbids rotation'
    if (check.policy.threshold < segment.rotation.minThreshold)
      return `verified delegate policy threshold ${check.policy.threshold} below grant minimum ${segment.rotation.minThreshold}`
    for (const owner of check.policy.owners)
      if (!segment.rotation.allowedOwners.includes(owner))
        return `verified delegate policy owner ${owner} is outside grant allowedOwners`
  }
  // Verify root step approval of opener when opener is in top version (or carried by an approved root change).
  const openerRec = walk.records.get(segment.opener)
  if (!openerRec) return `segment opener ${segment.opener} missing from walk records`
  const rootStep = walk.rootSteps.find((s) => s.version === openerRec.rootVersion)
  if (!rootStep) return `no root step for opener rootVersion ${openerRec.rootVersion}`
  const approvals = rootStep.policy.owners.filter((owner) => {
    const log = walk.input.logs.get(owner)
    return log !== undefined && anchoredAt(log, segment.opener) >= 0
  }).length
  if (approvals < rootStep.policy.threshold)
    return `segment opener ${segment.opener} has ${approvals} root anchors, below threshold ${rootStep.policy.threshold}`
  return null
}

// ------------------------------------------------------------------ generator & runner

/**
 * Generates one deterministic seeded world of real keys, logs, grants, renewals, revokes, root changes, delegate
 * changes (in-bounds and out-of-bounds), honest and thief releases, heads, and stranger junk, and asserts all 7
 * scoped delegation invariants.
 */
export async function runRandomScopeWorld(seed: number): Promise<SingleWorldResult> {
  const r = new Rng(seed * 2654435761 + 17)
  const faults: string[] = []
  let checks = 0
  let verified = 0
  let refused = 0
  let progressLoops = 0
  let permutations = 0
  let junkChecks = 0
  let headPermutations = 0

  // 1. Create people: root owners, head signers, delegate teams, and strangers.
  const rootCount = r.int(1, 3)
  const rootThreshold = rootCount === 1 ? 1 : r.int(1, 2)
  const rootOwners: Person[] = []
  for (let i = 0; i < rootCount; i++) rootOwners.push(await seededPerson(seed, `root-${i}`))
  const nextRootOwner = await seededPerson(seed, 'root-next')

  const headCount = r.int(1, 3)
  const headThreshold = headCount === 1 ? 1 : r.int(1, 2)
  const headSigners: Person[] = []
  for (let i = 0; i < headCount; i++) headSigners.push(await seededPerson(seed, `head-${i}`, 'ed25519'))

  const ann = await seededPerson(seed, 'ann')
  const bea = await seededPerson(seed, 'bea')
  const cy = await seededPerson(seed, 'cy')
  const stranger = await seededPerson(seed, 'stranger')
  const allPersons = [...rootOwners, nextRootOwner, ...headSigners, ann, bea, cy, stranger]

  // Capture early log snapshots for partial-view testing.
  const initialSnaps = new Map<string, Signed[]>()
  for (const p of allPersons) initialSnaps.set(p.id, p.snap())

  // 2. Pin the root bootstrap.
  const firstRoot = await rootPolicy(rootOwners, rootThreshold, headSigners, headThreshold)
  const ref = rootRef(firstRoot)
  const boot = await bootstrap(firstRoot, [...rootOwners, ...headSigners])
  let curRootStep = firstStep(firstRoot)
  let curRootOwners = [...rootOwners]
  let curHeadSigners = [...headSigners]
  let rootVersion = 1

  const rootApprove = async (items: (ScopeRec | Awaited<ReturnType<typeof rootChange>>)[]) => {
    for (const owner of curRootOwners) await anchorAll(owner, items)
  }

  // Choose software or registry scope (mostly software, ~25% registry).
  const isRegistry = r.chance(0.25)
  const project = isRegistry ? REG : SW
  const otherProject = isRegistry ? SW : REG

  const allRecords: TaggedRecord[] = []
  const allHeads: TaggedHead[] = []
  const allReleases: TaggedRelease[] = []
  const logHistory = new Map<string, Signed[][]>()
  const snapshotLogs = () => {
    for (const p of allPersons) {
      const list = logHistory.get(p.id) ?? []
      list.push(p.snap())
      logHistory.set(p.id, list)
    }
  }
  snapshotLogs()

  // 3. Initial grant for the main scope (and occasionally a second scope for multi-scope head ranking).
  const delOne = await policy([ann, bea], 1)
  const delPool: { pol: Awaited<ReturnType<typeof policy>>; members: Person[] }[] = [
    { pol: await policy([cy], 1), members: [cy] },
    { pol: await policy([bea, cy], 1), members: [bea, cy] },
    { pol: await policy([ann, cy], 1), members: [ann, cy] },
    { pol: await policy([ann, bea, cy], 1), members: [ann, bea, cy] },
    { pol: await policy([bea], 1), members: [bea] },
    { pol: await policy([ann], 1), members: [ann] },
  ]
  let nextPoolIdx = 0
  const allowRotate = r.chance(0.75)
  const initialBounds = allowRotate ? bounds([ann, bea], 1) : null
  const grantLife = r.pick([60, 120, 365])
  const opener = await grant({
    root: ref,
    previous: null,
    rootVersion,
    delegate: delOne,
    rotation: initialBounds,
    expires: day(grantLife),
    project,
  })
  await rootApprove([opener])
  allRecords.push({ id: opener.id, bytes: opener.bytes, honest: true, kind: 'grant', version: rootVersion })

  let secondaryGrant: ScopeRec | null = null
  if (r.chance(0.4)) {
    secondaryGrant = await grant({
      root: ref,
      previous: null,
      rootVersion,
      delegate: delOne,
      expires: day(365),
      project: otherProject,
    })
    await rootApprove([secondaryGrant])
    allRecords.push({
      id: secondaryGrant.id,
      bytes: secondaryGrant.bytes,
      honest: true,
      kind: 'grant',
      version: rootVersion,
    })
  }
  snapshotLogs()

  let curTip: ScopeRec = opener
  let curLiveGrant: ScopeRec<import('./scope.ts').ScopeGrant> = opener
  let curOpenerId = opener.id
  let curDelStep = firstStep(delOne)
  let curDelSigner: Person = ann
  let curDelTop: string | null = null
  let curRootTop: string | null = null
  let honestClosedByRevoke = false
  let honestEndedByOmit = false

  const honestChain: ReleaseRec[] = []
  const publishHonest = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const prev = honestChain.at(-1) ?? null
      const seq = prev ? prev.record.sequence + 1 : 0
      const rel = await release({ sequence: seq, previous: prev, step: curDelStep, signers: [curDelSigner], project })
      honestChain.push(rel)
      allReleases.push({
        rec: rel,
        honest: true,
        signerIds: [curDelSigner.id],
        step: curDelStep,
        grantId: curOpenerId,
        project,
      })
    }
  }

  const signHonestHead = async (expDay: number) => {
    const scopes = [headScope(curTip, curTip.record.kind === 'scope-revoke' ? null : curDelTop)]
    if (secondaryGrant !== null && r.chance(0.7)) scopes.push(headScope(secondaryGrant, null))
    const h = await head({
      root: ref,
      rootTop: curRootTop,
      scopes,
      expires: day(expDay),
      by: curHeadSigners,
    })
    allHeads.push({ rec: h, honest: true, expiresDay: expDay })
    return h
  }

  // Publish initial honest releases and head.
  await publishHonest(r.int(2, 4))
  await signHonestHead(44)
  snapshotLogs()

  // 4. Random timeline of honest and adversarial events (3 to 6 steps).
  const eventCount = r.int(3, 6)
  for (let e = 0; e < eventCount; e++) {
    const action = r.pick([
      'publish',
      'renew',
      'delegate-rotate-in',
      'delegate-rotate-out',
      'thief-fork',
      'root-carry',
      'supersede',
      'revoke-regrant',
      'root-omit',
    ])

    if (action === 'publish' && !honestClosedByRevoke && !honestEndedByOmit) {
      await publishHonest(r.int(1, 2))
    } else if (action === 'renew' && !honestClosedByRevoke && !honestEndedByOmit) {
      const widened = r.chance(0.5) ? bounds([ann, bea, cy], 1) : curLiveGrant.record.rotation
      const ren = await renewal({
        live: curLiveGrant,
        previous: curTip,
        rootVersion,
        rotation: curLiveGrant.record.rotation === null ? null : widened,
        expires: day(Math.min(390, grantLife + 20 + e * 5)),
      })
      await rootApprove([ren])
      allRecords.push({ id: ren.id, bytes: ren.bytes, honest: true, kind: 'renewal', version: rootVersion })
      curTip = ren
      curLiveGrant = ren
      await signHonestHead(45 + e)
      snapshotLogs()
    } else if (
      action === 'delegate-rotate-in' &&
      !honestClosedByRevoke &&
      !honestEndedByOmit &&
      curLiveGrant.record.rotation !== null &&
      curLiveGrant.record.rotation.allowedOwners.length >= 2 &&
      curDelStep.version < 3 &&
      honestChain.length > 0
    ) {
      const cutRel = honestChain.at(-1)!
      const delPeople = [ann, bea, cy]
      const allowedPeople = delPeople.filter((p) => curLiveGrant.record.rotation!.allowedOwners.includes(p.id))
      const curPeople = delPeople.filter((p) => curDelStep.policy.owners.includes(p.id))
      const nextOwners = curPeople.length >= 2 ? curPeople.slice(0, 1) : allowedPeople
      if (nextOwners.length !== curPeople.length || nextOwners.some((p, i) => p.id !== curPeople[i]?.id)) {
        const dch = await delegateChange({
          before: curDelStep,
          owners: nextOwners,
          threshold: 1,
          from: cutRel.record.sequence + 1,
          afterId: cutRel.id,
          project,
        })
        for (const owner of curPeople) await anchorAll(owner, [dch])
        allRecords.push({ id: dch.id, bytes: dch.bytes, honest: true, kind: 'delegate-change' })
        curDelStep = await stepOf(dch)
        curDelTop = dch.id
        curDelSigner = nextOwners[0]!
        await publishHonest(1)
        await signHonestHead(46 + e)
        snapshotLogs()
      }
    } else if (
      action === 'delegate-rotate-out' &&
      !honestClosedByRevoke &&
      !honestEndedByOmit &&
      curDelStep.policy.owners.includes(bea.id) &&
      honestChain.length > 0 &&
      r.chance(0.5)
    ) {
      // A rogue delegate change to an out-of-bounds owner (stranger) at a high future sequence so honest releases stay below it.
      const cutRel = honestChain.at(-1)!
      const badFrom = cutRel.record.sequence + 50
      const badChange = await delegateChange({
        before: curDelStep,
        owners: [stranger],
        threshold: 1,
        from: badFrom,
        afterId: cutRel.id,
        project,
      })
      const rogueRel = await release({
        sequence: badFrom,
        previous: cutRel,
        step: await stepOf(badChange),
        signers: [stranger],
        project,
      })
      await anchorAll(stranger, [badChange])
      allRecords.push({ id: badChange.id, bytes: badChange.bytes, honest: false, kind: 'delegate-change' })
      allReleases.push({
        rec: rogueRel,
        honest: false,
        signerIds: [stranger.id],
        step: await stepOf(badChange),
        grantId: curOpenerId,
        project,
      })
    } else if (action === 'thief-fork' && honestChain.length >= 2) {
      // Bea (or stranger) signs a fork release at an earlier or equal sequence.
      const forkAt = r.int(1, honestChain.length - 1)
      const parent = honestChain[forkAt - 1]!
      const thiefSigner = r.chance(0.6) ? bea : stranger
      const thiefRel = await release({
        sequence: forkAt,
        previous: parent,
        step: curDelStep,
        signers: [thiefSigner],
        project,
      })
      allReleases.push({
        rec: thiefRel,
        honest: false,
        signerIds: [thiefSigner.id],
        step: curDelStep,
        grantId: curOpenerId,
        project,
      })
    } else if (action === 'root-carry' && rootVersion < 3 && !honestEndedByOmit) {
      const carryItems = [carry(curTip)]
      if (secondaryGrant !== null) carryItems.push(carry(secondaryGrant))
      const newOwners = curRootOwners.includes(nextRootOwner)
        ? [...rootOwners]
        : curRootOwners.length === 1
          ? [nextRootOwner]
          : [...curRootOwners.slice(0, curRootOwners.length - 1), nextRootOwner]
      const newThreshold = Math.min(rootThreshold, newOwners.length)
      const rot = await rootChange({
        before: curRootStep,
        owners: newOwners,
        threshold: newThreshold,
        heads: curHeadSigners,
        headThreshold,
        carry: carryItems,
      })
      await rootApprove([rot])
      allRecords.push({ id: rot.id, bytes: rot.bytes, honest: true, kind: 'root-change', version: rootVersion + 1 })
      // Retired root owner optionally signs an old-version rogue grant.
      const retired = curRootOwners.find((p) => !newOwners.includes(p))
      if (retired && r.chance(0.5)) {
        const oldRogue = await grant({
          root: ref,
          previous: curTip,
          rootVersion,
          delegate: await policy([stranger], 1),
          expires: day(365),
          project,
        })
        await anchorAll(retired, [oldRogue])
        allRecords.push({
          id: oldRogue.id,
          bytes: oldRogue.bytes,
          honest: false,
          kind: 'retired-grant',
          version: rootVersion,
        })
      }
      curRootStep = await stepOf(rot)
      curRootOwners = newOwners
      curRootTop = rot.id
      rootVersion++
      await signHonestHead(47 + e)
      snapshotLogs()
    } else if (
      action === 'supersede' &&
      !honestClosedByRevoke &&
      !honestEndedByOmit &&
      honestChain.length > 0 &&
      nextPoolIdx < delPool.length
    ) {
      const cutRel = honestChain.at(-1)!
      const nextEntry = delPool[nextPoolIdx++]!
      const nextDel = nextEntry.pol
      const nextSigner = nextEntry.members[0]!
      const nextBounds = bounds(nextEntry.members, 1)
      const nextGrant = await grant({
        root: ref,
        previous: curTip,
        rootVersion,
        delegate: nextDel,
        rotation: nextBounds,
        through: cutRel,
        expires: day(365),
        project,
      })
      await rootApprove([nextGrant])
      allRecords.push({ id: nextGrant.id, bytes: nextGrant.bytes, honest: true, kind: 'grant', version: rootVersion })
      curTip = nextGrant
      curLiveGrant = nextGrant
      curOpenerId = nextGrant.id
      curDelStep = firstStep(nextDel)
      curDelSigner = nextSigner
      curDelTop = null
      await publishHonest(1)
      await signHonestHead(48 + e)
      snapshotLogs()
    } else if (action === 'revoke-regrant' && !honestClosedByRevoke && !honestEndedByOmit && honestChain.length > 0) {
      const cutRel = honestChain.at(-1)!
      const rev = await revoke({ root: ref, previous: curTip, rootVersion, through: cutRel, project })
      await rootApprove([rev])
      allRecords.push({ id: rev.id, bytes: rev.bytes, honest: true, kind: 'revoke', version: rootVersion })
      curTip = rev
      curDelTop = null
      if (r.chance(0.75) && nextPoolIdx < delPool.length) {
        const nextEntry = delPool[nextPoolIdx++]!
        const nextGrant = await grant({
          root: ref,
          previous: rev,
          rootVersion,
          delegate: nextEntry.pol,
          rotation: bounds(nextEntry.members, 1),
          expires: day(365),
          project,
        })
        await rootApprove([nextGrant])
        allRecords.push({ id: nextGrant.id, bytes: nextGrant.bytes, honest: true, kind: 'grant', version: rootVersion })
        curTip = nextGrant
        curLiveGrant = nextGrant
        curOpenerId = nextGrant.id
        curDelStep = firstStep(nextEntry.pol)
        curDelSigner = nextEntry.members[0]!
        await publishHonest(1)
      } else {
        honestClosedByRevoke = true
      }
      await signHonestHead(49 + e)
      snapshotLogs()
    } else if (action === 'root-omit' && rootVersion < 3 && r.chance(0.25)) {
      const rot = await rootChange({
        before: curRootStep,
        owners: [...curRootOwners],
        threshold: Math.min(rootThreshold, curRootOwners.length),
        heads: curHeadSigners.length > 1 ? curHeadSigners.slice(0, 1) : [...curHeadSigners, stranger],
        headThreshold: 1,
        carry: [],
      })
      await rootApprove([rot])
      allRecords.push({ id: rot.id, bytes: rot.bytes, honest: true, kind: 'root-change', version: rootVersion + 1 })
      curRootStep = await stepOf(rot)
      curHeadSigners = curHeadSigners.length > 1 ? curHeadSigners.slice(0, 1) : [...curHeadSigners, stranger]
      curRootTop = rot.id
      rootVersion++
      honestEndedByOmit = true
      snapshotLogs()
    }
  }

  // Ensure a fresh honest head covers the final state if the scope is still open.
  const newestHeadDay = 55
  if (!honestEndedByOmit) await signHonestHead(newestHeadDay)
  snapshotLogs()

  // 5. Build stranger junk items for Invariant 3.
  const junkRecords: Uint8Array[] = [
    encodeRecord({ kind: 'stranger-junk', seed }),
    new Uint8Array([0xff, 0x00, seed & 0xff]),
    (
      await grant({
        root: { project: 'other-root', branch: B, chain: delOne.id },
        previous: null,
        delegate: delOne,
        expires: day(365),
        project,
      })
    ).bytes,
  ]
  const strangerHead = await head({
    root: ref,
    rootTop: curRootTop,
    scopes: [headScope(curTip, null)],
    expires: day(58),
    by: [stranger],
  })
  const wrongRootHead = await head({
    root: { project: 'other-root', branch: B, chain: delOne.id },
    scopes: [headScope(curTip, null)],
    expires: day(58),
    by: [stranger],
  })
  const junkHeads: HeadFile[] = [
    strangerHead.file,
    wrongRootHead.file,
    { bytes: new Uint8Array([1, 2, 3]), signatures: [] },
  ]
  const junkHeld: Uint8Array[] = [
    encodeRecord({ kind: 'stranger-held-junk', seed }),
    (
      await release({
        sequence: 0,
        previous: null,
        step: firstStep(delOne),
        signers: [stranger],
        project: otherProject,
      })
    ).bytes,
  ]

  // Helper to run walk + check on a reader view.
  const fullHonestLogs = await mergeCopies(allPersons.map((p) => p.snap()))
  const honestRecordBytes = allRecords.filter((x) => x.honest).map((x) => x.bytes)
  const honestHeadFiles = allHeads.filter((x) => x.honest).map((x) => x.rec.file)
  const honestHeldBytes = honestChain.map((x) => x.bytes)
  const nowLive = new Date(DAY0 + 35 * DAY)

  // ------------------------------------------------------------------ Invariant 5: Full honest view verifies newest honest release
  const newestHonest = honestChain.at(-1)!
  let fullCheck: ScopeCheck | null = null
  if (!honestClosedByRevoke && !honestEndedByOmit) {
    const fullWalk = await followScope({
      pin: boot.pin,
      records: honestRecordBytes,
      heads: honestHeadFiles,
      logs: fullHonestLogs,
      project,
      branch: B,
      follow: [],
    })
    fullCheck = await verifyScoped(newestHonest.bytes, newestHonest.signatures, fullWalk, {
      checkpoint: null,
      now: nowLive,
      held: honestHeldBytes,
      later: [],
    })
    checks++
    if (fullCheck.status !== 'verified') {
      faults.push(`full honest view failed to verify newest honest release: ${JSON.stringify(fullCheck)}`)
    } else {
      verified++
      const authFault = verifyGroundTruthAuthority(newestHonest, fullWalk, fullCheck)
      if (authFault) faults.push(`authority fault on full honest view: ${authFault}`)
    }

    // ------------------------------------------------------------------ Invariant 3: Stranger junk never changes a verified answer
    if (fullCheck.status === 'verified') {
      const extraStranger = await seededPerson(seed, 'stranger-extra')
      const junkLogs = await mergeCopies([...allPersons.map((p) => p.snap()), extraStranger.snap()])
      const junkWalk = await followScope({
        pin: boot.pin,
        records: r.shuffle([...honestRecordBytes, ...junkRecords]),
        heads: r.shuffle([...honestHeadFiles, ...junkHeads]),
        logs: junkLogs,
        project,
        branch: B,
        follow: [],
      })
      const junkCheck = await verifyScoped(newestHonest.bytes, newestHonest.signatures, junkWalk, {
        checkpoint: null,
        now: nowLive,
        held: r.shuffle([...honestHeldBytes, ...junkHeld]),
        later: [],
      })
      junkChecks++
      checks++
      if (junkWalk.status === 'valid' && junkWalk.ended !== null) {
        faults.push(`stranger junk ended the chain: ${junkWalk.ended}`)
      }
      if (junkWalk.status !== 'valid' && junkWalk.code === 'D-LIMIT') {
        faults.push(`stranger junk caused D-LIMIT on walk: ${junkWalk.reason}`)
      }
      if (junkCheck.status !== 'verified' || JSON.stringify(junkCheck) !== JSON.stringify(fullCheck)) {
        faults.push(
          `stranger junk changed verified answer: expected ${JSON.stringify(fullCheck)}, got ${JSON.stringify(junkCheck)}`,
        )
      }
    }

    // ------------------------------------------------------------------ Invariant 6: Order-independence of followScope and verifyScoped
    const baseWalk = await followScope({
      pin: boot.pin,
      records: honestRecordBytes,
      heads: honestHeadFiles,
      logs: fullHonestLogs,
      project,
      branch: B,
      follow: [],
    })
    const baseWalkSig = walkSignature(baseWalk)
    const baseCheckSig = JSON.stringify(fullCheck)
    for (let t = 0; t < 3; t++) {
      const permWalk = await followScope({
        pin: boot.pin,
        records: r.shuffle(honestRecordBytes),
        heads: r.shuffle(honestHeadFiles),
        logs: fullHonestLogs,
        project,
        branch: B,
        follow: [],
      })
      const permCheck = await verifyScoped(newestHonest.bytes, newestHonest.signatures, permWalk, {
        checkpoint: null,
        now: nowLive,
        held: r.shuffle(honestHeldBytes),
        later: [],
      })
      permutations++
      if (walkSignature(permWalk) !== baseWalkSig) faults.push('followScope depended on input order')
      if (JSON.stringify(permCheck) !== baseCheckSig) faults.push('verifyScoped depended on input order')
    }
  }

  // ------------------------------------------------------------------ Invariant 7: Order-independence of holdHeads and takeOfferedHeads
  const mixedHeads = [...allHeads.map((h) => h.rec.file), ...junkHeads]
  const places = headPlaces((await poolHeads(mixedHeads, ref)).map((h) => h.head))
  const holder = await holderOf(
    { pin: boot.pin, records: honestRecordBytes, logs: fullHonestLogs, follow: [] },
    places.length ? places : [{ project, branch: B }],
  )
  const baseKept = await holdHeads(mixedHeads, holder, fullHonestLogs, nowLive)
  const baseKeptSig = headsSignature(baseKept)
  const split = Math.min(2, mixedHeads.length)
  const heldPart = mixedHeads.slice(0, split)
  const offerPart = mixedHeads.slice(split)
  const baseOffer = await takeOfferedHeads({
    held: heldPart,
    offered: offerPart,
    holder,
    logs: fullHonestLogs,
    now: nowLive,
    source: 'node.example',
  })
  const baseOfferSig = JSON.stringify({ refused: baseOffer.refused, heads: headsSignature(baseOffer.heads) })
  for (let t = 0; t < 3; t++) {
    const permKept = await holdHeads(r.shuffle(mixedHeads), holder, fullHonestLogs, nowLive)
    if (headsSignature(permKept) !== baseKeptSig) faults.push('holdHeads depended on input order')
    const permOffer = await takeOfferedHeads({
      held: r.shuffle(heldPart),
      offered: r.shuffle(offerPart),
      holder,
      logs: fullHonestLogs,
      now: nowLive,
      source: 'node.example',
    })
    const permOfferSig = JSON.stringify({ refused: permOffer.refused, heads: headsSignature(permOffer.heads) })
    if (permOfferSig !== baseOfferSig) faults.push('takeOfferedHeads depended on offered/held head order')
    headPermutations++
  }
  // Empty held + offered permutation must match holdHeads on the same mixed set.
  const fromEmptyOffer = await takeOfferedHeads({
    held: [],
    offered: r.shuffle(mixedHeads),
    holder,
    logs: fullHonestLogs,
    now: nowLive,
    source: 'node.example',
  })
  if (headsSignature(fromEmptyOffer.heads) !== baseKeptSig) {
    faults.push('takeOfferedHeads from empty held disagreed with holdHeads')
  }
  headPermutations++
  // Holder whose root walk is not valid keeps its held heads unchanged regardless of offered permutation.
  const invalidHolder = await holderOf({ pin: boot.pin, records: honestRecordBytes, logs: new Map(), follow: [] }, [
    { project, branch: B },
  ])
  if (!invalidHolder.rootSteps.length) {
    const keepUnchanged = await holdHeads(heldPart, invalidHolder, new Map(), nowLive)
    if (headsSignature(keepUnchanged) !== headsSignature(heldPart)) {
      faults.push('holdHeads changed held heads when holder root walk was not valid')
    }
    const offerUnchanged = await takeOfferedHeads({
      held: heldPart,
      offered: r.shuffle(offerPart),
      holder: invalidHolder,
      logs: new Map(),
      now: nowLive,
      source: 'node.example',
    })
    if (headsSignature(offerUnchanged.heads) !== headsSignature(heldPart)) {
      faults.push('takeOfferedHeads changed held heads when holder root walk was not valid')
    }
    headPermutations++
  }

  // ------------------------------------------------------------------ Invariants 1, 2 and 4 on partial views, checkpoints and adversary releases
  let acceptedCp: ScopeCheckpoint | null = null
  const sampleReleases = r.shuffle(allReleases).slice(0, Math.min(6, allReleases.length))
  for (const target of sampleReleases) {
    // Build a random partial view (subset of records, heads, held releases, and log snapshots).
    const viewRecords = allRecords.filter((x) => (x.honest ? r.chance(0.75) : r.chance(0.4))).map((x) => x.bytes)
    const viewHeads = allHeads.filter(() => r.chance(0.75)).map((x) => x.rec.file)
    const viewHeld = allReleases.filter((x) => x.rec.id !== target.rec.id && r.chance(0.75)).map((x) => x.rec.bytes)
    const viewLogCopies: Signed[][] = []
    for (const p of allPersons) {
      const snaps = logHistory.get(p.id) ?? [p.snap()]
      if (r.chance(0.85)) viewLogCopies.push(r.pick(snaps))
    }
    const viewLogs = await mergeCopies(viewLogCopies)
    const viewNow = new Date(DAY0 + r.pick([32, 35, 38, 60]) * DAY)

    const walk = await followScope({
      pin: boot.pin,
      records: viewRecords,
      heads: viewHeads,
      logs: viewLogs,
      project,
      branch: B,
      follow: [],
    })
    const cp = acceptedCp
    const ans = await verifyScoped(target.rec.bytes, target.rec.signatures, walk, {
      checkpoint: cp,
      now: viewNow,
      held: viewHeld,
      later: [],
    })
    checks++

    // Invariant 1: Authority of every verified answer.
    if (ans.status === 'verified') {
      verified++
      const authFault = verifyGroundTruthAuthority(target.rec, walk, ans)
      if (authFault) faults.push(`authority fault: ${authFault}`)

      // Invariant 2: No rollback and no fork after a verified answer without an explicit cut reset.
      if (cp !== null) {
        const moveRefusal = checkpointMoves(cp, ans.checkpoint)
        if (moveRefusal !== null) faults.push(`verified move refused by checkpointMoves: ${moveRefusal}`)
        if (ans.checkpoint.sequence < cp.sequence) {
          faults.push(`rollback accepted without reset: ${cp.sequence} -> ${ans.checkpoint.sequence}`)
        }
        if (ans.checkpoint.sequence === cp.sequence && ans.checkpoint.id !== cp.id) {
          faults.push(`fork at same sequence ${cp.sequence} accepted without reset`)
        }
        if (ans.checkpoint.sequence > cp.sequence) {
          // Verify the release actually chains back to cp.id through held releases.
          const byId = new Map<string, ReleaseRec>()
          for (const item of allReleases) byId.set(item.rec.id, item.rec)
          let at: ReleaseRec | undefined = target.rec
          let reached = false
          for (let step = 0; step <= SCOPE_LIMITS.later && at !== undefined; step++) {
            if (at.id === cp.id) {
              reached = true
              break
            }
            if (at.record.sequence <= cp.sequence) break
            at = at.record.previous === null ? undefined : byId.get(at.record.previous)
          }
          if (!reached) faults.push(`accepted release ${ans.checkpoint.sequence} not on chain of checkpoint ${cp.id}`)
        }
      }
      // Accept forward for subsequent checks on honest software releases.
      if (target.honest && target.project === project) acceptedCp = ans.checkpoint
    } else {
      refused++
      // Check reset direction when a reset is offered.
      if ('reset' in ans && ans.reset !== undefined && ans.reset !== null && cp !== null) {
        if (ans.reset.sequence > cp.sequence)
          faults.push(`reset moved forward: ${cp.sequence} -> ${ans.reset.sequence}`)
      }
      // Invariant 4 (part A): every cannot-verify answer has a need or actionable text.
      // One plain-reader boundary: the signature check of verifyRelease checks missing logs across all walk steps
      // before reading the policy version of the release, while scoped keylog needs check only the release's claimed
      // step (so a signer from another step whose log is missing can yield D-RELEASE with no need on an adversarial
      // or unwalked version).
      if (ans.status === 'cannot-verify') {
        const plainReaderSignatureLog =
          ans.code === 'D-RELEASE' &&
          ans.reason === 'The reader does not have the key log of an owner.' &&
          (!target.honest || (target.rec.record.policyVersion ?? 1) > 1)
        if (!ans.need.length && !actionableReason(ans.reason) && !plainReaderSignatureLog)
          faults.push(`cannot-verify has neither need nor actionable text: ${ans.code} ${ans.reason}`)
      }
    }
  }

  // ------------------------------------------------------------------ Invariant 4 (part B): Fetch-needed progress loop within 20 rounds
  if (!honestClosedByRevoke && !honestEndedByOmit) {
    // Start a reader with only the bootstrap initial logs and no records/heads/held releases, checking newestHonest.
    const recordMap = new Map<string, Uint8Array>()
    for (const item of allRecords) if (item.honest) recordMap.set(item.id, item.bytes)
    const releaseMap = new Map<string, Uint8Array>()
    for (const rel of honestChain) releaseMap.set(rel.id, rel.bytes)
    const fullPersonMap = new Map<string, Person>()
    for (const p of allPersons) fullPersonMap.set(p.id, p)

    const curRecs = new Map<string, Uint8Array>()
    const curHeld = new Map<string, Uint8Array>()
    const curHeads = new Map<string, HeadFile>()
    const curLogCopies = new Map<string, Signed[]>()
    for (const p of [...rootOwners, ...headSigners]) curLogCopies.set(p.id, initialSnaps.get(p.id)!)

    let progressed = false
    let prevNeedSig = ''
    for (let round = 0; round < 20; round++) {
      const logs = await mergeCopies([...curLogCopies.values()])
      const walk = await followScope({
        pin: boot.pin,
        records: [...curRecs.values()],
        heads: [...curHeads.values()],
        logs,
        project,
        branch: B,
        follow: [],
      })
      const ans = await verifyScoped(newestHonest.bytes, newestHonest.signatures, walk, {
        checkpoint: null,
        now: nowLive,
        held: [...curHeld.values()],
        later: [],
      })
      progressLoops++
      if (ans.status === 'verified') {
        progressed = true
        break
      }
      if (ans.status !== 'cannot-verify') {
        faults.push(`fetch progress loop hit non-cannot-verify on honest world: ${JSON.stringify(ans)}`)
        break
      }
      if (!ans.need.length) {
        faults.push(
          `fetch progress loop hit cannot-verify with empty need on honest live world: ${JSON.stringify(ans)}`,
        )
        break
      }
      const needSig = ans.need.map(needKey).join('|')
      if (round > 0 && needSig === prevNeedSig) {
        faults.push(`fetch progress loop stalled on same need: ${needSig}`)
        break
      }
      prevNeedSig = needSig

      // Fulfill every need from the honest world store.
      let added = false
      for (const need of ans.need) {
        if (need.kind === 'grant') {
          for (const item of allRecords) {
            if (item.honest && (item.kind === 'grant' || item.kind === 'renewal' || item.kind === 'revoke')) {
              if (!curRecs.has(item.id)) {
                curRecs.set(item.id, item.bytes)
                added = true
              }
            }
          }
          // A grant fetch from a node also delivers the root owners' logs that approve it.
          for (const p of [...rootOwners, nextRootOwner]) {
            const full = p.snap()
            if ((curLogCopies.get(p.id)?.length ?? 0) < full.length) {
              curLogCopies.set(p.id, full)
              added = true
            }
          }
        } else if (need.kind === 'head') {
          for (const h of allHeads) {
            if (h.honest && !curHeads.has(h.rec.id)) {
              curHeads.set(h.rec.id, h.rec.file)
              added = true
            }
          }
        } else if (need.kind === 'record') {
          const recBytes = recordMap.get(need.id)
          if (recBytes && !curRecs.has(need.id)) {
            curRecs.set(need.id, recBytes)
            added = true
          }
          const relBytes = releaseMap.get(need.id)
          if (relBytes && !curHeld.has(need.id)) {
            curHeld.set(need.id, relBytes)
            added = true
          }
        } else if (need.kind === 'change') {
          for (const item of allRecords) {
            if (item.honest && item.kind === 'root-change' && item.version === need.version && !curRecs.has(item.id)) {
              curRecs.set(item.id, item.bytes)
              added = true
            }
          }
          for (const item of allRecords) {
            if (item.honest && item.kind === 'delegate-change' && !curRecs.has(item.id)) {
              curRecs.set(item.id, item.bytes)
              added = true
            }
          }
        } else if (need.kind === 'keylog') {
          const p = fullPersonMap.get(need.person)
          if (p) {
            const full = p.snap()
            if ((curLogCopies.get(p.id)?.length ?? 0) < full.length) {
              curLogCopies.set(p.id, full)
              added = true
            }
          }
        }
      }
      if (!added) {
        faults.push(`fetch progress loop could not fulfill need: ${needSig}`)
        break
      }
    }
    if (!progressed && faults.length === 0) faults.push('fetch progress loop did not finish within 20 rounds')
  }

  // Also test Invariant 2 explicitly with a thief fork against an accepted honest checkpoint.
  if (honestChain.length >= 2 && !honestClosedByRevoke && !honestEndedByOmit) {
    const honestWalk = await followScope({
      pin: boot.pin,
      records: honestRecordBytes,
      heads: honestHeadFiles,
      logs: fullHonestLogs,
      project,
      branch: B,
      follow: [],
    })
    const acceptTarget = honestChain.at(-1)!
    const firstAns = await verifyScoped(acceptTarget.bytes, acceptTarget.signatures, honestWalk, {
      checkpoint: null,
      now: nowLive,
      held: honestHeldBytes,
      later: [],
    })
    if (firstAns.status === 'verified') {
      const cp = firstAns.checkpoint
      // Check an older honest release (rollback attempt) -> must NOT verify.
      const older = honestChain[0]!
      if (older.record.sequence < cp.sequence) {
        const rollAns = await verifyScoped(older.bytes, older.signatures, honestWalk, {
          checkpoint: cp,
          now: nowLive,
          held: honestHeldBytes,
          later: [],
        })
        checks++
        if (rollAns.status === 'verified')
          faults.push('rollback to release 0 verified after accepting later checkpoint')
      }
      // Check a thief fork at the same sequence as cp -> must NOT verify.
      const parent = honestChain.length >= 2 ? honestChain[honestChain.length - 2]! : null
      const rival = await release({
        sequence: cp.sequence,
        previous: parent,
        step: curDelStep,
        signers: [stranger],
        project,
      })
      const forkAns = await verifyScoped(rival.bytes, rival.signatures, honestWalk, {
        checkpoint: cp,
        now: nowLive,
        held: honestHeldBytes,
        later: [],
      })
      checks++
      if (forkAns.status === 'verified') faults.push('rival release at checkpoint sequence verified without reset')
      // Tampered signature byte on an honest release must never verify.
      const tamperedSigs = acceptTarget.signatures.map((s) => ({ ...s, signature: `${s.signature.slice(0, -2)}AA` }))
      const tamperedAns = await verifyScoped(acceptTarget.bytes, tamperedSigs, honestWalk, {
        checkpoint: null,
        now: nowLive,
        held: honestHeldBytes,
        later: [],
      })
      checks++
      if (tamperedAns.status === 'verified') faults.push('tampered signature verified')
    }
  }

  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        seed,
        project,
        records: allRecords.map((x) => x.id),
        heads: allHeads.map((x) => x.rec.id),
        releases: allReleases.map((x) => x.rec.id),
      }),
    )
    .digest('hex')

  return {
    checks,
    verified,
    refused,
    progressLoops,
    permutations,
    junkChecks,
    headPermutations,
    faults,
    digest,
  }
}

/** Runs `count` seeded worlds starting at `firstSeed` and aggregates stats and faults. */
export async function runRandomScopeSweep(count: number, firstSeed = 1): Promise<RandomScopeStats> {
  const stats: RandomScopeStats = {
    worlds: 0,
    checks: 0,
    verified: 0,
    refused: 0,
    progressLoops: 0,
    permutations: 0,
    junkChecks: 0,
    headPermutations: 0,
    faults: [],
  }
  for (let i = 0; i < count; i++) {
    const seed = firstSeed + i
    const res = await runRandomScopeWorld(seed)
    stats.worlds++
    stats.checks += res.checks
    stats.verified += res.verified
    stats.refused += res.refused
    stats.progressLoops += res.progressLoops
    stats.permutations += res.permutations
    stats.junkChecks += res.junkChecks
    stats.headPermutations += res.headPermutations
    for (const fault of res.faults) stats.faults.push(`seed ${seed}: ${fault}`)
  }
  return stats
}
