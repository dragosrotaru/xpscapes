import { test } from 'node:test'
import { equal, notEqual, deepEqual, rejects } from 'node:assert/strict'
import { readIdeas } from '../../../../../../packages/scape-core/src/modules/package/_domain/ideas.ts'
import { unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { writtenReply, origin, response, poem } from './writing.ts'

test('a piece of writing and its public ideas can travel together without any player-specific entries', async () => {
  const original = await writtenReply(response, poem)
  const revision = await writtenReply(response, 'A different page')
  const newIdea = await writtenReply('Another thought', poem)
  equal(original.idea, revision.idea)
  notEqual(original.id, revision.id)
  notEqual(original.idea, newIdea.idea)
  notEqual(original.id, newIdea.id)
  const { book, files } = await unpack(original.data, original.id)
  equal(book, poem)
  equal(files.size, 3)
  const [a, b] = await readIdeas(files)
  equal(a.text, origin)
  equal(b.text, response)
  deepEqual(b.parents, [a.id])
  equal(b.id, original.idea)
  await rejects(writtenReply('', poem))
  await rejects(writtenReply(response, ' '))
})
