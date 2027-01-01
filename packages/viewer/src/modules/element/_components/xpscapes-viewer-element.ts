import {
  createInitialViewerState,
  validateViewerUrl,
  type MountViewerOptions,
  type VerificationSummary,
  type ViewerSource,
  type ViewerState,
} from '../../embed/_domain/config.ts'
import { mountScapeViewer, type ScapeViewerHandle } from '../../embed/_services/mount-viewer.ts'

export const VIEWER_ELEMENT_TAG = 'xpscapes-viewer'

export const VIEWER_OBSERVED_ATTRIBUTES = [
  'node',
  'slug',
  'src',
  'proof',
  'trust',
  'viewer-url',
  'scene',
  'autoplay',
  'badge',
] as const

export type ViewerElementAttribute = (typeof VIEWER_OBSERVED_ATTRIBUTES)[number]

export interface ViewerErrorEventDetail {
  readonly phase: 'tampered' | 'error'
  readonly reason: string
  readonly verification?: VerificationSummary
}

export interface ParsedViewerElementAttributes {
  readonly source?: ViewerSource
  readonly viewerUrl?: string
  readonly scene?: string
  readonly autoplay: boolean
  readonly showBadge: boolean
}

function parseBooleanAttr(value: string | null | undefined, defaultValue: boolean): boolean {
  if (value === null || value === undefined) return defaultValue
  const normalized = value.trim().toLowerCase()
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false
  }
  return true
}

/**
 * Pure attribute parser for `<xpscapes-viewer>`.
 * Safe to call in SSR and unit tests without a browser DOM.
 */
export function parseViewerElementAttributes(
  attrs: Readonly<Partial<Record<ViewerElementAttribute, string | null>>>,
): ParsedViewerElementAttributes {
  const node = attrs.node?.trim() || undefined
  const slug = attrs.slug?.trim() || undefined
  const src = attrs.src?.trim() || undefined
  const proof = attrs.proof?.trim() || undefined
  const trust = attrs.trust?.trim() || undefined
  const viewerUrl = attrs['viewer-url']?.trim() || undefined
  const scene = attrs.scene?.trim() || undefined
  const autoplay = parseBooleanAttr(attrs.autoplay, false)
  const showBadge = parseBooleanAttr(attrs.badge, true)

  let source: ViewerSource | undefined
  if (node !== undefined && slug !== undefined) {
    source = { kind: 'node', node, slug }
  } else if (src !== undefined) {
    source = {
      kind: 'url',
      scapeUrl: src,
      ...(proof !== undefined ? { proofUrl: proof } : {}),
      ...(trust !== undefined ? { trustUrl: trust } : {}),
    }
  }

  return {
    ...(source !== undefined ? { source } : {}),
    ...(viewerUrl !== undefined ? { viewerUrl } : {}),
    ...(scene !== undefined ? { scene } : {}),
    autoplay,
    showBadge,
  }
}

const SHADOW_STYLES = `
:host {
  display: block;
  position: relative;
  width: 100%;
  min-height: 320px;
  background: #0c0c10;
  color: #e9eaee;
  border-radius: 12px;
  overflow: hidden;
  box-sizing: border-box;
}
.xpscapes-stage {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: inherit;
}
`.trim()

const BaseHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (Object as unknown as typeof HTMLElement)

function emitCustomEvent<T>(target: EventTarget, name: string, detail: T) {
  if (typeof CustomEvent === 'function') {
    target.dispatchEvent(
      new CustomEvent<T>(name, {
        detail,
        bubbles: true,
        composed: true,
      }),
    )
  }
}

/**
 * Standard Web Component `<xpscapes-viewer>` for embedding verified XP Scapes in any HTML page or framework.
 *
 * Safe to import during Node/Next.js SSR (guards `HTMLElement` and `customElements`).
 */
export class XpScapesViewerElement extends BaseHTMLElement {
  static readonly observedAttributes: readonly ViewerElementAttribute[] = VIEWER_OBSERVED_ATTRIBUTES

