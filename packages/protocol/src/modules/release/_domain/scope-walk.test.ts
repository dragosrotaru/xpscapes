import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { testKey } from '../../identity/_domain/testing.ts'
import { encodeRecord, recordId } from './record.ts'
import { change, Person, type Rec } from './rotation.testing.ts'
import type { PolicyRotation } from './rotation.ts'
import {
  carryKeylogText,
  carryRecordText,
  followScope,
  LIMIT_HEADS_TEXT,
  LIMIT_RECORDS_TEXT,
  limitTopText,
  noRoleText,
  noRootText,
  ROOT_ROLE_TEXT,
  roleNameText,
  rootWalkText,
  scopeConflictText,
  scopeSlot,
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
  ids,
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
  scopeRecOf,
  stepOf,
  SW,
  valid,
  walkOf,
  type ReleaseRec,
  type ScopeRec,
} from './scope.testing.ts'

const SLOW = { timeout: 120_000 }
const word = (text: string) => 'stmt1:' + createHash('sha256').update(text).digest('hex')

/** The answer of a walk that is not valid, in the exact form of the interface. */
const refusal = (status: string, code: string, reason: string, need: unknown[] = [], rivals: string[] = []) => ({
  status,
  code,
  reason,
  need,
  ids: rivals,
  input: expect.any(Object),
})

/** `n` byte strings that are no record. */
const junkBytes = (n: number) => Array.from({ length: n }, (_, i) => new Uint8Array([i % 256, Math.floor(i / 256)]))

/** One entry for each 64 records: an entry holds at most 64 anchor items. */
async function anchorMany(owner: Awaited<ReturnType<typeof person>>, records: (ScopeRec | Rec)[]) {
  for (let i = 0; i < records.length; i += 64) await anchorAll(owner, records.slice(i, i + 64))
}

/** A walk in a form that a test compares: maps as sorted entries, bytes as hex. */
function plain(walk: ScopeWalk): unknown {
  const { input: _input, ...rest } = walk
  return JSON.parse(
    JSON.stringify(rest, (_key, value: unknown) =>
      value instanceof Map
        ? [...value.entries()]
        : value instanceof Uint8Array
          ? Buffer.from(value).toString('hex')
          : value,
    ),
  )
}

/** `n` well-formed grants of version `rootVersion` after `previous`, each with another end. */
function grants(
  w: Awaited<ReturnType<typeof base>>,
  n: number,
  o: { rootVersion?: number; previous?: (i: number) => string } = {},
) {
  return Promise.all(
    Array.from({ length: n }, (_, i) =>
      grant({
        root: w.RR,
        previous: o.previous ? o.previous(i) : w.G.id,
        rootVersion: o.rootVersion ?? 1,
        delegate: w.D,
        rotation: bounds([w.Ann, w.Bea]),
        expires: day(300 + i),
      }),
    ),
  )
}

/** A chain of `n` renewals after `first`, each the previous of the next. */
async function renewals(first: ScopeRec<import('./scope.ts').ScopeGrant>, n: number, rootVersion = 1) {
  const list = [first]
  for (let i = 0; i < n; i++)
    list.push(
      await renewal({
        live: first,
        previous: list.at(-1)!,
        expires: day(366 + i),
        rootVersion,
      }),
    )
  return list
}

describe('the role of the project and the pin of the root', () => {
  it('refuses a project with no role prefix with the text of no role', async () => {
    const w = await base()
    expect(await w.read({ records: [w.G], project: 'project1:aurora' })).toEqual(
      refusal('invalid', 'D-ROLE', noRoleText('project1:aurora')),
    )
  })

  it('refuses a role prefix with a name that is not valid, and never reads it as a plain project', async () => {
    const w = await base()
    for (const project of ['software:Cli', 'registry:', 'software:-x'])
      expect(await w.read({ records: [w.G], project })).toEqual(refusal('invalid', 'D-ROLE', roleNameText(project)))
  })

  it('reads a project of each role', async () => {
    const w = await base()
    const reg = await grant({
      root: w.RR,
      previous: null,
      delegate: w.D,
      expires: day(300),
      project: REG,
    })
    await anchorAll(w.O, [reg])
    expect(valid(await w.read({ records: [w.G, reg] })).chain).toEqual([w.G.id])
    expect(valid(await w.read({ records: [w.G, reg], project: REG })).chain).toEqual([reg.id])
  })

  it('answers cannot-verify with no need when the program holds no root', async () => {
    const w = await base()
    expect(await w.read({ records: [w.G], pin: null })).toEqual(refusal('cannot-verify', 'D-NO-ROOT', noRootText(SW)))
  })

  it('tests the role before the pin, and the pin before the limits', async () => {
    const w = await base()
    expect((await w.read({ records: [w.G], pin: null, project: 'xpscapes' })).status).toBe('invalid')
    const junk = Array.from({ length: 257 }, (_, i) => new Uint8Array([i % 256, 7]))
    expect(await w.read({ records: junk, pin: null })).toEqual(refusal('cannot-verify', 'D-NO-ROOT', noRootText(SW)))
  })

  it('refuses a pinned root place with a role prefix, valid or not', async () => {
    const w = await base()
    for (const project of [SW, 'registry:Bad'])
      expect(await w.read({ records: [w.G], pin: { ...w.boot.pin, project } })).toEqual(
        refusal('invalid', 'D-ROLE', ROOT_ROLE_TEXT),
      )
  })
})

describe('the two limits of the input', () => {
  it('reads 256 records, junk included, and refuses 257 with the first text', async () => {
    const w = await base()
    expect(valid(await w.read({ records: [w.G, ...junkBytes(255)] })).chain).toEqual([w.G.id])
    expect(await w.read({ records: [w.G, ...junkBytes(256)] })).toEqual(
      refusal('cannot-verify', 'D-LIMIT', LIMIT_RECORDS_TEXT),
    )
    expect(LIMIT_RECORDS_TEXT).toBe(
      'The reader got more than 256 records. This is the limit. Remove the files that do not belong.',
    )
  })

  it('reads 64 heads and refuses 65 with the second text', async () => {
    const w = await base()
    const h = await w.hd(w.G)
    expect(valid(await w.read({ records: [w.G], heads: Array(64).fill(h) })).heads).toHaveLength(1)
    expect(await w.read({ records: [w.G], heads: Array(65).fill(h) })).toEqual(
      refusal('cannot-verify', 'D-LIMIT', LIMIT_HEADS_TEXT),
    )
    expect(LIMIT_HEADS_TEXT).toBe(
      'The reader got more than 64 heads. This is the limit. Remove the files that do not belong.',
    )
  })

  it('names only the first limit passed: the records before the heads', async () => {
    const w = await base()
    const h = await w.hd(w.G)
    const junk = Array.from({ length: 300 }, (_, i) => new Uint8Array([i % 256, 1, Math.floor(i / 256)]))
    expect((await w.read({ records: junk, heads: Array(70).fill(h) })) as unknown).toEqual(
      refusal('cannot-verify', 'D-LIMIT', LIMIT_RECORDS_TEXT),
    )
  })

  it('tests the limits before the walk of the root', async () => {
    const w = await base()
    const pin = {
      ...w.boot.pin,
      first: { ...w.boot.pin.first, id: 'policy1:' + '0'.repeat(64) },
    }
    const junk = Array.from({ length: 257 }, (_, i) => new Uint8Array([i % 256, 3, Math.floor(i / 256)]))
    expect(await w.read({ records: junk, pin })).toEqual(refusal('cannot-verify', 'D-LIMIT', LIMIT_RECORDS_TEXT))
  })
})

