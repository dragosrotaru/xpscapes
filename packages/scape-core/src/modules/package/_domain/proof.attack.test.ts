import { expect, it } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import {
  BRANCH,
  change,
  firstPolicy,
  firstStep,
  junk,
  Person,
  PROJECT,
  relId,
  resolve,
  stepOf,
  type Rec,
  type Signer,
} from '@xpscapes/protocol/rotation/testing'
import type { Checkpoint } from '@xpscapes/protocol/rotation'
import type { Signed } from '@xpscapes/protocol/keylog'
import { pack } from './package.ts'
import { borrow } from './reuse.ts'
import { acceptedTrust, MAX_PROOF, mergeTrust, openRelease, readTrust, trustFromJson, trustToJson } from './proof.ts'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const logJson = (log: readonly Signed[]) => log.map((e) => ({ bytes: b64(e.bytes), signatures: e.signatures }))

/** The JSON object of a trust file, so that a test can break one field. */
const trustObject = (o: {
  policy: OwnerPolicy
  logs: (readonly Signed[])[]
  changes?: Rec[]
  follow?: string[]
  checkpoint?: Checkpoint
  project?: string
}) => ({
  project: o.project ?? PROJECT,
  branch: BRANCH,
  policy: o.policy,
  logs: o.logs.map(logJson),
  changes: (o.changes ?? []).map((r) => b64(r.bytes)),
  follow: o.follow ?? [],
  root: null,
  heads: [],
  ...(o.checkpoint ? { checkpoint: o.checkpoint } : {}),
})

const read = (t: unknown) => trustFromJson(typeof t === 'string' ? t : JSON.stringify(t))
const pal = (t: string) => new TextEncoder().encode(t)

async function world() {
  const book = await pack(new Map([['book.txt', new TextEncoder().encode('A letter.')]]))
  async function proof(o: {
    signers: Person[]
    policy: OwnerPolicy
    sequence: number
    previous: string | null
    policyVersion?: number
    policyRotation?: string
    project?: string
  }) {
    const signers = await Promise.all(o.signers.map(async (p) => ({ person: p.id, keylog: await p.head() })))
    const release: Release = {
      v: 1,
      kind: 'release',
      project: o.project ?? PROJECT,
      branch: BRANCH,
      commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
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

it('refuses a record of the list changes that is not base64 with the text that names the list', async () => {
  const A = await Person.make('A')
  const first = await firstPolicy([A], 1)
  const base = trustObject({ policy: first, logs: [A.snap()] })
  const text = /^A record of the list changes is not a base64 text of at most 87384 characters\.$/
  for (const record of ['not base64!', 'AAA', 'AAAAA===', 'AA AA'])
    await expect(trustFromJson(JSON.stringify({ ...base, changes: [record] }))).rejects.toThrow(text)
})

it('refuses each bad form of the trust before any walk, and never crashes on deep or huge input', async () => {
  const A = await Person.make('A')
  const first = await firstPolicy([A], 1)
  const base = trustObject({ policy: first, logs: [A.snap()] })
  // A policy with a chain and no version, or with a version null: never a later policy.
  await expect(read({ ...base, policy: { ...first, chain: first.id } })).rejects.toThrow(/Invalid ownership policy/)
  await expect(read({ ...base, policy: { ...first, version: null } })).rejects.toThrow(
    'The trust file must hold the first policy of the project.',
  )
  // A text over 2 MiB is refused before it is parsed.
  await expect(read(JSON.stringify(base) + ' '.repeat(MAX_PROOF))).rejects.toThrow(
    'The verification file is too large.',
  )
  // Deep lists in each field.
  const deep = '['.repeat(200_000) + ']'.repeat(200_000)
  for (const key of ['policy', 'logs', 'changes', 'follow', 'checkpoint'])
    await expect(read(JSON.stringify({ ...base, [key]: 0 }).replace(/:0([,}])/, ':' + deep + '$1'))).rejects.toThrow()
  // Two copies of the log of one person, also two copies that differ: one log for each person, no merge.
  await A.append()
  const fork = await A.fork(1, { anchors: [junk('stmt1:' + 'a'.repeat(64))] })
  await expect(read({ ...base, logs: [logJson(A.snap()), logJson(fork)] })).rejects.toThrow(
    'Unexpected or duplicate key log.',
  )
  await expect(read({ ...base, logs: [logJson(A.snap().slice(0, 1)), logJson(A.snap())] })).rejects.toThrow(
    'Unexpected or duplicate key log.',
  )
  // A log that verifyLog refuses.
  const broken = logJson(A.snap())
  broken[1]!.signatures = [broken[0]!.signatures[0]!]
  await expect(read({ ...base, logs: [broken] })).rejects.toThrow(/^invalid — /)
})

it('throws the answer of a walk that is not valid, and never opens a release then', async () => {
  const { book, proof } = await world()
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  const r0 = await proof({ signers: [A], policy: first, sequence: 0, previous: null })
  // Invalid: a project that is not in the form NFC.
  const nfd = 'project1:café'
  await expect(
    openRelease(book.data, r0.text, JSON.stringify(trustObject({ policy: first, logs: [A.snap()], project: nfd }))),
  ).rejects.toThrow(/^invalid — The project or the branch of the reader is not a name in the form NFC\.$/)
  // Cannot verify: the checkpoint names a change that the reader does not hold.
  const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 1, effectiveAfter: r0.id })
  await A.anchor(X)
  const lost = trustObject({
    policy: first,
    logs: [A.snap(), C.snap()],
    checkpoint: { id: r0.id, sequence: 0, rotation: X.id, segment: null },
  })
  await expect(openRelease(book.data, r0.text, JSON.stringify(lost))).rejects.toThrow(
    /^cannot-verify — The change of owners of the last accepted release is not on the chain that you hold\./,
  )
  // Cannot verify with a reset: a resolve drops the change of the last accepted release.
  const r1 = await proof({
    signers: [C],
    policy: (await stepOf(X)).policy,
    sequence: 1,
    previous: r0.id,
    policyVersion: 2,
    policyRotation: X.id,
  })
  const R = await resolve({ before: firstStep(first), keep: null, drop: [X.id] })
  await A.anchor(R)
  await C.anchor(R)
  const dropped = trustObject({
    policy: first,
    logs: [A.snap(), C.snap()],
    changes: [X, R],
    checkpoint: { id: r1.id, sequence: 1, rotation: X.id, segment: null },
  })
  await expect(openRelease(book.data, r1.text, JSON.stringify(dropped))).rejects.toThrow(
    `cannot-verify — A resolve record drops the change of owners ${X.id} that you accepted. Releases after release ${r0.id} are not valid. Run xpscapes verify --reset to go back to release ${r0.id}.`,
  )
})

