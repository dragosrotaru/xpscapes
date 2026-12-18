import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  anchoredAt,
  anchorItems,
  commitment,
  compareLogs,
  encodeEntry,
  KEYLOG_NAMESPACE,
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

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
/** A statement ID in its real form, made from a word. */
const stmt = (word: string) => 'stmt1:' + sha256(word)
/** An anchor item for the record `word` in the slot `place`. */
const item = (word: string, place = 'slot of ' + word): Anchor => ({ id: stmt(word), slot: 'slot1:' + sha256(place) })
const sorted = (items: Anchor[]) => items.toSorted((a, b) => (a.id < b.id ? -1 : 1))

/** Proofs for `signerAt`: one covers only the ID of `other`, one covers nothing. */
const other = (retained: string) => retained === stmt('other')
const never = () => false

describe('the key log of a person', () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')

  it('keeps one person through a rotation that a committed key signs', async () => {
    const first = await inception([laptop, phone], [paper, spare])
    const second = await rotation(first, 1, paper, [laptop], [spare])
    const result = await verifyLog([first, second])
    expect(result.status).toBe('valid')
    if (result.status !== 'valid') return
    expect(result.state.person).toBe(await recordId('keylog1', first.bytes))
    expect(result.state.person).toMatch(/^keylog1:[0-9a-f]{64}$/)
    expect(result.state.head).toBe(await recordId('keylog1', second.bytes))
  })

  it('refuses a change that a device key signs, as a thief of a laptop would', async () => {
    const first = await inception([laptop, phone], [paper])
    // The thief signs with the device and reveals the real rotation key, which they do not hold.
    expect(
      (await verifyLog([first, await rotation(first, 1, paper, [laptop], [spare], { signer: laptop })])).status,
    ).toBe('invalid')
    // The thief reveals the device key itself.
    const stolen = await verifyLog([first, await rotation(first, 1, laptop, [laptop], [spare])])
    expect(stolen).toMatchObject({ status: 'invalid', reason: expect.stringContaining('not committed') })
  })

  it('refuses a change by a key that an older entry had as a device, also when an entry names it by mistake', async () => {
    const oldPhone = testKey('sk-ed25519')
    const first = await inception([laptop, oldPhone], [paper])
    // The person removes the old phone, and names its key as the next rotation key by mistake.
    const second = await rotation(first, 1, paper, [laptop], [oldPhone])
    expect((await verifyLog([first, second])).status).toBe('valid')
    // The thief of the old phone now tries to add a key of their own.
    const third = await rotation(second, 2, oldPhone, [laptop, testKey()], [spare])
    expect(await verifyLog([first, second, third])).toMatchObject({
      status: 'invalid',
      at: 2,
      reason: expect.stringContaining('was a device key'),
    })
  })

  it('refuses a rotation key that nobody touched, and a device key that is also a rotation key', async () => {
    const first = await inception([laptop], [paper])
    expect((await verifyLog([first, await rotation(first, 1, paper, [laptop], [spare], { flags: 0 })])).status).toBe(
      'invalid',
    )
    expect(await verifyLog([await inception([laptop], [laptop])])).toMatchObject({
      status: 'invalid',
      reason: expect.stringContaining('also a next'),
    })
  })

  it('refuses an entry that is not in its canonical form, or with the wrong number', async () => {
    const first = await inception([laptop], [paper])
    const padded = new Uint8Array(first.bytes.length + 1)
    padded.set(first.bytes)
    padded[first.bytes.length] = 0x20 // trailing space violates canonical csexp1 framing
    expect((await verifyLog([{ ...first, bytes: padded }])).status).toBe('invalid')
    const second = await rotation(first, 2, paper, [laptop], [spare])
    expect((await verifyLog([first, second])).status).toBe('invalid')
  })

  it('keeps the statements of a removed device only when the removal lists them', async () => {
    const first = await inception([laptop, phone], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare], { retain: [stmt('kept')] })
    const result = await verifyLog([first, second])
    if (result.status !== 'valid') throw new Error(result.reason)
    const old = result.state.entries[0]!.id
    expect(signerAt(result.state, old, phone.publicKey, stmt('kept')).status).toBe('valid')
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:backdated').status).toBe('invalid')
    expect(signerAt(result.state, result.state.head, phone.publicKey, 'stmt1:new').status).toBe('invalid')
    expect(signerAt(result.state, result.state.head, laptop.publicKey, 'stmt1:new').status).toBe('valid')
    expect(signerAt(result.state, 'keylog1:unknown', laptop.publicKey, 'stmt1:new').status).toBe('cannot-verify')
  })

  it('keeps a statement that a kept statement covers, only in the entry that removes the key', async () => {
    const first = await inception([laptop, phone], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare], { retain: [stmt('tip')] })
    const third = await rotation(second, 2, spare, [laptop], [testKey('sk-ed25519')], { retain: [stmt('other')] })
    const result = await verifyLog([first, second, third])
    if (result.status !== 'valid') throw new Error(result.reason)
    const old = result.state.entries[0]!.id
    const asked: string[] = []
    const tip = (retained: string) => {
      asked.push(retained)
      return retained === stmt('tip')
    }
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:early', tip)).toEqual({ status: 'valid', at: 0 })
    // `covers` gets only the IDs of the removing entry, never the ID of an entry after it.
    expect(asked).toEqual([stmt('tip')])
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:early', other).status).toBe('invalid')
    expect(signerAt(result.state, old, phone.publicKey, 'stmt1:early', never).status).toBe('invalid')
    expect(signerAt(result.state, old, phone.publicKey, stmt('tip'), never).status).toBe('valid')
    // A key that no entry removed needs no proof, and the head must still be known and hold the key.
    expect(signerAt(result.state, old, laptop.publicKey, 'stmt1:early', never).status).toBe('valid')
    expect(signerAt(result.state, 'keylog1:unknown', phone.publicKey, 'stmt1:early', tip).status).toBe('cannot-verify')
    expect(signerAt(result.state, result.state.head, phone.publicKey, 'stmt1:early', tip).status).toBe('invalid')
  })

  it('gives the answer of no proof when the proof covers nothing, in random logs', async () => {
    const keys = [laptop, phone, testKey(), testKey()]
    const ids = ['stmt1:a', 'stmt1:b', 'stmt1:c', 'stmt1:d']
    let seed = 7
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
      return (seed >>> 16) % n
    }
    const pick = <T>(list: readonly T[]) => list.filter(() => random(2) === 1)
    for (let n = 0; n < 500; n++) {
      // `signerAt` reads only the entries of the state, so the state needs no signatures here.
      const entries = Array.from({ length: 1 + random(4) }, (_, i) => ({
        id: 'keylog1:' + i,
        entry: { devices: pick(keys).map((k) => k.publicKey), retain: pick(ids) } as Entry,
      }))
      const state = { person: 'keylog1:0', head: entries.at(-1)!.id, entries }
      const head = 'keylog1:' + random(5)
      const key = keys[random(keys.length)]!.publicKey
      const statement = ids[random(ids.length)]!
      const plain = signerAt(state, head, key, statement)
      expect(
        signerAt(state, head, key, statement, () => false),
        String(n),
      ).toEqual(plain)
      expect(
        signerAt(state, head, key, statement, (r) => r === statement),
        String(n),
      ).toEqual(plain)
      // A proof can only turn `invalid` into `valid`.
      const all = signerAt(state, head, key, statement, () => true)
      if (plain.status !== 'invalid') expect(all, String(n)).toEqual(plain)
    }
  })

  it('shows two different entries at one number as a conflict', async () => {
    const first = await inception([laptop], [paper, spare])
    const a = await verifyLog([first, await rotation(first, 1, paper, [laptop], [spare])])
    const b = await verifyLog([first, await rotation(first, 1, spare, [phone], [paper])])
    const short = await verifyLog([first])
    if (a.status !== 'valid' || b.status !== 'valid' || short.status !== 'valid') throw new Error('setup')
    expect(compareLogs(a.state, b.state)).toBe('conflict')
    expect(compareLogs(a.state, short.state)).toBe('ahead')
    expect(compareLogs(short.state, a.state)).toBe('behind')
  })
})

