import { describe, expect, it } from 'vitest'
import { LispError, parse, print, show, type Ast, type Language, type Span } from './parse.ts'

/** Repeatable numbers for the tests. */
function random(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

/** Numbers of each size, with all their bits: tiny, huge, with many digits, and -0. */
function numbers(count: number): number[] {
  const next = random(7)
  const view = new DataView(new ArrayBuffer(8))
  const out = [0, -0, 1, -1, 0.0004, 0.1 + 0.2, 1e21, 1e-7, 123456.789, 5e-324, Number.MAX_VALUE, 2 ** 53 + 2]
  while (out.length < count) {
    view.setUint32(0, next())
    view.setUint32(4, next())
    const value = view.getFloat64(0)
    if (Number.isFinite(value)) out.push(value)
    out.push((next() / 2 ** 32 - 0.5) * 10 ** ((next() % 40) - 20))
  }
  return out
}

function same(a: Ast, b: Ast): boolean {
  if (typeof a === 'number') return typeof b === 'number' && Object.is(a, b)
  return JSON.stringify(a) === JSON.stringify(b)
}

describe('language 1 keeps its meaning', () => {
  it('reads an exponent as a word, and ends a text at the next quote', () => {
    expect(parse('1e-7')).toBe('1e-7')
    expect(parse('(a 1E5 -2.5 .5)')).toEqual(['a', '1E5', -2.5, 0.5])
    expect(parse('"a \\ b"')).toEqual({ text: 'a \\ b' })
    expect(() => parse('"a \\"b"')).toThrow('closing quote')
  })

  it('gives each form the same place in the source as before', () => {
    const spans = new Map<string, Span>()
    parse('(a "b c" (d 1))', spans)
    expect(Object.fromEntries(spans)).toEqual({
      '': { start: 0, end: 15 },
      '/0': { start: 1, end: 2 },
      '/1': { start: 3, end: 8 },
      '/2': { start: 9, end: 14 },
      '/2/0': { start: 10, end: 11 },
      '/2/1': { start: 12, end: 13 },
    })
    const options = new Map<string, Span>()
    parse('(a "b c" (d 1))', { spans: options })
    expect(options).toEqual(spans)
  })
})

describe('language 2', () => {
  it('reads a number with an exponent', () => {
    expect(parse('1e-7', { language: 2 })).toBe(1e-7)
    expect(parse('(* -2.5E+3 .5e1)', { language: 2 })).toEqual(['*', -2500, 5])
    expect(parse('1e', { language: 2 })).toBe('1e')
  })

  it('reads a quote, a backslash, a new line and a tab in a text', () => {
    expect(parse('"say \\"hi\\" \\\\ \\n\\t"', { language: 2 })).toEqual({ text: 'say "hi" \\ \n\t' })
    const spans = new Map<string, Span>()
    parse('(a "x\\"y")', { language: 2, spans })
    expect(spans.get('/1')).toEqual({ start: 3, end: 9 })
  })

  it('refuses an unknown escape, a number that is too large and an unknown language', () => {
    expect(() => parse('"a \\q"', { language: 2 })).toThrow(LispError)
    expect(() => parse('"a \\', { language: 2 })).toThrow(LispError)
    expect(() => parse('1e999', { language: 2 })).toThrow('too large')
    expect(() => parse('1', { language: 3 as Language })).toThrow('not known')
  })
})

describe('print', () => {
  it('gives each number back exactly, where show rounds it', () => {
    expect(show(0.0004)).toBe('0')
    expect(print(0.0004)).toBe('0.0004')
    expect(print(1e-7)).toBe('0.0000001')
    expect(print(1e-7, 2)).toBe('1e-7')
    expect(print(1e21)).toBe('1000000000000000000000')
    expect(print(-0)).toBe('-0')
  })

  it('gives back each number in both languages', () => {
    for (const language of [1, 2] as const) {
      for (const value of numbers(4000)) {
        const back = parse(print(value, language), { language })
        if (!Object.is(back, value)) expect([language, print(value, language), back]).toEqual([language, value, value])
      }
    }
  })

  it('keeps a text whole: a quote cannot add an item to a record', () => {
    const record: Ast = ['idea', ':text', { text: 'it is "good" :previous "x' }, ':count', 3]
    const text = print(record, 2)
    expect(parse(text, { language: 2 })).toEqual(record)
    expect(() => print(record, 1)).toThrow('Use language 2')
  })

  it('refuses a form that the language cannot hold', () => {
    expect(() => print(Number.NaN)).toThrow(LispError)
    expect(() => print(Number.POSITIVE_INFINITY, 2)).toThrow(LispError)
    expect(() => print('two words')).toThrow(LispError)
    expect(() => print('')).toThrow(LispError)
    expect(() => print('(a')).toThrow(LispError)
    expect(() => print('12')).toThrow(LispError)
    expect(() => print('1e-7', 2)).toThrow(LispError)
    expect(print('1e-7', 1)).toBe('1e-7')
  })

  it('gives back the forms of a Scape', () => {
    const sources = [
      '(stack scene (kaleid 6 (garden)) (mist look/mist))',
      '(synth (osc saw :detune 0.07) (filter :cutoff (+ 300 (* 1800 control/light))) (env 0.01 0.3 0.6 1.2))',
      '(x . . .  . . . x  . . x .  . . . .)',
      '(define glow :amount (range 0 1 0.5 0.01 "share") (* amount (+ 0.2 kick)))',
      '(song (part intro 4) (part main 16))',
      '"A text, with commas; and a semicolon."',
      '(mod -1 4)',
    ]
    for (const language of [1, 2] as const) {
      for (const source of sources) {
        const form = parse(source, { language })
        expect(same(parse(print(form, language), { language }), form)).toBe(true)
      }
    }
  })
})
