import { describe, expect, it } from 'vitest'
import { policyId } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { inception, testKey } from '@xpscapes/protocol/testing'
import {
  BRANCH,
  firstPolicy,
  firstStep,
  Person,
  PROJECT,
  resolve,
  stmt,
  type Rec,
} from '@xpscapes/protocol/rotation/testing'
import { noRoleText, noRootText, UNDER_ROOT, type RootRef, type ScopeCheckpoint } from '@xpscapes/protocol/scope'
import {
  acceptedTrust,
  MAX_TRUST_HEADS,
  mergeTrust,
  openRelease,
  readTrust,
  trustFromJson,
  trustToJson,
  TRUST_FIELDS,
  type OfferedChange,
  type TrustHead,
} from './proof.ts'
import { pack } from './package.ts'

/**
 * One trust form for every place: `root` and `heads` are always there. A trust under a root is read by its form
 * only, and every plain reader refuses it first.
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const offer = (...records: Rec[]): OfferedChange[] => records.map((r) => ({ record: b64(r.bytes), source: 'node' }))
const SLOW = 120_000

const trustOf = (o: {
  policy: OwnerPolicy
  persons: Person[]
  changes?: Rec[]
  root?: RootRef | null
  heads?: TrustHead[]
  checkpoint?: ScopeCheckpoint
}) =>
  trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy: o.policy,
    logs: o.persons.map((p) => p.snap()),
    changes: (o.changes ?? []).map((r) => r.bytes),
    follow: [],
    root: o.root ?? null,
    heads: o.heads ?? [],
    ...(o.checkpoint ? { checkpoint: o.checkpoint } : {}),
  })

async function world() {
  const A = await Person.make('A')
  const first = await firstPolicy([A], 1)
  const root: RootRef = { project: 'xpscapes', branch: 'root', chain: first.id }
  const head: TrustHead = {
    bytes: new Uint8Array([1, 2, 3]),
    signatures: [{ person: A.id, key: 'key', signature: 'signature' }],
  }
  return { A, first, root, head }
}

describe('the one trust form', () => {
  it('writes and reads root and heads on a plain place and on a scope', async () => {
    const { A, first, root, head } = await world()
    const plain = trustOf({ policy: first, persons: [A] })
    expect(Object.keys(JSON.parse(plain))).toEqual([
      'project',
      'branch',
      'policy',
      'logs',
      'changes',
      'follow',
      'root',
      'heads',
    ])
    expect(JSON.parse(plain)).toMatchObject({ root: null, heads: [] })
    const segment = stmt('grant')
    const scoped = trustOf({
      policy: first,
      persons: [A],
      root,
      heads: [head],
      checkpoint: { id: stmt('r'), sequence: 2, rotation: null, segment },
    })
    const read = await trustFromJson(scoped)
    expect(read.root).toEqual(root)
    expect(read.heads).toEqual([head])
    expect(read.checkpoint).toEqual({ id: stmt('r'), sequence: 2, rotation: null, segment })
    expect(trustToJson(read)).toBe(scoped)
  })

  it('refuses a root of another form, heads with no root, more than 16 heads and a head of another form', async () => {
    const { A, first, root, head } = await world()
    const base = JSON.parse(trustOf({ policy: first, persons: [A] }))
    const read = (o: object) => trustFromJson(JSON.stringify({ ...base, ...o }))
    const rootText = 'The root of the trust file is null, or exactly project, branch and chain.'
    for (const bad of [
      {},
      { ...root, extra: 1 },
      { project: root.project, branch: root.branch },
      { ...root, chain: stmt('x') },
      { ...root, project: '' },
      'root',
      [],
    ])
      await expect(read({ root: bad }), JSON.stringify(bad)).rejects.toThrow(rootText)
    await expect(read({ heads: [JSON.parse(JSON.stringify({ ...head, bytes: b64(head.bytes) }))] })).rejects.toThrow(
      'A trust file with no root holds no heads.',
    )
    const headJson = { bytes: b64(head.bytes), signatures: head.signatures }
    const headsText = `The list heads of the trust file holds at most ${MAX_TRUST_HEADS} heads of the form bytes and signatures.`
    expect(MAX_TRUST_HEADS).toBe(16)
    expect((await read({ root, heads: Array.from({ length: 16 }, () => headJson) })).heads).toHaveLength(16)
    for (const heads of [
      Array.from({ length: 17 }, () => headJson),
      [{ ...headJson, signatures: [] }],
      [{ ...headJson, extra: 1 }],
      [{ bytes: 'not base64!', signatures: head.signatures }],
      'heads',
      null,
    ])
      await expect(read({ root, heads }), JSON.stringify(heads).slice(0, 40)).rejects.toThrow(headsText)
  })

  it('takes a checkpoint with segment null under no root, and a stmt1 segment under a root', async () => {
    const { A, first, root } = await world()
    const base = JSON.parse(trustOf({ policy: first, persons: [A] }))
    const read = (o: object) => trustFromJson(JSON.stringify({ ...base, ...o }))
    const point = { id: stmt('r'), sequence: 1, rotation: null }
    expect((await read({ checkpoint: { ...point, segment: null } })).checkpoint).toEqual({ ...point, segment: null })
    await expect(read({ checkpoint: { ...point, segment: stmt('g') } })).rejects.toThrow('Invalid checkpoint.')
    await expect(read({ checkpoint: point })).rejects.toThrow('Invalid checkpoint.')
    expect((await read({ root, checkpoint: { ...point, segment: stmt('g') } })).checkpoint).toEqual({
      ...point,
      segment: stmt('g'),
    })
    for (const segment of [null, 'stmt1:short', 7])
      await expect(read({ root, checkpoint: { ...point, segment } }), String(segment)).rejects.toThrow(
        'Invalid checkpoint.',
      )
  })
})

describe('a trust under a root', () => {
  it('is refused first by openRelease, readTrust and mergeTrust, with one text', async () => {
    const { A, first, root } = await world()
    const trust = trustOf({
      policy: first,
      persons: [A],
      root,
      checkpoint: { id: stmt('r'), sequence: 1, rotation: null, segment: stmt('g') },
    })
    expect(UNDER_ROOT).toBe('This place is under a root. This version of the program cannot check it yet.')
    // No signature and no record of the proof is read: the refusal comes first (non-role project under a root -> D-ROLE).
    const proof = JSON.stringify({ bytes: 'not base64!', signatures: 'none' })
    await expect(openRelease(new Uint8Array(), proof, trust)).rejects.toThrow(`invalid — ${noRoleText(PROJECT)}`)
    await expect(readTrust(trust)).rejects.toThrow(UNDER_ROOT)
    await expect(mergeTrust(trust, {})).rejects.toThrow(UNDER_ROOT)
    await expect(acceptedTrust(trust, {} as never)).rejects.toThrow('This answer does not come from openRelease.')
    // The same trust with no root reaches the readers.
    const plain = trustOf({ policy: first, persons: [A] })
    await expect(openRelease(new Uint8Array(), proof, plain)).rejects.toThrow(
      'The proof file holds bytes that are not base64.',
    )
    expect((await readTrust(plain)).walk.status).toBe('valid')
  })

  it('refuses a role project with no root through openRelease with D-NO-ROOT, never falling back to the plain reader', async () => {
    const { A } = await world()
    const first = await firstPolicy([A], 1)
    const trust = trustToJson({
      project: 'software:xp-cli',
      branch: BRANCH,
      policy: first,
      logs: [A.snap()],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    const proof = JSON.stringify({ bytes: 'AAAA', signatures: [] })
    await expect(openRelease(new Uint8Array(), proof, trust, undefined, { bootstrap: null })).rejects.toThrow(
      `cannot-verify — ${noRootText('software:xp-cli')}`,
    )
    await expect(openRelease(new Uint8Array(), proof, trust)).rejects.toThrow(/requires the current time/)
    await expect(readTrust(trust)).rejects.toThrow(noRootText('software:xp-cli'))
    await expect(mergeTrust(trust, {})).rejects.toThrow(noRootText('software:xp-cli'))
  })
})

describe('a trust keeps only its own chain', () => {
  it(
    'drops 192 records of another chain before the limit, so they push out no record of its own chain',
    async () => {
      const A = await Person.make('A')
      const first = await firstPolicy([A], 1)
      // Another first policy of the same place: another chain.
      const B = await Person.make('B')
      const otherFirst = await firstPolicy([A, B], 1)
      expect(otherFirst.id).not.toBe(first.id)
      // A record of the trust's own chain that nobody anchors: it is taken last, in the order of the IDs.
      let mine: Rec | undefined
      for (let i = 0; !mine || mine.id < 'stmt1:c'; i++)
        mine = await resolve({ before: firstStep(first), keep: null, drop: [stmt('mine ' + i)] })
      const junk: Rec[] = []
      for (let i = 0; junk.length < 192; i++) {
        const r = await resolve({ before: firstStep(otherFirst), keep: null, drop: [stmt('other ' + i)] })
        if (r.id < mine.id) junk.push(r)
      }
      expect(junk.every((r) => r.record.chain === otherFirst.id && r.record.project === PROJECT)).toBe(true)
      const trust = trustOf({ policy: first, persons: [A] })
      const merged = await mergeTrust(trust, { changes: offer(...junk, mine) })
      expect(merged).toMatchObject({ changesAdded: 1, changesIgnored: 192 })
      const held = await Promise.all((await trustFromJson(merged.trust)).changes.map((b) => recordId('stmt1', b)))
      expect(held).toEqual([mine.id])
      const reading = await readTrust(trust, { offered: { changes: offer(...junk, mine) } })
      expect(reading).toMatchObject({ changesAdded: 1, changesIgnored: 192 })
    },
    SLOW,
  )
})

/** A release that the plain reader verifies, with its plain trust file. */
async function verifiable() {
  const key = testKey()
  const first = await inception([key], [testKey('sk-ed25519')])
  const person = await recordId('keylog1', first.bytes)
  const body = { threshold: 1, owners: [person] }
  const policy = { id: await policyId(body), ...body }
  const trust = {
    project: 'project1:library',
    branch: 'main',
    policy,
    logs: [[{ bytes: b64(first.bytes), signatures: first.signatures }]],
    changes: [] as string[],
    follow: [] as string[],
    root: null as RootRef | null,
    heads: [] as unknown[],
  }
  const book = await pack(new Map([['book.txt', new TextEncoder().encode('A letter to the room.')]]))
  const release: Release = {
    v: 1,
    kind: 'release',
    project: trust.project,
    branch: trust.branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: book.id,
    previous: null,
    sequence: 0,
    policy: policy.id,
    signers: [{ person, keylog: person }],
  }
  const bytes = encodeRelease(release)
  const proof = JSON.stringify({
    bytes: b64(bytes),
    signatures: [{ person, key: key.publicKey, signature: key.sign(bytes, RELEASE_NAMESPACE) }],
  })
  const id = await recordId('stmt1', bytes)
  return { book, trust, proof, id, root: { project: 'xpscapes', branch: 'root', chain: policy.id } }
}

