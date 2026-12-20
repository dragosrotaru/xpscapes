import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { testKey } from '../../identity/_domain/testing.ts'
import { recordId } from './record.ts'
import type { ReleaseSignature } from './release.ts'
import {
  countedHeads,
  countedSigners,
  coversScope,
  delegateTeam,
  HEAD_CURRENT,
  HEAD_FORM,
  HEAD_NAMESPACE,
  HEAD_STALE,
  HEAD_UNMET,
  headLive,
  headPlaces,
  headRank,
  holderOf,
  holdHeads,
  keepHeads,
  nodeTakeHead,
  offerLimitText,
  poolHeads,
  takeOfferedHeads,
  topHeadSigners,
  type HeadFile,
  type Holder,
  type ScopeHead,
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
  inputOf,
  person,
  policy,
  REG,
  renewal,
  revoke,
  rootChange,
  rootPolicy,
  rootRef,
  SW,
  valid,
  type HeadRec,
  type ScopeRec,
  type View,
} from './scope.testing.ts'

const SLOW = { timeout: 120_000 }
const word = (text: string) => 'stmt1:' + createHash('sha256').update(text).digest('hex')
/** The time of the checks of most tests: day 40. Heads end on day 60 by default. */
const NOW = new Date(DAY0 + 40 * DAY)
const at = (n: number) => new Date(DAY0 + Math.round(n * DAY))

type Person = Awaited<ReturnType<typeof person>>

/** One signature item of a head, by one device of a person. */
async function item(h: HeadRec, p: Person, device = p.devices[0]!): Promise<ReleaseSignature> {
  return { person: p.id, key: device.publicKey, signature: await device.sign(h.file.bytes, HEAD_NAMESPACE) }
}

/** A file of a head with these items. */
const fileOf = (h: HeadRec, signatures: ReleaseSignature[]): HeadFile => ({ bytes: h.file.bytes, signatures })

/** The holder of a view: its walks of the root and of each place, and its merged logs. */
async function holderFor(view: View, places = [{ project: SW, branch: B }]) {
  const input = await inputOf(view)
  const holder = await holderOf(
    { pin: input.pin!, records: input.records, logs: input.logs, follow: input.follow },
    places,
  )
  return { holder, logs: input.logs }
}

/** The IDs of a list of head files. */
const idsOf = (files: readonly HeadFile[]) => Promise.all(files.map((f) => recordId('stmt1', f.bytes)))

/**
 * A root with head signers `heads` at `threshold`, and a grant of the software scope to Ann, approved by O. `view`
 * gives the pin and the logs of everyone, unless the test gives its own logs.
 */
async function headWorld(count: number, threshold: number) {
  const O = await person('O')
  const Ann = await person('Ann')
  const heads: Person[] = []
  for (let i = 0; i < count; i++) heads.push(await person(`head ${i}`, 'ed25519'))
  const rootFirst = await rootPolicy([O], 1, heads, threshold)
  const RR = rootRef(rootFirst)
  const boot = await bootstrap(rootFirst, [O, ...heads])
  const D = await policy([Ann], 1)
  const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
  await anchorAll(O, [G])
  const view = (v: Partial<View> = {}): View => ({ pin: boot.pin, logs: [O, Ann, ...heads], records: [G], ...v })
  const hd = (by: Person[], o: { expires?: string; signers?: Person[]; tip?: ScopeRec } = {}) =>
    head({
      root: RR,
      scopes: [headScope(o.tip ?? G)],
      expires: o.expires ?? day(60),
      by,
      signers: o.signers,
    })
  return { O, Ann, heads, rootFirst, RR, boot, D, G, view, hd }
}

/** Counts a head file under the head signers of the top step of a holder. */
async function countOf(h: HeadRec, signatures: ReleaseSignature[], view: View) {
  const { holder, logs } = await holderFor(view)
  return countedSigners(h.record, signatures, logs, topHeadSigners(holder.rootSteps))
}

// ------------------------------------------------------------------ the pool and the count