it('gives no answer for a release that a stranger signs under a forged version, and no verified for junk', async () => {
  const { book, proof } = await world()
  const A = await Person.make('A')
  const E = await Person.make('E')
  const first = await firstPolicy([A], 1)
  const trust = JSON.stringify(trustObject({ policy: first, logs: [A.snap()] }))
  const forged = await proof({ signers: [E], policy: first, sequence: 3, previous: relId(2), policyVersion: 99 })
  await expect(openRelease(book.data, forged.text, trust)).rejects.toThrow(
    /^cannot-verify — The release is under version 99 of the ownership policy\./,
  )
  // A junk change and a junk anchor in the trust change nothing: the release of A still opens under the first policy.
  const r0 = await proof({ signers: [A], policy: first, sequence: 0, previous: null })
  await A.anchor(junk('stmt1:' + 'e'.repeat(64)))
  const withJunk = JSON.stringify({
    ...trustObject({ policy: first, logs: [A.snap()] }),
    changes: [b64(new Uint8Array(70)), b64(new TextEncoder().encode('{}'))],
  })
  expect(await openRelease(book.data, r0.text, withJunk)).toMatchObject({ rotation: null, policy: { id: first.id } })
})

it('keeps a trust file of a stranger as data: its follow picks only among valid rivals, never verifies the rival', async () => {
  const { book, proof } = await world()
  const A = await Person.make('A')
  const B = await Person.make('B')
  const C = await Person.make('C')
  const D = await Person.make('D')
  const first = await firstPolicy([A, B], 1)
  const s1 = firstStep(first)
  const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 1, effectiveAfter: relId(0) })
  const Y = await change({ before: s1, owners: [B, D], threshold: 1, from: 1, effectiveAfter: relId(0) })
  await A.anchor(X)
  // B never anchors Y: Y is short. A follow of Y picks nothing.
  const underY = await proof({
    signers: [D],
    policy: (await stepOf(Y)).policy,
    sequence: 1,
    previous: relId(0),
    policyVersion: 2,
    policyRotation: Y.id,
  })
  const trust = JSON.stringify(
    trustObject({ policy: first, logs: [A.snap(), B.snap(), C.snap(), D.snap()], changes: [X, Y], follow: [Y.id] }),
  )
  await expect(openRelease(book.data, underY.text, trust)).rejects.toThrow(/^invalid — /)
  // acceptedTrust takes no answer that openRelease did not give.
  await expect(acceptedTrust(trust, {} as never)).rejects.toThrow('This answer does not come from openRelease.')
})

