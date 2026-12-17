import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveEnv } from '../../../../../../apps/player/src/modules/studio/live/env.ts'
import { liveSource, memorySource, pageSource, type Snapshot } from './source.ts'
import { modelFormat } from './media.ts'
import { compilePicture } from '../../lisp/_domain/compile.ts'

const seed: Snapshot = {
  title: 'Night',
  texts: {
    scene: 'scene/sky',
    'scene/sky': '(oculus)',
    picture: '(stack scene (mist control/light))',
    'control/light': '0.55',
  },
  media: {
    bell: { kind: 'sound', mime: 'audio/wav', url: 'objects/012345' },
    mist: { kind: 'image', mime: 'image/gif', url: 'blob:example' },
    bird: { kind: 'model', mime: 'model/gltf-binary', url: 'objects/xyz.png?v=4' },
    dawn: { kind: 'video', mime: 'video/webm', url: 'objects/xyz' },
  },
}
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a Scape in memory', () => {
  it('reads a page, compiles a picture and edits a private copy without a server', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    vi.stubGlobal('EventSource', request)
    vi.stubGlobal('document', { title: 'Player', getElementById: () => ({ textContent: JSON.stringify(seed) }) })
    const env = await LiveEnv.connect(pageSource())
    expect(env.title).toBe(seed.title)
    expect(env.addresses).toEqual([])
    expect(
      compilePicture(
        env.form('picture')!,
        { lookup: env.form, isImage: () => false, isModel: () => false, isVideo: () => false, isWord: () => false },
        [],
        [],
      ).wgsl,
    ).toContain('fn root(')
    env.set('control/light', '0.75')
    expect(env.number('control/light', {})).toBe(0.75)
    await env.create('tone', '2')
    await env.keep({ name: 'tone', before: '2', after: '3' }, { scene: 'scene/sky' })
    expect(env.text('tone')).toBe('3')
    await expect(env.keep({ name: 'tone', before: '3', after: '5' }, { scene: 'different' })).rejects.toThrow()
    await expect(env.create('tone', '4')).rejects.toThrow()
    await expect(env.create('bell', '4')).rejects.toThrow()
    env.remove('tone')
    expect(env.text('tone')).toBeUndefined()
    const fresh = await LiveEnv.connect(pageSource())
    expect(fresh.snapshot()).toEqual(seed.texts)
    expect(request).not.toHaveBeenCalled()
  })

  it('shares one memory session between listeners and never mutates the input', async () => {
    const source = memorySource(seed)
    const first = await LiveEnv.connect(source)
    const second = await LiveEnv.connect(source)
    first.set('scene', 'scene/stars')
    expect(second.word('scene', '')).toBe('scene/stars')
    expect(seed.texts.scene).toBe('scene/sky')
    second.close()
    first.remove('scene')
    expect(second.word('scene', '')).toBe('scene/stars')
    expect((await source.all()).texts.scene).toBeUndefined()
  })

  it('uses declared types for extensionless, blob and misleading addresses', async () => {
    const env = await LiveEnv.connect(memorySource(seed))
    expect(env.soundNames()).toEqual(['bell'])
    expect(env.sound('bell')).toBe('objects/012345')
    expect(env.model('bird')).toBe('objects/xyz.png?v=4')
    expect(env.image('bird')).toBeUndefined()
    expect(modelFormat(env.media('bird', 'model')!.mime)).toBe('glb')
    expect(modelFormat('model/obj')).toBe('obj')
    expect(modelFormat('model/stl')).toBe('stl')
    expect(env.video('dawn')).toBe('objects/xyz')
    expect(env.image('mist')).toBe('blob:example')
    expect(env.media('mist', 'image')?.mime).toBe('image/gif')
  })
})

const KEY = 'Zm9yLXRoZS10ZXN0LW9ubHktMDEyMzQ1Njc4OQ'
const NO_KEY = 'This page has no key for the player. Open the address that the tool printed when it started.'
const tokenOf = (key: string) =>
  createHash('sha256')
    .update(Buffer.from('xpscapes-live-read\0' + key, 'utf8'))
    .digest('base64url')

/** A storage in memory, as a browser gives one to each window. */
function storage(entries: Record<string, string> = {}) {
  const items = new Map(Object.entries(entries))
  return {
    items,
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, value),
  }
}

/** Fakes of the browser parts that the live source uses. Each test restores them in afterEach. */
function page(options: { hash?: string; session?: Record<string, string>; opener?: unknown; status?: number } = {}) {
  const session = storage(options.session)
  const replaceState = vi.fn()
  const calls: { path: string; headers: Record<string, string> }[] = []
  const opened: string[] = []
  const closed: string[] = []
  vi.stubGlobal('location', { hash: options.hash ?? '', pathname: '/output.html', search: '?screen=2' })
  vi.stubGlobal('history', { state: { kept: true }, replaceState })
  vi.stubGlobal('sessionStorage', session)
  vi.stubGlobal('window', { opener: options.opener ?? null })
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, headers: { ...(init?.headers as Record<string, string> | undefined) } })
    return new Response(JSON.stringify(seed), { status: options.status ?? 200 })
  })
  vi.stubGlobal(
    'EventSource',
    class {
      constructor(readonly url: string) {
        opened.push(url)
      }
      addEventListener() {}
      close() {
        closed.push(this.url)
      }
    },
  )
  return { session, replaceState, calls, opened, closed }
}
const listener = { snapshot: () => {}, change: () => {}, link: () => {} }

