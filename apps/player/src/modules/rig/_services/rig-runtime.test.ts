import { describe, expect, it, vi } from 'vitest'
import { playerProfile } from '@xpscapes/scape-core/scape/capabilities'
import { header } from '@xpscapes/scape-core/scape/header'
import type { Change, ContentSource } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from '../../studio/live/env.ts'
import { RigRuntime } from './rig-runtime.ts'

async function createTestEnv(texts: Record<string, string>) {
  const hdr = header('(scape "Rig Runtime Test" :language 2)')
  const setSpy = vi.fn(async () => {})
  let emitChange: ((change: Change) => void) | undefined

  const source: ContentSource = {
    mode: 'editor',
    all: async () => ({
      ...hdr,
      texts: { ...texts },
      media: {},
    }),
    set: setSpy,
    create: async () => {},
    keep: async () => {},
    remove: async () => {},
    events: (handlers) => {
      emitChange = handlers.change
      return () => {}
    },
  }

  const env = await LiveEnv.connect(source, playerProfile('full'), 'full')
  return { env, setSpy, emitChange: (change: Change) => emitChange?.(change) }
}

describe('RigRuntime 60 Hz zero-disk-write engine', () => {
  it('routes 60 Hz signals through CHOP chains via env.setLiveSignal with ZERO disk writes and ZERO slow onChange', async () => {
    const { env, setSpy } = await createTestEnv({
      'control/energy': '0.2',
      'control/glow': '0.3',
      'look/intensity': '0.5',
      tempo: '120',
      rig: `
(rig
  (patch
    :id "kick-energy"
    :from "audio/kick"
    :to "control/energy"
    :enabled true
    :ops ((sig/smooth :attack 0 :release 0.1)
          (sig/range :inMin 0 :inMax 1 :outMin 0.2 :outMax 0.9 :clamp true)))
  (patch
    :id "kick-glow"
    :from "audio/kick"
    :to "control/glow"
    :ops ((sig/curve :exp 2))))
`,
    })

    const onChangeSpy = vi.fn()
    const onSignalSpy = vi.fn()
    env.onChange(onChangeSpy)
    const unsubSig = env.onSignal(onSignalSpy)

    const runtime = new RigRuntime(env)
    const initialRevision = env.revision

    // Step 120 frames at 60 Hz with live audio kick hits
    for (let i = 0; i < 120; i++) {
      runtime.step({
        dt: 1 / 60,
        levels: { kick: i === 0 ? 1 : 0.5, rms: 0.6 },
        beatPhase: (i % 30) / 30,
        barPhase: (i % 120) / 120,
        bpm: 120,
        playing: true,
      })
    }

    // ZERO disk writes, ZERO slow structural onChange calls, ZERO revision bumps!
    expect(setSpy).not.toHaveBeenCalled()
    expect(onChangeSpy).not.toHaveBeenCalled()
    expect(env.revision).toBe(initialRevision)
    expect(onSignalSpy).toHaveBeenCalled()

    // Authored disk texts remain completely untouched
    expect(env.text('control/energy')).toBe('0.2')
    expect(env.text('control/glow')).toBe('0.3')

    // 1-to-many CHOP math verified:
    // After 120 frames at kick = 0.5, sig/smooth settled to ~0.5 -> sig/range(0..1 -> 0.2..0.9) = 0.55
    expect(env.number('control/energy', {})).toBeCloseTo(0.55, 2)
    // sig/curve :exp 2 on 0.5 = 0.25
    expect(env.number('control/glow', {})).toBeCloseTo(0.25, 4)

    // listTargets discovers control/*, look/*, and tempo
    expect(runtime.listTargets()).toEqual(['control/energy', 'control/glow', 'look/intensity', 'tempo'])

    unsubSig()
    runtime.dispose()
    env.close()
  })

  it('supports many-to-1 weighted summing into a shared target and clears live signals when cables are removed or disabled', async () => {
    const { env } = await createTestEnv({
      'control/glow': '0.15',
      'control/energy': '0.25',
    })

    const runtime = new RigRuntime(env)

    // User adds two cables targeting control/glow (many-to-1) -> persists to env.text('rig')
    const p1 = runtime.addPatch({
      id: 'kick-glow',
      from: 'audio/kick',
      to: 'control/glow',
      weight: 0.6,
    })
    const p2 = runtime.addPatch({
      id: 'mod-glow',
      from: 'midi/cc-1',
      to: 'control/glow',
      weight: 0.4,
    })

    expect(env.text('rig')).toContain(':id "kick-glow"')
    expect(env.text('rig')).toContain(':id "mod-glow"')

    runtime.step({
      dt: 1 / 60,
      levels: { kick: 0.5 },
      midi: { cc: { 1: 127 } },
    })
    // 0.5 * 0.6 + 1.0 * 0.4 = 0.7
    expect(env.number('control/glow', {})).toBeCloseTo(0.7, 4)

    // Disabling p1 leaves only p2 driving control/glow
    runtime.updatePatch(p1.id, { enabled: false })
    runtime.step({
      dt: 1 / 60,
      levels: { kick: 0.5 },
      midi: { cc: { 1: 127 } },
    })
    expect(env.number('control/glow', {})).toBeCloseTo(0.4, 4)

    // Removing the last enabled cable clears the live signal so control/glow reverts to authored 0.15
    runtime.removePatch(p2.id)
    expect(env.liveSignal('control/glow')).toBeUndefined()
    expect(env.number('control/glow', {})).toBe(0.15)

    runtime.dispose()
    env.close()
  })

  it('tracks genuine SignalBus telemetry that starts at 0, spikes on real signal, and decays back to 0 when silent', async () => {
    const { env } = await createTestEnv({
      'control/energy': '0.0',
      rig: '(rig (patch :id "kick-energy" :from "audio/kick" :to "control/energy"))',
    })

    const runtime = new RigRuntime(env)

    // Before any signal flows, telemetry is strictly 0 (no fake animations!)
    const initial = runtime.getTelemetry()
    expect(initial.sources['audio/kick']?.active).toBe(0)
    expect(initial.cables['kick-energy']?.active).toBe(0)
    expect(initial.targets['control/energy']?.active).toBe(0)

    // Real silence frames still remain strictly 0
    runtime.step({ dt: 1 / 60, levels: { kick: 0, rms: 0 }, playing: false })
    const silent = runtime.getTelemetry()
    expect(silent.sources['audio/kick']?.active).toBe(0)
    expect(silent.cables['kick-energy']?.active).toBe(0)

    // Real kick impulse spikes source, cable, and target telemetry
    runtime.step({ dt: 1 / 60, levels: { kick: 0.9, rms: 0.7 }, playing: true })
    const hot = runtime.getTelemetry()
    expect(hot.sources['audio/kick']?.active).toBeGreaterThan(0.8)
    expect(hot.sources['audio/kick']?.peak).toBeCloseTo(0.9, 4)
    expect(hot.cables['kick-energy']?.active).toBeGreaterThan(0.8)
    expect(hot.cables['kick-energy']?.value).toBeCloseTo(0.9, 4)
    expect(hot.targets['control/energy']?.active).toBeGreaterThan(0.8)

    // Extended silence (6 seconds) decays real SignalBus activity and peak cleanly back to 0
    for (let i = 0; i < 60; i++) {
      runtime.step({ dt: 0.1, levels: { kick: 0, rms: 0 }, playing: false })
    }
    const decayed = runtime.getTelemetry()
    expect(decayed.sources['audio/kick']?.active).toBe(0)
    expect(decayed.sources['audio/kick']?.peak).toBe(0)
    expect(decayed.cables['kick-energy']?.active).toBe(0)
    expect(decayed.targets['control/energy']?.active).toBe(0)

    runtime.dispose()
    env.close()
  })

  it('reloads dynamically when rig.pal changes externally and discovers dynamic audio/MIDI channels', async () => {
    const { env, emitChange } = await createTestEnv({
      'control/glow': '0.1',
      'control/energy': '0.2',
    })

    const runtime = new RigRuntime(env)

    // Dynamic audio channel & MIDI CC appear during live performance
    runtime.step({
      dt: 1 / 60,
      levels: { channels: { 'ch-1-2': 0.75 } },
      midi: { cc: { 16: 64 } },
    })
    const sourceIds = runtime.listSources().map((s) => s.id)
    expect(sourceIds).toContain('audio/ch-1-2')
    expect(sourceIds).toContain('midi/cc-16')

    // External edit to content/rig.pal via SSE/disk reloads the graph automatically
    emitChange({
      name: 'rig',
      text: '(rig (patch :id "ch12-glow" :from "audio/ch-1-2" :to "control/glow"))',
      from: null,
    })

    runtime.step({
      dt: 1 / 60,
      levels: { channels: { 'ch-1-2': 0.8 } },
    })
    expect(env.number('control/glow', {})).toBeCloseTo(0.8, 4)

    // External edit removing the patch clears the live signal
    emitChange({ name: 'rig', text: '(rig)', from: null })
    expect(env.liveSignal('control/glow')).toBeUndefined()
    expect(env.number('control/glow', {})).toBe(0.1)

    runtime.dispose()
    env.close()
  })

  it('executes stateful CHOP processors (sig/env-follow, sig/onset, sig/clamp, sig/lfo) accurately at 60 Hz', async () => {
    const { env, setSpy } = await createTestEnv({
      'control/env': '0',
      'control/hit': '0',
      'control/wave': '0',
      rig: `
(rig
  (patch
    :id "env-clamped"
    :from "audio/low"
    :to "control/env"
    :ops ((sig/env-follow :attack 0 :release 0.2 :gain 2)
          (sig/clamp :min 0 :max 1)))
  (patch
    :id "onset-hit"
    :from "audio/kick"
    :to "control/hit"
    :ops ((sig/onset :threshold 0.3 :hold 0.05 :cooldown 0.1)))
  (patch
    :id "beat-lfo"
    :from "clock/beat"
    :to "control/wave"
    :ops ((sig/lfo :shape sine :rate 1 :sync true :depth 0.5 :offset 0.5))))
`,
    })

    const runtime = new RigRuntime(env)

    // Frame 1: low=0.8 * gain 2 = 1.6 -> clamped to 1.0; kick=0.9 triggers onset -> 1; beatPhase=0.25 -> sin(pi/2)=1 -> 1.0
    runtime.step({
      dt: 1 / 60,
      levels: { low: 0.8, kick: 0.9 },
      beatPhase: 0.25,
      barPhase: 0.0625,
      bpm: 120,
      playing: true,
    })

    expect(setSpy).not.toHaveBeenCalled()
    expect(env.number('control/env', {})).toBeCloseTo(1, 4)
    expect(env.number('control/hit', {})).toBe(1)
    expect(env.number('control/wave', {})).toBeCloseTo(1, 4)

    // Frame 2 at beatPhase 0.75 -> sin(3pi/2) = -1 -> offset 0.5 + depth 0.5 * (-1) = 0
    runtime.step({
      dt: 1 / 60,
      levels: { low: 0, kick: 0 },
      beatPhase: 0.75,
      barPhase: 0.1875,
      bpm: 120,
      playing: true,
    })
    expect(env.number('control/wave', {})).toBeCloseTo(0, 4)

    // After ~0.18 s of silence, envelope follower (1.6 -> ~0.65) decays smoothly below clamp ceiling
    for (let i = 0; i < 10; i++) {
      runtime.step({
        dt: 1 / 60,
        levels: { low: 0, kick: 0 },
        beatPhase: 0.75,
        barPhase: 0.1875,
        bpm: 120,
        playing: true,
      })
    }
    expect(env.number('control/env', {})).toBeLessThan(1)
    expect(env.number('control/env', {})).toBeGreaterThan(0.4)

    runtime.dispose()
    env.close()
  })
})
