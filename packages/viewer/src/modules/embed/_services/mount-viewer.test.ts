import { describe, expect, it } from 'vitest'
import { policyId } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { mountScapeViewer } from './mount-viewer.ts'
import type { ViewerState } from '../_domain/config.ts'

const encoder = new TextEncoder()
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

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
  throwOnPost = false

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    if (type === 'message') this.listeners.add(listener)
  }

  start() {
    this.started = true
  }

  postMessage(message: unknown) {
    if (this.closed || this.throwOnPost) throw Error('Port unavailable')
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

async function sampleMultiSceneScape(title = 'Obsidian Dawn') {
  return pack(
    new Map([
      ['scape.pal', toBytes(`(scape "${title}" :language 2)`)],
      ['content/picture.pal', toBytes('(rings)')],
      ['content/scene/dawn.pal', toBytes('(rings)')],
      ['content/scene/dusk.pal', toBytes('(rings)')],
    ]),
  )
}

describe('mountScapeViewer', () => {
  it('honors single-use handoff receivers (default /player.html): closes port on open and never fabricates playing state', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    const scape = await sampleMultiSceneScape('---Obsidian Dawn---')

    const handle = mountScapeViewer(container as unknown as HTMLElement, { autoplay: true })
    const summary = await handle.load({ kind: 'bytes', bytes: scape.data })
    expect(summary.verified).toBe(true)

    const iframes = container.findAll((el) => el.tagName === 'iframe')
    expect(iframes.length).toBe(1)
    const iframe = iframes[0]!
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(iframe.src).toBe('/player.html')
    expect(iframe.style.visibility).toBe('hidden')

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

    // Standard single-use receiver (handoff.js / viewer-handoff.ts) sends xpscapes:ready without `controls: true`.
    const singleUsePort = new MockPort()
    doc.defaultView.dispatchMessage({
      origin: 'null',
      source: iframe.contentWindow as MessageEventSource,
      data: { type: 'xpscapes:ready' },
      ports: [singleUsePort as unknown as MessagePort],
    })

    expect(singleUsePort.started).toBe(true)
    expect(doc.defaultView.messageListenerCount()).toBe(0)
    expect(singleUsePort.sent.length).toBe(1)
    const openMsg = singleUsePort.sent[0] as Record<string, unknown>
    expect(openMsg.type).toBe('xpscapes:open')
    expect(openMsg.pin).toBe(scape.id)
    if (typeof File === 'function' && openMsg.file instanceof File) {
      expect(openMsg.file.name).toBe('obsidian-dawn.scape')
    }

    // Receiver replies xpscapes:opened -> host closes port cleanly and stays honestly in 'ready' / playing: false.
    singleUsePort.receive({ type: 'xpscapes:opened' })
    expect(singleUsePort.closed).toBe(true)
    expect(iframe.style.visibility).toBe('visible')
    expect(handle.getState().phase).toBe('ready')
    expect(handle.getState().playing).toBe(false)
    expect(handle.getState().controlsSupported).toBe(false)

    // Control calls against a single-use receiver return false and do NOT fabricate state.
    expect(handle.play()).toBe(false)
    expect(handle.getState().phase).toBe('ready')
    expect(handle.getState().playing).toBe(false)
    expect(handle.pause()).toBe(false)
    expect(handle.setScene('scene/dusk')).toBe(false)
    expect(handle.getState().activeScene).toBe('scene/dawn')

    handle.destroy()
    expect(container.children.length).toBe(0)
  })

  it('supports live-control receivers advertising controls: true, respects pre-handshake pause & numeric scene resolution', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    const scape = await sampleMultiSceneScape()
    const states: ViewerState[] = []

    const handle = mountScapeViewer(container as unknown as HTMLElement, {
      viewerUrl: '/viewer.html',
      autoplay: true,
    })

    // Throwing subscriber must not disrupt other subscribers or lifecycle.
    handle.onStateChange(() => {
      throw Error('subscriber bug')
    })
    const unsubscribe = handle.onStateChange((s) => states.push(s))

    // Call setScene(1) and pause() BEFORE load completes (overrides autoplay: true).
    expect(handle.setScene(1)).toBe(true)
    expect(handle.pause()).toBe(true)

    const summary = await handle.load({ kind: 'bytes', bytes: scape.data })
    expect(summary.verified).toBe(true)
    expect(handle.getState().activeScene).toBe('scene/dusk')

    const iframe = container.findAll((el) => el.tagName === 'iframe')[0]!
    expect(iframe.src).toBe('/viewer.html')

    // Live-control receiver advertises `controls: true`.
    const livePort = new MockPort()
    doc.defaultView.dispatchMessage({
      origin: 'null',
      source: iframe.contentWindow as MessageEventSource,
      data: { type: 'xpscapes:ready', controls: true },
      ports: [livePort as unknown as MessagePort],
    })

    const openMsg = livePort.sent[0] as Record<string, unknown>
    expect(openMsg.type).toBe('xpscapes:open')
    expect(openMsg.scene).toBe('scene/dusk')
    // Explicit pre-handshake pause() must override autoplay: true!
    expect(openMsg.autoplay).toBeUndefined()

    livePort.receive({ type: 'xpscapes:opened', controls: true })
    expect(livePort.closed).toBe(false)
    expect(handle.getState().controlsSupported).toBe(true)
    expect(handle.getState().phase).toBe('ready')
    expect(handle.getState().playing).toBe(false)
    expect(livePort.sent).toContainEqual({ type: 'xpscapes:pause' })

    // Live controls return true and post messages over the open port.
    expect(handle.play()).toBe(true)
    expect(handle.getState().phase).toBe('playing')
    expect(handle.getState().playing).toBe(true)
    expect(livePort.sent.at(-1)).toEqual({ type: 'xpscapes:play' })

    expect(handle.setScene('scene/dawn')).toBe(true)
    expect(handle.getState().activeScene).toBe('scene/dawn')
    expect(livePort.sent.at(-1)).toEqual({ type: 'xpscapes:scene', scene: 'scene/dawn' })

    // Inbound xpscapes:state updates host state honestly.
    livePort.receive({ type: 'xpscapes:state', playing: false, scene: 'scene/dusk' })
    expect(handle.getState().phase).toBe('ready')
    expect(handle.getState().playing).toBe(false)
    expect(handle.getState().activeScene).toBe('scene/dusk')

    unsubscribe()
    expect(states.some((s) => s.phase === 'playing')).toBe(true)

    handle.destroy()
    expect(livePort.closed).toBe(true)
    expect(container.children.length).toBe(0)
    expect(doc.defaultView.messageListenerCount()).toBe(0)
  })

  it('tears down iframe and closes MessagePort on xpscapes:error and port.postMessage failure (zero leaks)', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    const scape = await sampleMultiSceneScape()
    const handle = mountScapeViewer(container as unknown as HTMLElement)

    // Case 1: iframe reports xpscapes:error after open.
    await handle.load({ kind: 'bytes', bytes: scape.data })
    let iframe = container.findAll((el) => el.tagName === 'iframe')[0]!
    const errPort = new MockPort()
    doc.defaultView.dispatchMessage({
      origin: 'null',
      source: iframe.contentWindow as MessageEventSource,
      data: { type: 'xpscapes:ready' },
      ports: [errPort as unknown as MessagePort],
    })
    errPort.receive({ type: 'xpscapes:error', message: 'Viewer rejected archive' })
    expect(errPort.closed).toBe(true)
    expect(container.findAll((el) => el.tagName === 'iframe').length).toBe(0)
    expect(handle.getState().phase).toBe('error')
    expect(handle.getState().error).toBe('Viewer rejected archive')

    // Case 2: port.postMessage throws synchronously during open handoff.
    await handle.load({ kind: 'bytes', bytes: scape.data })
    iframe = container.findAll((el) => el.tagName === 'iframe')[0]!
    const brokenPort = new MockPort()
    brokenPort.throwOnPost = true
    doc.defaultView.dispatchMessage({
      origin: 'null',
      source: iframe.contentWindow as MessageEventSource,
      data: { type: 'xpscapes:ready' },
      ports: [brokenPort as unknown as MessagePort],
    })
    expect(brokenPort.closed).toBe(true)
    expect(container.findAll((el) => el.tagName === 'iframe').length).toBe(0)
    expect(handle.getState().phase).toBe('error')

    handle.destroy()
  })

  it('displays aligned badge copy for user-trust and never mounts an iframe on tampered bytes', async () => {
    const doc = new MockDocument()
    const container = doc.createElement('div')
    const scape = await sampleMultiSceneScape()

    const key = testKey('ed25519', 'badge-copy-author')
    const first = await inception([key], [testKey('sk-ed25519', 'badge-copy-next')])
    const person = await recordId('keylog1', first.bytes)
    const polBody = { threshold: 1, owners: [person] }
    const polId = await policyId(polBody)
    const trust = {
      project: 'project1:badge',
      branch: 'branch1:main',
      policy: { id: polId, ...polBody },
      logs: [[{ bytes: b64(first.bytes), signatures: first.signatures }]],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    }
    const relBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: 'project1:badge',
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest: scape.id,
      previous: null,
      sequence: 0,
      policy: polId,
      signers: [{ person, keylog: person }],
    } satisfies Release)
    const proof = {
      bytes: b64(relBytes),
      signatures: [{ person, key: key.publicKey, signature: key.sign(relBytes, RELEASE_NAMESPACE) }],
    }

    const handle = mountScapeViewer(container as unknown as HTMLElement, { showBadge: true })
    await handle.load({ kind: 'bytes', bytes: scape.data, proof, trust })
    const badge = container.findAll((el) => el.getAttribute('data-xpscapes-badge') === 'true')[0]!
    expect(badge.children[1]?.textContent).toBe('Verified with your trust file')
    expect(badge.children[0]?.style.background).toBe('#c1ff00')

    // Now load tampered bytes -> iframe must be absent and notice must be rendered.
    const tampered = new Uint8Array(scape.data)
    tampered[tampered.length - 2] = (tampered[tampered.length - 2]! ^ 0xff) & 0xff
    const bad = await handle.load({ kind: 'bytes', bytes: tampered })
    expect(bad.verified).toBe(false)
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

    expect(container.findAll((el) => el.getAttribute('data-xpscapes-badge') === 'true').length).toBe(0)

    const loadPromise = handle.load({
      kind: 'node',
      node: 'https://ulysses.xpscapes.net',
      slug: 'first-light',
    })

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