describe('a live source', () => {
  it('takes the key from the address, hides it and sends it with each request', async () => {
    const fake = page({ hash: '#k=' + KEY })
    const source = liveSource()
    expect(fake.replaceState).toHaveBeenCalledWith({ kept: true }, '', '/output.html?screen=2')
    expect([...fake.session.items.values()]).toEqual([KEY])
    await source.all()
    await source.set('scene', 'scene/sun', 'session')
    expect(fake.calls.map((call) => call.headers['X-Scape-Key'])).toEqual([KEY, KEY])
    expect(fake.calls.every((call) => !call.path.includes(KEY))).toBe(true)
    const close = source.events(listener)
    expect(typeof close).toBe('function')
    await vi.waitFor(() => expect(fake.opened).toEqual(['/live/events?t=' + tokenOf(KEY)]))
    close()
    expect(fake.closed).toEqual(fake.opened)
  })

  it('keeps the key of the address in session storage for a reload', async () => {
    page({ hash: '#k=' + KEY })
    liveSource()
    const reload = page({ session: { [[...storageNames()][0]!]: KEY } })
    await liveSource().all()
    expect(reload.replaceState).not.toHaveBeenCalled()
    expect(reload.calls[0]!.headers['X-Scape-Key']).toBe(KEY)
  })

  it('reads the key of the control window from the TV window and survives a foreign opener', async () => {
    const control = storage()
    page({ hash: '#k=' + KEY, session: {} })
    liveSource()
    // The fixed name of the stored key: the only name that the first page wrote.
    const name = [...storageNames()][0]!
    control.setItem(name, KEY)
    const tv = page({ opener: { sessionStorage: control } })
    await liveSource().all()
    expect(tv.calls[0]!.headers['X-Scape-Key']).toBe(KEY)
    const foreign = {
      get sessionStorage(): never {
        throw new DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError')
      },
    }
    const lonely = page({ opener: foreign })
    await liveSource().all()
    expect(lonely.calls[0]!.headers['X-Scape-Key']).toBeUndefined()
  })

  it('takes the key of the control window before an older key of its own', async () => {
    page({ hash: '#k=' + KEY })
    liveSource()
    const name = [...storageNames()][0]!
    const control = storage({ [name]: KEY })
    // A TV window that stayed open across a new start of the player holds the key of the old run.
    const tv = page({ session: { [name]: 'old-key-of-the-run-before' }, opener: { sessionStorage: control } })
    await liveSource().all()
    expect(tv.calls[0]!.headers['X-Scape-Key']).toBe(KEY)
    expect(globalThis.sessionStorage.getItem(name)).toBe(KEY)
  })

  it('loads the page again when the person puts the address with the key into an open page', () => {
    const fake = page()
    const reload = vi.fn()
    const location = { hash: '', pathname: '/', search: '', reload }
    vi.stubGlobal('location', location)
    const on: { hashchange?: () => void } = {}
    vi.stubGlobal('addEventListener', (type: string, handler: () => void) => {
      if (type === 'hashchange') on.hashchange = handler
    })
    liveSource()
    // Another part after "#" is not a key: nothing happens.
    location.hash = '#notes'
    on.hashchange?.()
    expect(reload).not.toHaveBeenCalled()
    location.hash = '#k=' + KEY
    on.hashchange?.()
    expect(reload).toHaveBeenCalledTimes(1)
    expect([...storageNames()]).toHaveLength(1)
    expect(fake.replaceState).toHaveBeenCalledWith({ kept: true }, '', '/')
  })

  it('loads no page again when the address holds the key that the page has', () => {
    page({ hash: '#k=' + KEY })
    const reload = vi.fn()
    const location = { hash: '', pathname: '/', search: '', reload }
    const on: { hashchange?: () => void } = {}
    vi.stubGlobal('addEventListener', (type: string, handler: () => void) => {
      if (type === 'hashchange') on.hashchange = handler
    })
    liveSource()
    vi.stubGlobal('location', location)
    location.hash = '#k=' + KEY
    on.hashchange?.()
    expect(reload).not.toHaveBeenCalled()
  })

  it('stops the open of the event stream when the page closes it first', async () => {
    const fake = page({ hash: '#k=' + KEY })
    const close = liveSource().events(listener)
    close()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fake.opened).toEqual([])
  })

  it('throws one plain sentence when the server asks for the key', async () => {
    page({ status: 401 })
    await expect(liveSource().all()).rejects.toThrow(new Error(NO_KEY))
  })

  it('gives the same sentence when a write needs the key', async () => {
    // A page that keeps the key of an earlier run gets 401 on each write after a restart.
    page({ hash: '#k=' + KEY, status: 401 })
    const source = liveSource()
    await expect(source.set('tempo', '96')).rejects.toThrow(new Error(NO_KEY))
    await expect(source.keep({ name: 'tempo', before: '96', after: '97' }, {})).rejects.toThrow(new Error(NO_KEY))
  })

  it('sends no header and no token without a key', async () => {
    const fake = page()
    const source = liveSource()
    await source.all()
    source.events(listener)
    expect(fake.opened).toEqual(['/live/events'])
    expect(fake.calls[0]).toEqual({ path: '/live/all', headers: {} })
    expect(fake.replaceState).not.toHaveBeenCalled()
  })
})

/** The names that the last live source wrote into session storage. */
function storageNames(): Iterable<string> {
  return (globalThis.sessionStorage as unknown as ReturnType<typeof storage>).items.keys()
}