  #handle?: ScapeViewerHandle
  #unsubscribe?: () => void
  #stage?: HTMLElement
  #connected = false
  #remountPending = false
  #remountToken = 0
  #lastVerifiedKey?: string
  #lastErrorKey?: string
  #customFetch?: typeof fetch

  set fetch(fn: typeof fetch | undefined) {
    this.#customFetch = fn
  }

  get fetch(): typeof fetch | undefined {
    return this.#customFetch
  }

  connectedCallback(): void {
    this.#connected = true
    this.#ensureShadowStage()
    const parsed = this.#readAttributes()
    // Preserve an imperative load started before connecting when no declarative source attributes are set.
    if (this.#handle && parsed.source === undefined) {
      return
    }
    this.#remount()
  }

  disconnectedCallback(): void {
    this.#connected = false
    this.#remountPending = false
    this.#remountToken++
    this.#teardown()
  }

  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (!this.#connected || oldValue === newValue) return
    if (name === 'scene') {
      const trimmed = newValue?.trim()
      if (!trimmed || !this.#handle) return
      try {
        this.#handle.setScene(trimmed)
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : 'Invalid scene.'
        emitCustomEvent<ViewerErrorEventDetail>(this, 'xpscapes:error', { phase: 'error', reason })
      }
      return
    }
    this.#scheduleRemount()
  }

  async load(source: ViewerSource): Promise<VerificationSummary> {
    this.#lastVerifiedKey = undefined
    this.#lastErrorKey = undefined
    if (!this.#handle) {
      this.#ensureShadowStage()
      const mounted = this.#mountWithoutSource()
      if (!mounted) {
        const reason = 'Could not mount viewer with the current element attributes.'
        return { verified: false, trustSource: 'unverified', scenes: [], reason }
      }
    }
    return this.#handle!.load(source)
  }

  setScene(nameOrIndex: string | number): boolean {
    return this.#handle?.setScene(nameOrIndex) ?? false
  }

  play(): boolean {
    return this.#handle?.play() ?? false
  }

  pause(): boolean {
    return this.#handle?.pause() ?? false
  }

  getState(): ViewerState {
    return this.#handle?.getState() ?? createInitialViewerState()
  }

  #readAttributes(): ParsedViewerElementAttributes {
    const raw: Partial<Record<ViewerElementAttribute, string | null>> = {}
    for (const key of VIEWER_OBSERVED_ATTRIBUTES) {
      raw[key] = this.getAttribute(key)
    }
    return parseViewerElementAttributes(raw)
  }

  #ensureShadowStage(): void {
    if (this.#stage) return
    const doc = this.ownerDocument ?? globalThis.document
    const root = this.shadowRoot ?? this.attachShadow({ mode: 'open' })
    const style = doc.createElement('style')
    style.textContent = SHADOW_STYLES
    const stage = doc.createElement('div')
    stage.className = 'xpscapes-stage'
    root.append(style, stage)
    this.#stage = stage
  }

