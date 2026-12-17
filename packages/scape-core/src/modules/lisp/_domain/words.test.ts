import { describe, it, expect } from 'vitest'
import { parse, type Ast } from './parse.ts'
import { compilePicture } from './compile.ts'
import { evalNumber } from './eval.ts'
import { expandWord } from './words.ts'
import { controlsOf, inspect, related } from '../../scape/_domain/inspect.ts'
import { propose } from '../../scape/_domain/edit.ts'
import {
  inherit,
  wordCurve,
  wordEntry,
  starterWord,
} from '../../../../../../apps/player/src/modules/studio/control/word.ts'
import { patchOf } from '@xpscapes/plugins/synthesis'

function scope(files: Record<string, string>, bars = 0) {
  const map = new Map<string, Ast>(Object.entries(files).map(([name, text]) => [name, parse(text)]))
  return { signals: { bars }, lookup: (s: string) => map.get(s) }
}
const breath =
  '(define breath :length (bars 4) :depth (range 0 0.5 0.4 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))'
const veil = '(synth (osc saw) (filter lowpass :cutoff (+ 300 (* 1800 control/light))))'
const files = {
  'words/breath': breath,
  'control/light': '(breath)',
  'synth/veil': veil,
  picture: '(mist control/light)',
}
function renderPicture(expr: string, inputs: Record<string, string>) {
  return compilePicture(
    parse(expr),
    { ...scope(inputs), isWord: () => false, isModel: () => false, isVideo: () => false, isImage: () => false },
    [],
    [],
  )
}

describe('numeric words', () => {
  it('uses an imported word on the musical clock', () => {
    expect(wordEntry(breath)).toBe('words/breath')
    expect(wordEntry(starterWord('drift'))).toBe('words/drift')
    for (const [bars, cutoff] of [
      [0, 480],
      [1, 1200],
      [2, 1920],
      [4, 480],
    ] as const)
      expect(patchOf(parse(veil), scope(files, bars)).effects[0]).toMatchObject({ cutoff })
    expect(evalNumber(parse('(breath :length 8)'), scope(files, 2))).toBeCloseTo(0.5)
  })
  it('uses the same expression in a shader, a shared slot and a chart', () => {
    const direct = renderPicture('(mist (breath :length 8))', files)
    expect(direct.wgsl).toContain('cos(')
    expect(direct.wgsl).toContain('u.beat.w / 8.0')
    expect(direct.slots).toEqual([])
    expect(renderPicture(files.picture, files).slots).toEqual(['control/light'])
    const series = wordCurve(parse('(breath)'), scope(files), 0)
    expect(series.points[0]).toBeCloseTo(-0.8)
    expect(series.points[32]).toBeCloseTo(0.8)
    expect(series.points[64]).toBeCloseTo(-0.8)
  })
  it('binds the argument in the caller and keeps the inner name local', () => {
    const local = scope({
      'words/outer': '(define outer :size (range 0 10 3) (+ size (inner :size (+ size 1))))',
      'words/inner': '(define inner :size (range 0 10 1) (* 2 size))',
      size: '9',
    })
    expect(evalNumber(parse('(outer)'), local)).toBe(11)
    expect(evalNumber(parse('(outer :size 2)'), local)).toBe(8)
    expect(evalNumber(parse('(inner :size (inner))'), local)).toBe(4)
  })
  it('keeps local names inside a word even if they also name a signal', () => {
    const test = scope({ 'words/motion': '(define motion :level (range 0 1 0.2) :x (range 0 1 0.1) (+ level x))' })
    expect(evalNumber(parse('(motion :x level)'), { ...test, signals: { level: 0.6 } })).toBeCloseTo(0.8)
  })
  it('keeps song section names separate from calls', () => {
    const inv = inspect({
      'words/dawn': '(define dawn 0.7)',
      song: '((dawn 8))',
      'band/a': '(saw :in (dawn) :notes (0 .))',
    })
    expect(inv.entries.song!.reads).toEqual([])
    expect(inv.entries['band/a']!.reads).toEqual([])
    expect(inv.entries.song!.fault).toBeUndefined()
  })
  it('reports a loop to the file client before export', () => {
    expect(inspect({ 'words/one': '(define one (one))' }).entries['words/one']?.fault).toMatch(/loop/)
  })
  it('bounds moving inputs for both renderers', () => {
    const args = { 'words/fadein': '(define fadein :gain (range 0 1 0.5) gain)' }
    expect(evalNumber(parse('(fadein :gain bars)'), scope(args, 4))).toBe(1)
    expect(renderPicture('(mist (fadein :gain bars))', args).wgsl).toContain('clamp(')
  })
  it('rejects cycles, unknown words and unsafe expansion size', () => {
    const circle = { 'words/one': '(define one (two))', 'words/two': '(define two (one))' }
    expect(() => evalNumber(parse('(one)'), scope(circle))).toThrow(/loop/)
    expect(() => renderPicture('(mist (one))', circle)).toThrow(/loop/)
    expect(() => expandWord(['one'], scope({ 'words/one': circle['words/one'] }).lookup)).toThrow(/two/)
    const twice = scope({ 'words/twice': '(define twice :n (range 0 10 1) (+ n n))' })
    let expr: Ast = 1
    for (let i = 0; i < 14; i++) expr = ['twice', ':n', expr]
    const call = expr
    expect(() => evalNumber(call, twice)).toThrow(/large/)
  })
  it.each([
    '(breath :side 2)',
    '(breath 8)',
    '(breath :length 2 :length 4)',
    '(breath :length 0)',
    '(breath :depth 1)',
  ])('rejects %s', (expr) => {
    expect(() => evalNumber(parse(expr), scope(files))).toThrow()
    expect(() => renderPicture('(mist ' + expr + ')', files)).toThrow()
  })
  it.each([
    '(define cos 1)',
    '(define mist 1)',
    '(define boom :n (range 1 0 1) n)',
    '(define boom :n (bars 0) n)',
    '(define boom :n (bars 1) :n (bars 2) n)',
    '(define ../bad 1)',
    '(osc sine)',
  ])('rejects an invalid import %s', (expr) => {
    expect(() => wordEntry(expr)).toThrow()
  })
  it('refreshes nested definitions when a different Scape uses the same call', () => {
    const call = parse('(outer)')
    const outer = '(define outer (inner))'
    const withInner = (n: number) => scope({ 'words/outer': outer, 'words/inner': '(define inner ' + n + ')' })
    expect(evalNumber(call, withInner(1))).toBe(1)
    expect(evalNumber(call, withInner(2))).toBe(2)
  })
})

