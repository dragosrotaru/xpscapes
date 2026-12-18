import { deepEqual, equal, ok } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { treeId, TreeFault } from '../../../../../../packages/protocol/src/modules/release/_domain/tree.ts'
import { ArchiveFault } from '../_domain/tar-fault.ts'
import { archiveEntries } from './git-archive.ts'

const vectors = new URL('../../../../../../packages/protocol/test-vectors/tree1-v1.json', import.meta.url)
const { tar } = JSON.parse(readFileSync(vectors, 'utf8'))
ok(tar.length > 0)

// The public examples omit trailing zero blocks. Supply those blocks on
// demand so the size-limit test never needs a multi-gigabyte allocation.
function example({ length, base64 }) {
  const head = Buffer.from(base64, 'base64')
  ok(Number.isSafeInteger(length) && length >= head.length)
  return {
    size: length,
    stream() {
      let left = length - head.length
      const zeros = new Uint8Array(Math.min(1024 * 1024, left))
      return new ReadableStream({
        start(controller) {
          if (head.length) controller.enqueue(head)
        },
        pull(controller) {
          if (!left) return controller.close()
          const count = Math.min(left, zeros.length)
          controller.enqueue(zeros.subarray(0, count))
          left -= count
        },
      })
    },
  }
}

for (const { name, tar: data, expect } of tar) {
  test('shared Git archive example · ' + name, async () => {
    let result
    try {
      const { entries } = await archiveEntries(example(data))
      result = { entries: entries.length, id: await treeId(entries) }
    } catch (error) {
      if (!(error instanceof ArchiveFault || error instanceof TreeFault)) throw error
      result = { code: error.code, text: error.text }
    }
    // The protocol tests also compare the raw fold keys for collisions.
    if ('keys' in expect) equal(expect.code, 'collision')
    deepEqual(result, 'code' in expect ? { code: expect.code, text: expect.text } : expect)
  })
}
