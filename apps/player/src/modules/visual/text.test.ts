import { describe, expect, it, vi } from 'vitest'
import type { TextUse } from '@xpscapes/scape-core/lisp/compile'
import type { LiveEnv } from '../studio/live/env.ts'
import type { Renderer } from './renderer.ts'
import {
  clampDigits,
  drawTextCanvas,
  formatNumberValue,
  formatTextLayer,
  MAX_TEXT_LINES,
  MONO_FONT_STACK,
  quantizeTextStyle,
  SANS_FONT_STACK,
  splitTextLines,
  TEXT_CANVAS_HEIGHT,
  TEXT_CANVAS_WIDTH,
  textSignature,
  type TextCanvas2D,
} from './_domain/text.ts'
import { TextStore } from './texts.ts'

function createMockCanvas2D(charWidthFactor = 0.6) {
  const fills: { text: string; x: number; y: number; align: CanvasTextAlign; font: string }[] = []
  let rectFills = 0
  let rectStrokes = 0
  let clears = 0

  const ctx: TextCanvas2D = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    clearRect: () => {
      clears += 1
    },
    beginPath: () => {},
    moveTo: () => {},
    arcTo: () => {},
    closePath: () => {},
    fill: () => {
      rectFills += 1
    },
    stroke: () => {
      rectStrokes += 1
    },
    measureText: (text: string) => {
      const match = /\b(\d+(?:\.\d+)?)px\b/.exec(ctx.font)
      const px = match ? Number(match[1]) : 16
      return { width: text.length * px * charWidthFactor } as TextMetrics
    },
    fillText: (text: string, x: number, y: number) => {
      fills.push({ text, x, y, align: ctx.textAlign, font: ctx.font })
    },
  }

  return {
    ctx,
    get fills() {
      return fills
    },
    get rectFills() {
      return rectFills
    },
    get rectStrokes() {
      return rectStrokes
    },
    get clears() {
      return clears
    },
  }
}

describe('formatTextLayer & number formatting', () => {
  it('returns static content unchanged when value is undefined', () => {
    expect(formatTextLayer('FIRST LIGHT', undefined, 0)).toBe('FIRST LIGHT')
    expect(formatTextLayer('KEEP {} LITERAL', undefined, 2)).toBe('KEEP {} LITERAL')
    expect(formatTextLayer('', undefined, 0)).toBe('')
  })

  it('formats dynamic values with trailing append and {} placeholder substitution', () => {
    expect(formatTextLayer('BPM ', 124.4, 0)).toBe('BPM 124')
    expect(formatTextLayer('BPM ', 124.6, 0)).toBe('BPM 125')
    expect(formatTextLayer('', 96, 0)).toBe('96')
    expect(formatTextLayer('BPM {}', 128.25, 1)).toBe('BPM 128.3')
    expect(formatTextLayer('{} Hz', 440.125, 2)).toBe('440.13 Hz')
    expect(formatTextLayer('L:{} / R:{}', 0.5, 1)).toBe('L:0.5 / R:0.5')
  })

  it('clamps decimal digits to 0..4, normalizes -0, and falls back to "--" for non-finite values', () => {
    expect(clampDigits(-3)).toBe(0)
    expect(clampDigits(0.4)).toBe(0)
    expect(clampDigits(1.6)).toBe(2)
    expect(clampDigits(9)).toBe(4)
    expect(clampDigits(Number.NaN)).toBe(0)

    expect(formatNumberValue(Math.PI, 4)).toBe('3.1416')
    expect(formatNumberValue(Math.PI, 9)).toBe('3.1416')
    expect(formatNumberValue(-0, 0)).toBe('0')
    expect(formatNumberValue(-0.0001, 0)).toBe('0')
    expect(formatNumberValue(-0.0001, 2)).toBe('0.00')
    expect(formatNumberValue(-1.25, 2)).toBe('-1.25')

    expect(formatTextLayer('BPM {}', Number.NaN, 0)).toBe('BPM --')
    expect(formatTextLayer('BPM ', Number.POSITIVE_INFINITY, 2)).toBe('BPM --')
    expect(formatTextLayer('', Number.NEGATIVE_INFINITY, 1)).toBe('--')
  })

  it('splits CRLF/CR/LF lines and caps multi-line output to 8 lines', () => {
    expect(splitTextLines('A\r\nB\rC\nD')).toEqual(['A', 'B', 'C', 'D'])
    const tenLines = Array.from({ length: 10 }, (_, i) => `LINE ${i + 1}`).join('\n')
    const formatted = formatTextLayer(tenLines, undefined, 0)
    expect(formatted.split('\n')).toHaveLength(MAX_TEXT_LINES)
    expect(formatted.split('\n')[0]).toBe('LINE 1')
    expect(formatted.split('\n')[7]).toBe('LINE 8')
  })
})

