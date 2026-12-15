import { describe, expect, it } from 'vitest'
import { controlsOf, inspect, related } from './inspect'
import { propose, sharedInput } from './edit'
import { gesture } from './gesture'
import { parse, splitArguments } from '../lisp/parse'
import { evalNumber } from '../lisp/eval'
import { patchOf } from './synth'
import { groupsOf, layersOf, sourceOf } from './forms'

const files = import.meta.glob('../../shows/**/*.pal', { eager: true, query: '?raw', import: 'default' }) as Record<
  string,
  string
>
const media = Object.keys(
  import.meta.glob('../../shows/**/*.{png,jpg,webp,svg,gif,flac,ogg,mp3,wav,m4a,glb,obj,stl,mp4,webm}'),
)
function saved(name: string) {
  const prefix = '../../shows/' + name + '/'
  const texts = Object.fromEntries(
    Object.entries(files)
      .filter(([f]) => f.startsWith(prefix))
      .map(([key, text]) => [key.slice(prefix.length, -4), text]),
  )
  const assets = media.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).replace(/\.[^.]+$/, ''))
  return { texts, assets }
}

describe('portable Scape descriptions', () => {
  it.each(['inhale', 'ebb', 'aurora', 'horse-dream', 'thermae', 'teutoburg', 'western'])(
    'reads all of %s without a browser',
    (name) => {
      const { texts, assets } = saved(name)
      const inv = inspect(texts, {}, assets)
      expect(Object.keys(inv.entries).length).toBeGreaterThan(0)
      expect(
        Object.values(inv.entries)
          .filter((c) => c.missing.length || c.fault)
          .map((c) => [c.name, c.missing, c.fault]),
      ).toEqual([])
      const ids = controlsOf(inv).map((c) => c.id)
      expect(new Set(ids).size).toEqual(ids.length)
    },
  )
  it('traces both directions without collecting siblings in an export', () => {
    const inv = inspect(saved('aurora').texts)
    expect(related(inv, 'band/pad', 'reads')).toEqual(['synth/veil', 'control/light'])
    expect(related(inv, 'control/light', 'usedBy')).toEqual([
      'picture',
      'synth/glass',
      'synth/veil',
      'band/bells',
      'band/pad',
    ])
    const cyc = inspect({
      'control/a': 'control/b',
      'control/b': 'control/a',
      'play/horn': '(sample assets/horn :when (x .))',
    })
    expect(related(cyc, 'control/a', 'reads')).toEqual(['control/b'])
    expect(cyc.entries['play/horn']?.missing).toEqual(['assets/horn'])
  })
  it('ignores quoted text, waveform choices and built-in signals', () => {
    const inv = inspect({
      'synth/test': '(synth (osc sine :level (* beat control/x)))',
      'control/x': '0.6',
      sine: '0.3',
      beat: '0.4',
      label: '"control/x"',
    })
    expect(inv.entries['synth/test']?.reads).toEqual(['control/x'])
    expect(inv.entries.label?.reads).toEqual([])
  })
  it('describes the new pan effect, including omitted values, from the reader', () => {
    const text = '(synth (osc sine) (pan))'
    const controls = controlsOf(inspect({ 'synth/n': text })).filter((c) => c.group.endsWith('pan'))
    expect(controls.map((c) => [c.key, c.current, c.unit])).toEqual([
      ['position', 0, ''],
      ['depth', 0.5, ''],
      ['rate', 0.25, 'Hz'],
    ])
    const edit = propose({ 'synth/n': text }, controls[2]!.id, 1.25, 'local')
    expect(patchOf(parse(edit.after), { signals: {}, lookup: () => undefined }).effects[0]).toMatchObject({
      kind: 'pan',
      rate: 1.25,
    })
  })
  it('uses the tempo range and units of the transport', () => {
    const [tempo] = controlsOf(inspect({ tempo: '96' }))
    expect(tempo).toMatchObject({ min: 40, max: 220, step: 1, unit: 'bpm', current: 96 })
  })
  it('can edit a linked harmonic and leave the other harmonics in place', () => {
    const bell = { 'synth/bell': '(synth (osc table (1 control/tone -0.2)))', 'control/tone': '0.5' }
    const field = controlsOf(inspect(bell)).find((c) => c.key === 'H2')!
    expect(field).toMatchObject({ path: '/1/2/1', current: 0.5, step: 0.01, min: -1, max: 1 })
    expect(propose(bell, field.id, 0.25, 'local').after).toBe('(synth (osc table (1 (+ control/tone -0.25) -0.2)))')
    expect(propose(bell, field.id, 0.25, 'shared').after).toBe('0.25')
  })
  it('offers a positional amount on implicit mist and keeps comments', () => {
    const source = sourceOf('(stack (mist ; a\n) (steam) (columns :width 0.2))')
    const amounts = layersOf(source.form).flatMap((g) => g.fields.filter((f) => f.key === 'amount'))
    expect(amounts.map((f) => f.value)).toEqual([0.5, 0.5, 0.7])
    const a = amounts[0]!
    expect(source.change(a.path, 0.9, a.insert)).toContain('(mist ; a\n 0.9)')
  })
  it('rejects ambiguous keys in both the board and the reader', () => {
    const expr = ['saw', ':level', 0.2, ':level', 0.8]
    expect(() => splitArguments(expr.slice(1))).toThrow(/twice/)
    expect(() => groupsOf('band/one', expr)).toThrow(/twice/)
  })
})

