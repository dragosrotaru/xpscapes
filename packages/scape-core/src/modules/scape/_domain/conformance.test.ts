import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse, print, type Language } from '../../lisp/_domain/parse.ts'
import { evalNumber } from '../../lisp/_domain/eval.ts'
import { header } from './header.ts'
import { compatibility, playerProfile, usage } from './capabilities.ts'
import { inspect } from './inspect.ts'
import { sourceOf } from './forms.ts'
import { LiveEnv } from '../../../../../../apps/player/src/modules/studio/live/env.ts'
import { memorySource } from './source.ts'

const vectors = JSON.parse(
  readFileSync(new URL('../../../../test-vectors/conformance-v1.json', import.meta.url), 'utf8'),
) as {
  name: string
  language: Language
  input: string
  expected?: unknown
  stage?: string
  profiles?: Record<string, number>
}[]
describe('the portable reader', () => {
  for (const v of vectors)
    it(v.name, () => {
      const read = () => parse(v.input, { language: v.language })
      if (v.name.startsWith('n_')) {
        expect(v.stage).toBe('parse')
        expect(read).toThrow()
      } else if (v.name.startsWith('i_')) {
        for (const rate of Object.values(v.profiles!))
          expect(evalNumber(read(), { signals: { 'sample-rate': rate }, lookup: () => undefined })).toBe(rate)
      } else {
        expect(v.name.startsWith('y_')).toBe(true)
        expect(read()).toStrictEqual(v.expected)
        expect(parse(print(read(), v.language), { language: v.language })).toStrictEqual(v.expected)
      }
    })
  it('reads a legacy header and checks each new field', () => {
    expect(header('(scape "Night")')).toEqual({ title: 'Night', language: 1, used: [], requires: [] })
    for (const tail of [
      ':language 3',
      ':language 2 :language 2',
      ':future 2',
      ':used (rings)',
      ':used (layer/rings@1 layer/rings@2)',
      ':requires (voice/sub@1) :used ()',
      ':requires ("voice/sub@1")',
    ])
      expect(() => header('(scape "Night" ' + tail + ')')).toThrow()
  })
  it('separates optional and required capabilities, including version and profile', async () => {
    const data = header('(scape "Night" :language 2 :used (layer/rings@1 voice/future@2) :requires (layer/rings@1))')
    expect(compatibility(data, playerProfile('audio-only')).missing).toEqual(['layer/rings@1'])
    expect(compatibility(data, playerProfile('full')).optional).toEqual(['voice/future@2'])
    expect(compatibility(data, playerProfile('hardware', ['layer/rings@1'])).missing).toEqual([])
    const next = header('(scape "Future" :requires (layer/rings@2))')
    await expect(LiveEnv.connect(memorySource({ ...next, texts: {}, media: {} }))).rejects.toThrow(/rings@2/)
    expect(usage({ picture: '(rings)', title: '"rings"' }, 1)).toContain('layer/rings@1')
  })
  it('uses the declared language for edits, preview, and a second opening', async () => {
    const data = header('(scape "Night" :language 2)')
    const texts = { 'control/light': '1e-7', label: String.raw`"say \"hello\""` }
    const source = memorySource({ ...data, texts, media: {} })
    const env = await LiveEnv.connect(source)
    expect(env.language).toBe(2)
    expect(env.form('label')).toEqual({ text: 'say "hello"' })
    expect(inspect(texts, {}, [], env.language).entries['control/light']!.controls[0]!.current).toBe(1e-7)
    const after = sourceOf(texts['control/light'], env.language).change('', 2e-7)
    const change = { name: 'control/light', before: '1e-7', after }
    env.audition(change)
    expect(env.form('control/light')).toBe(2e-7)
    env.audition()
    expect(env.form('control/light')).toBe(1e-7)
    await env.keep(change, texts)
    expect((await LiveEnv.connect(source)).form('control/light')).toBe(2e-7)
  })
})
