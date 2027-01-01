import { describe, expect, it } from 'vitest'
import { pack } from '@xpscapes/scape-core/package'
import {
  VIEWER_ELEMENT_TAG,
  VIEWER_OBSERVED_ATTRIBUTES,
  XpScapesViewerElement,
  defineXpScapesViewer,
  parseViewerElementAttributes,
  type ViewerErrorEventDetail,
} from './xpscapes-viewer-element.ts'
import type { VerificationSummary, ViewerState } from '../../embed/_domain/config.ts'

const encoder = new TextEncoder()

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = encoder.encode(text)
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength))
  out.set(raw)
  return out
}

class MockDomNode {
  readonly tagName: string
  readonly attrs = new Map<string, string>()
  readonly style: Record<string, string> = {}
  readonly children: MockDomNode[] = []
  readonly ownerDocument: MockDomDoc
  parent: MockDomNode | null = null
  textContent = ''
  className = ''
  title = ''
  src = ''
  readonly contentWindow: object | null

  constructor(tag: string, doc: MockDomDoc) {
    this.tagName = tag.toLowerCase()
    this.ownerDocument = doc
    this.contentWindow = this.tagName === 'iframe' ? { frame: true } : null
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k.toLowerCase(), v)
  }

  getAttribute(k: string): string | null {
    return this.attrs.get(k.toLowerCase()) ?? null
  }

  removeAttribute(k: string) {
    this.attrs.delete(k.toLowerCase())
  }

  append(...nodes: MockDomNode[]) {
    for (const n of nodes) {
      n.parent = this
      this.children.push(n)
    }
  }

  remove() {
    if (!this.parent) return
    const i = this.parent.children.indexOf(this)
    if (i >= 0) this.parent.children.splice(i, 1)
    this.parent = null
  }

  findAll(predicate: (n: MockDomNode) => boolean): MockDomNode[] {
    const out: MockDomNode[] = []
    for (const child of this.children) {
      if (predicate(child)) out.push(child)
      out.push(...child.findAll(predicate))
    }
    return out
  }
}

class MockDomWindow {
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  addEventListener(type: string, fn: (...args: unknown[]) => void) {
    const s = this.listeners.get(type) ?? new Set()
    s.add(fn)
    this.listeners.set(type, s)
  }
  removeEventListener(type: string, fn: (...args: unknown[]) => void) {
    this.listeners.get(type)?.delete(fn)
  }
}

class MockDomDoc {
  readonly defaultView = new MockDomWindow()
  createElement(tag: string) {
    return new MockDomNode(tag, this)
  }
}

function createHarnessElement() {
  const doc = new MockDomDoc()
  const shadowRoot = new MockDomNode('shadow-root', doc)
  const attrs = new Map<string, string>()
  const dispatched: Array<{ type: string; detail: unknown }> = []

  const el = new XpScapesViewerElement()
  Object.assign(el, {
    ownerDocument: doc,
    shadowRoot: null,
    attachShadow() {
      Object.defineProperty(el, 'shadowRoot', { value: shadowRoot, configurable: true })
      return shadowRoot
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value)
    },
    removeAttribute(name: string) {
      attrs.delete(name)
    },
    dispatchEvent(ev: CustomEvent) {
      dispatched.push({ type: ev.type, detail: ev.detail })
      return true
    },
  })

  return { doc, shadowRoot, attrs, dispatched, el }
}

