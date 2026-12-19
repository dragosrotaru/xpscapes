import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '../index.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from '../../scape-core/src/modules/lisp/_domain/ops.ts'
import { parse } from '../../scape-core/src/modules/lisp/_domain/parse.ts'
import { playerProfile, usage } from '../../scape-core/src/modules/scape/_domain/capabilities.ts'
import { groupsOf } from '../../scape-core/src/modules/scape/_domain/forms.ts'
import { inspect } from '../../scape-core/src/modules/scape/_domain/inspect.ts'
import type { Kit, Note } from '../../scape-core/src/modules/scape/_domain/plugins.ts'
import { patchOf } from './patch.ts'
import { Synth } from './synth.ts'
import { voices } from './voices.ts'

type ParamEvent = {
  method: 'setValueAtTime' | 'linearRampToValueAtTime' | 'exponentialRampToValueAtTime' | 'setTargetAtTime' | 'cancel'
  value?: number
  time: number
}

function makeParam(initial = 0): AudioParam & { events: ParamEvent[] } {
  const events: ParamEvent[] = []
  const param = {
    value: initial,
    events,
    setValueAtTime(value: number, startTime: number) {
      if (!Number.isFinite(value) || !Number.isFinite(startTime)) throw new Error('Non-finite setValueAtTime')
      events.push({ method: 'setValueAtTime', value, time: startTime })
      return param
    },
    linearRampToValueAtTime(value: number, endTime: number) {
      if (!Number.isFinite(value) || !Number.isFinite(endTime)) throw new Error('Non-finite linearRampToValueAtTime')
      events.push({ method: 'linearRampToValueAtTime', value, time: endTime })
      return param
    },
    exponentialRampToValueAtTime(value: number, endTime: number) {
      if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(endTime)) {
        throw new Error(`Invalid exponentialRampToValueAtTime(${value}, ${endTime})`)
      }
      events.push({ method: 'exponentialRampToValueAtTime', value, time: endTime })
      return param
    },
    setTargetAtTime(target: number, startTime: number, timeConstant: number) {
      if (!Number.isFinite(target) || !Number.isFinite(startTime) || !Number.isFinite(timeConstant)) {
        throw new Error('Non-finite setTargetAtTime')
      }
      events.push({ method: 'setTargetAtTime', value: target, time: startTime })
      return param
    },
    cancelScheduledValues(cancelTime: number) {
      events.push({ method: 'cancel', time: cancelTime })
      return param
    },
  }
  return param as unknown as AudioParam & { events: ParamEvent[] }
}

