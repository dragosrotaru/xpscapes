import type { TextUse } from '@xpscapes/scape-core/lisp/compile'
import { evalNumber, type Scope } from '@xpscapes/scape-core/lisp/eval'
import type { Ast } from '@xpscapes/scape-core/lisp/parse'
import type { LiveEnv } from '../studio/live/env.ts'
import type { Renderer } from './renderer.ts'
import {
  drawTextCanvas,
  formatTextLayer,
  TEXT_CANVAS_HEIGHT,
  TEXT_CANVAS_WIDTH,
  textSignature,
  type TextCanvas2D,
} from './_domain/text.ts'

/**
 * Renders declarative `(text ...)` layers onto offscreen 2D canvases and uploads them into GPU textures.
 * Redraws and uploads ONLY when the formatted string or quantized visual style changes, so static cards,
 * titles, and subtitles incur zero per-frame Canvas2D or GPU upload overhead.
 */

type TextEntry = {
  key: string
  use: TextUse
  canvas: OffscreenCanvas | HTMLCanvasElement
  ctx: TextCanvas2D
  texture: GPUTexture
  signature: string | null
}

function makeCanvas(width: number, height: number): { canvas: OffscreenCanvas | HTMLCanvasElement; ctx: TextCanvas2D } {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    if (ctx) return { canvas, ctx }
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D context is unavailable for text layers.')
  return { canvas, ctx }
}

export class TextStore {
  /** For each texture place of the picture that holds a dynamic text layer. */
  private readonly entries = new Map<number, TextEntry>()

  constructor(
    private readonly renderer: Renderer,
    private readonly env: LiveEnv,
  ) {}

  private make(use: TextUse): TextEntry {
    const { canvas, ctx } = makeCanvas(TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT)
    const texture = this.renderer.device.createTexture({
      size: [TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, 1],
      format: 'rgba8unorm-srgb',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    // The renderer owns `texture` from here and destroys it when another picture replaces this slot.
    this.renderer.setImage(use.index, {
      texture,
      aspect: TEXT_CANVAS_WIDTH / TEXT_CANVAS_HEIGHT,
      frames: 1,
    })
    return { key: use.key, use, canvas, ctx, texture, signature: null }
  }

  /** `uses` is the list of text layers from the compiler. Creates textures for new uses and keeps unchanged ones. */
  sync(uses: readonly TextUse[]): void {
    for (const [index, entry] of this.entries) {
      if (uses.some((use) => use.index === index && use.key === entry.key)) continue
      // Keep the old GPUTexture owned by the renderer so a crossfade out still shows the previous text.
      this.entries.delete(index)
    }
    for (const use of uses) {
      const existing = this.entries.get(use.index)
      if (existing) {
        existing.use = use
        continue
      }
      this.entries.set(use.index, this.make(use))
    }
  }

  private evalSafe(form: Ast, signals: Scope['signals'], fallback: number): number {
    try {
      return evalNumber(form, { signals, lookup: this.env.form })
    } catch {
      // The compiler checked the form. A fault here is an entry that changed and is about to compile again.
      return fallback
    }
  }

  /** Evaluates dynamic text expressions and uploads to GPU only when rendered string or quantized style changed. */
  update(signals: Scope['signals']): void {
    for (const entry of this.entries.values()) {
      const { use } = entry
      const value = use.value === undefined ? undefined : this.evalSafe(use.value, signals, Number.NaN)
      const digits = this.evalSafe(use.digits, signals, 0)
      const style = {
        size: this.evalSafe(use.size, signals, 0.14),
        align: this.evalSafe(use.align, signals, 0),
        weight: this.evalSafe(use.weight, signals, 600),
        mono: this.evalSafe(use.mono, signals, 0),
        box: this.evalSafe(use.box, signals, 0),
      }
      const rendered = formatTextLayer(use.content, value, digits)
      const signature = textSignature(rendered, style)
      if (signature === entry.signature) continue
      entry.signature = signature
      drawTextCanvas(entry.ctx, TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT, rendered, style)
      this.renderer.device.queue.copyExternalImageToTexture(
        { source: entry.canvas },
        { texture: entry.texture, origin: [0, 0, 0], premultipliedAlpha: true },
        [TEXT_CANVAS_WIDTH, TEXT_CANVAS_HEIGHT],
      )
    }
  }
}
