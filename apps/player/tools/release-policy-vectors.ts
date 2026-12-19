/**
 * Writes the test vectors for [[../../../packages/protocol/src/modules/release/_domain/policy.ts]] and
 * [[../../../packages/protocol/src/modules/release/_domain/release.ts]] to
 * packages/protocol/test-vectors/release-policy-v1.json.
 * Run from the root: node apps/player/tools/release-policy-vectors.ts, then format the file with oxfmt.
 *
 * The file has no keys and no random bytes: a run with the same code gives the same file. The tool checks each case
 * of a reader with `verifyRelease` and a test key that it does not write.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cInt, cKw, cList, cSym, encodeCanonical, type CanonicalValue } from '@xpscapes/protocol/canonical'
import { policyId, policyProblem, policyRecord, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId, type Value } from '@xpscapes/protocol/record'
import {
  encodeRelease,
  RELEASE_NAMESPACE,
  verifyRelease,
  type Release,
  type ReleaseCheck,
} from '@xpscapes/protocol/release'
import { verifyLog } from '@xpscapes/protocol/keylog'
import type { Checkpoint, Cut, Step } from '@xpscapes/protocol/rotation'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { refusedCheckpoints } from './checkpoint-forms.ts'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const A = 'keylog1:' + 'a'.repeat(64)
const B = 'keylog1:' + 'b'.repeat(64)
const C = 'keylog1:' + '0123456789abcdef'.repeat(4)
/** Head signers: key logs that own nothing in these policies. */
const H = 'keylog1:' + 'c'.repeat(64)
const K = 'keylog1:' + 'd'.repeat(64)

