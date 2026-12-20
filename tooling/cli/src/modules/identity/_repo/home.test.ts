import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep, stmt } from '../../../deps.testing.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { Failure } from '../../shared/_domain/failure.ts'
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
  replaceBranchLogs,
  resetCheckpoint,
  writeBranchLogs,
  walkCheckpoint,
  writeCheckpoint,
  writeFollow,
  type Checkpoint,
} from './home.ts'

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

/** The folder of an ID that is not safe, from the hash of Node. */
const hashed = (id: string) => 'sha256-' + createHash('sha256').update(id, 'utf8').digest('hex')
const P = WORLD_PROJECT
const B = WORLD_BRANCH
const accepted = (
  sequence: number,
  policy: string,
  rotation: string | null,
  id = stmt('release-' + sequence),
  segment: string | null = null,
) => ({
  id,
  sequence,
  manifest: 'sha256:' + 'b'.repeat(64),
  updatedAt: '2027-01-02T03:04:05.000Z',
  policy,
  rotation,
  segment,
})

const point = (policy: string, rotation: string | null): Checkpoint => ({
  ...accepted(5, policy, rotation),
  project: P,
  branch: B,
})

describe('the checkpoint (policy-change.md, The checkpoint of a reader)', () => {
  it('has 9 fields: rotation and segment are each a statement ID or null, and each is required', () => {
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
      'segment',
    ])
    expect(readCheckpoint(t.env.home, P, B)).toEqual({ ...accepted(3, one, stmt('X')), project: P, branch: B })
    const whole = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    for (const rotation of [undefined, '', 'stmt1:x', 7, 'policy1:' + '1'.repeat(64)]) {
      writeFileSync(file, JSON.stringify({ ...whole, rotation }))
      expect(() => readCheckpoint(t.env.home, P, B), String(rotation)).toThrow(
        rotation === undefined
          ? `The file ${file} has a field that this program does not know, or lacks one.`
          : 'rotation',
      )
    }
    writeFileSync(file, JSON.stringify({ ...whole, rotation: null, more: 1 }))
    expect(() => readCheckpoint(t.env.home, P, B)).toThrow(
      `The file ${file} has a field that this program does not know, or lacks one.`,
    )
    // A checkpoint made before this change has 8 fields: it does not open.
    const { segment: _segment, ...before } = whole
    writeFileSync(file, JSON.stringify(before))
    expect(() => readCheckpoint(t.env.home, P, B)).toThrow(
      `The file ${file} has a field that this program does not know, or lacks one.`,
    )
    for (const segment of ['', 'stmt1:x', 7, 'policy1:' + '1'.repeat(64)]) {
      writeFileSync(file, JSON.stringify({ ...whole, segment }))
      expect(() => readCheckpoint(t.env.home, P, B), String(segment)).toThrow('segment')
    }
    writeFileSync(file, JSON.stringify({ ...whole, segment: stmt('grant') }))
    expect(readCheckpoint(t.env.home, P, B)).toMatchObject({ segment: stmt('grant') })
  })

  it('gives the plain walk only a checkpoint with no segment, and stops at a checkpoint of a scope', () => {
    const one = 'policy1:' + '1'.repeat(64)
    expect(walkCheckpoint(undefined)).toBeUndefined()
    expect(walkCheckpoint(point(one, stmt('X')))).toEqual({
      id: stmt('release-5'),
      sequence: 5,
      rotation: stmt('X'),
      segment: null,
    })
    const scoped = { ...point(one, null), segment: stmt('grant') }
    let refused: unknown
    try {
      walkCheckpoint(scoped)
    } catch (error) {
      refused = error
    }
    expect(refused).toBeInstanceOf(Failure)
    expect((refused as Failure).message).toBe(
      'A checkpoint under a grant cannot become one without a grant, or the other way.',
    )
  })

  it('names each folder with the one rule of every app, and does not read a folder of the rule before', () => {
    const releases = join(t.env.home, 'releases')
    expect(checkpointFile(t.env.home, 'software:xp-cli', 'release/2')).toBe(
      join(releases, 'software%3Axp-cli', 'release%2F2', 'checkpoint.json'),
    )
    expect(checkpointFile(t.env.home, 'my scape', 'Main')).toBe(
      join(releases, hashed('my scape'), hashed('Main'), 'checkpoint.json'),
    )
    expect(checkpointFile(t.env.home, 'x.', 'con')).toBe(join(releases, hashed('x.'), hashed('con'), 'checkpoint.json'))
    // The rule before named 'my scape' as 'my%20scape': that folder is not read again.
    const one = 'policy1:' + '1'.repeat(64)
    const old = join(releases, 'my%20scape', 'main')
    mkdirSync(old, { recursive: true })
    writeFileSync(
      join(old, 'checkpoint.json'),
      JSON.stringify({ ...accepted(3, one, null), project: 'my scape', branch: 'main' }),
    )
    expect(readCheckpoint(t.env.home, 'my scape', 'main')).toBeUndefined()
    writeCheckpoint(t.env.home, 'my scape', 'main', accepted(3, one, null))
    expect(readCheckpoint(t.env.home, 'my scape', 'main')).toMatchObject({ sequence: 3, project: 'my scape' })
  })

  it('moves only by the one guard: no move between a segment and none, no move back to the first policy', () => {
    const one = 'policy1:' + '1'.repeat(64)
    writeCheckpoint(t.env.home, P, B, accepted(3, one, null))
    expect(() => writeCheckpoint(t.env.home, P, B, accepted(4, one, null, stmt('r4'), stmt('grant')))).toThrow(
      'A checkpoint under a grant cannot become one without a grant, or the other way.',
    )
    expect(() => writeCheckpoint(t.env.home, P, B, accepted(3, one, null, stmt('other')))).toThrow(
      'You accepted another release 3 of this branch already. Two releases with one number are a conflict: ask the owners.',
    )
    expect(() => writeCheckpoint(t.env.home, P, B, accepted(3, one, stmt('X')))).toThrow('a conflict')
    // The same checkpoint again keeps the file.
    writeCheckpoint(t.env.home, P, B, accepted(3, one, null))
    writeCheckpoint(t.env.home, P, B, accepted(4, one, stmt('X')))
    expect(() => writeCheckpoint(t.env.home, P, B, accepted(5, one, null))).toThrow(
      'You accepted a release under a change of owners. A release under the first policy cannot replace it.',
    )
    expect(readCheckpoint(t.env.home, P, B)).toMatchObject({ sequence: 4, rotation: stmt('X'), segment: null })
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
    // A damaged private file. The text names the file, and verify --reset does not apply to it.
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
    // A move back to the first policy is refused; another policy under a change is the walk's matter.
    expect(() => writeCheckpoint(t.env.home, P, B, accepted(14, one, null))).toThrow('first policy cannot replace')
    writeCheckpoint(t.env.home, P, B, accepted(14, one, stmt('Y')))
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

  it('replaces a log only in the folders of the one rule, never in a folder of the rule before', async () => {
    const A = await Person.make('A')
    const before = A.snap()
    writeBranchLogs(t.env.home, 'my scape', 'main', [before])
    const releases = join(t.env.home, 'releases')
    // The rule before named 'my scape' as 'my%20scape', and 'Main' as 'Main'.
    const oldFiles = [join(releases, 'my%20scape', 'main', 'logs.json'), join(releases, 'x', 'Main', 'logs.json')]
    for (const old of oldFiles) {
      mkdirSync(join(old, '..'), { recursive: true })
      writeFileSync(old, readFileSync(branchLogsFile(t.env.home, 'my scape', 'main')))
    }
    const oldTexts = oldFiles.map((old) => readFileSync(old, 'utf8'))
    await A.append()
    expect(await replaceBranchLogs(t.env.home, A.id, A.snap())).toBe(1)
    expect((await readBranchLogs(t.env.home, 'my scape', 'main'))[0]!.log).toEqual(A.snap())
    expect(oldFiles.map((old) => readFileSync(old, 'utf8'))).toEqual(oldTexts)
  })
})
