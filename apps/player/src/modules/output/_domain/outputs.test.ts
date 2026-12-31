import { describe, expect, it } from 'vitest'
import {
  buildHelloHandshakeMessages,
  buildOutputUrl,
  buildOutputWindowFeatures,
  buildOutputWindowName,
  discoverScapeOutputs,
  formatOutputsSummary,
  mergeOutputStates,
  nextOutputName,
  normalizeDetectedDisplays,
  parseOutputParams,
  resolutionPresetToMaxWidth,
  sanitizeOutputId,
  type OutputHeartbeat,
} from './outputs.ts'

describe('Generic Output Manager URL builder and param parsing', () => {
  it('defaults to Native resolution (omits maxw) and supports custom output names', () => {
    const url = buildOutputUrl({ id: 'Main Screen', label: 'Main Screen' })
    expect(url).toBe('/output.html?out=main-screen')
    expect(url).not.toContain('maxw=')
    expect(url).not.toContain('maxw=1920')

    const parsed = parseOutputParams(url.slice('/output.html'.length))
    expect(parsed).toEqual({
      id: 'main-screen',
      label: 'Main Screen',
      entry: 'output/main-screen',
    })
    expect(parsed.maxWidth).toBeUndefined()
  })

  it('includes explicit maxw cap, custom label, and explicit entry override only when specified', () => {
    const url = buildOutputUrl({
      id: 'ar-glasses',
      label: 'AR Glasses',
      entry: 'output/hud',
      maxWidth: resolutionPresetToMaxWidth('1920'),
    })
    const parsed = parseOutputParams(url.slice('/output.html'.length))
    expect(parsed).toEqual({
      id: 'ar-glasses',
      label: 'AR Glasses',
      entry: 'output/hud',
      maxWidth: 1920,
    })

    expect(resolutionPresetToMaxWidth('native')).toBeUndefined()
    expect(resolutionPresetToMaxWidth('1280')).toBe(1280)
  })

  it('falls back to main when query string has no ?out, while preserving legacy ?out=tv and ?out=ceiling URLs', () => {
    expect(parseOutputParams('')).toEqual({ id: 'main', label: 'Main' })
    expect(parseOutputParams('?out=tv')).toEqual({ id: 'tv', label: 'Tv', entry: 'output/tv' })
    expect(parseOutputParams('?out=ceiling&maxw=1280')).toEqual({
      id: 'ceiling',
      label: 'Ceiling',
      entry: 'output/ceiling',
      maxWidth: 1280,
    })
  })

  it('sanitizes arbitrary names, generates generic popup names, and discovers Scape output/<id>.pal entries', () => {
    expect(sanitizeOutputId('Projector 2 (Back)')).toBe('projector-2-back')
    expect(buildOutputWindowName('Projector 2')).toBe('xpscapes-output-projector-2')
    expect(buildOutputWindowName('tv')).not.toContain('rave')

    const discovered = discoverScapeOutputs([
      'picture',
      'scene/mosaic',
      'output/projector',
      'output/stage-left',
      'output/nested/ignored',
    ])
    expect(discovered).toEqual([
      { id: 'projector', label: 'Projector', entry: 'output/projector' },
      { id: 'stage-left', label: 'Stage Left', entry: 'output/stage-left' },
    ])

    expect(nextOutputName(new Set(['output-1', 'output-2']))).toEqual({ id: 'output-3', label: 'Output 3' })
  })
})