describe('the walk of owners of the root', SLOW, () => {
  it('gives the answer of a root walk that is not valid with the prefix of the root', async () => {
    const w = await base()
    const pin = {
      ...w.boot.pin,
      first: { ...w.boot.pin.first, id: 'policy1:' + '0'.repeat(64) },
    }
    expect(await w.read({ records: [w.G], pin })).toEqual(
      refusal('invalid', 'D-ROOT', rootWalkText('The first policy does not have the ID of its content.')),
    )
    expect(rootWalkText('x.')).toBe('The root: x.')
  })

  it('gives a conflict of the root walk with the IDs of the rival changes; follow ends it', async () => {
    const O = await person('O'),
      O2 = await person('O2'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([O, O2], 1, [H])
    const boot = await bootstrap(rf, [O, O2, H])
    const D = await policy([Ann], 1)
    const G = await grant({
      root: rootRef(rf),
      previous: null,
      delegate: D,
      expires: day(300),
    })
    await anchorAll(O, [G])
    const X = await rootChange({
      before: firstStep(rf),
      owners: [O],
      threshold: 1,
      heads: [H],
      carry: [carry(G)],
    })
    const Y = await rootChange({
      before: firstStep(rf),
      owners: [O2],
      threshold: 1,
      heads: [H],
      carry: [carry(G)],
    })
    await anchorAll(O, [X])
    await anchorAll(O2, [Y])
    const view = { pin: boot.pin, logs: [O, O2, H, Ann], records: [G, X, Y] }
    const { walk } = await walkOf(view)
    const rivals = [X.id, Y.id].toSorted()
    expect(walk).toMatchObject({
      status: 'conflict',
      code: 'D-ROOT',
      need: [],
      ids: rivals,
    })
    expect((walk as { reason: string }).reason.startsWith('The root: ')).toBe(true)
    const chosen = valid((await walkOf({ ...view, follow: [X.id] })).walk)
    expect(chosen.rootSteps.at(-1)!.rotation).toBe(X.id)
    expect(chosen.chain).toEqual([G.id])
  })

  it('gives a root walk that cannot verify with its needs', async () => {
    const w = await base()
    const changes = await Promise.all(
      Array.from({ length: 65 }, (_, i) =>
        change({
          before: firstStep(w.rootFirst),
          owners: [w.O],
          threshold: 1,
          from: i + 1,
          project: ROOT,
          branch: B,
          extra: { headSigners: { owners: ids([w.H]), threshold: 1 } },
        }),
      ),
    )
    const walk = await w.read({ records: [w.G, ...changes] })
    expect(walk).toMatchObject({
      status: 'cannot-verify',
      code: 'D-ROOT',
      need: [],
      ids: [],
    })
    expect((walk as { reason: string }).reason).toBe(
      rootWalkText(
        'The reader got more than 64 changes of owners for branch main. This is the limit. Remove the owners files that do not belong.',
      ),
    )
  })

  it('takes the top step of the root walk as the top of the reader', async () => {
    const w = await base()
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const without = valid(await w.read({ records: [w.G, ch] }))
    expect(without.rootSteps).toHaveLength(1)
    await anchorAll(w.O, [ch])
    const walk = valid(await w.read({ records: [w.G, ch] }))
    expect(walk.rootSteps.map((s) => s.rotation)).toEqual([null, ch.id])
    expect(walk.root).toEqual(w.RR)
  })
})

describe('the forms of the records and the heads', SLOW, () => {
  it('ignores junk even when the root owners approved it, before any count or need', async () => {
    const w = await base()
    const other = await grant({
      root: { ...w.RR, chain: w.D.id },
      previous: null,
      delegate: w.D,
      expires: day(300),
    })
    const reg = await grant({
      root: w.RR,
      previous: w.G.id,
      delegate: w.D,
      expires: day(300),
      project: REG,
    })
    const dev = await grant({
      root: w.RR,
      previous: w.G.id,
      delegate: w.D,
      expires: day(300),
      branch: 'dev',
    })
    const high = await scopeRecOf({
      ...w.G.record,
      previous: w.G.id,
      rootVersion: 70_000,
    })
    const chained = await scopeRecOf({
      ...w.G.record,
      previous: w.G.id,
      delegate: { ...w.G.record.delegate, chain: w.D.id } as never,
    })
    const fourth = encodeRecord({
      ...(w.G.record as never as Record<string, never>),
      previous: w.G.id,
      root: { ...w.RR, x: 'y' },
    } as never)
    const fourthAnchor = {
      id: await recordId('stmt1', fourth),
      slot: await scopeSlot({ ...w.G.record, previous: w.G.id }),
    }
    // 70 records of a junk form in the top version: no limit, no count.
    const many = await Promise.all(
      Array.from({ length: 70 }, (_, i) =>
        scopeRecOf({
          ...w.G.record,
          previous: w.G.id,
          rootVersion: 70_001 + i,
        }),
      ),
    )
    await anchorAll(w.O, [other, reg, dev, high, chained, fourthAnchor])
    await anchorMany(w.O, many)
    const walk = valid(
      await w.read({
        records: [new Uint8Array([1, 2, 3]), other, reg, dev, high, chained, fourth, ...many, w.G],
      }),
    )
    expect([...walk.records.keys()]).toEqual([w.G.id])
    expect(walk.chain).toEqual([w.G.id])
    expect(walk.kept).toEqual([w.G.id])
    expect(walk.pending).toEqual([])
  })

  it('sets a record above the top aside: no limit, no drop, never on the chain, one advice need', async () => {
    const w = await base()
    const above = await grants(w, 65, { rootVersion: 2 })
    await anchorMany(w.O, above.slice(0, 3))
    const walk = valid(await w.read({ records: [w.G, ...above] }))
    expect(walk.chain).toEqual([w.G.id])
    expect(walk.kept).toEqual([w.G.id])
    expect(walk.records.size).toBe(66)
    expect(walk.pending).toEqual([{ kind: 'change', version: 2 }])
  })

  it('gives no advice need with no record above the top', async () => {
    const w = await base()
    expect(valid(await w.read({ records: [w.G] })).pending).toEqual([])
  })

  it('counts no record of an older version toward the limit: only the carry path is read', async () => {
    const w = await base()
    const Q = await person('Q'),
      H8 = await person('H8', 'ed25519')
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [Q],
      threshold: 1,
      heads: [w.H, H8],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const old = await grants(w, 65, { previous: (i) => word('old ' + i) })
    await anchorMany(w.O, old)
    const walk = valid(
      await w.read({
        records: [w.G, ch, ...old],
        logs: [w.O, w.H, w.Ann, w.Bea, Q, H8],
      }),
    )
    expect(walk.chain).toEqual([w.G.id])
    expect(walk.kept).toEqual([])
    expect(walk.records.size).toBe(66)
    expect(walk.pending).toEqual([])
  })

  it('in the top version, keeps 64 records without a drop, also the records that nobody counts', async () => {
    const w = await base()
    const loose = await grants(w, 63)
    const walk = valid(await w.read({ records: [w.G, ...loose] }))
    expect(walk.kept).toEqual([w.G.id, ...loose.map((g) => g.id)].toSorted())
    expect(walk.chain).toEqual([w.G.id])
  })

  it('over 64, drops each record of the top version that no owner counts, and keeps the records before the drop', async () => {
    const w = await base()
    const loose = await grants(w, 64)
    const walk = valid(await w.read({ records: [...loose, w.G] }))
    expect(walk.kept).toEqual([w.G.id])
    expect(walk.chain).toEqual([w.G.id])
    expect(walk.records.size).toBe(65)
  })

  it('drops a record that an owner approved second in its slot, after a rival', async () => {
    const w = await base()
    const filled = await grants(w, 62, { previous: (i) => word('fill ' + i) })
    const X = word('x')
    const rival = await grant({
      root: w.RR,
      previous: X,
      delegate: w.D,
      expires: day(300),
    })
    const A = await grant({
      root: w.RR,
      previous: X,
      delegate: w.D,
      expires: day(200),
    })
    await anchorAll(w.O, filled)
    await anchorAll(w.O, [rival])
    await anchorAll(w.O, [A])
    const walk = valid(await w.read({ records: [w.G, ...filled, rival, A] }))
    expect(walk.kept).toHaveLength(64)
    expect(walk.kept).not.toContain(A.id)
    expect(walk.kept).toContain(rival.id)
  })

  it('answers the limit of the root owners when more than 64 counted records of the top version remain', async () => {
    const w = await base()
    const chain = await renewals(w.G, 64)
    await anchorMany(w.O, chain.slice(1))
    expect(await w.read({ records: chain })).toEqual(
      refusal('cannot-verify', 'D-LIMIT', limitTopText(SW, B), [{ kind: 'change', version: 2 }]),
    )
    expect(limitTopText(SW, B)).toBe(
      'The root owners approved more than 64 records of software:xp-cli main in one version of the root. If this reader holds an old copy of the root, get its newer changes: xpscapes verify --fetch. Else tell the root owners: only a change of owners of the root can move past this.',
    )
    const ok = valid(await w.read({ records: chain.slice(0, 64) }))
    expect(ok.chain).toHaveLength(64)
  })

  it('gives the limit of the root owners the pending needs of the root walk first, then the next change of the root', async () => {
    // A reader that is behind the root: the next change adds an owner whose key log the reader lacks.
    const w = await base()
    const Q = await person('Q')
    const next = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Q],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [next])
    const chain = await renewals(w.G, 64)
    await anchorMany(w.O, chain.slice(1))
    const walk = await w.read({ records: [...chain, next] })
    expect(walk).toEqual(
      refusal('cannot-verify', 'D-LIMIT', limitTopText(SW, B), [
        { kind: 'keylog', person: Q.id },
        { kind: 'change', version: 2 },
      ]),
    )
    // With the key log of the new owner the root walk takes the change: it carries G, and the other records are void.
    const ahead = valid(await w.read({ records: [...chain, next], logs: [w.O, w.H, w.Ann, w.Bea, w.Cy, Q] }))
    expect(ahead.rootSteps).toHaveLength(2)
    expect(ahead.chain).toEqual([w.G.id])
  })

  it('keeps the heads of this root in exact form, one item for each head ID, the items of its copies pooled', async () => {
    const w = await base()
    const K = await person('K', 'ed25519')
    const scopes = [headScope(w.G)]
    const byH = await head({
      root: w.RR,
      scopes,
      expires: day(20),
      by: [w.H],
      signers: [w.H, K],
    })
    const byK = await head({
      root: w.RR,
      scopes,
      expires: day(20),
      by: [K],
      signers: [w.H, K],
    })
    const plainHead = await w.hd(w.G)
    const otherRoot = await head({
      root: { ...w.RR, chain: w.D.id },
      scopes,
      expires: day(20),
      by: [w.H],
    })
    const extraKey = { ...plainHead.file, more: 1 } as never
    const badBytes = {
      bytes: new Uint8Array([5]),
      signatures: plainHead.file.signatures,
    }
    expect(byH.id).toBe(byK.id)
    const walk = valid(
      await w.read({
        records: [w.G],
        heads: [byK, plainHead, otherRoot, byH, byK, extraKey, badBytes],
      }),
    )
    expect(walk.heads.map((h) => h.id)).toEqual([byH.id, plainHead.id].toSorted())
    const pooled = walk.heads.find((h) => h.id === byH.id)!
    expect(pooled.signatures).toEqual(
      [...byH.file.signatures, ...byK.file.signatures].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
    )
    expect(pooled.head).toEqual(byH.record)
  })
})

