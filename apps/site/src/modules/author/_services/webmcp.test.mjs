import { deepEqual, equal, ok, rejects } from 'node:assert/strict'
import { test } from 'node:test'
import { tools } from '../_domain/tools.ts'
import { registerDraftTools, webMCP } from './webmcp.ts'

const scene = {
  title: 'Howl',
  line: 'The air remembers the wind.',
  world: 'signal',
  tempo: 80,
  light: 0.4,
  pulse: 0.5,
  space: 0.7,
  melody: Array(16).fill(2),
}
const story = { title: 'At sea', scenes: [scene] }

function registry() {
  const entries = new Map()
  return {
    entries,
    async registerTool(tool, { signal }) {
      if (entries.has(tool.name)) throw Error('Already registered')
      entries.set(tool.name, tool)
      signal.addEventListener('abort', () => entries.delete(tool.name), { once: true })
    },
    run(name, args, client) {
      return entries.get(name).execute(args, client)
    },
  }
}

test('the six tools need an explicit session and no story is returned without permission', async () => {
  const context = registry()
  equal(webMCP(), undefined)
  equal(webMCP({ modelContext: {} }), undefined)
  equal(webMCP({ modelContext: context }), context)
  equal(context.entries.size, 0)
  const session = new AbortController()
  const changes = []
  await registerDraftTools(context, undefined, (draft) => changes.push(draft), session)
  deepEqual(
    [...context.entries.keys()],
    tools.map((t) => t.name),
  )
  for (const { name, inputSchema } of tools) deepEqual(context.entries.get(name).inputSchema, inputSchema)
  await rejects(context.run('scape_read'), /permission/i)
  await rejects(context.run('scape_edit', { index: 0, tempo: 100 }), /scape_create/)
  equal(changes.length, 0)
  equal(await context.run('scape_create', story), 'Draft ready for review.')
  await rejects(context.run('scape_read'), /permission/i)
  deepEqual(changes, [story])
  const stale = context.entries.get('scape_create')
  session.abort()
  equal(context.entries.size, 0)
  await rejects(stale.execute(story), { name: 'AbortError' })
  equal(changes.length, 1)
})

test('with consent the registry reads a snapshot and stages a validated sequence without applying it', async () => {
  const context = registry()
  const session = new AbortController()
  const original = structuredClone(story)
  const changes = []
  await registerDraftTools(context, original, (d) => changes.push(d), session)
  const read = await context.run('scape_read')
  deepEqual(read, story)
  read.scenes[0].tempo = 40
  deepEqual(await context.run('scape_read'), story)
  equal(changes.length, 0)
  await context.run('scape_append', { ...scene, title: 'Llueve' })
  await context.run('scape_move', { index: 1, to: 0 })
  await context.run('scape_remove', { index: 1 })
  await context.run('scape_edit', { index: 0, world: 'flood' })
  await rejects(context.run('scape_edit', { index: 0, world: 'no' }))
  await rejects(context.run('scape_create', story, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  equal(changes.length, 4)
  deepEqual(changes.at(-1), { title: story.title, scenes: [{ ...scene, title: 'Llueve', world: 'flood' }] })
  deepEqual(await context.run('scape_read'), changes.at(-1))
  deepEqual(original, story)
  session.abort()
})

test('registration rejects as a group and removes partially registered tools', async () => {
  const context = registry()
  context.entries.set('scape_append', {})
  const controller = new AbortController()
  await rejects(
    registerDraftTools(context, undefined, () => {}, controller),
    /Already registered/,
  )
  ok(controller.signal.aborted)
  deepEqual([...context.entries.keys()], ['scape_append'])
})

test('an early call cannot change a draft while registration is pending or after cancellation', async () => {
  const { promise, resolve } = Promise.withResolvers()
  const session = new AbortController()
  const context = registry()
  const changes = []
  const pending = registerDraftTools(
    {
      registerTool: async (...args) => {
        await context.registerTool(...args)
        await promise
      },
    },
    story,
    (d) => changes.push(d),
    session,
  )
  const captured = context.entries.get('scape_create')
  await rejects(captured.execute(story), /ready/)
  session.abort()
  resolve()
  await rejects(pending, { name: 'AbortError' })
  equal(context.entries.size, 0)
  equal(changes.length, 0)
})
