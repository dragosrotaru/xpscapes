import { describe, expect, it } from 'vitest'
import { pack } from '@xpscapes/scape-core/package'
import { mountScapeViewer } from './mount-viewer.ts'
import type { ViewerState } from '../_domain/config.ts'

const encoder = new TextEncoder()

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = encoder.encode(text)
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength))
  out.set(raw)
  return out
}

class MockElement {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly style: Record<string, string> = {}
  readonly children: MockElement[] = []
  readonly ownerDocument: MockDocument
  parent: MockElement | null = null
  textContent = ''
  title = ''
  src = ''
  readonly contentWindow: object | null

  constructor(tagName: string, doc: MockDocument) {
    this.tagName = tagName.toLowerCase()
    this.ownerDocument = doc
    this.contentWindow = this.tagName === 'iframe' ? { kind: 'iframe-window' } : null
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name.toLowerCase(), value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null
  }

  append(...nodes: MockElement[]) {
    for (const node of nodes) {
      node.parent = this
      this.children.push(node)
    }
  }

  remove() {
    if (!this.parent) return
    const idx = this.parent.children.indexOf(this)
    if (idx >= 0) this.parent.children.splice(idx, 1)
    this.parent = null
  }

  findAll(predicate: (el: MockElement) => boolean): MockElement[] {
    const out: MockElement[] = []
    for (const child of this.children) {
      if (predicate(child)) out.push(child)
      out.push(...child.findAll(predicate))
    }
    return out
  }
}

class MockWindow {
  readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>()

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    bucket.add(listener)
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchMessage(event: Partial<MessageEvent>) {
    for (const listener of Array.from(this.listeners.get('message') ?? [])) {
      listener(event as MessageEvent)
    }
  }

  messageListenerCount(): number {
    return this.listeners.get('message')?.size ?? 0
  }
}

class MockDocument {
  readonly defaultView = new MockWindow()

  createElement(tag: string): MockElement {
    return new MockElement(tag, this)
  }
}

class MockPort {
  readonly sent: unknown[] = []
  readonly listeners = new Set<(event: MessageEvent) => void>()
  started = false
  closed = false

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    if (type === 'message') this.listeners.add(listener)
  }

  start() {
    this.started = true
  }

  postMessage(message: unknown) {
    if (this.closed) throw Error('Port closed')
    this.sent.push(message)
  }

  receive(data: unknown) {
    for (const listener of Array.from(this.listeners)) {
      listener({ data } as MessageEvent)
    }
  }

  close() {
    this.closed = true
    this.listeners.clear()
  }
}

async function sampleMultiSceneScape() {
  return pack(
    new Map([
      ['scape.pal', toBytes('(scape "Obsidian Dawn" :language 2)')],
      ['content/picture.pal', toBytes('(rings)')],
      ['content/scene/dawn.pal', toBytes('(rings)')],
      ['content/scene/dusk.pal', toBytes('(rings)')],
    ]),
  )
}

