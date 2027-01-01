import { sanitizeDisplayText } from '../../../lib/bytes.ts'
import { loadVerifiedScape } from '../../verify/_services/load-verified.ts'
import {
  createInitialViewerState,
  validateMountOptions,
  validateSceneInput,
  type MountViewerOptions,
  type VerificationSummary,
  type ViewerSource,
  type ViewerState,
} from '../_domain/config.ts'

export interface ScapeViewerHandle {
  load(source: ViewerSource): Promise<VerificationSummary>
  setScene(nameOrIndex: string | number): void
  play(): void
  pause(): void
  getState(): ViewerState
  onStateChange(listener: (state: ViewerState) => void): () => void
  destroy(): void
}

type OutboundControlMessage =
  | { readonly type: 'xpscapes:scene'; readonly scene: string }
  | { readonly type: 'xpscapes:play' }
  | { readonly type: 'xpscapes:pause' }

function createFilePayload(
  bytes: Uint8Array<ArrayBuffer> | string,
  name: string,
  type: string,
): File | Uint8Array | string {
  if (typeof File === 'function') {
    return new File([bytes], name, { type })
  }
  return bytes
}

function badgeDescriptor(state: ViewerState): { label: string; dotColor: string; isAlert: boolean } {
  switch (state.phase) {
    case 'idle':
      return { label: 'Ready', dotColor: '#6f7280', isAlert: false }
    case 'loading':
      return { label: 'Loading…', dotColor: '#a8aab6', isAlert: false }
    case 'verifying':
      return { label: 'Verifying…', dotColor: '#a8aab6', isAlert: false }
    case 'ready':
    case 'playing': {
      const trust = state.verification?.trustSource
      if (trust === 'user-trust') return { label: 'Verified', dotColor: '#c1ff00', isAlert: false }
      if (trust === 'node-preview') return { label: 'Signed & verified', dotColor: '#c1ff00', isAlert: false }
      return { label: 'Archive verified', dotColor: '#a8aab6', isAlert: false }
    }
    case 'tampered':
      return { label: 'Verification failed', dotColor: '#ff6b6b', isAlert: true }
    case 'error':
      return { label: 'Unavailable', dotColor: '#ff6b6b', isAlert: true }
  }
}

function resolveSceneTarget(input: string | number, scenes: readonly string[]): string {
  const valid = validateSceneInput(input)
  if (typeof valid === 'number') {
    if (scenes.length > 0) {
      const found = scenes[valid]
      if (!found) {
        throw RangeError(`Scene index ${valid} is out of range (0..${scenes.length - 1}).`)
      }
      return found
    }
    return String(valid)
  }
  return valid
}

/**
 * Mounts a cryptographically verified, sandboxed XP Scapes viewer inside `container`.
 *
 * Security invariants:
 * - Creates an `<iframe>` with strictly `sandbox="allow-scripts"` (never `allow-same-origin`).
 * - Verifies `.scape` archives and signatures BEFORE transferring bytes to the iframe.
 * - Never mounts or delivers tampered `.scape` bytes to the iframe.
 * - Validates the `xpscapes:ready` handshake (`event.source === iframe.contentWindow`, `event.origin === 'null'`,
 *   and transferred `MessagePort`) before sending `{ type: 'xpscapes:open', ... }`.
 * - `destroy()` aborts in-flight fetches, clears timers, closes ports, removes all `window` listeners, and
 *   detaches created DOM nodes with zero leaks.
 */