function createMockAudioContext(withDisconnect = false) {
  const created = {
    oscillators: 0,
    gains: 0,
    filters: 0,
    shapers: 0,
    panners: 0,
    buffers: 0,
  }
  const connections: [object, object][] = []
  const schedules: { kind: 'osc' | 'buffer'; start: number; stop?: number }[] = []
  const endedHooks: (() => void)[] = []
  let disconnected = 0

  function connectMethod(self: object) {
    return (target: AudioNode | AudioParam) => {
      connections.push([self, target])
      return target
    }
  }

  function disconnectMethod() {
    return withDisconnect
      ? () => {
          disconnected += 1
        }
      : undefined
  }

  const out = { kind: 'destination' } as unknown as AudioNode

  const ctx = {
    sampleRate: 48000,
    createOscillator() {
      created.oscillators += 1
      const record: { kind: 'osc'; start: number; stop?: number } = { kind: 'osc', start: Number.NaN }
      const node = {
        type: 'sine' as OscillatorType,
        frequency: makeParam(440),
        detune: makeParam(0),
        setPeriodicWave() {},
        ...(withDisconnect
          ? {
              addEventListener(event: string, fn: () => void) {
                if (event === 'ended') endedHooks.push(fn)
              },
            }
          : {}),
        start(when = 0) {
          if (!Number.isFinite(when)) throw new Error('Non-finite osc.start')
          record.start = when
          schedules.push(record)
        },
        stop(when = 0) {
          if (!Number.isFinite(when) || when < record.start) throw new Error(`Invalid osc.stop(${when})`)
          record.stop = when
        },
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as OscillatorNode
    },
    createGain() {
      created.gains += 1
      const node = {
        gain: makeParam(1),
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as GainNode
    },
    createBiquadFilter() {
      created.filters += 1
      const node = {
        type: 'lowpass' as BiquadFilterType,
        frequency: makeParam(350),
        Q: makeParam(1),
        detune: makeParam(0),
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as BiquadFilterNode
    },
    createWaveShaper() {
      created.shapers += 1
      const node = {
        curve: null as Float32Array | null,
        oversample: 'none' as OverSampleType,
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as WaveShaperNode
    },
    createStereoPanner() {
      created.panners += 1
      const node = {
        pan: makeParam(0),
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as StereoPannerNode
    },
    createDelay() {
      const node = {
        delayTime: makeParam(0),
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as DelayNode
    },
    createBufferSource() {
      created.buffers += 1
      const record: { kind: 'buffer'; start: number; stop?: number } = { kind: 'buffer', start: Number.NaN }
      const node = {
        buffer: null as AudioBuffer | null,
        loop: false,
        playbackRate: makeParam(1),
        ...(withDisconnect
          ? {
              addEventListener(event: string, fn: () => void) {
                if (event === 'ended') endedHooks.push(fn)
              },
            }
          : {}),
        start(when = 0) {
          if (!Number.isFinite(when)) throw new Error('Non-finite buffer.start')
          record.start = when
          schedules.push(record)
        },
        stop(when = 0) {
          if (!Number.isFinite(when) || when < record.start) throw new Error(`Invalid buffer.stop(${when})`)
          record.stop = when
        },
        connect: null as unknown,
        ...(withDisconnect ? { disconnect: disconnectMethod() } : {}),
      }
      node.connect = connectMethod(node)
      return node as unknown as AudioBufferSourceNode
    },
    createPeriodicWave() {
      return {} as PeriodicWave
    },
  } as unknown as BaseAudioContext

  const kit: Kit = {
    noise: { duration: 2 } as unknown as AudioBuffer,
    lines: new Map(),
    name: 'band/test',
  }

  return {
    ctx,
    out,
    kit,
    created,
    connections,
    schedules,
    triggerEnded() {
      for (const hook of endedHooks) hook()
    },
    get disconnected() {
      return disconnected
    },
  }
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    midi: 60,
    stepSeconds: 0.125,
    gate: 1,
    accent: false,
    slide: false,
    tone: 0.5,
    decay: 0.5,
    drive: 0.4,
    res: 0.3,
    chord: [],
    seconds: 2,
    down: false,
    parameters: {},
    ...overrides,
  }
}

describe('built-in synth and drum voices (rhodes, organ, rim, tom)', () => {
  const NEW_VOICES = ['rhodes', 'organ', 'rim', 'tom'] as const

  it('registers all four voices with expected specs and zero namespace collisions', () => {
    for (const name of NEW_VOICES) {
      expect(name in voices).toBe(true)
      expect(name in VOICES).toBe(true)
      expect(name in OPS).toBe(false)
      expect(name in LAYERS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
    }

    expect(voices.rhodes).toMatchObject({ base: 60, track: 'lyre', controls: ['gate', 'tone', 'decay', 'drive'] })
    expect(voices.organ).toMatchObject({ base: 48, track: 'lyre', controls: ['gate', 'tone', 'decay', 'res'] })
    expect(voices.rim).toMatchObject({ controls: ['tone', 'decay', 'drive'] })
    expect(voices.rim!.base).toBeUndefined()
    expect(voices.tom).toMatchObject({ base: 48, controls: ['tone', 'decay', 'drive'] })
  })

  it('executes rhodes, organ, rim, and tom cleanly on a minimal mock BaseAudioContext across parameter extremes', () => {
    const scenarios: Partial<Note>[] = [
      {},
      { accent: true, tone: 1, decay: 1, drive: 1, res: 1, gate: 4, chord: [0, 3, 7] },
      { accent: false, tone: 0, decay: 0, drive: 0, res: 0, gate: 0.1, midi: 36, chord: [0, 4, 7, 11] },
      { midi: 84, stepSeconds: 0.05, gate: 0.25 },
    ]

    for (const name of NEW_VOICES) {
      for (const scenario of scenarios) {
        const mock = createMockAudioContext()
        expect(() => voices[name]!.play(mock.ctx, mock.out, 1.5, makeNote(scenario), mock.kit)).not.toThrow()
        expect(mock.connections.some(([, target]) => target === mock.out)).toBe(true)
        const oscSchedules = mock.schedules.filter((s) => s.kind === 'osc')
        expect(oscSchedules.length).toBeGreaterThan(0)
        for (const s of oscSchedules) {
          expect(s.start).toBe(1.5)
          expect(s.stop).toBeGreaterThan(1.5)
        }
      }
    }
  })

  it('wires expected synthesis blocks for each new voice and coexists cleanly with patchOf / Synth', () => {
    const rhodesMock = createMockAudioContext()
    voices.rhodes!.play(rhodesMock.ctx, rhodesMock.out, 0, makeNote({ chord: [0, 4, 7] }), rhodesMock.kit)
    // 1 tremolo LFO + 3 oscillators (carrier, FM tine, 2nd harmonic warmth) per chord tone = 10 oscillators.
    expect(rhodesMock.created.oscillators).toBe(10)
    expect(rhodesMock.created.shapers).toBe(1)

    const organMock = createMockAudioContext()
    voices.organ!.play(organMock.ctx, organMock.out, 0, makeNote({ chord: [0, 3, 7] }), organMock.kit)
    // 6 harmonic/chorus oscillators per chord tone = 18 oscillators + 2 stereo panners + lowpass filter.
    expect(organMock.created.oscillators).toBe(18)
    expect(organMock.created.panners).toBe(2)
    expect(organMock.created.filters).toBe(1)

    const rimMock = createMockAudioContext()
    voices.rim!.play(rimMock.ctx, rimMock.out, 0, makeNote(), rimMock.kit)
    expect(rimMock.created.buffers).toBe(1)
    expect(rimMock.created.oscillators).toBe(2)
    expect(rimMock.created.filters).toBe(2)
    expect(rimMock.created.shapers).toBe(1)

    const tomMock = createMockAudioContext()
    voices.tom!.play(tomMock.ctx, tomMock.out, 0, makeNote({ midi: 48 }), tomMock.kit)
    expect(tomMock.created.oscillators).toBe(2)
    expect(tomMock.created.buffers).toBe(1)
    expect(tomMock.created.shapers).toBe(1)

    // Custom (synth ...) patches via patchOf + Synth.play continue validating and playing cleanly alongside built-in voices.
    const patch = patchOf(
      parse('(synth (osc sine :fm 1.2 :ratio 7) (drive :amount 0.3) (tremolo :rate 4.5 :depth 0.2) (env :decay 0.4))'),
      { signals: {}, lookup: () => undefined },
    )
    const synthMock = createMockAudioContext()
    const synth = new Synth()
    expect(() => synth.play(synthMock.ctx, synthMock.out, 0, makeNote(), patch, () => undefined)).not.toThrow()
    expect(synthMock.connections.some(([, target]) => target === synthMock.out)).toBe(true)
  })
})

describe('phase 5 zero-asset voices (brass, marimba, shaker, arp)', () => {
  const PHASE5_VOICES = ['brass', 'marimba', 'shaker', 'arp'] as const

  it('registers all four voices with expected specs and zero namespace collisions', () => {
    for (const name of PHASE5_VOICES) {
      expect(name in voices).toBe(true)
      expect(name in VOICES).toBe(true)
      expect(name in OPS).toBe(false)
      expect(name in LAYERS).toBe(false)
      expect(name in SIGNALS).toBe(false)
      expect(name in PLACES).toBe(false)
      expect(name in CONSTANTS).toBe(false)
    }

    expect(voices.brass).toMatchObject({ base: 48, track: 'lyre', controls: ['gate', 'tone', 'decay', 'res'] })
    expect(voices.marimba).toMatchObject({ base: 60, track: 'lyre', controls: ['tone', 'decay', 'drive'] })
    expect(voices.shaker).toMatchObject({ controls: ['tone', 'decay'] })
    expect(voices.shaker!.base).toBeUndefined()
    expect(voices.shaker!.track).toBeUndefined()
    expect(voices.arp).toMatchObject({ base: 72, track: 'lyre', controls: ['gate', 'tone', 'decay', 'drive'] })
  })

  it('executes brass, marimba, shaker, and arp across extremes, non-finite inputs, and safe node disconnects', () => {
    const scenarios: Partial<Note>[] = [
      {},
      { accent: true, tone: 1, decay: 1, drive: 1, res: 1, gate: 4, chord: [0, 4, 7] },
      { accent: false, tone: 0, decay: 0, drive: 0, res: 0, gate: 0.05, midi: 28, chord: [0, 3, 7, 10] },
      { midi: 96, stepSeconds: 0.04, gate: 0.25 },
      {
        midi: Number.NaN,
        stepSeconds: Number.NaN,
        gate: Number.POSITIVE_INFINITY,
        tone: Number.NaN,
        decay: -5,
        drive: Number.POSITIVE_INFINITY,
        res: Number.NEGATIVE_INFINITY,
        chord: [Number.NaN, 4],
      },
    ]

    for (const name of PHASE5_VOICES) {
      for (const scenario of scenarios) {
        const mock = createMockAudioContext(true)
        expect(() => voices[name]!.play(mock.ctx, mock.out, 1.5, makeNote(scenario), mock.kit)).not.toThrow()
        expect(mock.connections.some(([, target]) => target === mock.out)).toBe(true)
        expect(mock.schedules.length).toBeGreaterThan(0)
        for (const s of mock.schedules) {
          expect(s.start).toBe(1.5)
          if (s.kind === 'osc') expect(s.stop).toBeGreaterThan(1.5)
        }
        expect(() => mock.triggerEnded()).not.toThrow()
        expect(mock.disconnected).toBeGreaterThan(0)

        // Also verifies cleanup does not fail when mock nodes omit disconnect().
        const minimal = createMockAudioContext(false)
        expect(() =>
          voices[name]!.play(minimal.ctx, minimal.out, Number.NaN, makeNote(scenario), minimal.kit),
        ).not.toThrow()
        expect(() => minimal.triggerEnded()).not.toThrow()
      }
    }
  })

  it('wires expected synthesis blocks for brass, marimba, shaker, and arp', () => {
    const brassMock = createMockAudioContext()
    voices.brass!.play(brassMock.ctx, brassMock.out, 0, makeNote({ midi: 48, chord: [0, 4, 7] }), brassMock.kit)
    // Detuned dual-saw per chord tone = 6 oscillators + 2 stereo panners + 1 lowpass filter.
    expect(brassMock.created.oscillators).toBe(6)
    expect(brassMock.created.panners).toBe(2)
    expect(brassMock.created.filters).toBe(1)

    const marimbaMock = createMockAudioContext()
    voices.marimba!.play(marimbaMock.ctx, marimbaMock.out, 0, makeNote({ midi: 60, chord: [0, 4, 7] }), marimbaMock.kit)
    // Sine fundamental + 4th harmonic per chord tone = 6 oscillators + 1 mallet click buffer + bandpass + shaper.
    expect(marimbaMock.created.oscillators).toBe(6)
    expect(marimbaMock.created.buffers).toBe(1)
    expect(marimbaMock.created.filters).toBe(1)
    expect(marimbaMock.created.shapers).toBe(1)

    const shakerMock = createMockAudioContext()
    voices.shaker!.play(shakerMock.ctx, shakerMock.out, 0, makeNote(), shakerMock.kit)
    // Highpass + bandpass filtered noise groove shaker.
    expect(shakerMock.created.oscillators).toBe(0)
    expect(shakerMock.created.buffers).toBe(1)
    expect(shakerMock.created.filters).toBe(2)

    const arpMock = createMockAudioContext()
    voices.arp!.play(arpMock.ctx, arpMock.out, 0, makeNote({ midi: 72, chord: [0, 4, 7] }), arpMock.kit)
    // Triangle carrier + FM mod + octave shimmer per chord tone = 9 oscillators + lowpass + shaper.
    expect(arpMock.created.oscillators).toBe(9)
    expect(arpMock.created.filters).toBe(1)
    expect(arpMock.created.shapers).toBe(1)
  })

  it('compiles and inspects band entries for brass, marimba, shaker, and arp cleanly', () => {
    const entries = {
      'band/brass': '(brass :notes (0 . . . 3 . 5 .) :chord (0 4 7) :gate 3 :tone 0.55 :decay 0.45 :res 0.35)',
      'band/marimba': '(marimba :notes (0 2 4 7 4 2 0 .) :chord (0 4) :tone 0.6 :decay 0.5 :drive 0.2)',
      'band/shaker': '(shaker :when (x x x x x x x x) :tone 0.65 :decay 0.35)',
      'band/arp': '(arp :notes (0 2 4 7 9 7 4 2) :chord (0 7) :gate 1 :tone 0.7 :decay 0.35 :drive 0.2)',
    }
    const inv = inspect(entries)
    const used = usage(entries)
    for (const name of PHASE5_VOICES) {
      const entryName = `band/${name}`
      expect(inv.entries[entryName]?.fault).toBeUndefined()
      expect(inv.entries[entryName]?.missing).toEqual([])
      expect(used).toContain(`voice/${name}@1`)
      expect(playerProfile('full').has(`voice/${name}@1`)).toBe(true)
      expect(playerProfile('audio-only').has(`voice/${name}@1`)).toBe(true)
      const fields = groupsOf(entryName, parse(entries[entryName as keyof typeof entries]))[0]!.fields.map((f) => f.key)
      expect(fields).toEqual(expect.arrayContaining([...voices[name]!.controls]))
    }
  })
})