/** The worlds of a restart: version 2 holds a revoke and a grant that breaks the rule after a revoke. */
async function restartWorld() {
  const O = await person('O'),
    H = await person('H', 'ed25519'),
    K = await person('K', 'ed25519')
  const Ann = await person('Ann'),
    Mal = await person('Mal')
  const rf = await rootPolicy([O], 1, [H])
  const boot = await bootstrap(rf, [O, H])
  const RR = rootRef(rf)
  const D = await policy([Ann], 1),
    Dc = await policy([Mal], 1)
  const [r0] = await releases(1, firstStep(D), Ann)
  const G = await grant({
    root: RR,
    previous: null,
    delegate: D,
    expires: day(365),
  })
  await anchorAll(O, [G])
  const ch1 = await rootChange({
    before: firstStep(rf),
    owners: [O],
    threshold: 1,
    heads: [H, K],
    carry: [carry(G)],
  })
  await anchorAll(O, [ch1])
  const Rv = await revoke({
    root: RR,
    previous: G,
    rootVersion: 2,
    through: r0!,
  })
  const S = await grant({
    root: RR,
    previous: Rv,
    rootVersion: 2,
    through: r0!,
    delegate: Dc,
    expires: day(300),
  })
  await anchorAll(O, [Rv, S])
  const ch2 = await rootChange({
    before: await stepOf(ch1),
    owners: [O],
    threshold: 1,
    heads: [H],
    carry: [carry(S)],
  })
  await anchorAll(O, [ch2])
  const read = async (records: (ScopeRec | Rec)[]) =>
    (await walkOf({ pin: boot.pin, logs: [O, H, K, Ann, Mal], records })).walk
  return { O, H, K, RR, Dc, r0: r0!, G, ch1, Rv, S, ch2, read }
}