describe('the pool and the count of a head', SLOW, () => {
  it('counts a head signer of the top step whose key is a device of the newest entry of the log', async () => {
    const w = await base()
    const h = await w.hd(w.G)
    const count = await countOf(h, h.file.signatures as ReleaseSignature[], w.view({ records: [w.G] }))
    expect(count).toEqual({ counted: [w.H.id], missing: [], kept: h.file.signatures })
  })

  it('counts nothing when the top step of the root names no head signers', async () => {
    const w = await base()
    const h = await w.hd(w.G)
    expect(await countedSigners(h.record, h.file.signatures, new Map(), undefined)).toEqual({
      counted: [],
      missing: [],
      kept: [],
    })
  })

  it('pools two copies that each hold a part of the signers: together they meet the threshold', async () => {
    const x = await headWorld(2, 2)
    const [H1, H2] = x.heads as [Person, Person]
    const h = await x.hd([H1, H2])
    const copyA = fileOf(h, [await item(h, H1)])
    const copyB = fileOf(h, [await item(h, H2)])
    const [pooled] = await poolHeads([copyA, copyB], x.RR)
    expect(pooled!.signatures).toHaveLength(2)
    const both = await countOf(h, pooled!.signatures, x.view())
    expect(both.counted).toEqual([H1.id, H2.id].toSorted())
    // Each copy alone falls short of 2 of 2.
    expect((await countOf(h, copyA.signatures as ReleaseSignature[], x.view())).counted).toEqual([H1.id])
    const { holder, logs } = await holderFor(x.view())
    expect(await holdHeads([copyA], holder, logs, NOW)).toEqual([])
    expect(await holdHeads([copyB], holder, logs, NOW)).toEqual([])
    const kept = await holdHeads([copyA, copyB], holder, logs, NOW)
    expect(kept).toHaveLength(1)
    expect(kept[0]!.signatures.map((s) => s.person)).toEqual([H1.id, H2.id].toSorted())
  })

  it('never lets a copy with more items hide the copy with the covering signature', async () => {
    const x = await headWorld(2, 2)
    const [H1, H2] = x.heads as [Person, Person]
    const h = await x.hd([H1, H2])
    // Copy A: the good item of H1 and five items of H2 with signatures over other bytes.
    const bad: ReleaseSignature[] = []
    for (let i = 0; i < 5; i++)
      bad.push({
        person: H2.id,
        key: H2.devices[0]!.publicKey,
        signature: await H2.devices[0]!.sign(new Uint8Array([i]), HEAD_NAMESPACE),
      })
    const copyA = fileOf(h, [await item(h, H1), ...bad])
    const copyB = fileOf(h, [await item(h, H2)])
    const { holder, logs } = await holderFor(x.view())
    for (const files of [
      [copyA, copyB],
      [copyB, copyA],
    ]) {
      const kept = await holdHeads(files, holder, logs, NOW)
      expect(kept).toEqual([
        {
          bytes: h.file.bytes,
          signatures: [await item(h, H1), await item(h, H2)].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
        },
      ])
    }
  })

  it('pools each distinct item one time and drops a junk file whole', async () => {
    const w = await base()
    const h = await w.hd(w.G)
    const good = h.file.signatures[0]!
    const twice = fileOf(h, [good, { ...good }])
    // A file of 17 items is junk: the limit of 16 items is the limit of one file.
    const over = fileOf(
      h,
      Array.from({ length: 17 }, () => good),
    )
    const otherRoot = await head({
      root: { ...w.RR, chain: w.D.id },
      scopes: [headScope(w.G)],
      expires: day(60),
      by: [w.H],
    })
    const pooled = await poolHeads([twice, over, otherRoot.file], w.RR)
    expect(pooled).toEqual([{ id: h.id, head: h.record, bytes: h.file.bytes, signatures: [good] }])
    expect(await poolHeads([over], w.RR)).toEqual([])
  })

  it('counts one device key for two head signers for none of them', async () => {
    const x = await headWorld(2, 1)
    const [H1, H2] = x.heads as [Person, Person]
    const apart = await x.hd([H1, H2])
    const own = await countOf(apart, apart.file.signatures as ReleaseSignature[], x.view())
    expect(own.counted).toEqual([H1.id, H2.id].toSorted())
    await H2.setDevices([H1.devices[0]!])
    const shared = await x.hd([H1, H2])
    const count = await countOf(shared, shared.file.signatures as ReleaseSignature[], x.view())
    expect(count).toEqual({ counted: [], missing: [], kept: [] })
    const { holder, logs } = await holderFor(x.view())
    expect(await holdHeads([shared.file], holder, logs, NOW)).toEqual([])
  })

  it('lets a head signer whose log the holder lacks take part with its key and never count', async () => {
    const x = await headWorld(2, 1)
    const [H1, H2] = x.heads as [Person, Person]
    // Its own key: it is missing, and H1 still counts.
    const apart = await x.hd([H1, H2])
    const noH2 = x.view({ logs: [x.O, x.Ann, H1] })
    expect(await countOf(apart, apart.file.signatures as ReleaseSignature[], noH2)).toEqual({
      counted: [H1.id],
      missing: [H2.id],
      kept: [await item(apart, H1)],
    })
    // One key for both: the key of H1 takes part with H2, so H1 counts for none, and H2 is missing.
    await H2.setDevices([H1.devices[0]!])
    const shared = await x.hd([H1, H2])
    expect(
      await countOf(shared, shared.file.signatures as ReleaseSignature[], x.view({ logs: [x.O, x.Ann, H1] })),
    ).toEqual({
      counted: [],
      missing: [H2.id],
      kept: [],
    })
  })

  it('never names a head signer as missing when its item has no good signature', async () => {
    const x = await headWorld(2, 1)
    const [H1, H2] = x.heads as [Person, Person]
    const h = await x.hd([H1], { signers: [H1, H2] })
    const forged = { person: H2.id, key: H2.devices[0]!.publicKey, signature: (await item(h, H1)).signature }
    const count = await countOf(
      h,
      [...(h.file.signatures as ReleaseSignature[]), forged],
      x.view({ logs: [x.O, x.Ann, H1] }),
    )
    expect(count.missing).toEqual([])
    expect(count.counted).toEqual([H1.id])
  })

  it('counts a key only while it is a device of the newest entry: a removal voids it', async () => {
    const w = await base()
    const before = w.H.devices[0]!
    const h = await w.hd(w.G)
    const old = await item(h, w.H, before)
    await w.H.setDevices([testKey('ed25519', 'head scope new device')])
    const count = await countOf(h, [old], w.view({ records: [w.G] }))
    expect(count.counted).toEqual([])
    const fresh = await item(h, w.H)
    expect((await countOf(h, [old, fresh], w.view({ records: [w.G] }))).kept).toEqual([fresh])
  })

  it('counts no item of a person who is not a head signer of the top step, nor a signature for another purpose', async () => {
    const w = await base()
    const h = await head({ root: w.RR, scopes: [headScope(w.G)], expires: day(60), by: [w.H, w.Ann] })
    const count = await countOf(h, h.file.signatures as ReleaseSignature[], w.view({ records: [w.G] }))
    expect(count.counted).toEqual([w.H.id])
    const wrong = {
      person: w.H.id,
      key: w.H.devices[0]!.publicKey,
      signature: await w.H.devices[0]!.sign(h.file.bytes, 'xpscapes-release@1'),
    }
    expect((await countOf(h, [wrong], w.view({ records: [w.G] }))).counted).toEqual([])
  })

  it('keeps for each counted person the item with the smallest key, then the smallest signature text', async () => {
    const w = await base()
    const second = testKey('ed25519', 'head scope second device')
    await w.H.setDevices([w.H.devices[0]!, second])
    const h = await head({ root: w.RR, scopes: [headScope(w.G)], expires: day(60), by: [w.H], allDevices: true })
    const items = h.file.signatures as ReleaseSignature[]
    expect(items).toHaveLength(2)
    const count = await countOf(h, items, w.view({ records: [w.G] }))
    const smallest = items.toSorted((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))[0]!
    expect(count.kept).toEqual([smallest])
    // One hardware key, two signature texts (two counters): the smaller text is kept.
    const S = await person('S')
    const k = testKey('sk-ed25519', 'head scope hardware')
    await S.setDevices([k])
    const x = await rootPolicy([w.O], 1, [S])
    const boot = await bootstrap(x, [w.O, S])
    const hs = await head({ root: rootRef(x), scopes: [headScope(w.G)], expires: day(60), by: [], signers: [S] })
    const one = { person: S.id, key: k.publicKey, signature: k.sign(hs.file.bytes, HEAD_NAMESPACE, 0x05, 1) }
    const two = { person: S.id, key: k.publicKey, signature: k.sign(hs.file.bytes, HEAD_NAMESPACE, 0x05, 2) }
    expect(one.signature).not.toBe(two.signature)
    const { holder, logs } = await holderFor({ pin: boot.pin, logs: [w.O, S], records: [] })
    const c = await countedSigners(hs.record, [two, one], logs, topHeadSigners(holder.rootSteps))
    expect(c.kept).toEqual([Buffer.compare(Buffer.from(one.signature), Buffer.from(two.signature)) < 0 ? one : two])
  })

  it('counts a hardware signature of a head with or without its touch flag and its PIN flag', async () => {
    const w = await base()
    const S = await person('S')
    const k = testKey('sk-ed25519', 'head scope hardware flags')
    await S.setDevices([k])
    const x = await rootPolicy([w.O], 1, [S])
    const boot = await bootstrap(x, [w.O, S])
    const hs = await head({ root: rootRef(x), scopes: [headScope(w.G)], expires: day(60), by: [], signers: [S] })
    const { holder, logs } = await holderFor({ pin: boot.pin, logs: [w.O, S], records: [] })
    const signers = topHeadSigners(holder.rootSteps)
    for (const flags of [0x00, 0x01, 0x04, 0x05]) {
      const s = { person: S.id, key: k.publicKey, signature: k.sign(hs.file.bytes, HEAD_NAMESPACE, flags, 1) }
      expect((await countedSigners(hs.record, [s], logs, signers)).counted).toEqual([S.id])
      // With no key log of S the item takes part, and S is missing.
      const lacking = await countedSigners(hs.record, [s], new Map([...logs].filter(([p]) => p !== S.id)), signers)
      expect(lacking).toEqual({ counted: [], missing: [S.id], kept: [] })
    }
    // The namespace, the key and the signature still decide.
    const wrong = { person: S.id, key: k.publicKey, signature: k.sign(hs.file.bytes, 'xpscapes-release@1', 0x00, 1) }
    expect((await countedSigners(hs.record, [wrong], logs, signers)).counted).toEqual([])
  })

  it('takes a head alive while now < expires and expires is at most now + 30 days + 15 minutes', async () => {
    const w = await base()
    const h = (await w.hd(w.G, { expires: day(60) })).record
    expect(headLive(h, at(60))).toBe(false)
    expect(headLive(h, new Date(DAY0 + 60 * DAY - 1000))).toBe(true)
    expect(headLive(h, new Date(DAY0 + 30 * DAY - 15 * 60_000))).toBe(true)
    expect(headLive(h, new Date(DAY0 + 30 * DAY - 15 * 60_000 - 1000))).toBe(false)
  })
})

