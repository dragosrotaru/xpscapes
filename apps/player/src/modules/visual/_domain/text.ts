/**
 * Pure formatting, style quantization, cache keying, and Canvas2D rasterization for `(text ...)` layers.
 * Uses only system font stacks (zero network requests) so titles, HUD cards, live counters, and subtitles
 * render identically online and inside the standalone offline viewer.
 */

export const MAX_TEXT_LINES = 8
export const TEXT_CANVAS_WIDTH = 1024
export const TEXT_CANVAS_HEIGHT = 512

export const SANS_FONT_STACK =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'
export const MONO_FONT_STACK =
  'ui-monospace, "SFMono-Regular", SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'

const LINE_HEIGHT_RATIO = 1.24
const DEFAULT_SIZE = 0.14
const DEFAULT_WEIGHT = 600

export type TextStyleInput = {
  size: number
  align: number
  weight: number
  mono: number | boolean
  box: number
}

export type TextStyle = {
  /** Quantized font height relative to canvas height in [0.02, 1]. */
  size: number
  /** Horizontal alignment: -1 left, 0 center, 1 right. */
  align: -1 | 0 | 1
  /** Snapped CSS font weight: 100..900 in steps of 100. */
  weight: number
  /** True when monospace font stack is selected. */
  mono: boolean
  /** Quantized backdrop card opacity in [0, 1] (0 when <= 0.01). */
  box: number
}

/** Minimal 2D canvas context surface needed to render text layers (satisfied by both Canvas2D and test doubles). */
export type TextCanvas2D = Pick<
  CanvasRenderingContext2D,
  | 'clearRect'
  | 'beginPath'
  | 'moveTo'
  | 'arcTo'
  | 'closePath'
  | 'fill'
  | 'stroke'
  | 'fillText'
  | 'measureText'
  | 'font'
  | 'fillStyle'
  | 'strokeStyle'
  | 'lineWidth'
  | 'textAlign'
  | 'textBaseline'
  | 'shadowColor'
  | 'shadowBlur'
  | 'shadowOffsetX'
  | 'shadowOffsetY'
>

/** Clamp decimal precision to 0..4 whole digits. */
export function clampDigits(digits: number): number {
  if (!Number.isFinite(digits)) return 0
  return Math.min(4, Math.max(0, Math.round(digits)))
}

/** Format a numeric readout with clamped decimals, normalizing -0 to 0 and non-finite values to '--'. */
export function formatNumberValue(value: number, digits: number): string {
  if (!Number.isFinite(value)) return '--'
  const places = clampDigits(digits)
  const raw = value.toFixed(places)
  return /^-0(?:\.0+)?$/.test(raw) ? raw.slice(1) : raw
}

/** Split text on line breaks (CRLF/CR/LF) and bound output to at most `MAX_TEXT_LINES` lines. */
export function splitTextLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n').slice(0, MAX_TEXT_LINES)
}

/**
 * Format the displayed text for a `(text ...)` layer.
 * - When `value` is omitted (`undefined`), returns `content` bounded to 8 lines.
 * - When `value` is provided, formats it to `clamp(round(digits), 0, 4)` decimal places (or `'--'` if non-finite)
 *   and substitutes every `{}` placeholder in `content`, or appends to `content` when no `{}` is present.
 */
export function formatTextLayer(content: string, value: number | undefined, digits: number): string {
  const combined =
    value === undefined
      ? content
      : content.includes('{}')
        ? content.split('{}').join(formatNumberValue(value, digits))
        : content + formatNumberValue(value, digits)
  return splitTextLines(combined).join('\n')
}

/** Quantize style parameters to discrete buckets so micro-jitter does not trigger Canvas2D redraws. */
export function quantizeTextStyle(style: TextStyleInput): TextStyle {
  const sizeRaw = Number.isFinite(style.size) ? Math.min(1, Math.max(0.02, style.size)) : DEFAULT_SIZE
  const size = Math.round(sizeRaw * 500) / 500

  const alignRaw = Number.isFinite(style.align) ? style.align : 0
  const align: -1 | 0 | 1 = alignRaw < -0.33 ? -1 : alignRaw > 0.33 ? 1 : 0

  const weightRaw = Number.isFinite(style.weight) ? Math.min(900, Math.max(100, style.weight)) : DEFAULT_WEIGHT
  const weight = Math.round(weightRaw / 100) * 100

  const mono = typeof style.mono === 'boolean' ? style.mono : Number.isFinite(style.mono) && style.mono > 0.5

  const boxRaw = Number.isFinite(style.box) ? Math.min(1, Math.max(0, style.box)) : 0
  const box = boxRaw <= 0.01 ? 0 : Math.round(boxRaw * 100) / 100

  return { size, align, weight, mono, box }
}

