/**
 * The one form of a checkpoint at the two plain readers: `followPolicy` and `verifyRelease` use `checkpointForm`.
 * Each reader refuses a checkpoint of a wrong form with its own text of today, and a checkpoint that is null means
 * the same as no checkpoint.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyRelease } from './release.ts'
import { checkpointForm, followPolicy } from './rotation.ts'
import { BRANCH, firstPolicy, firstStep, logsOf, Person, PROJECT, stmt } from './rotation.testing.ts'

const TEXT = 'The checkpoint of the reader is not valid.'
const good = { id: stmt('r1'), sequence: 1, rotation: null, segment: null }
const { segment: _segment, ...noSegment } = good
const { sequence: _sequence, ...noSequence } = good

/** Each value of a wrong form, with what is wrong. */
const wrong: [string, unknown][] = [
  ['a segment that is a statement ID', { ...good, segment: stmt('grant') }],
  ['a segment that is an empty text', { ...good, segment: '' }],
  ['a segment that is a number', { ...good, segment: 0 }],
  ['a segment that is undefined', { ...good, segment: undefined }],
  ['a segment that is false', { ...good, segment: false }],
  ['no key segment', noSegment],
  ['no key sequence', noSequence],
  ['one more key', { ...good, extra: null }],
  ['one more key in place of segment', { ...noSegment, extra: null }],
  ['an id that is no statement ID', { ...good, id: 'release-1' }],
  ['an id in upper case', { ...good, id: good.id.toUpperCase().replace('STMT1', 'stmt1') }],
  ['a sequence below 0', { ...good, sequence: -1 }],
  ['a sequence that is no whole number', { ...good, sequence: 1.5 }],
  ['a sequence that is no safe integer', { ...good, sequence: 2 ** 53 }],
  ['a sequence that is a text', { ...good, sequence: '1' }],
  ['a rotation that is no statement ID', { ...good, rotation: 'stmt1:short' }],
  ['a rotation that is a number', { ...good, rotation: 7 }],
  ['a rotation that is undefined', { ...good, rotation: undefined }],
  ['a list', [good.id, 1, null, null]],
  ['a text', 'checkpoint'],
  // A segment that only the prototype gives is no key of the checkpoint.
  ['a segment of the prototype', Object.assign(Object.create({ segment: null }), { ...noSegment, extra: null })],
]

async function world() {
  const A = await Person.make('A')
  const first = await firstPolicy([A], 1)
  return { first, logs: await logsOf(A) }
}

const walk = (w: Awaited<ReturnType<typeof world>>, point: { checkpoint?: unknown }) =>
  followPolicy({
    first: w.first,
    records: [],
    logs: w.logs,
    project: PROJECT,
    branch: BRANCH,
    follow: [],
    ...(point as object),
  })

const release = (w: Awaited<ReturnType<typeof world>>, point: { checkpoint?: unknown }) =>
  verifyRelease(new TextEncoder().encode('not a release'), [], {
    logs: w.logs,
    steps: [firstStep(w.first)],
    ...(point as object),
  })

describe('the one form of a checkpoint at the plain readers', () => {
  it('takes exactly id, sequence, rotation and segment null', () => {
    expect(checkpointForm(good)).toBe(true)
    expect(checkpointForm({ ...good, rotation: stmt('change'), sequence: 0 })).toBe(true)
    expect(checkpointForm({ ...good, sequence: Number.MAX_SAFE_INTEGER })).toBe(true)
    for (const [what, value] of wrong) expect(checkpointForm(value), what).toBe(false)
  })

  it('gives each wrong form the text of today at followPolicy and at verifyRelease', async () => {
    const w = await world()
    for (const [what, checkpoint] of wrong) {
      expect(await walk(w, { checkpoint }), what).toMatchObject({ status: 'invalid', reason: TEXT })
      expect(await release(w, { checkpoint }), what).toMatchObject({
        status: 'invalid',
        reason: TEXT,
        freshness: 'unknown',
      })
    }
  })

  it('takes a good checkpoint at both readers: the answer is no longer about its form', async () => {
    const w = await world()
    expect(await walk(w, { checkpoint: good })).toMatchObject({ status: 'valid' })
    expect((await release(w, { checkpoint: good })).reason).not.toBe(TEXT)
  })

  it('reads a checkpoint that is null as no checkpoint, at both readers', async () => {
    const w = await world()
    expect(await walk(w, { checkpoint: null })).toEqual(await walk(w, {}))
    const none = await release(w, {})
    expect(none.reason).not.toBe(TEXT)
    expect(await release(w, { checkpoint: null })).toEqual(none)
    expect(await release(w, { checkpoint: undefined })).toEqual(none)
  })

  it('has the same refused cases for both readers in the two vector files', () => {
    const vectors = join(import.meta.dirname, '../../../../test-vectors')
    const releases = JSON.parse(readFileSync(join(vectors, 'release-policy-v1.json'), 'utf8')) as {
      policyVersions: { name: string; checkpoint?: unknown; reason: string }[]
    }
    const walks = JSON.parse(readFileSync(join(vectors, 'policy-rotation-v1.json'), 'utf8')) as {
      cases: { name: string; input: { checkpoint?: unknown }; followPolicy: { reason?: string } }[]
    }
    const prefix = 'a checkpoint of a wrong form: '
    const inReleases = releases.policyVersions
      .filter((c) => c.name.startsWith(prefix))
      .map((c) => c.name.slice(prefix.length).replace(/ \(row 1\)$/, ''))
    const inWalks = walks.cases.filter((c) => c.name.startsWith(prefix)).map((c) => c.name.slice(prefix.length))
    expect(inReleases).toEqual(inWalks)
    for (const what of [
      'a segment that is a statement ID',
      'no key segment',
      'a missing key sequence',
      'one more key',
      'an id that is no statement ID',
      'a sequence below 0',
      'a sequence that is no whole number',
      'a rotation that is no statement ID',
    ])
      expect(inWalks, what).toContain(what)
    for (const item of walks.cases.filter((c) => c.name.startsWith(prefix))) expect(item.followPolicy.reason).toBe(TEXT)
    // Each file has a case with an explicit null and a case with no field.
    expect(releases.policyVersions.some((c) => 'checkpoint' in c && c.checkpoint === null)).toBe(true)
    expect(releases.policyVersions.some((c) => !('checkpoint' in c))).toBe(true)
    expect(walks.cases.some((c) => 'checkpoint' in c.input && c.input.checkpoint === null)).toBe(true)
    expect(walks.cases.some((c) => !('checkpoint' in c.input))).toBe(true)
  })
})
