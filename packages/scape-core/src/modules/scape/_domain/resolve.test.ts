import { describe, expect, it } from 'vitest'
import { closureId } from '../../package/_domain/closure.ts'
import { closure, inspect } from './inspect.ts'
import { closureForms, type Texts } from './resolve.ts'

/** The closure ID of an entry of a Scape with no media files. */
const id = (texts: Texts, name: string) =>
  closureId({ root: name, closure: closure(inspect(texts), name), texts, files: {} })

/** The pad of Aurora, as it was found in two Scapes: the same files, and another key. */
const aurora: Texts = {
  key: 'd',
  scale: 'aeolian',
  tempo: '96',
  'control/light': '0.55',
  'synth/veil': '(synth (osc saw) (filter lowpass :cutoff (+ 300 (* 1800 control/light))))',
  'band/pad': '(synth/veil :notes (0 . 3 . 5 . 3 .))',
  picture: '(mist (+ 0.2 kick))',
}

describe('the closure of an entry', () => {
  it('differs when the same pad plays in two keys', async () => {
    const ebb = { ...aurora, key: 'e' }
    expect(await id(aurora, 'band/pad')).not.toBe(await id(ebb, 'band/pad'))
    expect(await id(aurora, 'band/pad')).toBe(await id({ ...aurora }, 'band/pad'))
    expect(await id(aurora, 'band/pad')).toMatch(/^closure2:[0-9a-f]{64}$/)
  })

  it('binds the versions of the operations that it uses', () => {
    const c = closure(inspect(aurora), 'band/pad')
    expect(closureForms(c, aurora).capabilities).toEqual(['voice/synth@1'])
  })

  it('names the settings that the player reads by convention, and keeps them apart from the copy', () => {
    const inv = inspect(aurora)
    expect(inv.entries['band/pad']?.reads).toEqual(['synth/veil'])
    expect(inv.entries['band/pad']?.context).toEqual([
      'key',
      'level/band/pad',
      'mute/band/pad',
      'scale',
      'song',
      'swing',
      'tempo',
    ])
    const c = closure(inv, 'band/pad')
    expect(c.entries).toEqual(['band/pad', 'control/light', 'synth/veil'])
    expect(c.context).toEqual(['key', 'level/band/pad', 'mute/band/pad', 'scale', 'song', 'swing', 'tempo'])
    expect(c.missing).toEqual([])
  })

  it('stays the same for a new comment or layout, and for a change elsewhere in the Scape', async () => {
    const base = await id(aurora, 'band/pad')
    expect(await id({ ...aurora, 'band/pad': '; the pad\n(synth/veil\n  :notes (0 . 3 . 5 . 3 .))' }, 'band/pad')).toBe(
      base,
    )
    expect(await id({ ...aurora, 'control/other': '0.9', picture: '(mosaic)' }, 'band/pad')).toBe(base)
    expect(await id({ ...aurora, 'control/light': '0.6' }, 'band/pad')).not.toBe(base)
  })

  it('differs when the parts of the song differ, because a row starts again in each part', async () => {
    const band = { ...aurora, 'band/donk': '(donk :notes (0 3 5))' }
    const two = await id({ ...band, song: '((a 1) (b 1))' }, 'band/donk')
    expect(two).not.toBe(await id({ ...band, song: '((a 2))' }, 'band/donk'))
    expect(two).not.toBe(await id(band, 'band/donk'))
  })

  it('follows a setting that is a form, and the entries that it names', async () => {
    const fast = { ...aurora, tempo: '(+ 90 (* 6 control/speed))', 'control/speed': '1' }
    expect(closure(inspect(fast), 'band/pad').context).toContain('control/speed')
    expect(await id(fast, 'band/pad')).not.toBe(await id({ ...fast, 'control/speed': '2' }, 'band/pad'))
  })

  it('gives Veil two closures in Aurora and in Inhale, where Light breathes', async () => {
    const inhale = {
      ...aurora,
      'control/light': '(breath)',
      'words/breath': '(define breath (+ 0.5 (* 0.5 (sin time))))',
    }
    expect(closure(inspect(inhale), 'synth/veil').entries).toEqual(['control/light', 'synth/veil', 'words/breath'])
    expect(closure(inspect(inhale), 'synth/veil').signals).toEqual(['time'])
    expect(await id(aurora, 'synth/veil')).not.toBe(await id(inhale, 'synth/veil'))
  })

  it('names the look, the palette by its leaf and the music for a picture', () => {
    const inv = inspect({ ...aurora, 'look/palette': 'sea', 'palette/sea': '("#001" "#123" "#456" "#789")' })
    expect(inv.entries['look/palette']?.reads).toEqual(['palette/sea'])
    expect(inv.entries.picture?.signals).toEqual(['kick'])
    expect(inv.entries.picture?.context).toContain('palette/sea')
    expect(inspect(aurora).entries.picture?.context).toContain('palette/wine')
  })

  it('names the track settings of a pattern and the parts of a song', () => {
    const texts = {
      ...aurora,
      song: '((intro 4) (peak 8))',
      'pattern/1/bass': '(0 . 2 .)',
      'band/drum': '(donk :when (x . . .) :in (peak))',
    }
    const inv = inspect(texts)
    expect(inv.entries['pattern/1/bass']?.context).toEqual([
      'key',
      'level/bass',
      'mute/bass',
      'scale',
      'slot',
      'swing',
      'tempo',
      'voice/bass',
    ])
    expect(inv.entries['band/drum']?.signals).toEqual(['peak'])
    expect(inv.entries['band/drum']?.context).toContain('song')
  })

  it('reports a name that is not here, but not a setting that has a default', () => {
    const c = closure(inspect({ 'band/pad': '(synth/gone :notes (0 .))' }), 'band/pad')
    expect(c.missing).toEqual(['synth/gone'])
    expect(c.context).toContain('key')
    const files = closure(
      inspect({ 'play/horn': '(sample assets/horn :when (x .))' }, {}, ['assets/horn']),
      'play/horn',
      ['assets/horn'],
    )
    expect(files.files).toEqual(['assets/horn'])
    expect(files.missing).toEqual([])
  })
})
