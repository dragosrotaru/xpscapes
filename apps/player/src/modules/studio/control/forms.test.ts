import { describe, expect, it } from 'vitest'
import { parse } from '@xpscapes/scape-core/lisp/parse'
import { groupsOf, sourceOf } from '@xpscapes/scape-core/scape/forms'
import { patchOf } from '../live/synth.ts'

describe('controls from forms', () => {
  it('edits one of two equal values without changing comments or references', () => {
    const text =
      '; 0.5\n(synth (osc saw :level 0.5)\n (osc sine :level 0.5) (filter lowpass :cutoff (* 200 control/light)))'
    const source = sourceOf(text)
    const groups = groupsOf('synth/test', source.form)
    const field = groups[1]!.fields.find((x) => x.key === 'level')!
    expect(source.change(field.path, 0.7)).toBe(text.replace('sine :level 0.5', 'sine :level 0.7'))
    expect(groups[2]!.fields[0]!.value).toEqual(['*', 200, 'control/light'])
    expect(source.change('/3/3/1', 400)).toBe(text.replace('200', '400'))
  })
  it('adds the missing level inside the oscillator', () => {
    const source = sourceOf('(synth (osc saw) (env))')
    const field = groupsOf('synth/test', source.form)[0]!.fields.find((x) => x.key === 'level')!
    expect(field.value).toBe(1)
    const text = source.change(field.path, 0.37, field.insert)
    expect(text).toBe('(synth (osc saw :level 0.37) (env))')
    expect(patchOf(parse(text), { signals: {}, lookup: () => undefined }).sources[0]).toMatchObject({ level: 0.37 })
  })
  it('reads track level separately from mixer trim', () => {
    const fields = groupsOf('band/bass', parse('(synth/pulse :notes (0 .) :level 0.38)'))[0]!.fields
    expect(fields.find((x) => x.key === 'level')?.value).toBe(0.38)
    expect(fields.find((x) => x.key === 'pan')?.min).toBe(-1)
  })
  it('preserves quoted text and edits the top level', () => {
    expect(sourceOf('(text "12 ; ()" 12)').change('/2', 5)).toBe('(text "12 ; ()" 5)')
    expect(sourceOf('; light\n.55').change('', 0.8)).toBe('; light\n0.8')
  })
})
