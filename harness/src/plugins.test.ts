import { describe, expect, it } from 'vitest'
import { VOICES } from '../../plugins/index.ts'
import { rings } from '../../plugins/rings.ts'
import { registerPlugins } from './plugins'
import { groupsOf, layersOf, sourceOf } from './core/forms'
import { compilePicture } from './lisp/compile'
import { parse } from './lisp/parse'

const empty = {
  lookup: () => undefined,
  isImage: () => false,
  isModel: () => false,
  isVideo: () => false,
  isWord: () => false,
}

describe('Scape plugins', () => {
  it('uses the same layer defaults for compilation and generated edits', () => {
    const source = sourceOf('(stack (garden) (rings))')
    const group = layersOf(source.form).find((g) => g.title === 'rings')!
    expect(group.fields.map((f) => [f.key, f.value])).toEqual([
      ['speed', 0.25],
      ['glow', 0.6],
    ])
    const speed = group.fields[0]!
    const edit = source.change(speed.path, 0.75, speed.insert)
    expect(edit).toBe('(stack (garden) (rings :speed 0.75))')
    expect(compilePicture(source.form, empty, [], []).wgsl).toContain('u.beat.w * 0.25')
    expect(compilePicture(parse(edit), empty, [], []).wgsl).toContain('u.beat.w * 0.75')
    expect(() => compilePicture(parse('(rings :foo 1)'), empty, [], [])).toThrow(/rings/)
  })
  it('exposes the controls of each registered voice', () => {
    for (const [name, voice] of Object.entries(VOICES)) {
      const fields = groupsOf('band/test', parse('(' + name + ' :notes (0 .))'))[0]!.fields.map((f) => f.key)
      expect(fields).toEqual(expect.arrayContaining([...voice.controls]))
      for (const { key } of voice.parameters ?? []) expect(fields).toContain(key)
      expect(fields.includes('pitch')).toBe(voice.base !== undefined)
      expect(fields.includes('octave')).toBe(voice.base !== undefined)
      expect(new Set(fields).size).toBe(fields.length)
    }
  })
  it('refuses ambiguous registrations', () => {
    const voice = VOICES.kick!
    const param = { key: 'level', min: 0, max: 1, fallback: 0 }
    expect(() => registerPlugins({ voices: { test: { ...voice, parameters: [param] } } })).toThrow(/parameter/)
    expect(() =>
      registerPlugins({ voices: { test: { ...voice, parameters: [{ ...param, key: 'speed', max: -1 }] } } }),
    ).toThrow(/parameter/)
    expect(() => registerPlugins(rings, rings)).toThrow(/duplicate/)
    expect(() => registerPlugins(rings, { voices: { rings: voice } })).toThrow(/duplicate/)
    expect(() => registerPlugins({ voices: { cos: voice } })).toThrow(/duplicate/)
  })
})