  #teardown(): void {
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
    this.#handle?.destroy()
    this.#handle = undefined
  }

  #reportAttributeError(cause: unknown): void {
    const reason = cause instanceof Error ? cause.message : 'Invalid viewer attributes.'
    this.setAttribute('data-phase', 'error')
    this.setAttribute('data-verified', 'false')
    this.removeAttribute('data-trust-source')
    emitCustomEvent<ViewerErrorEventDetail>(this, 'xpscapes:error', { phase: 'error', reason })
  }

  #reflectState(state: ViewerState): void {
    if (state.phase === 'loading') {
      this.#lastVerifiedKey = undefined
      this.#lastErrorKey = undefined
    }

    this.setAttribute('data-phase', state.phase)
    this.setAttribute('data-verified', state.verification?.verified ? 'true' : 'false')
    if (state.verification?.trustSource) {
      this.setAttribute('data-trust-source', state.verification.trustSource)
    } else {
      this.removeAttribute('data-trust-source')
    }

    emitCustomEvent<ViewerState>(this, 'xpscapes:state', state)

    if (state.verification?.verified) {
      const key = `${state.verification.manifest ?? ''}:${state.verification.trustSource}:${state.verification.releaseId ?? ''}`
      if (key !== this.#lastVerifiedKey) {
        this.#lastVerifiedKey = key
        emitCustomEvent<VerificationSummary>(this, 'xpscapes:verified', state.verification)
      }
    }

    if (state.phase === 'tampered' || state.phase === 'error') {
      const reason = state.error ?? state.verification?.reason ?? 'Could not load this Scape.'
      const errKey = `${state.phase}:${reason}`
      if (errKey !== this.#lastErrorKey) {
        this.#lastErrorKey = errKey
        emitCustomEvent<ViewerErrorEventDetail>(this, 'xpscapes:error', {
          phase: state.phase,
          reason,
          ...(state.verification !== undefined ? { verification: state.verification } : {}),
        })
      }
    }
  }

  #mountWithOptions(options: MountViewerOptions): void {
    this.#teardown()
    this.#lastVerifiedKey = undefined
    this.#lastErrorKey = undefined
    if (!this.#stage) return
    const handle = mountScapeViewer(this.#stage, options)
    this.#handle = handle
    this.#unsubscribe = handle.onStateChange((next) => {
      this.#reflectState(next)
    })
  }

  #mountWithoutSource(): boolean {
    const parsed = this.#readAttributes()
    try {
      const viewerUrl = parsed.viewerUrl !== undefined ? validateViewerUrl(parsed.viewerUrl) : undefined
      this.#mountWithOptions({
        ...(viewerUrl !== undefined ? { viewerUrl } : {}),
        ...(parsed.scene !== undefined ? { scene: parsed.scene } : {}),
        autoplay: parsed.autoplay,
        showBadge: parsed.showBadge,
        ...(this.#customFetch !== undefined ? { fetch: this.#customFetch } : {}),
      })
      return true
    } catch (cause) {
      this.#reportAttributeError(cause)
      return false
    }
  }

  #scheduleRemount(): void {
    if (this.#remountPending) return
    this.#remountPending = true
    const token = ++this.#remountToken
    queueMicrotask(() => {
      if (!this.#connected || token !== this.#remountToken) return
      this.#remountPending = false
      this.#remount()
    })
  }

  #remount(): void {
    const parsed = this.#readAttributes()
    try {
      const viewerUrl = parsed.viewerUrl !== undefined ? validateViewerUrl(parsed.viewerUrl) : undefined
      this.#mountWithOptions({
        ...(viewerUrl !== undefined ? { viewerUrl } : {}),
        ...(parsed.scene !== undefined ? { scene: parsed.scene } : {}),
        autoplay: parsed.autoplay,
        showBadge: parsed.showBadge,
        ...(this.#customFetch !== undefined ? { fetch: this.#customFetch } : {}),
      })
      if (parsed.source !== undefined) {
        void this.#handle!.load(parsed.source)
      }
    } catch (cause) {
      this.#reportAttributeError(cause)
    }
  }
}

/**
 * Registers `<xpscapes-viewer>` (or a custom tag name via a clean subclass) with `customElements`
 * when running in a browser environment. Returns `true` if registered (or already registered), `false` during SSR.
 */
export function defineXpScapesViewer(tagName = VIEWER_ELEMENT_TAG): boolean {
  if (typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') {
    return false
  }
  if (!customElements.get(tagName)) {
    const ctor =
      tagName === VIEWER_ELEMENT_TAG
        ? XpScapesViewerElement
        : class CustomXpScapesViewerElement extends XpScapesViewerElement {}
    customElements.define(tagName, ctor)
  }
  return true
}

defineXpScapesViewer()