const genesis: PolicyContent = { owners: [A, B], threshold: 2 }
const chain = await policyId(genesis)
const policyCases: [string, PolicyContent][] = [
  ['one owner', { owners: [A], threshold: 1 }],
  ['two of two', genesis],
  ['required suites', { owners: [C, A, B], threshold: 2, requiredSuites: ['ssh-mldsa44-ed25519'] }],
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
  // The head signers are part of the record and of the ID: these two differ from 'two of two' only in them.
  ['two of two, one head signer', { ...genesis, headSigners: { owners: [H], threshold: 1 } }],
  ['two of two, two head signers, both sign', { ...genesis, headSigners: { owners: [H, K], threshold: 2 } }],
]
const policies: { name: string; content: PolicyContent; record: string; id: string }[] = []
for (const [name, content] of policyCases) {
  if (policyProblem(content)) throw new Error(name + ': the policy is refused')
  policies.push({ name, content, record: hex(policyRecord(content)), id: await policyId(content) })
}
// Two policies that differ only in their head signers have two IDs; a policy with none keeps its record.
{
  const plain = policies.find((p) => p.name === 'two of two')!
  const headed = policies.filter((p) => p.name.startsWith('two of two, '))
  if (new Set([plain.id, ...headed.map((p) => p.id)]).size !== 3) throw new Error('The head signers are not in the ID.')
  if (plain.record !== hex(encodeRecord({ v: 1, kind: 'policy', owners: [A, B], threshold: 2 })))
    throw new Error('A policy with no head signers changed its record.')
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
  // The protocol knows one name of the hybrid type: the name of OpenSSH 10.5 is not a key type.
  ['the hybrid type name of OpenSSH 10.5', { ...genesis, requiredSuites: ['ssh-mldsa44-ed25519@openssh.com'] }],
  ['an owner as head signer', { ...genesis, headSigners: { owners: [A], threshold: 1 } }],
  ['head signers as a list', { ...genesis, headSigners: [H] }],
  ['head signers with an unknown field', { ...genesis, headSigners: { owners: [H], threshold: 1, keylog: H } }],
  ['head signers with no threshold', { ...genesis, headSigners: { owners: [H] } }],
  ['no head signer', { ...genesis, headSigners: { owners: [], threshold: 1 } }],
  ['repeated head signer', { ...genesis, headSigners: { owners: [H, H], threshold: 1 } }],
  [
    '17 head signers',
    {
      ...genesis,
      headSigners: {
        owners: Array.from({ length: 17 }, (_, i) => 'keylog1:f' + i.toString(16).padStart(63, '0')),
        threshold: 1,
      },
    },
  ],
  ['head signers not sorted', { ...genesis, headSigners: { owners: [K, H], threshold: 1 } }],
  ['head threshold 0', { ...genesis, headSigners: { owners: [H], threshold: 0 } }],
  ['head threshold above the head signers', { ...genesis, headSigners: { owners: [H, K], threshold: 3 } }],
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
const under2 = { ...base, policy: policyAt(3), policyVersion: 2 }
const releaseCases: [string, Release][] = [
  ['no optional field', base],
  ['the first release', { ...base, sequence: 0, previous: null }],
  ['sourceTree', { ...base, sourceTree: tree }],
  ['policyVersion and policyRotation', { ...under2, policyRotation: rotation }],
  ['policyVersion with no rotation', { ...under2, sequence: 2 }],
  ['policyVersion before the cut', { ...under2, sequence: 0, previous: null, policyRotation: rotation }],
  ['policyVersion and another rotation', { ...under2, policyRotation: 'stmt1:' + '6'.repeat(64) }],
  ['policyVersion after another release', { ...under2, previous: 'stmt1:' + '2'.repeat(64), policyRotation: rotation }],
  ['policyRotation on a later release', { ...under2, sequence: 2, policyRotation: rotation }],
  ['policyVersion with another policy', { ...under2, sequence: 2, policy: policyAt(0) }],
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
const releases: { name: string; fields: Release; record: string; id: string }[] = []
for (const [name, fields] of releaseCases) {
  const bytes = encodeRelease(fields)
  releases.push({ name, fields, record: hex(bytes), id: await recordId('stmt1', bytes) })
}

// The type refuses these on purpose: each is a record that a reader must refuse as a release. The reason is the
// text of the form unless the case gives its own.
const baseRecord: { readonly [key: string]: Value } = { ...base, signers: base.signers.map((s) => ({ ...s })) }
const refusedRelease: [string, Value, string?][] = [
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
  // One person, one declared head: each item has the form of a signer, and the person is named twice.
  [
    'one signer twice',
    {
      ...baseRecord,
      signers: [
        { person: A, keylog: 'keylog1:' + 'a1'.repeat(32) },
        { person: A, keylog: 'keylog1:' + 'a2'.repeat(32) },
      ],
    },
    'The release names one signer twice.',
  ],
]
const refusedReleases = refusedRelease.map(([name, fields, reason]) => ({
  name,
  record: hex(encodeRecord(fields)),
  reason: reason ?? 'The record does not have the fields of a release.',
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
const cp = (name: string, sequence: number): Checkpoint => {
  const id = ids[name]
  if (!id) throw new Error('No record ' + name)
  return { id, sequence, rotation: null, segment: null }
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

// The walk of a reader: each step names a policy of `policies` by its name. The change of version 2 starts at
// release 1, right after release stmt1:1...1 (the `previous` of the base release).
type StepVector = { version: number; policy: string; rotation: string | null; cut: Cut | null; warnings?: string[] }
const firstStep: StepVector = { version: 1, policy: 'two of two', rotation: null, cut: null }
const secondStep: StepVector = {
  version: 2,
  policy: 'version 2 with its chain',
  rotation,
  cut: { effectiveAfter: base.previous, from: 1 },
}
// The person chose the change `rotation` over the rival `rival` (the walk of
// docs/packages/protocol/policy-change.md): the follow warning of the step.
const rival = 'stmt1:' + '6'.repeat(64)
const chose = (because: string) =>
  `2 changes of owners have version 2: ${rotation}, ${rival}. You follow ${rotation} because ${because}.`
const readers: Record<string, StepVector[]> = {
  'first policy': [firstStep],
  'version 2 from release 1': [firstStep, secondStep],
  'version 2 from release 1, the person chose it over a rival': [
    firstStep,
    { ...secondStep, warnings: [chose('you chose it')] },
  ],
  'version 2 from release 1, the trust file chose it over a rival': [
    firstStep,
    { ...secondStep, warnings: [chose('your trust file chooses it')] },
  ],
  'no step': [],
  'a walk that starts at version 2': [{ ...firstStep, policy: 'version 2 with its chain' }],
}
const newer = (version: number, top: number) =>
  `The release is under version ${version} of the ownership policy. This reader knows the owners only up to ` +
  `version ${top}. It needs the change of owners to version ${top + 1}, with the key logs that approve it.`
const releaseId = (name: string) => {
  const found = releases.find((r) => r.name === name)
  if (!found) throw new Error('No release ' + name)
  return found.id
}
/** Each reader signs with a key that the release does not name: when each row passes, no owner approves. */
const counted = '0 of 1 owners approved it.'
const versionCases: {
  name: string
  reader: string
  /** Copied as the case has it: null stays null, and a case with no field has none. */
  checkpoint?: Checkpoint | null
  release: string
  status: ReleaseCheck['status']
  reason: string
  freshness?: ReleaseCheck['freshness']
  need?: ReleaseCheck['need']
}[] = [
  {
    name: 'first policy reader, release under version 2 (row 8)',
    reader: 'first policy',
    release: 'policyVersion and policyRotation',
    status: 'cannot-verify',
    reason: newer(2, 1),
    need: [{ kind: 'change', version: 2 }],
  },
  {
    name: 'version 2 reader, release under version 3 (row 8)',
    reader: 'version 2 from release 1',
    release: 'each field and resolves',
    status: 'cannot-verify',
    reason: newer(3, 2),
    need: [{ kind: 'change', version: 3 }],
  },
  {
    name: 'a reader under version 2, release under the first policy (row 9)',
    reader: 'version 2 from release 1',
    checkpoint: { id: releaseId('policyVersion and policyRotation'), sequence: 1, rotation, segment: null },
    release: 'no optional field',
    status: 'invalid',
    reason: 'The release rolls back the ownership policy version.',
    freshness: 'rollback',
  },
  {
    name: 'first contact, release under the first policy at the cut (row 10)',
    reader: 'version 2 from release 1',
    release: 'no optional field',
    status: 'invalid',
    reason: 'The owners changed the ownership policy at release 1. This release is under the policy before.',
  },
  {
    name: 'first contact, release under the first policy before the cut',
    reader: 'version 2 from release 1',
    release: 'the first release',
    status: 'invalid',
    reason: counted,
  },
  {
    name: 'the first release under version 2 names the change',
    reader: 'version 2 from release 1',
    release: 'policyVersion and policyRotation',
    status: 'invalid',
    reason: counted,
  },
  {
    name: 'a later release under version 2',
    reader: 'version 2 from release 1',
    release: 'policyVersion with no rotation',
    status: 'invalid',
    reason: counted,
  },
  {
    name: 'a release under version 2 before its cut (row 11)',
    reader: 'version 2 from release 1',
    release: 'policyVersion before the cut',
    status: 'invalid',
    reason: 'The release is under version 2, but that version starts at release 1.',
  },
  {
    name: 'the first release under version 2 names another change (row 12)',
    reader: 'version 2 from release 1',
    release: 'policyVersion and another rotation',
    status: 'invalid',
    reason: `The first release under version 2 must name the change of owners ${rotation}.`,
  },
  {
    name: 'the first release under version 2 comes after another release (row 12)',
    reader: 'version 2 from release 1',
    release: 'policyVersion after another release',
    status: 'invalid',
    reason: `The first release under version 2 must come right after release ${base.previous}.`,
  },
  {
    name: 'a later release names the change (row 13)',
    reader: 'version 2 from release 1',
    release: 'policyRotation on a later release',
    status: 'invalid',
    reason: 'Only the first release under a version names the change of owners.',
  },
  {
    name: 'the first release under the rival that the person did not choose (row 11b)',
    reader: 'version 2 from release 1, the person chose it over a rival',
    release: 'policyVersion and another rotation',
    status: 'invalid',
    reason: `This release is under the change ${rival}. You follow ${rotation} because you chose it. Run xpscapes owners status.`,
  },
  {
    name: 'the first release under the rival that the trust file did not choose (row 11b)',
    reader: 'version 2 from release 1, the trust file chose it over a rival',
    release: 'policyVersion and another rotation',
    status: 'invalid',
    reason: `This release is under the change ${rival}. You follow ${rotation} because your trust file chooses it. Run xpscapes owners status.`,
  },
  {
    name: 'the first release under the change that the person chose',
    reader: 'version 2 from release 1, the person chose it over a rival',
    release: 'policyVersion and policyRotation',
    status: 'invalid',
    reason: counted,
  },
  {
    name: 'another policy under version 2 (row 14)',
    reader: 'version 2 from release 1',
    release: 'policyVersion with another policy',
    status: 'invalid',
    reason: 'The release claims another ownership policy.',
  },
  {
    name: 'a checkpoint under the policy before at the cut (row 7)',
    reader: 'version 2 from release 1',
    checkpoint: { id: 'stmt1:' + '3'.repeat(64), sequence: 1, rotation: null, segment: null },
    release: 'policyVersion with no rotation',
    status: 'invalid',
    reason:
      'This reader accepted release 1 under the policy before, but the owners changed the policy at release 1. ' +
      `That release is not valid. Run xpscapes verify --reset to go back to release ${base.previous}.`,
    freshness: 'conflict',
  },
  {
    name: 'a checkpoint under a change that is not on the walk (row 6)',
    reader: 'version 2 from release 1',
    checkpoint: { id: 'stmt1:' + '3'.repeat(64), sequence: 1, rotation: 'stmt1:' + '8'.repeat(64), segment: null },
    release: 'policyVersion with no rotation',
    status: 'cannot-verify',
    reason:
      'The change of owners of the last accepted release is not on the chain that you hold. Give the changes of ' +
      'owners from the first policy.',
    need: [{ kind: 'record', id: 'stmt1:' + '8'.repeat(64) }],
  },
  // A checkpoint that is null and no checkpoint give the same answer (the case above has no field).
  {
    name: 'first policy reader, release under version 2, a checkpoint that is null (row 8)',
    reader: 'first policy',
    checkpoint: null,
    release: 'policyVersion and policyRotation',
    status: 'cannot-verify',
    reason: newer(2, 1),
    need: [{ kind: 'change', version: 2 }],
  },
  // Row 1: the one form of a checkpoint, the same cases as for followPolicy in policy-rotation-v1.json.
  ...refusedCheckpoints({
    id: releaseId('policyVersion and policyRotation'),
    sequence: 1,
    rotation,
    segment: null,
  }).map(([what, checkpoint]) => ({
    name: 'a checkpoint of a wrong form: ' + what + ' (row 1)',
    reader: 'version 2 from release 1',
    checkpoint: checkpoint as never,
    release: 'policyVersion with no rotation',
    status: 'invalid' as const,
    reason: 'The checkpoint of the reader is not valid.',
    freshness: 'unknown' as const,
  })),
  {
    name: 'no step (row 2)',
    reader: 'no step',
    release: 'no optional field',
    status: 'invalid',
    reason: 'The steps of the walk must start at the first policy.',
  },
  {
    name: 'a walk that starts at version 2 (row 2)',
    reader: 'a walk that starts at version 2',
    release: 'no optional field',
    status: 'invalid',
    reason: 'The steps of the walk must start at the first policy.',
  },
]

// Each case gives the answer of verifyRelease. The key of the reader is not in the file.
const device = testKey('sk-ed25519')
const log = await verifyLog([await inception([device], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])])
if (log.status !== 'valid') throw new Error(log.reason)
const reader = log.state.person
const stepsOf = (name: string): Step[] => {
  const list = readers[name]
  if (!list) throw new Error('No reader ' + name)
  return list.map(({ policy: named, warnings, ...step }) => {
    const vector = policies.find((p) => p.name === named)
    if (!vector) throw new Error('No policy ' + named)
    const { version } = vector.content
    return {
      ...step,
      policy: {
        id: vector.id,
        ...(version ? { version, chain: vector.content.chain } : {}),
        owners: [reader],
        threshold: 1,
      },
      warnings: warnings ?? [],
    }
  })
}
for (const vector of versionCases) {
  const found = releases.find((r) => r.name === vector.release)
  if (!found) throw new Error('No release ' + vector.release)
  const record = encodeRelease(found.fields)
  const result = await verifyRelease(
    record,
    [{ person: reader, key: device.publicKey, signature: device.sign(record, RELEASE_NAMESPACE) }],
    {
      logs: new Map([[reader, log.state]]),
      steps: stepsOf(vector.reader),
      ...('checkpoint' in vector ? { checkpoint: vector.checkpoint } : {}),
    },
  )
  if (
    result.status !== vector.status ||
    result.reason !== vector.reason ||
    (vector.freshness !== undefined && result.freshness !== vector.freshness) ||
    JSON.stringify(result.need) !== JSON.stringify(vector.need)
  )
    throw new Error(`${vector.name}: ${result.status} ${result.reason} ${result.freshness}`)
}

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
    'Records of the ownership policy and the release in csexp1, with their IDs. A policy ID is policy1: and the hex SHA-256 of the record. A release ID is stmt1: and the hex SHA-256 of "xpscapes:stmt1", a zero byte and the record. The keys of a record are in the order of their UTF-8 bytes. A policy record holds an optional field only when the policy has it; `headSigners` is { owners, threshold }: 1 to 16 key log IDs sorted by their UTF-8 bytes, none of them an owner of the same policy ("headSigners: an owner cannot sign heads"), and a threshold of 1 to their number. A reader refuses each record of refusedReleases with its reason; a release whose signers name one person twice gives "The release names one signer twice.", after the checks of the form.',
  policies,
  policyProblems,
  releases,
  refusedReleases,
  freshness: {
    about:
      'verifyRelease compares a release with the checkpoint of the reader ({ id, sequence, rotation, segment } with segment null, or null). A checkpoint with a segment that is not null, or with no key segment, gives "invalid" with "The checkpoint of the reader is not valid." (see policyVersions). A reader accepts same, next and resolved, and refuses jump, fork, rollback and conflict. The freshness does not change the status.',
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
  readers: {
    about:
      'The walk of a reader (followPolicy): the steps from the first policy. Each step names a policy of policies by its name, the change of owners that made it, its cut and its warnings (absent: none; a follow warning names the rivals and the pick, as the walk in docs/packages/protocol/policy-change.md says). A test gives each policy the owners and the threshold of its own reader.',
    steps: readers,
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
