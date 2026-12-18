import { describe, expect, it } from 'vitest'
import { MAX_IMAGES, MAX_SLOTS } from '@xpscapes/scape-core/lisp/compile'
import type { LiveEnv } from '../studio/live/env.ts'
import { CHANGE_AT, IMAGES_AT, SLOTS_AT, UNIFORM_FLOATS, VisualDriver } from './driver.ts'

function mockEnv(entries: Record<string, number> = {}): LiveEnv {
  return {
    word: (_name: string, fallback: string) => fallback,
    texts4: () => undefined,
    text: () => undefined,
    form: (name: string) => (name in entries ? entries[name] : undefined),
    number: (name: string, _signals: Record<string, number>, fallback: number) => entries[name] ?? fallback,
  } as unknown as LiveEnv
}

describe('VisualDriver uniform layout', () => {
  it('aligns UNIFORM_FLOATS, SLOTS_AT, IMAGES_AT, and CHANGE_AT with MAX_IMAGES = 12', () => {
    expect(MAX_SLOTS).toBe(32)
    expect(MAX_IMAGES).toBe(12)
    expect(SLOTS_AT).toBe(48)
    expect(IMAGES_AT).toBe(SLOTS_AT + MAX_SLOTS)
    expect(CHANGE_AT).toBe(IMAGES_AT + MAX_IMAGES * 4)
    expect(UNIFORM_FLOATS).toBe(CHANGE_AT + 4)
    expect(UNIFORM_FLOATS).toBe(132)
  })

  it('writes slot values and scene change uniform at the updated 12-texture offsets', () => {
    const driver = new VisualDriver(mockEnv({ 'control/a': 0.25, 'control/b': 0.75 }))
    driver.slots = ['control/a', 'control/b']
    driver.startChange()

    const uniforms = driver.frame(1280, 720, 0.016)
    expect(uniforms).toHaveLength(UNIFORM_FLOATS)
    expect(uniforms[SLOTS_AT]).toBeCloseTo(0.25)
    expect(uniforms[SLOTS_AT + 1]).toBeCloseTo(0.75)
    // `u.img` (80..127) stays untouched by VisualDriver (owned by Renderer) while `u.change` lands at 128..131.
    expect(uniforms[IMAGES_AT]).toBe(0)
    expect(uniforms[CHANGE_AT - 1]).toBe(0)
    expect(uniforms[CHANGE_AT]).toBeGreaterThan(0.9)
    expect(uniforms[CHANGE_AT]).toBeLessThanOrEqual(1)
  })
})
