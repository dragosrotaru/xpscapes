import { publicIdea } from './ideas.ts'
import { expect, it } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { pack } from './package.ts'
import { openRelease } from './proof.ts'
import { policyId } from '@xpscapes/protocol/policy'

const text = (s: string) => new TextEncoder().encode(s)
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const idOf = async (signed: { bytes: string }) =>
  recordId('stmt1', Uint8Array.from(Buffer.from(signed.bytes, 'base64')))
async function example() {
  const key = testKey()
  const first = await inception([key], [testKey('sk-ed25519')])
  const person = await recordId('keylog1', first.bytes)
  const project = 'project1:library'
  const branch = 'branch1:book'
  const policyBody = { threshold: 1, owners: [person] }
  const policyRef = await policyId(policyBody)
  const trust = {
    project,
    branch,
    policy: { id: policyRef, ...policyBody },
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
  ).rejects.toThrow(/^Release fork\. The release is not the next one after the release that you accepted/)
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

it('accepts the next release and a release that ends a split, and refuses a release that skips releases', async () => {
  const { book, trust, sign, id } = await example()
  const at = (signed: unknown) =>
    openRelease(book.data, JSON.stringify(signed), JSON.stringify({ ...trust, checkpoint: { id, sequence: 0 } }))
  expect((await at(sign({ sequence: 1, previous: id }))).release).toMatchObject({
    status: 'verified',
    freshness: 'next',
  })
  // The other release at sequence 0 that this release follows. The resolution names both releases.
  const other = 'stmt1:' + 'f'.repeat(64)
  expect((await at(sign({ sequence: 1, previous: other, resolves: [id, other] }))).release).toMatchObject({
    status: 'verified',
    freshness: 'resolved',
  })
  await expect(
    at(sign({ sequence: 1, previous: other, resolves: [other, 'stmt1:' + 'e'.repeat(64)] })),
  ).rejects.toThrow(/^invalid — A conflict resolution must name the last accepted checkpoint/)
  // A jump: the release skips releases. The command-line tool reads this exact text.
  await expect(at(sign({ sequence: 2, previous: other }))).rejects.toThrow(
    /^Missing chain from the last accepted release\.$/,
  )
})

it('reads a policy only through the one reader of the protocol package', async () => {
  const { book, trust, sign } = await example()
  const open = (policy: unknown, signed: unknown = sign()) =>
    openRelease(book.data, JSON.stringify(signed), JSON.stringify({ ...trust, policy }))
  const body = { owners: trust.policy.owners, threshold: trust.policy.threshold }
  await expect(open({ ...trust.policy, guardians: [] })).rejects.toThrow(
    /^Invalid ownership policy\. The policy has an unknown field "guardians"\.$/,
  )
  // Version 1 has one form: the absent field.
  const v1 = { ...body, version: 1 }
  await expect(open({ id: await policyId(v1), ...v1 })).rejects.toThrow(
    /^Invalid ownership policy\. A genesis policy has no version field\.$/,
  )
  const noChain = { ...body, version: 2 }
  await expect(open({ id: await policyId(noChain), ...noChain })).rejects.toThrow(
    /^Invalid ownership policy\. A policy with a version must have a chain\.$/,
  )
  const wrongDefault = { ...body, forbidGuardians: true }
  await expect(open({ id: await policyId(wrongDefault), ...wrongDefault })).rejects.toThrow(
    /^Invalid ownership policy\. forbidGuardians is false or absent/,
  )
  const tree = { ...body, requireSourceTree: true }
  const treeId = await policyId(tree)
  await expect(open({ id: treeId, ...tree }, sign({ policy: treeId }))).rejects.toThrow(
    /^invalid — The ownership policy needs a digest of the source tree/,
  )
  const withTree = sign({ policy: treeId, sourceTree: 'tree1:' + 'c'.repeat(64) })
  expect((await open({ id: treeId, ...tree }, withTree)).release.status).toBe('verified')
  // A cannot-verify answer is no approval: the file does not open.
  const attested = { ...body, requireAttested: true }
  const attestedId = await policyId(attested)
  await expect(open({ id: attestedId, ...attested }, sign({ policy: attestedId }))).rejects.toThrow(
    /^cannot-verify — This reader cannot check that the keys are attested\.$/,
  )
})

it('keeps the accepted policy version through the file reader and refuses tampered policy owners under an old policy ID', async () => {
  const { book, trust, sign } = await example()
  const v2Body = { owners: trust.policy.owners, threshold: trust.policy.threshold, version: 2, chain: trust.policy.id }
  const v2Id = await policyId(v2Body)
  const t = JSON.stringify({ ...trust, policy: { id: v2Id, ...v2Body } })
  async function at(policyVersion: number | undefined) {
    const signed = sign({ policy: v2Id, ...(policyVersion === undefined ? {} : { policyVersion }) })
    return openRelease(book.data, JSON.stringify(signed), t)
  }
  expect((await at(2)).release.status).toBe('verified')
  // The genesis is version 1, and a release under it has no version field.
  await expect(at(undefined)).rejects.toThrow(/^invalid — The release rolls back the ownership policy version\.$/)
  // Version 1 has no field form in a release either.
  await expect(at(1)).rejects.toThrow(/^invalid — The record does not have the fields of a release\.$/)
  // A newer version is no approval: the reader must get the rotation records first.
  await expect(at(3)).rejects.toThrow(
    /^cannot-verify — The release is under a newer version of the ownership policy than this reader holds\.$/,
  )
  // V2: swapping policy owners while reusing the old policy.id is refused before verifying the release.
  const tamperedTrust = JSON.stringify({
    ...trust,
    // The new owner sorts first, so only the ID is wrong.
    policy: { ...trust.policy, owners: ['keylog1:' + '0'.repeat(64), ...trust.policy.owners] },
  })
  await expect(openRelease(book.data, JSON.stringify(sign()), tamperedTrust)).rejects.toThrow(/Policy ID/)
})

it('moves a reader on either side of a split to the release that ends it, and no reader of a third side', async () => {
  const { book, trust, sign, id } = await example()
  // Two releases at sequence 1 that both follow release 0: a split.
  const a = sign({ sequence: 1, previous: id, commit: { algorithm: 'sha1', id: '1'.repeat(40) } })
  const b = sign({ sequence: 1, previous: id, commit: { algorithm: 'sha1', id: '2'.repeat(40) } })
  const c = sign({ sequence: 1, previous: id, commit: { algorithm: 'sha1', id: '3'.repeat(40) } })
  const [aId, bId, cId] = await Promise.all([idOf(a), idOf(b), idOf(c)])
  const end = sign({ sequence: 2, previous: aId, resolves: [aId, bId] })
  const at = (checkpoint: { id: string; sequence: number } | undefined, signed: unknown = end) =>
    openRelease(book.data, JSON.stringify(signed), JSON.stringify({ ...trust, ...(checkpoint ? { checkpoint } : {}) }))
  expect((await at({ id: aId, sequence: 1 })).release.freshness).toBe('next')
  expect((await at({ id: bId, sequence: 1 })).release.freshness).toBe('resolved')
  // The fields of the signed claim come back with the answer, for a reader that shows them.
  const shown = (await at({ id: bId, sequence: 1 })).release
  expect(shown).toMatchObject({ sequence: 2, previous: aId, resolves: [aId, bId] })
  expect(shown.commit).toMatchObject({ algorithm: 'sha1' })
  expect(shown).not.toHaveProperty('sourceTree')
  expect(shown).not.toHaveProperty('policyRotation')
  expect(shown).not.toHaveProperty('policyVersion')
  expect((await at(undefined)).release.freshness).toBe('unknown')
  // A reader at a third release of sequence 1: the end names neither its checkpoint nor its chain.
  await expect(at({ id: cId, sequence: 1 })).rejects.toThrow(/^invalid — A conflict resolution must name/)
  // A reader at release 0 has not seen the split. For it the end is a jump: it must walk release 1 first.
  await expect(at({ id, sequence: 0 })).rejects.toThrow('Missing chain from the last accepted release.')
  // After the end, the losing side cannot go on.
  const endId = await idOf(end)
  await expect(at({ id: endId, sequence: 2 }, sign({ sequence: 2, previous: bId }))).rejects.toThrow(/conflict/)
  await expect(at({ id: endId, sequence: 2 }, sign({ sequence: 3, previous: bId }))).rejects.toThrow(/^Release fork\./)
  // A release that names the checkpoint, but follows a release that it does not name, is a fork.
  await expect(
    at({ id: bId, sequence: 1 }, sign({ sequence: 2, previous: cId, resolves: [aId, bId] })),
  ).rejects.toThrow(/^Release fork\./)
})

it('opens an old release of a removed device when the reader gives the releases after it up to a kept one', async () => {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey()
  const first = await inception([laptop, phone], [paper])
  const person = await recordId('keylog1', first.bytes)
  const policyBody = { threshold: 1, owners: [person] }
  const policy = { id: await policyId(policyBody), ...policyBody }
  const book = await pack(new Map([['book.txt', text('A letter to the room.')]]))
  const base: Release = {
    v: 1,
    kind: 'release',
    project: 'project1:library',
    branch: 'branch1:book',
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: book.id,
    previous: null,
    sequence: 0,
    policy: policy.id,
    signers: [{ person, keylog: person }],
  }
  // Releases 0 to 3, each signed by the phone. The owner then removes the phone and keeps only release 3.
  const proofs: string[] = []
  const ids: string[] = []
  for (let sequence = 0; sequence < 4; sequence++) {
    const bytes = encodeRelease({ ...base, sequence, previous: ids.at(-1) ?? null })
    ids.push(await recordId('stmt1', bytes))
    const signatures = [{ person, key: phone.publicKey, signature: phone.sign(bytes, RELEASE_NAMESPACE) }]
    proofs.push(JSON.stringify({ bytes: b64(bytes), signatures }))
  }
  const removal = await rotation(first, 1, paper, [laptop], [testKey()], { retain: [ids[3]!] })
  const signed = (entry: typeof first) => ({ bytes: b64(entry.bytes), signatures: entry.signatures })
  const trust = JSON.stringify({
    project: base.project,
    branch: base.branch,
    policy,
    logs: [[signed(first), signed(removal)]],
  })
  const open = (at: number, later?: readonly string[]) =>
    openRelease(book.data, proofs[at]!, trust, undefined, later === undefined ? undefined : { later })
  // The rule of the removing entry alone: only release 3 is kept.
  expect((await open(3)).release.id).toBe(ids[3])
  for (const at of [0, 1, 2]) {
    await expect(open(at)).rejects.toThrow(/^invalid — 0 of 1 owners approved it\./)
    await expect(open(at, [])).rejects.toThrow(/0 of 1 owners approved it/)
    expect((await open(at, proofs.slice(at + 1))).release).toMatchObject({ id: ids[at], status: 'verified' })
  }
  // A text that is not a proof ends the list there: the releases after it do not count.
  await expect(open(1, [proofs[2]!, 'not json', proofs[3]!])).rejects.toThrow(/0 of 1 owners approved it/)
  await expect(open(1, [proofs[2]!, '{"bytes":"x"}', proofs[3]!])).rejects.toThrow(/0 of 1 owners approved it/)
  // The wrong order, or a gap, proves nothing.
  await expect(open(1, [proofs[3]!, proofs[2]!])).rejects.toThrow(/0 of 1 owners approved it/)
  await expect(open(1, [proofs[3]!])).rejects.toThrow(/0 of 1 owners approved it/)
  // A release that the thief signed after the removal follows the kept release: nothing keeps it.
  const forgedBytes = encodeRelease({ ...base, sequence: 4, previous: ids[3]! })
  const forged = JSON.stringify({
    bytes: b64(forgedBytes),
    signatures: [{ person, key: phone.publicKey, signature: phone.sign(forgedBytes, RELEASE_NAMESPACE) }],
  })
  await expect(openRelease(book.data, forged, trust, undefined, { later: [proofs[3]!, ...proofs] })).rejects.toThrow(
    /0 of 1 owners approved it/,
  )
})
