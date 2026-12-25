import { expect, it } from 'vitest'
import { guardianRotation, inception, testKey } from '@xpscapes/protocol/testing'
import { recordId } from '@xpscapes/protocol/record'
import { policyId } from '@xpscapes/protocol/policy'
import { BRANCH, PROJECT } from '@xpscapes/protocol/rotation/testing'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import type { Signed } from '@xpscapes/protocol/keylog'
import { pack } from './package.ts'
import { acceptedTrust, mergeTrust, openRelease, readTrust, trustFromJson, trustToJson } from './proof.ts'

const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64')
async function guardian() {
  const key = testKey()
  const entry = await inception([key], [testKey()])
  const person = await recordId('keylog1', entry.bytes)
  return { person, keylog: person, keys: [key], entry }
}

async function sample(allow: boolean) {
  const guardians = [await guardian(), await guardian()]
  const first = await inception([testKey()], [testKey()], undefined, {
    guardians: { threshold: 2, members: guardians.map((g) => g.person).toSorted() },
  })
  const person = await recordId('keylog1', first.bytes)
  const key = testKey()
  const recovered = await guardianRotation(first, 1, guardians, [key], [testKey()])
  const head = await recordId('keylog1', recovered.bytes)
  const content = { owners: [person], threshold: 1, ...(allow ? { forbidGuardians: false } : {}) }
  const policy = { ...content, id: await policyId(content) }
  const item = await pack(new Map([['book.txt', new TextEncoder().encode('A letter.')]]))
  const bytes = encodeRelease({
    v: 1,
    kind: 'release',
    project: PROJECT,
    branch: BRANCH,
    commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
    manifest: item.id,
    previous: null,
    sequence: 0,
    policy: policy.id,
    signers: [{ person, keylog: head }],
  })
  const proof = JSON.stringify({
    bytes: b64(bytes),
    signatures: [{ person, key: key.publicKey, signature: key.sign(bytes, RELEASE_NAMESPACE) }],
  })
  const makeTrust = (logs: Signed[][]) =>
    trustToJson({ project: PROJECT, branch: BRANCH, policy, logs, changes: [], follow: [], root: null, heads: [] })
  const log = [first, recovered]
  const histories = guardians.map((g) => [g.entry])
  const trust = makeTrust([log, ...histories])
  const initial = makeTrust([[first], ...histories])
  const offered = {
    logs: [{ source: 'published copy', log: log.map((s) => ({ bytes: b64(s.bytes), signatures: s.signatures })) }],
  }
  return {
    data: item.data,
    proof,
    trust,
    initial,
    offered,
    person,
    head,
    histories,
    makeTrust,
    log,
    first,
    guardians,
    key,
  }
}

it.each([true, false])(
  'opens, accepts and reopens a recovered owner with local evidence (owner first = %s)',
  async (ownerFirst) => {
    const { data, proof, makeTrust, log, histories, person, head } = await sample(true)
    const trust = makeTrust(ownerFirst ? [log, ...histories] : [...histories, log])
    const opened = await openRelease(data, proof, trust)
    const next = await acceptedTrust(trust, opened)
    const saved = await trustFromJson(next)
    expect(saved.checkpoint?.sequence).toBe(0)
    expect(saved.keylogs.size).toBe(3)
    expect([...saved.keylogs.keys()].indexOf(person)).toBe(ownerFirst ? 0 : 2)
    expect(saved.keylogs.get(person)?.head).toBe(head)
    expect((await openRelease(data, proof, next)).release.manifest).toBe(opened.release.manifest)
    const missing = makeTrust([log, histories[0]!])
    await expect(openRelease(data, proof, missing)).rejects.toThrow('cannot-verify')
    await expect(acceptedTrust(missing, opened)).rejects.toThrow('another trust file')
  },
)

it('does not turn a verified recovered owner into recursive evidence for a different account', async () => {
  const { person, head, log, guardians, histories, makeTrust, key } = await sample(true)
  const second = guardians[0]!
  const first = await inception([testKey()], [testKey()], undefined, {
    guardians: { threshold: 2, members: [person, second.person].toSorted() },
  })
  const recovered = await guardianRotation(
    first,
    1,
    [{ person, keylog: head, keys: [key] }, second],
    [testKey()],
    [testKey()],
  )
  await expect(trustFromJson(makeTrust([...histories, log, [first, recovered]]))).rejects.toThrow('cannot-verify')
})

it('keeps default and role policies on the original verifier', async () => {
  const { data, proof, trust } = await sample(false)
  await expect(openRelease(data, proof, trust)).rejects.toThrow('cannot-verify')
  const enabled = await sample(true)
  const role = JSON.stringify({ ...JSON.parse(enabled.trust), project: 'software:iris' })
  await expect(trustFromJson(role)).rejects.toThrow('cannot-verify')
})

it('refuses unrelated, unsigned and duplicate guardian histories', async () => {
  const { log, histories, makeTrust } = await sample(true)
  const other = await guardian()
  await expect(trustFromJson(makeTrust([log, histories[0]!, [other.entry]]))).rejects.toThrow('cannot-verify')
  await expect(
    trustFromJson(makeTrust([log, histories[0]!, [{ ...histories[1]![0]!, signatures: [] }]])),
  ).rejects.toThrow()
  await expect(trustFromJson(makeTrust([log, ...histories, histories[0]!]))).rejects.toThrow('duplicate key log')
})

it('uses only previously trusted histories to verify an offered owner continuation', async () => {
  const { initial, offered, person, head, first, makeTrust, histories } = await sample(true)
  const empty = makeTrust([[first]])
  const together = {
    logs: [
      ...offered.logs,
      ...histories.map((g) => ({
        source: 'offered guardian',
        log: g.map((e) => ({ bytes: b64(e.bytes), signatures: e.signatures })),
      })),
    ],
  }
  const ignored = await mergeTrust(empty, together)
  expect(ignored.logsIgnored).toBe(1)
  expect((await trustFromJson(ignored.trust)).keylogs.get(person)?.head).toBe(person)
  const merged = await mergeTrust(initial, offered)
  expect(merged.logsIgnored).toBe(0)
  const reading = await readTrust(initial, { offered })
  for (const text of [merged.trust, reading.trust]) {
    const result = await trustFromJson(text)
    expect(result.keylogs.size).toBe(3)
    expect(result.keylogs.get(person)?.head).toBe(head)
  }
})