/** A chain of `length` records of version 1 and a change of the root that carries its last record. */
async function pathWorld(length: number) {
  const w = await base()
  const H8 = await person('H8', 'ed25519')
  const chain = await renewals(w.G, length - 1)
  await anchorMany(w.O, chain.slice(1))
  const ch = await rootChange({
    before: firstStep(w.rootFirst),
    owners: [w.O],
    threshold: 1,
    heads: [w.H, H8],
    carry: [carry(chain.at(-1)!)],
  })
  await anchorAll(w.O, [ch])
  const readRaw = (records: (ScopeRec | Rec)[]) => w.read({ records, logs: [w.O, w.H, w.Ann, w.Bea, w.Cy, H8] })
  const read = async (records: (ScopeRec | Rec)[]) => valid(await readRaw(records))
  return { chain, ch, read, readRaw }
}

describe('the chain, version by version', SLOW, () => {
  it('a change of the root that leaves the scope out voids its records; a new grant starts the chain again', async () => {
    const w = await base()
    const r4 = await w.publish(5)
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [],
    })
    await anchorAll(w.O, [ch])
    const before = valid(await w.read({ records: [w.G, ch] }))
    expect(before.chain).toEqual([])
    expect(before.segments).toEqual([])
    expect([...before.dropped]).toEqual([[w.G.id, ch.id]])
    expect(before.ended).toBeNull()
    const Grestart = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      through: r4,
      delegate: w.D,
      expires: day(300),
    })
    await anchorAll(w.O, [Grestart])
    const after = valid(await w.read({ records: [w.G, ch, Grestart] }))
    expect(after.chain).toEqual([Grestart.id])
    expect(after.segments).toMatchObject([{ opener: Grestart.id, start: 5, after: r4.id, end: null }])
    expect([...after.dropped]).toEqual([[w.G.id, ch.id]])
  })

  it('maps each voided record to the last change that left the scope out', async () => {
    const w = await base()
    const H9 = await person('H9', 'ed25519')
    const ch1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [],
    })
    await anchorAll(w.O, [ch1])
    const ch2 = await rootChange({
      before: await stepOf(ch1),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, H9],
      carry: [],
    })
    await anchorAll(w.O, [ch2])
    const walk = valid(
      await w.read({
        records: [w.G, ch1, ch2],
        logs: [w.O, w.H, w.Ann, w.Bea, w.Cy, H9],
      }),
    )
    expect([...walk.dropped]).toEqual([[w.G.id, ch2.id]])
  })

  it('a change that carries the tip adds its path, and the chain goes on at the top', async () => {
    const w = await base()
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const Gtop = await renewal({
      live: w.G,
      previous: w.G,
      expires: day(500),
      rootVersion: 2,
    })
    await anchorAll(w.O, [Gtop])
    const walk = valid(await w.read({ records: [Gtop, ch, w.G] }))
    expect(walk.chain).toEqual([w.G.id, Gtop.id])
    expect(walk.kept).toEqual([Gtop.id])
    expect(walk.segments).toMatchObject([{ opener: w.G.id, live: Gtop.id, start: 0, end: null }])
    expect([...walk.dropped]).toEqual([])
  })

  it('needs a record of the carry path that the reader does not hold', async () => {
    const w = await base()
    const X = await renewal({ live: w.G, previous: w.G, expires: day(400) })
    const Y = await renewal({ live: w.G, previous: X, expires: day(410) })
    await anchorAll(w.O, [X, Y])
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(Y)],
    })
    await anchorAll(w.O, [ch])
    expect(await w.read({ records: [w.G, Y, ch] })).toEqual(
      refusal('cannot-verify', 'D-CARRY-NEED', carryRecordText(ch.id, Y.id, X.id), [{ kind: 'record', id: X.id }]),
    )
    expect(carryRecordText('c', 't', 'i')).toBe('The change c of the root carries t. This reader does not hold i.')
    expect(valid(await w.read({ records: [w.G, X, Y, ch] })).chain).toEqual([w.G.id, X.id, Y.id])
  })

  it('ends the chain at held bytes that are not a grant or a revoke of this root and scope, and never asks for them', async () => {
    const w = await base()
    const J = encodeRecord({
      ...(w.G.record as never as Record<string, never>),
      previous: w.G.id,
      rootVersion: 0,
    } as never)
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [{ project: SW, branch: B, tip: await recordId('stmt1', J) }],
    })
    await anchorAll(w.O, [ch])
    const walk = valid(await w.read({ records: [w.G, J, ch] }))
    expect(walk.ended).toBe(ch.id)
    expect(walk.chain).toEqual([])
    // Without the bytes the reader asks for them.
    const id = await recordId('stmt1', J)
    expect(await w.read({ records: [w.G, ch] })).toMatchObject({
      status: 'cannot-verify',
      code: 'D-CARRY-NEED',
      need: [{ kind: 'record', id }],
    })
  })

  it('ends the chain at a path record of another version, and keeps the chain before it', async () => {
    const w = await base()
    const Z = await person('Z')
    const X1 = await revoke({ root: w.RR, previous: w.G, through: null })
    const ch1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Z],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch1])
    const ch2 = await rootChange({
      before: await stepOf(ch1),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(X1)],
    })
    await anchorAll(w.O, [ch2])
    const walk = valid(
      await w.read({
        records: [w.G, X1, ch1, ch2],
        logs: [w.O, w.H, w.Ann, w.Bea, Z],
      }),
    )
    expect(walk.chain).toEqual([w.G.id])
    expect(walk.ended).toBe(ch2.id)
    expect(walk.segments).toMatchObject([{ opener: w.G.id, end: null }])
  })

  it('ends the chain at a path that reaches the start while the chain has a tip; on an empty chain it is read', async () => {
    const w = await base()
    const Z = await person('Z'),
      Mal = await person('Mal')
    const Dc = await policy([Mal], 1)
    const ch1 = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Z],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch1])
    const N = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      delegate: Dc,
      expires: day(365),
    })
    await anchorAll(w.O, [N])
    const ch2 = await rootChange({
      before: await stepOf(ch1),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(N)],
    })
    await anchorAll(w.O, [ch2])
    const walk = valid(
      await w.read({
        records: [w.G, N, ch1, ch2],
        logs: [w.O, w.H, w.Ann, Mal, Z],
      }),
    )
    expect(walk.chain).toEqual([w.G.id])
    expect(walk.ended).toBe(ch2.id)
    // With the change 1 -> 2 leaving the scope out, the chain is empty at the carry of N: the path is read.
    const v = await base()
    const N2 = await grant({
      root: v.RR,
      previous: null,
      rootVersion: 2,
      delegate: Dc,
      expires: day(365),
    })
    const omit = await rootChange({
      before: firstStep(v.rootFirst),
      owners: [v.O, Z],
      threshold: 1,
      heads: [v.H, v.Cy],
      carry: [],
    })
    await anchorAll(v.O, [omit, N2])
    const ch3 = await rootChange({
      before: await stepOf(omit),
      owners: [v.O],
      threshold: 1,
      heads: [v.H],
      carry: [carry(N2)],
    })
    await anchorAll(v.O, [ch3])
    const restarted = valid(
      await v.read({
        records: [v.G, N2, omit, ch3],
        logs: [v.O, v.H, v.Ann, Mal, Z, v.Cy],
      }),
    )
    expect(restarted.chain).toEqual([N2.id])
    expect(restarted.ended).toBeNull()
  })

  it('reads a carry path of 64 records and ends the chain at a 65th, before it looks the record up', async () => {
    const at64 = await pathWorld(64)
    const ok = await at64.read([...at64.chain, at64.ch])
    expect(ok.chain).toHaveLength(64)
    expect(ok.ended).toBeNull()
    const at65 = await pathWorld(65)
    const long = await at65.read([...at65.chain, at65.ch])
    expect(long.ended).toBe(at65.ch.id)
    expect(long.chain).toEqual([])
    // The 65th record back is not held: the length ends the chain, with no need.
    const short = await at65.read([...at65.chain.slice(1), at65.ch])
    expect(short.ended).toBe(at65.ch.id)
    // On a path of 64 records the first one is looked up: when the reader does not hold it, it is a need.
    const missing = at64.chain[0]!.id
    const need = await at64.readRaw([...at64.chain.slice(1), at64.ch])
    expect(need).toEqual(
      refusal('cannot-verify', 'D-CARRY-NEED', carryRecordText(at64.ch.id, at64.chain[63]!.id, missing), [
        { kind: 'record', id: missing },
      ]),
    )
  })

  it('ends the chain at a path record after a revoke that is not a grant with no cut, and keeps the records before', async () => {
    const w = await base()
    const rels = await releases(3, w.s1, w.Ann)
    const R1 = await revoke({ root: w.RR, previous: w.G, through: rels[2]! })
    const Sx = await grant({
      root: w.RR,
      previous: R1,
      through: rels[2]!,
      delegate: w.Dc,
      expires: day(300),
    })
    await anchorAll(w.O, [R1, Sx])
    const H9 = await person('H9', 'ed25519')
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, H9],
      carry: [carry(Sx)],
    })
    await anchorAll(w.O, [ch])
    const walk = valid(
      await w.read({
        records: [w.G, R1, Sx, ch],
        logs: [w.O, w.H, w.Ann, w.Bea, w.Cy, H9],
      }),
    )
    expect(walk.chain).toEqual([w.G.id, R1.id])
    expect(walk.ended).toBe(ch.id)
    expect(walk.segments).toMatchObject([
      {
        opener: w.G.id,
        start: 0,
        end: 2,
        endId: rels[2]!.id,
        closedBy: 'revoke',
      },
    ])
  })

  it('ends the chain at a path record whose cut is below the start of the open segment', async () => {
    const w = await base()
    const rels = await releases(50, w.s1, w.Ann)
    const Gnext = await grant({
      root: w.RR,
      previous: w.G,
      through: rels[40]!,
      delegate: w.Dc,
      expires: day(300),
    })
    const Glast = await grant({
      root: w.RR,
      previous: Gnext,
      through: rels[30]!,
      delegate: await policy([w.Ann], 1),
      expires: day(300),
    })
    await anchorAll(w.O, [Gnext, Glast])
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(Glast)],
    })
    await anchorAll(w.O, [ch])
    const walk = valid(await w.read({ records: [w.G, Gnext, Glast, ch] }))
    expect(walk.chain).toEqual([w.G.id, Gnext.id])
    expect(walk.ended).toBe(ch.id)
  })

  it('needs newer key logs for a path record whose approval a fetch can complete; junk of a later version changes nothing', async () => {
    const X = await person('X'),
      Y = await person('Y'),
      H = await person('H', 'ed25519'),
      Ann = await person('Ann')
    const rf = await rootPolicy([X], 1, [H])
    const boot = await bootstrap(rf, [X, H])
    const RR = rootRef(rf)
    const D = await policy([Ann], 1)
    const G = await grant({
      root: RR,
      previous: null,
      delegate: D,
      expires: day(365),
    })
    const ch = await rootChange({
      before: firstStep(rf),
      owners: [X, Y],
      threshold: 1,
      heads: [H],
      carry: [carry(G)],
    })
    await anchorAll(X, [ch])
    const xOld = X.snap()
    await anchorAll(X, [G])
    const junk = await Promise.all(
      Array.from({ length: 65 }, (_, i) =>
        grant({
          root: RR,
          previous: G,
          rootVersion: 2,
          delegate: D,
          expires: day(300 + i),
        }),
      ),
    )
    const read = async (xlog: typeof xOld, extra: ScopeRec[]) =>
      (
        await walkOf({
          pin: boot.pin,
          logs: [xlog, Y, H, Ann],
          records: [G, ch, ...extra],
        })
      ).walk
    const want = refusal('cannot-verify', 'D-CARRY-NEED', carryKeylogText(0, 1, G.id, [X.id]), [
      { kind: 'keylog', person: X.id },
    ])
    expect(await read(xOld, [])).toEqual(want)
    expect(await read(xOld, junk)).toEqual(want)
    expect(valid(await read(X.log, junk)).chain).toEqual([G.id])
    expect(carryKeylogText(1, 2, 'g', ['a', 'b'])).toBe(
      '1 of 2 owners of the root approved g. This reader needs a newer key log of a, b. Get them: xpscapes verify --fetch.',
    )
  })

  it('needs the key log of an owner whose log the reader lacks, and of an owner with no item in the slot', async () => {
    const X = await person('X'),
      Y = await person('Y'),
      H = await person('H', 'ed25519'),
      K = await person('K', 'ed25519')
    const Ann = await person('Ann')
    const rf = await rootPolicy([X, Y], 1, [H])
    const boot = await bootstrap(rf, [X, Y, H])
    const RR = rootRef(rf)
    const G = await grant({
      root: RR,
      previous: null,
      delegate: await policy([Ann], 1),
      expires: day(365),
    })
    const ch = await rootChange({
      before: firstStep(rf),
      owners: [X, Y],
      threshold: 1,
      heads: [H, K],
      carry: [carry(G)],
    })
    await anchorAll(X, [ch])
    const owners = ids([X, Y])
    expect((await walkOf({ pin: boot.pin, logs: [X, H, Ann], records: [G, ch] })).walk).toEqual(
      refusal(
        'cannot-verify',
        'D-CARRY-NEED',
        carryKeylogText(0, 1, G.id, owners),
        owners.map((id) => ({ kind: 'keylog', person: id })),
      ),
    )
    await anchorAll(Y, [G])
    expect(
      valid(
        (
          await walkOf({
            pin: boot.pin,
            logs: [X, Y, H, Ann],
            records: [G, ch],
          })
        ).walk,
      ).chain,
    ).toEqual([G.id])
  })

  it('ends the chain at a path record whose approval no fetch can complete', async () => {
    const w = await base()
    const Gnext = await renewal({ live: w.G, previous: w.G, expires: day(300) })
    const Grival = await renewal({
      live: w.G,
      previous: w.G,
      expires: day(301),
    })
    await anchorAll(w.O, [Grival])
    await anchorAll(w.O, [Gnext])
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(Gnext)],
    })
    await anchorAll(w.O, [ch])
    const walk = valid(await w.read({ records: [w.G, Gnext, Grival, ch] }))
    expect(walk.ended).toBe(ch.id)
    expect(walk.chain).toEqual([w.G.id])
  })

  it('starts again after the last omission: an ended chain, then an omission and a new grant', async () => {
    const z = await restartWorld()
    const ended = valid(await z.read([z.G, z.ch1, z.Rv, z.S, z.ch2]))
    expect(ended.chain).toEqual([z.G.id, z.Rv.id])
    expect(ended.ended).toBe(z.ch2.id)
    const ch3 = await rootChange({
      before: await stepOf(z.ch2),
      owners: [z.O],
      threshold: 1,
      heads: [z.H, z.K],
      carry: [],
    })
    await anchorAll(z.O, [ch3])
    const N = await grant({
      root: z.RR,
      previous: null,
      rootVersion: 4,
      through: z.r0,
      delegate: z.Dc,
      expires: day(300),
    })
    await anchorAll(z.O, [N])
    const walk = valid(await z.read([z.G, z.ch1, z.Rv, z.S, z.ch2, ch3, N]))
    expect(walk.chain).toEqual([N.id])
    expect(walk.ended).toBeNull()
    expect(new Map(walk.dropped)).toEqual(new Map([z.G, z.Rv, z.S].map((r) => [r.id, ch3.id])))
  })

  it('reads nothing before the last omission: a missing path record is a need before it and none after it', async () => {
    const z = await restartWorld()
    expect(await z.read([z.G, z.ch1, z.S, z.ch2])).toEqual(
      refusal('cannot-verify', 'D-CARRY-NEED', carryRecordText(z.ch2.id, z.S.id, z.Rv.id), [
        { kind: 'record', id: z.Rv.id },
      ]),
    )
    const ch3 = await rootChange({
      before: await stepOf(z.ch2),
      owners: [z.O],
      threshold: 1,
      heads: [z.H, z.K],
      carry: [],
    })
    await anchorAll(z.O, [ch3])
    const N = await grant({
      root: z.RR,
      previous: null,
      rootVersion: 4,
      through: z.r0,
      delegate: z.Dc,
      expires: day(300),
    })
    await anchorAll(z.O, [N])
    const walk = valid(await z.read([z.G, z.ch1, z.S, z.ch2, ch3, N]))
    expect(walk.chain).toEqual([N.id])
    expect(walk.pending).toEqual([])
  })

  it('stays ended at a later carry item that names a good-looking tip, with no top candidate and no advice', async () => {
    const z = await restartWorld()
    const T = await grant({
      root: z.RR,
      previous: z.Rv,
      rootVersion: 3,
      delegate: z.Dc,
      expires: day(300),
    })
    await anchorAll(z.O, [T])
    const ch3 = await rootChange({
      before: await stepOf(z.ch2),
      owners: [z.O],
      threshold: 1,
      heads: [z.H, z.K],
      carry: [carry(T)],
    })
    await anchorAll(z.O, [ch3])
    // A record above the top and a top candidate after the chain tip: neither is read after the end.
    const above = await grant({
      root: z.RR,
      previous: T,
      rootVersion: 9,
      delegate: z.Dc,
      expires: day(300),
    })
    const topCandidate = await grant({
      root: z.RR,
      previous: z.Rv,
      rootVersion: 4,
      delegate: z.Dc,
      expires: day(301),
    })
    const walk = valid(await z.read([z.G, z.ch1, z.Rv, z.S, z.ch2, T, ch3, above, topCandidate]))
    expect(walk.chain).toEqual([z.G.id, z.Rv.id])
    expect(walk.ended).toBe(z.ch2.id)
    expect(walk.pending).toEqual([])
    expect(walk.kept).toEqual([topCandidate.id])
  })

  it('a carry that ends an empty chain gives a valid walk with no segment and the end', async () => {
    const w = await base()
    const H9 = await person('H9', 'ed25519')
    const T = await grant({
      root: w.RR,
      previous: null,
      rootVersion: 2,
      delegate: w.D,
      expires: day(300),
    })
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, H9],
      carry: [carry(T)],
    })
    await anchorAll(w.O, [ch, T])
    const walk = valid(
      await w.read({
        records: [ch, T],
        logs: [w.O, w.H, w.Ann, w.Bea, w.Cy, H9],
      }),
    )
    expect(walk.chain).toEqual([])
    expect(walk.ended).toBe(ch.id)
    expect(walk.segments).toEqual([])
  })
})