/** Verifies a test log and gives its state. */
async function stateOf(...log: Signed[]): Promise<LogState> {
  const result = await verifyLog(log)
  if (result.status !== 'valid') throw new Error(result.reason)
  return result.state
}

/** The answer of `signerAt` without its reason. */
const strip = ({ status }: { status: string }) => status

/** An entry with any fields, encoded as a record. Form checks come before the check of signatures. */
const raw = (fields: Record<string, unknown>): Signed => ({ bytes: encodeRecord(fields as never), signatures: [] })

describe('the fields of an entry', () => {
  const laptop = testKey()
  const paper = testKey('sk-ed25519')
  const spare = testKey('sk-ed25519')
  const FORM = 'The entry does not have the fields of a key log entry.'

  it('keeps the bytes of an entry that anchors nothing', () => {
    const entry: Entry = {
      v: 1,
      kind: 'rotation',
      seq: 1,
      previous: 'keylog1:' + '1'.repeat(64),
      devices: ['ssh-ed25519 AAAA'],
      next: ['sha384:' + '2'.repeat(96)],
      reveal: 'ssh-ed25519 BBBB',
      retain: ['stmt1:' + '3'.repeat(64)],
      suites: ['ssh-ed25519'],
    }
    // The bytes of this entry before entries could anchor (the encoder was `encodeRecord(entry)`).
    const before =
      '28363a736d6170403128383a6b646576696365732831373a747373682d656432353531392041414141292928353a6b6b696e6439' +
      '3a74726f746174696f6e2928353a6b6e657874283130343a747368613338343a3232323232323232323232323232323232323232' +
      '32323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232' +
      '323232323232323232323232323232323232323232323232292928393a6b70726576696f757337333a746b65796c6f67313a3131' +
      '31313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131313131' +
      '313131313131313131312928373a6b72657461696e2837313a7473746d74313a3333333333333333333333333333333333333333' +
      '3333333333333333333333333333333333333333333333333333333333333333333333333333333333333333292928373a6b7265' +
      '7665616c31373a747373682d6564323535313920424242422928343a6b736571393a6900000000000000012928373a6b73756974' +
      '65732831323a747373682d65643235353139292928323a6b76393a6900000000000000012929'
    expect(Buffer.from(encodeEntry(entry)).toString('hex')).toBe(before)
    expect(Buffer.from(encodeEntry({ ...entry, anchors: undefined })).toString('hex')).toBe(before)
    expect(encodeEntry(entry)).toEqual(encodeRecord(entry as never))
  })

  it('refuses each form error of previous, reveal, retain, anchors and the count of fields', async () => {
    const first = await inception([laptop], [paper])
    const base = {
      v: 1,
      kind: 'rotation',
      seq: 1,
      previous: await recordId('keylog1', first.bytes),
      devices: [laptop.publicKey],
      next: [await commitment(spare.publicKey)],
      reveal: paper.publicKey,
      retain: [] as string[],
      suites: ['ssh-ed25519'],
    }
    const many = Array.from({ length: 65 }, (_, i) => item('record ' + i))
    const bad: Record<string, unknown>[] = [
      { ...base, previous: 5 },
      { ...base, previous: [] },
      { ...base, reveal: 7 },
      { ...base, reveal: { key: paper.publicKey } },
      { ...base, retain: ['stmt1:kept'] },
      { ...base, retain: [stmt('a'), stmt('b')].toSorted().toReversed() },
      { ...base, retain: [stmt('a'), stmt('a')] },
      { ...base, anchors: [] },
      { ...base, anchors: null },
      { ...base, anchors: 'stmt1:' },
      { ...base, anchors: sorted(many) },
      { ...base, anchors: [{ ...item('x'), extra: 1 }] },
      { ...base, anchors: [{ id: stmt('x') }] },
      { ...base, anchors: [{ ...item('x'), slot: 'slot1:short' }] },
      { ...base, anchors: [{ ...item('x'), slot: stmt('x') }] },
      { ...base, anchors: [{ ...item('x'), id: 'stmt1:x' }] },
      { ...base, anchors: [[stmt('x'), 'slot1:' + sha256('x')]] },
      { ...base, anchors: sorted([item('x'), item('y')]).toReversed() },
      { ...base, anchors: [item('x'), item('x', 'another slot')] },
      { ...base, extra: 1 },
      { ...base, anchors: [item('x')], extra: 1 },
    ]
    for (const [n, fields] of bad.entries())
      expect(await verifyLog([first, raw(fields)]), String(n)).toEqual({ status: 'invalid', at: 1, reason: FORM })
    // The form check also holds for the first entry.
    expect(await verifyLog([raw({ ...base, kind: 'inception', seq: 0, previous: 0, reveal: null })])).toEqual({
      status: 'invalid',
      at: 0,
      reason: FORM,
    })
    // The same fields with 64 sorted anchors and sorted statements decode, and the entry is valid.
    const good = await rotation(first, 1, paper, [laptop], [spare], {
      retain: [stmt('a'), stmt('b')].toSorted(),
      anchors: sorted(many.slice(0, 64)),
    })
    expect((await verifyLog([first, good])).status).toBe('valid')
  })

  it('refuses an anchor in the first entry', async () => {
    const entry: Entry = {
      v: 1,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [laptop.publicKey],
      next: [await commitment(paper.publicKey)],
      reveal: null,
      retain: [],
      suites: ['ssh-ed25519'],
      anchors: [item('x')],
    }
    const bytes = encodeEntry(entry)
    expect(await verifyLog([{ bytes, signatures: [laptop.sign(bytes, KEYLOG_NAMESPACE)] }])).toEqual({
      status: 'invalid',
      at: 0,
      reason: 'The first entry cannot anchor a record. Only a rotation key can.',
    })
  })

  it('refuses one record in two entries', async () => {
    const first = await inception([laptop], [paper])
    const second = await rotation(first, 1, paper, [laptop], [spare], { anchors: [item('x')] })
    const third = await rotation(second, 2, spare, [laptop], [testKey('sk-ed25519')], {
      anchors: sorted([item('y'), item('x', 'another slot')]),
    })
    expect(await verifyLog([first, second, third])).toEqual({
      status: 'invalid',
      at: 2,
      reason: 'The key log anchors one record twice.',
    })
  })

  it('accepts an entry that only anchors: the same devices, suites and recovery key', async () => {
    const hardware = testKey('sk-ed25519')
    const suites = ['sk-ssh-ed25519@openssh.com']
    const first = await inception([hardware], [paper], suites)
    // The person commits the same recovery key again, so each approval costs one touch of the same key.
    const second = await rotation(first, 1, paper, [hardware], [paper], { suites, anchors: [item('change 2')] })
    const third = await rotation(second, 2, paper, [hardware], [paper], {
      suites,
      anchors: sorted([item('change 3'), item('resolve 3')]),
    })
    const state = await stateOf(first, second, third)
    expect(state.entries.map(({ entry }) => entry.retain)).toEqual([[], [], []])
    expect(state.entries[0]!.entry.anchors).toBeUndefined()
    expect(anchoredAt(state, stmt('change 2'))).toBe(1)
    expect(anchoredAt(state, stmt('resolve 3'))).toBe(2)
    expect(anchoredAt(state, stmt('change 4'))).toBe(-1)
    expect(anchorItems(state)).toEqual([
      { ...item('change 2'), at: 1 },
      ...sorted([item('change 3'), item('resolve 3')]).map((a) => ({ ...a, at: 2 })),
    ])
    // A device key cannot write the entry, so a thief of the device cannot approve.
    const stolen = await rotation(first, 1, paper, [hardware], [paper], {
      suites,
      anchors: [item('change 2')],
      signer: hardware,
    })
    expect((await verifyLog([first, stolen])).status).toBe('invalid')
  })

  it('keeps an anchor when a later entry removes a device', async () => {
    const phone = testKey()
    const first = await inception([laptop, phone], [paper])
    const plain = await rotation(first, 1, paper, [laptop, phone], [spare])
    const anchoring = await rotation(first, 1, paper, [laptop, phone], [spare], { anchors: [item('x')] })
    const next = testKey('sk-ed25519')
    const removal = (before: Signed) => rotation(before, 2, spare, [laptop], [next], { retain: [stmt('kept')] })
    const withAnchor = await stateOf(first, anchoring)
    const removed = await stateOf(first, anchoring, await removal(anchoring))
    const removedPlain = await stateOf(first, plain, await removal(plain))
    expect(anchoredAt(removed, stmt('x'))).toBe(1)
    expect(anchorItems(removed)).toEqual(anchorItems(withAnchor))
    // `signerAt` gives the same answers with and without the anchor.
    for (const state of [removed, removedPlain])
      for (const head of [0, 1, 2])
        for (const key of [laptop, phone])
          for (const id of [stmt('kept'), stmt('x'), stmt('other')]) {
            const at = (s: LogState) => s.entries[head]!.id
            expect(strip(signerAt(state, at(state), key.publicKey, id))).toBe(
              strip(signerAt(removedPlain, at(removedPlain), key.publicKey, id)),
            )
          }
  })
})

