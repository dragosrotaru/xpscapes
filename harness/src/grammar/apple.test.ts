import { expect, it } from 'vitest'
import { grammar } from './grammar.ts'
import { generate } from './model.ts'
import { appleModel } from './apple.ts'

it('derives the on-device field constraints from the current grammar', async () => {
  const { vocabulary } = grammar('number', 2)
  const number = appleModel(async ({ fields }) => {
    expect(fields[0]).toEqual({
      name: 'operation',
      choices: Object.keys(vocabulary.operators).filter((name) => vocabulary.operators[name]!.max === 1),
    })
    expect(fields[1]).toEqual({
      name: 'signal',
      choices: [...vocabulary.signals, ...Object.keys(vocabulary.constants)],
    })
    return { operation: 'sin', signal: 'bars' }
  })
  const picture = appleModel(async ({ fields }) => {
    expect(fields[0]).toEqual({
      name: 'layer',
      choices: Object.keys(vocabulary.layers).filter((name) => vocabulary.layers[name]!.amount !== null),
    })
    return { layer: 'mist', amount: 'kick' }
  })
  const synth = appleModel(async ({ fields }) => {
    expect(fields[0]).toMatchObject({ name: 'wave', choices: expect.arrayContaining(['sine', 'square']) })
    expect(fields[1]).toEqual({ name: 'level', minimum: 0, maximum: 1 })
    return { wave: 'sine', level: 0.5 }
  })
  expect((await generate(number, '', 'number', 2)).source).toBe('(sin bars)')
  expect((await generate(picture, '', 'picture', 2)).source).toBe('(stack (mist kick))')
  expect((await generate(synth, '', 'synth', 2)).source).toBe('(synth (osc sine :level 0.5))')
})
it('rejects replies that omit or change the constrained fields', async () => {
  for (const value of [
    { wave: 'sine' },
    { wave: 'sine', level: 2 },
    { wave: 'sine', level: 0.2, other: 1 },
    { wave: 'unknown', level: 0 },
  ]) {
    await expect(
      generate(
        appleModel(async () => value),
        '',
        'synth',
        2,
      ),
    ).rejects.toThrow()
  }
})