/** Stable cache key for a formatted string and quantized style. Equal signatures skip redraw and GPU upload. */
export function textSignature(rendered: string, style: TextStyleInput): string {
  const q = quantizeTextStyle(style)
  return `${q.size}|${q.align}|${q.weight}|${q.mono ? 1 : 0}|${q.box}|${rendered}`
}

function roundedRect(ctx: TextCanvas2D, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2))
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

/**
 * Draw crisp white typography (and optional rounded backdrop card when `box > 0.01`) onto a 2D canvas.
 * Automatically scales down only when text would overflow the padded canvas bounds.
 */
export function drawTextCanvas(
  ctx: TextCanvas2D,
  width: number,
  height: number,
  rendered: string,
  style: TextStyleInput,
): void {
  ctx.clearRect(0, 0, width, height)
  const lines = splitTextLines(rendered)
  if (lines.every((line) => line.length === 0)) return

  const q = quantizeTextStyle(style)
  const family = q.mono ? MONO_FONT_STACK : SANS_FONT_STACK
  const marginX = Math.round(width * 0.06)
  const marginY = Math.round(height * 0.08)
  const maxWidth = Math.max(1, width - marginX * 2)
  const maxHeight = Math.max(1, height - marginY * 2)

  let fontPx = q.size * height
  const measureBlock = (px: number): { maxLineWidth: number; padX: number; padY: number; blockHeight: number } => {
    ctx.font = `${q.weight} ${px}px ${family}`
    let widest = 0
    for (const line of lines) {
      widest = Math.max(widest, ctx.measureText(line).width)
    }
    const padX = q.box > 0 ? Math.max(20, px * 0.52) : 0
    const padY = q.box > 0 ? Math.max(14, px * 0.34) : 0
    const blockHeight = lines.length * px * LINE_HEIGHT_RATIO
    return { maxLineWidth: Math.max(1, widest), padX, padY, blockHeight }
  }

  let layout = measureBlock(fontPx)
  const needW = layout.maxLineWidth + layout.padX * 2
  const needH = layout.blockHeight + layout.padY * 2
  const fitScale = Math.min(1, maxWidth / needW, maxHeight / needH)
  if (fitScale < 0.999) {
    fontPx = Math.max(10, fontPx * fitScale)
    layout = measureBlock(fontPx)
  }

  const lineStep = fontPx * LINE_HEIGHT_RATIO
  const blockTop = (height - layout.blockHeight) / 2
  const cardWidth = Math.min(maxWidth, layout.maxLineWidth + layout.padX * 2)
  const cardHeight = Math.min(maxHeight, layout.blockHeight + layout.padY * 2)

  let anchorX: number
  let cardX: number
  if (q.align < 0) {
    ctx.textAlign = 'left'
    anchorX = marginX + layout.padX
    cardX = marginX
  } else if (q.align > 0) {
    ctx.textAlign = 'right'
    anchorX = width - marginX - layout.padX
    cardX = width - marginX - cardWidth
  } else {
    ctx.textAlign = 'center'
    anchorX = width / 2
    cardX = (width - cardWidth) / 2
  }

  // Reset shadow before backdrop card.
  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0

  if (q.box > 0) {
    const cardY = (height - cardHeight) / 2
    const radius = Math.min(24, Math.max(8, fontPx * 0.24))
    roundedRect(ctx, cardX, cardY, cardWidth, cardHeight, radius)
    ctx.fillStyle = `rgba(10, 10, 14, ${(q.box * 0.84).toFixed(3)})`
    ctx.fill()
    ctx.lineWidth = Math.max(1.5, Math.min(3, fontPx * 0.035))
    ctx.strokeStyle = `rgba(255, 255, 255, ${(q.box * 0.24).toFixed(3)})`
    ctx.stroke()
  } else {
    // Subtle dark halo keeps white glyphs legible over bright shaders and maps to palette shadow under `:tint`.
    ctx.shadowColor = 'rgba(0, 0, 0, 0.48)'
    ctx.shadowBlur = Math.max(4, fontPx * 0.14)
    ctx.shadowOffsetX = 0
    ctx.shadowOffsetY = Math.max(1, fontPx * 0.04)
  }

  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#ffffff'
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i]!, anchorX, blockTop + (i + 0.5) * lineStep)
  }

  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
}
