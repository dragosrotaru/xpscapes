import { describe, expect, it } from 'vitest'
import { decodeRecord } from '@xpscapes/protocol/record'
import { policyId, readOwnerPolicy } from '@xpscapes/protocol/policy'
import { encodeRepoCreateRecord } from './publish.ts'

const ownerA = 'keylog1:' + 'a'.repeat(64)
const headB = 'keylog1:' + 'b'.repeat(64)

describe('encodeRepoCreateRecord', () => {
  it('preserves headSigners when present and omits it when absent', async () => {
    const withHeadsContent = {
      owners: [ownerA],
      threshold: 1,
      headSigners: { owners: [headB], threshold: 1 },
    }
    const withoutHeadsContent = {
      owners: [ownerA],
      threshold: 1,
    }
    const withHeads = await readOwnerPolicy({ ...withHeadsContent, id: await policyId(withHeadsContent) })
    const withoutHeads = await readOwnerPolicy({ ...withoutHeadsContent, id: await policyId(withoutHeadsContent) })
    expect(withHeads.id).not.toBe(withoutHeads.id)

    const encodedWith = encodeRepoCreateRecord({
      node: 'https://node.example.com',
      issued: '2026-12-19T00:00:00Z',
      name: 'demo',
      owner: ownerA,
      branch: 'main',
      project: 'project1:' + '1'.repeat(32),
      releaseBranch: 'main',
      policy: withHeads,
    })
    const decodedWith = decodeRecord(encodedWith) as { policy: Record<string, unknown> }
    expect(decodedWith.policy.headSigners).toEqual({ owners: [headB], threshold: 1 })
    expect(await policyId(decodedWith.policy as never)).toBe(withHeads.id)

    const encodedWithout = encodeRepoCreateRecord({
      node: 'https://node.example.com',
      issued: '2026-12-19T00:00:00Z',
      name: 'demo',
      owner: ownerA,
      branch: 'main',
      project: 'project1:' + '1'.repeat(32),
      releaseBranch: 'main',
      policy: withoutHeads,
    })
    const decodedWithout = decodeRecord(encodedWithout) as { policy: Record<string, unknown> }
    expect('headSigners' in decodedWithout.policy).toBe(false)
    expect(await policyId(decodedWithout.policy as never)).toBe(withoutHeads.id)
  })
})
