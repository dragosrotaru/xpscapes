import { evalNumber, type Scope } from '../lisp/eval'
import { isList, LispError, splitArguments, type Ast } from '../lisp/parse'
import type { LiveEnv } from './env'

export type Parameter = { key: string; fallback: number; min: number; max: number }
export function readBlock(form: Ast, scope: Scope, describe?: (param: Parameter) => void) {
  if (!isList(form) || typeof form[0] !== 'string') throw new LispError('Each synth block needs a name.')
  const [kind, ...items] = form
  const { plain, named } = splitArguments(items)
  const size = plain.length + named.size * 2
  function n(key: string, fallback: number, min = 0, max = 1) {
    describe?.({ key, fallback, min, max })
    const value = named.get(key)
    named.delete(key)
    const x = describe || value === undefined ? fallback : evalNumber(value, scope)
    if (!Number.isFinite(x) || x < min || x > max) throw new LispError(`:${key} must be between ${min} and ${max}.`)
    return x
  }
  function choice<T extends string>(choices: readonly T[]): T {
    const word = plain.shift()
    if (typeof word !== 'string' || !choices.includes(word as T))
      throw new LispError(`Use one of ${choices.join(', ')}.`)
    return word as T
  }
  function block() {
    switch (kind) {
      case 'osc': {
        const wave = choice(['sine', 'saw', 'triangle', 'square', 'table'] as const)
        const partials = wave === 'table' ? plain.shift() : [1]
        if (!partials || !isList(partials) || !partials.length || partials.length > 64)
          throw new LispError('A table needs 1 to 64 harmonic levels.')
        const levels = partials.map((x) => (describe ? 0 : evalNumber(x, scope)))
        if (!levels.every((x) => Number.isFinite(x) && Math.abs(x) <= 1))
          throw new LispError('Use harmonic levels from -1 to 1.')
        return {
          kind,
          wave,
          levels,
          voices: Math.round(n('voices', 1, 1, 8)),
          detune: n('detune', 0.12),
          pitch: n('pitch', 0, -48, 48) + 12 * n('octave', 0, -4, 4),
          level: n('level', 1),
          fm: n('fm', 0, 0, 12),
          ratio: n('ratio', 2, 0.125, 16),
        } as const
      }
      case 'grain': {
        const sound = plain.shift()
        if (typeof sound !== 'string') throw new LispError('A grain needs a sound entry.')
        return {
          kind,
          sound,
          position: n('position', 0.5),
          spread: n('spread', 0.1),
          size: n('size', 0.12, 0.01, 1),
          density: n('density', 16, 1, 60),
        } as const
      }
      case 'env':
        return {
          kind,
          attack: n('attack', 0.01, 0, 10),
          decay: n('decay', 0.15, 0, 10),
          sustain: n('sustain', 0.7),
          release: n('release', 0.25, 0, 15),
        } as const
      case 'filter':
        return {
          kind,
          type: choice(['lowpass', 'highpass', 'bandpass'] as const),
          cutoff: n('cutoff', 1600, 20, 20000),
          res: n('res', 0.1),
          depth: n('depth', 0, 0, 8),
          rate: n('rate', 1, 0.01, 30),
        } as const
      case 'chorus':
      case 'tremolo':
        return { kind, depth: n('depth', 0.5), rate: n('rate', 0.8, 0.01, 30) } as const
      case 'drive':
        return { kind, amount: n('amount', 0.4) } as const
      default:
        throw new LispError(`Unknown synth block "${kind}".`)
    }
  }
  const result = block()
  if (plain.length || named.size || items.length !== size) throw new LispError(`Check the arguments of "${kind}".`)
  return result
}

export function patchOf(form: Ast | undefined, scope: Scope) {
  if (!form || !isList(form) || form[0] !== 'synth' || form.length > 12)
    throw new LispError('Use (synth ...) with up to 11 blocks.')
  const blocks = form.slice(1).map((x) => readBlock(x, scope))
  const sources = blocks.filter((x) => x.kind === 'osc' || x.kind === 'grain')
  const effects = blocks.filter((x) => x.kind !== 'osc' && x.kind !== 'grain' && x.kind !== 'env')
  const envelopes = blocks.filter((x) => x.kind === 'env')
  if (!sources.length || sources.length > 4 || envelopes.length > 1 || effects.length > 6)
    throw new LispError('Use 1 to 4 sources, up to 6 effects and one optional envelope.')
  return {
    sources,
    effects,
    env: envelopes[0] ?? { attack: 0.01, decay: 0.15, sustain: 0.7, release: 0.25 },
  }
}
export type Patch = ReturnType<typeof patchOf>
const previous = new WeakMap<LiveEnv, Map<string, Patch>>()
export function readPatch(env: LiveEnv, name: string, scope: Scope) {
  let patches = previous.get(env)
  if (!patches) {
    patches = new Map()
    previous.set(env, patches)
  }
  try {
    const patch = patchOf(env.form(name), scope)
    for (const source of patch.sources)
      if (source.kind === 'grain' && !env.sound(source.sound)) throw new LispError(`Missing sound "${source.sound}".`)
    patches.set(name, patch)
    env.clear(name)
    return patch
  } catch (error) {
    env.fault(name, error)
    return patches.get(name)
  }
}