export function mountScapeViewer(container: HTMLElement, options: MountViewerOptions = {}): ScapeViewerHandle {
  const config = validateMountOptions(options)
  const doc = container.ownerDocument ?? globalThis.document
  const win = doc.defaultView ?? globalThis.window

  const wrapper = doc.createElement('div')
  wrapper.setAttribute('data-xpscapes-viewer', 'true')
  wrapper.style.position = 'relative'
  wrapper.style.width = '100%'
  wrapper.style.height = '100%'
  wrapper.style.minHeight = '240px'
  wrapper.style.background = '#0c0c10'
  wrapper.style.color = '#e9eaee'
  wrapper.style.overflow = 'hidden'
  wrapper.style.fontFamily = "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif"

  let badgeEl: HTMLElement | undefined
  let badgeDotEl: HTMLElement | undefined
  let badgeTextEl: HTMLElement | undefined
  let noticeEl: HTMLElement | undefined

  if (config.showBadge) {
    badgeEl = doc.createElement('div')
    badgeEl.setAttribute('data-xpscapes-badge', 'true')
    badgeEl.setAttribute('role', 'status')
    badgeEl.style.position = 'absolute'
    badgeEl.style.top = '12px'
    badgeEl.style.right = '12px'
    badgeEl.style.zIndex = '2'
    badgeEl.style.display = 'inline-flex'
    badgeEl.style.alignItems = 'center'
    badgeEl.style.gap = '7px'
    badgeEl.style.padding = '5px 11px'
    badgeEl.style.borderRadius = '999px'
    badgeEl.style.background = 'rgba(12, 12, 16, 0.88)'
    badgeEl.style.border = '1px solid rgba(255, 255, 255, 0.12)'
    badgeEl.style.color = '#e9eaee'
    badgeEl.style.fontSize = '12px'
    badgeEl.style.fontWeight = '500'
    badgeEl.style.lineHeight = '1.2'
    badgeEl.style.letterSpacing = '0.01em'
    badgeEl.style.pointerEvents = 'none'

    badgeDotEl = doc.createElement('span')
    badgeDotEl.setAttribute('aria-hidden', 'true')
    badgeDotEl.style.width = '6px'
    badgeDotEl.style.height = '6px'
    badgeDotEl.style.borderRadius = '50%'
    badgeDotEl.style.flexShrink = '0'

    badgeTextEl = doc.createElement('span')
    badgeEl.append(badgeDotEl, badgeTextEl)
    wrapper.append(badgeEl)
  }

  container.append(wrapper)

  let state: ViewerState = createInitialViewerState()
  const listeners = new Set<(next: ViewerState) => void>()

  let destroyed = false
  let runId = 0
  let fetchAbort: AbortController | undefined
  let activeIframe: HTMLIFrameElement | undefined
  let activePort: MessagePort | undefined
  let handshakeOpened = false
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let messageListener: ((event: MessageEvent) => void) | undefined
  let queuedCommands: OutboundControlMessage[] = []

  function clearNotice() {
    if (noticeEl) {
      noticeEl.remove()
      noticeEl = undefined
    }
  }

  function renderNotice(heading: string, detail: string) {
    clearNotice()
    const card = doc.createElement('div')
    card.setAttribute('data-xpscapes-notice', 'true')
    card.setAttribute('role', 'alert')
    card.style.position = 'absolute'
    card.style.inset = '0'
    card.style.display = 'flex'
    card.style.flexDirection = 'column'
    card.style.alignItems = 'center'
    card.style.justifyContent = 'center'
    card.style.padding = '24px'
    card.style.textAlign = 'center'
    card.style.background = '#0c0c10'
    card.style.color = '#e9eaee'
    card.style.gap = '8px'

    const titleEl = doc.createElement('p')
    titleEl.textContent = heading
    titleEl.style.margin = '0'
    titleEl.style.fontSize = '15px'
    titleEl.style.fontWeight = '600'
    titleEl.style.color = '#ffffff'

    const bodyEl = doc.createElement('p')
    bodyEl.textContent = detail
    bodyEl.style.margin = '0'
    bodyEl.style.maxWidth = '420px'
    bodyEl.style.fontSize = '13px'
    bodyEl.style.lineHeight = '1.5'
    bodyEl.style.color = '#a8aab6'

    card.append(titleEl, bodyEl)
    wrapper.append(card)
    noticeEl = card
  }

  function updateBadge() {
    if (!badgeEl || !badgeDotEl || !badgeTextEl) return
    const desc = badgeDescriptor(state)
    badgeEl.setAttribute('role', desc.isAlert ? 'alert' : 'status')
    badgeDotEl.style.background = desc.dotColor
    badgeTextEl.textContent = desc.label
  }

  function setState(next: ViewerState) {
    state = next
    updateBadge()
    for (const listener of listeners) {
      listener(state)
    }
  }

  function teardownSession() {
    if (fetchAbort) {
      fetchAbort.abort()
      fetchAbort = undefined
    }
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    if (messageListener && win) {
      win.removeEventListener('message', messageListener)
      messageListener = undefined
    }
    if (activePort) {
      try {
        activePort.close()
      } catch {
        // Ignore port close errors on already-closed channels.
      }
      activePort = undefined
    }
    if (activeIframe) {
      activeIframe.remove()
      activeIframe = undefined
    }
    handshakeOpened = false
    queuedCommands = []
  }

  function postControl(message: OutboundControlMessage) {
    if (destroyed) return
    if (activePort && handshakeOpened) {
      try {
        activePort.postMessage(message)
      } catch {
        // Single-use legacy handoff ports close after xpscapes:opened.
      }
      return
    }
    queuedCommands.push(message)
  }

  function flushQueuedCommands() {
    if (!activePort || !handshakeOpened || queuedCommands.length === 0) return
    const pending = queuedCommands
    queuedCommands = []
    for (const cmd of pending) {
      try {
        activePort.postMessage(cmd)
      } catch {
        break
      }
    }
  }

  updateBadge()

  async function load(source: ViewerSource): Promise<VerificationSummary> {
    if (destroyed) {
      const reason = 'The viewer has been destroyed.'
      return { verified: false, trustSource: 'unverified', scenes: [], reason }
    }

    const currentRun = ++runId
    teardownSession()
    clearNotice()

    const abort = new AbortController()
    fetchAbort = abort
    setState({ phase: 'loading', playing: false })

    const result = await loadVerifiedScape(source, {
      fetch: config.fetch,
      signal: abort.signal,
      timeoutMs: config.timeoutMs,
      now: config.now,
      onPhase: (nextPhase) => {
        if (destroyed || currentRun !== runId) return
        if (state.phase !== nextPhase) {
          setState({ phase: nextPhase, playing: false })
        }
      },
    })

    if (destroyed || currentRun !== runId) {
      return result.summary
    }
    fetchAbort = undefined

    if (!result.ok) {
      // Never mount or pass unverified/tampered bytes to an iframe.
      setState({
        phase: result.phase,
        verification: result.summary,
        playing: false,
        error: result.reason,
      })
      renderNotice(
        result.phase === 'tampered' ? 'This Scape failed cryptographic verification.' : 'Could not load this Scape.',
        result.reason,
      )
      return result.summary
    }

    let initialScene: string | undefined
    if (config.scene !== undefined) {
      try {
        initialScene = resolveSceneTarget(config.scene, result.summary.scenes)
      } catch {
        initialScene = result.summary.scenes[0]
      }
    } else {
      initialScene = result.summary.scenes[0]
    }

    setState({
      phase: 'ready',
      verification: result.summary,
      ...(initialScene !== undefined ? { activeScene: initialScene } : {}),
      playing: false,
    })

    // Create strictly sandboxed opaque-origin iframe (`allow-scripts` only, zero `allow-same-origin`).
    const iframe = doc.createElement('iframe')
    iframe.setAttribute('sandbox', config.sandbox)
    iframe.setAttribute('referrerpolicy', 'no-referrer')
    iframe.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'")
    iframe.title = result.summary.title ? `${result.summary.title} — ${config.title}` : config.title
    iframe.style.width = '100%'
    iframe.style.height = '100%'
    iframe.style.border = '0'
    iframe.style.display = 'block'
    iframe.style.background = '#0c0c10'
    iframe.style.visibility = 'hidden'
    activeIframe = iframe

    handshakeTimer = setTimeout(() => {
      if (destroyed || currentRun !== runId || handshakeOpened) return
      teardownSession()
      const reason = 'The sandboxed viewer frame timed out before completing its handshake.'
      setState({
        phase: 'error',
        verification: result.summary,
        ...(state.activeScene !== undefined ? { activeScene: state.activeScene } : {}),
        playing: false,
        error: reason,
      })
      renderNotice('Could not open the viewer.', reason)
    }, config.timeoutMs)

    const onReadyMessage = (event: MessageEvent) => {
      if (destroyed || currentRun !== runId) return
      const payload = event.data as { type?: unknown } | null | undefined
      if (
        event.source !== iframe.contentWindow ||
        event.origin !== 'null' ||
        payload?.type !== 'xpscapes:ready' ||
        !event.ports?.[0]
      ) {
        return
      }
      if (win && messageListener) {
        win.removeEventListener('message', messageListener)
        messageListener = undefined
      }
      const port = event.ports[0]
      activePort = port

      port.addEventListener('message', (reply: MessageEvent) => {
        if (destroyed || currentRun !== runId) return
        const msg = reply.data as {
          type?: unknown
          message?: unknown
          playing?: unknown
          scene?: unknown
        } | null
        if (!msg || typeof msg !== 'object') return

        if (msg.type === 'xpscapes:opened') {
          if (handshakeTimer !== undefined) {
            clearTimeout(handshakeTimer)
            handshakeTimer = undefined
          }
          handshakeOpened = true
          iframe.style.visibility = 'visible'
          const nowPlaying = config.autoplay || state.playing
          setState({
            ...state,
            phase: nowPlaying ? 'playing' : 'ready',
            playing: nowPlaying,
          })
          flushQueuedCommands()
          return
        }

        if (msg.type === 'xpscapes:state') {
          const nextPlaying = typeof msg.playing === 'boolean' ? msg.playing : state.playing
          const nextScene =
            typeof msg.scene === 'string' && msg.scene.length > 0
              ? sanitizeDisplayText(msg.scene, 128)
              : state.activeScene
          setState({
            ...state,
            phase: nextPlaying ? 'playing' : 'ready',
            playing: nextPlaying,
            ...(nextScene !== undefined ? { activeScene: nextScene } : {}),
          })
          return
        }

        if (msg.type === 'xpscapes:error') {
          if (handshakeTimer !== undefined) {
            clearTimeout(handshakeTimer)
            handshakeTimer = undefined
          }
          const reason =
            typeof msg.message === 'string' && msg.message.trim()
              ? sanitizeDisplayText(msg.message, 512)
              : 'The sandboxed viewer could not open this Scape.'
          setState({
            ...state,
            phase: 'error',
            playing: false,
            error: reason,
          })
          renderNotice('Could not open this Scape.', reason)
        }
      })

      if (typeof port.start === 'function') {
        port.start()
      }

      const fileName = `${(result.summary.title ?? 'scape').toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'scape'}.scape`
      const file = createFilePayload(result.bytes, fileName, 'application/octet-stream')
      const proof =
        result.proofJson !== undefined
          ? createFilePayload(result.proofJson, 'release.proof.json', 'application/json')
          : undefined
      const trust =
        result.trustJson !== undefined
          ? createFilePayload(result.trustJson, 'release.trust.json', 'application/json')
          : undefined
      const later = result.laterJsons?.map((text, index) =>
        createFilePayload(text, `later-${index}.proof.json`, 'application/json'),
      )

      const openMessage: Record<string, unknown> = {
        type: 'xpscapes:open',
        file,
        pin: result.summary.manifest,
      }
      if (proof !== undefined && trust !== undefined) {
        openMessage.proof = proof
        openMessage.trust = trust
        if (later && later.length > 0) openMessage.later = later
      }
      if (state.activeScene !== undefined) {
        openMessage.scene = state.activeScene
      }
      if (config.autoplay) {
        openMessage.autoplay = true
      }

      try {
        port.postMessage(openMessage)
      } catch {
        if (handshakeTimer !== undefined) {
          clearTimeout(handshakeTimer)
          handshakeTimer = undefined
        }
        const reason = 'Could not transfer verified bytes to the sandboxed viewer.'
        setState({
          ...state,
          phase: 'error',
          playing: false,
          error: reason,
        })
        renderNotice('Could not open this Scape.', reason)
      }
    }

    messageListener = onReadyMessage
    win?.addEventListener('message', onReadyMessage)

    wrapper.append(iframe)
    iframe.src = config.viewerUrl

    return result.summary
  }

  function setScene(nameOrIndex: string | number) {
    if (destroyed) return
    const scenes = state.verification?.scenes ?? []
    const resolved = resolveSceneTarget(nameOrIndex, scenes)
    setState({ ...state, activeScene: resolved })
    postControl({ type: 'xpscapes:scene', scene: resolved })
  }

  function play() {
    if (destroyed) return
    if (state.phase === 'tampered' || state.phase === 'error') return
    const nextPhase = state.phase === 'ready' || state.phase === 'playing' ? 'playing' : state.phase
    setState({ ...state, phase: nextPhase, playing: true })
    postControl({ type: 'xpscapes:play' })
  }

  function pause() {
    if (destroyed) return
    const nextPhase = state.phase === 'playing' ? 'ready' : state.phase
    setState({ ...state, phase: nextPhase, playing: false })
    postControl({ type: 'xpscapes:pause' })
  }

  function getState(): ViewerState {
    return state
  }

  function onStateChange(listener: (next: ViewerState) => void): () => void {
    if (destroyed) return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    runId++
    teardownSession()
    clearNotice()
    listeners.clear()
    wrapper.remove()
  }

  if (config.source !== undefined) {
    void load(config.source)
  }

  return {
    load,
    setScene,
    play,
    pause,
    getState,
    onStateChange,
    destroy,
  }
}