// ------------------------------------------------------------------ the rule of the owners of a delegate

describe('the rule of the owners of a delegate', SLOW, () => {
  it('removes an owner or an allowed owner of the delegate only when it decides if a head covers the scope', async () => {
    const O = await person('O')
    const H = await person('H', 'ed25519')
    const Ann = await person('Ann')
    const rootFirst = await rootPolicy([O], 1, [H])
    const RR = rootRef(rootFirst)
    const boot = await bootstrap(rootFirst, [O, H])
    // H is an allowed owner of the delegate of the scope.
    const G = await grant({
      root: RR,
      previous: null,
      delegate: await policy([Ann], 1),
      rotation: bounds([Ann, H]),
      expires: day(365),
    })
    await anchorAll(O, [G])
    const view: View = { pin: boot.pin, logs: [O, H, Ann], records: [G] }
    const h = await head({ root: RR, scopes: [headScope(G)], expires: day(60), by: [H] })
    const { holder, logs } = await holderFor(view)
    const signers = topHeadSigners(holder.rootSteps)
    const count = await countedSigners(h.record, h.file.signatures, logs, signers)
    // The count, the set, the rank and the keep do not use the rule.
    expect(count.counted).toEqual([H.id])
    expect(headRank(holder)(h.record)).toBe(HEAD_CURRENT)
    expect(await holdHeads([h.file], holder, logs, NOW)).toHaveLength(1)
    // The check of the scope does.
    const segment = valid(holder.scopes[0]!.walk).segments[0]!
    expect(delegateTeam(segment)).toEqual([Ann.id, H.id].toSorted())
    expect(coversScope(h.record, count.counted, signers, SW, B, segment)).toBe(false)
    // A head signer outside the team covers; a head that does not list the scope never covers.
    const free = await base()
    const fh = await free.hd(free.G)
    const fv = await holderFor(free.view({ records: [free.G] }))
    const fs = topHeadSigners(fv.holder.rootSteps)
    const fc = await countedSigners(fh.record, fh.file.signatures, fv.logs, fs)
    const fseg = valid(fv.holder.scopes[0]!.walk).segments[0]!
    expect(coversScope(fh.record, fc.counted, fs, SW, B, fseg)).toBe(true)
    expect(coversScope(fh.record, fc.counted, fs, REG, B, fseg)).toBe(false)
    expect(coversScope(fh.record, fc.counted, undefined, SW, B, fseg)).toBe(false)
  })
})

// ------------------------------------------------------------------ the rank

/** A world with a renewal Gnext of G, a change of owners of the root that carries Gnext, and a change of the delegate. */
async function rankWorld() {
  const w = await base()
  const Gnext = await renewal({ live: w.G, previous: w.G, expires: day(400) })
  await anchorAll(w.O, [Gnext])
  const ch = await rootChange({
    before: firstStep(w.rootFirst),
    owners: [w.O],
    threshold: 1,
    heads: [w.H, w.Cy],
    carry: [carry(Gnext)],
  })
  await anchorAll(w.O, [ch])
  const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 0, afterId: null })
  await w.Ann.anchor(dch)
  const records = [w.G, Gnext, ch, dch]
  const hd = (o: { tip?: ScopeRec; rootTop?: string | null; delegateTop?: string | null; expires?: string } = {}) =>
    w.hd(o.tip ?? Gnext, {
      rootTop: o.rootTop === undefined ? ch.id : o.rootTop,
      delegateTop: o.delegateTop === undefined ? dch.id : o.delegateTop,
      expires: o.expires,
    })
  return { w, Gnext, ch, dch, records, hd }
}