describe('mountScapeViewer', () => {
  it('mounts a strictly sandboxed iframe (allow-scripts only), completes postMessage handshake, and supports scene/playback control', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    const scape = await sampleMultiSceneScape()
    const states: ViewerState[] = []

    const handle = mountScapeViewer(container as unknown as HTMLElement, {
      viewerUrl: '/viewer.html',
      autoplay: true,
    })
    const unsubscribe = handle.onStateChange((s) => states.push(s))

    const summary = await handle.load({ kind: 'bytes', bytes: scape.data })
    expect(summary.verified).toBe(true)
    expect(summary.title).toBe('Obsidian Dawn')
    expect(summary.scenes).toEqual(['scene/dawn', 'scene/dusk'])

    const iframes = container.findAll((el) => el.tagName === 'iframe')
    expect(iframes.length).toBe(1)
    const iframe = iframes[0]!
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(iframe.src).toBe('/viewer.html')
    expect(iframe.style.visibility).toBe('hidden')

    const badges = container.findAll((el) => el.getAttribute('data-xpscapes-badge') === 'true')
    expect(badges.length).toBe(1)

    // Spoofed ready events from wrong origin or wrong source must be ignored.
    const spoofPort = new MockPort()
    doc.defaultView.dispatchMessage({
      origin: 'https://evil.example.com',
      source: iframe.contentWindow as MessageEventSource,
      data: { type: 'xpscapes:ready' },
      ports: [spoofPort as unknown as MessagePort],
    })
    doc.defaultView.dispatchMessage({
      origin: 'null',
      source: {} as MessageEventSource,
      data: { type: 'xpscapes:ready' },
      ports: [spoofPort as unknown as MessagePort],
    })
    expect(spoofPort.sent.length).toBe(0)

    // Queue a scene change before the iframe finishes opening.
    handle.setScene(1)
    expect(handle.getState().activeScene).toBe('scene/dusk')

    // Real opaque-origin iframe sends xpscapes:ready with a MessagePort.
    const realPort = new MockPort()
    doc.defaultView.dispatchMessage({
      origin: 'null',
      source: iframe.contentWindow as MessageEventSource,
      data: { type: 'xpscapes:ready' },
      ports: [realPort as unknown as MessagePort],
    })

    expect(realPort.started).toBe(true)
    expect(doc.defaultView.messageListenerCount()).toBe(0)
    expect(realPort.sent.length).toBe(1)
    const openMsg = realPort.sent[0] as Record<string, unknown>
    expect(openMsg.type).toBe('xpscapes:open')
    expect(openMsg.pin).toBe(scape.id)
    expect(openMsg.scene).toBe('scene/dusk')
    expect(openMsg.autoplay).toBe(true)

    // Simulate iframe acknowledging open.
    realPort.receive({ type: 'xpscapes:opened' })
    expect(iframe.style.visibility).toBe('visible')
    expect(handle.getState().phase).toBe('playing')
    expect(handle.getState().playing).toBe(true)
    // Queued scene command flushed right after open.
    expect(realPort.sent[1]).toEqual({ type: 'xpscapes:scene', scene: 'scene/dusk' })

    // Live control commands.
    handle.pause()
    expect(handle.getState().phase).toBe('ready')
    expect(handle.getState().playing).toBe(false)
    expect(realPort.sent.at(-1)).toEqual({ type: 'xpscapes:pause' })

    handle.play()
    expect(handle.getState().phase).toBe('playing')
    expect(handle.getState().playing).toBe(true)
    expect(realPort.sent.at(-1)).toEqual({ type: 'xpscapes:play' })

    handle.setScene('scene/dawn')
    expect(handle.getState().activeScene).toBe('scene/dawn')
    expect(realPort.sent.at(-1)).toEqual({ type: 'xpscapes:scene', scene: 'scene/dawn' })

    unsubscribe()
    expect(states.some((s) => s.phase === 'loading')).toBe(true)
    expect(states.some((s) => s.phase === 'verifying')).toBe(true)
    expect(states.some((s) => s.phase === 'ready')).toBe(true)
    expect(states.some((s) => s.phase === 'playing')).toBe(true)

    handle.destroy()
    expect(realPort.closed).toBe(true)
    expect(container.children.length).toBe(0)
    expect(doc.defaultView.messageListenerCount()).toBe(0)
  })

  it('never mounts an iframe when verification fails on tampered bytes', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    const scape = await sampleMultiSceneScape()
    const tampered = new Uint8Array(scape.data)
    tampered[tampered.length - 2] = (tampered[tampered.length - 2]! ^ 0xff) & 0xff

    const handle = mountScapeViewer(container as unknown as HTMLElement, { showBadge: true })
    const summary = await handle.load({ kind: 'bytes', bytes: tampered })

    expect(summary.verified).toBe(false)
    expect(handle.getState().phase).toBe('tampered')
    expect(container.findAll((el) => el.tagName === 'iframe').length).toBe(0)
    expect(container.findAll((el) => el.getAttribute('data-xpscapes-notice') === 'true').length).toBe(1)
    expect(doc.defaultView.messageListenerCount()).toBe(0)

    handle.destroy()
  })

  it('aborts in-flight remote fetches and cleans up all listeners on destroy()', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    let capturedSignal: AbortSignal | undefined

    const hangingFetch: typeof fetch = (_input, init) => {
      capturedSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      })
    }

    const handle = mountScapeViewer(container as unknown as HTMLElement, {
      fetch: hangingFetch,
      showBadge: false,
    })

    // Badge should not be rendered when showBadge is false.
    expect(container.findAll((el) => el.getAttribute('data-xpscapes-badge') === 'true').length).toBe(0)

    const loadPromise = handle.load({
      kind: 'node',
      node: 'https://ulysses.xpscapes.net',
      slug: 'first-light',
    })

    // Wait one microtask for fetch to begin.
    await Promise.resolve()
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal?.aborted).toBe(false)

    handle.destroy()
    expect(capturedSignal?.aborted).toBe(true)
    expect(container.children.length).toBe(0)
    expect(doc.defaultView.messageListenerCount()).toBe(0)

    const summary = await loadPromise
    expect(summary.verified).toBe(false)
  })
})
