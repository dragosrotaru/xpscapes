import { LispError, showNumber } from '../../lisp/_domain/parse.ts'

export type Point = { bar: number; value: number }

/** Musical time starts at zero. A held value lasts until the next movement.
 * Bound the number of terms so the value stays within the language's argument limit. */
export function gesture(points: readonly Point[]): string {
  if (points.length < 2 || points.some((p) => !Number.isFinite(p.bar + p.value) || p.bar < 0))
    throw new LispError('Move the control before finishing the take.')
  const first = points[0]!
  const segments: string[] = []
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!
    const duration = String(Number((b.bar - a.bar).toFixed(6)))
    if (Number(duration) <= 0) throw new LispError('The points of a take must be in time order.')
    const delta = showNumber(b.value - a.value)
    if (delta === '0') continue
    const time = a.bar === 0 ? 'bars' : '(- bars ' + String(Number(a.bar.toFixed(6))) + ')'
    segments.push('(* ' + delta + ' (clamp (/ ' + time + ' ' + duration + ') 0 1))')
  }
  if (!segments.length) throw new LispError('Move the control to record a change.')
  if (segments.length > 96) throw new LispError('This take has too many points.')
  return '(+ ' + showNumber(first.value) + '\n  ' + segments.join('\n  ') + ')'
}
