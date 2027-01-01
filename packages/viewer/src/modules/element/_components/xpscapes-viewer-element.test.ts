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

  it('mounts Shadow DOM, reflects verification attributes, dispatches typed CustomEvents, and cleans up on disconnect', async () => {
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

    // Attribute change on scene updates active scene without remounting.
    el.attributeChangedCallback('scene', null, 'scene/beta')
    expect(el.getState().activeScene).toBe('scene/beta')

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
})