describe('quantizeTextStyle & textSignature cache deduplication', () => {
  it('quantizes micro-jitter to identical cache signatures', () => {
    const a = textSignature('BPM 120', { size: 0.14, align: 0, weight: 600, mono: 0, box: 0 })
    const b = textSignature('BPM 120', { size: 0.1404, align: 0.1, weight: 615, mono: 0.4, box: 0.005 })
    expect(a).toBe(b)
  })

  it('distinguishes meaningful text or style changes', () => {
    const base = { size: 0.14, align: 0, weight: 600, mono: 0, box: 0 }
    const s0 = textSignature('BPM 120', base)
    expect(textSignature('BPM 121', base)).not.toBe(s0)
    expect(textSignature('BPM 120', { ...base, size: 0.18 })).not.toBe(s0)
    expect(textSignature('BPM 120', { ...base, align: -1 })).not.toBe(s0)
    expect(textSignature('BPM 120', { ...base, align: 1 })).not.toBe(s0)
    expect(textSignature('BPM 120', { ...base, weight: 700 })).not.toBe(s0)
    expect(textSignature('BPM 120', { ...base, mono: 1 })).not.toBe(s0)
    expect(textSignature('BPM 120', { ...base, box: 0.8 })).not.toBe(s0)
  })

  it('handles out-of-range and non-finite style inputs safely', () => {
    expect(
      quantizeTextStyle({
        size: Number.NaN,
        align: Number.POSITIVE_INFINITY,
        weight: Number.NaN,
        mono: Number.NaN,
        box: Number.NaN,
      }),
    ).toEqual({ size: 0.14, align: 0, weight: 600, mono: false, box: 0 })

    expect(quantizeTextStyle({ size: 5, align: -5, weight: 1200, mono: 2, box: 2 })).toEqual({
      size: 1,
      align: -1,
      weight: 900,
      mono: true,
      box: 1,
    })

    expect(quantizeTextStyle({ size: -1, align: 5, weight: 10, mono: 0.5, box: 0.01 })).toEqual({
      size: 0.02,
      align: 1,
      weight: 100,
      mono: false,
      box: 0,
    })
  })
})

describe('drawTextCanvas', () => {
  it('clears canvas and draws nothing for empty strings', () => {
    const mock = createMockCanvas2D()
    drawTextCanvas(mock.ctx, TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, '', {
      size: 0.14,
      align: 0,
      weight: 600,
      mono: 0,
      box: 0.8,
    })
    expect(mock.clears).toBe(1)
    expect(mock.fills).toHaveLength(0)
    expect(mock.rectFills).toBe(0)
  })

  it('renders sans and mono stacks, alignments, multi-line layout, and rounded backdrop card', () => {
    const sans = createMockCanvas2D()
    drawTextCanvas(sans.ctx, TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, 'FIRST\nLIGHT', {
      size: 0.14,
      align: 0,
      weight: 700,
      mono: 0,
      box: 0,
    })
    expect(sans.fills).toHaveLength(2)
    expect(sans.fills[0]!.font).toContain(`700`)
    expect(sans.fills[0]!.font).toContain(SANS_FONT_STACK)
    expect(sans.fills[0]!.align).toBe('center')
    expect(sans.fills[0]!.x).toBe(TEXT_CANVAS_WIDTH / 2)
    expect(sans.fills[0]!.y).toBeLessThan(sans.fills[1]!.y)
    expect(sans.rectFills).toBe(0)

    const card = createMockCanvas2D()
    drawTextCanvas(card.ctx, TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, 'BPM 128', {
      size: 0.1,
      align: -1,
      weight: 600,
      mono: 1,
      box: 0.8,
    })
    expect(card.fills).toHaveLength(1)
    expect(card.fills[0]!.font).toContain(MONO_FONT_STACK)
    expect(card.fills[0]!.align).toBe('left')
    expect(card.rectFills).toBe(1)
    expect(card.rectStrokes).toBe(1)

    const right = createMockCanvas2D()
    drawTextCanvas(right.ctx, TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, 'BAR 04', {
      size: 0.1,
      align: 1,
      weight: 500,
      mono: 0,
      box: 0,
    })
    expect(right.fills[0]!.align).toBe('right')
    expect(right.fills[0]!.x).toBeGreaterThan(TEXT_CANVAS_WIDTH / 2)
  })

  it('auto-shrinks font size when a long line would overflow the canvas width', () => {
    const mock = createMockCanvas2D(0.6)
    const longSubtitle = 'A VERY LONG SUBTITLE LINE THAT EXCEEDS DEFAULT FONT WIDTH AT LARGE SIZE'
    drawTextCanvas(mock.ctx, TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, longSubtitle, {
      size: 0.25,
      align: 0,
      weight: 600,
      mono: 0,
      box: 0.7,
    })
    expect(mock.fills).toHaveLength(1)
    const match = /\b(\d+(?:\.\d+)?)px\b/.exec(mock.fills[0]!.font)
    const renderedPx = Number(match![1])
    // Requested 0.25 * 512 = 128px must be scaled down so it fits inside canvas width.
    expect(renderedPx).toBeLessThan(128)
    expect(renderedPx).toBeGreaterThanOrEqual(10)
  })
})

