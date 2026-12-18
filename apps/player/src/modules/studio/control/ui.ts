/** Small DOM helpers for the control window. */

type Child = Node | string

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  node.append(...children)
  return node
}

export function button(label: string, className: string, title: string, onClick: (event: MouseEvent) => void) {
  const node = el('button', className, label)
  node.type = 'button'
  node.title = title
  node.addEventListener('click', onClick)
  return node
}

export type SliderOptions = {
  label: string
  title: string
  min?: number
  max?: number
  step?: number
  get: () => number
  set: (value: number) => void
  /** The text beside the slider. The default is a percentage. */
  format?: (value: number) => string
  /** Optional MIDI Learn binding target (entry path, nested control ID, or continuous built-in action). */
  midiTarget?: string
  /** Optional MIDI Learn kind (defaults to `'cc'` when `midiTarget` is set). */
  midiKind?: 'cc' | 'action'
}

/** A labelled slider. `refresh` shows the value again after the state changed from another place. */
export function slider(options: SliderOptions): { node: HTMLElement; refresh: () => void } {
  const { min = 0, max = 1, step = 0.01, format = (v) => `${Math.round(v * 100)}` } = options
  const input = el('input')
  input.type = 'range'
  input.min = String(min)
  input.max = String(max)
  input.step = String(step)
  const value = el('span', 'slider-value')
  function paint(x: number) {
    input.style.setProperty('--fill', String(((input.valueAsNumber - min) / (max - min)) * 100) + '%')
    value.textContent = format(x)
  }
  const refresh = (): void => {
    input.value = String(options.get())
    paint(options.get())
  }
  input.addEventListener('input', () => {
    options.set(Number(input.value))
    paint(Number(input.value))
  })
  const node = el('label', 'slider', el('span', 'slider-label', options.label), input, value)
  node.title = options.title
  if (options.midiTarget) {
    node.dataset.midiKind = options.midiKind ?? 'cc'
    node.dataset.midiTarget = options.midiTarget
    node.dataset.midiMin = String(min)
    node.dataset.midiMax = String(max)
  }
  refresh()
  return { node, refresh }
}
