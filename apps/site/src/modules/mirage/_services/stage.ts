import { arrival } from './ark'
import { renderDrones } from './drones'
import type { performanceOf } from './performance'
import { renderMirage } from './renderer'
export type Session = Awaited<ReturnType<typeof performanceOf>>

// One shared clock for the camera, the model formulas and the beat envelopes.
export function stage(
  element: HTMLCanvasElement,
  session: Session,
  change: (name: string, value: number) => void,
  guided: boolean,
  onBoard: (count: number) => void,
) {
  const scene = renderMirage(element, session.mesh)
  let aboard = -1
  let age = -1
  let drones: ReturnType<typeof renderDrones> | undefined
  const light = session.controls.find((c) => c.name === 'control/light')!
  const range = session.controls.find((c) => c.name === 'control/space')
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const portrait = window.matchMedia('(max-aspect-ratio:1/1) and (max-width:1100px)')
  const events = new AbortController()
  const signal = events.signal
  let visible = true,
    paused = false,
    suspended = false,
    dirty = true
  let time = 0,
    last = 0,
    pointer: number | undefined
  let angle = 0,
    tilt = 0,
    target = 0,
    vertical = 0,
    start = 0,
    base = 0
  let request = 0
  const touch = (e: PointerEvent) => {
    const box = element.getBoundingClientRect()
    if (e.pointerId === pointer) {
      const moved = base + (e.clientX - start) / Math.min(box.width * 0.85, box.height * 0.75)
      const amount = Math.max(0, Math.min(1, Math.round(moved * 100) / 100))
      if (light.value !== amount) change(light.name, amount)
      target = 0
      vertical = ((e.clientY - box.top) / box.height - 0.5) * 0.5
    } else if (pointer === undefined && e.pointerType === 'mouse' && !paused && !reduced.matches) {
      target = 0.39 * ((e.clientX - box.left) / box.width - 0.67)
      vertical = ((e.clientY - box.top) / box.height - 0.5) * 0.34
    }
    dirty = true
  }
  element.addEventListener(
    'pointerdown',
    (e) => {
      if (!e.isPrimary || e.button !== 0) return
      element.setPointerCapture(e.pointerId)
      pointer = e.pointerId
      start = e.clientX
      base = light.value
    },
    { signal },
  )
  element.addEventListener('pointermove', touch, { signal })
  element.addEventListener(
    'lostpointercapture',
    () => {
      pointer = undefined
      target = 0
      vertical = 0
      dirty = true
    },
    { signal },
  )
  element.addEventListener(
    'pointerleave',
    () => {
      if (pointer === undefined) {
        target = 0
        vertical = 0
        dirty = true
      }
    },
    { signal },
  )
  element.addEventListener(
    'keydown',
    (e) => {
      const keys: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }
      if (e.key === 'Home' || e.key === 'End') change(light.name, e.key === 'Home' ? 0 : 1)
      else if (Object.hasOwn(keys, e.key))
        change(light.name, (Math.round(light.value * 100) + keys[e.key]! * (e.shiftKey ? 10 : 1)) / 100)
      else return
      e.preventDefault()
      dirty = true
    },
    { signal },
  )
  reduced.addEventListener(
    'change',
    () => {
      dirty = true
    },
    { signal },
  )
  const observer = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting
    dirty = true
  })
  observer.observe(element)
  const resize = new ResizeObserver(() => {
    dirty = true
  })
  resize.observe(element)
  function draw(now: number) {
    request = requestAnimationFrame(draw)
    if (!visible || suspended || document.hidden) return
    const still = paused || reduced.matches
    if (still && !dirty) return
    if (!dirty && now - last < 1000 / 54) return
    const elapsed = (now - last) / 1000
    const dt = Math.min(0.08, elapsed)
    last = now
    if (!still) time += dt
    const speed = still ? 1 : 1 - Math.exp(-dt * 7)
    angle += (target - angle) * speed
    tilt += (vertical - tilt) * speed
    const data = session.frame(time, dt)
    if (session.world !== 'ark') age = -1
    else if (reduced.matches || (paused && age < 0)) age = 18
    else if (!paused) age = age < 0 ? 0 : age + Math.min(0.35, elapsed)
    const count = age < 0 ? -1 : arrival(age)
    if (count !== aboard) {
      aboard = count
      onBoard(count)
    }
    scene.draw(time, data, range?.value ?? 0, angle, tilt, portrait.matches, session.world, still, age)
    const flood = guided && session.world === 'flood'
    if (flood) drones ??= renderDrones(element, session.patrol)
    drones?.draw(time, data.kick, portrait.matches, reduced.matches, flood, age)
    dirty = false
  }
  draw(performance.now())
  return {
    update(still: boolean, modal: boolean, story = false) {
      if (paused && !still) last = performance.now()
      guided = story
      paused = still
      suspended = modal
      dirty = true
    },
    close() {
      cancelAnimationFrame(request)
      events.abort()
      observer.disconnect()
      resize.disconnect()
      drones?.close()
      scene.close()
    },
  }
}
