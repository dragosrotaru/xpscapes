import { test } from 'node:test'
import { deepEqual, equal, throws, ok, rejects } from 'node:assert/strict'
import { parseExpression, expressionRequest, checkProposal, describe, requestFor, parseProposal } from './proposal.ts'
import { localReply, browserReply } from '../../author/_services/model.ts'

const field = {
  id: 'synth/prism#/3:cutoff',
  entry: 'synth/prism',
  group: 'Filter',
  key: 'cutoff',
  current: 1290,
  unit: 'Hz',
  min: 20,
  max: 20000,
  source: 'private expression',
  shared: { name: 'control/glow', min: 300, max: 2100, other: 'private value' },
}
const packageId = 'sha256:' + '1'.repeat(64)
const args = { packageId, id: field.id, value: 1740, mode: 'shared' }
const edit = { kind: 'control', id: field.id, value: 1740, mode: 'shared' }
const toolCall = { name: 'scape_propose', arguments: args }
const fn = { type: 'function', function: { name: toolCall.name, arguments: JSON.stringify(args) } }
const parse = (data) => parseProposal(JSON.stringify(data), packageId, field)
test('the prompt describes only the selected numeric field, the package ID and the person’s request', () => {
  const { tool, prompt } = requestFor(packageId, field, 'Make this brighter.')
  ok(prompt.includes('Make this brighter.'))
  ok(prompt.includes('control/glow'))
  equal(prompt.includes('private'), false)
  deepEqual(tool.inputSchema.properties.id.enum, [field.id])
  deepEqual(requestFor(packageId, { ...field, shared: undefined }, '').tool.inputSchema.properties.mode.enum, ['local'])
})
test('copy, MCP and local function calls give the same edit for review', () => {
  for (const response of [args, toolCall, { method: 'tools/call', params: toolCall }, fn, [fn]])
    deepEqual(parse(response), edit)
  deepEqual(parseProposal('```json\n' + JSON.stringify(args) + '\n```', packageId, field), edit)
  equal(field.current, 1290)
})
test('reject stale, wrong, impossible, empty and extra proposals', () => {
  for (const invalid of [
    null,
    '',
    {},
    [args, args],
    { ...args, id: 'tempo' },
    { ...args, packageId: 'other' },
    { ...args, value: 2101 },
    { ...args, value: 1290 },
    { ...args, value: '1700' },
    { ...args, value: 0 },
    { ...args, mode: 'launch' },
    { ...args, extra: 0 },
    { name: 'scape_edit', arguments: args },
  ]) {
    throws(() => parse(invalid))
  }
  throws(() => parseProposal(' '.repeat(65537), packageId, field), /64 KB/)
  throws(() => checkProposal({ ...args, value: NaN }, packageId, [describe(field)]))
  throws(() => parseProposal(JSON.stringify(args), packageId, { ...field, shared: undefined }), /no shared/)
  throws(() => parseProposal(JSON.stringify(args), packageId, { ...field, current: undefined }))
  equal(parse({ ...args, value: 2500, mode: 'local' }).value, 2500)
})
test('the local model can suggest only the one selected control', async (t) => {
  const { tool, prompt } = requestFor(packageId, field, 'Make it brighter.')
  const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    equal(url, 'http://127.0.0.1:11434/v1/chat/completions')
    equal(options.credentials, 'omit')
    equal(options.redirect, 'error')
    equal(options.referrerPolicy, 'no-referrer')
    const sent = JSON.parse(options.body)
    equal(sent.tools.length, 1)
    equal(sent.tools[0].function.name, 'scape_propose')
    deepEqual(sent.tools[0].function.parameters, tool.inputSchema)
    equal(sent.messages[1].content, prompt)
    return Response.json({ choices: [{ message: { tool_calls: [fn] } }] })
  })
  const use = (port) => localReply(port, 'model', 'One call.', prompt, [tool], new AbortController().signal)
  await rejects(use('11434/../../'))
  deepEqual(parseProposal(await use('11434'), packageId, field), edit)
  equal(mock.mock.callCount(), 1)
})
test('dispose of the browser session on failure and keep oversized replies out of the editor', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'LanguageModel')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'LanguageModel', previous)
    else delete globalThis.LanguageModel
  })
  const destroy = t.mock.fn()
  globalThis.LanguageModel = {
    availability: async () => 'available',
    create: async () => ({
      prompt: async () => {
        throw Error('no result')
      },
      destroy,
    }),
  }
  const { tool, prompt } = requestFor(packageId, field, 'Make it brighter.')
  const signal = new AbortController().signal
  await rejects(browserReply(prompt, tool.inputSchema, signal), /no result/)
  equal(destroy.mock.callCount(), 1)
  t.mock.method(globalThis, 'fetch', async () => new Response('a'.repeat(65537)))
  await rejects(localReply('1234', 'model', '', prompt, [tool], signal), /64 KB/)
})

test('a model can suggest only one new entry for this exact package', () => {
  const { tool, prompt } = expressionRequest(packageId, 2, 'Play a lullaby.')
  equal(tool.name, 'scape_suggest_expression')
  ok(prompt.includes('Pal 2') && prompt.includes('Play a lullaby.'))
  deepEqual(tool.inputSchema.properties.packageId.enum, [packageId])
  const picture = { packageId, entry: 'picture', expression: '(stack (rings :glow 0.7))' }
  const expected = { kind: 'expression', name: 'picture', text: picture.expression, create: true }
  const functionCall = { type: 'function', function: { name: tool.name, arguments: JSON.stringify(picture) } }
  const readPicture = (data) => parseExpression(JSON.stringify(data), packageId)
  deepEqual(readPicture(picture), expected)
  deepEqual(readPicture([functionCall]), expected)
  deepEqual(readPicture({ method: 'tools/call', params: { name: tool.name, arguments: picture } }), expected)
  for (const invalid of [
    null,
    [functionCall, functionCall],
    { ...picture, entry: '../secret' },
    { ...picture, packageId: 'old' },
    { ...picture, create: false },
    { ...picture, expression: '\u202e0.3' },
    { ...picture, expression: '1'.repeat(4097) },
    { ...picture, expression: [] },
    { ...picture, expression: ' ' },
    { ...picture, entry: 'CAPS' },
    { name: 'scape_propose', arguments: picture },
  ])
    throws(() => readPicture(invalid))
  throws(() => parseProposal(JSON.stringify(functionCall), packageId, field))
})