/** A root of two owners (1 of 2) and two grants that take the first position of one scope. */
async function rivalWorld() {
  const O = await person('O'),
    O2 = await person('O2'),
    H = await person('H', 'ed25519')
  const Ann = await person('Ann'),
    Cy = await person('Cy')
  const rf = await rootPolicy([O, O2], 1, [H])
  const boot = await bootstrap(rf, [O, O2, H])
  const RR = rootRef(rf)
  const Ga = await grant({
    root: RR,
    previous: null,
    delegate: await policy([Ann], 1),
    expires: day(365),
  })
  const Gb = await grant({
    root: RR,
    previous: null,
    delegate: await policy([Cy], 1),
    expires: day(365),
  })
  const read = async (follow: string[] = []) =>
    (
      await walkOf({
        pin: boot.pin,
        logs: [O, O2, H, Ann, Cy],
        records: [Ga, Gb],
        follow,
      })
    ).walk
  return { O, O2, Ga, Gb, read }
}

describe('the candidates at the top', SLOW, () => {
  it('counts only the first item of an owner in a slot', async () => {
    const r = await rivalWorld()
    await anchorAll(r.O, [r.Ga])
    await anchorAll(r.O, [r.Gb])
    expect(valid(await r.read()).chain).toEqual([r.Ga.id])
  })

  it('counts neither of two items of one slot in one entry', async () => {
    const r = await rivalWorld()
    await anchorAll(r.O, [r.Ga, r.Gb])
    const walk = valid(await r.read())
    expect(walk.chain).toEqual([])
    expect(walk.pending).toEqual([{ kind: 'keylog', person: r.O2.id }])
  })

  it('gives a conflict for two approved candidates unless follow names exactly one', async () => {
    const r = await rivalWorld()
    await anchorAll(r.O, [r.Ga])
    await anchorAll(r.O2, [r.Gb])
    const both = [r.Ga.id, r.Gb.id].toSorted()
    const conflict = refusal('conflict', 'D-CONFLICT', scopeConflictText(both, SW, B), [], both)
    expect(await r.read()).toEqual(conflict)
    expect(await r.read(both)).toEqual(conflict)
    expect(await r.read([word('another')])).toEqual(conflict)
    expect(valid(await r.read([r.Gb.id])).chain).toEqual([r.Gb.id])
    expect(scopeConflictText(['a', 'b'], SW, B)).toBe(
      '2 records of the root take the same position of software:xp-cli main: a, b. Choose the one you accept: xpscapes owners follow <id>. Do not trust a release of this scope until then.',
    )
  })

  it('gives an advice need for each owner with no item in the slot of a candidate that is short', async () => {
    const r = await rivalWorld()
    const walk = valid(await r.read())
    expect(walk.chain).toEqual([])
    expect(walk.pending).toEqual([r.O.id, r.O2.id].toSorted().map((id) => ({ kind: 'keylog', person: id })))
  })

  it('after a revoke takes only a grant with no cut', async () => {
    for (const second of ['revoke', 'grant', 'fresh'] as const) {
      const w = await base({ bounds: false })
      const rels = await releases(21, w.s1, w.Ann)
      const R1 = await revoke({
        root: w.RR,
        previous: w.G,
        through: rels[10]!,
      })
      const X =
        second === 'revoke'
          ? await revoke({ root: w.RR, previous: R1, through: rels[20]! })
          : await grant({
              root: w.RR,
              previous: R1,
              through: second === 'grant' ? rels[20]! : null,
              delegate: w.D,
              expires: day(400),
            })
      await anchorAll(w.O, [R1])
      await anchorAll(w.O, [X])
      const walk = valid(await w.read({ records: [w.G, R1, X] }))
      expect(walk.chain).toEqual(second === 'fresh' ? [w.G.id, R1.id, X.id] : [w.G.id, R1.id])
    }
  })

  it('takes no record whose cut is below the start of the open segment, and takes one at the start', async () => {
    for (const cut of [30, 41] as const) {
      const w = await base({ bounds: false })
      const rels = await releases(42, w.s1, w.Ann)
      const Gnext = await grant({
        root: w.RR,
        previous: w.G,
        through: rels[40]!,
        delegate: w.Dc,
        expires: day(400),
      })
      const Glast = await grant({
        root: w.RR,
        previous: Gnext,
        through: rels[cut]!,
        delegate: await policy([w.Ann], 1),
        expires: day(400),
      })
      await anchorAll(w.O, [Gnext, Glast])
      const walk = valid(await w.read({ records: [w.G, Gnext, Glast] }))
      expect(walk.chain).toEqual(cut === 30 ? [w.G.id, Gnext.id] : [w.G.id, Gnext.id, Glast.id])
    }
  })
})

