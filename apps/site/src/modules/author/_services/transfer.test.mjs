import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { deepEqual, equal, notDeepEqual, throws } from 'node:assert/strict'
import { answer, readScore, writeScore } from '../_domain/score.ts'
import { fromLink } from './transfer.ts'

const { story, guided } = readScore(
  readFileSync(new URL('../../../../examples/mirage/content/story.pal', import.meta.url), 'utf8'),
)
test('the memory changes two melodies, survives Pal and a link, and cannot become code', () => {
  equal(guided, true)
  const memory = 'The "song" </script> & #1 (x)'
  const next = answer(story, memory)
  deepEqual(next, answer(story, memory))
  deepEqual(next.scenes.slice(0, 2), story.scenes.slice(0, 2))
  for (const index of [2, 3]) {
    equal(next.scenes[index].line.includes(memory), true)
    notDeepEqual(next.scenes[index].melody, story.scenes[index].melody)
  }
  deepEqual(readScore(writeScore(next, 2, true)), { story: next, index: 2, guided: true })
  const link = '#story=' + encodeURIComponent(JSON.stringify(next))
  deepEqual(fromLink(link + '&memory=1'), { story: next, guided: true })
  deepEqual(fromLink(link), { story: next, guided: false })
  throws(() => fromLink('#story=%E0'))
  throws(() => fromLink('#story=' + encodeURIComponent(JSON.stringify({ ...next, src: 'untrusted' }))))
  throws(() => answer(story, ' '))
})
