import { isList, type Ast } from '@xpscapes/scape-core/lisp/parse'
import { el } from './ui.ts'

/** A normalized sketch of the block, not a measurement of the audio output. */
export function trace(label: string) {
  const node = el('div', 'trace')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const line = document.createElementNS(svg.namespaceURI, 'polyline')
  svg.setAttribute('viewBox', '0 0 200 50')
  svg.setAttribute('preserveAspectRatio', 'none')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', label)
  line.setAttribute('vector-effect', 'non-scaling-stroke')
  svg.append(line)
  node.append(svg)
  function draw(points: number[]) {
    line.setAttribute(
      'points',
      points.map((y, i) => [(200 * i) / (points.length - 1), 25 - 21 * y].join(',')).join(' '),
    )
  }
  return { node, draw }
}

export function shape(block: readonly Ast[], get: (key: string) => number) {
  const [kind, wave, parts] = block
  const tau = 2 * Math.PI
  const values = Array.from({ length: 201 }, (_, i) => {
    const t = i / 200
    if (kind === 'env') {
      const a = get('attack'),
        d = get('decay'),
        s = get('sustain'),
        r = get('release')
      const at = t * (a + d + 0.5 + r)
      const gain =
        at < a
          ? at / a
          : at < a + d
            ? 1 + ((s - 1) * (at - a)) / d
            : at <= a + d + 0.5
              ? s
              : s * (1 - (at - a - d - 0.5) / r)
      return 2 * gain - 1
    }
    if (kind === 'osc') {
      const phase = 2 * t
      const x = phase + (get('fm') / (tau * get('ratio'))) * Math.sin(tau * get('ratio') * phase)
      const cycle = x - Math.floor(x)
      const y =
        wave === 'table' && parts && isList(parts)
          ? parts.reduce<number>(
              (v, h, index) => v + (typeof h === 'number' ? h : 0) * Math.sin(tau * x * (index + 1)),
              0,
            )
          : wave === 'saw'
            ? cycle * 2 - 1
            : wave === 'square'
              ? cycle < 0.5
                ? 1
                : -1
              : wave === 'triangle'
                ? 1 - 4 * Math.abs(cycle - 0.5)
                : Math.sin(tau * x)
      return y
    }
    if (kind === 'drive') return Math.tanh((t * 2 - 1) * (1 + 12 * get('amount')))
    if (kind === 'filter') {
      const octaves = Math.log2((20 * 1000 ** t) / Math.max(1, get('cutoff')))
      const offset = wave === 'highpass' ? -octaves : wave === 'bandpass' ? Math.abs(octaves) - 0.7 : octaves
      return 1.6 / (1 + 2 ** (offset * 4)) + get('res') * 0.4 * Math.exp(-(octaves ** 2) * 5) - 1
    }
    return Math.sin(tau * t * get('rate')) * get('depth')
  })
  const scale = (kind === 'osc' ? get('level') : 1) / Math.max(1, ...values.map(Math.abs))
  return values.map((v) => v * scale)
}
