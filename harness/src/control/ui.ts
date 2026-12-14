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
  const refresh = (): void => {
    input.value = String(options.get())
    value.textContent = format(options.get())
  }
  input.addEventListener('input', () => {
    options.set(Number(input.value))
    value.textContent = format(Number(input.value))
  })
  const node = el('label', 'slider', el('span', 'slider-label', options.label), input, value)
  node.title = options.title
  refresh()
  return { node, refresh }
}

export function select<T extends string | number>(
  title: string,
  choices: { value: T; label: string }[],
  get: () => T,
  set: (value: T) => void,
): { node: HTMLSelectElement; refresh: () => void } {
  const node = el('select')
  node.title = title
  for (const choice of choices) {
    const option = el('option', '', choice.label)
    option.value = String(choice.value)
    node.append(option)
  }
  const refresh = (): void => {
    node.value = String(get())
  }
  node.addEventListener('change', () => {
    const chosen = choices.find((choice) => String(choice.value) === node.value)
    if (chosen) set(chosen.value)
  })
  refresh()
  return { node, refresh }
}
