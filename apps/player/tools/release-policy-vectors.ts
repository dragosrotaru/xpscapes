/**
 * Writes the test vectors for [[../../../packages/protocol/src/modules/release/_domain/policy.ts]] and
 * [[../../../packages/protocol/src/modules/release/_domain/release.ts]] to
 * packages/protocol/test-vectors/release-policy-v1.json.
 * Run from the root: node apps/player/tools/release-policy-vectors.ts, then format the file with oxfmt.
 *
 * The file has no keys and no random bytes: a run with the same code gives the same file.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cInt, cKw, cList, cSym, encodeCanonical, type CanonicalValue } from '@xpscapes/protocol/canonical'
import { policyId, policyProblem, policyRecord, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId, type Value } from '@xpscapes/protocol/record'
import { encodeRelease, type Release, type ReleaseCheck } from '@xpscapes/protocol/release'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const A = 'keylog1:' + 'a'.repeat(64)
const B = 'keylog1:' + 'b'.repeat(64)
const C = 'keylog1:' + '0123456789abcdef'.repeat(4)

const genesis: PolicyContent = { owners: [A, B], threshold: 2 }
const chain = await policyId(genesis)
const policyCases: [string, PolicyContent][] = [
  ['one owner', { owners: [A], threshold: 1 }],
  ['two of two', genesis],
  ['required suites', { owners: [C, A, B], threshold: 2, requiredSuites: ['ssh-mldsa44-ed25519@openssh.com'] }],
  ['version 2 with its chain', { ...genesis, version: 2, chain }],
  ['requireAttested', { ...genesis, requireAttested: true }],
  ['requireSourceTree', { ...genesis, requireSourceTree: true }],
  ['forbidGuardians false', { ...genesis, forbidGuardians: false }],
  [
    'each field',
    {
      owners: [C, A, B],
      threshold: 2,
      version: 3,
      chain,
      requiredSuites: ['sk-ssh-ed25519@openssh.com', 'ssh-mldsa44-ed25519'],
      requireAttested: true,
      requireSourceTree: true,
      forbidGuardians: false,
    },
  ],
]
const policies: { name: string; content: PolicyContent; record: string; id: string }[] = []
for (const [name, content] of policyCases) {
  if (policyProblem(content)) throw new Error(name + ': the policy is refused')
  policies.push({ name, content, record: hex(policyRecord(content)), id: await policyId(content) })
}
const policyAt = (i: number) => {
  const policy = policies[i]
  if (!policy) throw new Error('No policy ' + i)
  return policy.id
}

// The type refuses these on purpose: each is content that policyProblem must refuse.
const refusedCases: [string, unknown][] = [
  ['version 1', { ...genesis, version: 1 }],
  ['version 1 with a chain', { ...genesis, version: 1, chain }],
  ['version with no chain', { ...genesis, version: 2 }],
  ['chain with no version', { ...genesis, chain }],
  ['version 0', { ...genesis, version: 0, chain }],
  ['version as text', { ...genesis, version: '2', chain }],
  ['chain that is no policy ID', { ...genesis, version: 2, chain: 'policy1:' + 'C'.repeat(64) }],
  ['requireAttested false', { ...genesis, requireAttested: false }],
  ['requireAttested as text', { ...genesis, requireAttested: 'true' }],
  ['requireSourceTree false', { ...genesis, requireSourceTree: false }],
  ['forbidGuardians true', { ...genesis, forbidGuardians: true }],
  ['forbidGuardians as number', { ...genesis, forbidGuardians: 0 }],
  ['unknown field', { ...genesis, guardians: [] }],
  ['the ID inside the content', { ...genesis, id: chain }],
  ['no owner', { owners: [], threshold: 1 }],
  ['repeated owner', { owners: [A, A], threshold: 1 }],
  ['owners not sorted', { owners: [B, A], threshold: 2 }],
  ['owner that is no key log ID', { owners: ['keylog1:' + 'A'.repeat(64)], threshold: 1 }],
  [
    '17 owners',
    { owners: Array.from({ length: 17 }, (_, i) => 'keylog1:' + i.toString(16).padStart(64, '0')), threshold: 1 },
  ],
  ['threshold 0', { ...genesis, threshold: 0 }],
  ['threshold above the owners', { ...genesis, threshold: 3 }],
  ['unknown suite', { ...genesis, requiredSuites: ['ssh-mldsa65-ed25519@xpscapes'] }],
  ['repeated suite', { ...genesis, requiredSuites: ['ssh-ed25519', 'ssh-ed25519'] }],
  ['requiredSuites []', { ...genesis, requiredSuites: [] }],
  ['requiredSuites not sorted', { ...genesis, requiredSuites: ['ssh-ed25519', 'sk-ssh-ed25519@openssh.com'] }],
  [
    'five suites',
    {
      ...genesis,
      requiredSuites: [
        'ssh-ed25519',
        'sk-ssh-ed25519@openssh.com',
        'sk-ecdsa-sha2-nistp256@openssh.com',
        'ssh-mldsa44-ed25519@openssh.com',
        'ssh-mldsa44-ed25519',
      ],
    },
  ],
]
const policyProblems = refusedCases.map(([name, content]) => {
  const reason = policyProblem(content)
  if (!reason) throw new Error(name + ': the policy is not refused')
  return { name, content, reason }
})

const base: Release = {
  v: 1,
  kind: 'release',
  project: 'project1:vectors',
  branch: 'branch1:main',
  commit: { algorithm: 'sha1', id: '5532b94000000000000000000000000000000000' },
  manifest: 'sha256:' + '0'.repeat(64),
  previous: 'stmt1:' + '1'.repeat(64),
  sequence: 1,
  policy: policyAt(1),
  signers: [
    { person: A, keylog: 'keylog1:' + 'a1'.repeat(32) },
    { person: B, keylog: 'keylog1:' + 'b1'.repeat(32) },
  ],
}
const tree = 'tree1:' + '7e'.repeat(32)
const rotation = 'stmt1:' + '5'.repeat(64)
const releaseCases: [string, Release][] = [
  ['no optional field', base],
  ['the first release', { ...base, sequence: 0, previous: null }],
  ['sourceTree', { ...base, sourceTree: tree }],
  ['policyVersion and policyRotation', { ...base, policy: policyAt(3), policyVersion: 2, policyRotation: rotation }],
  ['policyVersion with no rotation', { ...base, policy: policyAt(3), policyVersion: 2, sequence: 2 }],
  [
    'each field and resolves',
    {
      ...base,
      policy: policyAt(7),
      policyVersion: 3,
      policyRotation: rotation,
      sourceTree: tree,
      resolves: ['stmt1:' + '1'.repeat(64), 'stmt1:' + '2'.repeat(64)],
    },
  ],
]
const releases = []
for (const [name, fields] of releaseCases) {
  const bytes = encodeRelease(fields)
  releases.push({ name, fields, record: hex(bytes), id: await recordId('stmt1', bytes) })
}

// The type refuses these on purpose: each is a record that a reader must refuse as a release.
const baseRecord: { readonly [key: string]: Value } = { ...base, signers: base.signers.map((s) => ({ ...s })) }
const refusedRelease: [string, Value][] = [
  ['policyVersion 1', { ...baseRecord, policyVersion: 1 }],
  ['policyVersion 0', { ...baseRecord, policyVersion: 0 }],
  ['policyRotation with no policyVersion', { ...baseRecord, policyRotation: rotation }],
  [
    'policyRotation that is no statement ID',
    { ...baseRecord, policyVersion: 2, policyRotation: 'policy1:' + '5'.repeat(64) },
  ],
  ['policyRotation as a number', { ...baseRecord, policyVersion: 2, policyRotation: 5 }],
  ['sourceTree with capital hex', { ...baseRecord, sourceTree: 'tree1:' + '7E'.repeat(32) }],
  ['sourceTree with another prefix', { ...baseRecord, sourceTree: 'sha256:' + '7e'.repeat(32) }],
  ['sourceTree too short', { ...baseRecord, sourceTree: 'tree1:' + '7e'.repeat(31) }],
  ['sourceTree null', { ...baseRecord, sourceTree: null }],
  ['unknown field', { ...baseRecord, tree }],
]
const refusedReleases = refusedRelease.map(([name, fields]) => ({
  name,
  record: hex(encodeRecord(fields)),
  reason: 'The record does not have the fields of a release.',
}))

// Freshness: a chain 0 <- 1, and a fork at 1 (tip A, tip B).
const r0 = encodeRelease({ ...base, sequence: 0, previous: null })
const id0 = await recordId('stmt1', r0)
const tipA = encodeRelease({ ...base, sequence: 1, previous: id0, manifest: 'sha256:' + 'a'.repeat(64) })
const tipB = encodeRelease({ ...base, sequence: 1, previous: id0, manifest: 'sha256:' + 'b'.repeat(64) })
const idA = await recordId('stmt1', tipA)
const idB = await recordId('stmt1', tipB)
const after = (fields: Partial<Release>) => encodeRelease({ ...base, sequence: 2, previous: idA, ...fields })
const records: Record<string, Uint8Array> = {
  release0: r0,
  tipA,
  tipB,
  nextA: after({}),
  nextB: after({ previous: idB }),
  resolution: after({ resolves: [idA, idB] }),
  resolutionOther: after({ resolves: [idA, 'stmt1:' + 'e'.repeat(64)] }),
  resolutionHalf: after({ resolves: [idB, 'stmt1:' + 'e'.repeat(64)] }),
  jump: after({ sequence: 5, previous: 'stmt1:' + '4'.repeat(64) }),
}
const ids: Record<string, string> = {}
for (const [name, bytes] of Object.entries(records)) ids[name] = await recordId('stmt1', bytes)
type Checkpoint = { id: string; sequence: number }
const cp = (name: string, sequence: number): Checkpoint => {
  const id = ids[name]
  if (!id) throw new Error('No record ' + name)
  return { id, sequence }
}
const freshnessCases: [string, Checkpoint | null, string, ReleaseCheck['freshness'], string?][] = [
  ['no checkpoint', null, 'tipA', 'unknown', 'The reader takes the release, as on first contact.'],
  ['the same release', cp('tipA', 1), 'tipA', 'same'],
  ['another release at the same sequence', cp('tipA', 1), 'tipB', 'conflict'],
  ['a lower sequence', cp('tipA', 1), 'release0', 'rollback'],
  ['the next release', cp('release0', 0), 'tipA', 'next'],
  ['the next release after tip A', cp('tipA', 1), 'nextA', 'next'],
  ['a resolution, read on the side that it follows', cp('tipA', 1), 'resolution', 'next'],
  ['a resolution, read on the other side', cp('tipB', 1), 'resolution', 'resolved'],
  ['the next release after the other tip', cp('tipB', 1), 'nextA', 'fork'],
  ['the next release on the side of the other tip', cp('tipB', 1), 'nextB', 'next'],
  ['the next release on the other side, read after tip A', cp('tipA', 1), 'nextB', 'fork'],
  ['a resolution that does not name the release that it follows', cp('tipB', 1), 'resolutionHalf', 'fork'],
  [
    'a resolution that does not name the checkpoint',
    cp('tipB', 1),
    'resolutionOther',
    'conflict',
    'invalid: A conflict resolution must name the last accepted checkpoint alongside the competing tip.',
  ],
  ['a higher sequence', cp('tipA', 1), 'jump', 'jump'],
  ['two sequences higher', cp('release0', 0), 'nextA', 'jump'],
]

const versionCases = [
  {
    name: 'genesis reader, release under version 2',
    reader: 'genesis',
    release: 'policyVersion and policyRotation',
    status: 'cannot-verify',
    reason: 'The release is under a newer version of the ownership policy than this reader holds.',
  },
  {
    name: 'version 2 reader, release under version 3',
    reader: 'version 2 with its chain',
    release: 'each field and resolves',
    status: 'cannot-verify',
    reason: 'The release is under a newer version of the ownership policy than this reader holds.',
  },
  {
    name: 'version 2 reader, release under the genesis',
    reader: 'version 2 with its chain',
    release: 'no optional field',
    status: 'invalid',
    reason: 'The release rolls back the ownership policy version.',
    freshness: 'rollback',
  },
]

// Keys that mix U+E000..U+FFFF with U+10000 and above.
const high = ''
const replacement = '�'
const astral = '\u{1F600}'
const astral2 = '\u{10000}'
const keyCases: [string, { readonly [key: string]: Value }][] = [
  ['U+E000 before U+1F600', { [astral]: 1, [high]: 2 }],
  ['U+FFFD before U+10000, ASCII first', { [astral2]: 'x', z: true, [replacement]: null, a: 0 }],
  ['nested map', { outer: { [astral]: [1], [high]: [2] } }],
]
const keyRecords = []
for (const [name, value] of keyCases) {
  const bytes = encodeRecord(value)
  keyRecords.push({
    name,
    keysInOrder: Object.keys(value).toSorted((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))),
    record: hex(bytes),
    id: await recordId('stmt1', bytes),
  })
}
const field = (key: string, n: bigint): CanonicalValue => cList([cKw(key), cInt(n)])
const map = (...fields: CanonicalValue[]) => hex(encodeCanonical(cList([cSym('map@1'), ...fields])))
const keyRefused = [
  {
    name: 'U+1F600 before U+E000 (the order of UTF-16 units)',
    record: map(field(astral, 1n), field(high, 2n)),
    reason: 'Non-canonical or duplicate record key',
  },
  {
    name: 'U+10000 before U+FFFD (the order of UTF-16 units)',
    record: map(field(astral2, 1n), field(replacement, 2n)),
    reason: 'Non-canonical or duplicate record key',
  },
  {
    name: 'a repeated key',
    record: map(field(high, 1n), field(high, 2n)),
    reason: 'Non-canonical or duplicate record key',
  },
]

const file = {
  version: 1,
  about:
    'Records of the ownership policy and the release in csexp1, with their IDs. A policy ID is policy1: and the hex SHA-256 of the record. A release ID is stmt1: and the hex SHA-256 of "xpscapes:stmt1", a zero byte and the record. The keys of a record are in the order of their UTF-8 bytes.',
  policies,
  policyProblems,
  releases,
  refusedReleases,
  freshness: {
    about:
      'verifyRelease compares a release with the checkpoint of the reader ({ id, sequence }, or null). A reader accepts same, next and resolved, and refuses jump, fork, rollback and conflict. The freshness does not change the status.',
    records: Object.fromEntries(
      Object.entries(records).map(([name, bytes]) => [name, { record: hex(bytes), id: ids[name] }]),
    ),
    cases: freshnessCases.map(([name, checkpoint, release, freshness, note]) => ({
      name,
      checkpoint,
      release,
      freshness,
      ...(note ? { note } : {}),
    })),
  },
  policyVersions: versionCases,
  keyOrder: { records: keyRecords, refused: keyRefused },
}
const out = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packages',
  'protocol',
  'test-vectors',
  'release-policy-v1.json',
)
writeFileSync(out, JSON.stringify(file) + '\n')
process.stdout.write(
  `${policies.length + policyProblems.length} policies, ${releases.length + refusedReleases.length} releases, ${freshnessCases.length} freshness cases, written to ${out}\n`,
)
