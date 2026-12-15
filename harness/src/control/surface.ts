import { isList, type Ast } from '../lisp/parse'
import type { LiveEnv } from '../live/env'
import { fileOf, patternName } from '../live/sound'
import { SLOT_NAMES, TRACKS } from '../shared/state'

function references(form: Ast | undefined, word: string): boolean {
  return form === word || (form !== undefined && isList(form) && form.some((item) => references(item, word)))
}

/** Both windows use the same inventory. The shape depends on files, not on the current value of a knob. */
export function surfaceOf(env: Pick<LiveEnv, 'names' | 'form'>, slot: number) {
  const names = env.names()
  const entries = new Set(names)
  const under = (folder: string) => names.filter((n) => n.startsWith(folder + '/'))
  const slots = SLOT_NAMES.map((_, i) => i + 1).filter((i) => TRACKS.some((t) => entries.has(patternName(i, t))))
  const tracks = TRACKS.filter((t) => entries.has(patternName(slot, t)))
  const band = under('band')
  const players = under('play')
  const synths = under('synth')
  const picture = entries.has('picture')
  const scenes = under('scene')
  const palettes = under('palette')
  const audio = !!(slots.length || band.length || players.length || entries.has('sound/pad'))
  const clock = audio || entries.has('song')
  const used = (word: string) => names.some((n) => references(env.form(n), word))
  const transport = ['tempo', 'swing', 'key', 'scale'].filter((n) => entries.has(n) && (clock || used(n)))
  const looks = under('look').filter((n) => {
    if (n === 'look/palette' && palettes.length) return false
    if (['look/mist', 'look/columns'].includes(n)) return used(n)
    return picture || used(n)
  })
  const sound = under('sound').filter((n) => {
    if (n === 'sound/volume' && audio) return false
    if (n === 'sound/kickdepth') return tracks.includes('kick') || used(n)
    if (n === 'sound/basstone') return tracks.includes('bass') || used(n)
    return audio || used(n)
  })
  // The audio output has a master gain even before the player writes its first value.
  if (audio) sound.unshift('sound/volume')
  const shared = under('control')
  const instruments = [...band, ...players]
  const handled = new Set([
    'tempo',
    'swing',
    'key',
    'scale',
    ...under('look'),
    ...under('sound'),
    ...shared,
    ...instruments,
    ...synths,
    ...scenes,
    ...palettes,
    'scene',
    'look/palette',
    'slot',
    'picture',
    'song',
    'journey',
  ])
  for (const name of [...instruments, ...TRACKS.map(fileOf)]) {
    handled.add('level/' + name)
    handled.add('mute/' + name)
  }
  const other = names.filter((n) => !handled.has(n) && !n.startsWith('pattern/'))
  const groups = [
    { title: 'Synths', names: synths },
    { title: 'Instruments', names: instruments },
    { title: 'Arrangement', names: ['song', 'journey'].filter((n) => entries.has(n)) },
    { title: 'Layers', names: [...(picture ? ['picture'] : []), ...scenes] },
    { title: 'Colours', names: palettes },
    { title: 'Patterns', names: under('pattern') },
    { title: 'Entries', names: other },
  ].filter((section) => section.names.length)
  return {
    names,
    slots,
    tracks,
    band,
    players,
    picture,
    scenes,
    palettes,
    audio,
    clock,
    transport,
    looks,
    sound,
    shared,
    groups,
  }
}
export type Surface = ReturnType<typeof surfaceOf>

export function limits(name: string, value: number) {
  switch (name) {
    case 'tempo':
      return { min: 40, max: 220, step: 1, unit: ' bpm' }
    case 'swing':
      return { min: 0, max: 0.9, step: 0.01 }
    case 'look/auto':
      return { min: 0, max: 64, step: 1, unit: ' bars' }
    case 'look/delay':
      return { min: 0, max: 2500, step: 1, unit: ' ms' }
    case 'look/trail-turn':
    case 'look/trail-zoom':
      return { min: -0.1, max: 0.1, step: 0.001 }
    case 'look/melt':
      return { min: 0, max: 2, step: 0.001 }
  }
  const size = Math.min(Number.MAX_VALUE, Math.max(1, 10 ** Math.ceil(Math.log10(Math.abs(value) || 1))))
  return { min: value < 0 ? -size : 0, max: size, step: size / 1000 }
}
