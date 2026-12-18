import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep, stmt } from '../../../deps.testing.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { policyId } from '../../scape/_schemas/project.ts'
import { logToJson } from '../_schemas/keylog.ts'
import {
  checkpointDisagrees,
  branchLogsFile,
  checkpointAgrees,
  checkpointFile,
  followFile,
  readBranchLogs,
  readCheckpoint,
  readFollow,
  resetCheckpoint,
  writeBranchLogs,
  writeCheckpoint,
  writeFollow,
  type Checkpoint,
} from './home.ts'

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

const P = WORLD_PROJECT
const B = WORLD_BRANCH
const accepted = (sequence: number, policy: string, rotation: string | null, id = stmt('release-' + sequence)) => ({
  id,
  sequence,
  manifest: 'sha256:' + 'b'.repeat(64),
  updatedAt: '2027-01-02T03:04:05.000Z',
  policy,
  rotation,
})

const point = (policy: string, rotation: string | null): Checkpoint => ({
  ...accepted(5, policy, rotation),
  project: P,
  branch: B,
})

describe('the checkpoint (policy-change.md, The checkpoint of a reader)', () => {
  it('has 8 fields: rotation is a statement ID or null, and it is required', () => {
    const one = 'policy1:' + '1'.repeat(64)
    writeCheckpoint(t.env.home, P, B, accepted(3, one, stmt('X')))
    const file = checkpointFile(t.env.home, P, B)
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual([
      'id',
      'sequence',
      'manifest',
      'updatedAt',
      'project',
      'branch',
      'policy',
      'rotation',
    ])
    expect(readCheckpoint(t.env.home, P, B)).toEqual({ ...accepted(3, one, stmt('X')), project: P, branch: B })
    const whole = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    for (const rotation of [undefined, '', 'stmt1:x', 7, 'policy1:' + '1'.repeat(64)]) {
      writeFileSync(file, JSON.stringify({ ...whole, rotation }))
      expect(() => readCheckpoint(t.env.home, P, B), String(rotation)).toThrow(
        rotation === undefined ? 'The field rotation is missing.' : 'rotation',
      )
    }
    writeFileSync(file, JSON.stringify({ ...whole, rotation: null, more: 1 }))
    expect(() => readCheckpoint(t.env.home, P, B)).toThrow('The field more is not known.')
  })

  it('agrees with the changes of owners: the first policy under null, the next policy of the change else', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 4 })
    const next = policyId(X.record.next)
    const home = t.env.home
    const text = checkpointDisagrees(checkpointFile(home, P, B))
    await checkpointAgrees(home, undefined, first, [])
    await checkpointAgrees(home, point(first.id, null), first, [])
    await expect(checkpointAgrees(home, point(next, null), first, [])).rejects.toThrow(text)
    // S7: a damaged private file. The text names the file, and verify --reset does not apply to it.
    expect(text).toBe(
      `The checkpoint ${checkpointFile(home, P, B)} does not agree with the changes of owners. Move it away, ` +
        'then run xpscapes verify --accept on the last release that you trust.',
    )
    await checkpointAgrees(home, point(next, X.id), first, [X.bytes])
    await expect(checkpointAgrees(home, point(first.id, X.id), first, [X.bytes])).rejects.toThrow(text)
    // The reader does not hold X: the walk answers that the change is not on the chain that it holds.
    await checkpointAgrees(home, point(first.id, X.id), first, [])
    // A change with the ID of the checkpoint for another branch is not the change of this checkpoint.
    await checkpointAgrees(home, { ...point(first.id, X.id), branch: 'dev' }, first, [X.bytes])
  })

  it('moves forward with writeCheckpoint, and back only with resetCheckpoint', () => {
    const one = 'policy1:' + '1'.repeat(64)
    const two = 'policy1:' + '2'.repeat(64)
    expect(() => resetCheckpoint(t.env.home, P, B, accepted(1, one, null))).toThrow('nothing to go back from')
    writeCheckpoint(t.env.home, P, B, accepted(13, two, stmt('X')))
    expect(() => writeCheckpoint(t.env.home, P, B, accepted(12, one, null))).toThrow('older')
    // Another policy at a later release is the walk's matter, not the writer's.
    writeCheckpoint(t.env.home, P, B, accepted(14, one, null))
    expect(() => resetCheckpoint(t.env.home, P, B, accepted(14, one, null))).toThrow('not older')
    expect(() => resetCheckpoint(t.env.home, P, B, accepted(15, one, null))).toThrow('not older')
    resetCheckpoint(t.env.home, P, B, accepted(12, one, null))
    expect(readCheckpoint(t.env.home, P, B)).toMatchObject({ sequence: 12, policy: one, rotation: null })
    resetCheckpoint(t.env.home, P, B, null)
    expect(existsSync(checkpointFile(t.env.home, P, B))).toBe(false)
    expect(readCheckpoint(t.env.home, P, B)).toBeUndefined()
  })
})

