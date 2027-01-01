import { describe, expect, it } from 'vitest'
import {
  LOCK_FORMAT,
  MAX_LOCK_BYTES,
  applyLockUpdatePlan,
  planLockUpdate,
  readLockfile,
  readLockfileBytes,
  serializeLockfile,
  type LockEntry,
  type Lockfile,
} from './lock.ts'

const AUTHOR_A = 'keylog1:' + 'a'.repeat(64)
const AUTHOR_B = 'keylog1:' + 'b'.repeat(64)
const VENUE_1 = 'venue1:' + '1'.repeat(64)
const VENUE_2 = 'venue1:' + '2'.repeat(64)
const NODE_1 = 'nodekey1:' + '3'.repeat(64)
const REL_1 = 'stmt1:' + '4'.repeat(64)
const REL_2 = 'stmt1:' + '5'.repeat(64)
const REL_3 = 'stmt1:' + '6'.repeat(64)
const ROT_1 = 'stmt1:' + '7'.repeat(64)
const VENUE_ISSUE = 'stmt1:' + '8'.repeat(64)
const TREE_1 = 'tree1:' + '9'.repeat(64)
const TREE_2 = 'tree1:' + 'c'.repeat(64)
const MANIFEST_1 = 'sha256:' + 'd'.repeat(64)
const MANIFEST_2 = 'sha256:' + 'e'.repeat(64)

function makeEntry(patch: Partial<LockEntry> = {}): LockEntry {
  return {
    ref: '@xpscapes/acid-bassline',
    name: 'acid-bassline',
    kind: 'expression',
    version: '1.2.3',
    author: AUTHOR_A,
    release: REL_1,
    tree: TREE_1,
    manifest: MANIFEST_1,
    license: 'MIT',
    attribution: { author: 'Ada Lovelace', person: AUTHOR_A },
    venue: VENUE_1,
    venueIssue: VENUE_ISSUE,
    channel: 'xpscapes',
    ...patch,
  }
}

function makeLock(entries: LockEntry[] = [makeEntry()]): Lockfile {
  return readLockfile({
    format: LOCK_FORMAT,
    channels: {
      xpscapes: {
        venue: VENUE_1,
        label: 'XP Scapes Official',
        nodeHints: [NODE_1],
      },
    },
    packages: entries,
  })
}

describe('Cryptographic lockfile (xpscapes-lock@1)', () => {
  it('validates and deterministically serializes channels and packages regardless of input order', () => {
    const e1 = makeEntry({ ref: '@xpscapes/zeta-pad', name: 'zeta-pad' })
    const e2 = makeEntry({ ref: '@xpscapes/alpha-kick', name: 'alpha-kick', release: REL_2 })

    const lockA = readLockfile({
      format: LOCK_FORMAT,
      channels: {
        zeta: { venue: VENUE_2 },
        xpscapes: { venue: VENUE_1, nodeHints: [NODE_1] },
      },
      packages: [e1, e2],
    })
    const lockB = readLockfile({
      format: LOCK_FORMAT,
      channels: {
        xpscapes: { venue: VENUE_1, nodeHints: [NODE_1] },
        zeta: { venue: VENUE_2 },
      },
      packages: [e2, e1],
    })

    const serA = serializeLockfile(lockA)
    const serB = serializeLockfile(lockB)
    expect(serA).toBe(serB)

    // nodeHints sorting determinism
    const node2 = 'nodekey1:' + '9'.repeat(64)
    const lockH1 = readLockfile({
      format: LOCK_FORMAT,
      channels: { xpscapes: { venue: VENUE_1, nodeHints: [node2, NODE_1] } },
      packages: [],
    })
    const lockH2 = readLockfile({
      format: LOCK_FORMAT,
      channels: { xpscapes: { venue: VENUE_1, nodeHints: [NODE_1, node2] } },
      packages: [],
    })
    expect(serializeLockfile(lockH1)).toBe(serializeLockfile(lockH2))
    expect(readLockfileBytes(new TextEncoder().encode(serA))).toEqual({
      format: LOCK_FORMAT,
      channels: {
        xpscapes: { venue: VENUE_1, nodeHints: [NODE_1] },
        zeta: { venue: VENUE_2 },
      },
      packages: [e2, e1],
    })
  })

  it('blocks URL node hints, contradictory alias/venue bindings, duplicate refs, unknown fields, and oversize files', () => {
    // URL in channel nodeHints forbidden (VEN-8)
    expect(() =>
      readLockfile({
        format: LOCK_FORMAT,
        channels: { xpscapes: { venue: VENUE_1, nodeHints: ['https://evil.example'] } },
        packages: [],
      }),
    ).toThrow()

    // Alias slug mismatch
    expect(() => makeLock([makeEntry({ ref: '@xpscapes/other-slug', name: 'acid-bassline' })])).toThrow()
    // Alias channel mismatch
    expect(() => makeLock([makeEntry({ channel: 'other' })])).toThrow()
    // Rogue venue contradicting declared channel venue
    expect(() => makeLock([makeEntry({ venue: VENUE_2 })])).toThrow()
    // venueIssue without venue
    expect(() => makeLock([makeEntry({ venue: undefined, venueIssue: VENUE_ISSUE })])).toThrow()
    // Canonical ref author mismatch
    expect(() =>
      makeLock([
        makeEntry({
          ref: `${AUTHOR_B}/acid-bassline`,
          author: AUTHOR_A,
          channel: undefined,
        }),
      ]),
    ).toThrow()
    // Duplicate refs
    expect(() => makeLock([makeEntry(), makeEntry({ release: REL_2 })])).toThrow()
    // attribution.person spoofing mismatch against entry.author
    expect(() => makeLock([makeEntry({ attribution: { author: 'Spoofed', person: AUTHOR_B } })])).toThrow(
      /attribution\.person/,
    )
    // Conflicting digests across distinct ref spellings for same (author, name, version)
    expect(() =>
      makeLock([
        makeEntry({ ref: '@xpscapes/acid-bassline', manifest: MANIFEST_1 }),
        makeEntry({
          ref: `${AUTHOR_A}/acid-bassline`,
          channel: undefined,
          manifest: MANIFEST_2,
        }),
      ]),
    ).toThrow(/Conflicting digests/)
    // Unknown top-level field
    expect(() => readLockfile({ format: LOCK_FORMAT, channels: {}, packages: [], extra: true })).toThrow()
    // Oversize file
    expect(() => readLockfileBytes(new Uint8Array(MAX_LOCK_BYTES + 1).fill(0x20))).toThrow()
  })
})

