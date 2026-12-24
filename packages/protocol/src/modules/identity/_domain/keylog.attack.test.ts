import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  anchoredAt,
  anchorItems,
  commitment,
  encodeEntry,
  KEYLOG_NAMESPACE,
  MAX_ANCHORS,
  MAX_LOG_ENTRIES,
  MAX_OFFERED_LOGS,
  mergeLogs,
  signerAt,
  verifyLog,
  type Anchor,
  type Entry,
  type LogState,
  type OfferedLog,
  type Signed,
} from './keylog.ts'
import { encodeRecord, recordId } from '../../release/_domain/record.ts'
import { inception, rotation, testKey, type TestKey } from './testing.ts'

/**
 * Attacks on the key log (docs/packages/protocol/policy-change.md, 'The anchor in a key log entry', and rule L1):
 * bad forms of an entry, anchors, the merge of trusted and offered copies. Each test states the answer that the
 * guide promises.
 */

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const stmt = (word: string) => 'stmt1:' + sha256(word)
const slot = (word: string) => 'slot1:' + sha256(word)
const item = (word: string, place = 'slot of ' + word): Anchor => ({ id: stmt(word), slot: slot(place) })
const sorted = (items: Anchor[]) => items.toSorted((a, b) => (a.id < b.id ? -1 : 1))
const FORM = 'The entry does not have the fields of a key log entry.'

async function stateOf(...log: Signed[]): Promise<LogState> {
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw new Error(result.reason)
  return result.state
}

/** An entry with any fields, signed by `signer` over its bytes. */
const signedRaw = (fields: Record<string, unknown>, signer?: TestKey): Signed => {
  const bytes = encodeRecord(fields as never)
  return { bytes, signatures: signer ? [signer.sign(bytes, KEYLOG_NAMESPACE)] : [] }
}

function orders<T>(list: readonly T[]): T[][] {
  if (list.length <= 1) return [[...list]]
  return list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]))
}

const plain = (answer: ReturnType<typeof mergeLogs>) => ({
  logs: [...answer.logs].map(([person, state]) => [person, state.entries.map(({ id }) => id)]),
  forked: answer.forked,
})

/** `mergeLogs` with each order of `offered` and with each copy given twice: one answer for all. */
function merge(trusted: Map<string, LogState>, offered: OfferedLog[], names?: Map<string, string>) {
  const first = mergeLogs(trusted, offered, names)
  for (const list of orders(offered)) {
    expect(plain(mergeLogs(trusted, list, names))).toEqual(plain(first))
    expect(plain(mergeLogs(trusted, [...list, ...list.toReversed()], names))).toEqual(plain(first))
  }
  return first
}

const offer = (state: LogState, source: string): OfferedLog => ({ state, source })

