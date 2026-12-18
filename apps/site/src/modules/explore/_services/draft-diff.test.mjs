import { test } from 'node:test'
import { deepEqual, equal, notEqual, ok, rejects } from 'node:assert/strict'
import { changedText, differences, draftIndex } from '../_domain/draft-diff.ts'
import { draftCopy, reopenDraft } from '../_domain/drafts.ts'
import { compareDrafts } from './draft-diff.ts'
import { pack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'

const encode = (value) => new TextEncoder().encode(value)
const header = '(scape "Testing" :language 2)\n'
async function saved(entries, name = 'One') {
  const { data, id } = await pack(new Map(Object.entries(entries).map(([path, text]) => [path, encode(text)])))
  return draftCopy(id, name, new File([data], 'draft.scape'), 123)
}
const read = (row) => reopenDraft(row.info, row.body)

test('file content decides what changed, even for equal sizes, empty files and shared bytes', async () => {
  const same = {
    'scape.pal': header,
    'content/pulse.pal': '0.4',
    'content/still.wav': '123',
  }
  const first = await saved({
    ...same,
    'content/gain.pal': '0.4',
    'content/noise.wav': '123',
    'content/old.pal': '',
    'public/screens/panel/index.html': '<script>never()</script>',
  })
  const last = await saved({
    ...same,
    'content/gain.pal': '0.6',
    'content/noise.wav': '321',
    'content/new.pal': '0.4',
    'public/screens/panel/index.html': '<script>again()</script>',
  })
  const request = { op: 'draftDiff', from: first.info, to: last.info }
  const result = await compareDrafts(request, (info) => read(info === request.from ? first : last))
  deepEqual(result.counts, { Added: 1, Edited: 3, Removed: 1, Unchanged: 3 })
  deepEqual(
    result.changes.map(({ path, kind, delta }) => [path, kind, delta]),
    [
      ['content/gain.pal', 'Edited', 0],
      ['content/new.pal', 'Added', 3],
      ['content/noise.wav', 'Edited', 0],
      ['content/old.pal', 'Removed', 0],
      ['public/screens/panel/index.html', 'Edited', 0],
    ],
  )
  equal(result.changes[0].before.text, '0.4')
  equal(result.changes[0].after.text, '0.6')
  for (const i of [2, 4]) {
    const { before, after } = result.changes[i]
    notEqual(before.hash, after.hash)
    equal(before.text, undefined)
    equal(after.text, undefined)
  }
  ok(!JSON.stringify(result).includes('<script>'))
  const back = await compareDrafts({ ...request, from: last.info, to: first.info }, (info) =>
    read(info === first.info ? first : last),
  )
  equal(back.changes[1].delta, -3)
  equal(back.changes[1].kind, 'Removed')
  equal(back.changes[3].kind, 'Added')
})

test('both saved IDs and the actual bytes must check out before a comparison appears', async () => {
  const a = await saved({ 'book.txt': 'One' })
  const b = await saved({ 'book.txt': 'Two' })
  const req = { op: 'draftDiff', from: a.info, to: b.info }
  await rejects(
    compareDrafts({ ...req, to: a.info }, () => read(a)),
    /different/,
  )
  await rejects(
    compareDrafts(req, () => read(b)),
    /first draft.*mismatch/,
  )
  await rejects(
    compareDrafts(req, () => read(a)),
    /second draft.*mismatch/,
  )
  const damaged = await b.body.bytes()
  damaged[damaged.length - 1] ^= 1
  await rejects(
    compareDrafts(req, (info) => (info === a.info ? read(a) : reopenDraft(info, new Blob([damaged])))),
    /second draft.*digest mismatch/,
  )
  await rejects(
    compareDrafts(req, (info) => reopenDraft(info, undefined)),
    /missing/,
  )
  await rejects(
    compareDrafts({ ...req, from: { ...req.from, size: 256 * 1024 * 1024 + 1 } }, () => read(a)),
    /256 MiB/,
  )
  const result = await compareDrafts(req, (info) => read(info === a.info ? a : b))
  equal(result.changes[0].before.text, 'One')
  equal(result.changes[0].after.text, 'Two')
})

test('an oversized page and many expressions keep complete counts with a bounded preview', async () => {
  const book = await saved({ 'book.txt': 'x'.repeat(65537) })
  const bookFiles = await draftIndex(await book.body.bytes(), book.info.id)
  equal(bookFiles.get('book.txt').text, undefined)
  const many = await saved({
    'scape.pal': header,
    ...Object.fromEntries(Array.from({ length: 18 }, (_, i) => ['content/n' + i + '.pal', '0'.repeat(65536)])),
  })
  const index = await draftIndex(await many.body.bytes(), many.info.id)
  equal(index.size, 19)
  equal(differences(index, index).counts.Unchanged, 19)
  equal(differences(bookFiles, index).counts.Added, 19)
  const total = [...index.values()].reduce((sum, row) => sum + (row.text?.length ?? 0), 0)
  ok(total > 0 && total <= 1024 * 1024)
})

test('the highlighted range preserves Unicode characters, spaces and ends of lines', () => {
  deepEqual(changedText('foo 🎼!', 'foo 🎹!'), { prefix: 'foo ', removed: '🎼', added: '🎹', suffix: '!' })
  for (const [a, b] of [
    ['', 'a'],
    ['x', ''],
    ['0.45', '0.4'],
    ['ok', 'ok'],
    ['\ufeffa\r\n', 'a\n'],
    ['aabb', 'aa bb'],
    ['a\nx\nb', 'c\nx\nd'],
  ]) {
    const { prefix, removed, added, suffix } = changedText(a, b)
    equal(prefix + removed + suffix, a)
    equal(prefix + added + suffix, b)
  }
})