describe('the rank of a head at a holder', SLOW, () => {
  it('is current when the head names the top of the root, the chain tip and the top of the raw delegate walk', async () => {
    const r = await rankWorld()
    const { holder } = await holderFor(r.w.view({ records: r.records }))
    expect(holder.rootSteps.at(-1)!.rotation).toBe(r.ch.id)
    expect(headRank(holder)((await r.hd()).record)).toBe(HEAD_CURRENT)
  })

  it('is unmet when rootTop is not on the root walk of the holder, whatever the scopes', async () => {
    const r = await rankWorld()
    const { holder } = await holderFor(r.w.view({ records: r.records }))
    expect(headRank(holder)((await r.hd({ rootTop: word('another change') })).record)).toBe(HEAD_UNMET)
    // A holder that lacks the change: the head over it is unmet.
    const lag = await holderFor(r.w.view({ records: [r.w.G, r.Gnext, r.dch] }))
    expect(headRank(lag.holder)((await r.hd()).record)).toBe(HEAD_UNMET)
  })

  it('is stale at once when rootTop is below the top: tips that the holder does not hold are not read', async () => {
    const r = await rankWorld()
    const { holder } = await holderFor(r.w.view({ records: r.records }))
    const old = await head({
      root: r.w.RR,
      rootTop: null,
      scopes: [{ project: SW, branch: B, tip: word('a tip that nobody holds'), delegateTop: word('a change') }],
      expires: day(65),
      by: [r.w.H],
    })
    expect(headRank(holder)(old.record)).toBe(HEAD_STALE)
    expect(headRank(holder)((await r.hd({ rootTop: null })).record)).toBe(HEAD_STALE)
  })

  it('is stale when a listed scope names an older tip of the chain or an older step of the delegate', async () => {
    const r = await rankWorld()
    const { holder } = await holderFor(r.w.view({ records: r.records }))
    expect(headRank(holder)((await r.hd({ tip: r.w.G })).record)).toBe(HEAD_STALE)
    expect(headRank(holder)((await r.hd({ delegateTop: null })).record)).toBe(HEAD_STALE)
  })

  it('is unmet when a listed tip is not on the chain or delegateTop is not on the raw delegate walk', async () => {
    const r = await rankWorld()
    const { holder } = await holderFor(r.w.view({ records: r.records }))
    const unknownTip = await head({
      root: r.w.RR,
      rootTop: r.ch.id,
      scopes: [{ project: SW, branch: B, tip: word('unknown tip'), delegateTop: null }],
      expires: day(60),
      by: [r.w.H],
    })
    expect(headRank(holder)(unknownTip.record)).toBe(HEAD_UNMET)
    expect(headRank(holder)((await r.hd({ delegateTop: word('unknown change') })).record)).toBe(HEAD_UNMET)
    // The holder lacks the change of the delegate.
    const lag = await holderFor(r.w.view({ records: [r.w.G, r.Gnext, r.ch] }))
    expect(headRank(lag.holder)((await r.hd()).record)).toBe(HEAD_UNMET)
    expect(headRank(lag.holder)((await r.hd({ delegateTop: null })).record)).toBe(HEAD_CURRENT)
  })

  it('is unmet when the walk of a followed scope or the raw walk of its delegate is not valid', async () => {
    const r = await rankWorld()
    const { holder } = await holderFor(r.w.view({ records: r.records }))
    const h = (await r.hd()).record
    // A holder that follows no listed scope ranks the head by its root part alone.
    const noScope: Holder = { ...holder, scopes: [] }
    expect(headRank(noScope)(h)).toBe(HEAD_CURRENT)
    const badWalk: Holder = {
      ...holder,
      scopes: [
        {
          ...holder.scopes[0]!,
          walk: {
            status: 'cannot-verify',
            code: 'D-LIMIT',
            reason: 'x',
            need: [],
            ids: [],
            input: holder.scopes[0]!.walk.input,
          },
        },
      ],
    }
    expect(headRank(badWalk)(h)).toBe(HEAD_UNMET)
    const opener = valid(holder.scopes[0]!.walk).segments[0]!.opener
    const badDelegate: Holder = {
      ...holder,
      scopes: [
        {
          ...holder.scopes[0]!,
          delegates: new Map([[opener, { status: 'conflict', version: 2, ids: [], reason: 'x' }]]),
        },
      ],
    }
    expect(headRank(badDelegate)(h)).toBe(HEAD_UNMET)
    // A delegateTop of null is not enough: the holder must judge the raw walk.
    expect(headRank(badDelegate)((await r.hd({ delegateTop: null })).record)).toBe(HEAD_UNMET)
  })

  it('reads each followed scope: a head that lists fewer scopes is current, a followed item that is not met is unmet', async () => {
    const w = await base()
    const Gr = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    await anchorAll(w.O, [Gr])
    const view = w.view({ records: [w.G, Gr] })
    const both = await head({ root: w.RR, scopes: [headScope(w.G), headScope(Gr)], expires: day(60), by: [w.H] })
    const one = await w.hd(w.G)
    const regUnknown = await head({
      root: w.RR,
      scopes: [headScope(w.G), { project: REG, branch: B, tip: word('unknown registry tip'), delegateTop: null }],
      expires: day(60),
      by: [w.H],
    })
    const places = headPlaces([both.record])
    expect(places).toEqual([
      { project: REG, branch: B },
      { project: SW, branch: B },
    ])
    const full = await holderFor(view, places)
    expect(headRank(full.holder)(both.record)).toBe(HEAD_CURRENT)
    expect(headRank(full.holder)(one.record)).toBe(HEAD_CURRENT)
    expect(headRank(full.holder)(regUnknown.record)).toBe(HEAD_UNMET)
    // A reader of the software scope follows it alone: the registry item plays no part.
    const sw = await holderFor(view)
    expect(headRank(sw.holder)(both.record)).toBe(HEAD_CURRENT)
    expect(headRank(sw.holder)(one.record)).toBe(HEAD_CURRENT)
    expect(headRank(sw.holder)(regUnknown.record)).toBe(HEAD_CURRENT)
  })

  it('reads only the scopes that the holder follows: a newer head that names a revoke is kept first at a reader', async () => {
    // A root with two scopes. The root owners revoke the software scope; a reader of it does not hold the revoke.
    const w = await base()
    const Gr = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    const Rv = await revoke({ root: w.RR, previous: w.G, through: { sequence: 3, id: word('release 3') } })
    await anchorAll(w.O, [Gr, Rv])
    const both = (tip: ScopeRec, expires: string) =>
      head({ root: w.RR, scopes: [headScope(tip), headScope(Gr)], expires, by: [w.H] })
    // Two old heads of 29 days over the old tip, and a newer head of 14 days over the revoke.
    const old1 = await both(w.G, day(49))
    const old2 = await both(w.G, day(48.5))
    const newer = await both(Rv, day(44))
    const files = [old1.file, old2.file, newer.file]
    const reader = await holderFor(w.view({ records: [w.G] }))
    const rank = headRank(reader.holder)
    expect([rank(old1.record), rank(old2.record), rank(newer.record)]).toEqual([HEAD_CURRENT, HEAD_CURRENT, HEAD_UNMET])
    expect(await idsOf(await holdHeads(files, reader.holder, reader.logs, NOW))).toEqual([newer.id, old1.id])
    // A head that lists only a scope that the reader does not follow is current: its rootTop is the top.
    const regOnly = await head({
      root: w.RR,
      scopes: [{ project: REG, branch: B, tip: word('a registry tip'), delegateTop: null }],
      expires: day(60),
      by: [w.H],
    })
    expect(rank(regOnly.record)).toBe(HEAD_CURRENT)
    // A node follows every scope of the root: the ranks come from both items.
    const records = [w.G, Rv, Gr]
    const node = await holderFor(w.view({ records }), headPlaces([old1.record, newer.record, regOnly.record]))
    const atNode = headRank(node.holder)
    expect([atNode(old1.record), atNode(newer.record), atNode(regOnly.record)]).toEqual([
      HEAD_STALE,
      HEAD_CURRENT,
      HEAD_UNMET,
    ])
    expect(await idsOf(await holdHeads(files, node.holder, node.logs, NOW))).toEqual([newer.id, old1.id])
  })

  it('takes the raw delegate walk of the segment of a grant tip, and expects delegateTop null on a revoke tip', async () => {
    // G opens a segment of D; Grenew renews G; a revoke R ends it; Gopen opens a segment of Dc.
    const w = await base()
    const Grenew = await renewal({ live: w.G, previous: w.G, expires: day(380) })
    const R = await revoke({ root: w.RR, previous: Grenew, through: { sequence: 3, id: word('release 3') } })
    const Gopen = await grant({ root: w.RR, previous: R, delegate: w.Dc, expires: day(365) })
    await anchorAll(w.O, [Grenew, R, Gopen])
    const dch = await delegateChange({ before: w.s1, owners: [w.Ann], threshold: 1, from: 0, afterId: null })
    await w.Ann.anchor(dch)
    const { holder } = await holderFor(w.view({ records: [w.G, Grenew, R, Gopen, dch] }))
    const rank = headRank(holder)
    // A grant or renewal tip takes the delegate walk of its segment.
    expect(rank((await w.hd(Grenew, { delegateTop: dch.id })).record)).toBe(HEAD_STALE)
    // A revoke tip has no segment: delegateTop null is stale here (Gopen follows R); a non-null delegateTop is unmet.
    expect(rank((await w.hd(R, { delegateTop: null })).record)).toBe(HEAD_STALE)
    expect(rank((await w.hd(R, { delegateTop: dch.id })).record)).toBe(HEAD_UNMET)
    expect(rank((await w.hd(Gopen, { delegateTop: dch.id })).record)).toBe(HEAD_UNMET)
    expect(rank((await w.hd(Gopen)).record)).toBe(HEAD_CURRENT)
    // When the chain ends in a revoke, delegateTop null is current even after the closed delegate changes owners or conflicts.
    const dch2 = await delegateChange({ before: w.s1, owners: [w.Bea], threshold: 1, from: 0, afterId: null })
    await w.Bea.anchor(dch2)
    const revoked = await holderFor(w.view({ records: [w.G, Grenew, R, dch] }))
    expect(headRank(revoked.holder)((await w.hd(R, { delegateTop: null })).record)).toBe(HEAD_CURRENT)
    expect(headRank(revoked.holder)((await w.hd(R, { delegateTop: dch.id })).record)).toBe(HEAD_UNMET)
    const revokedConflict = await holderFor(w.view({ records: [w.G, Grenew, R, dch, dch2] }))
    expect(headRank(revokedConflict.holder)((await w.hd(R, { delegateTop: null })).record)).toBe(HEAD_CURRENT)
    expect(headRank(revokedConflict.holder)((await w.hd(R, { delegateTop: dch.id })).record)).toBe(HEAD_UNMET)
  })
})

