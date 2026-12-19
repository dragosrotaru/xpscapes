import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '@xpscapes/plugins'
import { playerProfile, usage } from '../../scape/_domain/capabilities.ts'
import { inspect } from '../../scape/_domain/inspect.ts'
import { compilePicture, MAX_IMAGES, type Scape } from './compile.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from './ops.ts'
import { isList, parse, type Ast } from './parse.ts'

const STDLIB_DOC_PATH = join(import.meta.dirname, '../../../../../../docs/packages/scape-core/stdlib.md')
const LIB_WGSL = readFileSync(join(import.meta.dirname, '../../../../../plugins/visuals/lib.wgsl'), 'utf8')
const POST_WGSL = readFileSync(
  join(import.meta.dirname, '../../../../../../apps/player/src/modules/visual/post.wgsl'),
  'utf8',
)
const CORPUS_PATH = join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json')

const EMPTY_SCAPE: Scape = {
  lookup: () => undefined,
  isImage: () => false,
  isModel: () => false,
  isVideo: () => false,
  isWord: () => false,
}

function isBalanced(source: string): boolean {
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' }
  const stack: string[] = []
  for (const line of source.split('\n')) {
    const code = line.replace(/\/\/.*$/, '')
    for (const ch of code) {
      if (ch === '(' || ch === '{' || ch === '[') stack.push(ch)
      else if (ch in pairs && stack.pop() !== pairs[ch]) return false
    }
  }
  return stack.length === 0
}

function extractLispBlocks(markdown: string): { heading: string; code: string }[] {
  const blocks: { heading: string; code: string }[] = []
  const lines = markdown.split('\n')
  let heading = 'top'
  let inBlock = false
  let buffer: string[] = []
  for (const line of lines) {
    if (!inBlock && /^#{1,4}\s+/.test(line)) {
      heading = line.replace(/^#{1,4}\s+/, '').trim()
    }
    if (!inBlock && /^```(?:lisp|pal)\s*$/.test(line.trim())) {
      inBlock = true
      buffer = []
      continue
    }
    if (inBlock && /^```\s*$/.test(line.trim())) {
      blocks.push({ heading, code: buffer.join('\n').trim() })
      inBlock = false
      buffer = []
      continue
    }
    if (inBlock) buffer.push(line)
  }
  return blocks
}

function extractVoiceExamples(markdown: string): { voice: string; code: string }[] {
  const examples: { voice: string; code: string }[] = []
  const pattern = /\|\s*`(rhodes|organ|rim|tom|brass|marimba|shaker|arp)`\s*\|[^\n]*\|\s*`(\([^`]+\))`\s*\|/g
  for (const match of markdown.matchAll(pattern)) {
    examples.push({ voice: match[1]!, code: match[2]! })
  }
  return examples
}

describe('docs/packages/scape-core/stdlib.md portable templates & examples', () => {
  const markdown = readFileSync(STDLIB_DOC_PATH, 'utf8')
  const pictureBlocks = extractLispBlocks(markdown)
  const voiceExamples = extractVoiceExamples(markdown)

  it('documents the lifted 12-layer texture budget, procedural layers, 8 voices, and all portable Pal templates', () => {
    expect(markdown).toContain('MAX_IMAGES = 12')
    expect(pictureBlocks.length).toBeGreaterThanOrEqual(9)
    const headings = pictureBlocks.map((b) => b.heading)
    expect(headings).toEqual(
      expect.arrayContaining([
        'SDF Radar Pulse',
        'Multi-Card Typography HUD',
        'Audio-Reactive Kaleidoscope and Tile',
        'Live-Set Countdown Overlay',
        'Hyper-Warp Starfield',
        'Synthwave Horizon Grid',
        'Harmonic Particle Ribbons',
      ]),
    )
    expect(voiceExamples.map((e) => e.voice)).toEqual([
      'rhodes',
      'organ',
      'rim',
      'tom',
      'brass',
      'marimba',
      'shaker',
      'arp',
    ])
  })

  it.each(pictureBlocks.map((b, i) => [`#${i + 1} ${b.heading}`, b.code]))(
    'compiles picture snippet %s with zero missing signals or faults',
    (_label, code) => {
      const ast = parse(code)
      const picture = compilePicture(ast, EMPTY_SCAPE, [], [])
      expect(picture.missing).toEqual([])
      expect(picture.images.length).toBeLessThanOrEqual(MAX_IMAGES)
      expect(picture.wgsl).toContain('fn root(p: vec2f) -> vec3f')
      expect(isBalanced(`${LIB_WGSL}\n${picture.wgsl}\n${POST_WGSL}`)).toBe(true)

      const inv = inspect({ picture: code })
      expect(inv.entries.picture?.fault).toBeUndefined()
      expect(inv.entries.picture?.missing).toEqual([])
    },
  )

  it.each(voiceExamples.map((e) => [e.voice, e.code]))(
    'validates documented band voice example for %s with zero missing signals or faults',
    (voice, code) => {
      expect(voice in VOICES).toBe(true)
      const entryName = `band/${voice}`
      const inv = inspect({ [entryName]: code })
      expect(inv.entries[entryName]?.fault).toBeUndefined()
      expect(inv.entries[entryName]?.missing).toEqual([])
      expect(usage({ [entryName]: code })).toContain(`voice/${voice}@1`)
      expect(playerProfile('full').has(`voice/${voice}@1`)).toBe(true)
      expect(playerProfile('audio-only').has(`voice/${voice}@1`)).toBe(true)
    },
  )

  it('confirms all stdlib voices and procedural visual layers have zero collisions across stdlib tables and the 15-scape corpus', () => {
    const addedVoices = new Set(['rhodes', 'organ', 'rim', 'tom', 'brass', 'marimba', 'shaker', 'arp'])
    const addedLayers = new Set(['particles', 'stars', 'ribbons', 'grid'])
    for (const name of addedVoices) {
      expect(name in VOICES).toBe(true)
      expect(name in LAYERS).toBe(false)
      expect(name in OPS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
    }
    for (const name of addedLayers) {
      expect(name in LAYERS).toBe(true)
      expect(name in VOICES).toBe(false)
      expect(name in OPS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
      expect(playerProfile('full').has(`layer/${name}@1`)).toBe(true)
    }

    const addedAll = new Set([...addedVoices, ...addedLayers])
    type Corpus = { blobs: Record<string, string>; entries: { branch: string; path: string; sha256: string }[] }
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, 'utf8')) as Corpus
    const collisions: string[] = []
    const visit = (branch: string, entryName: string, ast: Ast): void => {
      if (typeof ast === 'string' && addedAll.has(ast)) collisions.push(`${branch}:${entryName}:${ast}`)
      else if (isList(ast)) for (const item of ast) visit(branch, entryName, item)
    }
    for (const entry of corpus.entries) {
      if (!entry.path.startsWith('content/') || !entry.path.endsWith('.pal')) continue
      const entryName = entry.path.slice('content/'.length, -'.pal'.length)
      if (addedAll.has(entryName) || (entryName.startsWith('words/') && addedAll.has(entryName.slice(6)))) {
        collisions.push(`${entry.branch}:${entryName}`)
      }
      try {
        visit(entry.branch, entryName, parse(corpus.blobs[entry.sha256]!.trim()))
      } catch {
        /* Ignore invalid corpus entries */
      }
    }
    expect(collisions).toEqual([])
  })
})
