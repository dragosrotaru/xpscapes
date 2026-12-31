import { describe, expect, it } from 'vitest'
import {
  EMPTY_RIG,
  RIG_CHOP_PRESETS,
  RIG_SOURCE_GROUPS,
  addPatch,
  describeSource,
  describeTarget,
  listBuiltInSources,
  parseRigPal,
  removePatch,
  serializeRigPal,
  updatePatch,
  type RigDocument,
} from './rig-pal.ts'

describe('rig-pal parser and canonical serializer', () => {
  it('parses the canonical rig.pal format with 1-to-many fanout and CHOP op chains', () => {
    const source = `
(rig
  (patch
    :id "kick-energy"
    :from "audio/kick"
    :to "control/energy"
    :enabled true
    :ops ((sig/smooth :attack 0.01 :release 0.18)
          (sig/range :inMin 0 :inMax 1 :outMin 0.15 :outMax 0.95 :clamp true)))
  (patch
    :id "kick-glow"
    :from "audio/kick"
    :to "control/glow"
    :ops ((sig/curve :exp 1.6))))
`
    const rig = parseRigPal(source)
    expect(rig.errors).toBeUndefined()
    expect(rig.patches).toHaveLength(2)

    expect(rig.patches[0]).toEqual({
      id: 'kick-energy',
      from: 'audio/kick',
      to: 'control/energy',
      enabled: true,
      ops: [
        { op: 'sig/smooth', params: { attack: 0.01, release: 0.18 } },
        { op: 'sig/range', params: { inMin: 0, inMax: 1, outMin: 0.15, outMax: 0.95, clamp: true } },
      ],
    })

    expect(rig.patches[1]).toEqual({
      id: 'kick-glow',
      from: 'audio/kick',
      to: 'control/glow',
      enabled: true,
      ops: [{ op: 'sig/curve', params: { exp: 1.6 } }],
    })
  })

  it('round-trips cleanly and produces idempotent canonical output', () => {
    const original: RigDocument = {
      patches: [
        {
          id: 'kick-energy',
          from: 'audio/kick',
          to: 'control/energy',
          enabled: true,
          ops: [
            { op: 'sig/smooth', params: { attack: 0.01, release: 0.18 } },
            { op: 'sig/range', params: { inMin: 0, inMax: 1, outMin: 0.15, outMax: 0.95, clamp: true } },
          ],
        },
        {
          id: 'mod-glow',
          from: 'midi/cc-1',
          to: 'control/glow',
          enabled: false,
          weight: 0.65,
          ops: [
            { op: 'sig/lfo', params: { shape: 'tri', rate: 2, sync: true, depth: 0.4, offset: 0.5 } },
            { op: 'sig/clamp', params: { min: 0.1, max: 0.9, soft: 0.25 } },
          ],
        },
        {
          id: 'mix-intensity',
          from: 'audio/low',
          to: 'look/intensity',
          enabled: true,
          ops: [
            {
              op: 'sig/mix',
              params: {
                channels: ['audio/low', 'audio/high'],
                weights: [0.7, 0.3],
                normalize: true,
              },
            },
          ],
        },
      ],
    }

    const serialized1 = serializeRigPal(original)
    const parsed = parseRigPal(serialized1)
    expect(parsed.errors).toBeUndefined()
    expect(parsed).toEqual(original)

    const serialized2 = serializeRigPal(parsed)
    expect(serialized2).toBe(serialized1)
  })

  it('normalizes kebab-case CHOP parameter aliases and supports bare-symbol channels', () => {
    const source = `
(rig
  (patch
    :id "band-sub"
    :from audio/low
    :to control/sub
    :ops ((sig/band :min-hz 30 :max-hz 120 :gain 1.5)
          (sig/range :in-min 0 :in-max 1 :out-min 0.2 :out-max 0.8))))
`
    const rig = parseRigPal(source)
    expect(rig.errors).toBeUndefined()
    expect(rig.patches[0]?.from).toBe('audio/low')
    expect(rig.patches[0]?.to).toBe('control/sub')
    expect(rig.patches[0]?.ops).toEqual([
      { op: 'sig/band', params: { minHz: 30, maxHz: 120, gain: 1.5 } },
      { op: 'sig/range', params: { inMin: 0, inMax: 1, outMin: 0.2, outMax: 0.8 } },
    ])
  })

  it('serializes empty rig cleanly as (rig)', () => {
    expect(serializeRigPal(EMPTY_RIG)).toBe('(rig)')
    expect(parseRigPal('(rig)')).toEqual({ patches: [] })
    expect(parseRigPal('   \n  ')).toEqual({ patches: [] })
  })

  it('handles invalid Pal text resiliently without throwing and preserves valid patches', () => {
    const unclosed = parseRigPal('(rig (patch :id "broken"')
    expect(unclosed.patches).toEqual([])
    expect(unclosed.errors?.length).toBeGreaterThan(0)

    const wrongRoot = parseRigPal('(midi (cc 1 74 control/glow))')
    expect(wrongRoot.patches).toEqual([])
    expect(wrongRoot.errors?.[0]).toContain('(rig ...)')

    const partial = parseRigPal(`
(rig
  (not-a-patch :from "a" :to "b")
  (patch :id "missing-to" :from "audio/kick")
  (patch
    :id "valid-one"
    :from "audio/kick"
    :to "control/glow"
    :ops ((sig/nonexistent :foo 1)
          (sig/curve :exp 2)))
  (patch :id "valid-one" :from "audio/hat" :to "control/sparkle"))
`)
    expect(partial.patches).toHaveLength(2)
    expect(partial.patches[0]?.id).toBe('valid-one')
    expect(partial.patches[0]?.ops).toEqual([{ op: 'sig/curve', params: { exp: 2 } }])
    // Duplicate patch ID was disambiguated safely instead of lost or crashing.
    expect(partial.patches[1]?.id).not.toBe('valid-one')
    expect(partial.patches[1]?.from).toBe('audio/hat')
    expect(partial.errors?.length).toBeGreaterThanOrEqual(4)
  })
})

