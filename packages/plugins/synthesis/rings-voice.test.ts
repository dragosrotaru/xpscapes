import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LAYERS, VOICES } from '../index.ts'
import { parse } from '../../scape-core/src/modules/lisp/_domain/parse.ts'
import { playerProfile } from '../../scape-core/src/modules/scape/_domain/capabilities.ts'
import { groupsOf } from '../../scape-core/src/modules/scape/_domain/forms.ts'
import { inspect } from '../../scape-core/src/modules/scape/_domain/inspect.ts'
import type { Kit, Note } from '../../scape-core/src/modules/scape/_domain/plugins.ts'
import {
  RINGS_DEFAULT_SEED,
  SplitMix64,
  measureAudio,
  renderRingsVoice,
  ringsVoice,
  ringsVoiceSpec,
} from './rings-voice.ts'

type RingsVectors = {
  schema: string
  v: number
  capability: string
  numeric: {
    name: string
    seed: string
    u64: string[]
    bipolar: number[]
    absTol: number
  }[]
  audio: {
    name: string
    params: {
      freqHz: number
      sampleRate: number
      frames: number
      velocity: number
      seed: string
      structure: number
      brightness: number
      damping: number
      position: number
      drive?: number
    }
    expected: {
      frames: number
      rms: number
      peak: number
      zeroCrossings: number
      spectralCentroidHz: number
      checkpoints: { index: number; value: number }[]
    }
    tolerances: {
      sampleAbsTol: number
      rmsAbsTol: number
      peakAbsTol: number
      centroidAbsTolHz: number
      zeroCrossingsAbsTol: number
    }
  }[]
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../scape-core/conformance/capabilities/rings-v1.json'), 'utf8'),
) as RingsVectors

