/**
 * Writes the test vectors of a kept release chain for [[../../../packages/protocol/src/modules/release/_domain/release.ts]]
 * to packages/protocol/test-vectors/kept-chain-v1.json.
 * Run from the root: node apps/player/tools/kept-chain-vectors.ts, then format the file with oxfmt.
 *
 * A device signs releases 1 to 3 and two forged releases. A rotation removes the device and keeps release 3. The
 * tool checks each case with `verifyRelease` and `chainAfter` before it writes the file. Each key comes from a fixed
 * seed and an Ed25519 signature has no random part, so two runs give the same file.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyLog } from '@xpscapes/protocol/keylog'
import { policyId, type PolicyContent } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import {
  chainAfter,
  encodeRelease,
  firstSteps,
  RELEASE_NAMESPACE,
  verifyRelease,
  type OwnerPolicy,
  type Release,
  type ReleaseCheck,
  type ReleaseSignature,
} from '@xpscapes/protocol/release'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const bytes = (h: string) => new Uint8Array(Buffer.from(h, 'hex'))
const suites = ['sk-ssh-ed25519@openssh.com']
const laptop = testKey('sk-ed25519', 'kept-chain laptop')
const device = testKey('sk-ed25519', 'kept-chain device')
const paper = testKey('sk-ed25519', 'kept-chain paper')
const spare = testKey('sk-ed25519', 'kept-chain spare')

const first = await inception([laptop, device], [paper], suites)
const before = await verifyLog([first])
if (before.status !== 'valid') throw new Error('The first key log entry is not valid: ' + before.reason)
const person = before.state.person
const content: PolicyContent = { owners: [person], threshold: 1 }
const policy: OwnerPolicy = { id: await policyId(content), ...content }
const base: Release = {
  v: 1,
  kind: 'release',
  project: 'project1:kept-chain',
  branch: 'branch1:main',
  commit: { algorithm: 'sha1', id: '3'.repeat(40) },
  manifest: 'sha256:' + '0'.repeat(64),
  previous: null,
  sequence: 0,
  policy: policy.id,
  signers: [{ person, keylog: before.state.head }],
}

// The device signs each release with the head of the key log before the rotation.
const releases: { name: string; record: string; id: string; signatures: ReleaseSignature[] }[] = []
const add = async (name: string, fields: Partial<Release>) => {
  const record = encodeRelease({ ...base, ...fields })
  const id = await recordId('stmt1', record)
  releases.push({
    name,
    record: hex(record),
    id,
    signatures: [{ person, key: device.publicKey, signature: device.sign(record, RELEASE_NAMESPACE) }],
  })
  return id
}
const r1 = await add('release 1', {})
const r2 = await add('release 2', { previous: r1, sequence: 1, manifest: 'sha256:' + '1'.repeat(64) })
const r3 = await add('release 3', { previous: r2, sequence: 2, manifest: 'sha256:' + '2'.repeat(64) })
await add('forged after the kept release', { previous: r3, sequence: 3, manifest: 'sha256:' + 'f'.repeat(64) })
await add('forged on a side chain', { previous: r1, sequence: 1, manifest: 'sha256:' + 'e'.repeat(64) })

// The owner removes the device and keeps only release 3.
const second = await rotation(first, 1, paper, [laptop], [spare], { retain: [r3], suites })
const log = await verifyLog([first, second])
if (log.status !== 'valid') throw new Error('The rotation is not valid: ' + log.reason)

const byName = (name: string) => {
  const release = releases.find((r) => r.name === name)
  if (!release) throw new Error('No release ' + name)
  return release
}
const recordsOf = (names: readonly string[]) => names.map((name) => bytes(byName(name).record))

const cases: [string, string, string[] | null, ReleaseCheck['status']][] = [
  ['release 1 with the releases after it', 'release 1', ['release 2', 'release 3'], 'verified'],
  ['release 1 with no later releases', 'release 1', null, 'invalid'],
  ['release 1 with a gap', 'release 1', ['release 3'], 'invalid'],
  ['release 1 in the wrong order', 'release 1', ['release 3', 'release 2'], 'invalid'],
  ['release 1 with a list that stops early', 'release 1', ['release 2'], 'invalid'],
  ['release 2 with the release after it', 'release 2', ['release 3'], 'verified'],
  ['release 3, the kept release', 'release 3', null, 'verified'],
  ['a forged release after the kept release', 'forged after the kept release', [], 'invalid'],
  ['a forged release on a side chain', 'forged on a side chain', ['release 3'], 'invalid'],
  ['a forged release on a side chain, with the chain', 'forged on a side chain', ['release 2', 'release 3'], 'invalid'],
]
const caseOut = []
for (const [name, release, later, status] of cases) {
  const r = byName(release)
  const result = await verifyRelease(bytes(r.record), r.signatures, {
    logs: new Map([[person, log.state]]),
    steps: firstSteps(policy),
    ...(later ? { later: recordsOf(later) } : {}),
  })
  if (result.status !== status) throw new Error(`${name}: ${result.status}, not ${status}`)
  caseOut.push({ name, release, ...(later ? { later } : {}), status })
}

const chains: [string, string, number, string[], string[]][] = [
  ['the whole chain after release 1', 'release 1', 0, ['release 2', 'release 3'], ['release 2', 'release 3']],
  ['a gap ends the walk', 'release 1', 0, ['release 2', 'forged after the kept release'], ['release 2']],
  [
    'release 3 does not follow a release of a side chain',
    'release 1',
    0,
    ['forged on a side chain', 'release 3'],
    ['forged on a side chain'],
  ],
  ['nothing after the side release', 'forged on a side chain', 1, ['release 3'], []],
]
const chainOut = []
for (const [name, release, sequence, later, follows] of chains) {
  const got = await chainAfter(
    byName(release).id,
    { project: base.project, branch: base.branch, sequence },
    recordsOf(later),
  )
  const want = new Set(follows.map((n) => byName(n).id))
  if (got.size !== want.size || [...want].some((id) => !got.has(id))) throw new Error(name + ': another chain')
  chainOut.push({ name, release, sequence, later, follows })
}

const file = {
  version: 1,
  about:
    'A kept release keeps each release before it in its chain. The reader holds the first policy alone (no change of owners). A device signs releases 1 to 3. The owner removes the device and lists only release 3 in `retain`. A reader that gives the releases after a release (`later`) proves by hashes that release 3 follows it. Records are hex csexp1; a release ID is stmt1: and the hex SHA-256 of "xpscapes:stmt1", a zero byte and the record. The forged releases are signed by the removed device with the head before the rotation.',
  person,
  device: device.publicKey,
  keylog: [first, second].map((entry) => ({ bytes: hex(entry.bytes), signatures: entry.signatures })),
  policy,
  project: base.project,
  branch: base.branch,
  releases,
  cases: caseOut,
  chainAfter: chainOut,
}
const out = join(import.meta.dirname, '..', '..', '..', 'packages', 'protocol', 'test-vectors', 'kept-chain-v1.json')
writeFileSync(out, JSON.stringify(file, null, 2) + '\n')
process.stdout.write(`${caseOut.length} cases, ${chainOut.length} chains, written to ${out}\n`)