describe('word controls and links', () => {
  it('gets controls and units from a new word without adding a view', () => {
    const custom = {
      'words/rumble': '(define rumble :pitch (range 10 100 40 1 "Hz") :grow (bars 2) (* pitch grow))',
      'control/tone': '(rumble :pitch 60)',
    }
    const fields = controlsOf(inspect(custom)).filter((c) => c.entry === 'control/tone')
    expect(fields[0]).toMatchObject({ key: 'pitch', unit: 'Hz', current: 60, min: 10, max: 100, step: 1, path: '/2' })
    expect(fields[1]).toMatchObject({ key: 'grow', insert: 'grow', unit: 'bars', current: 2 })
    expect(fields[2]?.current).toBe(120)
  })
  it('traces nested calls, skips local names, and includes the word in an export', () => {
    const defs = {
      'words/one': '(define one :levelup (range 0 1 0.5) (+ (breath) levelup control/extra))',
      'control/extra': '0.1',
      levelup: '0.3',
    }
    const inventory = inspect({ ...defs, ...files, 'control/light': '(one)' })
    expect(related(inventory, 'synth/veil', 'reads')).toEqual([
      'control/light',
      'words/one',
      'control/extra',
      'words/breath',
    ])
    expect(related(inventory, 'words/breath', 'usedBy')).toEqual([
      'words/one',
      'control/light',
      'picture',
      'synth/veil',
    ])
    expect(inspect({ 'control/light': '(gone)' }).entries['control/light']?.missing).toEqual(['words/gone'])
  })
  it('changes defaults, respects local overrides and restores inheritance', () => {
    const sample = { ...files, picture: '(mist (breath :length 8))' }
    const def = propose(sample, 'words/breath#@breath:length', 2, 'local', { bars: 2 })
    expect(def.after).toBe(breath.replace('(bars 4)', '(bars 2)'))
    expect(def.differences.some((d) => d.control.entry === 'picture')).toBe(false)
    const local = propose(sample, 'control/light#@breath:length', 8, 'local', { bars: 2 })
    expect(local.after).toBe('(breath :length 8)')
    expect(local.differences.find((d) => d.control.key === 'cutoff')?.next).toBeCloseTo(1200)
    expect(inherit(local.after, '', 'length')).toBe('(breath)')
    expect(inherit('(mist (breath :length 8 :depth 0.2))', '/1', 'length')).toBe('(mist (breath :depth 0.2))')
  })
  it('selects the right call inside a nested expression and preserves source comments', () => {
    const picture = '(stack (mist (breath)) ; unchanged\n (steam (- 1 (breath))))'
    const inv = inspect({ ...files, picture })
    const fields = inv.entries.picture!.controls.filter((c) => c.key === 'length')
    expect(fields.length).toBe(2)
    expect(fields[0]!.id).not.toBe(fields[1]!.id)
    const edit = propose({ ...files, picture }, fields[1]!.id, 6, 'local')
    expect(edit.after).toBe(picture.replace('1 (breath)', '1 (breath :length 6)'))
  })
})
