import { existsSync } from 'node:fs'
import { readContent } from '@xpscapes/scape-core/scape/content'
import { describe, expect, it } from 'vitest'
import { parse } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from '../live/env.ts'
import { editEntry } from './editor.ts'
import { layersOf, sourceOf, groupsOf } from '@xpscapes/scape-core/scape/forms'
import { surfaceOf } from './surface.ts'
import { shape } from './plots.ts'

function inventory(files: Record<string, string>, slot = 1) {
  return surfaceOf(
    {
      names: () => Object.keys(files).toSorted(),
      form: (name) => (files[name] === undefined ? undefined : parse(files[name])),
    },
    slot,
  )
}

describe('controls from a Scape', () => {
  it('offers only local pages declared by the Scape, including pieces with no standard picture', () => {
    const view = inventory({
      'screen/prologue': '(page "Prologue")',
      'screen/../escape': '(page "Bad")',
      'screen/other': '(page "A" "url")',
    })
    expect(view.screens).toEqual([{ title: 'Prologue', url: '/screens/prologue/index.html' }])
    expect(view.picture).toBe(false)
    expect(inventory({}).screens).toEqual([])
  })
  it('has no transport, sound settings or sequencer for a picture alone', () => {
    const view = inventory({
      picture: '(stack (garden) (mist control/fog))',
      'control/fog': '.2',
      'look/trail': '.1',
      'look/new-effect': '.2',
      'look/columns': '0',
      'post/glow': '(* 2 control/fog)',
    })
    expect(view).toMatchObject({
      audio: false,
      clock: false,
      transport: [],
      tracks: [],
      slots: [],
      sound: [],
      picture: true,
      shared: ['control/fog'],
      looks: ['look/new-effect', 'look/trail'],
    })
    expect(view.groups).toEqual([
      { title: 'Layers', names: ['picture'] },
      { title: 'Entries', names: ['post/glow'] },
    ])
  })
  it('treats midi, dmx, and output entries as handled so they do not clutter Entries', () => {
    const view = inventory({
      picture: '(mosaic)',
      midi: '(midi)',
      'midi/apc': '(midi)',
      dmx: '(dmx)',
      'dmx/rig': '(dmx)',
      'output/ceiling': '(mosaic)',
      'custom/note': '1',
    })
    expect(view.groups).toEqual([
      { title: 'Layers', names: ['picture'] },
      { title: 'Entries', names: ['custom/note'] },
    ])
  })
  it('only lists present slots and active tracks, including after a file change', () => {
    const files: Record<string, string> = {
      'pattern/1/kick': '(x .)',
      'pattern/3/bass': '(0 .)',
      'sound/kickdepth': '0.4',
      tempo: '120',
    }
    expect(inventory(files)).toMatchObject({
      audio: true,
      slots: [1, 3],
      tracks: ['kick'],
      sound: ['sound/volume', 'sound/kickdepth'],
      transport: ['tempo'],
    })
    expect(inventory(files, 3)).toMatchObject({ tracks: ['bass'], sound: ['sound/volume'] })
    delete files['pattern/1/kick']
    expect(inventory(files)).toMatchObject({ slots: [3], tracks: [] })
  })
  it('gives each synth one panel, including synths that share no track', () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['synth/' + i, '(synth (osc sine))']))
    files['band/a'] = '(synth/2 :notes (0 .))'
    files['band/b'] = '(synth/2 :notes (3 .))'
    const view = inventory(files)
    expect(view.picture).toBe(false)
    expect(view.groups[0]?.names).toHaveLength(12)
    expect(view.band).toEqual(['band/a', 'band/b'])
  })
  it('reads the same defaults as the picture compiler and writes one nested option', () => {
    const source = sourceOf('(stack (oculus) (zoom 2 (oculus :eye (* 0.2 beat))))')
    const layers = layersOf(source.form)
    expect(layers[0]?.fields.find((f) => f.key === 'panels')?.value).toBe(28)
    const field = layers.find((l) => l.path === '/2/2')!.fields.find((f) => f.key === 'panels')!
    expect(source.change(field.path, 35, field.insert)).toBe(
      '(stack (oculus) (zoom 2 (oculus :eye (* 0.2 beat) :panels 35)))',
    )
  })
  it('keeps comments through repeated edits, then rejects a stale event from another window', () => {
    let text = '; shape\n(synth (osc sine))'
    const edit = editEntry(
      {
        text: () => text,
        set: (_: string, next: string) => {
          text = next
        },
      } as unknown as LiveEnv,
      'synth/pad',
    )
    edit.number('/1', 0.3, 'level')
    edit.number('/1/3', 0.65)
    edit.replace('/1/1', 'square')
    expect(text).toBe('; shape\n(synth (osc square :level 0.65))')
    text = '(synth (osc triangle))'
    edit.number('/1/3', 0.8)
    expect(text).toBe('(synth (osc triangle))')
  })
  it('draws a bounded envelope and an oscillator at the selected level', () => {
    const groups = groupsOf('synth/test', parse('(synth (osc sine :level 0.4) (env :attack 0 :release 0))'))
    for (const g of groups) {
      const points = shape(g.block, (key) => Number(g.fields.find((f) => f.key === key)?.value))
      expect(points.every((x) => Number.isFinite(x) && Math.abs(x) <= 1)).toBe(true)
      if (g.block[0] === 'osc') expect(Math.max(...points)).toBeCloseTo(0.4)
    }
  })
  it('builds controls for the active Scape', () => {
    const { texts: entries } = readContent()
    const view = inventory(entries)
    expect(view.audio || view.picture || view.screens.length > 0).toBe(true)
    for (const { url } of view.screens)
      expect(
        existsSync(new URL('../..' + url, import.meta.url)) ||
          existsSync(new URL('../../../public' + url, import.meta.url)),
        url,
      ).toBe(true)
    for (const { names } of view.groups)
      for (const name of names) {
        const form = sourceOf(entries[name]!).form
        groupsOf(name, form)
        layersOf(form)
      }
  })
})