describe('the segments of the chain', SLOW, () => {
  it('a renewal with the same or wider bounds replaces the live grant and its bounds, nothing else', async () => {
    const w = await base()
    const wider = bounds([w.Ann, w.Bea, w.Cy])
    const R = await renewal({
      live: w.G,
      previous: w.G,
      expires: day(700),
      rotation: wider,
    })
    const same = await renewal({
      live: w.G,
      previous: R,
      expires: day(710),
      rotation: wider,
    })
    await anchorAll(w.O, [R])
    await anchorAll(w.O, [same])
    const walk = valid(await w.read({ records: [w.G, R, same] }))
    expect(walk.segments).toEqual([
      {
        opener: w.G.id,
        live: same.id,
        delegate: w.D,
        rotation: wider,
        start: 0,
        after: null,
        end: null,
        endId: null,
        closedBy: null,
      },
    ])
  })

  it('a grant with no cut that narrows the bounds or names another delegate keeps no release of the segment', async () => {
    for (const kind of ['narrow', 'delegate', 'none'] as const) {
      const w = await base({ wide: true })
      const g = await grant({
        root: w.RR,
        previous: w.G,
        through: null,
        delegate: kind === 'delegate' ? w.Dc : w.D,
        rotation: kind === 'narrow' ? bounds([w.Ann, w.Bea]) : kind === 'none' ? null : bounds([w.Ann, w.Bea, w.Cy]),
        expires: day(500),
      })
      await anchorAll(w.O, [g])
      const walk = valid(await w.read({ records: [w.G, g] }))
      expect(walk.segments).toMatchObject([
        {
          opener: w.G.id,
          live: w.G.id,
          start: 0,
          end: -1,
          endId: null,
          closedBy: 'grant',
        },
        { opener: g.id, live: g.id, start: 0, after: null, end: null },
      ])
    }
  })

  it('a supersede ends the open segment at its cut and opens the next one after it', async () => {
    const w = await base()
    const r40 = (await releases(41, w.s1, w.Ann))[40]!
    const S = await grant({
      root: w.RR,
      previous: w.G,
      through: r40,
      delegate: w.Dc,
      expires: day(400),
    })
    await anchorAll(w.O, [S])
    const walk = valid(await w.read({ records: [w.G, S] }))
    expect(walk.segments).toMatchObject([
      { opener: w.G.id, start: 0, end: 40, endId: r40.id, closedBy: 'grant' },
      {
        opener: S.id,
        delegate: w.Dc,
        start: 41,
        after: r40.id,
        end: null,
        closedBy: null,
      },
    ])
  })

  it('a revoke closes the segment; a grant after it opens the next one after the cut, or at the same start with no cut', async () => {
    const w = await base()
    const r40 = (await releases(41, w.s1, w.Ann))[40]!
    const R = await revoke({ root: w.RR, previous: w.G, through: r40 })
    const Gnext = await grant({
      root: w.RR,
      previous: R,
      delegate: w.Dc,
      expires: day(400),
    })
    await anchorAll(w.O, [R, Gnext])
    const walk = valid(await w.read({ records: [w.G, R, Gnext] }))
    expect(walk.segments).toMatchObject([
      { opener: w.G.id, end: 40, endId: r40.id, closedBy: 'revoke' },
      { opener: Gnext.id, start: 41, after: r40.id, end: null },
    ])
    const w2 = await base()
    const Rn = await revoke({ root: w2.RR, previous: w2.G, through: null })
    await anchorAll(w2.O, [Rn])
    const none = valid(await w2.read({ records: [w2.G, Rn] }))
    expect(none.segments).toMatchObject([{ opener: w2.G.id, start: 0, end: -1, endId: null, closedBy: 'revoke' }])
  })

  it('gives exactly the fields of a valid walk', async () => {
    const w = await base()
    const walk = valid(await w.read({ records: [w.G], heads: [await w.hd(w.G)] }))
    expect(Object.keys(walk).toSorted()).toEqual(
      [
        'chain',
        'dropped',
        'ended',
        'heads',
        'input',
        'kept',
        'pending',
        'recordIds',
        'records',
        'root',
        'rootChanges',
        'rootPending',
        'rootSteps',
        'segments',
        'status',
      ].toSorted(),
    )
    expect(walk.records.get(w.G.id)).toEqual(w.G.record)
  })
})

