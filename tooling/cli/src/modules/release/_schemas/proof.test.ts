import { describe, expect, it } from 'vitest'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep, stmt } from '../../../deps.testing.ts'
import { FOLLOW_FORM, followFromJson, trustFromJson, trustToJson } from './proof.ts'

describe('the trust file of the tool: the one form of scape-core (1.5)', () => {
  it('writes and reads project, branch, the first policy, logs, changes, follow and a checkpoint with rotation', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    const checkpoint = { id: stmt('release-0'), sequence: 0, rotation: X.id }
    const json = trustToJson({
      project: WORLD_PROJECT,
      branch: WORLD_BRANCH,
      policy: first,
      logs: [A.snap(), C.snap()],
      changes: [X.bytes],
      follow: [X.id],
      checkpoint,
    })
    expect(Object.keys(json)).toEqual(['project', 'branch', 'policy', 'logs', 'changes', 'follow', 'checkpoint'])
    const trust = await trustFromJson(JSON.stringify(json))
    expect(trust).toMatchObject({ project: WORLD_PROJECT, branch: WORLD_BRANCH, policy: first, follow: [X.id] })
    expect(trust.checkpoint).toEqual(checkpoint)
    expect(trust.changes).toEqual([X.bytes])
    expect([...trust.keylogs.keys()]).toEqual([A.id, C.id])
    expect(trustToJson(trust)).toEqual(json)
  })

  it('refuses a later policy, the old form with no changes and follow, and a checkpoint with no rotation', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    const base = { project: WORLD_PROJECT, branch: WORLD_BRANCH, policy: first, logs: [], changes: [], follow: [] }
    await expect(
      trustFromJson(JSON.stringify({ ...base, policy: { ...first, version: 2, chain: first.id } })),
    ).rejects.toThrow('The trust file must hold the first policy of the project.')
    const { changes: _c, follow: _f, ...old } = base
    await expect(trustFromJson(JSON.stringify(old))).rejects.toThrow(
      'The trust file must have the fields project, branch, policy, logs, changes and follow. It can have checkpoint.',
    )
    await expect(
      trustFromJson(JSON.stringify({ ...base, checkpoint: { id: stmt('r'), sequence: 0 } })),
    ).rejects.toThrow('Invalid checkpoint.')
    expect(() => trustToJson({ ...base, follow: [stmt('b'), stmt('a')].toSorted().toReversed() })).toThrow(FOLLOW_FORM)
  })

  it('reads the list follow of follow.json with the text of the trust field', () => {
    const ids = [stmt('a'), stmt('b')].toSorted()
    expect(followFromJson(ids)).toEqual(ids)
    expect(followFromJson([])).toEqual([])
    for (const bad of [ids.toReversed(), [ids[0], ids[0]], ['stmt1:x'], 'x', Array(17).fill(ids[0])])
      expect(() => followFromJson(bad), JSON.stringify(bad)).toThrow(FOLLOW_FORM)
    expect(FOLLOW_FORM).toBe('The list follow is not valid. It holds at most 16 statement IDs, sorted.')
  })
})
