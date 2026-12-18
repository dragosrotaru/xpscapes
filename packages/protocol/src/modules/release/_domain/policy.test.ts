import { describe, expect, it } from 'vitest'
import { decodeRecord } from './record.ts'
import { POLICY_ID_PREFIX, policyId, policyRecord } from './policy.ts'

const A = 'keylog1:' + 'a'.repeat(64)
const B = 'keylog1:' + 'b'.repeat(64)
const C = 'keylog1:' + '0123456789abcdef'.repeat(4)

/**
 * The expected IDs come from the three copies of this rule before they were joined: `policyId` of the
 * command-line tool, `computePolicyId` of scape-core and `computePolicyId` of the node (commit a0c86c1). All three
 * gave these IDs. A change of an ID breaks each policy that a project file, a node or a release already holds.
 */
const FIXED: readonly [Parameters<typeof policyId>[0], string][] = [
  [{ owners: [A], threshold: 1 }, 'policy1:73a8cc76bdfa8c3e7aae3cfe56a225388d7084326bd5172e97bdd1798ddd988b'],
  [{ owners: [A, B], threshold: 2 }, 'policy1:6199ee48dcd40ac042104526a6fbad0db18ef230310628195dc7851430624606'],
  [
    { owners: [B, A], threshold: 1, version: 3 },
    'policy1:9dadb1cfdb44217e7b3e80c240a12000db58207c98c70db9640eb3740a30640d',
  ],
  [
    { owners: [A, B, C], threshold: 2, requiredSuites: ['ssh-mldsa65-ed25519@xpscapes'] },
    'policy1:b839ad1cc572cbb02b1684b6ef101b2a544517eec9fec020ea6a579ce25d1d6f',
  ],
  [
    { owners: [C], threshold: 1, version: 1, requiredSuites: [] },
    'policy1:219c3012d10d2e19c046d0675b8913972e8d938b7853b01cbe09c0c7d02e415d',
  ],
]

describe('the ID of an ownership policy', () => {
  it('is the ID that the three earlier copies gave', async () => {
    for (const [policy, id] of FIXED) expect(await policyId(policy)).toBe(id)
  })

  it('is the prefix and the SHA-256 of the record bytes', async () => {
    const policy = { owners: [A], threshold: 1 }
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', policyRecord(policy) as Uint8Array<ArrayBuffer>),
    )
    const hex = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('')
    expect(await policyId(policy)).toBe(POLICY_ID_PREFIX + hex)
  })

  it('keeps the order of the owners', async () => {
    expect(await policyId({ owners: [A, B], threshold: 1 })).not.toBe(await policyId({ owners: [B, A], threshold: 1 }))
  })

  it('leaves out an absent field: an empty list of suites is a different policy', async () => {
    expect(await policyId({ owners: [A], threshold: 1, requiredSuites: [] })).not.toBe(
      await policyId({ owners: [A], threshold: 1 }),
    )
    expect(await policyId({ owners: [A], threshold: 1, version: undefined })).toBe(
      await policyId({ owners: [A], threshold: 1 }),
    )
  })
})

describe('the record of an ownership policy', () => {
  it('holds the kind, the version of the record and only the fields that the policy has', () => {
    expect(decodeRecord(policyRecord({ owners: [A], threshold: 1 }))).toEqual({
      v: 1,
      kind: 'policy',
      owners: [A],
      threshold: 1,
    })
    expect(decodeRecord(policyRecord({ owners: [A, B], threshold: 2, version: 2, requiredSuites: ['x'] }))).toEqual({
      v: 1,
      kind: 'policy',
      owners: [A, B],
      threshold: 2,
      version: 2,
      requiredSuites: ['x'],
    })
  })
})
