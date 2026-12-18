import { describe, expect, it } from 'vitest'
import { sharedPolicyId } from '../../../deps.ts'
import { makePolicy, policyId } from './project.ts'

const A = 'keylog1:' + '1'.repeat(64)
const B = 'keylog1:' + '2'.repeat(64)

/**
 * The expected IDs come from `computePolicyId` of the node (apps/node, commit f4aaf44). The tool and the node
 * must compute the same ID, or the node refuses each request for a repository.
 */
describe('the ID of an ownership policy', () => {
  it('is the ID that the node computes for a policy with only owners and a threshold', () => {
    expect(policyId({ owners: [A], threshold: 1 })).toBe(
      'policy1:78ce9086279319f8765b237dc1f43b9f373c8020cddd91f0ca8a2cafa1d42ba9',
    )
  })

  it('is the ID that the node computes for a policy with a version and required suites', () => {
    const policy = { owners: [A, B], threshold: 2, version: 3, requiredSuites: ['ssh-mldsa44-ed25519'] }
    expect(policyId(policy)).toBe('policy1:237f9cc83050a8a88b0826e8ef6f1e35f9d0437bad2e4124b76295ce479b9d8e')
    expect(makePolicy(policy).id).toBe(policyId(policy))
  })

  it('leaves out an absent field: an empty list of suites is a different policy', () => {
    expect(policyId({ owners: [A], threshold: 1, requiredSuites: [] })).not.toBe(
      policyId({ owners: [A], threshold: 1 }),
    )
  })

  it('is the ID of the shared async rule of the protocol package, and it did not change when the rule moved', async () => {
    const C = 'keylog1:' + 'a'.repeat(64)
    const D = 'keylog1:' + 'b'.repeat(64)
    const E = 'keylog1:' + '0123456789abcdef'.repeat(4)
    // These IDs come from the tool before it used the shared rule (commit a0c86c1).
    const fixed: [Parameters<typeof policyId>[0], string][] = [
      [{ owners: [C], threshold: 1 }, 'policy1:73a8cc76bdfa8c3e7aae3cfe56a225388d7084326bd5172e97bdd1798ddd988b'],
      [{ owners: [C, D], threshold: 2 }, 'policy1:6199ee48dcd40ac042104526a6fbad0db18ef230310628195dc7851430624606'],
      [
        { owners: [D, C], threshold: 1, version: 3 },
        'policy1:9dadb1cfdb44217e7b3e80c240a12000db58207c98c70db9640eb3740a30640d',
      ],
      [
        { owners: [C, D, E], threshold: 2, requiredSuites: ['ssh-mldsa65-ed25519@xpscapes'] },
        'policy1:b839ad1cc572cbb02b1684b6ef101b2a544517eec9fec020ea6a579ce25d1d6f',
      ],
      [
        { owners: [E], threshold: 1, version: 1, requiredSuites: [] },
        'policy1:219c3012d10d2e19c046d0675b8913972e8d938b7853b01cbe09c0c7d02e415d',
      ],
    ]
    for (const [policy, id] of fixed) {
      expect(policyId(policy)).toBe(id)
      expect(await sharedPolicyId(policy)).toBe(id)
    }
  })
})
