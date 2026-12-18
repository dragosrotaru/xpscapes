import { test } from 'node:test'
import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict'
import { unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { createDraft, change, examine, selection } from './inspect.ts'

const empty = () => createDraft({ type: 'pal', title: 'Morning tide' })
const input = (view) => ({ file: view.file, pin: view.id })
const expression = (view, name, text, create = true) => change(input(view), { kind: 'expression', name, text, create })
test('a new Scape can hold a page or begin with only a title', async () => {
  const page = await createDraft({ type: 'page', text: 'An idea\nwith another line.' })
  equal(page.book, 'An idea\nwith another line.')
  equal(page.content, undefined)
  await rejects(expression(page, 'tempo', '90'), /page editor/)
  await rejects(createDraft({ type: 'page', text: '  ' }), /Write/)
  const blank = await empty()
  equal(blank.content.title, 'Morning tide')
  equal(blank.content.language, 2)
  deepEqual(blank.content.entries, [])
  equal(blank.files.length, 1)
  for (const title of [
    '',
    'Pie\\new',
    'XP\\Scapes',
    'Line\u2028break',
    'Line\nbreak',
    '\u202e',
    '" :language 1)',
    'a'.repeat(121),
  ])
    await rejects(createDraft({ type: 'pal', title }), /title/)
})
test('write a linked picture and a melody from a blank Scape, then edit a generated control', async () => {
  const original = await empty()
  const first = (await expression(original, 'control/glow', '0.3')).next
  const melody = (await expression(first, 'band/melody', '(pluck :notes (0 . 4 . 7 . 2 .) :level 0.35)')).next
  const drawing = await expression(melody, 'picture', '(stack (rings :glow control/glow))')
  equal(drawing.detail.path, 'content/picture.pal')
  equal(drawing.focus, 'picture')
  const linked = drawing.next.content.entries.find((e) => e.name === 'picture').controls.find((c) => c.shared)
  equal(linked.shared.name, 'control/glow')
  equal(linked.current, 0.3)
  const brighter = await change(input(drawing.next), { kind: 'control', mode: 'shared', id: linked.id, value: 0.7 })
  equal(brighter.detail.path, 'content/control/glow.pal')
  const reloaded = await examine(input(brighter.next))
  equal(reloaded.approval, undefined)
  const part = await selection(input(reloaded), 'picture')
  deepEqual(part.paths.toSorted(), ['content/control/glow.pal', 'content/picture.pal'])
  ok(reloaded.content.entries.find((e) => e.name === 'band/melody').controls.some((c) => c.key === 'level'))
  const changed = await expression(reloaded, 'control/glow', '0.8', false)
  deepEqual(changed.detail.affected, ['picture'])
  const files = (await unpack(new Uint8Array(await changed.next.file.arrayBuffer()))).files
  equal(files.size, 4)
  equal(new TextDecoder().decode(files.get('content/control/glow.pal')), '0.8')
  equal(original.files.length, 1)
})
test('a proposed source edit must name one entry and pass the reader and dependency checks', async () => {
  const blank = await empty()
  for (const name of ['', '../program', 'file.pal', '/', 'UPPER', 'screen/../../x', 'a'.repeat(501)])
    await rejects(expression(blank, name, '0.1'), /Use a name/)
  const { next } = await expression(blank, 'control/glow', '0.3')
  await rejects(expression(next, 'control/glow', '0.4'), /in use/)
  await rejects(expression(next, 'control/missing', '0.4', false), /no longer/)
  await rejects(expression(next, 'control/glow', '0.3', false), /not changed/)
  await rejects(expression(next, 'picture', '('), /parenthesis/)
  await rejects(expression(next, 'picture', '0.1 0.2'), /picture/)
  await rejects(expression(next, 'picture', '(stack (mist control/absent))'), /control\/absent/)
  await rejects(expression(next, 'control/x', '0' + ' '.repeat(65536)), /64 KiB/)
  await rejects(expression(next, 'control/x', 'control/x'), /itself/)
  const b = await expression(next, 'control/new', 'control/glow')
  await rejects(expression(b.next, 'control/glow', 'control/new', false), /itself|loop|cycle|recursion|circular/i)
  const saved = await examine(input(next))
  match(saved.content.entries[0].source, /^0\.3$/)
})