describe('attacks on the form of an entry', () => {
  const laptop = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')

  const base = async () => {
    const first = await inception([laptop], [paper])
    return {
      first,
      fields: {
        v: 2,
        kind: 'rotation',
        seq: 1,
        previous: await recordId('keylog1', first.bytes),
        devices: [laptop.publicKey],
        next: [await commitment(spare.publicKey)],
        retain: [] as string[],
        suites: ['ssh-ed25519'],
        reveals: [paper.publicKey],
      } as Record<string, unknown>,
    }
  }

  it('refuses each bad form of anchors with the form text, also when the rotation key signs it', async () => {
    const { first, fields } = await base()
    const many = sorted(Array.from({ length: MAX_ANCHORS + 1 }, (_, i) => item('record ' + i)))
    const x = item('x')
    const bad: unknown[] = [
      [{ id: x.id }],
      [{ slot: x.slot }],
      [{ ...x, at: 1 }],
      [{ id: x.id, slot: x.slot, extra: null }],
      [{ id: x.id, place: x.slot }],
      [{ ...x, slot: 'slot1:' + sha256('x').toUpperCase() }],
      [{ ...x, slot: 'slot1:' + sha256('x').slice(1) }],
      [{ ...x, slot: 'slot1:' + sha256('x') + '0' }],
      [{ ...x, slot: 'slot2:' + sha256('x') }],
      [{ ...x, slot: ' slot1:' + sha256('x') }],
      [{ ...x, slot: 5 }],
      [{ ...x, slot: null }],
      [{ ...x, id: 'keylog1:' + sha256('x') }],
      [{ ...x, id: 'policy1:' + sha256('x') }],
      [{ ...x, id: stmt('x').toUpperCase() }],
      [{ ...x, id: stmt('x') + '\n' }],
      [{ ...x, id: 1 }],
      sorted([item('a'), item('b')]).toReversed(),
      [item('a'), item('a')],
      [item('a'), item('a', 'other slot')],
      [],
      many,
      null,
      {},
      { 0: x },
      [null],
      ['stmt1:' + sha256('x')],
      [[x.id, x.slot]],
      true,
    ]
    for (const [n, anchors] of bad.entries()) {
      const entry = signedRaw({ ...fields, anchors }, paper)
      expect(await verifyLog([first, entry]), String(n)).toEqual({ status: 'invalid', at: 1, reason: FORM })
    }
    // 64 items and a single item are the bounds that pass.
    for (const anchors of [many.slice(0, MAX_ANCHORS), [x]])
      expect((await verifyLog([first, signedRaw({ ...fields, anchors }, paper)])).status).toBe('valid')
  })

  it('refuses anchors in a first entry, also signed by its device', async () => {
    const first = {
      v: 2,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [laptop.publicKey],
      next: [await commitment(paper.publicKey)],
      retain: [],
      suites: ['ssh-ed25519'],
    }
    expect(await verifyLog([signedRaw({ ...first, anchors: [item('x')] }, laptop)])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'The first entry cannot anchor a record. Only a rotation key can.',
    })
    // A bad form of anchors in the first entry is a form error first.
    expect(await verifyLog([signedRaw({ ...first, anchors: [] }, laptop)])).toEqual({
      status: 'invalid',
      at: 0,
      reason: FORM,
    })
    expect(await verifyLog([signedRaw({ ...first, anchors: null }, laptop)])).toEqual({
      status: 'invalid',
      at: 0,
      reason: FORM,
    })
  })

  it('refuses one ID in two entries, with another slot, also far apart', async () => {
    const first = await inception([laptop], [paper])
    const keys = Array.from({ length: 4 }, () => testKey('sk-ed25519'))
    const log: Signed[] = [first]
    let reveal = paper
    for (let seq = 1; seq <= 4; seq++) {
      const next = keys[seq - 1]!
      const anchors = seq === 1 ? [item('x')] : seq === 4 ? sorted([item('x', 'late'), item('y')]) : [item('z' + seq)]
      log.push(await rotation(log.at(-1)!, seq, reveal, [laptop], [next], { anchors }))
      reveal = next
    }
    expect(await verifyLog(log)).toEqual({ status: 'invalid', at: 4, reason: 'The key log anchors one record twice.' })
    // The refusal comes before the check of signatures: a bad signature gives the same answer.
    const unsigned = { ...log[4]!, signatures: [] }
    expect(await verifyLog([...log.slice(0, 4), unsigned])).toEqual({
      status: 'invalid',
      at: 4,
      reason: 'The key log anchors one record twice.',
    })
    expect((await verifyLog(log.slice(0, 4))).status).toBe('valid')
  })

  it('refuses a tenth key that is not anchors, and a ninth key in place of one that is needed', async () => {
    const { first, fields } = await base()
    for (const extra of [{ anchor: [item('x')] }, { Anchors: [item('x')] }, { anchors_: [item('x')] }, { x: 1 }])
      expect(await verifyLog([first, signedRaw({ ...fields, ...extra }, paper)])).toEqual({
        status: 'invalid',
        at: 1,
        reason: FORM,
      })
    for (const name of ['previous', 'retain', 'suites', 'devices', 'next', 'seq']) {
      const { [name]: _, ...rest } = fields
      expect(await verifyLog([first, signedRaw({ ...rest, anchors: [item('x')] }, paper)]), name).toEqual({
        status: 'invalid',
        at: 1,
        reason: FORM,
      })
    }
  })

  it('refuses a previous or reveal that is not null or a string, in a first and a later entry', async () => {
    const { first, fields } = await base()
    for (const value of [0, 1, true, false, [], paper.publicKey, { key: paper.publicKey }]) {
      for (const name of ['previous', 'reveals'])
        expect(await verifyLog([first, signedRaw({ ...fields, [name]: value }, paper)]), name).toEqual({
          status: 'invalid',
          at: 1,
          reason: FORM,
        })
      expect(
        await verifyLog([signedRaw({ ...fields, kind: 'inception', seq: 0, previous: null, reveals: value })]),
      ).toEqual({ status: 'invalid', at: 0, reason: FORM })
    }
  })

  it('refuses a reveal or a device that is a string but not a key, and never throws', async () => {
    const { first, fields } = await base()
    const { reveals: _r, ...baseNoReveals } = fields
    for (const junk of ['', 'x', 'ssh-ed25519', 'ssh-ed25519 !!!', 'ssh-ed25519 AAAA', 'sk-ssh-ed25519@openssh.com']) {
      const later = await verifyLog([first, signedRaw({ ...fields, reveals: [junk] }, paper)])
      expect(later, JSON.stringify(junk)).toMatchObject({ status: 'invalid', at: 1 })
      const devices = await verifyLog([first, signedRaw({ ...fields, devices: [laptop.publicKey, junk] }, paper)])
      expect(devices, JSON.stringify(junk)).toMatchObject({ status: 'invalid', at: 1 })
      const inceptionDevice = await verifyLog([
        signedRaw({ ...baseNoReveals, kind: 'inception', seq: 0, previous: null, devices: [junk] }),
      ])
      expect(inceptionDevice, JSON.stringify(junk)).toMatchObject({ status: 'invalid', at: 0 })
    }
  })

  it('refuses a retain list that is unsorted, has a duplicate, or holds an ID that is not a statement', async () => {
    const { first, fields } = await base()
    const [a, b] = [stmt('a'), stmt('b')].toSorted() as [string, string]
    for (const retain of [
      [b, a],
      [a, a],
      [a, 'stmt1:junk'],
      ['stmt1:' + sha256('a').toUpperCase()],
      ['keylog1:' + sha256('a')],
      [a, ''],
      [a + ' '],
      [5],
      'stmt1:' + sha256('a'),
      null,
    ])
      expect(await verifyLog([first, signedRaw({ ...fields, retain }, paper)]), JSON.stringify(retain)).toEqual({
        status: 'invalid',
        at: 1,
        reason: FORM,
      })
    expect((await verifyLog([first, signedRaw({ ...fields, retain: [a, b] }, paper)])).status).toBe('valid')
  })

  it('refuses bytes that decode but are not in the canonical form', async () => {
    const first = await inception([laptop], [paper])
    const entry = await rotation(first, 1, paper, [laptop], [spare], { anchors: [item('x')] })
    // Swap the field `kind` in front of `anchors`: the same fields in another order.
    const text = Buffer.from(entry.bytes).toString('latin1')
    const kind = '(5:kkind9:trotation)'
    expect(text.includes(kind)).toBe(true)
    expect(text.startsWith('(6:smap@1')).toBe(true)
    const moved = text.replace(kind, '').replace('(6:smap@1', '(6:smap@1' + kind)
    const bytes = new Uint8Array(Buffer.from(moved, 'latin1'))
    expect(bytes.length).toBe(entry.bytes.length)
    const result = await verifyLog([first, { bytes, signatures: [paper.sign(bytes, KEYLOG_NAMESPACE)] }])
    expect(result).toMatchObject({ status: 'invalid', at: 1 })
  })
})

