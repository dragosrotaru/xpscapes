/**
 * Shared types, runner and assertion helpers for the shared scope cases (`scope.cases.ts`, `scope.cases.more.ts`,
 * `scope.cases.live.ts`). Node only.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'
import { mergeLogs, verifyLog, type LogState, type OfferedLog, type Signed } from '../../identity/_domain/keylog.ts'
import { recordId } from './record.ts'
import { encodeRelease, type OwnerPolicy, type Release, type ReleaseSignature } from './release.ts'
import type { Step } from './rotation.ts'
import {
  followScope,
  headPlaces,
  holderOf,
  holdHeads,
  loadBootstrap,
  poolHeads,
  verifyScoped,
  type Expected,
  type HeadFile,
  type Need,
  type RootRef,
  type ScopeCheck,
  type ScopeCheckpoint,
  type ScopeWalk,
} from './scope.ts'
import { B, day, release, SW, type HeadRec, type Person, type ReleaseRec } from './scope.testing.ts'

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
export function assertWalk(walk: ScopeWalk, want: { chain: string[]; kept: string[]; pending?: Need[] }): void {
  if (walk.status !== 'valid') assert.fail(`The walk is not valid: ${walk.code} ${walk.reason}`)
  assert.deepStrictEqual(walk.chain, want.chain)
  assert.deepStrictEqual(walk.kept, want.kept.toSorted(compareUtf8))
  assert.equal(walk.ended, null)
  assert.deepStrictEqual([...walk.dropped], [])
  assert.deepStrictEqual(walk.pending, want.pending ?? [])
}

/** The kept head files are these heads, in this order, each with exactly these kept items. */
export async function assertKept(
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

/** The verified answer of a release under a delegate policy, with no warning. */
export const verifiedAnswer = (o: {
  freshness: 'unknown' | 'same' | 'next'
  release: ReleaseRec
  segment: string
  usableUntil: string | null
  policy: OwnerPolicy
  rotation?: string | null
}): ScopeCheck => ({
  status: 'verified',
  freshness: o.freshness,
  checkpoint: {
    id: o.release.id,
    sequence: o.release.record.sequence,
    rotation: o.rotation ?? null,
    segment: o.segment,
  },
  usableUntil: o.usableUntil,
  policy: { ...o.policy, owners: [...o.policy.owners] },
  warnings: [],
})

/** After the fetch of the item that its need names, the reader of a case verifies the release. */
export async function assertFetchEnds(fetched: ReaderInput): Promise<void> {
  const after = await answersOf(fetched)
  assert.equal(after.check.status, 'verified', `After the fetch: ${JSON.stringify(after.check)}`)
}

// ------------------------------------------------------------------ world helpers

/** The time of most readers: day 30 of the world. A fresh head of 14 days ends on day 44. */
export const NOW = day(30)
export const FRESH = day(44)

/** A deterministic statement ID derived from a plain text label. */
export const word = (text: string) => 'stmt1:' + createHash('sha256').update(text).digest('hex')

/** The fields of a reader input that most cases share. */
export const reader = (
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

export const releaseOf = (r: ReleaseRec) => ({ record: r.bytes, signatures: r.signatures })
export const files = (heads: HeadRec[]) => heads.map((h) => h.file)
export const bytesOf = (records: { bytes: Uint8Array }[]) => records.map((r) => r.bytes)

export const cpOf = (
  r: { id: string; record: Release },
  segment: string,
  rotation: string | null = null,
): ScopeCheckpoint => ({
  id: r.id,
  sequence: r.record.sequence,
  rotation,
  segment,
})

/** Signs a release under `step` at `sequence` following `previous`. */
export const signed = (sequence: number, previous: ReleaseRec | string | null, step: Step, by: Person, project = SW) =>
  release({ sequence, previous, step, signers: [by], project })

/** An unsigned release record with deterministic commit digest for held-chain tests. */
export async function bare(
  sequence: number,
  previous: string | null,
  step: Step,
  o: { project?: string; seed?: string } = {},
): Promise<ReleaseRec> {
  const record: Release = {
    v: 1,
    kind: 'release',
    project: o.project ?? SW,
    branch: B,
    commit: {
      algorithm: 'sha1',
      id: createHash('sha1')
        .update(`${o.seed ?? 'bare-case'} ${sequence}`)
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
