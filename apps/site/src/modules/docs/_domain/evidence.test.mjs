import { test } from 'node:test'
import { equal, rejects } from 'node:assert/strict'
import { checkExample, introduction } from './evidence.ts'

test('the guide verifies the original Iris, detects changes and respects the reader checkpoint', async () => {
  equal(await checkExample('original'), 'unknown')
  equal(await checkExample('same'), 'same')
  equal(await checkExample('catalog'), 'different-selection')
  await rejects(checkExample('edit'), /digest/i)
  await rejects(checkExample('branch'), /another project or branch/i)
  await rejects(checkExample('rollback'), /rollback/i)
})

test('discovery needs both permissions and an in-person meeting, and respects the exclusion', async () => {
  for (const met of [true, false])
    for (const forward of [true, false])
      for (const back of [true, false])
        for (const exclude of [true, false])
          equal(await introduction({ met, forward, back, exclude }), met && forward && back && !exclude)
})