describe('attacks on anchors that a reader reads', () => {
  it('finds an anchor in a log of 128 entries of 64 anchors each, fast', () => {
    const entries = Array.from({ length: MAX_LOG_ENTRIES }, (_, at) => ({
      id: 'keylog1:' + sha256('entry ' + at),
      entry: {
        anchors: at === 0 ? undefined : sorted(Array.from({ length: MAX_ANCHORS }, (__, i) => item(`${at}.${i}`))),
      } as Entry,
    }))
    const state: LogState = { person: entries[0]!.id, head: entries.at(-1)!.id, entries }
    const start = performance.now()
    const items = anchorItems(state)
    for (let at = 1; at < MAX_LOG_ENTRIES; at += 7) expect(anchoredAt(state, stmt(`${at}.63`))).toBe(at)
    expect(anchoredAt(state, stmt('none'))).toBe(-1)
    const time = performance.now() - start
    expect(items.length).toBe((MAX_LOG_ENTRIES - 1) * MAX_ANCHORS)
    expect(items.every((x, i) => i === 0 || items[i - 1]!.at <= x.at)).toBe(true)
    expect(time).toBeLessThan(1000)
  })

  it('verifies a log of 128 entries with 64 anchors each in limited time', { timeout: 120_000 }, async () => {
    const device = testKey('sk-ed25519')
    const recovery = testKey('sk-ed25519')
    const suites = ['sk-ssh-ed25519@openssh.com']
    const log: Signed[] = [await inception([device], [recovery], suites)]
    for (let seq = 1; seq < MAX_LOG_ENTRIES; seq++) {
      const anchors = sorted(Array.from({ length: MAX_ANCHORS }, (_, i) => item(`${seq}.${i}`)))
      log.push(await rotation(log.at(-1)!, seq, recovery, [device], [recovery], { suites, anchors }))
    }
    const start = performance.now()
    const state = await stateOf(...log)
    const time = performance.now() - start
    expect(anchorItems(state).length).toBe((MAX_LOG_ENTRIES - 1) * MAX_ANCHORS)
    expect(time).toBeLessThan(30_000)
  })

  it('keeps signerAt and retain the same with an anchor entry between a device and its removal', async () => {
    const laptop = testKey()
    const phone = testKey()
    const [r1, r2, r3] = [testKey('sk-ed25519'), testKey('sk-ed25519'), testKey('sk-ed25519')]
    const e0 = await inception([laptop, phone], [r1])
    // The anchor entry lists a retain that a removal would need; it removes nothing, so it keeps nothing.
    const e1 = await rotation(e0, 1, r1, [laptop, phone], [r2], { anchors: [item('x')], retain: [stmt('early')] })
    const e2 = await rotation(e1, 2, r2, [laptop], [r3], { retain: [stmt('kept')] })
    const state = await stateOf(e0, e1, e2)
    const [h0, h1, h2] = state.entries.map(({ id }) => id) as [string, string, string]
    expect(signerAt(state, h0, phone.publicKey, stmt('kept'))).toEqual({ status: 'valid', at: 0 })
    expect(signerAt(state, h1, phone.publicKey, stmt('kept'))).toEqual({ status: 'valid', at: 1 })
    expect(signerAt(state, h0, phone.publicKey, stmt('early')).status).toBe('invalid')
    expect(signerAt(state, h1, phone.publicKey, stmt('x')).status).toBe('invalid')
    expect(signerAt(state, h2, phone.publicKey, stmt('kept')).status).toBe('invalid')
    expect(signerAt(state, h1, laptop.publicKey, stmt('x'))).toEqual({ status: 'valid', at: 1 })
    // The removal does not touch the anchor.
    expect(anchoredAt(state, stmt('x'))).toBe(1)
    expect(anchorItems(state)).toEqual([{ ...item('x'), at: 1 }])
  })
})

