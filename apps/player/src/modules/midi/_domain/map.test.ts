import { describe, expect, it, vi } from 'vitest'
import { inspect } from '@xpscapes/scape-core/scape/inspect'
import { memorySource } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from '../../studio/live/env.ts'
import { VisualDriver } from '../../visual/driver.ts'
import {
  PickupTracker,
  decodeMidiPacket,
  dispatchMidiPacket,
  formatMidiMap,
  parseMidiMap,
  parseNestedTarget,
  removeBinding,
  scaleValue,
  unscaleValue,
  upsertBinding,
  type MidiDispatchHost,
  type MidiMap,
} from './map.ts'

describe('MIDI packet decoder & value scaling', () => {
  it('decodes CC, Note On, Note Off, and velocity-0 Note On cleanly while ignoring invalid/system bytes', () => {
    expect(decodeMidiPacket(new Uint8Array([0xb0, 14, 127]))).toEqual({
      kind: 'cc',
      channel: 1,
      number: 14,
      value: 127,
      norm: 1,
    })
    expect(decodeMidiPacket(new Uint8Array([0xb9, 7, 0]))).toEqual({
      kind: 'cc',
      channel: 10,
      number: 7,
      value: 0,
      norm: 0,
    })
    expect(decodeMidiPacket(new Uint8Array([0x92, 36, 100]))).toEqual({
      kind: 'noteon',
      channel: 3,
      number: 36,
      velocity: 100,
      norm: 100 / 127,
    })
    // MIDI running-status convention: Note On with velocity 0 === Note Off.
    expect(decodeMidiPacket(new Uint8Array([0x92, 36, 0]))).toEqual({
      kind: 'noteoff',
      channel: 3,
      number: 36,
      velocity: 0,
      norm: 0,
    })
    expect(decodeMidiPacket(new Uint8Array([0x8f, 60, 64]))).toEqual({
      kind: 'noteoff',
      channel: 16,
      number: 60,
      velocity: 64,
      norm: 0,
    })
    expect(decodeMidiPacket(new Uint8Array([0xf8, 0, 0]))).toBeNull()
    expect(decodeMidiPacket(new Uint8Array([0xb0, 1]))).toBeNull()
  })

  it('scales and unscales across linear, exp, log, and inverted ranges', () => {
    expect(scaleValue(0.5, { min: 0, max: 100, curve: 'linear' })).toBeCloseTo(50, 6)
    expect(scaleValue(0.5, { min: 0, max: 1, curve: 'exp' })).toBeCloseTo(0.25, 6)
    expect(scaleValue(0.25, { min: 0, max: 1, curve: 'log' })).toBeCloseTo(0.5, 6)
    expect(scaleValue(0.25, { min: 10, max: 20, curve: 'linear', invert: true })).toBeCloseTo(17.5, 6)

    for (const curve of ['linear', 'exp', 'log'] as const) {
      for (const invert of [false, true]) {
        const opts = { min: 0.25, max: 4.0, curve, invert }
        const scaled = scaleValue(0.62, opts)
        expect(unscaleValue(scaled, opts)).toBeCloseTo(0.62, 5)
      }
    }
  })

  it('enforces soft-pickup takeover until hardware reaches or crosses the live target value', () => {
    const tracker = new PickupTracker(0.03)
    // Software value is 0.8; hardware starts down at 0.1 -> rejected until it catches up.
    expect(tracker.accept('k1', 0.1, 0.8)).toBe(false)
    expect(tracker.accept('k1', 0.5, 0.8)).toBe(false)
    expect(tracker.isCaught('k1')).toBe(false)

    // Fast sweep jumps from 0.5 directly to 0.88, crossing 0.8 -> caught!
    expect(tracker.accept('k1', 0.88, 0.8)).toBe(true)
    expect(tracker.isCaught('k1')).toBe(true)
    expect(tracker.accept('k1', 0.9, 0.88)).toBe(true)

    // External UI change moves target down to 0.2 -> releases catch until hardware returns.
    expect(tracker.accept('k1', 0.89, 0.2)).toBe(false)
    expect(tracker.isCaught('k1')).toBe(false)
    expect(tracker.accept('k1', 0.21, 0.2)).toBe(true)
  })
})