// ------------------------------------------------------------------ the keep

/** A head file of `x` by `by` with its ID, and a counted head for `keepHeads`. */
async function counted(h: HeadRec, set: string[]) {
  return { id: h.id, head: h.record, counted: set }
}

describe('what a holder keeps', SLOW, () => {
  it('keeps 2 of three heads of one set: by rank, then the later end, then the smaller ID', async () => {
    const w = await base()
    const a = await w.hd(w.G, { expires: day(50) })
    const b = await w.hd(w.G, { expires: day(55) })
    const c = await w.hd(w.G, { expires: day(52) })
    const set = [w.H.id]
    const heads = [await counted(a, set), await counted(b, set), await counted(c, set)]
    expect(keepHeads(heads, () => HEAD_CURRENT).map((h) => h.id)).toEqual([b.id, c.id])
    // An unmet head ranks first, a stale one last.
    const rank = (h: ScopeHead) =>
      h.expires === a.record.expires ? HEAD_UNMET : h.expires === b.record.expires ? HEAD_STALE : HEAD_CURRENT
    expect(keepHeads(heads, rank).map((h) => h.id)).toEqual([a.id, c.id])
    // The same end: the smaller ID.
    const d = await w.hd(w.G, { expires: day(55), delegateTop: word('d') })
    const e = await w.hd(w.G, { expires: day(55), delegateTop: word('e') })
    const first = [d.id, e.id].toSorted()
    expect(
      keepHeads([await counted(d, set), await counted(e, set), await counted(a, set)], () => HEAD_CURRENT).map(
        (h) => h.id,
      ),
    ).toEqual(first)
  })

  it('drops a head with an empty set and keeps one ID one time', async () => {
    const w = await base()
    const a = await w.hd(w.G)
    expect(keepHeads([await counted(a, [])], () => HEAD_CURRENT)).toEqual([])
    expect(keepHeads([await counted(a, [w.H.id]), await counted(a, [w.H.id])], () => HEAD_CURRENT)).toHaveLength(1)
  })

  it('keeps 16 of 17 sets for one root: the sets in the order of their first head', async () => {
    const x = await headWorld(5, 1)
    // 17 different nonempty sets of the 5 head signers.
    const sets: Person[][] = []
    for (let mask = 1; sets.length < 17; mask++) sets.push(x.heads.filter((_, i) => mask & (1 << i)))
    const heads = await Promise.all(sets.map((by, i) => x.hd(by, { expires: day(45 + i * 0.5) })))
    const { holder, logs } = await holderFor(x.view())
    const kept = await holdHeads(
      heads.map((h) => h.file),
      holder,
      logs,
      NOW,
    )
    expect(kept).toHaveLength(16)
    // All are current: the order is the later end first; the head of the earliest end is out.
    expect(await idsOf(kept)).toEqual(
      heads
        .toReversed()
        .slice(0, 16)
        .map((h) => h.id),
    )
  })

  it('takes round one from each set and round two in the same order of the sets, and stops at 16', async () => {
    const x = await headWorld(4, 1)
    const sets: Person[][] = []
    for (let mask = 1; sets.length < 9; mask++) sets.push(x.heads.filter((_, i) => mask & (1 << i)))
    const firsts = await Promise.all(sets.map((by, i) => x.hd(by, { expires: day(50 + i) })))
    const seconds = await Promise.all(sets.map((by, i) => x.hd(by, { expires: day(41 + i * 0.1) })))
    const { holder, logs } = await holderFor(x.view())
    const kept = await idsOf(
      await holdHeads(
        [...seconds, ...firsts].map((h) => h.file),
        holder,
        logs,
        NOW,
      ),
    )
    const order = [8, 7, 6, 5, 4, 3, 2, 1, 0]
    expect(kept).toEqual([...order.map((i) => firsts[i]!.id), ...order.slice(0, 7).map((i) => seconds[i]!.id)])
  })

  it('gives the same kept list from two input orders', async () => {
    const x = await headWorld(3, 1)
    const files: HeadFile[] = []
    for (let i = 0; i < 7; i++) files.push((await x.hd([x.heads[i % 3]!], { expires: day(45 + i) })).file)
    const { holder, logs } = await holderFor(x.view())
    const one = await holdHeads(files, holder, logs, NOW)
    const two = await holdHeads(files.toReversed(), holder, logs, NOW)
    expect(two).toEqual(one)
    expect(one).toHaveLength(6)
  })

  it('keeps an old head stale: it never displaces the current head of its set', async () => {
    const r = await rankWorld()
    const current = await r.hd({ expires: day(55) })
    const old = (n: number) =>
      head({
        root: r.w.RR,
        rootTop: null,
        scopes: [{ project: SW, branch: B, tip: word(`old tip ${n}`), delegateTop: null }],
        expires: day(60 + n),
        by: [r.w.H],
      })
    const { holder, logs } = await holderFor(r.w.view({ records: r.records }))
    const kept = await idsOf(
      await holdHeads([(await old(1)).file, current.file, (await old(2)).file], holder, logs, NOW),
    )
    expect(kept).toEqual([current.id, (await old(2)).id])
  })

  it('keeps an honest head that leaves one scope out current: later heads over an old tip do not evict it', async () => {
    const w = await base()
    const Gr = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    const Gnext = await renewal({ live: w.G, previous: w.G, expires: day(400) })
    await anchorAll(w.O, [Gr, Gnext])
    const honest = await w.hd(Gnext, { expires: day(50) })
    const thief = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        head({ root: w.RR, scopes: [headScope(w.G), headScope(Gr)], expires: day(65 + i), by: [w.H] }),
      ),
    )
    const files = [...thief.map((h) => h.file), honest.file]
    const view = w.view({ records: [w.G, Gr, Gnext] })
    const { holder, logs } = await holderFor(view, headPlaces([honest.record, ...thief.map((h) => h.record)]))
    expect(headRank(holder)(honest.record)).toBe(HEAD_CURRENT)
    expect(headRank(holder)(thief[0]!.record)).toBe(HEAD_STALE)
    expect(await idsOf(await holdHeads(files, holder, logs, NOW))).toEqual([honest.id, thief[3]!.id])
  })

  it('drops a head that does not count now, has ended, or ends too far ahead', async () => {
    const w = await base()
    const live = await w.hd(w.G, { expires: day(60) })
    const ended = await w.hd(w.G, { expires: day(39) })
    const future = await w.hd(w.G, { expires: day(80) })
    const stranger = await head({ root: w.RR, scopes: [headScope(w.G)], expires: day(61), by: [w.Ann] })
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const kept = await countedHeads([live.file, ended.file, future.file, stranger.file], holder, logs, NOW)
    expect(kept.map((h) => h.id)).toEqual([live.id])
    // No root walk: no head counts.
    expect(await countedHeads([live.file], { ...holder, rootSteps: [] }, logs, NOW)).toEqual([])
  })

  it('keeps 2 of ten copies of one set of a thief (the store full of them stays harmless)', async () => {
    const w = await base()
    const copies = await Promise.all(Array.from({ length: 10 }, (_, i) => w.hd(w.G, { expires: day(50 + i) })))
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    expect(
      await idsOf(
        await holdHeads(
          copies.map((h) => h.file),
          holder,
          logs,
          NOW,
        ),
      ),
    ).toEqual([copies[9]!.id, copies[8]!.id])
  })

  it('groups heads by the signers who count, never by the listed persons', async () => {
    // A 1-of-2 head set: a stolen key of H1 signs 16 heads that also list a stranger; the head of H2 stays.
    const x = await headWorld(2, 1)
    const [H1, H2] = x.heads as [Person, Person]
    const strangers: Person[] = []
    for (let i = 0; i < 16; i++) strangers.push(await person(`stranger ${i}`))
    const h2 = await x.hd([H2], { expires: day(50) })
    const thief = await Promise.all(strangers.map((s) => x.hd([H1, s], { expires: day(60), signers: [H1, s] })))
    const { holder, logs } = await holderFor(x.view({ logs: [x.O, x.Ann, H1, H2, ...strangers] }))
    const kept = await idsOf(await holdHeads([h2.file, ...thief.map((h) => h.file)], holder, logs, NOW))
    expect(kept).toContain(h2.id)
    expect(kept).toHaveLength(3)
  })
})