/** Each order of a list. */
function orders<T>(list: readonly T[]): T[][] {
  if (list.length <= 1) return [[...list]]
  return list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]))
}

/** The answer of `mergeLogs` as plain data, to compare the answers of each order. */
const plainAnswer = (answer: ReturnType<typeof mergeLogs>) => ({
  logs: [...answer.logs].map(([person, state]) => [person, state.head]),
  forked: answer.forked,
})

const offer = (state: LogState, source: string): OfferedLog => ({ state, source })

/** Runs `mergeLogs` with each order of `offered`, checks that each answer is the same, and gives it. */
function merge(trusted: Map<string, LogState>, offered: OfferedLog[], names?: Map<string, string>) {
  const answers = orders(offered).map((list) => mergeLogs(trusted, list, names))
  for (const answer of answers) expect(plainAnswer(answer)).toEqual(plainAnswer(answers[0]!))
  return answers[0]!
}

describe('merge of trusted and offered copies of key logs', () => {
  const device = testKey()
  const keys: TestKey[] = Array.from({ length: 6 }, () => testKey('sk-ed25519'))
  const [r1, r2, r3, r4, r5, r6] = keys as [TestKey, TestKey, TestKey, TestKey, TestKey, TestKey]
  // One person: entry 0 commits r1 and r2. Chain a: 0, a1, a2 (a1 commits r3 and r4, a2 reveals r3).
  // Chain c forks a at entry 2 (reveals r4). Chain b forks at entry 1 (reveals r2).
  const build = async () => {
    const e0 = await inception([device], [r1, r2])
    const a1 = await rotation(e0, 1, r1, [device], [r3, r4])
    const a2 = await rotation(a1, 2, r3, [device], [r5])
    const c2 = await rotation(a1, 2, r4, [device], [r6])
    const b1 = await rotation(e0, 1, r2, [device], [r5])
    const stranger = await inception([testKey()], [r6])
    return {
      root: await stateOf(e0),
      a1: await stateOf(e0, a1),
      a2: await stateOf(e0, a1, a2),
      c2: await stateOf(e0, a1, c2),
      b1: await stateOf(e0, b1),
      stranger: await stateOf(stranger),
    }
  }
  const logs = build()
  it('keeps the trusted copy when each offered copy is the same, behind, or of another person', async () => {
    const { root, a1, stranger } = await logs
    const person = root.person
    const answer = merge(new Map([[person, a1]]), [
      offer(a1, 'node one'),
      offer(root, 'owners-v2-aaaaaaaaaaaa.json'),
      offer(stranger, 'node two'),
    ])
    expect(answer.logs.get(person)).toBe(a1)
    expect(answer.logs.get(stranger.person)).toBe(stranger)
    expect(answer.forked).toEqual([])
  })

  it('refuses a trusted copy that is filed under another person', async () => {
    const { root, stranger } = await logs
    expect(() => mergeLogs(new Map([[root.person, stranger]]), [])).toThrow(
      `The trusted copy for ${root.person} is the key log of another person.`,
    )
  })

  it('takes the longest of the newer copies on one chain', async () => {
    const { root, a1, a2 } = await logs
    const answer = merge(new Map([[root.person, root]]), [offer(a1, 'node one'), offer(a2, 'node two')])
    expect(answer.logs.get(root.person)).toBe(a2)
    expect(answer.forked).toEqual([])
  })

  it('ignores a copy that differs from the trusted copy, and still takes a copy that continues it', async () => {
    const { root, a1, a2, b1 } = await logs
    const person = root.person
    const reason = (name: string, sources: string) =>
      `You hold a copy of the key log of ${name} (2 entries, head ${a1.head}). Another copy from ${sources} ` +
      'differs from entry 1. You keep your copy; you need not do anything. If you own a project with this ' +
      'person, tell its owners: a recovery key leaked, or the person made two logs.'
    const alone = merge(new Map([[person, a1]]), [offer(b1, 'node two')])
    expect(alone.logs.get(person)).toBe(a1)
    expect(alone.forked).toEqual([
      { person, at: 1, kept: true, sources: ['node two'], reason: reason(person, 'node two') },
    ])
    // No freeze: a copy that continues the trusted copy counts after the fork. The name replaces the ID.
    const later = merge(
      new Map([[person, a1]]),
      [offer(b1, 'node two'), offer(a2, 'node one'), offer(b1, 'owners-v2-aaaaaaaaaaaa.json')],
      new Map([[person, 'Ana']]),
    )
    expect(later.logs.get(person)).toBe(a2)
    expect(later.forked).toEqual([
      {
        person,
        at: 1,
        kept: true,
        sources: ['node two', 'owners-v2-aaaaaaaaaaaa.json'],
        reason: reason('Ana', 'node two, owners-v2-aaaaaaaaaaaa.json'),
      },
    ])
  })

  it('keeps the common entries of two newer copies that differ from each other', async () => {
    const { root, a2, c2 } = await logs
    const person = root.person
    const answer = merge(new Map([[person, root]]), [offer(a2, 'node one'), offer(c2, 'node two')])
    // The trusted copy has entry 0; the newer copies agree on entries 0 and 1 and differ at entry 2.
    expect(answer.logs.get(person)?.entries.map(({ id }) => id)).toEqual(a2.entries.slice(0, 2).map(({ id }) => id))
    expect(answer.logs.get(person)?.head).toBe(a2.entries[1]!.id)
    expect(answer.forked).toEqual([
      {
        person,
        at: 2,
        kept: true,
        sources: ['node one', 'node two'],
        reason: `You got two newer copies of the key log of ${person} that differ from entry 2 (node one, node two). You keep entries 0 to 1.`,
      },
    ])
    // A trusted copy older than the fork at entry 1 keeps entry 0 only.
    const { b1 } = await logs
    const early = merge(new Map([[person, root]]), [offer(a2, 'node one'), offer(b1, 'node two')])
    expect(early.logs.get(person)?.head).toBe(root.head)
    expect(early.forked).toMatchObject([{ at: 1, kept: true, sources: ['node one', 'node two'] }])
  })

  it('takes the longest copy on one chain when no copy is trusted', async () => {
    const { root, a1, a2 } = await logs
    const answer = merge(new Map(), [offer(root, 'file'), offer(a2, 'node one'), offer(a1, 'node two')])
    expect(answer.logs.get(root.person)).toBe(a2)
    expect(answer.forked).toEqual([])
  })

  it('gives no log when no copy is trusted and two copies differ', async () => {
    const { root, a1, a2, b1 } = await logs
    const person = root.person
    const answer = merge(new Map(), [
      offer(a2, 'node one'),
      offer(b1, 'owners-v2-bbbbbbbbbbbb.json'),
      offer(a1, 'node two'),
    ])
    expect(answer.logs.has(person)).toBe(false)
    const heads = [
      { head: a2.head, source: 'node one' },
      { head: a1.head, source: 'node two' },
      { head: b1.head, source: 'owners-v2-bbbbbbbbbbbb.json' },
    ]
      .toSorted((x, y) => (x.head < y.head ? -1 : x.head > y.head ? 1 : x.source < y.source ? -1 : 1))
      .map(({ head, source }) => `head ${head} from ${source}`)
      .join(', ')
    expect(answer.forked).toEqual([
      {
        person,
        at: 1,
        kept: false,
        sources: ['node one', 'node two', 'owners-v2-bbbbbbbbbbbb.json'],
        reason:
          `You got two copies of the key log of ${person} that differ from entry 1: ${heads}. Remove the owners ` +
          'file that does not belong (xpscapes doctor lists it), or ask the person for the head of their log on a ' +
          `channel that you trust and add it: xpscapes contact add ${person} --node <address> --name <name>.`,
      },
    ])
  })

  it('checks the number of copies and of entries before it works', async () => {
    const { root } = await logs
    const many = Array.from({ length: MAX_OFFERED_LOGS + 1 }, () => offer(root, 'node'))
    expect(() => mergeLogs(new Map(), many)).toThrow(`more than ${MAX_OFFERED_LOGS} copies`)
    const long = { ...root, entries: Array.from({ length: MAX_LOG_ENTRIES + 1 }, () => root.entries[0]!) }
    expect(() => mergeLogs(new Map(), [offer(long, 'node')])).toThrow(`1 to ${MAX_LOG_ENTRIES} entries`)
    expect(() => mergeLogs(new Map([[root.person, long]]), [])).toThrow(`1 to ${MAX_LOG_ENTRIES} entries`)
    expect(() => mergeLogs(new Map(), [offer({ ...root, entries: [] }, 'node')])).toThrow('1 to')
  })
})
