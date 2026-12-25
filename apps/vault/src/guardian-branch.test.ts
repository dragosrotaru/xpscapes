import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { BranchTrustRepo } from './modules/scapes/_repo/branch-trust-repo.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { branchTrust } from './modules/scapes/_services/branch-trust.ts'
import { expect, it } from 'vitest'
import { guardianRotation, inception, testKey } from '@xpscapes/protocol/testing'
import { recordId } from '@xpscapes/protocol/record'
import { policyId } from '@xpscapes/protocol/policy'
import { BRANCH, PROJECT } from '@xpscapes/protocol/rotation/testing'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import type { Signed } from '@xpscapes/protocol/keylog'
import { pack } from '@xpscapes/scape-core/package'
import { openRelease, trustFromJson, trustToJson } from '@xpscapes/scape-core/proof'

const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64')
async function guardian() {
  const key = testKey()
  const entry = await inception([key], [testKey()])
  const person = await recordId('keylog1', entry.bytes)
  return { person, keylog: person, keys: [key], entry }
}

async function sample() {
  const guardians = [await guardian(), await guardian()]
  const first = await inception([testKey()], [testKey()], undefined, {
    guardians: { threshold: 2, members: guardians.map((g) => g.person).toSorted() },
  })
  const person = await recordId('keylog1', first.bytes)
  const key = testKey()
  const recovered = await guardianRotation(first, 1, guardians, [key], [testKey()])
  const head = await recordId('keylog1', recovered.bytes)
  const content = { owners: [person], threshold: 1, forbidGuardians: false }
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
  return { data: item.data, proof, trust, initial, person, head }
}

it.each(['saved', 'initial', 'local identity', 'remote'])(
  'Vault checks the source of recovery evidence (%s)',
  async (kind) => {
    const home = mkdtempSync(join(tmpdir(), 'xp-guardian-branch-'))
    try {
      const { trust, initial, person, head, data, proof } = await sample()
      const raw = JSON.parse(trust)
      const checkpoints = new CheckpointsRepo(home)
      const repo = new BranchTrustRepo(checkpoints, PROJECT, BRANCH)
      const other = await guardian()
      if (kind !== 'remote')
        repo.prepare('logs', [
          ...JSON.parse(kind === 'saved' ? trust : initial).logs,
          [{ bytes: b64(other.entry.bytes), signatures: other.entry.signatures }],
        ])()
      if (kind === 'local identity') new IdentityRepo(home).saveKeylog(raw.logs[0])
      const state = await branchTrust(checkpoints, raw, undefined, raw.policy.id)
      if (kind === 'remote') {
        await expect(openRelease(data, proof, state.reading.trust)).rejects.toThrow('cannot-verify')
        expect(repo.readState().logs).toHaveLength(0)
        return
      }
      const opened = await openRelease(data, proof, state.reading.trust)
      expect((await trustFromJson(state.reading.trust)).keylogs.has(other.person)).toBe(false)
      expect((await trustFromJson(state.reading.trust)).keylogs.get(person)?.head).toBe(head)
      await state.accept(opened)
      const again = await branchTrust(checkpoints, { ...raw, logs: [] }, undefined, raw.policy.id)
      expect((await trustFromJson(again.reading.trust)).keylogs.get(person)?.head).toBe(head)
      expect((await openRelease(data, proof, again.reading.trust)).release.id).toBe(opened.release.id)
    } finally {
      rmSync(home, { force: true, recursive: true })
    }
  },
)
