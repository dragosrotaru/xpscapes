import { test } from 'node:test'
import { deepEqual, equal, match, rejects, ok } from 'node:assert/strict'
import { unpack, digest } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { change, createDraft, selection } from './inspect.ts'
import { mediaName, mediaExample } from '../_domain/media.ts'
const sampleFile = (name) => new File(['abc'], name)
const input = (view) => ({ file: view.file, pin: view.id })
const add = (view, name, file) => change(input(view), { kind: 'media', name, file })
const make = () => createDraft({ type: 'pal', title: 'River' })

test('a media entry keeps exact bytes and travels with the expression that reads it', async () => {
  const first = await make()
  equal(mediaName('Voice Memo 08.WAV'), 'assets/voice-memo-08')
  equal(mediaName('🪕.mp3'), 'assets/media')
  for (const [ext, kind] of [
    ['wav', 'sound'],
    ['png', 'image'],
    ['glb', 'model'],
    ['webm', 'video'],
  ]) {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const file = new File([bytes], 'A private name.' + ext.toUpperCase())
    const asset = 'assets/water'
    const added = await add(first, asset, file)
    equal(added.detail.path, 'content/assets/water.' + ext)
    equal(added.focus, asset)
    ok(added.detail.after.includes(await digest(bytes)))
    const entry = added.next.content.assets[0]
    equal(entry.kind, kind)
    const { name, text } = mediaExample(kind, entry.name)
    const { next } = await change(input(added.next), { kind: 'expression', name, text, create: true })
    deepEqual(next.content.assets[0].usedBy, [name])
    const part = await selection(input(next), name)
    deepEqual(part.paths.toSorted(), [added.detail.path, 'content/' + name + '.pal'].toSorted())
    const result = await unpack(new Uint8Array(await next.file.arrayBuffer()))
    deepEqual(result.files.get(added.detail.path), bytes)
    equal(next.files.length, 3)
    if (kind === 'sound') ok(next.content.entries[0].controls.some((c) => c.key === 'level'))
  }
  equal(first.files.length, 1)
})
test('reject media writes that could replace a part, add a program or exceed package limits', async () => {
  const first = await make()
  const entry = 'assets/bell'
  const { next } = await add(first, entry, sampleFile('ring.mp3'))
  for (const name of ['renamed.mp3', 'other.MP4']) await rejects(add(next, entry, sampleFile(name)), /already in use/)
  for (const name of ['x.html', 'x.js', 'x.pal', 'noextension', 'x.wav.php'])
    await rejects(add(first, entry, sampleFile(name)), /supported format/)
  for (const key of ['../path', 'assets/FOO', 'assets/thing.wav', ''])
    await rejects(add(first, key, sampleFile('x.wav')), /media name/)
  await rejects(add(first, entry, new File([], 'x.mp3')), /empty/)
  await rejects(add(first, entry, { name: 'huge.mp3', size: 256 * 1024 * 1024 }), /256 MiB/)
  const pal = await change(input(first), { kind: 'expression', name: entry, text: '1', create: true })
  await rejects(add(pal.next, entry, sampleFile('x.jpg')), /already in use/)
  const book = await createDraft({ type: 'page', text: 'My page' })
  await rejects(add(book, entry, sampleFile('x.jpg')), /Pal expressions/)
  match(mediaExample('sound', entry).text, /^\(sample /)
})
