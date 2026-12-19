import { describe, expect, it, vi } from 'vitest'
import {
  canFullScreen,
  isFullScreen,
  toggleFullScreen,
  type FullScreenDocument,
  type FullScreenTarget,
} from './fullscreen.ts'

describe('fullscreen helper', () => {
  it('toggles standard fullscreen enter and exit and reports active state', async () => {
    let active: unknown = null
    const doc: FullScreenDocument = {
      get fullscreenElement() {
        return active
      },
      fullscreenEnabled: true,
      exitFullscreen: vi.fn(async () => {
        active = null
      }),
    }
    const element: FullScreenTarget = {
      ownerDocument: doc,
      requestFullscreen: vi.fn(async () => {
        active = element
      }),
    }

    expect(canFullScreen(element)).toBe(true)
    expect(isFullScreen(element)).toBe(false)

    await expect(toggleFullScreen(element)).resolves.toBe(true)
    expect(element.requestFullscreen).toHaveBeenCalledTimes(1)
    expect(isFullScreen(element)).toBe(true)

    await expect(toggleFullScreen(element)).resolves.toBe(true)
    expect(doc.exitFullscreen).toHaveBeenCalledTimes(1)
    expect(isFullScreen(element)).toBe(false)
  })

  it('falls back to Safari webkit fullscreen APIs', async () => {
    let active: unknown = null
    const doc: FullScreenDocument = {
      get webkitFullscreenElement() {
        return active
      },
      webkitFullscreenEnabled: true,
      webkitExitFullscreen: vi.fn(() => {
        active = null
      }),
    }
    const element: FullScreenTarget = {
      webkitRequestFullscreen: vi.fn(() => {
        active = element
      }),
    }

    expect(canFullScreen(element, doc)).toBe(true)
    expect(isFullScreen(element, doc)).toBe(false)

    await expect(toggleFullScreen(element, doc)).resolves.toBe(true)
    expect(element.webkitRequestFullscreen).toHaveBeenCalledTimes(1)
    expect(isFullScreen(element, doc)).toBe(true)

    await expect(toggleFullScreen(element, doc)).resolves.toBe(true)
    expect(doc.webkitExitFullscreen).toHaveBeenCalledTimes(1)
    expect(isFullScreen(element, doc)).toBe(false)
  })

  it('catches rejected promises and synchronous throws safely', async () => {
    const enterDoc: FullScreenDocument = {
      fullscreenElement: null,
      fullscreenEnabled: true,
    }
    const rejectingEnter: FullScreenTarget = {
      requestFullscreen: vi.fn(() => Promise.reject(new Error('not allowed'))),
    }
    await expect(toggleFullScreen(rejectingEnter, enterDoc)).resolves.toBe(false)

    const throwingEnter: FullScreenTarget = {
      requestFullscreen: vi.fn(() => {
        throw new Error('blocked')
      }),
    }
    await expect(toggleFullScreen(throwingEnter, enterDoc)).resolves.toBe(false)

    const activeElement: FullScreenTarget = {
      requestFullscreen: vi.fn(async () => {}),
    }
    const rejectingExitDoc: FullScreenDocument = {
      fullscreenElement: activeElement,
      fullscreenEnabled: true,
      exitFullscreen: vi.fn(() => Promise.reject(new Error('document not active'))),
    }
    await expect(toggleFullScreen(activeElement, rejectingExitDoc)).resolves.toBe(false)
  })

  it('reports canFullScreen false when unsupported or disallowed by policy', async () => {
    const noMethods: FullScreenTarget = {}
    const enabledDoc: FullScreenDocument = { fullscreenEnabled: true, webkitFullscreenEnabled: true }
    expect(canFullScreen(noMethods, enabledDoc)).toBe(false)
    await expect(toggleFullScreen(noMethods, enabledDoc)).resolves.toBe(false)

    const request = vi.fn(async () => {})
    const standardElement: FullScreenTarget = { requestFullscreen: request }
    expect(canFullScreen(standardElement)).toBe(false)
    await expect(toggleFullScreen(standardElement)).resolves.toBe(false)

    const disabledDoc: FullScreenDocument = { fullscreenEnabled: false }
    expect(canFullScreen(standardElement, disabledDoc)).toBe(false)
    await expect(toggleFullScreen(standardElement, disabledDoc)).resolves.toBe(false)
    expect(request).not.toHaveBeenCalled()

    const webkitRequest = vi.fn()
    const webkitElement: FullScreenTarget = { webkitRequestFullscreen: webkitRequest }
    const webkitDisabledDoc: FullScreenDocument = { webkitFullscreenEnabled: false }
    expect(canFullScreen(webkitElement, webkitDisabledDoc)).toBe(false)
    await expect(toggleFullScreen(webkitElement, webkitDisabledDoc)).resolves.toBe(false)
    expect(webkitRequest).not.toHaveBeenCalled()
  })

  it('distinguishes another fullscreen element from the target element', () => {
    const other: FullScreenTarget = {}
    const target: FullScreenTarget = {}
    const doc: FullScreenDocument = { fullscreenElement: other }

    expect(isFullScreen(target, doc)).toBe(false)
    expect(isFullScreen(other, doc)).toBe(true)
  })
})