describe('follow.json', () => {
  it('is [] with no file, holds exactly { follow }, and takes at most 16 sorted statement IDs', () => {
    expect(readFollow(t.env.home, P, B)).toEqual([])
    const ids = [stmt('Y'), stmt('X')].toSorted()
    writeFollow(t.env.home, P, B, ids)
    expect(JSON.parse(readFileSync(followFile(t.env.home, P, B), 'utf8'))).toEqual({ follow: ids })
    expect(readFollow(t.env.home, P, B)).toEqual(ids)
    const text = 'The list follow is not valid. It holds at most 16 statement IDs, sorted.'
    expect(() => writeFollow(t.env.home, P, B, ids.toReversed())).toThrow(text)
    expect(() => writeFollow(t.env.home, P, B, [ids[0]!, ids[0]!])).toThrow(text)
    const many = Array.from({ length: 17 }, (_, i) => stmt('id ' + i)).toSorted()
    expect(() => writeFollow(t.env.home, P, B, many)).toThrow(text)
    writeFollow(t.env.home, P, B, many.slice(0, 16))
    const file = followFile(t.env.home, P, B)
    for (const bad of [{ follow: ['stmt1:x'] }, { follow: ids, more: [] }, { follow: 'x' }, []]) {
      writeFileSync(file, JSON.stringify(bad))
      expect(() => readFollow(t.env.home, P, B), JSON.stringify(bad)).toThrow('The follow file')
    }
  })
})

describe('logs.json', () => {
  it('reads and writes the verified logs of a branch, one for each person, at most 64', async () => {
    expect(await readBranchLogs(t.env.home, P, B)).toEqual([])
    const A = await Person.make('A')
    const C = await Person.make('C')
    writeBranchLogs(t.env.home, P, B, [A.snap(), C.snap()])
    const file = branchLogsFile(t.env.home, P, B)
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual(['logs'])
    expect((await readBranchLogs(t.env.home, P, B)).map((item) => item.state.person)).toEqual([A.id, C.id])
    expect(() => writeBranchLogs(t.env.home, P, B, Array(65).fill(A.snap()))).toThrow(
      'The list logs holds more than 64 key logs.',
    )
    writeFileSync(file, JSON.stringify({ logs: [logToJson(A.snap()), logToJson(A.snap())] }))
    await expect(readBranchLogs(t.env.home, P, B)).rejects.toThrow('holds two key logs of')
    writeFileSync(file, JSON.stringify({ logs: [[{ ...logToJson(A.snap())[0], signatures: [] }]] }))
    await expect(readBranchLogs(t.env.home, P, B)).rejects.toThrow('is not valid at entry 0')
    writeFileSync(file, JSON.stringify({ logs: [], more: 1 }))
    await expect(readBranchLogs(t.env.home, P, B)).rejects.toThrow('The field more is not known.')
  })
})