describe('immutable rig patch helpers and source catalogue', () => {
  it('supports 1-to-many addPatch, updatePatch, and removePatch with unique auto-IDs', () => {
    let rig = EMPTY_RIG
    rig = addPatch(rig, { from: 'audio/kick', to: 'control/energy' })
    rig = addPatch(rig, { from: 'audio/kick', to: 'control/glow' })
    rig = addPatch(rig, { from: 'audio/kick', to: 'control/glow' })

    expect(rig.patches.map((p) => p.id)).toEqual(['kick-energy', 'kick-glow', 'kick-glow-2'])
    expect(rig.patches.every((p) => p.enabled)).toBe(true)

    const updated = updatePatch(rig, 'kick-glow', {
      enabled: false,
      weight: 0.5,
      ops: [{ op: 'sig/smooth', params: { attack: 0.02, release: 0.25 } }],
    })
    expect(updated.patches[1]).toEqual({
      id: 'kick-glow',
      from: 'audio/kick',
      to: 'control/glow',
      enabled: false,
      weight: 0.5,
      ops: [{ op: 'sig/smooth', params: { attack: 0.02, release: 0.25 } }],
    })
    // Original rig remains untouched (immutable).
    expect(rig.patches[1]?.enabled).toBe(true)

    const removed = removePatch(updated, 'kick-glow-2')
    expect(removed.patches.map((p) => p.id)).toEqual(['kick-energy', 'kick-glow'])
    expect(removePatch(removed, 'does-not-exist')).toBe(removed)
  })

  it('lists all built-in sources grouped cleanly into Audio Input, Clock & Tempo, and MIDI Input plus dynamic channels', () => {
    expect(RIG_SOURCE_GROUPS.map((g) => g.label)).toEqual(['Audio Input', 'Clock & Tempo', 'MIDI Input'])

    const builtin = listBuiltInSources()
    const ids = builtin.map((s) => s.id)
    expect(ids).toEqual([
      'audio/rms',
      'audio/low',
      'audio/mid',
      'audio/high',
      'audio/kick',
      'audio/clap',
      'audio/hat',
      'clock/beat',
      'clock/bar',
      'clock/bpm',
      'midi/note',
      'midi/vel',
      'midi/cc-1',
      'midi/cc-74',
      'midi/bend',
    ])

    const withDynamic = listBuiltInSources(['audio/ch-1-2', 'audio/ch-3-4', 'midi/cc-16', 'audio/kick'])
    expect(withDynamic.find((s) => s.id === 'audio/ch-1-2')).toEqual({
      id: 'audio/ch-1-2',
      label: 'Channel 1–2',
      group: 'audio',
      groupLabel: 'Audio Input',
      dynamic: true,
    })
    expect(withDynamic.find((s) => s.id === 'midi/cc-16')).toEqual({
      id: 'midi/cc-16',
      label: 'MIDI CC 16',
      group: 'midi',
      groupLabel: 'MIDI Input',
      dynamic: true,
    })
    // No duplicate audio/kick
    expect(withDynamic.filter((s) => s.id === 'audio/kick')).toHaveLength(1)

    expect(describeSource('audio/kick')).toBe('Kick Hit')
    expect(describeSource('midi/cc-74')).toBe('Filter / Brightness (CC 74)')
    expect(describeTarget('control/energy')).toEqual({ label: 'Energy', group: 'Control' })
    expect(describeTarget('look/intensity')).toEqual({ label: 'Intensity', group: 'Look' })
    expect(describeTarget('tempo')).toEqual({ label: 'Tempo', group: 'Tempo' })

    expect(RIG_CHOP_PRESETS.map((p) => p.op)).toEqual([
      'sig/smooth',
      'sig/range',
      'sig/curve',
      'sig/env-follow',
      'sig/onset',
      'sig/clamp',
      'sig/lfo',
    ])
  })
})
