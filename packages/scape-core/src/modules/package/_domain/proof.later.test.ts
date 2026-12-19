import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordId } from '@xpscapes/protocol/record'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRelease, firstSteps, RELEASE_NAMESPACE, verifyRelease, type Release } from '@xpscapes/protocol/release'
import { verifyLog } from '@xpscapes/protocol/keylog'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { pack } from './package.ts'
import {
  keptChains,
  MAX_LATER_CHAINS,
  MAX_LATER_PROOFS,
  MAX_LATER_TOTAL,
  MAX_PROOF,
  openRelease,
  type LaterRelease,
} from './proof.ts'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const signedJson = (entry: { bytes: Uint8Array; signatures: string[] }) => ({
  bytes: b64(entry.bytes),
  signatures: entry.signatures,
})
const ids = (chains: LaterRelease[][]) => chains.map((chain) => chain.map((item) => item.id))

/** Each order of `list`: the list, its reverse and two fixed shuffles. */
function orders<T>(list: readonly T[]): T[][] {
  const odd = list.filter((_, i) => i % 2)
  const even = list.filter((_, i) => i % 2 === 0)
  return [[...list], list.toReversed(), [...odd, ...even], [...even.toReversed(), ...odd]]
}

/**
 * A person with a laptop and a phone. The phone signs each release; then a later entry removes the phone and
 * keeps the IDs that a test names. A release has the fields that a test gives.
 */
async function world() {
  const laptop = testKey()
  const phone = testKey()
  const paper = testKey()
  const first = await inception([laptop, phone], [paper])
  const person = await recordId('keylog1', first.bytes)
  const body = { threshold: 1, owners: [person] }
  const policy = { id: await policyId(body), ...body }
  const book = await pack(new Map([['book.txt', new TextEncoder().encode('A letter to the room.')]]))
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
  async function release(sequence: number, previous: string | null, fields: Partial<Release> = {}) {
    const bytes = encodeRelease({ ...base, sequence, previous, ...fields })
    const signatures = [{ person, key: phone.publicKey, signature: phone.sign(bytes, RELEASE_NAMESPACE) }]
    return { bytes, id: await recordId('stmt1', bytes), text: JSON.stringify({ bytes: b64(bytes), signatures }) }
  }
  /** The trust of a reader whose log of the person removes the phone and keeps `kept`. */
  async function trust(kept: string[]) {
    const removal = await rotation(first, 1, paper, [laptop], [testKey()], { retain: kept.toSorted() })
    const logs = [[signedJson(first), signedJson(removal)]]
    const checked = await verifyLog([first, removal])
    if (checked.status !== 'valid') throw Error(checked.reason)
    return {
      text: JSON.stringify({
        project: base.project,
        branch: base.branch,
        policy,
        logs,
        changes: [],
        follow: [],
        root: null,
        heads: [],
      }),
      state: checked.state,
    }
  }
  return { book, base, policy, person, phone, release, trust }
}