describe('content/midi.pal Pal Lisp format & inspect() compatibility', () => {
  const sampleMap: MidiMap = {
    bindings: [
      {
        kind: 'cc',
        channel: 1,
        number: 1,
        target: 'look/intensity',
        nested: false,
        min: 0,
        max: 1,
        curve: 'linear',
        invert: false,
        pickup: false,
      },
      {
        kind: 'cc',
        channel: 1,
        number: 2,
        target: 'control/glow',
        nested: false,
        min: 0,
        max: 2,
        curve: 'exp',
        invert: false,
        pickup: true,
        device: 'Akai APC mini',
      },
      {
        kind: 'cc',
        channel: 1,
        number: 3,
        target: 'picture#/1:eye',
        nested: true,
        min: 0,
        max: 1,
        curve: 'log',
        invert: true,
        pickup: false,
      },
      {
        kind: 'cc',
        channel: 0,
        number: 16,
        target: 'input-gain',
        nested: false,
        min: 0.25,
        max: 4,
        curve: 'linear',
        invert: false,
        pickup: false,
      },
      {
        kind: 'note',
        channel: 1,
        number: 36,
        scene: 'scene/mosaic',
        mode: 'trigger',
      },
      {
        kind: 'note',
        channel: 1,
        number: 37,
        palette: 'wine',
        mode: 'trigger',
      },
      {
        kind: 'note',
        channel: 1,
        number: 38,
        action: 'strobe',
        mode: 'hold',
      },
      {
        kind: 'note',
        channel: 1,
        number: 39,
        action: 'blackout',
        mode: 'toggle',
        device: 'Launchpad Mini',
      },
    ],
  }

  it('round-trips cleanly through formatMidiMap -> parseMidiMap', () => {
    const text = formatMidiMap(sampleMap)
    expect(text).toContain('"picture#/1:eye"')
    expect(text).toContain('look/intensity')
    expect(text).toContain(':action strobe :mode hold')
    expect(text).toContain(':device "Akai APC mini"')

    const reparsed = parseMidiMap(text)
    expect(reparsed).toEqual(sampleMap)
    expect(parseMidiMap('(midi)')).toEqual({ bindings: [] })
    expect(formatMidiMap({ bindings: [] })).toBe('(midi)')
    expect(parseNestedTarget('picture#/1:eye')).toEqual({ entry: 'picture', block: '/1', key: 'eye' })
  })

  it('validates with zero faults and zero missing entries under @xpscapes/scape-core inspect()', () => {
    const midiText = formatMidiMap(sampleMap)
    const inventory = inspect({
      picture: '(stack (oculus :eye 0.3) (mosaic))',
      scene: 'scene/mosaic',
      'scene/mosaic': '(mosaic)',
      'look/intensity': '0.75',
      'look/palette': 'wine',
      'palette/wine': '("#0b0408" "#5a1027" "#c8923a" "#ffe6b0")',
      'control/glow': '0.5',
      midi: midiText,
    })
    const entry = inventory.entries.midi
    expect(entry).toBeDefined()
    expect(entry?.fault).toBeUndefined()
    expect(entry?.missing).toEqual([])
    // Real content paths are discovered as dependencies, while built-in actions and quoted nested IDs are not flagged.
    expect(entry?.reads).toContain('look/intensity')
    expect(entry?.reads).toContain('control/glow')
    expect(entry?.reads).toContain('scene/mosaic')
    expect(entry?.reads).not.toContain('strobe')
    expect(entry?.reads).not.toContain('input-gain')
    expect(entry?.reads).not.toContain('picture#/1:eye')
  })

  it('upserts and removes bindings cleanly', () => {
    const replaced = upsertBinding(sampleMap, {
      ...sampleMap.bindings[0]!,
      target: 'look/warp',
    } as MidiMap['bindings'][number])
    expect(replaced.bindings).toHaveLength(sampleMap.bindings.length)
    expect(replaced.bindings[0]).toMatchObject({ kind: 'cc', number: 1, target: 'look/warp' })

    const removed = removeBinding(replaced, 0)
    expect(removed.bindings).toHaveLength(sampleMap.bindings.length - 1)
  })

  it('dispatches CC (with pickup & device filter) and Note (trigger, hold, toggle) bindings', () => {
    const values = new Map<string, number>([
      ['look/intensity', 0.2],
      ['control/glow', 1.5],
    ])
    const states = new Map<string, boolean>([
      ['strobe', false],
      ['blackout', false],
    ])
    const scenes: string[] = []
    const palettes: string[] = []

    const host: MidiDispatchHost = {
      readCcValue: (b) => values.get(b.target),
      writeCcValue: (b, v) => {
        values.set(b.target, v)
      },
      selectScene: (s) => scenes.push(s),
      selectPalette: (p) => palettes.push(p),
      readActionState: (a) => states.get(a) ?? false,
      runAction: (a, active) => {
        states.set(a, active)
      },
    }
    const pickup = new PickupTracker(0.03)

    // CC 1 -> look/intensity
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0xb0, 1, 127])!, host, pickup)).toBe(1)
    expect(values.get('look/intensity')).toBeCloseTo(1, 5)

    // CC 2 requires device "Akai APC mini" AND pickup (current control/glow is 1.5, curve exp on 0..2 -> norm = sqrt(0.75) ≈ 0.866)
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0xb0, 2, 110])!, host, pickup, 'Wrong Device')).toBe(0)
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0xb0, 2, 20])!, host, pickup, 'Akai APC mini')).toBe(0)
    expect(values.get('control/glow')).toBe(1.5)
    // Catch up near 0.866 (110/127 ≈ 0.866)
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0xb0, 2, 110])!, host, pickup, 'Akai APC mini')).toBe(1)
    expect(values.get('control/glow')).toBeCloseTo(scaleValue(110 / 127, { min: 0, max: 2, curve: 'exp' }), 5)

    // Note 36 -> scene/mosaic
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x90, 36, 127])!, host, pickup)).toBe(1)
    expect(scenes).toEqual(['scene/mosaic'])
    // Note 37 -> palette wine
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x90, 37, 127])!, host, pickup)).toBe(1)
    expect(palettes).toEqual(['wine'])

    // Note 38 -> strobe (hold)
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x90, 38, 127])!, host, pickup)).toBe(1)
    expect(states.get('strobe')).toBe(true)
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x80, 38, 0])!, host, pickup)).toBe(1)
    expect(states.get('strobe')).toBe(false)

    // Note 39 -> blackout (toggle, device Launchpad Mini)
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x90, 39, 127])!, host, pickup, 'Launchpad Mini')).toBe(1)
    expect(states.get('blackout')).toBe(true)
    // Note Off does not untoggle
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x80, 39, 0])!, host, pickup, 'Launchpad Mini')).toBe(0)
    expect(states.get('blackout')).toBe(true)
    // Second Note On flips back to false
    expect(dispatchMidiPacket(sampleMap, decodeMidiPacket([0x90, 39, 127])!, host, pickup, 'Launchpad Mini')).toBe(1)
    expect(states.get('blackout')).toBe(false)
  })
})