describe('<xpscapes-viewer> Web Component', () => {
  it('is SSR-safe in Node environments where HTMLElement and customElements are undefined', () => {
    expect(typeof HTMLElement).toBe('undefined')
    expect(typeof customElements).toBe('undefined')
    expect(VIEWER_ELEMENT_TAG).toBe('xpscapes-viewer')
    expect(defineXpScapesViewer()).toBe(false)
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('node')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('slug')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('src')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('proof')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('viewer-url')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('scene')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('autoplay')
    expect(VIEWER_OBSERVED_ATTRIBUTES).toContain('badge')
  })

  it('parses node/slug, src/proof/trust, and boolean attributes accurately', () => {
    expect(
      parseViewerElementAttributes({
        node: 'https://ulysses.xpscapes.net',
        slug: 'first-light',
        'viewer-url': '/player.html',
        scene: 'scene/dawn',
        autoplay: '',
        badge: 'false',
      }),
    ).toEqual({
      source: { kind: 'node', node: 'https://ulysses.xpscapes.net', slug: 'first-light' },
      viewerUrl: '/player.html',
      scene: 'scene/dawn',
      autoplay: true,
      showBadge: false,
    })

    expect(
      parseViewerElementAttributes({
        src: 'https://cdn.example.org/demo.scape',
        proof: 'https://cdn.example.org/demo.proof.json',
        trust: 'https://cdn.example.org/demo.trust.json',
        autoplay: 'false',
      }),
    ).toEqual({
      source: {
        kind: 'url',
        scapeUrl: 'https://cdn.example.org/demo.scape',
        proofUrl: 'https://cdn.example.org/demo.proof.json',
        trustUrl: 'https://cdn.example.org/demo.trust.json',
      },
      autoplay: false,
      showBadge: true,
    })

    expect(parseViewerElementAttributes({ badge: '0' }).showBadge).toBe(false)
    expect(parseViewerElementAttributes({ badge: 'off' }).showBadge).toBe(false)
    expect(parseViewerElementAttributes({ badge: 'true' }).showBadge).toBe(true)
    expect(parseViewerElementAttributes({}).source).toBeUndefined()
  })

  it('mounts Shadow DOM, reflects verification attributes, dispatches typed CustomEvents, and preserves iframe when clearing scene', async () => {
    const { doc, shadowRoot, attrs, dispatched, el } = createHarnessElement()

    const scape = await pack(
      new Map([
        ['scape.pal', toBytes('(scape "Web Component Test" :language 2)')],
        ['content/scene/alpha.pal', toBytes('(rings)')],
        ['content/scene/beta.pal', toBytes('(rings)')],
      ]),
    )

    el.connectedCallback()
    expect(shadowRoot.children.some((c) => c.tagName === 'style')).toBe(true)
    expect(shadowRoot.children.some((c) => c.className === 'xpscapes-stage')).toBe(true)

    const summary = await el.load({ kind: 'bytes', bytes: scape.data })
    expect(summary.verified).toBe(true)
    expect(attrs.get('data-phase')).toBe('ready')
    expect(attrs.get('data-verified')).toBe('true')
    expect(attrs.get('data-trust-source')).toBe('manifest-only')

    const verifiedEvents = dispatched.filter((e) => e.type === 'xpscapes:verified')
    expect(verifiedEvents.length).toBe(1)
    expect((verifiedEvents[0]!.detail as VerificationSummary).title).toBe('Web Component Test')

    const stateEvents = dispatched.filter((e) => e.type === 'xpscapes:state')
    expect(stateEvents.some((e) => (e.detail as ViewerState).phase === 'ready')).toBe(true)

    // Attribute change on scene updates active scene without remounting, and removing scene does NOT tear down the iframe.
    el.attributeChangedCallback('scene', null, 'scene/beta')
    expect(el.getState().activeScene).toBe('scene/beta')
    const iframeBefore = shadowRoot.findAll((n) => n.tagName === 'iframe')[0]
    el.attributeChangedCallback('scene', 'scene/beta', null)
    expect(shadowRoot.findAll((n) => n.tagName === 'iframe')[0]).toBe(iframeBefore)

    // Reloading the same verified Scape emits xpscapes:verified again because keys reset on load().
    await el.load({ kind: 'bytes', bytes: scape.data })
    expect(dispatched.filter((e) => e.type === 'xpscapes:verified').length).toBe(2)

    // Tampered archive emits xpscapes:error and updates reflected attributes.
    const tampered = new Uint8Array(scape.data)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0x55) & 0xff
    const bad = await el.load({ kind: 'bytes', bytes: tampered })
    expect(bad.verified).toBe(false)
    expect(attrs.get('data-phase')).toBe('tampered')
    expect(attrs.get('data-verified')).toBe('false')
    const errorEvents = dispatched.filter((e) => e.type === 'xpscapes:error')
    expect(errorEvents.length).toBe(1)
    expect((errorEvents[0]!.detail as ViewerErrorEventDetail).phase).toBe('tampered')

    // Disconnect tears down window listeners cleanly.
    el.disconnectedCallback()
    expect(doc.defaultView.listeners.get('message')?.size ?? 0).toBe(0)
  })

  it('batches multi-attribute updates via microtask without spurious errors, preserves detached load(), and handles invalid viewer-url safely', async () => {
    const scape = await pack(
      new Map([
        ['scape.pal', toBytes('(scape "Batch Test" :language 2)')],
        ['content/picture.pal', toBytes('(rings)')],
      ]),
    )

    // 1. Multi-attribute batching: setting src + trust + proof in one tick fetches once with zero spurious error.
    const { attrs, dispatched, el } = createHarnessElement()
    let fetchCalls = 0
    el.fetch = async (input) => {
      fetchCalls++
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('.scape')) return new Response(scape.data, { status: 200 })
      return new Response('not found', { status: 404 })
    }
    el.connectedCallback()
    attrs.set('src', 'https://cdn.example.org/demo.scape')
    el.attributeChangedCallback('src', null, 'https://cdn.example.org/demo.scape')
    attrs.set('trust', 'https://cdn.example.org/demo.trust.json')
    el.attributeChangedCallback('trust', null, 'https://cdn.example.org/demo.trust.json')
    attrs.set('proof', 'https://cdn.example.org/demo.proof.json')
    el.attributeChangedCallback('proof', null, 'https://cdn.example.org/demo.proof.json')

    // Wait for batched microtask + fetch completion.
    await new Promise((r) => setTimeout(r, 20))
    // One batched mount fetches scape + proof + trust = 3 calls (zero intermediate src-only or trust-without-proof mount!).
    expect(fetchCalls).toBe(3)
    expect(
      dispatched.some(
        (e) => e.type === 'xpscapes:error' && String((e.detail as ViewerErrorEventDetail).reason).includes('proofUrl'),
      ),
    ).toBe(false)
    el.disconnectedCallback()

    // 2. Detached load() preserved across connectedCallback() when no declarative source is set.
    const detached = createHarnessElement()
    const preResult = await detached.el.load({ kind: 'bytes', bytes: scape.data })
    expect(preResult.verified).toBe(true)
    const iframeBeforeConnect = detached.shadowRoot.findAll((n) => n.tagName === 'iframe')[0]
    detached.el.connectedCallback()
    expect(detached.shadowRoot.findAll((n) => n.tagName === 'iframe')[0]).toBe(iframeBeforeConnect)
    detached.el.disconnectedCallback()

    // 3. Invalid viewer-url during imperative load() emits xpscapes:error instead of throwing uncaught.
    const badAttr = createHarnessElement()
    badAttr.attrs.set('viewer-url', 'javascript:alert(1)')
    const badRes = await badAttr.el.load({ kind: 'bytes', bytes: scape.data })
    expect(badRes.verified).toBe(false)
    expect(badAttr.attrs.get('data-phase')).toBe('error')
    expect(badAttr.dispatched.some((e) => e.type === 'xpscapes:error')).toBe(true)
  })
})