describe('TextStore GPU upload deduplication', () => {
  it('uploads static cards once and dynamic counters only when formatted output changes', () => {
    const mockCanvas = createMockCanvas2D()
    class FakeOffscreenCanvas {
      width: number
      height: number
      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }
      getContext() {
        return mockCanvas.ctx
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)

    try {
      const allocateTextureArray = vi.fn()
      const updateTextureFrame = vi.fn()
      const renderer = {
        target: 'wgsl',
        backend: 'webgpu',
        allocateTextureArray,
        updateTextureFrame,
      } as unknown as Renderer
      const env = { form: () => undefined } as unknown as LiveEnv

      const store = new TextStore(renderer, env)
      const staticUse: TextUse = {
        key: 'text "FIRST LIGHT" none 0 0.14 0 600 0 0',
        index: 0,
        content: 'FIRST LIGHT',
        digits: 0,
        size: 0.14,
        align: 0,
        weight: 600,
        mono: 0,
        box: 0,
      }
      const counterUse: TextUse = {
        key: 'text "BPM {}" val:bpm 0 0.12 0 600 1 0.8',
        index: 1,
        content: 'BPM {}',
        value: 'bpm',
        digits: 0,
        size: 0.12,
        align: 0,
        weight: 600,
        mono: 1,
        box: 0.8,
      }

      store.sync([staticUse, counterUse])
      expect(allocateTextureArray).toHaveBeenCalledTimes(2)
      expect(allocateTextureArray).toHaveBeenCalledWith(
        0,
        TEXT_CANVAS_WIDTH,
        TEXT_CANVAS_HEIGHT,
        1,
        TEXT_CANVAS_WIDTH / TEXT_CANVAS_HEIGHT,
      )
      expect(allocateTextureArray).toHaveBeenCalledWith(
        1,
        TEXT_CANVAS_WIDTH,
        TEXT_CANVAS_HEIGHT,
        1,
        TEXT_CANVAS_WIDTH / TEXT_CANVAS_HEIGHT,
      )

      // Frame 1: both layers draw and upload once.
      store.update({ bpm: 120.1 })
      expect(updateTextureFrame).toHaveBeenCalledTimes(2)

      // Frames 2..4: static card unchanged and 120.1..120.4 all round to "BPM 120" -> ZERO uploads!
      store.update({ bpm: 120.2 })
      store.update({ bpm: 120.4 })
      store.update({ bpm: 120.49 })
      expect(updateTextureFrame).toHaveBeenCalledTimes(2)

      // Frame 5: counter ticks to "BPM 121" -> only counter uploads (+1), static card still untouched!
      store.update({ bpm: 120.6 })
      expect(updateTextureFrame).toHaveBeenCalledTimes(3)

      // Re-syncing identical uses keeps existing textures and signatures (no recreate, no extra uploads).
      store.sync([staticUse, counterUse])
      expect(allocateTextureArray).toHaveBeenCalledTimes(2)
      store.update({ bpm: 121.0 })
      expect(updateTextureFrame).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
