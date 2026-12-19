import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readContent, STARTER_SCAPE } from '../scape/_services/content.ts'
import { runScapeQaSweep } from './_domain/qa-sweep.ts'

describe('runScapeQaSweep', () => {
  it('passes canonical First Light with 0 issues and compiles both WGSL and GLSL', () => {
    const { texts, assets } = readContent(join(STARTER_SCAPE, 'content'))
    const report = runScapeQaSweep(texts, assets)

    expect(report.passed).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.scenesChecked).toBe(1)
    expect(report.wgslCompiled).toBe(1)
    expect(report.glslCompiled).toBe(1)
    expect(report.controlsSwept).toBe(3)
    expect(report.requiredCapabilities).toEqual([
      'layer/mist@1',
      'layer/oculus@1',
      'layer/rings@1',
      'layer/stack@1',
      'voice/synth@1',
    ])
    // Report must be cleanly JSON-serializable.
    expect(JSON.parse(JSON.stringify(report))).toEqual(report)
  })

  it('discovers and compiles picture plus every scene/* entry swapped into scene, including safe inline SVG', () => {
    const texts: Record<string, string> = {
      picture: '(stack scene (mist control/depth))',
      scene: 'scene/horizon',
      'scene/horizon': '(stack (stars :density 1.2) (grid :glow (+ 0.7 (* 0.4 kick))))',
      'scene/emblem': '(stack (shade 0.08) (image assets/badge :tint 0.4))',
      'assets/badge.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24"/></svg>',
      'control/depth': '(+ 0.2 (* 0.3 level))',
      'look/palette': 'amber',
      'palette/amber': '("#0b0408" "#5a1027" "#c8923a" "#ffe6b0")',
      'look/change': 'melt',
      'look/intensity': '(+ 0.4 (* 0.5 kick))',
      tempo: '124',
      swing: '0.1',
    }

    const report = runScapeQaSweep(texts)
    expect(report.passed).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.scenesChecked).toBe(3)
    expect(report.wgslCompiled).toBe(3)
    expect(report.glslCompiled).toBe(3)
    expect(report.controlsSwept).toBe(4)
    expect(report.requiredCapabilities).toContain('media/image@1')
    expect(report.requiredCapabilities).toContain('layer/stars@1')
    expect(report.requiredCapabilities).toContain('layer/grid@1')
  })

  it('catches syntax faults and unresolved references deterministically', () => {
    const report = runScapeQaSweep({
      picture: '(stack (mosaic) (mist control/missing))',
      'control/broken': '(+ 1 2',
      tempo: '120',
    })

    expect(report.passed).toBe(false)
    expect(report.issues.some((i) => i.entry === 'control/broken' && i.code === 'parse_fault')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'picture' && i.code === 'missing_reference')).toBe(true)
  })

  it('catches texture (> 12 images) and uniform slot (> 8 slots) budget overflows', () => {
    const thirteenCards = `(stack ${Array.from({ length: 13 }, (_, i) => `(text "CARD ${i}")`).join(' ')})`
    const textureReport = runScapeQaSweep({ picture: thirteenCards })
    expect(textureReport.passed).toBe(false)
    expect(textureReport.issues.some((i) => i.entry === 'picture' && i.code === 'texture_budget_exceeded')).toBe(true)

    const nineSlotsScape: Record<string, string> = {}
    for (let i = 0; i < 9; i++) {
      nineSlotsScape[`control/s${i}`] = String((i + 1) * 0.1)
    }
    const sumExpr = `(+ ${Array.from({ length: 9 }, (_, i) => `control/s${i}`).join(' ')})`
    nineSlotsScape.picture = `(shade ${sumExpr})`

    const slotReport = runScapeQaSweep(nineSlotsScape)
    expect(slotReport.passed).toBe(false)
    expect(slotReport.wgslCompiled).toBe(1)
    expect(slotReport.glslCompiled).toBe(1)
    expect(slotReport.issues.some((i) => i.entry === 'picture' && i.code === 'slot_budget_exceeded')).toBe(true)
  })

  it('catches non-finite control expressions across zero, mid, and peak signal vectors', () => {
    const report = runScapeQaSweep({
      picture: '(mosaic)',
      tempo: '120',
      'control/divzero': '(/ 1 kick)',
      'control/nanroot': '(sqrt (- energy 1))',
      'control/peakinf': '(/ 1 (- 1 onset))',
      'control/safe': '(remap kick 0 1 0.2 0.9)',
    })

    expect(report.passed).toBe(false)
    expect(report.controlsSwept).toBe(5)
    expect(report.issues.some((i) => i.entry === 'control/divzero' && i.code === 'non_finite_control')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'control/nanroot' && i.code === 'non_finite_control')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'control/peakinf' && i.code === 'non_finite_control')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'control/safe')).toBe(false)
  })

  it('catches GPU/CPU option misuse in scene/* and non-finite words/* macros', () => {
    const report = runScapeQaSweep({
      picture: '(stack scene (mist 0.2))',
      scene: 'scene/good',
      'scene/good': '(mosaic)',
      'scene/bad-text': '(text "BROKEN" :size x)',
      'words/bad': '(define bad :scale (range 0 1 0.5) (/ scale kick))',
    })

    expect(report.passed).toBe(false)
    expect(report.scenesChecked).toBe(3)
    expect(report.wgslCompiled).toBe(2)
    expect(report.glslCompiled).toBe(2)
    expect(report.issues.some((i) => i.entry === 'scene/bad-text' && i.code === 'wgsl_compile_error')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'scene/bad-text' && i.code === 'glsl_compile_error')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'words/bad' && i.code === 'non_finite_control')).toBe(true)
  })

  it('flags invalid or uppercase media filenames and sorts all issues deterministically', () => {
    const report = runScapeQaSweep(
      {
        picture: '(stack (mosaic) (mist control/missing))',
        'control/z': '(/ 1 kick)',
        'control/a': '(+ 1',
      },
      ['Assets/Hero.PNG', '../escape.png', 'assets/valid.png'],
    )

    expect(report.passed).toBe(false)
    expect(report.issues.some((i) => i.entry === 'Assets/Hero.PNG' && i.code === 'invalid_media_name')).toBe(true)
    expect(report.issues.some((i) => i.entry === '../escape.png' && i.code === 'invalid_media_name')).toBe(true)
    expect(report.issues.some((i) => i.entry === 'assets/valid.png')).toBe(false)

    // Verify deterministic (severity, entry, code) sorting.
    const keys = report.issues.map((i) => `${i.severity}\0${i.entry}\0${i.code}\0${i.message}`)
    expect(keys).toEqual([...keys].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  })
})