function createMockAudioContext(withDisconnect = true) {
  const buffers: Float32Array[] = []
  const started: number[] = []
  const endedHooks: (() => void)[] = []
  let connectedToOut = false
  let disconnected = 0

  const out = { kind: 'destination' } as unknown as AudioNode

  const ctx = {
    sampleRate: 48000,
    createBuffer(channels: number, length: number) {
      expect(channels).toBe(1)
      const data = new Float32Array(length)
      buffers.push(data)
      return {
        length,
        duration: length / 48000,
        numberOfChannels: 1,
        sampleRate: 48000,
        getChannelData: () => data,
      } as unknown as AudioBuffer
    },
    createBufferSource() {
      const node = {
        buffer: null as AudioBuffer | null,
        addEventListener(event: string, fn: () => void) {
          if (event === 'ended') endedHooks.push(fn)
        },
        start(when = 0) {
          if (!Number.isFinite(when)) throw new Error('Non-finite start')
          started.push(when)
        },
        connect(target: AudioNode) {
          if (target === out) connectedToOut = true
          return target
        },
        ...(withDisconnect
          ? {
              disconnect() {
                disconnected += 1
              },
            }
          : {}),
      }
      return node as unknown as AudioBufferSourceNode
    },
    createGain() {
      const node = {
        gain: { value: 1 },
        connect(target: AudioNode) {
          if (target === out) connectedToOut = true
          return target
        },
        ...(withDisconnect
          ? {
              disconnect() {
                disconnected += 1
              },
            }
          : {}),
      }
      return node as unknown as GainNode
    },
  } as unknown as BaseAudioContext

  const kit: Kit = {
    noise: { duration: 2 } as unknown as AudioBuffer,
    lines: new Map(),
    name: 'band/rings',
  }

  return {
    ctx,
    out,
    kit,
    buffers,
    started,
    get connectedToOut() {
      return connectedToOut
    },
    get disconnected() {
      return disconnected
    },
    triggerEnded() {
      for (const hook of endedHooks) hook()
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
    drive: 0,
    res: 0.3,
    chord: [],
    seconds: 2,
    down: false,
    parameters: {
      structure: 0.25,
      brightness: 0.6,
      damping: 0.5,
      position: 0.5,
    },
    ...overrides,
  }
}

describe('voice/rings@1 deterministic modal resonator', () => {
  it('registers voice/rings@1 alongside layer/rings@1 with expected controls and profiles', () => {
    expect(VOICES.rings).toBe(ringsVoiceSpec)
    expect(VOICES.rings?.capability).toBe('voice/rings@1')
    expect(LAYERS.rings?.capability).toBe('layer/rings@1')
    expect(playerProfile('full').has('voice/rings@1')).toBe(true)
    expect(playerProfile('full').has('layer/rings@1')).toBe(true)
    expect(playerProfile('audio-only').has('voice/rings@1')).toBe(true)
    expect(playerProfile('audio-only').has('layer/rings@1')).toBe(false)

    const entry = '(rings :notes (0 . 2 4) :structure 0.3 :brightness 0.7 :damping 0.6 :position 0.4)'
    const inv = inspect({ 'band/resonator': entry })
    expect(inv.entries['band/resonator']?.fault).toBeUndefined()
    const keys = groupsOf('band/resonator', parse(entry))[0]!.fields.map((f) => f.key)
    expect(keys).toEqual(
      expect.arrayContaining(['structure', 'brightness', 'damping', 'position', 'tone', 'decay', 'drive', 'pitch']),
    )
  })

  it('matches every SplitMix64 numeric conformance vector bit-for-bit', () => {
    for (const vec of VECTORS.numeric) {
      const rng = new SplitMix64(BigInt(vec.seed))
      const actualU64 = vec.u64.map(() => '0x' + rng.nextU64().toString(16).padStart(16, '0'))
      expect(actualU64, vec.name).toEqual(vec.u64)

      const rng2 = new SplitMix64(BigInt(vec.seed))
      for (let i = 0; i < vec.bipolar.length; i++) {
        expect(Math.abs(rng2.nextBipolar() - vec.bipolar[i]!), `${vec.name}[${i}]`).toBeLessThanOrEqual(vec.absTol)
      }
    }
  })

  it('matches every pinned audio conformance vector in rings-v1.json with byte-exact determinism', () => {
    expect(VECTORS.audio.length).toBeGreaterThanOrEqual(4)
    for (const vec of VECTORS.audio) {
      const params = { ...vec.params, seed: BigInt(vec.params.seed) }
      const run1 = renderRingsVoice(params)
      const run2 = renderRingsVoice(params)

      // Byte-exact determinism across repeated runs.
      expect(Buffer.from(run1.buffer).equals(Buffer.from(run2.buffer)), `${vec.name} determinism`).toBe(true)

      // Finite & bounded in [-1, 1] for every sample.
      for (let i = 0; i < run1.length; i++) {
        const s = run1[i]!
        expect(Number.isFinite(s), `${vec.name}[${i}] finite`).toBe(true)
        expect(s, `${vec.name}[${i}] lower`).toBeGreaterThanOrEqual(-1)
        expect(s, `${vec.name}[${i}] upper`).toBeLessThanOrEqual(1)
      }

      const indices = vec.expected.checkpoints.map((c) => c.index)
      const metrics = measureAudio(run1, vec.params.sampleRate, indices)
      expect(metrics.frames, vec.name).toBe(vec.expected.frames)
      expect(Math.abs(metrics.rms - vec.expected.rms), `${vec.name} rms`).toBeLessThanOrEqual(vec.tolerances.rmsAbsTol)
      expect(Math.abs(metrics.peak - vec.expected.peak), `${vec.name} peak`).toBeLessThanOrEqual(
        vec.tolerances.peakAbsTol,
      )
      expect(Math.abs(metrics.zeroCrossings - vec.expected.zeroCrossings), `${vec.name} zc`).toBeLessThanOrEqual(
        vec.tolerances.zeroCrossingsAbsTol,
      )
      expect(
        Math.abs(metrics.spectralCentroidHz - vec.expected.spectralCentroidHz),
        `${vec.name} centroid`,
      ).toBeLessThanOrEqual(vec.tolerances.centroidAbsTolHz)

      expect(metrics.checkpoints.length).toBe(vec.expected.checkpoints.length)
      for (let i = 0; i < vec.expected.checkpoints.length; i++) {
        const got = metrics.checkpoints[i]!
        const want = vec.expected.checkpoints[i]!
        expect(got.index).toBe(want.index)
        expect(Math.abs(got.value - want.value), `${vec.name}@${want.index}`).toBeLessThanOrEqual(
          vec.tolerances.sampleAbsTol,
        )
      }
    }
  })

  it('obeys physical resonator invariants across brightness, damping, structure, and non-finite inputs', () => {
    const base = {
      freqHz: 261.6255653005986,
      sampleRate: 48000,
      frames: 8192,
      velocity: 0.85,
      seed: RINGS_DEFAULT_SEED,
      structure: 0.25,
      brightness: 0.2,
      damping: 0.5,
      position: 0.3,
    }

    const dark = measureAudio(renderRingsVoice({ ...base, brightness: 0.1 }), 48000)
    const bright = measureAudio(renderRingsVoice({ ...base, brightness: 0.95 }), 48000)
    expect(bright.spectralCentroidHz).toBeGreaterThan(dark.spectralCentroidHz)

    const shortDecay = renderRingsVoice({ ...base, damping: 0.05 })
    const longDecay = renderRingsVoice({ ...base, damping: 0.95 })
    const shortTail = measureAudio(shortDecay.subarray(4096), 48000)
    const longTail = measureAudio(longDecay.subarray(4096), 48000)
    expect(longTail.rms).toBeGreaterThan(shortTail.rms)

    const harmonic = measureAudio(renderRingsVoice({ ...base, structure: 0, brightness: 0.8 }), 48000)
    const metallic = measureAudio(renderRingsVoice({ ...base, structure: 0.95, brightness: 0.8 }), 48000)
    expect(metallic.spectralCentroidHz).toBeGreaterThan(harmonic.spectralCentroidHz)

    // Non-finite inputs must still produce strictly finite samples in [-1, 1].
    const guarded = renderRingsVoice({
      freqHz: Number.NaN,
      sampleRate: Number.POSITIVE_INFINITY,
      frames: 512,
      velocity: Number.NaN,
      seed: 0n,
      structure: Number.NEGATIVE_INFINITY,
      brightness: Number.NaN,
      damping: Number.POSITIVE_INFINITY,
      position: Number.NaN,
      drive: Number.NaN,
    })
    expect(guarded.length).toBe(512)
    for (let i = 0; i < guarded.length; i++) {
      expect(Number.isFinite(guarded[i]!)).toBe(true)
      expect(Math.abs(guarded[i]!)).toBeLessThanOrEqual(1)
    }
  })

  it('plays cleanly through Web Audio with AudioBuffer, chords, deterministic output, and cleanupOnEnd', () => {
    const mockA = createMockAudioContext(true)
    const mockB = createMockAudioContext(true)
    const note = makeNote({ midi: 64, accent: true, chord: [0, 4, 7], drive: 0.25 })

    ringsVoice(mockA.ctx, mockA.out, 1.25, note, mockA.kit)
    ringsVoice(mockB.ctx, mockB.out, 1.25, note, mockB.kit)

    expect(mockA.connectedToOut).toBe(true)
    expect(mockA.started).toEqual([1.25])
    expect(mockA.buffers.length).toBe(1)
    expect(mockA.buffers[0]!.length).toBeGreaterThan(4096)
    // Deterministic across identical scheduled Web Audio notes.
    expect(Buffer.from(mockA.buffers[0]!.buffer).equals(Buffer.from(mockB.buffers[0]!.buffer))).toBe(true)
    expect(measureAudio(mockA.buffers[0]!, 48000).peak).toBeGreaterThan(0.05)

    mockA.triggerEnded()
    expect(mockA.disconnected).toBe(2)

    // Tolerates mock contexts omitting disconnect() and non-finite note fields.
    const minimal = createMockAudioContext(false)
    expect(() =>
      ringsVoice(
        minimal.ctx,
        minimal.out,
        Number.NaN,
        makeNote({
          midi: Number.NaN,
          tone: Number.NaN,
          decay: Number.POSITIVE_INFINITY,
          drive: Number.NEGATIVE_INFINITY,
          chord: [Number.NaN, 7],
          parameters: { structure: Number.NaN, brightness: -2, damping: 5, position: Number.NaN },
        }),
        minimal.kit,
      ),
    ).not.toThrow()
    expect(() => minimal.triggerEnded()).not.toThrow()
  })
})
