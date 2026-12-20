import { describe, expect, it } from 'vitest'
import { parse, type Ast } from '@xpscapes/scape-core/lisp/parse'
import type { Sound } from '@xpscapes/scape-core/scape/state'
import { hitAt, inPart, noteOf, numberOf, readInstrument, TRACK_OF } from './band.ts'
import type { LiveEnv } from './env.ts'
import { readSong, sceneOfPart, songNumbers } from './song.ts'

/** A Scape with only what the band and the song read. */
function show(entries: Record<string, string>, sounds: string[] = ['assets/whinny']) {
  const faults = new Map<string, string>()
  const env = {
    form: (name: string): Ast | undefined => (name in entries ? parse(entries[name]!) : undefined),
    text: (name: string) => entries[name],
    sound: (name: string) => (sounds.includes(name) ? `/live/file/${name}.wav?v=1` : undefined),
    fault: (name: string, error: unknown) => faults.set(name, error instanceof Error ? error.message : String(error)),
    clear: (name: string) => faults.delete(name),
  } as unknown as LiveEnv
  const scope = (signals: Record<string, number> = {}) => ({ signals, lookup: env.form })
  return { env, faults, scope }
}

const SOUND = { root: 5, scale: 'aeolian' } as Sound

describe('band', () => {
  it('gives a growl its wobble and a pad its attack', () => {
    const { env, scope, faults } = show({
      'band/growl': '(growl :notes (0) :wobble (* 2 step) :res 0.6)',
      'band/pad': '(pad :notes (0) :attack 2 :chord (0 2 4))',
    })
    const growl = readInstrument(env, 'band/growl')!
    const pad = readInstrument(env, 'band/pad')!
    expect(faults.size).toBe(0)
    // The growl plays in the octave of C2 (36): F is 41.
    const low = noteOf(growl, hitAt(growl, 3, scope({ step: 3 }))!, SOUND, 0.1, scope({ step: 3 }))
    expect([low.midi, low.parameters.wobble, low.parameters.attack]).toEqual([41, 6, undefined])
    // The attack is 0 to 1, as the other sound options.
    expect(noteOf(pad, hitAt(pad, 0, scope())!, SOUND, 0.1, scope()).parameters.attack).toBe(1)
  })
  it('keeps custom parameters local to the declaring voice', () => {
    const { env, faults } = show({ 'band/bell': '(bell :notes (0) :wobble 1)' })
    expect(readInstrument(env, 'band/bell')).toBeUndefined()
    expect(faults.get('band/bell')).toMatch(/wobble/)
  })
  it('responds when a sample arrives, disappears or belongs to another Scape', () => {
    const sounds: string[] = []
    const entries = { 'band/shared': '(sample assets/horn :when (x .))' }
    const { env, faults } = show(entries, sounds)
    // Use a stable AST like LiveEnv, so a changed asset is the only invalidation.
    const form = parse(entries['band/shared'])
    Object.assign(env, { form: () => form })
    const read = () => readInstrument(env, 'band/shared')
    expect(read()).toBeUndefined()
    sounds.push('assets/horn')
    expect(read()?.sound).toBe('assets/horn')
    expect(faults.size).toBe(0)
    const other = show(entries, []).env
    Object.assign(other, { form: () => form })
    expect(readInstrument(other, 'band/shared')).toBeUndefined()
    sounds.pop()
    expect(read()).toBeUndefined()
  })
  it('reads an instrument, its options and its parts', () => {
    const { env, scope, faults } = show({ 'band/donk': '(donk :notes (. . 0 .) :level (* 2 kick) :in (peak dusk))' })
    const donk = readInstrument(env, 'band/donk')!
    expect(donk.kind).toBe('donk')
    expect(donk.parts).toEqual(['peak', 'dusk'])
    expect(numberOf(donk, 'level', 0.8, scope({ kick: 0.25 }))).toBe(0.5)
    expect(numberOf(donk, 'hall', 0.1, scope())).toBe(0.1)
    expect(faults.size).toBe(0)
  })

  it('plays an instrument only in its parts, and an instrument with no parts in each part', () => {
    const { env } = show({ 'band/a': '(kick :when (x . . .) :in (peak))', 'band/b': '(kick :when (x . . .))' })
    const a = readInstrument(env, 'band/a')!
    const b = readInstrument(env, 'band/b')!
    expect([inPart(a, { peak: 1 }), inPart(a, { peak: 0, dawn: 1 }), inPart(b, { dawn: 1 })]).toEqual([
      true,
      false,
      true,
    ])
  })

  it('gives the hit at a place of a row that is many bars long', () => {
    const { env, scope } = show({
      'band/bass': '(sub :notes (0 . . .  . . . .  . . . .  . . . .  5 . . .) :accent (x .) :slide (. x)',
      'band/hat': '(hat :when (. . x .))',
      'band/lead': '(pluck :notes (0 2 4 7) :when (= (mod step 2) 0))',
    })
    const bass = readInstrument(env, 'band/bass')
    // A form with a fault gives nothing.
    expect(bass).toBeUndefined()
    const hat = readInstrument(env, 'band/hat')!
    expect([0, 2, 6].map((place) => hitAt(hat, place, scope()) !== undefined)).toEqual([false, true, true])
    const lead = readInstrument(env, 'band/lead')!
    expect(hitAt(lead, 2, scope({ step: 2 }))).toEqual({ degree: 4, accent: false, slide: false })
    expect(hitAt(lead, 3, scope({ step: 3 }))).toBeUndefined()
  })

  it('reads the accent and the slide of a note from their rows', () => {
    const { env, scope } = show({ 'band/acid': '(acid :notes (0 . 3 5) :accent (x . . .) :slide (. . . x))' })
    const acid = readInstrument(env, 'band/acid')!
    expect(hitAt(acid, 0, scope())).toEqual({ degree: 0, accent: true, slide: false })
    expect(hitAt(acid, 1, scope())).toBeUndefined()
    expect(hitAt(acid, 7, scope())).toEqual({ degree: 5, accent: false, slide: true })
  })

  it('gives a note its pitch from the key and the scale of the Scape', () => {
    const { env, scope } = show({ 'band/stab': '(saw :notes (0 7) :octave -1 :chord (0 2 4) :gate 2 :bars 4)' })
    const stab = readInstrument(env, 'band/stab')!
    const note = noteOf(stab, hitAt(stab, 1, scope())!, SOUND, 0.1, scope())
    // The octave of a saw starts at C4 (60). F is 5 above it. One octave down, then the 7th degree: one octave up.
    expect(note.midi).toBe(65)
    // A triad of F minor: F, A flat, C.
    expect(note.chord).toEqual([0, 3, 7])
    expect(note.gate).toBe(2)
    expect(note.seconds).toBeCloseTo(6.4)
  })

  it('refuses an instrument with no kind, no pattern, an option that it does not have, or no sound file', () => {
    const { env, faults } = show({
      'band/a': '(banjo :when (x . . .))',
      'band/b': '(kick :level 0.5)',
      'band/c': '(kick :when (x . . .) :loud 1)',
      'band/d': '(sample assets/none :when (x . . .))',
      'band/e': '(sample assets/whinny :when (x . . .))',
    })
    for (const name of ['band/a', 'band/b', 'band/c', 'band/d']) expect(readInstrument(env, name)).toBeUndefined()
    expect(readInstrument(env, 'band/e')!.sound).toBe('assets/whinny')
    expect([...faults.keys()]).toEqual(['band/a', 'band/b', 'band/c', 'band/d'])
  })

  it('validates and computes notes for built-in voices rhodes, organ, rim, and tom', () => {
    const { env, scope, faults } = show({
      'band/keys': '(rhodes :notes (0 . 2 .) :chord (0 2 4) :gate 2 :tone 0.6 :decay 0.7 :drive 0.3)',
      'band/organ': '(organ :notes (0 . . .) :chord (0 2 4) :gate 4 :tone 0.5 :decay 0.4 :res 0.6)',
      'band/rim': '(rim :when (. . x .) :tone 0.7 :decay 0.25 :drive 0.2)',
      'band/tom': '(tom :notes (0 . 4 .) :tone 0.45 :decay 0.6 :drive 0.35)',
    })
    const keys = readInstrument(env, 'band/keys')!
    const organ = readInstrument(env, 'band/organ')!
    const rim = readInstrument(env, 'band/rim')!
    const tom = readInstrument(env, 'band/tom')!
    expect(faults.size).toBe(0)

    const rhodesNote = noteOf(keys, hitAt(keys, 0, scope())!, SOUND, 0.125, scope())
    // rhodes base 60 + F (root 5) = 65; F minor triad [0, 3, 7].
    expect(rhodesNote).toMatchObject({ midi: 65, chord: [0, 3, 7], gate: 2, tone: 0.6, decay: 0.7, drive: 0.3 })
    expect(TRACK_OF.rhodes).toBe('lyre')

    const organNote = noteOf(organ, hitAt(organ, 0, scope())!, SOUND, 0.125, scope())
    // organ base 48 + F (root 5) = 53.
    expect(organNote).toMatchObject({ midi: 53, chord: [0, 3, 7], gate: 4, tone: 0.5, decay: 0.4, res: 0.6 })
    expect(TRACK_OF.organ).toBe('lyre')

    const rimNote = noteOf(rim, hitAt(rim, 2, scope())!, SOUND, 0.125, scope())
    expect(rimNote).toMatchObject({ tone: 0.7, decay: 0.25, drive: 0.2 })

    const tomNote = noteOf(tom, hitAt(tom, 2, scope())!, SOUND, 0.125, scope())
    // tom base 48 + F (root 5) + 4th scale degree (7 semitones, C) = 60.
    expect(tomNote).toMatchObject({ midi: 60, tone: 0.45, decay: 0.6, drive: 0.35 })

    // Unknown custom parameter on any new voice still faults cleanly.
    const bad = show({ 'band/bad': '(rhodes :notes (0) :wobble 1)' })
    expect(readInstrument(bad.env, 'band/bad')).toBeUndefined()
    expect(bad.faults.get('band/bad')).toMatch(/wobble/)
  })

  it('validates voice/rings@1 parameters and degrades optional unsupported voices silently', () => {
    const { env, scope, faults } = show({
      'band/rings': '(rings :notes (0 . 2 .) :structure 0.3 :brightness 1.5 :damping -0.2 :position 0.4 :drive 0.25)',
    })
    const rings = readInstrument(env, 'band/rings')!
    expect(faults.size).toBe(0)
    expect(TRACK_OF.rings).toBe('lyre')
    const note = noteOf(rings, hitAt(rings, 0, scope())!, SOUND, 0.125, scope())
    // rings base 60 + F (root 5) = 65; custom parameters clamp to [0, 1].
    expect(note.midi).toBe(65)
    expect(note.parameters).toEqual({ structure: 0.3, brightness: 1, damping: 0, position: 0.4 })

    // Optional unsupported voice degrades cleanly to silent stub; undeclared typo still faults.
    const degradedShow = show({
      'band/opt': '(future-voice :notes (0 . 2 .) :custom 0.8)',
      'band/typo': '(not-a-voice :notes (0 .))',
    })
    Object.assign(degradedShow.env, { unsupported: ['voice/future-voice@1'] })
    const opt = readInstrument(degradedShow.env, 'band/opt')!
    expect(opt.degraded).toBe(true)
    expect(opt.capability).toBe('voice/future-voice@1')
    expect(hitAt(opt, 0, degradedShow.scope())).toBeUndefined()
    expect(readInstrument(degradedShow.env, 'band/typo')).toBeUndefined()
    expect(degradedShow.faults.has('band/opt')).toBe(false)
    expect(degradedShow.faults.has('band/typo')).toBe(true)
  })
})

