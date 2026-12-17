// Positions are measured from the optical centre in projected units.
// Each row has a port and starboard aircraft with a separate label lane.
const rows = [
  [0.3, -0.022, 0.047],
  [0.29, 0.185, 0.255],
  [0.375, -0.125, -0.176],
  [0.401, 0.097, 0.141],
  [0.27, 0.313, 0.353],
  [0.104, 0.373, 0.418],
] as const
export const tagHeight = 20
export const droneCount = rows.length * 2

export function callSigns(names: readonly string[]) {
  // Rasterise each supplied string once. The text stays local, including offline.
  const atlas = document.createElement('canvas')
  const ctx = atlas.getContext('2d')!
  const font = '600 11px ui-monospace, Menlo, monospace'
  ctx.font = font
  const widths = Array.from({ length: droneCount }, (_, i) =>
    names[i] ? Math.ceil(ctx.measureText(names[i]!).width) + 18 : 0,
  )
  const widest = Math.max(1, ...widths)
  atlas.width = widest * 2
  atlas.height = tagHeight * droneCount * 2
  ctx.scale(2, 2)
  ctx.font = font
  ctx.textBaseline = 'middle'
  for (const [i, width] of widths.entries()) {
    if (!width) continue
    const y = i * tagHeight
    ctx.fillStyle = 'rgba(8,11,18,.91)'
    ctx.fillRect(0, y, width, tagHeight)
    ctx.fillStyle = (i + Math.floor(i / 2)) % 2 === 0 ? '#ff4157' : '#c1ff00'
    ctx.fillRect(0, y, 2, tagHeight)
    ctx.fillStyle = '#f2f7ff'
    ctx.fillText(names[i]!, 10, y + tagHeight / 2 + 0.5)
  }
  return { atlas, widths, widest }
}

export function formation({ widths, widest }: Pick<ReturnType<typeof callSigns>, 'widths' | 'widest'>) {
  const ships = new Float32Array(droneCount * 4)
  const labels = new Float32Array(droneCount * 4)
  function update(
    time: number,
    elapsed: number,
    escape: number,
    w: number,
    h: number,
    size: number,
    density: number,
    portrait: boolean,
  ) {
    const centre = w * (portrait ? 0.5 : 0.705)
    const base = h * (portrait ? 0.487 : 0.51)
    const narrow = size / density < 530
    const inset = 8 * density
    const left = (portrait ? 0 : w * 0.48) + inset
    const right = w - inset
    const scale = Math.min(
      density,
      (Math.min(centre - left, right - centre) - inset) / widest,
      (size * 0.11) / tagHeight,
    )
    const height = tagHeight * scale
    const group = narrow ? Math.floor(elapsed / 4) % 3 : 0
    labels.fill(0)
    for (let i = 0; i < droneCount; i++) {
      const row = Math.floor(i / 2)
      const [x, y, lane] = rows[row]!
      const side = i % 2 === 0 ? -1 : 1
      const lead = i < 4
      const phase = i * 2.41
      const beat = time * (0.76 + 0.15 * Math.sin(phase)) + phase
      const dive = 0.5 + 0.5 * Math.cos(beat)
      // Delay each launch slightly. All craft clear the viewport within 1.8 seconds.
      const delay = 0.024 * i
      const flee = Math.max(0, (escape - delay) / (1.8 - delay))
      const projectedX =
        side * (x + (lead ? 0.044 : 0.022) * Math.sin(beat * 1.3) + flee * (0.36 + 0.3 * Math.sin(phase)))
      const projectedY =
        y + (lead ? 0.041 : 0.016) * Math.sin(beat) + (flee * flee * (1.1 + 0.22 * Math.cos(phase)) * h) / size
      const z = (lead ? 0.17 + 0.345 * dive : -0.06 + 0.27 * dive) - 0.48 * flee
      const at = i * 4
      ships[at] = projectedX * (1 - 0.44 * z)
      ships[at + 1] = projectedY * (1 - 0.44 * z)
      ships[at + 2] = z
      ships[at + 3] = 0.34 * Math.sin(beat + 0.9) - side * (0.17 + flee * 1.2)
      if (escape >= 0 || (narrow && !lead)) continue
      const index = i + 4 * group
      const width = widths[index]! * scale
      if (width <= 0) continue
      const target = centre + projectedX * size - width / 2
      const min = side < 0 ? left : centre + inset
      const max = (side < 0 ? centre - inset : right) - width
      // Labels on opposite sides cannot cross the centre line. On each side
      // the rows are separated by at least one label height plus a gutter.
      const bottom = narrow ? base + (projectedY + 0.062) * size : base + lane * size - height / 2
      labels[at] = Math.round(Math.max(min, Math.min(target, max)))
      labels[at + 1] = Math.round(bottom)
      labels[at + 2] = width
      labels[at + 3] = index
    }
    return scale
  }
  return { ships, labels, update }
}
