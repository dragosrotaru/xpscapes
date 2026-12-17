import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { evalNumber } from '../../lisp/_domain/eval.ts'
import { CONSTANTS } from '../../lisp/_domain/ops.ts'
import { isList, parse, type Ast } from '../../lisp/_domain/parse.ts'
import { inspect } from './inspect.ts'
import { shadowed, songWords, wordKind } from './resolve.ts'

type Corpus = { blobs: Record<string, string>; entries: { branch: string; path: string; sha256: string }[] }
const corpus = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/pal-corpus-v1.json'), 'utf8'),
) as Corpus

/** The entries of each Scape branch of the corpus, by name. */
const branches = new Map<string, Record<string, string>>()
for (const entry of corpus.entries) {
  if (!entry.path.startsWith('content/') || !entry.path.endsWith('.pal')) continue
  const texts = branches.get(entry.branch) ?? {}
  texts[entry.path.slice('content/'.length, -'.pal'.length)] = corpus.blobs[entry.sha256]!.trim()
  branches.set(entry.branch, texts)
}

/** The bare words of a form, with the same namespaces as the inspector: shapes, waveforms and parts are apart. */
function words(ast: Ast, out = new Set<string>()): Set<string> {
  if (typeof ast === 'string') {
    if (!ast.startsWith(':') && ast !== '.' && ast !== 'x' && ast !== 'step') out.add(ast)
  } else if (isList(ast)) {
    const op = ast[0]
    for (let i = 1; i < ast.length; i++) {
      if ((i === 1 && (op === 'osc' || op === 'filter')) || ast[i - 1] === ':in') continue
      words(ast[i]!, out)
    }
  }
  return out
}

describe('the resolver, the evaluator and the inspector agree on each word of the 15 Scapes', () => {
  it('has the corpus', () => {
    expect(branches.size).toBe(15)
  })

  for (const [branch, texts] of branches) {
    it(branch, () => {
      const forms = new Map<string, Ast>()
      for (const [name, text] of Object.entries(texts)) {
        try {
          forms.set(name, parse(text))
        } catch {
          /* The corpus keeps each file as it is. A fault is the editor's to show. */
        }
      }
      const lookup = (name: string) => forms.get(name)
      const song = songWords(lookup)
      // No entry hides behind a number of the music, a part of the song or a constant.
      expect(shadowed(forms.keys(), song)).toEqual([])
      const inventory = inspect(texts)
      const disagree: string[] = []
      for (const [name, form] of forms) {
        const reads = new Set([
          ...(inventory.entries[name]?.reads ?? []),
          ...(inventory.entries[name]?.controls ?? []).flatMap((c) => c.reads),
        ])
        for (const word of words(form)) {
          const kind = wordKind(word, (n) => forms.has(n), song)
          if (kind === 'entry' && !reads.has(word)) disagree.push(`${name}: the inspector misses the entry ${word}`)
          if ((kind === 'signal' || kind === 'constant') && reads.has(word))
            disagree.push(`${name}: the inspector reads ${word}, which is a ${kind}`)
          // The evaluator gives a number of the music or a constant, and finds an entry.
          const signals = { [word]: 7 }
          if (kind === 'signal' && evalNumber(word, { signals, lookup }) !== 7)
            disagree.push(`${name}: ${word} is not a signal`)
          if (kind === 'constant' && evalNumber(word, { signals: {}, lookup }) !== CONSTANTS[word])
            disagree.push(`${name}: ${word} is not a constant`)
          if (kind === 'entry') {
            try {
              evalNumber(word, { signals: {}, lookup })
            } catch (error) {
              if (String(error).includes('not a known word') && String(error).includes(`"${word}"`))
                disagree.push(`${name}: the evaluator does not find the entry ${word}`)
            }
          }
        }
      }
      expect(disagree).toEqual([])
    })
  }
})

const order = (name: string) => ['kick', 'peak', 'pi', 'glow'].includes(name)

describe('the order of a word', () => {
  it('reads a number of the music, then a part of the song, then a constant, then an entry', () => {
    const song = new Set(['peak'])
    expect(wordKind('kick', order, song)).toBe('signal')
    expect(wordKind('peak', order, song)).toBe('signal')
    expect(wordKind('pi', order, song)).toBe('constant')
    expect(wordKind('x', order, song)).toBe('place')
    expect(wordKind('glow', order, song)).toBe('entry')
    expect(wordKind('nope', order, song)).toBe('unknown')
    expect(shadowed(['kick', 'peak', 'pi', 'glow', 'song'], song)).toEqual(['kick', 'peak', 'pi'])
  })
})
