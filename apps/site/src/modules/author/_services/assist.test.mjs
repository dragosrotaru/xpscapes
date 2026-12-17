import { test } from 'node:test'
import { throws, deepEqual, equal, rejects } from 'node:assert/strict'
import { brief, proposal, useLocal } from './assist.ts'
const story = {
  title: 'Reef',
  scenes: [
    {
      title: 'The pool',
      line: 'You swim back.',
      world: 'flood',
      tempo: 64,
      light: 0.5,
      space: 0.8,
      pulse: 0.2,
      melody: Array(16).fill(0),
    },
  ],
}
const edit = { name: 'scape_edit', arguments: { index: 0, line: 'You swam to the moon.' } }
test('model replies and MCP calls produce the same independent proposal', () => {
  const reply = proposal(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: edit }), story)
  equal(reply.scenes[0].line, edit.arguments.line)
  deepEqual(
    reply,
    proposal(
      JSON.stringify([{ type: 'function', function: { ...edit, arguments: JSON.stringify(edit.arguments) } }]),
      story,
    ),
  )
  deepEqual(story, proposal('```json\n' + JSON.stringify(story) + '\n```'))
  throws(() => proposal(JSON.stringify([edit, { name: 'run', arguments: {} }]), story))
  throws(() => proposal(JSON.stringify(edit)))
  throws(() => proposal('x'.repeat(65537)))
  equal(story.scenes[0].line, 'You swim back.')
  equal(brief('change the tide').includes('You swim back.'), false)
})
test('a local model receives only the selected story, direction and tools', async (t) => {
  const signal = new AbortController().signal
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    equal(url, 'http://127.0.0.1:11434/v1/chat/completions')
    equal(options.credentials, 'omit')
    equal(options.redirect, 'error')
    const payload = JSON.parse(options.body)
    equal(payload.tools.length, 1)
    equal(payload.tools[0].function.name, 'scape_create')
    return Response.json({
      choices: [
        {
          message: {
            tool_calls: [{ type: 'function', function: { name: 'scape_create', arguments: JSON.stringify(story) } }],
          },
        },
      ],
    })
  })
  await rejects(useLocal('11434@evil.com', 'test', 'hello', undefined, signal))
  deepEqual(await useLocal('11434', 'test', 'hello', undefined, signal), story)
  equal(mock.mock.callCount(), 1)
})
