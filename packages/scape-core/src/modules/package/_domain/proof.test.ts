import { publicIdea } from './ideas.ts'
import { expect, it } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { hybridKey, inception, rotation, testKey } from '@xpscapes/protocol/testing'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  relId,
  removedRival,
  stepOf,
  type Rec,
  type Signer,
} from '@xpscapes/protocol/rotation/testing'
import type { Checkpoint, PolicyRotation, Step } from '@xpscapes/protocol/rotation'
import { pack } from './package.ts'
import {
  acceptedTrust,
  MAX_CHANGE_TEXT,
  MAX_PROOF,
  MAX_TRUST_CHANGES,
  mergeTrust,
  openRelease,
  readTrust,
  trustFromJson,
  trustToJson,
  TRUST_FIELDS,
  type TrustFile,
} from './proof.ts'
import { policyId } from '@xpscapes/protocol/policy'

const text = (s: string) => new TextEncoder().encode(s)
const print = (line: string) => process.stdout.write(line + '\n')
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const idOf = async (signed: { bytes: string }) =>
  recordId('stmt1', Uint8Array.from(Buffer.from(signed.bytes, 'base64')))
const signedJson = (entry: { bytes: Uint8Array; signatures: string[] }) => ({
  bytes: b64(entry.bytes),
  signatures: entry.signatures,
})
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
    logs: [[signedJson(first)]],
    changes: [] as string[],
    follow: [] as string[],
    root: null,
    heads: [],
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
  return { book, trust, sign, proof: sign(), id: await recordId('stmt1', encodeRelease(release)), first }
}

