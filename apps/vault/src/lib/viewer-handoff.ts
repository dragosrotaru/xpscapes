/**
 * Opaque-origin single-use MessageChannel bridge injected into `/viewer.html`.
 *
 * Security invariants (matching `apps/site/tools/handoff.js`):
 * - Runs only inside a sandboxed opaque-origin iframe (`window.origin === 'null'`)
 *   loaded over `http:` or `https:` with a distinct parent window.
 * - Transfers `port2` only to `window.parent` at `location.origin` (never `'*'`).
 * - Accepts at most one `{ type: 'xpscapes:open', file, proof?, trust?, later?, pin? }`
 *   message (`{ once: true }`), validates all `File` values, populates the trusted
 *   viewer's inputs via `DataTransfer`, dispatches `change`, observes completion or
 *   error, reports back, and closes `port1`.
 * - Standalone tab opens (`window.parent === window`) and manual file selection in the
 *   Play tab remain completely unaffected.
 */
export const VIEWER_HANDOFF_MARKER = '/* xpscapes:vault-handoff */'

export const VIEWER_HANDOFF_SCRIPT = `${VIEWER_HANDOFF_MARKER}
;(() => {
  if (window.parent === window || window.origin !== 'null' || !['http:', 'https:'].includes(location.protocol)) return

  const file = document.getElementById('file')
  const notice = document.getElementById('notice')
  if (!file || !notice) return

  const { port1, port2 } = new MessageChannel()
  let done = false
  const observer = new MutationObserver(() => {
    if (!file.isConnected) finish('xpscapes:opened')
    else if (!file.disabled && notice.textContent) finish('xpscapes:error', notice.textContent)
  })
  function finish(type, message) {
    if (done) return
    done = true
    observer.disconnect()
    port1.postMessage(message ? { type, message } : { type })
    port1.close()
  }
  function select(id, item) {
    const field = document.getElementById(id)
    if (!field) {
      if (item == null || (Array.isArray(item) && item.length === 0)) return
      throw Error('Missing viewer input.')
    }
    const transfer = new DataTransfer()
    if (Array.isArray(item)) {
      for (const entry of item) transfer.items.add(entry)
    } else if (item != null) transfer.items.add(item)
    field.files = transfer.files
    if (field.files.length !== transfer.files.length) throw Error('Incomplete file selection.')
  }
  function receive({ data }) {
    if (file.disabled || !file.isConnected) return finish('xpscapes:error')
    try {
      if (
        data?.type !== 'xpscapes:open' ||
        !(data.file instanceof File) ||
        (data.proof != null && !(data.proof instanceof File)) ||
        (data.trust != null && !(data.trust instanceof File)) ||
        (data.later != null &&
          (!Array.isArray(data.later) ||
            data.later.length > 1024 ||
            data.later.some((entry) => !(entry instanceof File)) ||
            (data.later.length && (!data.trust || !data.proof)))) ||
        (data.pin != null && typeof data.pin !== 'string')
      )
        throw Error('Invalid file selection.')
      select('trust', data.trust)
      select('proof', data.proof)
      select('later', data.later)
      const verification = document.querySelector('.verification')
      if (verification) verification.open = Boolean(data.trust || data.proof)
      const pinField = document.getElementById('pin')
      if (pinField) pinField.value = data.pin ?? ''
      select('file', data.file)
      observer.observe(document.body, { subtree: true, childList: true })
      file.dispatchEvent(new Event('change'))
    } catch {
      notice.textContent = 'Choose your files again in the viewer.'
      finish('xpscapes:error', notice.textContent)
    }
  }
  port1.addEventListener('message', receive, { once: true })
  port1.start()
  window.parent.postMessage({ type: 'xpscapes:ready' }, location.origin, [port2])
})()
`

/**
 * Injects the single-use opaque-origin handoff script directly before `</body></html>`.
 * Idempotent when the marker is already present (for staged daemon builds served by `app.ts`).
 */
export function injectViewerHandoff(html: string): string {
  if (html.includes(VIEWER_HANDOFF_MARKER)) {
    return html
  }
  const trimmed = html.trimEnd()
  if (!trimmed.endsWith('</body></html>')) {
    throw new Error('Unexpected viewer markup: expected closing </body></html>.')
  }
  if (/<\/script/i.test(VIEWER_HANDOFF_SCRIPT)) {
    throw new Error('Viewer handoff script cannot contain a closing script tag.')
  }
  const trailing = html.slice(trimmed.length)
  return (
    trimmed.slice(0, -'</body></html>'.length) + `<script>${VIEWER_HANDOFF_SCRIPT}</script></body></html>` + trailing
  )
}
