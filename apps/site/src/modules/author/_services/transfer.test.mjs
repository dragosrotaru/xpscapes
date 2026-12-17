import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { deepEqual, equal, throws } from 'node:assert/strict'
import { readScore, writeScore } from '../_domain/score.ts'
import { fromLink } from './transfer.ts'

const { story, guided } = readScore(
  readFileSync(new URL('../../../../examples/mirage/content/story.pal', import.meta.url), 'utf8'),
)
test('guided and independent stories round trip through Pal and links without executing text', () => {
  equal(guided, true)
  const next = structuredClone(story)
  next.scenes[2].line = 'The "song" </script> & #1 (x)'
  deepEqual(readScore(writeScore(next, 2, true).replace('"guided"', '"memory"')), {
    story: next,
    index: 2,
    guided: true,
  })
  deepEqual(readScore(writeScore(next, 2, true)), { story: next, index: 2, guided: true })
  const link = '#story=' + encodeURIComponent(JSON.stringify(next))
  deepEqual(fromLink(link + '&memory=1'), { story: next, guided: true })
  deepEqual(fromLink(link), { story: next, guided: false })
  throws(() => fromLink('#story=%E0'))
  throws(() => fromLink('#story=' + encodeURIComponent(JSON.stringify({ ...next, src: 'untrusted' }))))
  deepEqual(fromLink(link + '&guided=1'), { story: next, guided: true })
})