it('checks the signed selection against independently supplied owners and shows the limits of offline freshness', async () => {
  const { book, proof, trust, id } = await example()
  const open = (checkpoint?: { id: string; sequence: number }) =>
    openRelease(
      book.data,
      JSON.stringify(proof),
      JSON.stringify({
        ...trust,
        ...(checkpoint ? { checkpoint: { ...checkpoint, rotation: null, segment: null } } : {}),
      }),
    )
  expect(await open()).toMatchObject({
    item: { book: 'A letter to the room.' },
    release: { id, freshness: 'unknown', status: 'verified' },
    first: trust.policy.id,
    policy: { id: trust.policy.id },
    rotation: null,
    warnings: [],
    need: [],
  })
  expect((await open()).steps).toHaveLength(1)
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
  await expect(open({ ...trust, logs: [] })).rejects.toThrow(
    /^cannot-verify — The reader does not have the key log of an owner\.$/,
  )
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
    openRelease(
      book.data,
      JSON.stringify(fork),
      JSON.stringify({ ...trust, checkpoint: { id, sequence: 0, rotation: null, segment: null } }),
    ),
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
    openRelease(
      book.data,
      JSON.stringify(signed),
      JSON.stringify({ ...trust, checkpoint: { id, sequence: 0, rotation: null, segment: null } }),
    )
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

it('holds only the first policy and finds a newer version of a release through the changes of owners', async () => {
  const { book, trust, sign } = await example()
  // Each policy with a version is refused, also version 1 and a policy with a chain: a trust starts at the first.
  const first = 'The trust file must hold the first policy of the project.'
  const body = { owners: trust.policy.owners, threshold: trust.policy.threshold }
  for (const policy of [
    { ...body, version: 1 },
    { ...body, version: 2, chain: trust.policy.id },
    { ...body, version: 2 },
  ]) {
    const t = JSON.stringify({ ...trust, policy: { id: await policyId(policy), ...policy } })
    await expect(openRelease(book.data, JSON.stringify(sign()), t)).rejects.toThrow(first)
    await expect(trustFromJson(t)).rejects.toThrow(first)
  }
  const t = JSON.stringify(trust)
  // Version 1 has no field form in a release.
  await expect(openRelease(book.data, JSON.stringify(sign({ policyVersion: 1 })), t)).rejects.toThrow(
    /^invalid — The record does not have the fields of a release\.$/,
  )
  // A newer version is no approval: the reader must get the change of owners first.
  await expect(openRelease(book.data, JSON.stringify(sign({ policyVersion: 3 })), t)).rejects.toThrow(
    /^cannot-verify — The release is under version 3 of the ownership policy\. This reader knows the owners only up to version 1\. It needs the change of owners to version 2, with the key logs that approve it\.$/,
  )
  // Owners swapped under the old policy ID are refused before the release is read.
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
    openRelease(
      book.data,
      JSON.stringify(signed),
      JSON.stringify({
        ...trust,
        ...(checkpoint ? { checkpoint: { ...checkpoint, rotation: null, segment: null } } : {}),
      }),
    )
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
  const trust = JSON.stringify({
    project: base.project,
    branch: base.branch,
    policy,
    logs: [[signedJson(first), signedJson(removal)]],
    changes: [],
    follow: [],
    root: null,
    heads: [],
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
  // The list can be in any order, and a text that is not a proof is ignored.
  expect((await open(1, [proofs[3]!, proofs[2]!])).release).toMatchObject({ id: ids[1], status: 'verified' })
  expect((await open(1, [proofs[3]!, 'not json', '{"bytes":"x"}', proofs[2]!])).release.status).toBe('verified')
  // A gap proves nothing.
  await expect(open(1, [proofs[3]!])).rejects.toThrow(/0 of 1 owners approved it/)
  await expect(open(0, [proofs[3]!, proofs[1]!])).rejects.toThrow(/0 of 1 owners approved it/)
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

const read = (t: unknown) => trustFromJson(JSON.stringify(t))

it('reads the one trust form and names the list and the limit of each refusal', async () => {
  const { trust, first } = await example()
  const fieldsText =
    'The trust file must have the fields project, branch, policy, logs, changes, follow, root and heads. It can have checkpoint.'
  expect(TRUST_FIELDS).toBe(fieldsText)
  const { changes: _changes, ...noChanges } = trust
  const { follow: _follow, ...noFollow } = trust
  const { root: _root, ...noRoot } = trust
  const { heads: _heads, ...noHeads } = trust
  await expect(read(noChanges)).rejects.toThrow(fieldsText)
  await expect(read(noFollow)).rejects.toThrow(fieldsText)
  // The form before this change: no root, no heads. It does not open.
  await expect(read(noRoot)).rejects.toThrow(fieldsText)
  await expect(read(noHeads)).rejects.toThrow(fieldsText)
  await expect(read({ ...trust, extra: 1 })).rejects.toThrow(fieldsText)
  const log = trust.logs[0]!
  await expect(read({ ...trust, logs: Array.from({ length: 65 }, () => log) })).rejects.toThrow(
    'The list logs of the trust file holds more than 64 key logs.',
  )
  await expect(read({ ...trust, logs: [Array.from({ length: 129 }, () => log[0])] })).rejects.toThrow(
    'A key log of the list logs holds more than 128 entries.',
  )
  await expect(read({ ...trust, logs: [log, log] })).rejects.toThrow('Unexpected or duplicate key log.')
  // A log of any person: a person who is no owner of the first policy is a trusted log too.
  const other = await inception([testKey()], [testKey('sk-ed25519')])
  const both = await read({ ...trust, logs: [log, [signedJson(other)]] })
  expect([...both.keylogs.keys()]).toEqual([trust.policy.owners[0], await recordId('keylog1', other.bytes)])
  const record = b64(new Uint8Array(8))
  // Three walks of 64.
  expect(MAX_TRUST_CHANGES).toBe(192)
  expect((await read({ ...trust, changes: Array.from({ length: 192 }, () => record) })).changes).toHaveLength(192)
  await expect(read({ ...trust, changes: Array.from({ length: 193 }, () => record) })).rejects.toThrow(
    'The list changes of the trust file holds more than 192 records.',
  )
  await expect(read({ ...trust, changes: ['A'.repeat(MAX_CHANGE_TEXT + 4)] })).rejects.toThrow(
    `A record of the list changes is not a base64 text of at most ${MAX_CHANGE_TEXT} characters.`,
  )
  await expect(read({ ...trust, changes: ['not base64!'] })).rejects.toThrow()
  // Junk records are no form error: the walk ignores a record that does not decode.
  expect((await read({ ...trust, changes: [record] })).changes).toHaveLength(1)
  const ids = Array.from({ length: 17 }, (_, i) => 'stmt1:' + i.toString(16).padStart(64, '0'))
  const followText = /^The list follow is not valid\. It holds at most 16 statement IDs, sorted\.$/
  await expect(read({ ...trust, follow: ids })).rejects.toThrow(followText)
  await expect(read({ ...trust, follow: [ids[1], ids[0]] })).rejects.toThrow(followText)
  await expect(read({ ...trust, follow: [ids[0], ids[0]] })).rejects.toThrow(followText)
  await expect(read({ ...trust, follow: ['stmt1:short'] })).rejects.toThrow(followText)
  expect((await read({ ...trust, follow: ids.slice(0, 16) })).follow).toHaveLength(16)
  const id = 'stmt1:' + 'a'.repeat(64)
  for (const checkpoint of [
    { id, sequence: 0 },
    // The checkpoint before this change has no segment, and a checkpoint with no root has `segment: null`.
    { id, sequence: 0, rotation: null },
    { id, sequence: 0, rotation: null, segment: id },
    { id, sequence: 0, rotation: 'stmt1:short', segment: null },
    { id, sequence: -1, rotation: null, segment: null },
    { id, sequence: 0, rotation: null, policy: trust.policy.id, segment: null },
  ])
    await expect(read({ ...trust, checkpoint })).rejects.toThrow('Invalid checkpoint.')
  // The writer checks the same form, and a file that it writes reads back the same.
  const file: TrustFile = {
    project: trust.project,
    branch: trust.branch,
    policy: trust.policy,
    logs: [[first]],
    changes: [],
    follow: [],
    root: null,
    heads: [],
    checkpoint: { id, sequence: 3, rotation: null, segment: null },
  }
  const written = trustToJson(file)
  expect(JSON.parse(written)).toEqual({ ...trust, checkpoint: file.checkpoint })
  expect(trustToJson(await trustFromJson(written))).toBe(written)
  expect(() => trustToJson({ ...file, follow: [ids[1]!, ids[0]!] })).toThrow(followText)
  expect(() => trustToJson({ ...file, logs: Array.from({ length: 65 }, () => [first]) })).toThrow(
    /more than 64 key logs/,
  )
  expect(() => trustToJson({ ...file, policy: { ...file.policy, version: 2 } })).toThrow(
    'The trust file must hold the first policy of the project.',
  )
})

/** A trust file of persons of `rotation.testing`. */
const trustOf = (o: {
  policy: OwnerPolicy
  persons: Person[]
  changes?: Rec[]
  follow?: string[]
  checkpoint?: Checkpoint
}) =>
  trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy: o.policy,
    logs: o.persons.map((p) => p.snap()),
    changes: (o.changes ?? []).map((r) => r.bytes),
    follow: o.follow ?? [],
    root: null,
    heads: [],
    ...(o.checkpoint ? { checkpoint: o.checkpoint } : {}),
  })

/** A world of releases signed by persons of `rotation.testing`. */
async function releases() {
  const book = await pack(new Map([['book.txt', text('A letter to the room.')]]))
  async function proof(o: {
    signers: Person[]
    policy: OwnerPolicy
    sequence: number
    previous: string | null
    policyVersion?: number
    policyRotation?: string
  }) {
    const signers = await Promise.all(o.signers.map(async (p) => ({ person: p.id, keylog: await p.head() })))
    const release: Release = {
      v: 1,
      kind: 'release',
      project: PROJECT,
      branch: BRANCH,
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest: book.id,
      previous: o.previous,
      sequence: o.sequence,
      policy: o.policy.id,
      ...(o.policyVersion === undefined ? {} : { policyVersion: o.policyVersion }),
      ...(o.policyRotation === undefined ? {} : { policyRotation: o.policyRotation }),
      signers: signers.toSorted((a, b) => (a.person < b.person ? -1 : 1)),
    }
    const bytes = encodeRelease(release)
    const signatures = []
    for (const p of o.signers)
      for (const device of p.devices as Signer[])
        signatures.push({ person: p.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) })
    return { text: JSON.stringify({ bytes: b64(bytes), signatures }), id: await recordId('stmt1', bytes) }
  }
  return { book, proof }
}

it('opens a release after a change of owners with the changes in the trust, and gives the policy of the step', async () => {
  const { book, proof } = await releases()
  // A (1 of 1) signs release 0, then gives the project to C with the change X, cut after release 0.
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  const r0 = await proof({ signers: [A], policy: first, sequence: 0, previous: null })
  const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 1, effectiveAfter: r0.id })
  await A.anchor(X)
  const s2 = await stepOf(X)
  const r1 = await proof({
    signers: [C],
    policy: s2.policy,
    sequence: 1,
    previous: r0.id,
    policyVersion: 2,
    policyRotation: X.id,
  })
  const trust = trustOf({ policy: first, persons: [A, C], changes: [X] })
  const opened = await openRelease(book.data, r1.text, trust)
  expect(opened).toMatchObject({
    first: first.id,
    policy: { id: s2.policy.id, owners: [C.id], threshold: 1, version: 2 },
    rotation: X.id,
    warnings: [],
    need: [],
    release: { status: 'verified', id: r1.id, policyVersion: 2, policyRotation: X.id },
  })
  expect(opened.steps.map((s) => s.rotation)).toEqual([null, X.id])
  expect(opened.steps[1]).toMatchObject({ version: 2, cut: { effectiveAfter: r0.id, from: 1 } })
  // Release 0 still opens under the first policy, with the steps up to its own step.
  const old = await openRelease(book.data, r0.text, trust)
  expect(old).toMatchObject({ policy: { id: first.id }, rotation: null })
  expect(old.steps).toHaveLength(1)
  // Without the change in the trust, the reader knows only version 1.
  await expect(openRelease(book.data, r1.text, trustOf({ policy: first, persons: [A, C] }))).rejects.toThrow(
    /^cannot-verify — The release is under version 2 of the ownership policy\. This reader knows the owners only up to version 1\./,
  )
  // A removed owner cannot sign a release under the policy before after the cut (row 10).
  const late = await proof({ signers: [A], policy: first, sequence: 1, previous: r0.id })
  await expect(openRelease(book.data, late.text, trust)).rejects.toThrow(
    /^invalid — The owners changed the ownership policy at release 1\. This release is under the policy before\.$/,
  )
  // A change that the reader cannot check yet, cut at release 1: the warning and the needs of the walk.
  const E = await Person.make('E')
  const Z = await change({ before: s2, owners: [C, E], threshold: 1, from: 1, effectiveAfter: r0.id })
  const pending = await openRelease(book.data, r1.text, trustOf({ policy: first, persons: [A, C], changes: [X, Z] }))
  expect(pending.warnings).toEqual([
    'A change of owners may start at or before this release. Get the newest key logs of the owners before you trust it.',
  ])
  expect(pending.need).toEqual(expect.arrayContaining([{ kind: 'keylog', person: E.id }]))

  // The next trust file of the reader: the checkpoint comes from the verified answer.
  const t0 = trustOf({ policy: first, persons: [A, C], changes: [X] })
  const a0 = await openRelease(book.data, r0.text, t0)
  const t1 = await acceptedTrust(t0, a0)
  expect(JSON.parse(t1)).toEqual({
    ...JSON.parse(t0),
    checkpoint: { id: r0.id, sequence: 0, rotation: null, segment: null },
  })
  const a1 = await openRelease(book.data, r1.text, t1)
  expect(a1.release.freshness).toBe('next')
  const t2 = await acceptedTrust(t1, a1)
  expect(JSON.parse(t2).checkpoint).toEqual({ id: r1.id, sequence: 1, rotation: X.id, segment: null })
  // The same release again keeps the file.
  expect(await acceptedTrust(t2, await openRelease(book.data, r1.text, t2))).toBe(t2)
  // Each answer that openRelease did not make with this exact trust text is refused.
  await expect(acceptedTrust(t1, { ...a1 })).rejects.toThrow('This answer does not come from openRelease.')
  await expect(acceptedTrust(t0, a1)).rejects.toThrow('The answer is for another trust file.')
  const a1Again = await openRelease(book.data, r1.text, t1)
  a1Again.release.sequence = 7
  a1Again.rotation = null
  expect(JSON.parse(await acceptedTrust(t1, a1Again)).checkpoint).toEqual({
    id: r1.id,
    sequence: 1,
    rotation: X.id,
    segment: null,
  })
  // A reader at release 1 under X: release 0 is a rollback, so openRelease never gives an answer to go back with.
  await expect(openRelease(book.data, r0.text, t2)).rejects.toThrow(/^invalid — The release rolls back/)
})

it('stops at a conflict, shows both rivals, and opens a release under the change that follow picks', async () => {
  const { book, proof } = await releases()
  const r = await removedRival()
  const persons = [r.A, r.B, r.C, r.D]
  const sX = await stepOf(r.X as Rec<PolicyRotation>)
  const sY = await stepOf(r.Y as Rec<PolicyRotation>)
  // The cut of both changes is { relId(12), 13 }: the first release under X is release 13.
  const underX = await proof({
    signers: [r.C],
    policy: sX.policy,
    sequence: 13,
    previous: relId(12),
    policyVersion: 2,
    policyRotation: r.X.id,
  })
  const rivals = [r.X.id, r.Y.id].toSorted()
  const stop = trustOf({ policy: r.first, persons, changes: [r.X, r.Y] })
  await expect(openRelease(book.data, underX.text, stop)).rejects.toThrow(
    `conflict — 2 changes of owners have version 2 for branch ${BRANCH}: ${rivals.join(', ')}.`,
  )
  const reading = await readTrust(stop)
  expect(reading.walk).toMatchObject({ status: 'conflict', version: 2, ids: rivals })
  expect(reading.first).toBe(r.first.id)
  expect(reading.changes).toEqual([])
  const viewOf = (id: string) => reading.rivals.find((v) => v.id === id)
  expect(viewOf(r.X.id)).toEqual({
    kind: 'change',
    id: r.X.id,
    version: 2,
    policy: sX.policy.id,
    owners: sX.policy.owners,
    threshold: 1,
    joined: [r.C.id],
    cut: { effectiveAfter: relId(12), from: 13 },
    carryDelegations: [],
    approvedBy: [r.A.id],
    sources: ['trust'],
    chosen: false,
  })
  expect(viewOf(r.Y.id)).toMatchObject({ policy: sY.policy.id, joined: [r.D.id], approvedBy: [r.B.id] })

  const picked = trustOf({ policy: r.first, persons, changes: [r.X, r.Y], follow: [r.X.id] })
  // The person of this computer chose X (the CLI gives the IDs of its follow.json).
  const opened = await openRelease(book.data, underX.text, picked, undefined, { chosenHere: [r.X.id] })
  const followText = `2 changes of owners have version 2: ${rivals.join(', ')}. You follow ${r.X.id} because you chose it.`
  expect(opened).toMatchObject({ rotation: r.X.id, policy: { id: sX.policy.id }, warnings: [followText] })
  expect(opened.steps[1]!.warnings).toEqual([followText])
  // A page gives no chosenHere: each pick is one of the trust file.
  const byFile = followText.replace('because you chose it.', 'because your trust file chooses it.')
  expect((await openRelease(book.data, underX.text, picked)).warnings).toEqual([byFile])
  expect((await readTrust(picked)).walk).toMatchObject({ status: 'valid', steps: [{}, { warnings: [byFile] }] })
  const pickedReading = await readTrust(picked)
  expect(pickedReading.walk.status).toBe('valid')
  expect(pickedReading.changes.map((c) => [c.id, c.approvedBy])).toEqual([[r.X.id, [r.A.id]]])
  expect(pickedReading.rivals.map((v) => [v.id, v.chosen])).toEqual(rivals.map((id) => [id, id === r.X.id]))
  // A release of the rival that the reader did not pick names the other policy (row 14).
  const underY = await proof({
    signers: [r.D],
    policy: sY.policy,
    sequence: 13,
    previous: relId(12),
    policyVersion: 2,
    policyRotation: r.Y.id,
  })
  await expect(openRelease(book.data, underY.text, picked)).rejects.toThrow(/^invalid — /)
})

it('reads a trust as a walk: an expected first policy, offered logs that are merged first, and each fork', async () => {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  const before = A.snap()
  const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 3 })
  await A.anchor(X)
  // The reader trusts the old log of A: it has no anchor of X.
  const trust = trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy: first,
    logs: [before, C.snap()],
    changes: [X.bytes],
    follow: [],
    root: null,
    heads: [],
  })
  await expect(readTrust(trust, { first: 'policy1:' + '0'.repeat(64) })).rejects.toThrow(
    `The trust file starts at the first policy ${first.id}. You expect the first policy ${'policy1:' + '0'.repeat(64)}.`,
  )
  const alone = await readTrust(trust, { first: first.id })
  expect(alone.walk).toMatchObject({ status: 'valid', pending: [{ kind: 'keylog', person: A.id }] })
  expect(alone.walk.status === 'valid' && alone.walk.candidates).toEqual([{ id: X.id, version: 2, from: 3 }])
  expect(alone.changes).toEqual([])
  expect(alone.trust).toBe(trust)
  // A node offers the newer log of A, and a junk copy that does not verify: the newer one continues the trusted one.
  const merged = await readTrust(trust, {
    offered: {
      logs: [
        { log: A.snap().map(signedJson), source: 'node' },
        { log: [{ bytes: 'AAAA', signatures: [] }], source: 'junk' },
      ],
    },
  })
  expect(merged.forked).toEqual([])
  expect(merged.changes.map((c) => [c.id, c.approvedBy, c.cut])).toEqual([
    [X.id, [A.id], { effectiveAfter: relId(2), from: 3 }],
  ])
  expect(merged.trust).toBe(trustOf({ policy: first, persons: [A, C], changes: [X] }))
  expect(await mergeTrust(trust, { logs: [{ log: A.snap().map(signedJson), source: 'node' }] })).toEqual({
    trust: merged.trust,
    forked: [],
    changesAdded: 0,
    changesIgnored: 0,
    logsIgnored: 0,
  })
  // The junk copy that does not verify is counted.
  expect(merged.logsIgnored).toBe(1)
  // A copy that differs from the trusted log is ignored, with the text of the fork.
  const fork = await A.fork(1)
  const forked = await readTrust(merged.trust, { offered: { logs: [{ log: fork.map(signedJson), source: 'node' }] } })
  expect(forked.forked).toMatchObject([{ person: A.id, at: 1, kept: true, sources: ['node'] }])
  expect(forked.changes.map((c) => c.id)).toEqual([X.id])
  expect(forked.trust).toBe(merged.trust)
})

