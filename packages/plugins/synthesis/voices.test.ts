import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '../index.ts'
import { CONSTANTS, OPS, PLACES, SIGNALS } from '../../scape-core/src/modules/lisp/_domain/ops.ts'
import { parse } from '../../scape-core/src/modules/lisp/_domain/parse.ts'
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

function createMockAudioContext() {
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

  function connectMethod(self: object) {
    return (target: AudioNode | AudioParam) => {
      connections.push([self, target])
      return target
    }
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
      }
      node.connect = connectMethod(node)
      return node as unknown as OscillatorNode
    },
    createGain() {
      created.gains += 1
      const node = {
        gain: makeParam(1),
        connect: null as unknown,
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
      }
      node.connect = connectMethod(node)
      return node as unknown as WaveShaperNode
    },
    createStereoPanner() {
      created.panners += 1
      const node = {
        pan: makeParam(0),
        connect: null as unknown,
      }
      node.connect = connectMethod(node)
      return node as unknown as StereoPannerNode
    },
    createDelay() {
      const node = {
        delayTime: makeParam(0),
        connect: null as unknown,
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

  return { ctx, out, kit, created, connections, schedules }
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
