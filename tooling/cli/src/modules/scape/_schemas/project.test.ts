import { describe, expect, it } from 'vitest'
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
})
