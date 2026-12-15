import { describe, expect, it } from 'vitest'
import { parse } from '../lisp/parse'
import { patchOf, readPatch } from './synth'
import type { LiveEnv } from './env'
import { readInstrument } from './band'
const scope = { signals: { step: 2 }, lookup: (name: string) => (name === 'control/light' ? 0.5 : undefined) }
describe('synth', () => {
  it('evaluates controls and keeps the order of effects', () => {
    const patch = patchOf(
      parse('(synth (osc saw :voices 3) (drive) (filter lowpass :cutoff (* 1000 control/light)) (env :attack step))'),
      scope,
    )
    expect(patch.effects.map((x) => x.kind)).toEqual(['drive', 'filter'])
    expect(patch.effects[1]).toMatchObject({ cutoff: 500 })
    expect(patch.env.attack).toBe(2)
  })
  it.each([
    '',
    '(osc bad)',
    '(osc saw :voices 9)',
    '(osc sine :fm 1 :fm 2)',
    '(osc table ())',
    '(osc sine :oops 1)',
    '(osc sine) (env) (env)',
    '(osc sine) (filter lowpass :cutoff missing)',
  ])('rejects %s', (block) => {
    expect(() => patchOf(parse(`(synth ${block})`), scope)).toThrow()
  })
  it('keeps the last sound until a valid edit', () => {
    let text = '(synth (osc sine))'
    let fault = false
    const env = {
      form: () => parse(text),
      fault: () => (fault = true),
      clear: () => (fault = false),
      sound: () => undefined,
    } as unknown as LiveEnv
    const read = () => readPatch(env, 'synth/test', scope)
    const good = read()
    expect(good).toBeDefined()
    text = '(synth (grain assets/missing))'
    expect(read()).toBe(good)
    expect(fault).toBe(true)
    text = '(synth (osc square))'
    expect(read()?.sources[0]).toMatchObject({ wave: 'square' })
    expect(fault).toBe(false)
  })
  it('loads each instrument in Aurora', () => {
    const files = import.meta.glob('../../shows/aurora/**/*.pal', {
      eager: true,
      query: '?raw',
      import: 'default',
    }) as Record<string, string>
    const text = (name: string) => files[`../../shows/aurora/${name}.pal`]
    const form = (name: string) => parse(text(name)!)
    const env = {
      text,
      form,
      clear: () => {},
      fault: (_: string, error: unknown) => {
        throw error
      },
    } as unknown as LiveEnv
    for (const track of ['pad', 'bells', 'bass']) {
      const instrument = readInstrument(env, 'band/' + track)!
      expect(readPatch(env, instrument.kind, { signals: {}, lookup: form })).toBeDefined()
    }
  })
})
