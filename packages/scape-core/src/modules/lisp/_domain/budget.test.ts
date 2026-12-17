import { describe, expect, it } from 'vitest'
import { compilePicture, type Scape } from './compile.ts'
import { budget, evalNumber, MAX_STEPS, type Scope } from './eval.ts'
import { parse, type Ast } from './parse.ts'

function forms(entries: Record<string, string>): (name: string) => Ast | undefined {
  const map = new Map(Object.entries(entries).map(([name, text]) => [name, parse(text)]))
  return (name) => map.get(name)
}

function scope(entries: Record<string, string> = {}, signals: Record<string, number> = {}): Scope {
  return { signals, lookup: forms(entries) }
}

/** `count` entries, `prefix`0 to `prefix`<count-1>. Each names the next one `width` times. The last one is `leaf`. */
function diamond(prefix: string, count: number, width: number, leaf: string): Record<string, string> {
  const entries: Record<string, string> = { [prefix + count]: leaf }
  for (let i = 0; i < count; i++)
    entries[prefix + i] = `(+ ${Array(width)
      .fill(prefix + (i + 1))
      .join(' ')})`
  return entries
}

describe('evalNumber has a limit of work', () => {
  it('computes a value whose entries name the next entry many times', () => {
    // Twelve entries, each names the next one eight times: 8^12 steps with no memory of the values.
    const start = performance.now()
    expect(evalNumber(parse('e0'), scope(diamond('e', 12, 8, '1')))).toBe(8 ** 12)
    expect(performance.now() - start).toBeLessThan(100)
  }, 2000)

  it('gives a clear fault when a value needs too many steps', () => {
    expect(() => evalNumber(parse('(+ 1 2 3)'), scope(), 0, budget(3))).toThrow('too many steps')
    expect(evalNumber(parse('(+ 1 2 3)'), scope(), 0, budget(4))).toBe(6)
    expect(MAX_STEPS).toBeGreaterThanOrEqual(10_000)
  })

  it('counts the steps of many values against one budget', () => {
    // (+ 1 2) is three steps: the list and its two numbers.
    const frame = budget(8)
    expect(evalNumber(parse('(+ 1 2)'), scope(), 0, frame)).toBe(3)
    expect(evalNumber(parse('(+ 1 2)'), scope(), 0, frame)).toBe(3)
    expect(() => evalNumber(parse('(+ 1 2)'), scope(), 0, frame)).toThrow('too many steps')
  })

  it('gives the same faults as before for a loop and for a chain that is too deep', () => {
    expect(() => evalNumber(parse('a'), scope({ a: 'b', b: 'a' }))).toThrow('loop')
    // A chain of twelve entries is not too deep. A chain of thirteen is, as before.
    expect(evalNumber(parse('e0'), scope(diamond('e', 12, 1, '2')))).toBe(2)
    expect(() => evalNumber(parse('e0'), scope(diamond('e', 13, 1, '2')))).toThrow('loop')
    // A value that is found near the top is also found deeper down, and a deeper one is computed again.
    const entries = { ...diamond('e', 13, 1, '2'), top: '(+ e1 e0)' }
    expect(() => evalNumber(parse('top'), scope(entries))).toThrow('loop')
  })

  it('gives each use of an entry the same value in a pattern rule', () => {
    expect(evalNumber(parse('(+ a a a)'), scope({ a: '(* 2 kick)' }, { kick: 0.25 }))).toBe(1.5)
  })
})

const picture: Scape = {
  lookup: forms({}),
  isImage: (name) => name === 'assets/here',
  isModel: (name) => name === 'assets/statue',
  isVideo: (name) => name === 'assets/herd',
  isWord: () => false,
}

describe('compilePicture has a limit of work', () => {
  it('compiles a picture whose entries name the next entry many times', () => {
    const scape = { ...picture, lookup: forms(diamond('look/e', 12, 8, '0.5')) }
    const start = performance.now()
    expect(compilePicture(parse('(mist look/e0)'), scape, [], []).slots).toEqual(['look/e0'])
    expect(performance.now() - start).toBeLessThan(100)
  }, 2000)

  it('finds the position deep in a chain, as before', () => {
    const scape = { ...picture, lookup: forms({ ...diamond('look/e', 5, 2, 'x'), 'look/n': '(+ look/e0 1)' }) }
    expect(() => compilePicture(parse('(mist look/n)'), scape, [], [])).toThrow('uses the position')
  })
})

describe('a picture with a file that is not here', () => {
  const source =
    '(stack (mosaic) (image assets/gone) (model assets/gone2) (video assets/gone3) assets/gone4 assets/here)'

  it('stops the compile when a person edits, as before', () => {
    expect(() => compilePicture(parse(source), picture, [], [])).toThrow('is not an image')
  })

  it('draws nothing in its place and shows the other layers when the window opens', () => {
    const images: string[] = []
    const result = compilePicture(parse(source), picture, [], images, { missing: 'empty' })
    expect(result.missing).toEqual(['assets/gone', 'assets/gone2', 'assets/gone3', 'assets/gone4'])
    expect(result.wgsl).toContain('return vec4f(0.0);')
    expect(result.wgsl).toContain('mosaic(')
    expect(images).toEqual(['assets/here'])
    expect(result.models).toEqual([])
    expect(result.videos).toEqual([])
  })

  it('still stops for a fault that is not a missing name', () => {
    expect(() => compilePicture(parse('(stak (mosaic))'), picture, [], [], { missing: 'empty' })).toThrow(
      'is not a layer',
    )
    expect(() => compilePicture(parse('(mist nope)'), picture, [], [], { missing: 'empty' })).toThrow(
      'not a known word',
    )
    expect(compilePicture(parse('(mosaic)'), picture, [], []).missing).toEqual([])
  })
})
