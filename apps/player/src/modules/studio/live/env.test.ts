import { describe, expect, it, vi } from 'vitest'
import { compilePicture, compilePictureGlsl, type Scape } from '@xpscapes/scape-core/lisp/compile'
import { playerProfile } from '@xpscapes/scape-core/scape/capabilities'
import { header } from '@xpscapes/scape-core/scape/header'
import { memorySource, type Change, type ContentSource } from '@xpscapes/scape-core/scape/source'
import type { Sound } from '@xpscapes/scape-core/scape/state'
import { hitAt, noteOf, readInstrument } from './band.ts'
import { LiveEnv, MissingCapabilityError, listSignalTargets } from './env.ts'

const SOUND = { root: 0, scale: 'aeolian' } as Sound

describe('LiveEnv capability contract enforcement and optional degradation', () => {
  it('throws structured MissingCapabilityError when a :requires capability is absent', async () => {
    const hdr = header(
      '(scape "Needs Future" :language 2 :used (layer/future@2 voice/rings@1) :requires (layer/future@2))',
    )
    const source = memorySource({ ...hdr, texts: {}, media: {} })

    let caught: unknown
    try {
      await LiveEnv.connect(source, playerProfile('audio-only'), 'audio-only')
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(MissingCapabilityError)
    const missingErr = caught as MissingCapabilityError
    expect(missingErr.missing).toEqual(['layer/future@2'])
    expect(missingErr.profile).toBe('audio-only')
    expect(missingErr.message).toContain('layer/future@2')
  })

  it('connects cleanly with optional :used layers absent and plumbs Picture.degraded through compileOptions', async () => {
    const hdr = header('(scape "Optional Visual" :language 2 :used (layer/hologram@1 layer/garden@1))')
    const source = memorySource({
      ...hdr,
      texts: {
        picture: '(stack (garden) (hologram :depth 3))',
      },
      media: {},
    })

    const env = await LiveEnv.connect(source, playerProfile('full'), 'full')
    expect(env.unsupported).toEqual(['layer/hologram@1'])
    expect(env.unsupportedFor('layer', 'hologram')).toBe('layer/hologram@1')

    const scape: Scape = {
      lookup: env.form,
      isImage: () => false,
      isModel: () => false,
      isVideo: () => false,
      isWord: () => false,
    }
    const wgsl = compilePicture(env.form('picture')!, scape, [], [], env.compileOptions())
    expect(wgsl.degraded).toEqual(['layer/hologram@1'])
    expect(wgsl.missing).toEqual([])
    expect(wgsl.wgsl).toContain('garden(p,')
    expect(wgsl.wgsl).toContain('return vec4f(0.0);')

    const glsl = compilePictureGlsl(env.form('picture')!, scape, [], [], env.compileOptions())
    expect(glsl.degraded).toEqual(['layer/hologram@1'])
    expect(glsl.glsl).toContain('return vec4(0.0);')
    env.close()
  })

  it('degrades optional :used voices to silent stubs while still faulting undeclared typos', async () => {
    const hdr = header('(scape "Optional Band" :language 2 :used (voice/future@2 voice/rings@1 voice/kick@1))')
    const source = memorySource({
      ...hdr,
      texts: {
        'band/future': '(future :notes (0 . 2 .) :warp 0.7 :in (peak))',
        'band/rings': '(rings :notes (0 . 4 .) :structure 0.35 :brightness 0.7 :damping 0.8 :position 0.25)',
        'band/kick': '(kick :when (x . . .))',
        'band/typo': '(banjo :when (x . . .))',
      },
      media: {},
    })

    // Full profile supports rings and kick, degrades optional future@2, and faults undeclared banjo.
    const fullEnv = await LiveEnv.connect(source, playerProfile('full'), 'full')
    expect(fullEnv.unsupported).toEqual(['voice/future@2'])

    const future = readInstrument(fullEnv, 'band/future')!
    expect(future.degraded).toBe(true)
    expect(future.capability).toBe('voice/future@2')
    expect(future.parts).toEqual(['peak'])
    expect(fullEnv.faults.has('band/future')).toBe(false)
    expect(hitAt(future, 0, { signals: {}, lookup: fullEnv.form })).toBeUndefined()

    const ringsInst = readInstrument(fullEnv, 'band/rings')!
    expect(ringsInst.degraded).toBeUndefined()
    const hit = hitAt(ringsInst, 0, { signals: {}, lookup: fullEnv.form })!
    const note = noteOf(ringsInst, hit, SOUND, 0.125, { signals: {}, lookup: fullEnv.form })
    expect(note.midi).toBe(60)
    expect(note.parameters).toEqual({ structure: 0.35, brightness: 0.7, damping: 0.8, position: 0.25 })

    expect(readInstrument(fullEnv, 'band/kick')?.degraded).toBeUndefined()
    expect(readInstrument(fullEnv, 'band/typo')).toBeUndefined()
    expect(fullEnv.faults.has('band/typo')).toBe(true)
    fullEnv.close()

    // Headless profile lacks voice/rings@1 (optional in :used) -> rings also degrades cleanly to silence.
    const headlessEnv = await LiveEnv.connect(source, playerProfile('headless'), 'headless')
    const degradedRings = readInstrument(headlessEnv, 'band/rings')!
    expect(degradedRings.degraded).toBe(true)
    expect(degradedRings.capability).toBe('voice/rings@1')
    expect(hitAt(degradedRings, 0, { signals: {}, lookup: headlessEnv.form })).toBeUndefined()
    headlessEnv.close()
  })
})

describe('LiveEnv fast in-memory live signals, signal targets, and SSE stale-echo rejection', () => {
  it('setLiveSignal never writes to disk or fires slow onChange, while firing onSignal immediately', async () => {
    const hdr = header('(scape "Signal Test" :language 2)')
    const setSpy = vi.fn(async () => {})
    const source: ContentSource = {
      mode: 'editor',
      all: async () => ({
        ...hdr,
        texts: {
          'control/glow': '0.25',
          'control/energy': '0.5',
          'look/intensity': '0.8',
          'look/palette': 'wine',
        },
        media: {},
      }),
      set: setSpy,
      create: async () => {},
      keep: async () => {},
      remove: async () => {},
      events: () => () => {},
    }

    const env = await LiveEnv.connect(source, playerProfile('full'), 'full')
    const onChangeSpy = vi.fn()
    const onSignalSpy = vi.fn()
    env.onChange(onChangeSpy)
    const unsubSignal = env.onSignal(onSignalSpy)

    const initialRevision = env.revision
    env.setLiveSignal('control/glow', 0.92)

    expect(setSpy).not.toHaveBeenCalled()
    expect(onChangeSpy).not.toHaveBeenCalled()
    expect(env.revision).toBe(initialRevision)
    expect(onSignalSpy).toHaveBeenCalledWith('control/glow', 0.92)
    expect(env.liveSignal('control/glow')).toBe(0.92)
    expect(env.liveSignals()).toEqual({ 'control/glow': 0.92 })
    expect(env.number('control/glow', {})).toBe(0.92)
    // Authored text on disk remains untouched
    expect(env.text('control/glow')).toBe('0.25')

    // Clearing reverts seamlessly to authored value without touching disk or slow onChange
    env.clearLiveSignal('control/glow')
    expect(setSpy).not.toHaveBeenCalled()
    expect(onChangeSpy).not.toHaveBeenCalled()
    expect(onSignalSpy).toHaveBeenLastCalledWith('control/glow', undefined)
    expect(env.number('control/glow', {})).toBe(0.25)

    // listSignalTargets never produces a 'control/control/' double prefix
    const targets = listSignalTargets(env)
    expect(targets).toContain('control/glow')
    expect(targets).toContain('control/energy')
    expect(targets).toContain('look/intensity')
    expect(targets.some((t) => t.startsWith('control/control/'))).toBe(false)
    expect(targets).not.toContain('look/palette')

    unsubSignal()
    env.close()
  })

  it('rejects out-of-order transient versions and ignores stale delayed SSE echoes during hold window', async () => {
    const hdr = header('(scape "Sync Test" :language 2)')
    let emitChange: ((change: Change) => void) | undefined
    const source: ContentSource = {
      mode: 'editor',
      all: async () => ({
        ...hdr,
        texts: { 'control/glow': '0.1' },
        media: {},
      }),
      set: async () => {},
      create: async () => {},
      keep: async () => {},
      remove: async () => {},
      events: (handlers) => {
        emitChange = handlers.change
        return () => {}
      },
    }

    const env = await LiveEnv.connect(source, playerProfile('full'), 'full')
    const now = Date.now()

    // Receive newer BroadcastChannel fast entry (version 5)
    expect(env.applyTransient('control/glow', '0.9', { version: 5, at: now, holdMs: 500 })).toBe(true)
    expect(env.text('control/glow')).toBe('0.9')

    // Older out-of-order BroadcastChannel packet (version 3) must be rejected
    expect(env.applyTransient('control/glow', '0.4', { version: 3, at: now - 10, holdMs: 500 })).toBe(false)
    expect(env.text('control/glow')).toBe('0.9')

    // Delayed 180ms SSE echo from an earlier disk write ('0.5') must NOT snap value backwards!
    emitChange?.({ name: 'control/glow', text: '0.5', from: null })
    expect(env.text('control/glow')).toBe('0.9')

    // Once disk catches up with matching text ('0.9'), the hold clears and subsequent edits apply normally
    emitChange?.({ name: 'control/glow', text: '0.9', from: null })
    expect(env.text('control/glow')).toBe('0.9')
    emitChange?.({ name: 'control/glow', text: '0.77', from: null })
    expect(env.text('control/glow')).toBe('0.77')

    env.close()
  })
})