describe('planLockUpdate & applyLockUpdatePlan security invariants', () => {
  it('classifies add, unchanged, patch, minor, and major updates cleanly', () => {
    const lock = makeLock([
      makeEntry({ ref: '@xpscapes/a-same', name: 'a-same', version: '1.0.0' }),
      makeEntry({ ref: '@xpscapes/b-patch', name: 'b-patch', version: '1.0.0' }),
      makeEntry({ ref: '@xpscapes/c-minor', name: 'c-minor', version: '1.0.0' }),
      makeEntry({ ref: '@xpscapes/d-major', name: 'd-major', version: '1.0.0' }),
    ])

    const plan = planLockUpdate(lock, [
      makeEntry({ ref: '@xpscapes/a-same', name: 'a-same', version: '1.0.0' }),
      makeEntry({ ref: '@xpscapes/b-patch', name: 'b-patch', version: '1.0.1', release: REL_2, tree: TREE_2 }),
      makeEntry({ ref: '@xpscapes/c-minor', name: 'c-minor', version: '1.1.0', release: REL_2, tree: TREE_2 }),
      makeEntry({ ref: '@xpscapes/d-major', name: 'd-major', version: '2.0.0', release: REL_3, tree: TREE_2 }),
      makeEntry({ ref: '@xpscapes/e-new', name: 'e-new', version: '0.1.0', release: REL_3 }),
    ])

    expect(plan.hasBlocked).toBe(false)
    expect(plan.summary).toEqual({ add: 1, unchanged: 1, patch: 1, minor: 1, major: 1, blocked: 0 })

    // Major update refused without allowMajor: true
    expect(() => applyLockUpdatePlan(lock, plan)).toThrow(/allowMajor/)

    const updated = applyLockUpdatePlan(lock, plan, { allowMajor: true })
    expect(updated.packages.length).toBe(5)
    expect(updated.packages.find((p) => p.name === 'd-major')?.version).toBe('2.0.0')
    expect(updated.packages.find((p) => p.name === 'e-new')?.version).toBe('0.1.0')
  })

  it('REFUSES silent author key swap unless verified owner handover evidence is supplied', () => {
    const lock = makeLock()
    const hijacked = makeEntry({
      version: '1.2.4',
      author: AUTHOR_B,
      release: REL_2,
      tree: TREE_2,
      manifest: MANIFEST_2,
      attribution: { author: 'Mallory', person: AUTHOR_B },
    })

    // Without handover -> blocked
    const blockedPlan = planLockUpdate(lock, [hijacked])
    expect(blockedPlan.hasBlocked).toBe(true)
    expect(blockedPlan.actions[0]).toMatchObject({ status: 'blocked', reason: 'author-key-swap' })
    expect(() => applyLockUpdatePlan(lock, blockedPlan)).toThrow(/blocked/)

    // Unverified handover -> still blocked
    const unverifiedPlan = planLockUpdate(lock, [
      { ...hijacked, handover: { fromAuthor: AUTHOR_A, toAuthor: AUTHOR_B, rotation: ROT_1, verified: false } },
    ])
    expect(unverifiedPlan.hasBlocked).toBe(true)
    expect(unverifiedPlan.actions[0]).toMatchObject({ status: 'blocked', reason: 'author-key-swap' })

    // Verified handover -> allowed only with explicit approval
    const handoverPlan = planLockUpdate(lock, [
      { ...hijacked, handover: { fromAuthor: AUTHOR_A, toAuthor: AUTHOR_B, rotation: ROT_1, verified: true } },
    ])
    expect(handoverPlan.hasBlocked).toBe(false)
    expect(handoverPlan.actions[0]).toMatchObject({
      status: 'update',
      change: 'patch',
      requiresExplicitApproval: true,
      handoverRotation: ROT_1,
    })
    expect(() => applyLockUpdatePlan(lock, handoverPlan)).toThrow(/allowHandover/)
    const applied = applyLockUpdatePlan(lock, handoverPlan, { allowHandover: true })
    expect(applied.packages[0]?.author).toBe(AUTHOR_B)
  })

  it('REFUSES same-version digest equivocation, downgrades, range violations, and kind changes', () => {
    const lock = makeLock()

    // Equivocation: same 1.2.3 version with altered manifest digest
    const equiv = planLockUpdate(lock, [makeEntry({ manifest: MANIFEST_2 })])
    expect(equiv.hasBlocked).toBe(true)
    expect(equiv.actions[0]).toMatchObject({ status: 'blocked', reason: 'digest-mismatch-same-version' })

    // Downgrade: 1.2.3 -> 1.2.2
    const down = planLockUpdate(lock, [makeEntry({ version: '1.2.2', release: REL_2 })])
    expect(down.hasBlocked).toBe(true)
    expect(down.actions[0]).toMatchObject({ status: 'blocked', reason: 'downgrade', change: 'downgrade' })

    // Range violation: 1.3.0 against ~1.2.3
    const outOfRange = planLockUpdate(lock, [makeEntry({ version: '1.3.0', release: REL_2 })], {
      ranges: { '@xpscapes/acid-bassline': '~1.2.3' },
    })
    expect(outOfRange.hasBlocked).toBe(true)
    expect(outOfRange.actions[0]).toMatchObject({ status: 'blocked', reason: 'range-mismatch' })

    // Kind mutation: expression -> plugin
    const kindSwap = planLockUpdate(lock, [makeEntry({ kind: 'plugin', version: '1.2.4', release: REL_2 })])
    expect(kindSwap.hasBlocked).toBe(true)
    expect(kindSwap.actions[0]).toMatchObject({ status: 'blocked', reason: 'kind-mismatch' })

    // Range violation on ADD candidate (P1-1)
    const addOutOfRange = planLockUpdate(
      lock,
      [makeEntry({ ref: '@xpscapes/new-voice', name: 'new-voice', version: '2.0.0', release: REL_2 })],
      { ranges: { '@xpscapes/new-voice': '^1.0.0' } },
    )
    expect(addOutOfRange.hasBlocked).toBe(true)
    expect(addOutOfRange.actions[0]).toMatchObject({ status: 'blocked', reason: 'range-mismatch' })

    // Stale plan TOCTOU rejection in applyLockUpdatePlan (P1-2)
    const patchPlan = planLockUpdate(lock, [makeEntry({ version: '1.2.4', release: REL_2 })])
    const mutatedLock = makeLock([makeEntry({ version: '1.2.4', release: REL_3 })])
    expect(() => applyLockUpdatePlan(mutatedLock, patchPlan)).toThrow(/Stale lock update plan/)

    // Forged plan with hasBlocked: false still rejected per-action (P1-2)
    expect(() => applyLockUpdatePlan(lock, { ...down, hasBlocked: false })).toThrow(/blocked/)

    // Duplicate add against already-existing lock entry rejected (P1-2)
    const addPlan = planLockUpdate(makeLock([]), [makeEntry()])
    expect(() => applyLockUpdatePlan(lock, addPlan)).toThrow(/already exists/)

    // Malformed candidate validated before sorting (P2)
    expect(() => planLockUpdate(lock, [{ ref: 123 } as unknown as LockEntry])).toThrow()
  })
})
