import type { Contract } from './header.ts'
import type { Media } from './media.ts'

export type Snapshot = Partial<Contract> & {
  title: string
  texts: Record<string, string>
  media: Record<string, Media>
  addresses?: string[]
  session?: Record<string, string>
}
export type Change = {
  name: string
  text?: string | null
  session?: string | null
  media?: Media | null
  from?: string | null
}
type Edit = { name: string; before: string; after: string }
type Listener = {
  snapshot: (all: Snapshot) => void
  change: (change: Change) => void
  link: (up: boolean) => void
}

export interface ContentSource {
  readonly mode: 'editor' | 'viewer'
  all(): Promise<Snapshot>
  events(listener: Listener): () => void
  keep(edit: Edit, expected: Record<string, string>): Promise<void>
  create(name: string, text: string): Promise<void>
  set(name: string, text: string, scope?: 'session'): Promise<void>
  remove(name: string): Promise<void>
}

const conflict = 'The source changed. Preview the new version first.'
const exists = (name: string) => name + ' already exists. Choose another name.'

/** Each live connection ignores its own echoes. A new snapshot fills gaps after a reconnect. */
export function liveSource(): ContentSource {
  const id = Math.random().toString(36).slice(2)
  // Keep the order of a manual change, a transition and Stop across separate HTTP requests.
  let pending = Promise.resolve()
  function write(name: string, options: RequestInit, route = 'entry'): Promise<void> {
    const result = pending.then(() => send(name, options, route))
    pending = result.catch(() => {})
    return result
  }
  async function send(name: string, options: RequestInit, route: string): Promise<void> {
    // `by` is a label for the history of the folder. It is a hint: each program can give each label.
    const response = await fetch('/live/' + route + '/' + name + '?from=' + id + '&by=player', options)
    if (response.status === 412) throw new Error(exists(name))
    if (response.status === 409 && options.method === 'PATCH') throw new Error(conflict)
    if (!response.ok) throw new Error('Could not save ' + name + '.')
  }
  return {
    mode: 'editor',
    async all() {
      const response = await fetch('/live/all')
      if (!response.ok)
        throw new Error(`The Scape folder did not load (${response.status}). Start the app with "pnpm dev".`)
      return response.json()
    },
    events(listener) {
      const events = new EventSource('/live/events')
      events.addEventListener('snapshot', (event: MessageEvent<string>) => listener.snapshot(JSON.parse(event.data)))
      events.addEventListener('message', (event: MessageEvent<string>) => {
        const change = JSON.parse(event.data) as Change
        if (change.from !== id) listener.change(change)
      })
      events.addEventListener('open', () => listener.link(true))
      events.addEventListener('error', () => listener.link(false))
      return () => events.close()
    },
    keep: ({ name, before, after }, expected) =>
      write(name, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ before, after, expected }),
      }),
    create: (name, text) => write(name, { method: 'PUT', headers: { 'If-None-Match': '*' }, body: text }),
    set: (name, text, scope) => write(name, { method: 'PUT', body: text }, scope),
    remove: (name) => write(name, { method: 'DELETE' }),
  }
}

/** A viewer edits its own copy. A second viewer can start again from the same snapshot. */
export function memorySource(seed: Snapshot): ContentSource {
  const texts = new Map(Object.entries(seed.texts))
  const session = new Map(Object.entries(seed.session ?? {}))
  const listeners = new Set<Listener>()
  const change = (name: string, text: string | null) => {
    if (Object.hasOwn(seed.media, name)) throw new Error('A media file uses this name.')
    session.delete(name)
    if (text === null) texts.delete(name)
    else texts.set(name, text)
    for (const listener of listeners) listener.change({ name, text })
  }
  return {
    mode: 'viewer',
    async all() {
      return {
        title: seed.title,
        language: seed.language,
        requires: seed.requires,
        used: seed.used,
        texts: Object.fromEntries(texts),
        media: structuredClone(seed.media),
        session: Object.fromEntries(session),
      }
    },
    events(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async keep({ name, before, after }, expected) {
      if (texts.get(name) !== before || Object.entries(expected).some(([key, value]) => texts.get(key) !== value))
        throw new Error(conflict)
      change(name, after.trim())
    },
    async create(name, text) {
      if (texts.has(name)) throw new Error(exists(name))
      change(name, text.trim())
    },
    async set(name, text, scope) {
      if (scope !== 'session') return change(name, text.trim())
      if (text) session.set(name, text)
      else session.delete(name)
      for (const listener of listeners) listener.change({ name, session: text || null })
    },
    async remove(name) {
      change(name, null)
    },
  }
}

/** A static page supplies data in an inert JSON element. Invalid data must never open the editor. */
export function pageSource(): ContentSource {
  const data = document.getElementById('scape-content')
  return data ? memorySource(JSON.parse(data.textContent ?? '') as Snapshot) : liveSource()
}