describe('the kit and the order', SLOW, () => {
  it('gives the same bytes in two runs', async () => {
    const a = await base(),
      b = await base()
    expect(Buffer.from(b.G.bytes).equals(Buffer.from(a.G.bytes))).toBe(true)
    expect(b.boot.bytes).toEqual(a.boot.bytes)
    expect((await b.hd(b.G)).file).toEqual((await a.hd(a.G)).file)
    expect((await b.publish(2)).bytes).toEqual((await a.publish(2)).bytes)
    const ra = await release({
      sequence: 0,
      previous: null,
      step: a.s1,
      signers: [a.Ann, a.Bea],
    })
    const rb = await release({
      sequence: 0,
      previous: null,
      step: b.s1,
      signers: [b.Ann, b.Bea],
    })
    expect(rb.signatures).toEqual(ra.signatures)
  })

  it('gives an answer that does not depend on the order of the records and the heads', async () => {
    const w = await base()
    const r40 = (await releases(41, w.s1, w.Ann))[40]!
    const R = await revoke({ root: w.RR, previous: w.G, through: r40 })
    const Gnext = await grant({
      root: w.RR,
      previous: R,
      delegate: w.Dc,
      expires: day(400),
    })
    const above = await grant({
      root: w.RR,
      previous: Gnext,
      rootVersion: 3,
      delegate: w.Dc,
      expires: day(400),
    })
    await anchorAll(w.O, [R, Gnext])
    const heads = [await w.hd(w.G), await w.hd(Gnext), await w.hd(R)]
    const records: (ScopeRec | ReleaseRec)[] = [w.G, R, Gnext, above]
    const one = await w.read({ records: records as ScopeRec[], heads })
    const two = await w.read({
      records: (records as ScopeRec[]).toReversed(),
      heads: heads.toReversed(),
    })
    expect(plain(two)).toEqual(plain(one))
  })

  it('reads the walk of the delegate change kit: a change inside the bounds is a valid record of the delegate', async () => {
    const w = await base()
    const [r0] = await releases(1, w.s1, w.Ann)
    const ch = await delegateChange({
      before: w.s1,
      owners: [w.Ann],
      threshold: 1,
      from: 1,
      afterId: r0!.id,
    })
    expect((ch.record as PolicyRotation).project).toBe(SW)
    expect(ch.record.kind).toBe('policy-rotate')
    // A change of the delegate is no record of the scope walk: it is junk there.
    await anchorAll(w.Ann, [ch])
    const walk = valid(await w.read({ records: [w.G, ch] }))
    expect([...walk.records.keys()]).toEqual([w.G.id])
  })

  it('takes the input of followScope directly', async () => {
    const w = await base()
    const { input } = await walkOf(w.view({ records: [w.G] }))
    expect(valid(await followScope(input)).chain).toEqual([w.G.id])
  })

  it('makes one key log from one seed of the rotation key, and another log with no seed', async () => {
    const device = testKey('ed25519', 'kit seed device')
    const a = await Person.make('kit seed', [device], 'kit seed rotation')
    const b = await Person.make('kit seed', [device], 'kit seed rotation')
    expect(b.id).toBe(a.id)
    expect(b.log).toEqual(a.log)
    expect((await Person.make('kit seed', [device])).id).not.toBe(a.id)
    // The person of the scope kit comes from its label alone.
    expect((await person('Ann')).id).toBe((await person('Ann')).id)
  })
})