describe('no fall through to the plain reader', () => {
  it('refuses, under a root, a release that the plain reader verifies with the same trust and no root', async () => {
    const { book, trust, proof, id, root } = await verifiable()
    const plain = JSON.stringify(trust)
    const opened = await openRelease(book.data, proof, plain)
    expect(opened.release).toMatchObject({ status: 'verified', id })
    const accepted = await acceptedTrust(plain, opened)
    expect(JSON.parse(accepted).checkpoint).toEqual({ id, sequence: 0, rotation: null, segment: null })
    const point = { id, sequence: 0, rotation: null }
    for (const scoped of [
      { ...trust, root },
      { ...trust, root, checkpoint: { ...point, segment: stmt('grant') } },
    ]) {
      const text = JSON.stringify(scoped)
      await expect(openRelease(book.data, proof, text)).rejects.toThrow(`invalid — ${noRoleText(trust.project)}`)
      await expect(readTrust(text)).rejects.toThrow(UNDER_ROOT)
      await expect(mergeTrust(text, {})).rejects.toThrow(UNDER_ROOT)
      // The answer for the plain trust is bound to the plain text: it does not move a trust under a root.
      await expect(acceptedTrust(text, opened)).rejects.toThrow('The answer is for another trust file.')
    }
  })
})

describe('a trust file or a checkpoint of the form before', () => {
  it('is refused at each reader with the exact text, and no key is filled in', async () => {
    const { book, trust, proof, id } = await verifiable()
    const { root: _root, heads: _heads, ...before } = trust
    const { heads: _h, ...noHeads } = trust
    const { root: _r, ...noRoot } = trust
    expect(TRUST_FIELDS).toBe(
      'The trust file must have the fields project, branch, policy, logs, changes, follow, root and heads. It can have checkpoint.',
    )
    for (const old of [before, noHeads, noRoot]) {
      const text = JSON.stringify(old)
      await expect(trustFromJson(text)).rejects.toThrow(TRUST_FIELDS)
      await expect(openRelease(book.data, proof, text)).rejects.toThrow(TRUST_FIELDS)
      await expect(readTrust(text)).rejects.toThrow(TRUST_FIELDS)
      await expect(mergeTrust(text, {})).rejects.toThrow(TRUST_FIELDS)
    }
    // A checkpoint of 3 keys in a trust file of the one form.
    const old = JSON.stringify({ ...trust, checkpoint: { id, sequence: 0, rotation: null } })
    for (const reader of [
      () => trustFromJson(old),
      () => openRelease(book.data, proof, old),
      () => readTrust(old),
      () => mergeTrust(old, {}),
    ])
      await expect(reader()).rejects.toThrow('Invalid checkpoint.')
    // A writer cannot make either form: trustToJson checks the form that it writes.
    const read = await trustFromJson(JSON.stringify(trust))
    expect(() =>
      trustToJson({ ...read, checkpoint: { id, sequence: 0, rotation: null } as unknown as ScopeCheckpoint }),
    ).toThrow('Invalid checkpoint.')
    const { root: _noRoot, ...withoutRoot } = read
    const { heads: _noHeads, ...withoutHeads } = read
    for (const missing of [withoutRoot, withoutHeads, { ...read, root: undefined }, { ...read, heads: undefined }])
      expect(() => trustToJson(missing as unknown as typeof read)).toThrow(TRUST_FIELDS)
  })
})