// ------------------------------------------------------------------ an offer

describe('the heads of an offer', SLOW, () => {
  it('refuses an offer of more than 16 heads of the root whole and keeps what the holder holds', async () => {
    const w = await base()
    const held = await w.hd(w.G, { expires: day(45) })
    const offered = await Promise.all(Array.from({ length: 17 }, (_, i) => w.hd(w.G, { expires: day(50 + i * 0.25) })))
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const over = await takeOfferedHeads({
      held: [held.file],
      offered: offered.map((h) => h.file),
      holder,
      logs,
      now: NOW,
      source: 'node.example',
    })
    expect(over).toEqual({ heads: [held.file], refused: 'The offer of node.example is over a limit. It is ignored.' })
    expect(offerLimitText('node.example')).toBe(over.refused)
    const ok = await takeOfferedHeads({
      held: [held.file],
      offered: offered.slice(0, 16).map((h) => h.file),
      holder,
      logs,
      now: NOW,
      source: 'node.example',
    })
    expect(ok.refused).toBeNull()
    expect(await idsOf(ok.heads)).toEqual([offered[15]!.id, offered[14]!.id])
  })

  it('drops the offered files that are not heads of the root before it counts the limit', async () => {
    const w = await base()
    const offered = await Promise.all(Array.from({ length: 16 }, (_, i) => w.hd(w.G, { expires: day(50 + i) })))
    const other = await head({
      root: { ...w.RR, chain: w.D.id },
      scopes: [headScope(w.G)],
      expires: day(60),
      by: [w.H],
    })
    const junk = { bytes: new Uint8Array([1]), signatures: [] }
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const taken = await takeOfferedHeads({
      held: [],
      offered: [...offered.map((h) => h.file), other.file, junk],
      holder,
      logs,
      now: NOW,
      source: 'a file',
    })
    expect(taken.refused).toBeNull()
    expect(taken.heads).toHaveLength(2)
  })
})

// ------------------------------------------------------------------ the head post of a node

