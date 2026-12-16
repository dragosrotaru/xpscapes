export const acts = [
  { size: 3, beat: 0.74, hint: 'Repeat the notes in order.' },
  { size: 4, beat: 0.67, hint: 'One more note. Same order.' },
  { size: 4, beat: 0.63, hint: 'Ignore the hiccups. Only gold flashes count.', trick: true },
  { size: 5, beat: 0.59, hint: 'Ignore the hiccups. Only gold flashes count.', trick: true },
  { size: 4, beat: 0.61, hint: 'Mirror the keys. Swap A and D. Keep S.', mirror: true },
  { size: 5, beat: 0.56, hint: 'Play the notes in reverse order.', reverse: true },
  { size: 6, beat: 0.53, hint: 'Reverse the order. Ignore the hiccups.', reverse: true, trick: true },
]
export const keys = ['A', 'S', 'D']
export function compose(n, random = Math.random) {
  const notes = []
  while (notes.length < n) {
    const i = Math.floor(random() * 3)
    notes.push(i === notes.at(-1) && i === notes.at(-2) ? (i + 1) % 3 : i)
  }
  if (notes.every((v, i) => v === notes[n - 1 - i])) notes[n - 1] = (notes[0] + 1) % 3
  return notes
}
export function answer(notes, act) {
  const copy = notes.map((v) => (act.mirror ? 2 - v : v))
  return act.reverse ? copy.reverse() : copy
}