describe('the fields that the check of a release reads', SLOW, () => {
  it('gives every answer the input that it was built from, also an answer that is not valid', async () => {
    const w = await base()
    const { walk, input } = await walkOf(w.view({ records: [w.G] }))
    expect(walk.input).toBe(input)
    const refusedWalk = await walkOf(w.view({ records: [w.G], project: 'project1:aurora' }))
    expect(refusedWalk.walk.status).toBe('invalid')
    expect(refusedWalk.walk.input).toBe(refusedWalk.input)
    const noRoot = await walkOf(w.view({ records: [w.G], pin: null }))
    expect(noRoot.walk.input).toBe(noRoot.input)
  })

  it('names the ID of every record of the input, junk included, and no other ID', async () => {
    const w = await base()
    const junk = new Uint8Array([1, 2, 3])
    const walk = valid(await w.read({ records: [w.G, junk] }))
    expect([...walk.recordIds].toSorted()).toEqual([w.G.id, await recordId('stmt1', junk)].toSorted())
    const alone = valid(await w.read({ records: [w.G] }))
    expect([...alone.recordIds]).toEqual([w.G.id])
  })

  it('names each held change of owners of the root, approved or not, with its version', async () => {
    const w = await base()
    const approved = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [approved])
    const next = await rootChange({
      before: await stepOf(approved),
      owners: [w.O],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    // A change of another project on the chain of the root is no change of the root.
    const otherPlace = await change({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      from: 0,
      project: SW,
      extra: { headSigners: { owners: [w.H.id], threshold: 1 } },
    })
    expect(valid(await w.read({ records: [w.G, otherPlace] })).rootChanges.size).toBe(0)
    // A change of the root place on the chain of another first policy is no change of this root.
    const otherFirst = await rootPolicy([w.O], 1, [w.Cy])
    const otherChain = await change({
      before: firstStep(otherFirst),
      owners: [w.O],
      threshold: 1,
      from: 0,
      project: ROOT,
      branch: B,
      extra: { headSigners: { owners: [w.H.id], threshold: 1 } },
    })
    expect(valid(await w.read({ records: [w.G, otherChain] })).rootChanges.size).toBe(0)
    // A change of owners of the delegate is no change of the root.
    const delegateOwn = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 0, afterId: null })
    const walk = valid(await w.read({ records: [w.G, approved, next, delegateOwn] }))
    expect(walk.rootSteps).toHaveLength(2)
    expect([...walk.rootChanges]).toEqual(
      [
        [approved.id, 2],
        [next.id, 3],
      ].toSorted(([a], [b]) => ((a as string) < (b as string) ? -1 : 1)),
    )
    expect(valid(await w.read({ records: [w.G, delegateOwn] })).rootChanges.size).toBe(0)
  })

  it('gives the pending needs of the walk of owners of the root, and none when the root walk has none', async () => {
    const w = await base()
    const waiting = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O],
      threshold: 1,
      heads: [w.H, w.Cy],
      carry: [carry(w.G)],
    })
    const walk = valid(await w.read({ records: [w.G, waiting] }))
    expect(walk.rootSteps).toHaveLength(1)
    expect(walk.rootPending).toEqual([{ kind: 'keylog', person: w.O.id, after: await w.O.head() }])
    expect(valid(await w.read({ records: [w.G] })).rootPending).toEqual([])
  })
})