/** A person with a hybrid device, and a hardware device when `hardware` is true. */
const hybrid = async (label: string, hardware: boolean) =>
  Person.make(label, [(await hybridKey())!, ...(hardware ? [testKey('sk-ed25519')] : [])])

/**
 * Each change replaces `perChange` of the 3 owners (2 of 3) with new owners who join it, and 2 owners before
 * anchor it. It stops at the first limit of the trust file: 64 logs, 64 changes or 2 MiB.
 */
async function measure(perChange: number, hardware: boolean) {
  let owners = await Promise.all([0, 1, 2].map((i) => hybrid('O' + i, hardware)))
  const persons = [...owners]
  const first = await firstPolicy(owners, 2)
  let step: Step = firstStep(first)
  const records: Rec[] = []
  let last = { count: 0, size: 0, text: '' }
  for (let k = 1; k <= 64; k++) {
    const fresh = await Promise.all(Array.from({ length: perChange }, (_, i) => hybrid(`N${k}.${i}`, hardware)))
    const next = [...owners.slice(perChange), ...fresh]
    const X = await change({ before: step, owners: next, threshold: 2, from: k })
    for (const p of owners.slice(0, 2)) await p.anchor(X)
    persons.push(...fresh)
    records.push(X)
    let file: string
    try {
      file = trustToJson({
        project: PROJECT,
        branch: BRANCH,
        policy: first,
        logs: persons.map((p) => p.snap()),
        changes: records.map((r) => r.bytes),
        follow: [],
        root: null,
        heads: [],
      })
    } catch (error) {
      print(`  stop at change ${k}: ${(error as Error).message}`)
      break
    }
    last = { count: k, size: file.length, text: file }
    step = await stepOf(X)
    owners = next
  }
  return { ...last, owners, step }
}
it('measures a full trust file near 2 MiB with hybrid owners', { timeout: 600_000 }, async () => {
  const pq = await hybridKey()
  if (!pq) {
    print('A full trust file: not measured, this WebCrypto has no ML-DSA.')
    return
  }
  for (const [perChange, hardware] of [
    [3, false],
    [1, false],
    [3, true],
    [1, true],
  ] as const) {
    const result = await measure(perChange, hardware)
    print(
      `A full trust file, ${perChange} new owner(s) with a hybrid key${hardware ? ' and a hardware key' : ''} ` +
        `for each change: ${result.count} changes, ${result.size} characters (limit ${MAX_PROOF}).`,
    )
    expect(result.size).toBeLessThanOrEqual(MAX_PROOF)
    expect(result.count).toBeGreaterThan(10)
    // The walk of the full file reaches the last change.
    const reading = await readTrust(result.text)
    expect(reading.walk.status === 'valid' && reading.walk.steps.length).toBe(result.count + 1)
    expect(reading.changes.at(-1)!.approvedBy).toHaveLength(2)
  }
})
