import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MAX_TRY_URL_PROMPT_LEN,
  buildTryPromptHref,
  filterPrompts,
  parsePromptsQueryParams,
  parseStoredNotebook,
  parseTryPromptParams,
  sanitizeNodePrompt,
  validateLocalPromptDraft,
} from './prompts.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

test('buildTryPromptHref and parseTryPromptParams round-trip safely and enforce bounds & control-char stripping', () => {
  const href = buildTryPromptHref({
    title: 'Midnight Horizon',
    prompt: 'Create a slow nocturnal ocean\nwith amber SDF rings.',
    skills: ['@xpscapes/midi-clock', 'ambient-pad', 'not valid ref!'],
  })
  assert.ok(href.startsWith('/sandbox?'))
  const search = href.slice('/sandbox'.length)
  const parsed = parseTryPromptParams(search)
  assert.ok(parsed)
  assert.equal(parsed.title, 'Midnight Horizon')
  assert.equal(parsed.prompt, 'Create a slow nocturnal ocean\nwith amber SDF rings.')
  assert.deepEqual(parsed.skills, ['@xpscapes/midi-clock', 'ambient-pad'])

  // Bare ?try=1 without prompt returns null
  assert.equal(parseTryPromptParams('?try=1'), null)

  // Oversized prompt is bounded strictly to MAX_TRY_URL_PROMPT_LEN and bidi/control chars stripped
  const oversized = 'A'.repeat(MAX_TRY_URL_PROMPT_LEN + 500) + '\u0007\u202e'
  const bounded = parseTryPromptParams(`?prompt=${encodeURIComponent(oversized)}`)
  assert.ok(bounded)
  assert.equal(bounded.prompt.length, MAX_TRY_URL_PROMPT_LEN)
  assert.ok(!bounded.prompt.includes('\u0007') && !bounded.prompt.includes('\u202e'))
})

test('validateLocalPromptDraft validates text, title, tags, and rejects control characters or oversized text', () => {
  const ok = validateLocalPromptDraft({
    title: 'Warm Tape Loop',
    text: 'Build a generative tape loop with soft filter sweeps.',
    tags: 'Ambient, tape-loop, !bad',
    skills: '@xpscapes/tape-delay, synth-pad',
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.item.title, 'Warm Tape Loop')
    assert.deepEqual(ok.item.tags, ['ambient', 'tape-loop', 'bad'])
    assert.deepEqual(ok.item.skills, ['@xpscapes/tape-delay', 'synth-pad'])
    assert.equal(ok.item.source, 'local')
  }

  const empty = validateLocalPromptDraft({ text: '   ' })
  assert.equal(empty.ok, false)

  const tooLong = validateLocalPromptDraft({ text: 'x'.repeat(4001) })
  assert.equal(tooLong.ok, false)

  const bidi = validateLocalPromptDraft({ text: 'Hello \u202e world' })
  assert.equal(bidi.ok, false)
})

test('parseStoredNotebook and sanitizeNodePrompt reject malformed entries and filterPrompts matches across fields', () => {
  assert.deepEqual(parseStoredNotebook(null), [])
  assert.deepEqual(parseStoredNotebook('{bad json'), [])

  const stored = parseStoredNotebook(
    JSON.stringify([
      { id: 'local-1', title: 'Solar Flare', text: 'Glowing plasma arcs', tags: ['visual'], skills: ['sdf-rings'] },
      { id: '', text: 'Missing id' },
    ]),
  )
  assert.equal(stored.length, 1)

  const nodePrompt = sanitizeNodePrompt({
    prompt: 'prompt1:' + 'a'.repeat(64),
    id: 'stmt1:' + '9'.repeat(64),
    record: {
      title: 'Dub Chord Space',
      text: 'Minimal dub techno chord stabs with echoing reverb.',
      author: 'keylog1:' + 'b'.repeat(64),
      tags: ['dub', 'audio'],
      skills: ['@xpscapes/dub-delay'],
      visibility: 'venue',
      attachment: { slug: 'dub-room', title: 'Dub Room' },
    },
  })
  assert.ok(nodePrompt)
  assert.equal(nodePrompt.id, 'prompt1:' + 'a'.repeat(64))
  assert.equal(nodePrompt.attachment?.slug, 'dub-room')

  const q = parsePromptsQueryParams('?q=dub&node=https://friend.example.org/')
  assert.equal(q.query, 'dub')
  assert.deepEqual(q.node, { status: 'valid', origin: 'https://friend.example.org', isOfficial: false })
  assert.equal(parsePromptsQueryParams('?node=javascript:alert(1)').node.status, 'invalid')

  const combined = [...stored, nodePrompt]
  assert.equal(filterPrompts(combined, { query: 'reverb' }).length, 1)
  assert.equal(filterPrompts(combined, { tag: 'visual' }).length, 1)
  assert.equal(filterPrompts(combined, { query: 'sdf-rings' }).length, 1)
})

test('library and prompts domain files contain zero forbidden wording', () => {
  const files = [join(HERE, 'prompts.ts'), join(HERE, '../../library/_domain/library.ts')]
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    assert.ok(!/\bplayers\b/i.test(src), `Forbidden word "players" found in ${file}`)
    assert.ok(!/Unified App/i.test(src), `Forbidden phrase "Unified App" found in ${file}`)
    assert.ok(!/Companion App/i.test(src), `Forbidden phrase "Companion App" found in ${file}`)
  }
})