describe('attacks on the merge of copies', () => {
  const device = testKey()
  const r = Array.from({ length: 8 }, () => testKey('sk-ed25519'))
  // Chain a: e0, a1 (anchors X), a2, a3. Fork f: e0, a1, f2, f3, f4 (the old recovery key r1 is not used again;
  // r2 was committed with r3 in a1). Fork b: e0, b1 (reveals r[1], the other key of e0).
  const world = (async () => {
    const e0 = await inception([device], [r[0]!, r[1]!])
    const a1 = await rotation(e0, 1, r[0]!, [device], [r[2]!, r[3]!], { anchors: [item('X')] })
    const a2 = await rotation(a1, 2, r[2]!, [device], [r[4]!])
    const a3 = await rotation(a2, 3, r[4]!, [device], [r[5]!])
    const f2 = await rotation(a1, 2, r[3]!, [device], [r[6]!], { anchors: [item('Y', 'slot of X')] })
    const f3 = await rotation(f2, 3, r[6]!, [device], [r[7]!])
    const f4 = await rotation(f3, 4, r[7]!, [device], [r[5]!])
    const b1 = await rotation(e0, 1, r[1]!, [device], [r[6]!])
    const stranger = await inception([testKey()], [testKey('sk-ed25519')])
    return {
      e0: await stateOf(e0),
      a1: await stateOf(e0, a1),
      a2: await stateOf(e0, a1, a2),
      a3: await stateOf(e0, a1, a2, a3),
      f2: await stateOf(e0, a1, f2),
      f4: await stateOf(e0, a1, f2, f3, f4),
      b1: await stateOf(e0, b1),
      stranger: await stateOf(stranger),
    }
  })()

  it('row 1: keeps the trusted copy for same, behind and other-person copies in each order', async () => {
    const { e0, a1, a2, stranger } = await world
    const person = e0.person
    const answer = merge(new Map([[person, a2]]), [
      offer(a2, 'node a'),
      offer(a1, 'node b'),
      offer(e0, 'node c'),
      offer(stranger, 'node d'),
    ])
    expect(answer.logs.get(person)).toBe(a2)
    expect(answer.logs.get(stranger.person)).toBe(stranger)
    expect(answer.forked).toEqual([])
  })

  it('row 1: a copy of another person offered with the name of a person changes only that other person', async () => {
    const { e0, a1, stranger } = await world
    const names = new Map([
      [e0.person, 'Ana'],
      [stranger.person, 'Ana'],
    ])
    const answer = merge(new Map([[e0.person, a1]]), [offer(stranger, 'owners-v2-aaaaaaaaaaaa.json')], names)
    expect(answer.logs.get(e0.person)).toBe(a1)
    expect(answer.logs.get(stranger.person)).toBe(stranger)
    expect(answer.forked).toEqual([])
    // A trusted copy filed under another person is an error of the caller, never a quiet swap.
    expect(() => mergeLogs(new Map([[e0.person, stranger]]), [offer(a1, 'node')])).toThrow('another person')
  })

  it('row 2: takes the longest of the ahead copies on one chain, with duplicates, in each order', async () => {
    const { e0, a1, a2, a3 } = await world
    const answer = merge(new Map([[e0.person, e0]]), [
      offer(a2, 'node a'),
      offer(a3, 'node b'),
      offer(a1, 'node c'),
      offer(a2, 'node d'),
    ])
    expect(answer.logs.get(e0.person)).toBe(a3)
    expect(answer.forked).toEqual([])
  })

  it('row 3: a trusted copy longer than each offered copy stays, and a conflict below it is ignored', async () => {
    const { e0, a1, a3, f2, f4 } = await world
    const person = e0.person
    const answer = merge(new Map([[person, a3]]), [offer(f4, 'node evil'), offer(f2, 'node b'), offer(a1, 'node c')])
    expect(answer.logs.get(person)).toBe(a3)
    expect(answer.forked).toEqual([
      {
        person,
        at: 2,
        kept: true,
        sources: ['node b', 'node evil'],
        reason:
          `You hold a copy of the key log of ${person} (4 entries, head ${a3.head}). Another copy from node b, ` +
          'node evil differs from entry 2. You keep your copy; you need not do anything. If you own a project ' +
          'with this person, tell its owners: a recovery key leaked, or the person made two logs.',
      },
    ])
  })

  it('a thief of an old recovery key: a fork BELOW the anchor that the reader relied on never removes the anchor', async () => {
    const { e0, a2, f4, b1 } = await world
    const person = e0.person
    // The reader trusts a2: entry 1 anchors X. The thief offers a longer fork from entry 1 (b1) and one from
    // entry 2 (f4, whose entry 2 anchors Y in the slot of X).
    const answer = merge(new Map([[person, a2]]), [offer(f4, 'node evil'), offer(b1, 'owners-v2-bbbbbbbbbbbb.json')])
    const log = answer.logs.get(person)!
    expect(log).toBe(a2)
    expect(anchoredAt(log, stmt('X'))).toBe(1)
    expect(anchoredAt(log, stmt('Y'))).toBe(-1)
    expect(answer.forked).toMatchObject([
      { person, at: 1, kept: true, sources: ['node evil', 'owners-v2-bbbbbbbbbbbb.json'] },
    ])
    // With the honest continuation offered too, the reader moves on and keeps X.
    const { a3 } = await world
    const moved = merge(new Map([[person, a2]]), [offer(f4, 'node evil'), offer(a3, 'node good')])
    expect(moved.logs.get(person)).toBe(a3)
    expect(anchoredAt(moved.logs.get(person)!, stmt('X'))).toBe(1)
  })

  it('row 4: two ahead copies that agree and then differ keep the common prefix, in each order', async () => {
    const { e0, a1, a3, f4 } = await world
    const person = e0.person
    const answer = merge(new Map([[person, e0]]), [offer(a3, 'node a'), offer(f4, 'node b'), offer(a1, 'node c')])
    expect(answer.logs.get(person)?.entries.map(({ id }) => id)).toEqual(a1.entries.map(({ id }) => id))
    expect(answer.logs.get(person)?.head).toBe(a1.head)
    expect(answer.forked).toEqual([
      {
        person,
        at: 2,
        kept: true,
        sources: ['node a', 'node b'],
        reason: `You got two newer copies of the key log of ${person} that differ from entry 2 (node a, node b). You keep entries 0 to 1.`,
      },
    ])
  })

  it('three offered copies with two forks: the lowest entry where copies differ counts', async () => {
    const { e0, a1, a3, f4, b1 } = await world
    const person = e0.person
    const trusted = merge(new Map([[person, e0]]), [offer(a3, 'n1'), offer(f4, 'n2'), offer(b1, 'n3')])
    expect(trusted.logs.get(person)?.entries.map(({ id }) => id)).toEqual([e0.head])
    expect(trusted.forked).toMatchObject([{ person, at: 1, kept: true, sources: ['n1', 'n2', 'n3'] }])
    const none = merge(new Map(), [offer(a3, 'n1'), offer(f4, 'n2'), offer(b1, 'n3'), offer(a1, 'n4')])
    expect(none.logs.has(person)).toBe(false)
    expect(none.forked).toMatchObject([{ person, at: 1, kept: false, sources: ['n1', 'n2', 'n3', 'n4'] }])
    // A trusted a1 sees b1 as a conflict and a3, f4 as two ahead copies that differ at 2.
    const both = merge(new Map([[person, a1]]), [offer(a3, 'n1'), offer(f4, 'n2'), offer(b1, 'n3')])
    expect(both.logs.get(person)?.head).toBe(a1.head)
    expect(both.forked).toMatchObject([
      { at: 1, kept: true, sources: ['n3'] },
      { at: 2, kept: true, sources: ['n1', 'n2'] },
    ])
  })

  it('rows 5 and 6: no trusted copy', async () => {
    const { e0, a1, a3, f4 } = await world
    const person = e0.person
    const chain = merge(new Map(), [offer(a1, 'n1'), offer(a3, 'n2'), offer(e0, 'n3'), offer(a1, 'n4')])
    expect(chain.logs.get(person)).toBe(a3)
    expect(chain.forked).toEqual([])
    const fork = merge(new Map(), [offer(f4, 'n2'), offer(a3, 'n1'), offer(a3, 'n3'), offer(a1, 'n4')])
    expect(fork.logs.has(person)).toBe(false)
    const heads = [
      [a3.head, 'n1'],
      [a3.head, 'n3'],
      [f4.head, 'n2'],
    ]
      .toSorted(([h1, s1], [h2, s2]) => (h1! < h2! ? -1 : h1! > h2! ? 1 : s1! < s2! ? -1 : 1))
      .map(([head, source]) => `head ${head} from ${source}`)
      .join(', ')
    expect(fork.forked).toEqual([
      {
        person,
        at: 2,
        kept: false,
        sources: ['n1', 'n2', 'n3'],
        reason:
          `You got two copies of the key log of ${person} that differ from entry 2: ${heads}. Remove the owners ` +
          'file that does not belong (xpscapes doctor lists it), or ask the person for the head of their log on a ' +
          `channel that you trust and add it: xpscapes contact add ${person} --node <address> --name <name>.`,
      },
    ])
  })

  it('puts a source and a name into the texts as they are, also with control characters or a long text', async () => {
    const { e0, a1, b1 } = await world
    const person = e0.person
    const long = 'n'.repeat(100_000)
    const control = 'node\u001b[2J\nfake line'
    const answer = merge(new Map([[person, a1]]), [offer(b1, control), offer(b1, long)], new Map([[person, 'A\tB']]))
    expect(answer.forked).toHaveLength(1)
    expect(answer.forked[0]!.sources).toEqual([long, control])
    expect(answer.forked[0]!.reason).toContain(`key log of A\tB (2 entries`)
    expect(answer.forked[0]!.reason).toContain(`from ${long}, ${control} differs from entry 1.`)
  })

  it('merges 1000 and 4096 offered copies of 128 entries in limited time', () => {
    // Plain states: mergeLogs reads only the IDs. Each copy shares 127 entries and has its own head.
    const shared = Array.from({ length: MAX_LOG_ENTRIES - 1 }, (_, i) => ({
      id: 'keylog1:' + sha256('e' + i),
      entry: {} as Entry,
    }))
    const person = shared[0]!.id
    const copy = (n: number): LogState => {
      const entries = [...shared, { id: 'keylog1:' + sha256('head ' + n), entry: {} as Entry }]
      return { person, head: entries.at(-1)!.id, entries }
    }
    for (const count of [1000, MAX_OFFERED_LOGS]) {
      const offered = Array.from({ length: count }, (_, n) => offer(copy(n), 'node ' + n))
      const trusted = { person, head: shared.at(-1)!.id, entries: shared }
      const start = performance.now()
      const none = mergeLogs(new Map(), offered)
      const withTrust = mergeLogs(new Map([[person, trusted]]), offered.toReversed())
      const time = performance.now() - start
      expect(none.logs.has(person)).toBe(false)
      expect(none.forked[0]!.at).toBe(MAX_LOG_ENTRIES - 1)
      expect(withTrust.logs.get(person)?.head).toBe(trusted.head)
      expect(withTrust.forked[0]!.sources).toHaveLength(count)
      expect(time).toBeLessThan(5000)
    }
  })

  it('takes an offered copy that the caller did not verify: the caller must run verifyLog first', async () => {
    const { e0, a1, b1 } = await world
    // A copy with a forged entry: mergeLogs reads only the IDs, so it cannot see the forgery.
    const forged: LogState = { ...b1, entries: [b1.entries[0]!, { ...b1.entries[1]!, id: 'keylog1:' + sha256('f') }] }
    forged.head = forged.entries[1]!.id
    expect(mergeLogs(new Map(), [offer(forged, 'node')]).logs.get(e0.person)).toBe(forged)
    expect(mergeLogs(new Map([[e0.person, e0]]), [offer(forged, 'node')]).logs.get(e0.person)).toBe(forged)
    expect(mergeLogs(new Map([[e0.person, a1]]), [offer(forged, 'node')]).logs.get(e0.person)).toBe(a1)
  })

  it('refuses a copy whose head or person is not its own last or first entry, so the order cannot change the answer', async () => {
    const { e0, a1, a2 } = await world
    // Two copies that claim one head: a deduplication by head would keep the one that comes first.
    const wrongHead: LogState = { ...a2, head: a1.head }
    const wrongPerson: LogState = { ...a1, person: 'keylog1:' + sha256('someone') }
    for (const bad of [wrongHead, wrongPerson]) {
      expect(() => mergeLogs(new Map(), [offer(a1, 'n1'), offer(bad, 'n2')])).toThrow()
      expect(() => mergeLogs(new Map(), [offer(bad, 'n2'), offer(a1, 'n1')])).toThrow()
    }
    expect(() => mergeLogs(new Map([[e0.person, wrongHead]]), [])).toThrow()
  })
})

describe('entries of today', () => {
  it('encodes an entry without anchors to the bytes and the ID of encodeRecord', async () => {
    const laptop = testKey()
    const paper = testKey('sk-ed25519')
    const first = await inception([laptop], [paper])
    const entry: Entry = {
      v: 2,
      kind: 'rotation',
      seq: 1,
      previous: await recordId('keylog1', first.bytes),
      devices: [laptop.publicKey],
      next: [await commitment(paper.publicKey)],
      retain: [stmt('a')],
      suites: ['ssh-ed25519'],
      reveals: [paper.publicKey],
    }
    const bytes = encodeEntry(entry)
    expect(bytes).toEqual(encodeRecord(entry as never))
    expect(await recordId('keylog1', bytes)).toBe(await recordId('keylog1', encodeRecord(entry as never)))
    expect(Buffer.from(bytes).toString('latin1')).not.toContain('anchors')
  })
})
