/**
 * The checkpoints of a wrong form that both plain readers refuse (`followPolicy` and `verifyRelease`), for the
 * vector tools release-policy-vectors.ts and policy-rotation-vectors.ts. Both readers use one function for the
 * form: exactly the keys `id`, `sequence`, `rotation` and `segment`; `id` a statement ID; `sequence` a safe integer
 * of 0 or more; `rotation` a statement ID or null; `segment` null. Each case changes one thing of a good checkpoint.
 */
export type CheckpointForm = { id: string; sequence: number; rotation: string | null; segment: null }

export function refusedCheckpoints(good: CheckpointForm): [string, unknown][] {
  const { segment: _segment, ...noSegment } = good
  const { sequence: _sequence, ...noSequence } = good
  return [
    ['a segment that is a statement ID', { ...good, segment: 'stmt1:' + '5'.repeat(64) }],
    ['a segment that is an empty text', { ...good, segment: '' }],
    ['a segment that is a number', { ...good, segment: 0 }],
    ['no key segment', noSegment],
    ['a missing key sequence', noSequence],
    ['one more key', { ...good, extra: null }],
    ['an id that is no statement ID', { ...good, id: 'release-1' }],
    ['a sequence below 0', { ...good, sequence: -1 }],
    ['a sequence that is no whole number', { ...good, sequence: 1.5 }],
    ['a sequence that is no safe integer', { ...good, sequence: 2 ** 53 }],
    ['a rotation that is no statement ID', { ...good, rotation: 'stmt1:short' }],
    ['a rotation that is a number', { ...good, rotation: 7 }],
  ]
}