describe('playable edits', () => {
  const { texts } = saved('aurora')
  const inv = inspect(texts)
  const field = controlsOf(inv).find((c) => c.key === 'cutoff')!
  it('discovers the cutoff and the input without knowing the synth name', () => {
    expect(field).toMatchObject({ current: 1290, unit: 'Hz', timing: 'note', reads: ['control/light'] })
    expect(sharedInput(inv, field)).toMatchObject({ name: 'control/light', min: 300, max: 2100 })
  })
  it('can hear either version and restore the exact original bytes', () => {
    const local = propose(texts, field.id, 1740, 'local')
    const shared = propose(texts, field.id, 1740, 'shared')
    expect(local.after).toBe(texts['synth/veil']!.replace('+ 300', '+ 750'))
    expect(local.differences.map((d) => d.control.entry)).toEqual(['synth/veil'])
    expect(shared.after.trim()).toBe('0.8')
    expect(shared.differences.find((d) => d.control.key === 'fm')?.next).toBeCloseTo(2.4)
    expect(shared.differences.find((d) => d.control.entry === 'picture')?.next).toBeCloseTo(0.8)
    for (const edit of [local, shared]) {
      const updated = { ...texts, [edit.name]: edit.after }
      expect(controlsOf(inspect(updated)).find((c) => c.id === field.id)?.current).toBe(1740)
      expect({ ...updated, [edit.name]: edit.before }).toEqual(texts)
    }
  })
  it('keeps precision when the input scales to thousands of hertz', () => {
    const plan = propose(texts, field.id, 1741, 'shared')
    const next = inspect({ ...texts, [plan.name]: plan.after })
    expect(controlsOf(next).find((c) => c.id === field.id)?.current).toBeCloseTo(1741, 6)
  })
  it('keeps the exact duration of a sixteenth note', () => {
    const take = parse(
      gesture([
        { bar: 0, value: 0 },
        { bar: 1 / 16, value: 1 },
      ]),
    )
    expect(evalNumber(take, { signals: { bars: 1 / 16 }, lookup: () => undefined })).toBe(1)
  })
  it('will not guess a nonlinear inverse, extrapolate or flatten a link', () => {
    const nonlinear = { 'control/x': '0.5', 'synth/a': '(synth (osc sine :level (* control/x control/x)))' }
    const inv2 = inspect(nonlinear)
    const c = inv2.entries['synth/a']!.controls.find((f) => f.key === 'level')!
    expect(sharedInput(inv2, c)).toBeUndefined()
    expect(() => propose(nonlinear, c.id, 0.8, 'shared')).toThrow()
    expect(propose(nonlinear, c.id, 0.8, 'local').after).toContain('(+ (* control/x control/x) 0.55)')
    expect(() => propose(texts, field.id, 14000, 'shared')).toThrow()
    expect(() => propose(texts, field.id, NaN, 'local')).toThrow()
  })
  it('records a movement as readable Lisp that follows bar time and holds its final value', () => {
    const form = parse(
      gesture([
        { bar: 0, value: 0.55 },
        { bar: 2, value: 0.8 },
        { bar: 4, value: 0.4 },
      ]),
    )
    const at = (bars: number) => evalNumber(form, { signals: { bars }, lookup: () => undefined })
    expect(at(0)).toBe(0.55)
    expect(at(1)).toBeCloseTo(0.675)
    expect(at(2)).toBeCloseTo(0.8)
    expect(at(3)).toBeCloseTo(0.6)
    expect(at(8)).toBeCloseTo(0.4)
    expect(() => gesture([])).toThrow()
  })
})
