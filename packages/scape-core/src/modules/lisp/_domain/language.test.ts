import { describe, expect, it } from 'vitest'
import { LispError, parse, print, show, type Ast, type Span } from './parse.ts'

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

describe('the reader', () => {
  it('reads a number with an exponent', () => {
    expect(parse('1e-7')).toBe(1e-7)
    expect(parse('(* -2.5E+3 .5e1)')).toEqual(['*', -2500, 5])
    expect(parse('(a -2.5 .5)')).toEqual(['a', -2.5, 0.5])
    expect(parse('1e')).toBe('1e')
  })

  it('reads a quote, a backslash, a new line and a tab in a text', () => {
    expect(parse('"say \\"hi\\" \\\\ \\n\\t"')).toEqual({ text: 'say "hi" \\ \n\t' })
    const spans = new Map<string, Span>()
    parse('(a "x\\"y")', { spans })
    expect(spans.get('/1')).toEqual({ start: 3, end: 9 })
  })

  it('gives the place of each form in the source', () => {
    const spans = new Map<string, Span>()
    parse('(a "b c" (d 1))', { spans })
    expect(Object.fromEntries(spans)).toEqual({
      '': { start: 0, end: 15 },
      '/0': { start: 1, end: 2 },
      '/1': { start: 3, end: 8 },
      '/2': { start: 9, end: 14 },
      '/2/0': { start: 10, end: 11 },
      '/2/1': { start: 12, end: 13 },
    })
  })

  it('refuses an unknown escape, a text with no end and a number that is too large', () => {
    expect(() => parse('"a \\q"')).toThrow(LispError)
    expect(() => parse('"a \\')).toThrow(LispError)
    expect(() => parse('1e999')).toThrow('too large')
  })
})

describe('print', () => {
  it('gives each number back exactly, where show rounds it', () => {
    expect(show(0.0004)).toBe('0')
    expect(print(0.0004)).toBe('0.0004')
    expect(print(1e-7)).toBe('1e-7')
    expect(print(1e21)).toBe('1e+21')
    expect(print(-0)).toBe('-0')
  })

  it('gives back each number', () => {
    for (const value of numbers(4000)) {
      const back = parse(print(value))
      if (!Object.is(back, value)) expect([print(value), back]).toEqual([value, value])
    }
  })

  it('keeps a text whole: a quote cannot add an item to a record', () => {
    const record: Ast = ['idea', ':text', { text: 'it is "good" :previous "x' }, ':count', 3]
    expect(parse(print(record))).toEqual(record)
  })

  it('refuses a form that the language cannot hold', () => {
    expect(() => print(Number.NaN)).toThrow(LispError)
    expect(() => print(Number.POSITIVE_INFINITY)).toThrow(LispError)
    expect(() => print('two words')).toThrow(LispError)
    expect(() => print('')).toThrow(LispError)
    expect(() => print('(a')).toThrow(LispError)
    expect(() => print('12')).toThrow(LispError)
    expect(() => print('1e-7')).toThrow(LispError)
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
    for (const source of sources) {
      const form = parse(source)
      expect(same(parse(print(form)), form)).toBe(true)
    }
  })
})
