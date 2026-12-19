/** Minimal DOM element surface needed for standard and WebKit fullscreen toggling. */
export type FullScreenTarget = {
  requestFullscreen?: () => Promise<void> | void
  webkitRequestFullscreen?: () => Promise<void> | void
  readonly ownerDocument?: FullScreenDocument | null
}

/** Minimal DOM document surface needed for standard and WebKit fullscreen queries and exit. */
export type FullScreenDocument = {
  readonly fullscreenElement?: unknown
  readonly webkitFullscreenElement?: unknown
  readonly fullscreenEnabled?: boolean
  readonly webkitFullscreenEnabled?: boolean
  exitFullscreen?: () => Promise<void> | void
  webkitExitFullscreen?: () => Promise<void> | void
}

function resolveDocument(element: FullScreenTarget, doc?: FullScreenDocument): FullScreenDocument | undefined {
  if (doc) return doc
  if (element.ownerDocument) return element.ownerDocument
  return typeof document === 'undefined' ? undefined : document
}

/** True when the browser and document policy allow entering fullscreen on `element`. */
export function canFullScreen(element: FullScreenTarget, doc?: FullScreenDocument): boolean {
  const targetDoc = resolveDocument(element, doc)
  if (!targetDoc) return false
  if (targetDoc.fullscreenEnabled === false) return false
  if (typeof element.requestFullscreen === 'function') return true
  return typeof element.webkitRequestFullscreen === 'function' && targetDoc.webkitFullscreenEnabled !== false
}

/** True when `element` is currently the active fullscreen element in its document. */
export function isFullScreen(element: FullScreenTarget, doc?: FullScreenDocument): boolean {
  const targetDoc = resolveDocument(element, doc)
  if (!targetDoc) return false
  const active = targetDoc.fullscreenElement ?? targetDoc.webkitFullscreenElement ?? null
  return active !== null && active === element
}

/**
 * Enters fullscreen on `element`, or exits fullscreen if `element` is already fullscreen.
 * Supports both the standard Fullscreen API and Safari's `webkit` prefixes, and catches rejected
 * promises or synchronous throws so callers never see unhandled rejections.
 */
export async function toggleFullScreen(element: FullScreenTarget, doc?: FullScreenDocument): Promise<boolean> {
  const targetDoc = resolveDocument(element, doc)
  if (!targetDoc) return false
  try {
    if (isFullScreen(element, targetDoc)) {
      if (targetDoc.fullscreenElement === element && typeof targetDoc.exitFullscreen === 'function') {
        await targetDoc.exitFullscreen()
        return true
      }
      if (targetDoc.webkitFullscreenElement === element && typeof targetDoc.webkitExitFullscreen === 'function') {
        await targetDoc.webkitExitFullscreen()
        return true
      }
      if (typeof targetDoc.exitFullscreen === 'function') {
        await targetDoc.exitFullscreen()
        return true
      }
      if (typeof targetDoc.webkitExitFullscreen === 'function') {
        await targetDoc.webkitExitFullscreen()
        return true
      }
      return false
    }
    if (!canFullScreen(element, targetDoc)) return false
    if (typeof element.requestFullscreen === 'function') {
      await element.requestFullscreen()
      return true
    }
    if (typeof element.webkitRequestFullscreen === 'function') {
      await element.webkitRequestFullscreen()
      return true
    }
    return false
  } catch {
    return false
  }
}