describe('song', () => {
  it('selects the palette of a part when a journey names one', () => {
    const { env } = show({ journey: '((dawn scene/dawn fade night))' })
    expect(sceneOfPart(env, 'dawn')).toEqual({ scene: 'scene/dawn', change: 'fade', palette: 'night' })
  })
  it('gives the numbers of the part that plays', () => {
    const { env } = show({ song: '((dawn 2) (peak 4))' })
    const song = readSong(env)
    const at = (bars: number): Record<string, number> => {
      const to: Record<string, number> = {}
      songNumbers(song, bars, to)
      return to
    }
    expect(at(1)).toMatchObject({ dawn: 1, peak: 0, partbar: 1, part: 0.5 })
    expect(at(3)).toMatchObject({ dawn: 0, peak: 1, partbar: 1, part: 0.25 })
    // The song starts again after its last part.
    expect(at(7)).toMatchObject({ dawn: 1, peak: 0, partbar: 1 })
  })

  it('gives the scene of a part, and the kind of change into it', () => {
    const { env } = show({ journey: '((dawn scene/dawn) (peak scene/peak zoom))' })
    expect(sceneOfPart(env, 'dawn')).toEqual({ scene: 'scene/dawn', change: undefined })
    expect(sceneOfPart(env, 'peak')).toEqual({ scene: 'scene/peak', change: 'zoom' })
    expect(sceneOfPart(env, 'dusk')).toBeUndefined()
  })
})
