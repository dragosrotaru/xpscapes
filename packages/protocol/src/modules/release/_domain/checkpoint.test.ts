import { describe, expect, it } from 'vitest'
import { verifyLog, type LogState } from '../../identity/_domain/keylog.ts'
import {
  CHECKPOINT_NAMESPACE,
  encodeCheckpoint,
  inclusionProof,
  merkleRoot,
  verifyCheckpoint,
  verifyInclusion,
  type Checkpoint,
} from './checkpoint.ts'
import { inception, testKey, type TestKey } from '../../identity/_domain/testing.ts'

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
