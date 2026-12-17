import type { Scope } from '@xpscapes/scape-core/lisp/eval'
import { LispError } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from './env.ts'
import { patchOf, type Patch } from '@xpscapes/plugins/synthesis'
export { patchOf, type Patch } from '@xpscapes/plugins/synthesis'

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
