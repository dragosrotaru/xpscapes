// This page has an opaque origin. Only the parent at the site's own URL origin gets the port.
// The port accepts one file selection. The trusted viewer handles all verification and playback.
;(() => {
  if (window.parent === window || window.origin !== 'null' || !['http:', 'https:'].includes(location.protocol)) return

  const { port1, port2 } = new MessageChannel()
  const file = document.getElementById('file')
  const notice = document.getElementById('notice')
  const observer = new MutationObserver(() => {
    if (!file.isConnected) finish('xpscapes:opened')
    else if (!file.disabled && notice.textContent) finish('xpscapes:error')
  })
  function finish(type) {
    observer.disconnect()
    port1.postMessage({ type })
    port1.close()
  }
  function select(id, item) {
    const transfer = new DataTransfer()
    if (Array.isArray(item)) {
      for (const entry of item) transfer.items.add(entry)
    } else if (item != null) transfer.items.add(item)
    const field = document.getElementById(id)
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
      document.querySelector('.verification').open = Boolean(data.trust || data.proof)
      document.getElementById('pin').value = data.pin ?? ''
      select('file', data.file)
      observer.observe(document.body, { subtree: true, childList: true })
      file.dispatchEvent(new Event('change'))
    } catch {
      notice.textContent = 'Choose your files again in the viewer.'
      finish('xpscapes:error')
    }
  }
  port1.addEventListener('message', receive, { once: true })
  port1.start()
  window.parent.postMessage({ type: 'xpscapes:ready' }, location.origin, [port2])
})()
