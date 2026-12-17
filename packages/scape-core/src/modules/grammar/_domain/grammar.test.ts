import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '@xpscapes/plugins'
import { patchOf } from '@xpscapes/plugins/synthesis/patch'
import { OPS } from '../../lisp/_domain/ops.ts'
import { parse } from '../../lisp/_domain/parse.ts'
import { check, grammar } from './grammar.ts'
import { complete, generate, stream, type Request } from './model.ts'

const sample = '[{"layer":"rings","options":{"speed":0.25,"glow":["*","kick",0.5]}},{"layer":"mist","amount":"r"}]'

describe('local generation', () => {
  it('exports the registered vocabulary with stable, versioned, data-only schemas', () => {
    const result = grammar('number', 2)
    expect(result).toMatchObject({ version: 1, language: 2, target: 'number' })
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result)
    expect(JSON.stringify(result)).toBe(JSON.stringify(grammar('number', 2)))
    expect(Object.keys(result.vocabulary.operators)).toEqual(Object.keys(OPS).toSorted())
    expect(result.vocabulary.operators['+']).toEqual({ min: 1, max: 99 })
    expect(Object.keys(result.vocabulary.layers)).toEqual(Object.keys(LAYERS).toSorted())
    expect(result.vocabulary.layers.rings?.defaults).toEqual(LAYERS.rings!.defaults)
    expect(Object.keys(result.vocabulary.voices)).toEqual(Object.keys(VOICES).toSorted())
    expect(result.vocabulary.voices.growl?.parameters).toEqual(VOICES.growl!.parameters)
    expect(() => grammar('number', 3 as 1)).toThrow(/language/i)
  })
  it('swaps two local fixture adapters without changing the prompt, constraints or compiled entry', async () => {
    const calls: Request[] = []
    const first = complete(async (request) => {
      calls.push(request)
      return sample
    })
    const second = stream(async function* (request) {
      calls.push(request)
      yield Buffer.from(sample.slice(0, 15))
      yield Buffer.from(sample.slice(15))
    })
    for (const adapter of [first, second]) {
      const result = await generate(adapter, 'Pulse the rings with the kick.', 'picture', 2)
      expect(result.source).toBe('(stack (rings :glow (* kick 0.5) :speed 0.25) (mist r))')
      expect(result.used).toEqual(['layer/mist@1', 'layer/rings@1', 'layer/stack@1'])
    }
    expect(calls[0]).toEqual(calls[1])
    expect(calls[0]).toMatchObject({ prompt: 'Pulse the rings with the kick.', schema: grammar('picture', 2).schema })
  })
  it('preserves numeric precision across readers and checks the actual evaluator', async () => {
    const model = complete(async () => '["+",1e-7,["*","bars",0.2]]')
    const one = await generate(model, '', 'number', 1)
    const two = await generate(model, '', 'number', 2)
    expect(one.source).toBe('(+ 0.0000001 (* bars 0.2))')
    expect(two.source).toBe('(+ 1e-7 (* bars 0.2))')
    expect(parse(one.source)).toEqual(parse(two.source, { language: 2 }))
    expect(() => check('["/",1,0]', 'number', 1)).toThrow(/finite/)
  })
  it('reads synth ranges from the patch reader and compiles one playable patch', async () => {
    const model = complete(
      async () =>
        '{"oscillators":[{"wave":"sine","options":{"level":0.5}}],"filter":{"type":"lowpass","options":{"cutoff":300}}}',
    )
    const result = await generate(model, '', 'synth', 1)
    expect(result.used).toEqual(['voice/synth@1'])
    const patch = patchOf(parse(result.source), { signals: {}, lookup: () => undefined })
    expect(patch.sources[0]).toMatchObject({ wave: 'sine', level: 0.5 })
    expect(patch.effects[0]).toMatchObject({ type: 'lowpass', cutoff: 300 })
  })
  it('checks each registered operator and each layer offered for generation', () => {
    for (const [name, op] of Object.entries(OPS)) {
      const args = [1, 2, 3, 4].slice(0, op.min)
      expect(check(JSON.stringify([name, ...args]), 'number', 1).source).toBe('(' + name + ' ' + args.join(' ') + ')')
      expect(() => check(JSON.stringify([name, ...args.slice(1)]), 'number', 1)).toThrow(/grammar/)
    }
    const { schema } = grammar('picture', 1)
    const layers = schema.$defs.layer!
    if (!('anyOf' in layers)) throw Error('Expected a choice of layers.')
    expect(layers.anyOf.length).toBeGreaterThan(10)
    for (const layer of layers.anyOf) {
      if (!('type' in layer) || layer.type !== 'object' || !('enum' in layer.properties.layer!))
        throw Error('Missing layer name.')
      const name = layer.properties.layer.enum[0]!
      const { defaults, amount } = LAYERS[name]!
      const entry = { layer: name, amount, options: defaults }
      expect(check(JSON.stringify([entry]), 'picture', 1).used).toContain('layer/' + name + '@1')
    }
  })
  it('rejects unknown names, extra keys, invalid arities, recursion, types and unsupported capabilities', () => {
    for (const output of [
      '"r"',
      '"constructor"',
      '"unknown"',
      '["sin",1,2]',
      '["+",1,2,3,4,5]',
      '["sin",["sin",["sin",["sin",["sin",1]]]]]',
      '1e999',
      'true',
      '{"text":"kick"}',
    ]) {
      expect(() => check(output, 'number', 1)).toThrow(/grammar/)
    }
    for (const output of [
      '[]',
      '[{"layer":"image"}]',
      '[{"layer":"rings","options":{"bad":1}}]',
      '[{"layer":"rings","__proto__":{}}]',
      '[{"layer":"rings","amount":1}]',
    ]) {
      expect(() => check(output, 'picture', 2)).toThrow(/grammar/)
    }
    for (const output of [
      '{"oscillators":[]}',
      '{"oscillators":[{"wave":"saw","options":{"level":2}}]}',
      '{"oscillators":[{"wave":"bogus"}]}',
    ]) {
      expect(() => check(output, 'synth', 2)).toThrow(/grammar/)
    }
  })
  it('checks the byte limit while streaming and keeps the local schema private from changes', async () => {
    const tooLarge = stream(async function* () {
      yield Buffer.alloc(100000, 32)
      throw Error('Read past the limit')
    })
    await expect(generate(tooLarge, '', 'number', 1)).rejects.toThrow(/size/)
    const tamper = complete(async ({ schema }) => {
      schema.$defs.n4 = { type: 'number', minimum: 0, maximum: 40000 }
      return '30000'
    })
    await expect(generate(tamper, '', 'number', 1)).rejects.toThrow(/grammar/)
  })
})
