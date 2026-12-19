import { test } from 'node:test'
import { throws, deepEqual, equal, ok, rejects } from 'node:assert/strict'
import { brief, proposal, useGeminiHelium, useLocal } from './assist.ts'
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

test('useGeminiHelium calls the Interactions API with x-goog-api-key, thinking_level, strict fetch flags, and validates Mirage Story JSON', async (t) => {
  const signal = new AbortController().signal
  let call = 0
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    call += 1
    equal(url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
    equal(new URL(url).search, '')
    equal(options.method, 'POST')
    equal(options.headers['x-goog-api-key'], 'AIza-test-byok-key')
    equal(options.credentials, 'omit')
    equal(options.redirect, 'error')
    equal(options.referrerPolicy, 'no-referrer')
    equal(options.cache, 'no-store')

    const payload = JSON.parse(options.body)
    equal(payload.model, 'gemini-helium')
    equal(payload.generation_config.thinking_summaries, 'auto')
    equal('temperature' in payload.generation_config, false)
    equal('top_p' in payload.generation_config, false)
    equal('top_k' in payload.generation_config, false)
    equal('temperature' in payload, false)
    equal('top_p' in payload, false)
    equal('top_k' in payload, false)
    ok(payload.input.includes('"scenes"'), 'Mirage storySchema must be supplied in input')

    if (call === 1) {
      equal(payload.generation_config.thinking_level, 'medium')
      equal(payload.input.includes('You swim back.'), false, 'must not leak current story when omitted')
      return Response.json({
        id: 'int_mirage_1',
        outputs: [
          { type: 'thought', summary: 'Designing a 1-scene ocean Mirage story.' },
          { type: 'text', text: '```json\n' + JSON.stringify(story) + '\n```' },
        ],
      })
    }

    if (call === 2) {
      equal(payload.generation_config.thinking_level, 'high')
      ok(payload.input.includes('You swim back.'), 'must include current story when explicitly shared')
      return Response.json({
        id: 'int_mirage_2',
        outputs: [{ type: 'text', text: 'Here is a poem instead of JSON.' }],
      })
    }

    // Call 3: valid JSON that breaks Mirage Story schema (out-of-range tempo 999).
    return Response.json({
      id: 'int_mirage_3',
      outputs: [
        {
          type: 'text',
          text: JSON.stringify({
            ...story,
            scenes: [{ ...story.scenes[0], tempo: 999 }],
          }),
        },
      ],
    })
  })

  // Blank API key or blank request must reject before touching fetch.
  await rejects(useGeminiHelium('   ', 'medium', 'Write a reef story', undefined, signal), /API key/i)
  await rejects(useGeminiHelium('AIza-test-byok-key', 'medium', '   ', undefined, signal), /Describe/i)
  equal(mock.mock.callCount(), 0)

  // Call 1: valid Story round-trip through proposal().
  const created = await useGeminiHelium('AIza-test-byok-key', 'medium', 'Write a reef story', undefined, signal)
  deepEqual(created, story)

  // Call 2: malformed non-JSON reply is refused cleanly.
  await rejects(
    useGeminiHelium('AIza-test-byok-key', 'high', 'Make it darker', story, signal),
    /story JSON|commentary/i,
  )

  // Call 3: schema-violating Story JSON is refused cleanly.
  await rejects(useGeminiHelium('AIza-test-byok-key', 'low', 'Speed it up', story, signal), /tempo/i)
  equal(mock.mock.callCount(), 3)
})
