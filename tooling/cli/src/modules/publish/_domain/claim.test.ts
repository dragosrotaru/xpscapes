import { describe, expect, it } from 'vitest'
import { makePolicy, policyId } from '../../scape/_schemas/project.ts'
import { freshnessProblem } from './claim.ts'
import { nodePolicyProblem, repoCreateBytes } from './request.ts'

const A = 'keylog1:' + 'a'.repeat(64)

describe('the freshness of a release before it goes to a node', () => {
  it('takes same, next and resolved after a checkpoint', () => {
    for (const freshness of ['same', 'next', 'resolved'] as const)
      expect(freshnessProblem(freshness, true), freshness).toBeUndefined()
  })

  it('refuses a release that skips releases or follows another release, with a plain sentence', () => {
    expect(freshnessProblem('jump', true)).toBe(
      'The release is not the next one after your last published release (freshness: jump). ' +
        'The release is not the next one after the release that you accepted: it skips releases.',
    )
    expect(freshnessProblem('fork', true)).toContain('it follows another release.')
    for (const freshness of ['unknown', 'rollback', 'conflict'] as const)
      expect(freshnessProblem(freshness, true), freshness).toContain('not the next one after your last published')
  })

  it('takes only unknown with no checkpoint', () => {
    expect(freshnessProblem('unknown', false)).toBeUndefined()
    expect(freshnessProblem('resolved', false)).toBe('The release check gives the freshness resolved.')
  })
})

const request = (policy: ReturnType<typeof makePolicy>) => ({
  node: 'https://node.example',
  issued: '2026-12-17T00:00:00.000Z',
  name: 'tide',
  owner: A,
  branch: 'main',
  project: 'project1:x',
  releaseBranch: 'main',
  policy,
})

describe('the policy in a request for a repository', () => {
  it('takes a policy of today', () => {
    const policy = makePolicy({ owners: [A], threshold: 1 })
    expect(nodePolicyProblem(policy)).toBeUndefined()
    expect(repoCreateBytes(request(policy)).byteLength).toBeGreaterThan(0)
  })

  it('refuses a policy with a field that a node does not read, and never drops the field', () => {
    const content = {
      owners: [A],
      threshold: 1,
      version: 2,
      chain: 'policy1:' + 'c'.repeat(64),
      forbidGuardians: false,
    }
    const policy = makePolicy(content)
    expect(policy.id).toBe(policyId(content))
    expect(nodePolicyProblem(policy)).toBe(
      'A node does not take an ownership policy with the field chain, forbidGuardians yet. ' +
        'This version of the tool cannot publish under this policy.',
    )
    expect(() => repoCreateBytes(request(policy))).toThrow('A node does not take an ownership policy')
  })
})
