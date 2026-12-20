import { describe, expect, it } from 'vitest'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep, stmt } from '../../../deps.testing.ts'
import { CHECKPOINT_GRANT } from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { FOLLOW_FORM, followFromJson, plainTrustFromJson, trustFromJson, trustToJson } from './proof.ts'

describe('the trust file of the tool: the one form of scape-core', () => {
  it('writes and reads project, branch, the first policy, logs, changes, follow and a checkpoint with rotation', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0 })
    const checkpoint = { id: stmt('release-0'), sequence: 0, rotation: X.id, segment: null }
    const json = trustToJson({
      project: WORLD_PROJECT,
      branch: WORLD_BRANCH,
      policy: first,
      logs: [A.snap(), C.snap()],
      changes: [X.bytes],
      follow: [X.id],
      root: null,
      heads: [],
      checkpoint,
    })
    expect(Object.keys(json)).toEqual([
      'project',
      'branch',
      'policy',
      'logs',
      'changes',
      'follow',
      'root',
      'heads',
      'checkpoint',
    ])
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
    const base = {
      project: WORLD_PROJECT,
      branch: WORLD_BRANCH,
      policy: first,
      logs: [],
      changes: [],
      follow: [],
      root: null,
      heads: [] as [],
    }
    await expect(
      trustFromJson(JSON.stringify({ ...base, policy: { ...first, version: 2, chain: first.id } })),
    ).rejects.toThrow('The trust file must hold the first policy of the project.')
    const { changes: _c, follow: _f, ...old } = base
    const fields =
      'The trust file must have the fields project, branch, policy, logs, changes, follow, root and heads. It can have checkpoint.'
    await expect(trustFromJson(JSON.stringify(old))).rejects.toThrow(fields)
    // A trust file made before this change has no root and no heads: it does not open.
    const { root: _r, heads: _h, ...before } = base
    await expect(trustFromJson(JSON.stringify(before))).rejects.toThrow(fields)
    // A checkpoint made before this change has no segment.
    await expect(
      trustFromJson(JSON.stringify({ ...base, checkpoint: { id: stmt('r'), sequence: 0, rotation: null } })),
    ).rejects.toThrow('Invalid checkpoint.')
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

  it('reads a scoped trust file with trustFromJson and refuses it with plainTrustFromJson', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    const root = { project: 'xpscapes', branch: 'root', chain: first.id }
    const checkpoint = { id: stmt('r'), sequence: 0, rotation: null, segment: stmt('grant') }
    const text = JSON.stringify({
      project: 'software:xp-cli',
      branch: WORLD_BRANCH,
      policy: first,
      logs: [],
      changes: [],
      follow: [],
      root,
      heads: [],
      checkpoint,
    })
    const scoped = await trustFromJson(text)
    expect(scoped.root).toEqual(root)
    expect(scoped.checkpoint).toEqual(checkpoint)
    const refused = await plainTrustFromJson(text).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(Failure)
    expect((refused as Failure).message).toBe(CHECKPOINT_GRANT)
  })
})
