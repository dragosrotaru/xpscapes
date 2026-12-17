import { LispError } from '../scape-core/src/modules/lisp/_domain/parse.ts'
import type { ScapePlugin } from '../scape-core/src/modules/scape/_domain/plugins.ts'

const defaults = { speed: 0.25, glow: 0.6 }

export const rings: ScapePlugin = {
  layers: {
    rings: {
      defaults,
      compile(c, args) {
        if (args.plain.length || [...args.named.keys()].some((key) => !Object.hasOwn(defaults, key)))
          throw new LispError('Use (rings :speed 0.25 :glow 0.6).')
        const speed = c.number(args.named.get('speed') ?? defaults.speed)
        const glow = c.number(args.named.get('glow') ?? defaults.glow)
        return `let phase = length(p) * 6.0 - u.beat.w * ${speed};
  let band = pow(0.5 + 0.5 * cos(6.2831853 * phase), 14.0);
  return vec4f(u.col3.rgb * band * max(0.0, ${glow}), 0.0);`
      },
    },
  },
}
