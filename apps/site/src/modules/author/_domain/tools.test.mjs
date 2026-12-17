import assert from 'node:assert/strict'
import test from 'node:test'
import { callTool, tools, validate } from './tools.ts'

const melody = Object.freeze([0, -1, 2, -1, 4, 7, 0, 6, 14, -1, 5, 4, -1, 9, 0, -1])
const scene = Object.freeze({
  title: 'Low tide',
  line: 'A ray of light reaches the floor.',
  world: 'stone',
  tempo: 84,
  light: 0,
  space: 1,
  pulse: 0.5,
  melody,
})
const story = Object.freeze({ title: 'The well', scenes: Object.freeze([scene]) })
const schema = (name) => tools.find((tool) => tool.name === name).inputSchema
const draft = (changes) => ({ ...story, scenes: [{ ...scene, ...changes }] })

test('each MCP tool has a JSON object schema and describes its inputs', () => {
  const names = tools.map(({ name }) => name)
  assert.deepEqual(
    new Set(names),
    new Set(['scape_create', 'scape_read', 'scape_edit', 'scape_append', 'scape_remove', 'scape_move']),
  )
  assert.equal(names.length, new Set(names).size)
  assert.deepEqual(JSON.parse(JSON.stringify(tools)), tools)
  for (const { description, inputSchema } of tools) {
    assert.ok(description.length)
    assert.equal(inputSchema.type, 'object')
    assert.equal(inputSchema.additionalProperties, false)
  }
  assert.deepEqual(schema('scape_edit').required, ['index'])
  assert.equal(schema('scape_edit').minProperties, 2)
  assert.equal(schema('scape_create').properties.scenes.maxItems, 8)
  assert.equal(schema('scape_append').properties.melody.minItems, 16)
})

test('validates complete stories, including Unicode code point limits and musical boundaries', () => {
  for (const world of ['stone', 'flood', 'ark', 'signal', 'bloom']) {
    const input = draft({ world, title: '🎶'.repeat(48), line: '雨'.repeat(180), tempo: 50 })
    assert.deepEqual(validate(input), input)
  }
  assert.equal(validate(draft({ tempo: 170 })).scenes[0].tempo, 170)
  assert.equal(validate({ ...story, scenes: Array(8).fill(scene) }).scenes.length, 8)
  for (const input of [
    null,
    {},
    { ...story, title: '  ' },
    { ...story, title: 'x'.repeat(49) },
    { ...story, scenes: [] },
    { ...story, scenes: Array(9).fill(scene) },
    { ...story, path: 'external' },
  ]) {
    assert.throws(() => validate(input))
  }
  for (const invalid of [
    { title: '🎶'.repeat(49) },
    { line: 'a'.repeat(181) },
    { line: '  ' },
    { title: 'a\nb' },
    { line: 'a\u0000' },
    { line: '\u0085' },
    { world: 'ice' },
    { tempo: 49 },
    { tempo: 171 },
    { tempo: 90.1 },
    { tempo: '90' },
    { pulse: Infinity },
    { space: NaN },
    { light: -0.01 },
    { space: 1.01 },
    { pulse: false },
    { melody: [] },
    { melody: [...melody, 0] },
    ...[-2, 15, 1.1, null, '1', Infinity].map((note) => ({ melody: melody.with(0, note) })),
    { extra: 0 },
  ])
    assert.throws(() => validate(draft(invalid)))
})

test('rejects non-data fields, holes and inherited values without executing accessors', () => {
  let reads = 0
  const entry = {
    ...scene,
    get line() {
      reads++
      return 'hidden'
    },
  }
  const notes = [...melody]
  Object.defineProperty(notes, 1, {
    get() {
      reads++
      return 0
    },
  })
  const inherited = Object.create(scene)
  for (const input of [
    { ...story, scenes: [entry] },
    { ...story, scenes: [inherited] },
    draft({ melody: notes }),
    draft({ melody: Array(16) }),
    draft({ melody: Object.assign([...melody], { extra: 1 }) }),
    { ...story, [Symbol('extra')]: 1 },
    Object.defineProperty({ ...story }, 'extra', { value: 1 }),
  ])
    assert.throws(() => validate(input))
  assert.equal(reads, 0)
})

test('read and create return fresh data even for nested notes', () => {
  for (const result of [
    validate(story),
    callTool(story, 'scape_read', {}),
    callTool(draft({ title: 'A' }), 'scape_create', story),
  ]) {
    assert.deepEqual(result, story)
    result.scenes[0].melody[0] = 3
    assert.equal(story.scenes[0].melody[0], 0)
  }
})

test('append, edit, move and remove are immutable and use zero-based positions', () => {
  const added = callTool(story, 'scape_append', { ...scene, title: 'Flood', world: 'flood' })
  const changed = callTool(added, 'scape_edit', { index: 1, pulse: 0, melody: melody.with(0, 3) })
  assert.equal(changed.scenes[1].pulse, 0)
  assert.equal(changed.scenes[1].melody[0], 3)
  assert.equal(added.scenes[1].pulse, 0.5)
  assert.equal(added.scenes[1].melody[0], 0)
  assert.equal(changed.scenes[1].title, 'Flood')
  const moved = callTool(changed, 'scape_move', { index: 0, to: 1 })
  assert.equal(moved.scenes[0].world, 'flood')
  assert.deepEqual(callTool(moved, 'scape_remove', { index: 0 }), story)
  assert.deepEqual(changed.scenes[0], scene)
})

test('invalid calls fail without changing the original story', () => {
  for (const [name, args] of [
    ['unknown', {}],
    ['scape_read', { title: 'x' }],
    ['scape_create', scene],
    ['scape_remove', { index: 0 }],
    ['scape_move', { index: 0, to: 1 }],
    ['scape_append', { ...scene, line: '' }],
    ['scape_edit', { index: 0 }],
    ['scape_edit', { index: 1, light: 1 }],
    ['scape_edit', { index: 0, tempo: -1 }],
    ['scape_edit', { index: 0, world: undefined }],
    ['scape_edit', { index: 0, light: 1, other: 2 }],
    ['scape_edit', { index: 0.5, light: 1 }],
    ['scape_edit', JSON.parse('{"index":0,"__proto__":{"world":"ice"}}')],
  ])
    assert.throws(() => callTool(story, name, args))
  assert.throws(() => callTool({ ...story, scenes: Array(8).fill(scene) }, 'scape_append', scene))
})