describe('the head post of a node', SLOW, () => {
  it('refuses a head that is not in exact form (400) or is of another root (422)', async () => {
    const w = await base()
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const h = await w.hd(w.G)
    const junk = fileOf(h, [])
    expect(await nodeTakeHead({ posted: junk, stored: [], holder, logs, now: NOW })).toEqual({
      answer: { result: 'form', http: 400, reason: HEAD_FORM },
      store: [],
    })
    const other = await head({
      root: { ...w.RR, chain: w.D.id },
      scopes: [headScope(w.G)],
      expires: day(60),
      by: [w.H],
    })
    expect((await nodeTakeHead({ posted: other.file, stored: [], holder, logs, now: NOW })).answer).toEqual({
      result: 'root',
      http: 422,
    })
  })

  it('pools the posted items with the stored copy: the pool meets the threshold, the post alone does not', async () => {
    const x = await headWorld(2, 2)
    const [H1, H2] = x.heads as [Person, Person]
    const h = await x.hd([H1, H2])
    const { holder, logs } = await holderFor(x.view())
    const postH2 = fileOf(h, [await item(h, H2)])
    const alone = await nodeTakeHead({ posted: postH2, stored: [], holder, logs, now: NOW })
    expect(alone).toEqual({ answer: { result: 'short', http: 403 }, store: [] })
    // A stored copy that no longer counts alone (stored before a change) and the post of the other item.
    const storedH1 = fileOf(h, [await item(h, H1)])
    const pooled = await nodeTakeHead({ posted: postH2, stored: [storedH1], holder, logs, now: NOW })
    expect(pooled.answer).toEqual({ result: 'taken', http: 200, kept: true })
    expect(pooled.store).toEqual([
      fileOf(
        h,
        [await item(h, H1), await item(h, H2)].toSorted((a, b) => (a.person < b.person ? -1 : 1)),
      ),
    ])
  })

  it('refuses a head that ended or ends more than 30 days and 15 minutes after the time of the node (422)', async () => {
    const w = await base()
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    for (const expires of [day(40), day(71)]) {
      const h = await w.hd(w.G, { expires })
      expect((await nodeTakeHead({ posted: h.file, stored: [], holder, logs, now: NOW })).answer).toEqual({
        result: 'time',
        http: 422,
      })
    }
  })

  it('refuses a head that its walks do not meet (422) and takes it after the post brings the records', async () => {
    // A thief of the head key fills the store with heads over the old tip; the honest head names the revoke and the
    // new grant. A lagging node refuses the honest head alone; with the records of the post it keeps it first.
    const w = await base()
    const R = await revoke({ root: w.RR, previous: w.G, through: { sequence: 40, id: word('release 40') } })
    const Gnext = await grant({ root: w.RR, previous: R, delegate: w.Dc, expires: day(400) })
    await anchorAll(w.O, [R, Gnext])
    const lag = await holderFor(w.view({ records: [w.G] }))
    let store: readonly HeadFile[] = []
    const thief = await Promise.all(Array.from({ length: 20 }, (_, i) => w.hd(w.G, { expires: day(60 + i * 0.01) })))
    for (const h of thief)
      store = (await nodeTakeHead({ posted: h.file, stored: store, holder: lag.holder, logs: lag.logs, now: NOW }))
        .store
    expect(store).toHaveLength(2)
    const honest = await w.hd(Gnext, { expires: day(55) })
    expect(
      await nodeTakeHead({ posted: honest.file, stored: store, holder: lag.holder, logs: lag.logs, now: NOW }),
    ).toEqual({
      answer: { result: 'unmet', http: 422, code: 'D-HEAD-NEED', need: [{ kind: 'record', id: Gnext.id }] },
      store,
    })
    const after = await holderFor(w.view({ records: [w.G, R, Gnext] }))
    const taken = await nodeTakeHead({
      posted: honest.file,
      stored: store,
      holder: after.holder,
      logs: after.logs,
      now: NOW,
    })
    expect(taken.answer).toEqual({ result: 'taken', http: 200, kept: true })
    expect((await idsOf(taken.store))[0]).toBe(honest.id)
    // The thief posts again over the old tip: stale, the honest head stays first.
    for (const h of thief.slice(0, 5))
      store = (
        await nodeTakeHead({ posted: h.file, stored: taken.store, holder: after.holder, logs: after.logs, now: NOW })
      ).store
    expect((await idsOf(store))[0]).toBe(honest.id)
    // A head over a tip that nobody holds is refused with D-HEAD-NEED and the missing record need.
    const junkTip = await head({
      root: w.RR,
      scopes: [{ project: SW, branch: B, tip: word('junk tip'), delegateTop: null }],
      expires: day(60),
      by: [w.H],
    })
    expect(
      (await nodeTakeHead({ posted: junkTip.file, stored: store, holder: after.holder, logs: after.logs, now: NOW }))
        .answer,
    ).toEqual({ result: 'unmet', http: 422, code: 'D-HEAD-NEED', need: [{ kind: 'record', id: word('junk tip') }] })
  })

  it('counts every stored head again: after a device removal the heads of that key leave the store', async () => {
    const w = await base()
    const box = w.H.devices[0]!
    const touch = testKey('sk-ed25519', 'head scope touch')
    await w.H.setDevices([box, touch])
    const byBox = (expires: string) => w.hd(w.G, { expires })
    let store: readonly HeadFile[] = []
    for (const e of [day(55), day(58), day(59)]) {
      const h = await byBox(e)
      const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
      store = (await nodeTakeHead({ posted: h.file, stored: store, holder, logs, now: NOW })).store
    }
    expect(store).toHaveLength(2)
    await w.H.setDevices([touch])
    const honest = await w.hd(w.G, { expires: day(50) })
    const signed = fileOf(honest, [
      { person: w.H.id, key: touch.publicKey, signature: touch.sign(honest.file.bytes, HEAD_NAMESPACE) },
    ])
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const after = await nodeTakeHead({ posted: signed, stored: store, holder, logs, now: NOW })
    expect(after.store).toEqual([signed])
  })

  it('checks again only the posted items that are not in its store; a key of a stored item must still be a device', async () => {
    const x = await headWorld(2, 2)
    const [H1, H2] = x.heads as [Person, Person]
    const h = await x.hd([H1, H2])
    // The node checked this item when it stored it; here its text stands for that check.
    const storedItem = { person: H1.id, key: H1.devices[0]!.publicKey, signature: (await item(h, H2)).signature }
    const stored = fileOf(h, [storedItem])
    const posted = fileOf(h, [await item(h, H2)])
    const { holder, logs } = await holderFor(x.view())
    const post = await nodeTakeHead({ posted, stored: [stored], holder, logs, now: NOW })
    expect(post.answer).toEqual({ result: 'taken', http: 200, kept: true })
    // A holder that did not store the item checks it: it does not count.
    expect(await holdHeads([stored, posted], holder, logs, NOW)).toEqual([])
    // After H1 removes that device, the stored item no longer counts.
    await H1.setDevices([testKey('ed25519', 'head scope replaced device')])
    const later = await holderFor(x.view())
    const again = await nodeTakeHead({ posted, stored: [stored], holder: later.holder, logs: later.logs, now: NOW })
    expect(again.answer).toEqual({ result: 'short', http: 403 })
  })

  it('stores only the kept items: one item for each counted person', async () => {
    const w = await base()
    await w.H.setDevices([w.H.devices[0]!, testKey('ed25519', 'head scope other device')])
    const h = await head({ root: w.RR, scopes: [headScope(w.G)], expires: day(60), by: [w.H], allDevices: true })
    expect(h.file.signatures).toHaveLength(2)
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const post = await nodeTakeHead({ posted: h.file, stored: [], holder, logs, now: NOW })
    expect(post.store).toHaveLength(1)
    expect(post.store[0]!.signatures).toHaveLength(1)
  })

  it('takes a stale head that the full set does not keep and says so', async () => {
    const r = await rankWorld()
    const { holder, logs } = await holderFor(r.w.view({ records: r.records }))
    let store: readonly HeadFile[] = []
    for (const e of [day(55), day(56)])
      store = (await nodeTakeHead({ posted: (await r.hd({ expires: e })).file, stored: store, holder, logs, now: NOW }))
        .store
    const stale = await r.hd({ tip: r.w.G, expires: day(60) })
    const post = await nodeTakeHead({ posted: stale.file, stored: store, holder, logs, now: NOW })
    expect(post.answer).toEqual({ result: 'taken', http: 200, kept: false })
    expect(post.store).toEqual(store)
  })

  it('answers an unmet head with 422, D-HEAD-NEED and the sorted union of needs across root and followed scopes', async () => {
    const w = await base()
    const Gr = await grant({ root: w.RR, previous: null, delegate: w.D, expires: day(365), project: REG })
    const Rv = await revoke({ root: w.RR, previous: w.G, through: { sequence: 3, id: word('release 3') } })
    await anchorAll(w.O, [Gr, Rv])
    const hBoth = await head({
      root: w.RR,
      scopes: [headScope(Rv), headScope(Gr)],
      expires: day(55),
      by: [w.H],
    })
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }), headPlaces([hBoth.record]))
    const res = await nodeTakeHead({ posted: hBoth.file, stored: [], holder, logs, now: NOW })
    const expectedIds = [Gr.id, Rv.id].toSorted()
    expect(res).toEqual({
      answer: {
        result: 'unmet',
        http: 422,
        code: 'D-HEAD-NEED',
        need: expectedIds.map((id) => ({ kind: 'record', id })),
      },
      store: [],
    })
    // Unmet root part: held future root change adding new owner Q whose key log the node lacks.
    const Q = await person('Q')
    const ch = await rootChange({
      before: firstStep(w.rootFirst),
      owners: [w.O, Q],
      threshold: 1,
      heads: [w.H],
      carry: [carry(w.G)],
    })
    await anchorAll(w.O, [ch])
    const hRoot = await w.hd(w.G, { rootTop: ch.id, expires: day(55) })
    const lagRoot = await holderFor(w.view({ records: [w.G, ch], logs: [w.O, w.H, w.Ann] }))
    const rootRes = await nodeTakeHead({
      posted: hRoot.file,
      stored: [],
      holder: lagRoot.holder,
      logs: lagRoot.logs,
      now: NOW,
    })
    expect(rootRes).toEqual({
      answer: {
        result: 'unmet',
        http: 422,
        code: 'D-HEAD-NEED',
        need: [
          { kind: 'change', version: 2 },
          { kind: 'keylog', person: Q.id },
        ],
      },
      store: [],
    })
  })

  it('keeps held heads unchanged and takes no new head when the holder root walk is not valid', async () => {
    const O1 = await person('O1')
    const O2 = await person('O2')
    const H = await person('H', 'ed25519')
    const Ann = await person('Ann')
    const first = await rootPolicy([O1, O2], 1, [H])
    const RR = rootRef(first)
    const boot = await bootstrap(first, [O1, O2, H])
    const D = await policy([Ann], 1)
    const G = await grant({ root: RR, previous: null, delegate: D, expires: day(365) })
    const changeA = await rootChange({
      before: firstStep(first),
      owners: [O1],
      threshold: 1,
      heads: [H],
      carry: [carry(G)],
    })
    const changeB = await rootChange({
      before: firstStep(first),
      owners: [O2],
      threshold: 1,
      heads: [H],
      carry: [carry(G)],
    })
    await anchorAll(O1, [G, changeA])
    await anchorAll(O2, [changeB])
    const heldHead = await head({ root: RR, scopes: [headScope(G)], expires: day(50), by: [H] })
    const freshHead = await head({ root: RR, scopes: [headScope(G)], expires: day(55), by: [H] })
    // Conflicting root walk -> holder.rootSteps is empty.
    const { holder, logs } = await holderFor({
      pin: boot.pin,
      logs: [O1, O2, H, Ann],
      records: [G, changeA, changeB],
    })
    expect(holder.rootSteps).toEqual([])
    expect(await holdHeads([heldHead.file], holder, logs, NOW)).toEqual([heldHead.file])
    expect(
      await takeOfferedHeads({
        held: [heldHead.file],
        offered: [freshHead.file],
        holder,
        logs,
        now: NOW,
        source: 'node.example',
      }),
    ).toEqual({ heads: [heldHead.file], refused: null })
    const posted = await nodeTakeHead({ posted: freshHead.file, stored: [heldHead.file], holder, logs, now: NOW })
    expect(posted.answer.http).toBe(422)
    expect(posted.answer.result).toBe('unmet')
    expect(posted.store).toEqual([heldHead.file])
  })

  it('enforces the 64-head limit before pooling or checking signatures in every head function', async () => {
    const w = await base()
    const { holder, logs } = await holderFor(w.view({ records: [w.G] }))
    const good = await w.hd(w.G, { expires: day(55) })
    const held = await w.hd(w.G, { expires: day(50) })
    // 65 head files: the limit comes before pooling or verifying any signature.
    const many = Array.from({ length: 65 }, () => good.file)
    expect(await poolHeads(many, w.RR)).toEqual([])
    expect(await countedHeads(many, holder, logs, NOW)).toEqual([])
    expect(await holdHeads(many, holder, logs, NOW)).toEqual([])
    // Even 65 junk offered files are refused before pooling, leaving held heads unchanged.
    const junk65 = Array.from({ length: 65 }, () => ({ bytes: new Uint8Array([1]), signatures: [] }))
    expect(
      await takeOfferedHeads({
        held: [held.file],
        offered: junk65,
        holder,
        logs,
        now: NOW,
        source: 'node.example',
      }),
    ).toEqual({ heads: [held.file], refused: offerLimitText('node.example') })
    // nodeTakeHead with 64 stored files + 1 posted (> 64 total) refuses before pooling or verifying, keeping stored unchanged.
    const stored64 = Array.from({ length: 64 }, () => held.file)
    const over = await nodeTakeHead({
      posted: { bytes: new Uint8Array([1]), signatures: [] },
      stored: stored64,
      holder,
      logs,
      now: NOW,
    })
    expect(over.answer.http).toBe(422)
    expect(over.store).toBe(stored64)
  })
})
