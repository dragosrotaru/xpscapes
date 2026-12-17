import { publicIdea } from './ideas.ts'
import { expect, it } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { pack } from './package.ts'
import { computePolicyId, openRelease } from './proof.ts'

const text = (s: string) => new TextEncoder().encode(s)
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
async function example() {
  const key = testKey()
  const first = await inception([key], [testKey('sk-ed25519')])
  const person = await recordId('keylog1', first.bytes)
  const project = 'project1:library'
  const branch = 'branch1:book'
  const policyBody = { threshold: 1, owners: [person] }
  const policyId = await computePolicyId(policyBody)
  const trust = {
    project,
    branch,
    policy: { id: policyId, ...policyBody },
    logs: [[{ bytes: b64(first.bytes), signatures: first.signatures }]],
  }
  const book = await pack(new Map([['book.txt', text('A letter to the room.')]]))
  const release: Release = {
    v: 1,
    kind: 'release',
    project,
    branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: book.id,
    previous: null,
    sequence: 0,
    policy: trust.policy.id,
    signers: [{ person, keylog: person }],
  }
  function sign(fields: Partial<Release> = {}) {
    const bytes = encodeRelease({ ...release, ...fields })
    return {
      bytes: b64(bytes),
      signatures: [{ person, key: key.publicKey, signature: key.sign(bytes, RELEASE_NAMESPACE) }],
    }
  }
  return { book, trust, sign, proof: sign(), id: await recordId('stmt1', encodeRelease(release)) }
}

it('checks the signed selection against independently supplied owners and shows the limits of offline freshness', async () => {
  const { book, proof, trust, id } = await example()
  const open = (checkpoint?: { id: string; sequence: number }) =>
    openRelease(book.data, JSON.stringify(proof), JSON.stringify({ ...trust, checkpoint }))
  expect(await open()).toMatchObject({
    item: { book: 'A letter to the room.' },
    release: { id, freshness: 'unknown', status: 'verified' },
  })
  expect((await open({ id, sequence: 0 })).release.freshness).toBe('same')
  await expect(open({ id: 'stmt1:' + 'a'.repeat(64), sequence: 0 })).rejects.toThrow(/conflict/)
  await expect(open({ id: 'stmt1:' + 'a'.repeat(64), sequence: 1 })).rejects.toThrow(/rollback/)
})
it('stops on a different work, invalid owner policy, missing logs, extra proof fields or a signature from another release', async () => {
  const { book, proof, trust, sign } = await example()
  const open = (t: unknown, p: unknown = proof) => openRelease(book.data, JSON.stringify(p), JSON.stringify(t))
  await expect(open({ ...trust, project: 'project1:elsewhere' })).rejects.toThrow(/project/)
  await expect(open({ ...trust, branch: 'branch1:other' })).rejects.toThrow(/branch/)
  await expect(
    open({ ...trust, policy: { ...trust.policy, threshold: 0 } }, { ...proof, signatures: [] }),
  ).rejects.toThrow()
  await expect(open({ ...trust, logs: [] })).rejects.toThrow(/cannot-verify/)
  await expect(open(trust, { ...proof, trust })).rejects.toThrow()
  await expect(
    open(trust, { ...proof, signatures: sign({ manifest: 'sha256:' + 'a'.repeat(64) }).signatures }),
  ).rejects.toThrow(/invalid/)
  await expect(
    open(trust, sign({ previous: 'stmt1:' + 'a'.repeat(64), sequence: 3, branch: 'branch1:other' })),
  ).rejects.toThrow(/branch/)
})
it('refuses a broken chain, a different file and an explicit pin that differs from the signed manifest', async () => {
  const { book, proof, trust, sign, id } = await example()
  const fork = sign({ sequence: 1, previous: 'stmt1:' + 'f'.repeat(64) })
  await expect(
    openRelease(book.data, JSON.stringify(fork), JSON.stringify({ ...trust, checkpoint: { id, sequence: 0 } })),
  ).rejects.toThrow(/chain|conflict/)
  const other = await pack(new Map([['book.txt', text('Other')]]))
  await expect(openRelease(other.data, JSON.stringify(proof), JSON.stringify(trust))).rejects.toThrow(/digest/)
  await expect(openRelease(book.data, JSON.stringify(proof), JSON.stringify(trust), other.id)).rejects.toThrow(/digest/)
})

it('rebuilds a signed public trail for a book without a player and refuses an omitted idea', async () => {
  const { proof, trust, sign } = await example()
  const work = await pack(new Map([['scape.pal', text('(scape "Aurora")')]]))
  const first = await publicIdea({ text: 'Let the stars sing.', work: work.id })
  const reply = await publicIdea({ text: 'The book replies.', parents: [first.id] })
  const files = new Map([
    ['book.txt', text('A page at night.')],
    [reply.path, reply.bytes],
    [first.path, first.bytes],
  ])
  const book = await pack(files)
  const open = (data: typeof book.data, signed: typeof proof) =>
    openRelease(data, JSON.stringify(signed), JSON.stringify(trust))
  const signed = sign({ manifest: book.id })
  const { item, ideas } = await open(book.data, signed)
  expect(item.book).toBe('A page at night.')
  expect(ideas).toMatchObject([{ text: 'Let the stars sing.', work: work.id }, { parents: [first.id] }])
  files.delete(reply.path)
  await expect(open((await pack(files)).data, signed)).rejects.toThrow(/digest/)
  files.set(reply.path, reply.bytes)
  files.delete(first.path)
  const missing = await pack(files)
  await expect(open(missing.data, sign({ manifest: missing.id }))).rejects.toThrow(/parent/)
})

it('keeps the accepted policy version through the file reader and refuses tampered policy owners under an old policy ID', async () => {
  const { book, trust, sign } = await example()
  const v2Body = { owners: trust.policy.owners, threshold: trust.policy.threshold, version: 2 }
  const v2Id = await computePolicyId(v2Body)
  const t = JSON.stringify({ ...trust, policy: { id: v2Id, ...v2Body } })
  async function at(policyVersion: number) {
    return openRelease(book.data, JSON.stringify(sign({ policy: v2Id, policyVersion })), t)
  }
  expect((await at(2)).release.status).toBe('verified')
  await expect(at(1)).rejects.toThrow(/policy/)
  await expect(at(3)).rejects.toThrow(/policy/)
  // V2: swapping policy owners while reusing the old policy.id is refused before verifying the release.
  const tamperedTrust = JSON.stringify({
    ...trust,
    policy: { ...trust.policy, owners: [...trust.policy.owners, 'keylog1:' + '0'.repeat(64)] },
  })
  await expect(openRelease(book.data, JSON.stringify(sign()), tamperedTrust)).rejects.toThrow(/Policy ID/)
})