describe('Screen Details display normalization and live output state merging', () => {
  it('computes native 4K pixel dimensions from Screen Details API and builds popup geometry', () => {
    const primary = {
      label: 'Built-in Retina',
      width: 1512,
      height: 982,
      availLeft: 0,
      availTop: 0,
      availWidth: 1512,
      availHeight: 940,
      devicePixelRatio: 2,
      isPrimary: true,
    }
    const external4k = {
      label: 'Studio 4K Display',
      width: 1920,
      height: 1080,
      availLeft: 1512,
      availTop: 0,
      availWidth: 1920,
      availHeight: 1080,
      devicePixelRatio: 2,
      isPrimary: false,
    }

    const displays = normalizeDetectedDisplays({
      screens: [primary, external4k],
      currentScreen: primary,
    })
    expect(displays).toHaveLength(2)
    expect(displays[1]).toMatchObject({
      label: 'Studio 4K Display',
      nativeWidth: 3840,
      nativeHeight: 2160,
      isCurrent: false,
    })
    expect(buildOutputWindowFeatures(displays[1], 0)).toBe('popup,left=1512,top=0,width=1920,height=1080')
    expect(buildOutputWindowFeatures(undefined, 1)).toBe('popup,left=64,top=64,width=1280,height=720')
  })

  it('merges configured, Scape, and live connected outputs with generic status summaries', () => {
    const now = 10_000
    const heartbeats = new Map<string, OutputHeartbeat>([
      [
        'main',
        { id: 'main', label: 'Main Screen', seenAt: 9_200, frames: 120, width: 3840, height: 2160, fullscreen: true },
      ],
      ['stale', { id: 'stale', label: 'Old Output', seenAt: 1_000, frames: 60 }],
    ])

    const states = mergeOutputStates({
      configured: [{ id: 'main', label: 'Main Screen' }],
      scapeOutputs: [{ id: 'projector', label: 'Projector', entry: 'output/projector' }],
      heartbeats,
      now,
    })

    expect(states[0]).toMatchObject({
      id: 'main',
      label: 'Main Screen',
      connected: true,
      fps: 60,
      width: 3840,
      height: 2160,
      fullscreen: true,
    })
    expect(formatOutputsSummary(states)).toBe('Main Screen: 60 fps')
    expect(formatOutputsSummary(states.filter((s) => !s.connected))).toBe('Outputs: off')
  })
})

describe('Output hello full-state handshake builder', () => {
  it('sends fx, seek-locked transport, rise, levels, session words, and live signals on initial connect', () => {
    const messages = buildHelloHandshakeMessages({
      fx: { strobe: false, blackout: true },
      transport: { playing: true, paused: false, bpm: 128, step: 12 },
      isInitial: true,
      riseLevel: 0.65,
      levels: { rms: 0.5, low: 0.8, mid: 0.4, high: 0.3, bass: 0.7, onset: 0.9, bpm: 128 },
      session: [
        { name: 'scene', value: 'scene/mosaic' },
        { name: 'look/palette', value: 'ember' },
        { name: 'look/change', value: null },
      ],
      liveSignals: { 'control/glow': 0.88, 'control/energy': 0.42 },
    })

    expect(messages).toEqual([
      { type: 'fx', strobe: false, blackout: true },
      { type: 'transport', playing: true, paused: false, bpm: 128, step: 12, seek: true },
      { type: 'rise', level: 0.65 },
      { type: 'levels', rms: 0.5, low: 0.8, mid: 0.4, high: 0.3, bass: 0.7, onset: 0.9, bpm: 128 },
      { type: 'session', name: 'scene', value: 'scene/mosaic' },
      { type: 'session', name: 'look/palette', value: 'ember' },
      { type: 'signals', values: { 'control/glow': 0.88, 'control/energy': 0.42 }, replace: true },
    ])
  })

  it('omits seek and session replay on steady-state heartbeat replies', () => {
    const messages = buildHelloHandshakeMessages({
      fx: { strobe: false, blackout: false },
      transport: { playing: true, paused: false, bpm: 120, step: 4 },
      isInitial: false,
      riseLevel: 0,
      session: [{ name: 'scene', value: 'scene/mosaic' }],
      liveSignals: { 'control/glow': 0.5 },
    })

    expect(messages).toEqual([
      { type: 'fx', strobe: false, blackout: false },
      { type: 'transport', playing: true, paused: false, bpm: 120, step: 4 },
      { type: 'rise', level: 0 },
      { type: 'signals', values: { 'control/glow': 0.5 }, replace: false },
    ])
  })
})