/** A chain 0 <- 1 <- ... <- n - 1. */
async function line(w: Awaited<ReturnType<typeof world>>, n: number) {
  const list: Awaited<ReturnType<typeof w.release>>[] = []
  for (let sequence = 0; sequence < n; sequence++) list.push(await w.release(sequence, list.at(-1)?.id ?? null))
  return list
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('keptChains and openRelease with the proofs of later releases in any order', () => {
  it('gives the same answer for each order of the list', async () => {
    const w = await world()
    const r = await line(w, 6)
    const kept = [r[5]!.id]
    const trust = await w.trust(kept)
    const later = r.slice(2).map((x) => x.text)
    for (const list of orders(later)) {
      expect(ids(await keptChains(r[1]!.bytes, list, kept))).toEqual([r.slice(2).map((x) => x.id)])
      expect(
        (await openRelease(w.book.data, r[1]!.text, trust.text, undefined, { later: list })).release,
      ).toMatchObject({ id: r[1]!.id, status: 'verified' })
    }
  })

  it('finds the kept chain behind a side chain, and gives two kept chains, the longest one first', async () => {
    const w = await world()
    const r = await line(w, 4)
    // Two side chains after release 1: a, b (kept at b2) and c (kept at c3), and a side chain d that keeps nothing.
    const b2 = await w.release(2, r[1]!.id, { commit: { algorithm: 'sha1', id: 'b'.repeat(40) } })
    const c2 = await w.release(2, r[1]!.id, { commit: { algorithm: 'sha1', id: 'c'.repeat(40) } })
    const c3 = await w.release(3, c2.id, { commit: { algorithm: 'sha1', id: 'c'.repeat(40) } })
    const d2 = await w.release(2, r[1]!.id, { commit: { algorithm: 'sha1', id: 'd'.repeat(40) } })
    const d3 = await w.release(3, d2.id, { commit: { algorithm: 'sha1', id: 'd'.repeat(40) } })
    const d4 = await w.release(4, d3.id, { commit: { algorithm: 'sha1', id: 'd'.repeat(40) } })
    const all = [r[2]!, r[3]!, b2, c2, c3, d2, d3, d4].map((x) => x.text)
    // One kept release: the side chains do not hide it.
    for (const list of orders(all))
      expect(ids(await keptChains(r[1]!.bytes, list, [r[3]!.id]))).toEqual([[r[2]!.id, r[3]!.id]])
    // Two kept releases on two chains, and a kept release that is on a chain in the answer already.
    for (const list of orders(all))
      expect(ids(await keptChains(r[1]!.bytes, list, [b2.id, c3.id, c2.id]))).toEqual([[c2.id, c3.id], [b2.id]])
    // openRelease tries each chain: the release under check verifies with the kept chain of b2.
    const trust = await w.trust([b2.id])
    for (const list of orders(all))
      expect((await openRelease(w.book.data, r[1]!.text, trust.text, undefined, { later: list })).release.status).toBe(
        'verified',
      )
  })

  it('ignores a proof of another project or branch, a copy, junk texts and a release before the release', async () => {
    const w = await world()
    const r = await line(w, 4)
    const otherProject = await w.release(2, r[1]!.id, { project: 'project1:other' })
    const otherBranch = await w.release(2, r[1]!.id, { branch: 'branch1:other' })
    const junk = [
      'not json',
      '{}',
      '[]',
      'null',
      '{"bytes":"!!","signatures":[]}',
      JSON.stringify({ bytes: b64(new Uint8Array([1, 2, 3])), signatures: [] }),
      JSON.stringify({ bytes: r[2]!.text, signatures: [] }),
    ]
    const kept = [otherProject.id, otherBranch.id, r[3]!.id, r[0]!.id]
    for (const list of orders([
      ...junk,
      otherProject.text,
      otherBranch.text,
      r[0]!.text,
      r[2]!.text,
      r[3]!.text,
      r[3]!.text,
    ]))
      expect(ids(await keptChains(r[1]!.bytes, list, kept))).toEqual([[r[2]!.id, r[3]!.id]])
    // Only junk: no chain, and no throw.
    expect(await keptChains(r[1]!.bytes, junk, kept)).toEqual([])
    // A record under check that is not a release has no chain.
    expect(await keptChains(new Uint8Array([1, 2]), [r[2]!.text], kept)).toEqual([])
    // The other project alone proves nothing for openRelease.
    const trust = await w.trust([otherProject.id])
    await expect(
      openRelease(w.book.data, r[1]!.text, trust.text, undefined, { later: [otherProject.text, ...junk] }),
    ).rejects.toThrow(/^invalid — 0 of 1 owners approved it\.$/)
  })

  it('gives for an ordered list the answer of verifyRelease with the same list', async () => {
    const w = await world()
    const r = await line(w, 5)
    const kept = [r[3]!.id]
    const trust = await w.trust(kept)
    for (const at of [0, 1, 2, 3, 4]) {
      const list = r.slice(at + 1)
      const signatures = JSON.parse(r[at]!.text).signatures
      const plain = await verifyRelease(r[at]!.bytes, signatures, {
        steps: firstSteps(w.policy),
        logs: new Map([[w.person, trust.state]]),
        expected: { project: w.base.project, branch: w.base.branch },
        later: list.map((x) => x.bytes),
      })
      const opened = openRelease(w.book.data, r[at]!.text, trust.text, undefined, { later: list.map((x) => x.text) })
      if (plain.status === 'verified') expect((await opened).release.status).toBe('verified')
      else await expect(opened).rejects.toThrow(`${plain.status} — ${plain.reason}`)
    }
  })

  it('checks each limit before any work, with a plain text', { timeout: 60_000 }, async () => {
    const w = await world()
    const r = await line(w, 2)
    const parse = vi.spyOn(JSON, 'parse')
    const none: string[] = []
    // The count: at the limit, then one above.
    expect(
      await keptChains(
        r[0]!.bytes,
        Array.from({ length: MAX_LATER_PROOFS }, () => 'x'),
        none,
      ),
    ).toEqual([])
    parse.mockClear()
    await expect(
      keptChains(
        r[0]!.bytes,
        Array.from({ length: MAX_LATER_PROOFS + 1 }, () => 'x'),
        none,
      ),
    ).rejects.toThrow(
      `Give at most ${MAX_LATER_PROOFS} proofs of later releases. This list holds ${MAX_LATER_PROOFS + 1}.`,
    )
    expect(parse).not.toHaveBeenCalled()
    // One text: at the limit, then one above.
    const full = 'x'.repeat(MAX_PROOF)
    expect(await keptChains(r[0]!.bytes, [full], none)).toEqual([])
    parse.mockClear()
    await expect(keptChains(r[0]!.bytes, [r[1]!.text, full + 'x'], none)).rejects.toThrow(
      /^A proof of a later release is larger than 2 MiB\.$/,
    )
    expect(parse).not.toHaveBeenCalled()
    // All texts together: at the limit, then one above.
    const sixteen = Array.from({ length: MAX_LATER_TOTAL / MAX_PROOF }, () => full)
    expect(await keptChains(r[0]!.bytes, sixteen, none)).toEqual([])
    parse.mockClear()
    await expect(keptChains(r[0]!.bytes, [...sixteen, 'x'], none)).rejects.toThrow(
      /^The proofs of the later releases are larger than 32 MiB together\.$/,
    )
    expect(parse).not.toHaveBeenCalled()
    // openRelease checks the same limits before the walk, also when no key of a signature was removed.
    const trust = await w.trust([])
    parse.mockClear()
    await expect(
      openRelease(w.book.data, r[0]!.text, trust.text, undefined, { later: [...sixteen, 'x'] }),
    ).rejects.toThrow(/^The proofs of the later releases are larger than 32 MiB together\.$/)
  })

  it('gives at most 16 chains, and refuses one more with a plain text', async () => {
    const w = await world()
    const r0 = await w.release(0, null)
    const forks = []
    for (let i = 0; i <= MAX_LATER_CHAINS; i++)
      forks.push(await w.release(1, r0.id, { commit: { algorithm: 'sha1', id: i.toString(16).padStart(40, '0') } }))
    const texts = forks.map((f) => f.text)
    const sixteen = forks.slice(0, MAX_LATER_CHAINS).map((f) => f.id)
    const chains = await keptChains(r0.bytes, texts, sixteen)
    expect(chains).toHaveLength(MAX_LATER_CHAINS)
    expect(ids(chains)).toEqual(sixteen.toSorted().map((id) => [id]))
    await expect(
      keptChains(
        r0.bytes,
        texts,
        forks.map((f) => f.id),
      ),
    ).rejects.toThrow(/^The proofs of the later releases hold more than 16 chains to a kept release\.$/)
  })
})
