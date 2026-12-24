import { describe, expect, it } from 'vitest'
import { commitment, encodeEntry, KEYLOG_NAMESPACE, verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import {
  CHECKPOINT_NAMESPACE,
  encodeCheckpoint,
  inclusionProof,
  MAX_CHECKPOINT_BYTES,
  MAX_CHECKPOINT_RECORDS,
  MAX_CHECKPOINT_SIGNATURES,
  MAX_CHECKPOINT_SUBJECT,
  MAX_CHECKPOINT_TEXT,
  merkleRoot,
  verifyCheckpoint,
  verifyInclusion,
  type Checkpoint,
  type CheckpointSignature,
} from './checkpoint.ts'
import { MAX_RELEASE_BYTES, MAX_RELEASE_SIGNATURES } from './release.ts'
import { fingerprint, readPublicKey } from '../../identity/_domain/sshsig.ts'
import { hybridKey, inception, oneFormText, rotation, testKey, type TestKey } from '../../identity/_domain/testing.ts'

async function person(key: TestKey): Promise<LogState> {
  const result = await verifyLog([await inception([key], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])])
  if (result.status !== 'valid') throw new Error(result.reason)
  return result.state
}

describe('the tree of the records', () => {
  it('proves that each record is in it, for each size of tree', async () => {
    for (const size of [1, 2, 3, 5, 8, 13]) {
      const ids = Array.from({ length: size }, (_, i) => `stmt1:${i}`)
      const root = await merkleRoot(ids)
      for (let i = 0; i < size; i++) {
        const proof = await inclusionProof(ids, i)
        expect(await verifyInclusion(root, size, i, ids[i]!, proof)).toBe(true)
        expect(await verifyInclusion(root, size, i, 'stmt1:other', proof)).toBe(false)
        if (size > 1) expect(await verifyInclusion(root, size, (i + 1) % size, ids[i]!, proof)).toBe(false)
      }
    }
  })

  it('keeps a leaf apart from a node, as RFC 6962 does', async () => {
    expect(await merkleRoot(['a', 'b'])).not.toBe(await merkleRoot(['b', 'a']))
    expect(await merkleRoot([])).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('a checkpoint with witnesses', async () => {
  const author = testKey('sk-ed25519')
  const friend = testKey('sk-ed25519')
  const other = testKey('sk-ed25519')
  const [a, f, o] = await Promise.all([person(author), person(friend), person(other)])
  const logs = new Map([
    [a.person, a],
    [f.person, f],
    [o.person, o],
  ])
  const ids = ['stmt1:r0', 'stmt1:r1', 'stmt1:r2']
  const checkpoint: Checkpoint = {
    v: 1,
    kind: 'checkpoint',
    subject: 'branch1:aurora',
    sequence: 2,
    previous: null,
    size: ids.length,
    root: await merkleRoot(ids),
    claimed: '2026-12-17T10:00:00Z',
  }
  const bytes = encodeCheckpoint(checkpoint)
  const sig = (who: LogState, key: TestKey, flags?: number) => ({
    person: who.person,
    keylog: who.head,
    key: key.publicKey,
    signature: key.sign(bytes, CHECKPOINT_NAMESPACE, flags),
  })

  it('needs the author and the number of witnesses that the reader asks for', async () => {
    const both = [sig(a, author), sig(f, friend)]
    expect(await verifyCheckpoint(bytes, both, { logs, author: a.person, witnesses: 1 })).toMatchObject({
      status: 'valid',
      signers: [a.person, f.person],
    })
    expect((await verifyCheckpoint(bytes, [sig(f, friend)], { logs, author: a.person })).status).toBe('invalid')
    expect((await verifyCheckpoint(bytes, [sig(a, author)], { logs, author: a.person, witnesses: 1 })).status).toBe(
      'invalid',
    )
    expect(
      (await verifyCheckpoint(bytes, [sig(a, author), sig(f, friend, 0)], { logs, author: a.person, witnesses: 1 }))
        .status,
    ).toBe('invalid')
  })

  it('counts each witness once and cannot verify a witness whose log it lacks', async () => {
    const twice = [sig(a, author), sig(f, friend), sig(f, friend)]
    expect((await verifyCheckpoint(bytes, twice, { logs, author: a.person, witnesses: 2 })).status).toBe('invalid')
    const partial = new Map([[a.person, a]])
    expect(
      (
        await verifyCheckpoint(bytes, [sig(a, author), sig(o, other)], {
          logs: partial,
          author: a.person,
          witnesses: 1,
        })
      ).status,
    ).toBe('cannot-verify')
  })
})

const CLASSIC = 'sk-ssh-ed25519@openssh.com'
const PQ = 'ssh-mldsa44-ed25519'
const NO_SIGNATURE = 'The author or enough witnesses did not sign.'
const FORM = 'A signature of the checkpoint does not have the fields person, keylog, key and signature.'
const NOT_A_CHECKPOINT = 'The record is not a checkpoint.'

type Signer = { log: LogState; sign: (bytes: Uint8Array, key?: 'classic' | 'pq') => Promise<CheckpointSignature> }

/** A person with one hardware key and, with `pq`, one hybrid post-quantum key: both suites in the entry. */
async function signer(pq: boolean): Promise<Signer> {
  const hw = testKey('sk-ed25519')
  const hybrid = pq ? await hybridKey() : undefined
  if (pq && !hybrid) throw new Error('This Node has no ML-DSA-44.')
  const paper = testKey('sk-ed25519')
  const entry = encodeEntry({
    v: 2,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices: (hybrid ? [hw.publicKey, hybrid.publicKey] : [hw.publicKey]).toSorted(),
    next: [await commitment(paper.publicKey)],
    retain: [],
    suites: (hybrid ? [CLASSIC, PQ] : [CLASSIC]).toSorted(),
  })
  const signatures = [hw.sign(entry, KEYLOG_NAMESPACE)]
  if (hybrid) signatures.push(await hybrid.sign(entry, KEYLOG_NAMESPACE))
  const result = await verifyLog([{ bytes: entry, signatures }])
  if (result.status !== 'valid') throw new Error(result.reason)
  const log = result.state
  return {
    log,
    sign: async (bytes, key = 'classic') => ({
      person: log.person,
      keylog: log.head,
      key: key === 'classic' ? hw.publicKey : hybrid!.publicKey,
      signature:
        key === 'classic' ? hw.sign(bytes, CHECKPOINT_NAMESPACE) : await hybrid!.sign(bytes, CHECKPOINT_NAMESPACE),
    }),
  }
}

describe('the limits of a checkpoint, before any work', async () => {
  const author = await signer(false)
  const logs = new Map([[author.log.person, author.log]])
  const options = { logs, author: author.log.person }
  const base: Checkpoint = {
    v: 1,
    kind: 'checkpoint',
    subject: 'branch1:aurora',
    sequence: 0,
    previous: null,
    size: 0,
    root: await merkleRoot([]),
    claimed: '2026-12-17T10:00:00Z',
  }
  const bytes = encodeCheckpoint(base)
  const good = await author.sign(bytes)

  it('takes the limits of a release', () => {
    expect(MAX_CHECKPOINT_BYTES).toBe(MAX_RELEASE_BYTES)
    expect(MAX_CHECKPOINT_SIGNATURES).toBe(MAX_RELEASE_SIGNATURES)
  })

  it('refuses a record one byte above its limit, before the ID', async () => {
    const edge = new Uint8Array(MAX_CHECKPOINT_BYTES)
    expect(await verifyCheckpoint(edge, [], options)).toMatchObject({ status: 'invalid', reason: NO_SIGNATURE })
    const above = new Uint8Array(MAX_CHECKPOINT_BYTES + 1)
    const result = await verifyCheckpoint(above, [], options)
    expect(result).toMatchObject({ status: 'invalid', reason: 'The checkpoint record is too large.' })
    expect(result.id).toBeUndefined()
  })

  it('refuses one signature above its limit', async () => {
    const edge = Array.from({ length: MAX_CHECKPOINT_SIGNATURES }, () => good)
    expect((await verifyCheckpoint(bytes, edge, options)).status).toBe('valid')
    const above = [...edge, good]
    const result = await verifyCheckpoint(bytes, above, options)
    expect(result).toMatchObject({ status: 'invalid', reason: 'The checkpoint has too many signatures.' })
    expect(result.id).toBeUndefined()
  })

  it('refuses a text of a signature item one character above its limit', async () => {
    // The longest signature text in the one form within the limit. It is no good signature. A text in the one form
    // cannot have each length, so the text at the limit is a few characters shorter than the limit.
    const edge = oneFormText(MAX_CHECKPOINT_TEXT)
    expect(edge.length).toBeGreaterThan(MAX_CHECKPOINT_TEXT - 5)
    expect(await verifyCheckpoint(bytes, [{ ...good, signature: edge }], options)).toMatchObject({
      status: 'invalid',
      reason: NO_SIGNATURE,
    })
    const above = oneFormText(MAX_CHECKPOINT_TEXT + 5)
    expect(above.length).toBeGreaterThan(MAX_CHECKPOINT_TEXT)
    expect(await verifyCheckpoint(bytes, [{ ...good, signature: above }], options)).toMatchObject({
      status: 'invalid',
      reason: FORM,
    })
    // A key line cannot be padded and stay a key: one above the limit is refused for its form.
    const key = 'ssh-ed25519 ' + 'A'.repeat(MAX_CHECKPOINT_TEXT)
    const result = await verifyCheckpoint(bytes, [{ ...good, key }], options)
    expect(result).toMatchObject({ status: 'invalid', reason: FORM })
    expect(result.id).toBeUndefined()
  })

  it('refuses each wrong form of a signature item before any hash', async () => {
    const wrong: unknown[] = [
      null,
      'text',
      [good.person, good.keylog, good.key, good.signature],
      { ...good, extra: 'x' },
      { person: good.person, keylog: good.keylog, key: good.key },
      { ...good, person: 'keylog1:' + 'A'.repeat(64) },
      { ...good, person: 1 },
      { ...good, keylog: 'stmt1:' + '0'.repeat(64) },
      { ...good, keylog: null },
      { ...good, key: good.key + ' a comment' },
      { ...good, key: 'ssh-ed25519 not-base64' },
      { ...good, key: 'ssh-rsa ' + good.key.split(' ')[1] },
      { ...good, key: 7 },
      { ...good, signature: 'no armor' },
      { ...good, signature: good.signature.replace('\n', '\n!') },
      { ...good, signature: undefined },
    ]
    for (const item of wrong) {
      const result = await verifyCheckpoint(bytes, [good, item as CheckpointSignature], options)
      expect(result, JSON.stringify(item)).toMatchObject({ status: 'invalid', reason: FORM })
      expect(result.id).toBeUndefined()
    }
  })

  it('refuses required suites that are not distinct known key types, at most 6', async () => {
    for (const requiredSuites of [['ssh-rsa'], [PQ, PQ], [CLASSIC, PQ, 'ssh-ed25519', 'x', 'y', 'z', 'w'], 'text'])
      expect(
        await verifyCheckpoint(bytes, [good], { ...options, requiredSuites: requiredSuites as string[] }),
      ).toMatchObject({ status: 'invalid', reason: 'The required suites are not at most 6 distinct key types.' })
  })
})

describe('the signatures come before the record', async () => {
  const author = await signer(false)
  const logs = new Map([[author.log.person, author.log]])
  const options = { logs, author: author.log.person }
  // The decoder refuses these bytes with its own text.
  const garbage = new TextEncoder().encode('garbage that no decoder takes')

  it('never decodes bytes with no signature, and says nothing about their form', async () => {
    const result = await verifyCheckpoint(garbage, [], options)
    expect(result).toMatchObject({ status: 'invalid', reason: NO_SIGNATURE, signers: [] })
    expect(result.id).toMatch(/^stmt1:[0-9a-f]{64}$/)
  })

  it('never decodes bytes with only a bad signature, or only a signature of an unknown person', async () => {
    const stranger = await signer(false)
    const bad = { ...(await author.sign(garbage)), signature: (await author.sign(new Uint8Array([1]))).signature }
    expect(await verifyCheckpoint(garbage, [bad], options)).toMatchObject({ status: 'invalid', reason: NO_SIGNATURE })
    expect(await verifyCheckpoint(garbage, [await stranger.sign(garbage)], options)).toMatchObject({
      status: 'cannot-verify',
      reason: 'The reader does not have the key log of a signer.',
    })
  })

  it('decodes the bytes when a person counts, and refuses them then', async () => {
    const result = await verifyCheckpoint(garbage, [await author.sign(garbage)], options)
    expect(result.status).toBe('invalid')
    expect(result.reason).not.toBe(NO_SIGNATURE)
    expect(result.signers).toEqual([])
  })
})

describe('each suite of a signer', async () => {
  const author = await signer(true)
  const classic = await signer(false)
  const logs = new Map([
    [author.log.person, author.log],
    [classic.log.person, classic.log],
  ])
  const checkpoint: Checkpoint = {
    v: 1,
    kind: 'checkpoint',
    subject: 'branch1:aurora',
    sequence: 0,
    previous: null,
    size: 0,
    root: await merkleRoot([]),
    claimed: '2026-12-17T10:00:00Z',
  }
  const bytes = encodeCheckpoint(checkpoint)

  it('counts a hybrid signer with both suites, and gives the suites that signed', async () => {
    const result = await verifyCheckpoint(bytes, [await author.sign(bytes), await author.sign(bytes, 'pq')], {
      logs,
      author: author.log.person,
    })
    expect(result).toMatchObject({
      status: 'valid',
      signers: [author.log.person],
      signed: [{ person: author.log.person, keylog: author.log.head, suites: [CLASSIC, PQ].toSorted() }],
      incomplete: [],
    })
  })

  it('does not count a hybrid signer whose post-quantum signature was removed, and names the suite', async () => {
    const result = await verifyCheckpoint(bytes, [await author.sign(bytes)], { logs, author: author.log.person })
    expect(result).toMatchObject({
      status: 'invalid',
      signers: [],
      signed: [],
      incomplete: [{ person: author.log.person, keylog: author.log.head, missing: [PQ] }],
    })
    expect(result.reason).toBe(`The signatures of ${author.log.person} do not have the suites ${PQ}. ${NO_SIGNATURE}`)
    // Also with a post-quantum signature alone.
    const alone = await verifyCheckpoint(bytes, [await author.sign(bytes, 'pq')], { logs, author: author.log.person })
    expect(alone.incomplete).toEqual([{ person: author.log.person, keylog: author.log.head, missing: [CLASSIC] }])
  })

  it('names the missing suite of a witness when it is why the answer is not valid', async () => {
    const signatures = [await classic.sign(bytes), await author.sign(bytes)]
    const result = await verifyCheckpoint(bytes, signatures, { logs, author: classic.log.person, witnesses: 1 })
    expect(result.status).toBe('invalid')
    expect(result.signers).toEqual([classic.log.person])
    expect(result.reason).toContain(`do not have the suites ${PQ}`)
  })

  it('demands each suite of requiredSuites of each signer', async () => {
    const both = [await author.sign(bytes), await author.sign(bytes, 'pq')]
    expect(
      (await verifyCheckpoint(bytes, both, { logs, author: author.log.person, requiredSuites: [PQ] })).status,
    ).toBe('valid')
    // A person whose entry lacks the suite does not count.
    const result = await verifyCheckpoint(bytes, [await classic.sign(bytes)], {
      logs,
      author: classic.log.person,
      requiredSuites: [PQ],
    })
    expect(result).toMatchObject({
      status: 'invalid',
      incomplete: [{ person: classic.log.person, keylog: classic.log.head, missing: [PQ] }],
    })
    expect(result.reason).toContain(PQ)
    // Without the option, the classical signer counts.
    expect(
      (await verifyCheckpoint(bytes, [await classic.sign(bytes)], { logs, author: classic.log.person })).status,
    ).toBe('valid')
  })

  it('counts a person whose one signature is given with two heads of the key log once, at the latest head', async () => {
    const device = testKey('sk-ed25519')
    const paper = testKey('sk-ed25519')
    const paper2 = testKey('sk-ed25519')
    const first = await inception([device], [paper], [CLASSIC])
    const second = await rotation(first, 1, paper, [device], [paper2], { suites: [CLASSIC] })
    const log = await verifyLog([first, second])
    if (log.status !== 'valid') throw new Error(log.reason)
    const state = log.state
    const at = (head: string): CheckpointSignature => ({
      person: state.person,
      keylog: head,
      key: device.publicKey,
      signature: device.sign(bytes, CHECKPOINT_NAMESPACE),
    })
    const two = new Map([[state.person, state]])
    const old = state.entries[0]!.id
    expect((await verifyCheckpoint(bytes, [at(old)], { logs: two, author: state.person })).status).toBe('valid')
    expect((await verifyCheckpoint(bytes, [at(state.head)], { logs: two, author: state.person })).status).toBe('valid')
    // The head of a signature item is not signed: any party can add a copy with another head. It removes nobody.
    const result = await verifyCheckpoint(bytes, [at(old), at(state.head)], { logs: two, author: state.person })
    expect(result).toMatchObject({
      status: 'valid',
      signers: [state.person],
      signed: [{ person: state.person, keylog: state.head, suites: [CLASSIC] }],
    })
  })
})

describe('the form of the record', async () => {
  const author = await signer(false)
  const logs = new Map([[author.log.person, author.log]])
  const base: Checkpoint = {
    v: 1,
    kind: 'checkpoint',
    subject: 'branch1:aurora',
    sequence: 1,
    previous: 'stmt1:' + 'a'.repeat(64),
    size: 0,
    root: await merkleRoot([]),
    claimed: '2026-12-17T10:00:00Z',
  }
  const check = async (fields: Record<string, unknown>) => {
    const bytes = encodeCheckpoint({ ...base, ...fields } as Checkpoint)
    return verifyCheckpoint(bytes, [await author.sign(bytes)], { logs, author: author.log.person })
  }

  it('takes one spelling of the ISO 8601 form of the other records for claimed, and nothing else', async () => {
    expect((await check({ claimed: '2026-12-17T10:00:00Z' })).status).toBe('valid')
    const parsed = [
      '2026-12-17T10:00Z',
      '2026-12-17T10:00:00.123+02:00',
      '2026-12-17T10:00:00.500Z',
      '2026-12-17T24:00:00Z',
      '2026-12-17',
      '2026-12-17T10:00:00',
      '2026-12-17 10:00:00Z',
      'December 17, 2026 10:00 UTC',
      'Thu, 17 Dec 2026 10:00:00 GMT',
      '2026-02-30T10:00:00Z',
    ]
    for (const claimed of parsed) {
      expect(Number.isNaN(Date.parse(claimed)), claimed).toBe(false)
      expect(await check({ claimed }), claimed).toMatchObject({ status: 'invalid', reason: NOT_A_CHECKPOINT })
    }
    for (const claimed of ['not-a-date', '', ' 2026-12-17T10:00:00Z', 1_765_965_600_000, null])
      expect(await check({ claimed }), String(claimed)).toMatchObject({ status: 'invalid', reason: NOT_A_CHECKPOINT })
  })

  it('limits the subject and gives previous the form of a checkpoint ID', async () => {
    expect((await check({ subject: 's'.repeat(MAX_CHECKPOINT_SUBJECT) })).status).toBe('valid')
    expect(await check({ subject: 's'.repeat(MAX_CHECKPOINT_SUBJECT + 1) })).toMatchObject({ reason: NOT_A_CHECKPOINT })
    expect(await check({ subject: '' })).toMatchObject({ reason: NOT_A_CHECKPOINT })
    expect((await check({ previous: null })).status).toBe('valid')
    for (const previous of [
      '',
      'stmt1:abc',
      'keylog1:' + 'a'.repeat(64),
      'stmt1:' + 'A'.repeat(64),
      'x'.repeat(10_000),
    ])
      expect(await check({ previous })).toMatchObject({ reason: NOT_A_CHECKPOINT })
  })

  it('limits the size of the tree', async () => {
    expect((await check({ size: MAX_CHECKPOINT_RECORDS })).status).toBe('valid')
    expect(await check({ size: MAX_CHECKPOINT_RECORDS + 1 })).toMatchObject({ reason: NOT_A_CHECKPOINT })
  })

  it('keeps exactly the 8 fields', async () => {
    expect(await check({ extra: 1 })).toMatchObject({ reason: NOT_A_CHECKPOINT })
    const { previous: _, ...seven } = base
    const bytes = encodeCheckpoint(seven as unknown as Checkpoint)
    expect(
      await verifyCheckpoint(bytes, [await author.sign(bytes)], { logs, author: author.log.person }),
    ).toMatchObject({ reason: NOT_A_CHECKPOINT })
  })
})

describe('the tree of the records at its limit', () => {
  const ids = Array.from({ length: MAX_CHECKPOINT_RECORDS }, (_, i) => `stmt1:${i.toString(16).padStart(64, '0')}`)

  it('proves a record of a tree at the limit', { timeout: 600_000 }, async () => {
    const root = await merkleRoot(ids)
    const index = MAX_CHECKPOINT_RECORDS - 1
    const proof = await inclusionProof(ids, index)
    expect(proof).toHaveLength(16)
    expect(await verifyInclusion(root, MAX_CHECKPOINT_RECORDS, index, ids[index]!, proof)).toBe(true)
  })

  it('refuses one record above the limit before any hash', async () => {
    const above = [...ids, 'stmt1:more']
    await expect(merkleRoot(above)).rejects.toThrow(`at most ${MAX_CHECKPOINT_RECORDS} records`)
    await expect(inclusionProof(above, 0)).rejects.toThrow(`at most ${MAX_CHECKPOINT_RECORDS} records`)
    expect(await verifyInclusion('sha256:' + '0'.repeat(64), MAX_CHECKPOINT_RECORDS + 1, 0, 'stmt1:0', [])).toBe(false)
  })

  it('refuses an index that is not the place of a record', async () => {
    for (const index of [-1, 3, 1.5, Number.NaN])
      await expect(inclusionProof(['a', 'b', 'c'], index)).rejects.toThrow('The index is not the place')
  })

  it('answers false at once for a size or an index that is no whole number', async () => {
    const root = await merkleRoot(['a', 'b'])
    for (const [size, index] of [
      [Number.POSITIVE_INFINITY, 0],
      [Number.NaN, 0],
      [2.5, 0],
      [2, 0.5],
      [2, Number.NaN],
      [0, 0],
    ] as const)
      expect(await verifyInclusion(root, size, index, 'a', [])).toBe(false)
    // A size of NaN made a path of no step: the root of one record alone was a proof for a tree of that size.
    const single = await merkleRoot(['a'])
    expect(await verifyInclusion(single, 1, 0, 'a', [])).toBe(true)
    for (const size of [Number.NaN, 2.5, Number.POSITIVE_INFINITY])
      expect(await verifyInclusion(single, size, 0, 'a', [])).toBe(false)
  })
})

describe('a signature that must not count', async () => {
  const device = testKey('sk-ed25519')
  const paper = testKey('sk-ed25519')
  const paper2 = testKey('sk-ed25519')
  const first = await inception([device], [paper], [CLASSIC])
  const state = await verifyLog([first])
  if (state.status !== 'valid') throw new Error(state.reason)
  const a = state.state
  const checkpoint: Checkpoint = {
    v: 1,
    kind: 'checkpoint',
    subject: 'branch1:aurora',
    sequence: 0,
    previous: null,
    size: 0,
    root: await merkleRoot([]),
    claimed: '2026-12-17T10:00:00Z',
  }
  const bytes = encodeCheckpoint(checkpoint)
  const item = (signature: string, who = a): CheckpointSignature => ({
    person: who.person,
    keylog: who.head,
    key: device.publicKey,
    signature,
  })
  const logs = new Map([[a.person, a]])
  const options = { logs, author: a.person }

  it('refuses a signature of another namespace, of other bytes, or with no touch or no PIN', async () => {
    expect((await verifyCheckpoint(bytes, [item(device.sign(bytes, CHECKPOINT_NAMESPACE))], options)).status).toBe(
      'valid',
    )
    for (const signature of [
      device.sign(bytes, 'xpscapes-release@1'),
      device.sign(encodeCheckpoint({ ...checkpoint, sequence: 1 }), CHECKPOINT_NAMESPACE),
      device.sign(bytes, CHECKPOINT_NAMESPACE, 0x01),
      device.sign(bytes, CHECKPOINT_NAMESPACE, 0x04),
    ])
      expect(await verifyCheckpoint(bytes, [item(signature)], options)).toMatchObject({
        status: 'invalid',
        reason: NO_SIGNATURE,
        signers: [],
      })
  })

  it('refuses a key that a later head removed, and a head that the log does not have', async () => {
    const other = testKey('sk-ed25519')
    const second = await rotation(first, 1, paper, [other], [paper2], { suites: [CLASSIC] })
    const later = await verifyLog([first, second])
    if (later.status !== 'valid') throw new Error(later.reason)
    const removed = new Map([[a.person, later.state]])
    const signature = device.sign(bytes, CHECKPOINT_NAMESPACE)
    expect(await verifyCheckpoint(bytes, [item(signature)], { logs: removed, author: a.person })).toMatchObject({
      status: 'invalid',
      signers: [],
    })
    const unknownHead = { ...item(signature), keylog: 'keylog1:' + 'b'.repeat(64) }
    expect((await verifyCheckpoint(bytes, [unknownHead], options)).status).not.toBe('valid')
  })

  it('counts one device key for one person only: the author is never its own witness', async () => {
    // Person B adds the device key of the author in a rotation. That key signs the entry (the proof of possession),
    // so its holder chose to share it.
    const bDevice = testKey('sk-ed25519')
    const bPaper = testKey('sk-ed25519')
    const bPaper2 = testKey('sk-ed25519')
    const bFirst = await inception([bDevice], [bPaper], [CLASSIC])
    const bSecond = await rotation(bFirst, 1, bPaper, [bDevice, device], [bPaper2], { suites: [CLASSIC] })
    const b = await verifyLog([bFirst, bSecond])
    if (b.status !== 'valid') throw new Error(b.reason)
    const two = new Map([
      [a.person, a],
      [b.state.person, b.state],
    ])
    const signature = device.sign(bytes, CHECKPOINT_NAMESPACE)
    const result = await verifyCheckpoint(bytes, [item(signature), item(signature, b.state)], {
      logs: two,
      author: a.person,
      witnesses: 1,
    })
    expect(result.status).toBe('invalid')
    expect(result.signers).not.toContain(b.state.person)
    const print = await fingerprint(readPublicKey(device.publicKey).blob)
    expect(result.reason).toBe(
      `The device key ${print} has signatures for 2 persons (${[a.person, b.state.person].toSorted().join(', ')}). ` +
        `It counts for none. ${NO_SIGNATURE}`,
    )
  })

  it('does not let one person meet the required suite of another', async () => {
    const hybrid = await signer(true)
    const classic = await signer(false)
    const both = new Map([
      [hybrid.log.person, hybrid.log],
      [classic.log.person, classic.log],
    ])
    const signatures = [await hybrid.sign(bytes), await hybrid.sign(bytes, 'pq'), await classic.sign(bytes)]
    const result = await verifyCheckpoint(bytes, signatures, {
      logs: both,
      author: classic.log.person,
      witnesses: 1,
      requiredSuites: [PQ],
    })
    expect(result.status).toBe('invalid')
    expect(result.signers).toEqual([hybrid.log.person])
  })

  it('takes one spelling of the claimed time', async () => {
    for (const claimed of ['2026-12-17T10:00Z', '2026-12-17T10:00:00.000Z', '2026-12-17T11:00:00+01:00']) {
      const other = encodeCheckpoint({ ...checkpoint, claimed })
      expect(
        await verifyCheckpoint(other, [item(device.sign(other, CHECKPOINT_NAMESPACE))], options),
        claimed,
      ).toMatchObject({ status: 'invalid', reason: NOT_A_CHECKPOINT })
    }
  })
})

describe('a proof that must not verify', () => {
  it('refuses upper-case hex, extra or missing hashes, and the place beside the last leaf', async () => {
    const ids = ['a', 'b', 'c']
    const root = await merkleRoot(ids)
    const proof = await inclusionProof(ids, 2)
    expect(await verifyInclusion(root, 3, 2, 'c', proof)).toBe(true)
    expect(await verifyInclusion(root.toUpperCase().replace('SHA256', 'sha256'), 3, 2, 'c', proof)).toBe(false)
    expect(await verifyInclusion(root, 3, 2, 'c', [proof[0]!.toUpperCase()])).toBe(false)
    expect(await verifyInclusion(root, 3, 2, 'c', [...proof, proof[0]!])).toBe(false)
    expect(await verifyInclusion(root, 3, 2, 'c', [])).toBe(false)
    expect(await verifyInclusion(root, 3, 3, 'c', proof)).toBe(false)
    expect(await verifyInclusion(root, 4, 2, 'c', proof)).toBe(false)
  })

  it('proves a record only with the size of the tree of its root', async () => {
    // The proof of record 2 of 3 is the node of records 0 and 1. With a size of 2 it reads that node as the hash
    // of a leaf, and the path hashes to the same root. The answer is true only for the signed size.
    const root = await merkleRoot(['a', 'b', 'c'])
    const proof = await inclusionProof(['a', 'b', 'c'], 2)
    expect(await verifyInclusion(root, 2, 1, 'c', proof)).toBe(true)
  })
})
