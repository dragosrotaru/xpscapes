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
const noKey = 'This page has no key for the player. Open the address that the tool printed when it started.'
// The name of the key in session storage. A window that this page opens gets a copy of the storage.
const KEY_NAME = 'xpscapes-live-key'
const KEY_HEADER = 'X-Scape-Key'
// A key that the tool made has only these characters. Another value cannot go into a header.
const KEY_TEXT = /^[A-Za-z0-9_-]+$/

/** The browser parts that the live source uses. Each one can be absent, as in Node. */
type Page = {
  location?: { hash: string; pathname: string; search: string; reload?(): void }
  history?: { state: unknown; replaceState(state: unknown, unused: string, url: string): void }
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem'>
  window?: { opener?: { sessionStorage?: Pick<Storage, 'getItem'> } | null }
  addEventListener?(type: 'hashchange', listener: () => void): void
}

const valid = (value: string | null | undefined) => (value && KEY_TEXT.test(value) ? value : undefined)

/** A storage read or write can throw: a browser can block storage, and a window of another site always throws. */
function attempt<T>(action: () => T): T | undefined {
  try {
    return action()
  } catch {
    return undefined
  }
}

/**
 * The key in the address, after "#". The page stores it and removes it from the address bar, so that it does not
 * stay in a bookmark or in a copied address. The part after "#" never goes to a server.
 */
function keyFromAddress(page: Page): string | undefined {
  const location = page.location
  const key = attempt(() =>
    location?.hash.startsWith('#') ? valid(new URLSearchParams(location.hash.slice(1)).get('k')) : undefined,
  )
  if (!location || !key) return undefined
  attempt(() => page.sessionStorage?.setItem(KEY_NAME, key))
  attempt(() => page.history?.replaceState(page.history.state, '', location.pathname + location.search))
  return key
}

/**
 * The key of the local player, read one time: from the address that the tool prints, else from the control
 * window that opened this window, else from the session storage of this window. The control window comes before
 * the storage: a TV window that stays open across a new start of the player holds the key of the old run.
 */
function readKey(page: Page): string | undefined {
  const fromAddress = keyFromAddress(page)
  if (fromAddress) return fromAddress
  const fromOpener = attempt(() => valid(page.window?.opener?.sessionStorage?.getItem(KEY_NAME)))
  if (fromOpener) {
    attempt(() => page.sessionStorage?.setItem(KEY_NAME, fromOpener))
    return fromOpener
  }
  return attempt(() => valid(page.sessionStorage?.getItem(KEY_NAME)))
}

/** The read token of a key. The server makes the same token (live-server.ts `readToken`). */
async function readToken(key: string): Promise<string> {
  const bytes = new TextEncoder().encode('xpscapes-live-read\0' + key)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  let binary = ''
  for (const byte of digest) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Each live connection ignores its own echoes. A new snapshot fills gaps after a reconnect. */
export function liveSource(): ContentSource {
  const id = Math.random().toString(36).slice(2)
  const page = globalThis as Page
  // Without a key (the network mode, or a test) the requests carry no header and no token.
  const key = readKey(page)
  // A new address that differs only after "#" loads no page again. So the page loads again when the person
  // puts the address with another key into a page that is open.
  attempt(() =>
    page.addEventListener?.('hashchange', () => {
      const next = keyFromAddress(page)
      if (next && next !== key) attempt(() => page.location?.reload?.())
    }),
  )
  const withKey = (headers: Record<string, string> = {}): Record<string, string> =>
    key ? { ...headers, [KEY_HEADER]: key } : headers
  // Keep the order of a manual change, a transition and Stop across separate HTTP requests.
  let pending = Promise.resolve()
  function write(name: string, options: RequestInit, route = 'entry'): Promise<void> {
    const result = pending.then(() => send(name, options, route))
    pending = result.catch(() => {})
    return result
  }
  async function send(name: string, options: RequestInit, route: string): Promise<void> {
    const response = await fetch('/live/' + route + '/' + name + '?from=' + id, {
      ...options,
      headers: withKey(options.headers as Record<string, string> | undefined),
    })
    // A page with the key of an earlier run gets 401 after a restart. It must not say only that the save failed.
    if (response.status === 401) throw new Error(noKey)
    if (response.status === 412) throw new Error(exists(name))
    if (response.status === 409 && options.method === 'PATCH') throw new Error(conflict)
    if (!response.ok) throw new Error('Could not save ' + name + '.')
  }
  return {
    mode: 'editor',
    async all() {
      const response = key ? await fetch('/live/all', { headers: withKey() }) : await fetch('/live/all')
      if (response.status === 401) throw new Error(noKey)
      if (!response.ok)
        throw new Error(`The Scape folder did not load (${response.status}). Start the app with "pnpm dev".`)
      return response.json()
    },
    events(listener) {
      let closed = false
      let events: EventSource | undefined
      const open = (address: string): void => {
        if (closed) return
        events = new EventSource(address)
        events.addEventListener('snapshot', (event: MessageEvent<string>) => listener.snapshot(JSON.parse(event.data)))
        events.addEventListener('message', (event: MessageEvent<string>) => {
          const change = JSON.parse(event.data) as Change
          if (change.from !== id) listener.change(change)
        })
        events.addEventListener('open', () => listener.link(true))
        events.addEventListener('error', () => listener.link(false))
      }
      // An event stream cannot send a header. Its address holds the read token, which opens only reads.
      if (key)
        readToken(key).then(
          (token) => open('/live/events?t=' + token),
          () => listener.link(false),
        )
      else open('/live/events')
      return () => {
        closed = true
        events?.close()
      }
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