describe('LiveEnv fast-path & VisualDriver live signals', () => {
  it('broadcasts setFast immediately while throttling disk saves without timer starvation, and applyTransient stays in-memory', async () => {
    vi.useFakeTimers()
    try {
      const saves: Array<{ name: string; text: string }> = []
      const base = memorySource({
        title: 'Rave',
        language: 2,
        used: [],
        requires: [],
        texts: {
          'look/intensity': '0.5',
          'look/palette': 'wine',
          'palette/wine': '("#000000" "#440000" "#884400" "#ffffff")',
        },
        media: {},
      })
      const editorSource = {
        ...base,
        mode: 'editor' as const,
        set: async (name: string, text: string, scope?: 'session') => {
          saves.push({ name, text })
          await base.set(name, text, scope)
        },
      }
      const env = await LiveEnv.connect(editorSource)
      const fastSent: Array<{ name: string; text: string }> = []
      env.onFast((name, text) => fastSent.push({ name, text }))

      // Simulate rapid MIDI CC sweep every 20 ms for 400 ms (20 messages).
      for (let i = 1; i <= 20; i++) {
        env.setFast('look/intensity', String(i / 20), 180)
        vi.advanceTimersByTime(20)
      }
      // Every single CC step broadcasted immediately (<1 ms path), while disk saves were throttled cleanly (no starvation!).
      expect(fastSent).toHaveLength(20)
      expect(saves.length).toBeGreaterThanOrEqual(2)
      expect(saves.length).toBeLessThanOrEqual(4)
      await vi.runAllTimersAsync()
      expect(saves.at(-1)).toEqual({ name: 'look/intensity', text: '1' })

      // Output window transient apply must update in-memory state with ZERO disk/source writes.
      const saveCountBefore = saves.length
      env.applyTransient('look/intensity', '0.33')
      expect(env.number('look/intensity', {}, 0)).toBeCloseTo(0.33, 5)
      expect(saves.length).toBe(saveCountBefore)

      // VisualDriver exposes energy, onset, bpm, extended levels, and read-only palette() copy.
      const driver = new VisualDriver(env)
      expect(driver.signals.energy).toBe(0)
      expect(driver.signals.onset).toBe(0)
      expect(driver.signals.bpm).toBe(120)

      driver.handle({ type: 'levels', rms: 0.72, low: 0.85, mid: 0.4, high: 0.25, bass: 0.85, onset: 0.9, bpm: 132 })
      driver.frame(1280, 720, 1 / 60)
      expect(driver.signals.energy).toBeCloseTo(0.72, 5)
      expect(driver.signals.bass).toBeCloseTo(0.85, 5)
      expect(driver.signals.onset).toBeCloseTo(0.9, 5)
      expect(driver.signals.bpm).toBe(132)

      const pal = driver.palette()
      expect(pal).toBeInstanceOf(Float32Array)
      expect(pal.length).toBe(16)
      // Mutating returned copy must not corrupt VisualDriver's internal palette colors.
      const originalFirst = pal[12]!
      pal[12] = -999
      expect(driver.palette()[12]).toBe(originalFirst)
    } finally {
      vi.useRealTimers()
    }
  })
})
