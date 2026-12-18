import { evalNumber, patternAt } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/eval.ts'
import { parse, splitArguments, isList } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import { usage } from '../../../../../../packages/scape-core/src/modules/scape/_domain/capabilities.ts'
import { inspect, related } from '../../../../../../packages/scape-core/src/modules/scape/_domain/inspect.ts'
import { SCALES } from '../../../../../../packages/scape-core/src/modules/scape/_domain/state.ts'
import { pack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { borrow } from '../../../../../../packages/scape-core/src/modules/package/_domain/reuse.ts'
import { patchOf } from '../../../../../../packages/plugins/synthesis/patch.ts'

export const cutoff = '(+ 300 (* 1800 control/glow))'
export const eye = '(+ 0.1 (* 0.2 control/glow))'
export const defaults = { glow: 0.55, tempo: 120, showGlow: false }
export const glowLabel = '(move 0 -0.65 (text "Glow {}" :value control/glow :digits 2 :size 0.09 :mono 1 :box 0.8))'

const pathOf = (name: string) => (name === 'scape' ? 'scape.pal' : 'content/' + name + '.pal')

// The lesson and the download share these files. Never package a visitor's working tree.
export function iris({ glow, tempo, showGlow = false } = defaults) {
  const texts: Record<string, string> = {
    'control/glow': String(glow),
    'synth/prism': `(synth
  (osc triangle :level 0.8)
  (osc saw :octave 1 :level 0.35)
  (filter lowpass
    :cutoff ${cutoff})
  (env :attack 0.01 :decay 0.18
       :sustain 0.45 :release 0.3))`,
    'band/keys': `(synth/prism
  :notes (0 . . . 4 . . . 7 . . . 2 . . .)
  :gate 3 :level 0.45)`,
    picture: `(stack
  (oculus :panels 18
    :eye ${eye})
  (rings :glow control/glow)
  (mist control/glow)${showGlow ? `\n  ${glowLabel}` : ''})`,
    tempo: String(tempo),
  }
  const required = usage(texts)
  const header = `(scape "Iris"
  :language 2
  :requires (${required.join('\n             ')}))`
  const forms = new Map(Object.entries(texts).map(([key, text]) => [key, parse(text)]))
  const scope = { signals: {}, lookup: (key: string) => forms.get(key) }
  const inventory = inspect(texts, {}, [])
  const patch = patchOf(scope.lookup('synth/prism'), scope)
  const band = scope.lookup('band/keys')
  if (!band || !isList(band)) throw Error('Missing Iris pattern.')
  const { named } = splitArguments(band.slice(1))
  const degrees = Array.from({ length: 16 }, (_, i) => patternAt(named.get('notes')!, i, scope))
  return {
    glow,
    tempo,
    showGlow,
    patch,
    degrees,
    gate: evalNumber(named.get('gate')!, scope),
    level: evalNumber(named.get('level')!, scope),
    hz: Math.round(evalNumber(parse(cutoff), scope)),
    radius: evalNumber(parse(eye), scope),
    entries: { ...texts, scape: header } as Record<string, string>,
    pathOf,
    dependencies: (key: string, direction: 'reads' | 'usedBy') => related(inventory, key, direction),
    controls: (key: string) => inventory.entries[key]?.controls ?? [],
    inventory,
    scope,
  }
}

export type Iris = ReturnType<typeof iris>

// Audition just the keys on the default A Phrygian scale, without the full player's mixer.
export function notes(piece: Iris) {
  const stepSeconds = 15 / piece.tempo
  return piece.degrees.flatMap((degree, step) =>
    degree < 0
      ? []
      : [
          {
            offset: step * stepSeconds,
            note: {
              midi: 57 + SCALES.phrygian.semitones[degree % 7]! + 12 * Math.floor(degree / 7),
              stepSeconds,
              gate: piece.gate,
              accent: false,
              slide: false,
              tone: 0.5,
              decay: 0.5,
              drive: 0.4,
              res: 0.3,
              chord: [],
              seconds: 16 * stepSeconds,
              down: false,
              parameters: {},
            },
          },
        ],
  )
}

export function irisFiles(piece: Iris) {
  const encoder = new TextEncoder()
  return new Map(Object.entries(piece.entries).map(([key, text]) => [piece.pathOf(key), encoder.encode(text + '\n')]))
}

export async function archive(piece: Iris) {
  const { id, data } = await pack(irisFiles(piece))
  const part = await borrow(data, 'synth/prism', { pin: id })
  return { data, id, part: part.id, paths: [...part.files.keys()] }
}