it('merges offered copies only through mergeTrust: two offered copies that differ and no trusted copy give no log', async () => {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  await C.append()
  const forkC = await C.fork(1, { anchors: [junk('stmt1:' + 'c'.repeat(64))] })
  const trust = trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy: first,
    logs: [A.snap()],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  })
  const out = await mergeTrust(trust, {
    logs: [
      { log: logJson(C.snap()), source: 'node one' },
      { log: logJson(forkC), source: 'node two' },
    ],
  })
  expect(out.forked).toMatchObject([{ person: C.id, kept: false }])
  expect((await trustFromJson(out.trust)).keylogs.has(C.id)).toBe(false)
  // readTrust gives the same merged text.
  const reading = await readTrust(trust, {
    offered: {
      logs: [
        { log: logJson(forkC), source: 'node two' },
        { log: logJson(C.snap()), source: 'node one' },
      ],
    },
  })
  expect(reading.trust).toBe(out.trust)
})

it('opens a release with a trust of junk records at the limits in a short time', { timeout: 120_000 }, async () => {
  const { book, proof } = await world()
  const A = await Person.make('A')
  const first = await firstPolicy([A], 1)
  const r0 = await proof({ signers: [A], policy: first, sequence: 0, previous: null })
  // Records of 65 536 bytes of many small atoms: the most work for the decoder. As many as fit in 2 MiB.
  const atoms = new TextEncoder().encode('(' + '1:a'.repeat(21_844) + ')')
  const record = b64(atoms)
  const base = trustObject({ policy: first, logs: [A.snap()] })
  const count = Math.floor((MAX_PROOF - JSON.stringify(base).length) / (record.length + 3))
  const trust = JSON.stringify({ ...base, changes: Array.from({ length: count }, () => record) })
  expect(trust.length).toBeLessThanOrEqual(MAX_PROOF)
  const start = performance.now()
  expect(await openRelease(book.data, r0.text, trust)).toMatchObject({ rotation: null })
  expect((await readTrust(trust)).walk.status).toBe('valid')
  const ms = performance.now() - start
  process.stdout.write(
    `${count} junk records of ${atoms.length} bytes: openRelease and readTrust in ${Math.round(ms)} ms\n`,
  )
  expect(ms).toBeLessThan(30_000)
})

it('borrows a release after a change of owners only with the change in the trust, and checks the saved successor', async () => {
  const source = await pack(
    new Map([
      ['scape.pal', pal('(scape "Room")')],
      ['content/pad.pal', pal('42')],
    ]),
  )
  const A = await Person.make('A')
  const C = await Person.make('C')
  const first = await firstPolicy([A], 1)
  async function proof(o: {
    signer: Person
    policy: OwnerPolicy
    sequence: number
    previous: string | null
    extra?: Partial<Release>
  }) {
    const bytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: PROJECT,
      branch: BRANCH,
      commit: { algorithm: 'sha1', id: 'd'.repeat(40) },
      manifest: source.id,
      previous: o.previous,
      sequence: o.sequence,
      policy: o.policy.id,
      ...o.extra,
      signers: [{ person: o.signer.id, keylog: await o.signer.head() }],
    })
    const device = o.signer.devices[0] as Signer
    const signatures = [
      { person: o.signer.id, key: device.publicKey, signature: await device.sign(bytes, RELEASE_NAMESPACE) },
    ]
    return { text: JSON.stringify({ bytes: b64(bytes), signatures }), id: await recordId('stmt1', bytes) }
  }
  const r0 = await proof({ signer: A, policy: first, sequence: 0, previous: null })
  const X = await change({ before: firstStep(first), owners: [C], threshold: 1, from: 1, effectiveAfter: r0.id })
  await A.anchor(X)
  const r1 = await proof({
    signer: C,
    policy: (await stepOf(X)).policy,
    sequence: 1,
    previous: r0.id,
    extra: { policyVersion: 2, policyRotation: X.id },
  })
  const withChange = JSON.stringify(trustObject({ policy: first, logs: [A.snap(), C.snap()], changes: [X] }))
  const without = JSON.stringify(trustObject({ policy: first, logs: [A.snap(), C.snap()] }))
  const saved = (await borrow(source.data, 'pad', { proof: r0.text, trust: withChange })).reference
  if (saved.mode !== '@dynamic') throw Error('A release gives a dynamic reference.')
  const next = await borrow(source.data, 'pad', { proof: r1.text, trust: withChange, saved })
  expect(next.reference).toMatchObject({ mode: '@dynamic', release: r1.id, sequence: 1 })
  await expect(borrow(source.data, 'pad', { proof: r1.text, trust: without, saved })).rejects.toThrow(
    /^cannot-verify — /,
  )
  // A removed owner signs release 1 under the policy before: refused, also with the saved reference of release 0.
  const late = await proof({ signer: A, policy: first, sequence: 1, previous: r0.id })
  await expect(borrow(source.data, 'pad', { proof: late.text, trust: withChange, saved })).rejects.toThrow(
    /^invalid — The owners changed the ownership policy at release 1\./,
  )
})
