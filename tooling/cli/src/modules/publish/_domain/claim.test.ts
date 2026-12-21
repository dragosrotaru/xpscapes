import { describe, expect, it } from 'vitest'
import { makePolicy, policyId } from '../../scape/_schemas/project.ts'
import { freshnessProblem } from './claim.ts'
import { decodeRecord } from '../../../deps.ts'
import { repoCreateBytes } from './request.ts'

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
  it('holds each field of the policy and no absent field', () => {
    const one = makePolicy({ owners: [A], threshold: 1 })
    expect((decodeRecord(repoCreateBytes(request(one))) as { policy: unknown }).policy).toEqual(one)
    const content = {
      owners: [A],
      threshold: 1,
      version: 2,
      chain: 'policy1:' + 'c'.repeat(64),
      requiredSuites: ['ssh-mldsa44-ed25519'],
      requireAttested: true,
      requireSourceTree: true,
      forbidGuardians: false,
    }
    const policy = makePolicy(content)
    expect(policy.id).toBe(policyId(content))
    expect((decodeRecord(repoCreateBytes(request(policy))) as { policy: unknown }).policy).toEqual(policy)
  })

  it('omits objectFormat for default or sha1 and includes objectFormat: sha256 when requested', () => {
    const one = makePolicy({ owners: [A], threshold: 1 })
    const defaultRec = decodeRecord(repoCreateBytes(request(one))) as Record<string, unknown>
    expect(Object.hasOwn(defaultRec, 'objectFormat')).toBe(false)

    const sha1Rec = decodeRecord(repoCreateBytes({ ...request(one), objectFormat: 'sha1' })) as Record<string, unknown>
    expect(Object.hasOwn(sha1Rec, 'objectFormat')).toBe(false)

    const sha256Rec = decodeRecord(repoCreateBytes({ ...request(one), objectFormat: 'sha256' })) as Record<
      string,
      unknown
    >
    expect(sha256Rec.objectFormat).toBe('sha256')
  })
})
