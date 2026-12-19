// A browser timer is a hint to recheck the clock. Use current() again at the
// point of action, including after asynchronous preparation of a download.
type PageClock = {
  window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'setTimeout' | 'clearTimeout'>
  document: Pick<Document, 'addEventListener' | 'removeEventListener'>
  now: () => number
}

export function watchDeadline(
  deadline: number | null,
  expired: () => void,
  page: PageClock = { window, document, now: Date.now },
) {
  let timer: number | undefined
  let closed = false

  function close() {
    if (closed) return
    closed = true
    if (timer !== undefined) page.window.clearTimeout(timer)
    page.window.removeEventListener('focus', refresh)
    page.window.removeEventListener('pageshow', refresh)
    page.document.removeEventListener('visibilitychange', refresh)
  }

  function current() {
    if (closed) return false
    if (deadline === null || (Number.isFinite(deadline) && page.now() < deadline)) return true
    close()
    expired()
    return false
  }

  function refresh() {
    if (!current() || deadline === null) return
    if (timer !== undefined) page.window.clearTimeout(timer)
    // Browser timers take a signed 32-bit delay. A head can last 30 days.
    const delay = Math.min(86_400_000, Math.max(0, deadline - page.now()))
    timer = page.window.setTimeout(refresh, delay)
  }

  if (deadline !== null) {
    page.window.addEventListener('focus', refresh)
    page.window.addEventListener('pageshow', refresh)
    page.document.addEventListener('visibilitychange', refresh)
    refresh()
  }
  return { current, close }
}
