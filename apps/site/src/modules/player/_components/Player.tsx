'use client'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/app/Icons'
import type { useInspection } from '@/modules/explore/_components/useInspection'
import type { Release } from '@/modules/explore/_services/catalog'

export type Selection = { file: File; proof?: File; pin?: string; trust?: File }
type Source = 'local' | (Selection & { listing?: Release })

// The iframe has an opaque origin. Only its window can offer the one-use port.
// A reload (Open another file) must never resend a previous selection.
function Frame({ source }: { source: Source }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  useEffect(() => {
    const current = frame.current!
    let port: MessagePort | undefined
    const ctrl = new AbortController()
    const timeout = setTimeout(() => {
      setStatus('failed')
      ctrl.abort()
    }, 30000)
    function finish(state: 'ready' | 'failed') {
      clearTimeout(timeout)
      if (!ctrl.signal.aborted) setStatus(state)
      port?.close()
    }
    function ready(event: MessageEvent) {
      if (
        event.source !== current.contentWindow ||
        event.origin !== 'null' ||
        event.data?.type !== 'xpscapes:ready' ||
        !event.ports[0]
      )
        return
      window.removeEventListener('message', ready)
      port = event.ports[0]
      if (source === 'local') return finish('ready')
      try {
        port.addEventListener(
          'message',
          ({ data }) => {
            // The viewer shows any rejection and lets the reader choose again.
            if (data?.type === 'xpscapes:opened' || data?.type === 'xpscapes:error') finish('ready')
          },
          { signal: ctrl.signal },
        )
        port.start()
        port.postMessage({ type: 'xpscapes:open', ...source })
      } catch {
        finish('failed')
      }
    }
    window.addEventListener('message', ready, { signal: ctrl.signal })
    current.src = '/player.html'
    return () => {
      clearTimeout(timeout)
      ctrl.abort()
      port?.close()
    }
  }, [source])
  return (
    <>
      {status !== 'ready' && (
        <p className="frame-status" role="status">
          {status === 'loading' ? 'Opening the player…' : 'Could not open the player. Close this window and try again.'}
        </p>
      )}
      <iframe
        ref={frame}
        style={{ visibility: status === 'ready' ? 'visible' : 'hidden' }}
        title="Scape player"
        referrerPolicy="no-referrer"
        sandbox="allow-scripts"
      />
    </>
  )
}

export function Player({
  source,
  close,
  verifier,
}: {
  source: Source
  close: () => void
  verifier?: ReturnType<typeof useInspection>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [selection, select] = useState<Source>(source)
  const [error, setError] = useState('')
  const pending = verifier?.pending
  const failure = verifier?.error
  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  function trust(file: File | undefined) {
    verifier?.clear()
    setError('')
    if (!file || typeof source === 'string') return
    if (file.size > 2 * 1024 * 1024) {
      setError('Choose a trust file of at most 2 MiB.')
      return
    }
    const { proof, listing, pin } = source
    const checked = { file: source.file, pin, proof, trust: file }
    if (!proof || !listing) return select(checked)
    if (!verifier) return setError('Open the catalog again to check this release.')
    verifier.start({ op: 'play', source: { file: source.file, pin }, evidence: { proof, trust: file, listing } }, () =>
      select(checked),
    )
  }
  return (
    <dialog
      ref={dialog}
      className="player"
      aria-label="XP SCAPES player"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <div className="player-top">
        <span className="eyebrow">
          <Icon name="bars" />
          XP SCAPES / Player
        </span>
        <button onClick={close} className="exit">
          Close <Icon name="close" size={18} />
        </button>
      </div>
      {typeof selection === 'object' && selection.proof && !selection.trust ? (
        <section className="trust">
          <p className="eyebrow">Release proof loaded</p>
          <h2>Check the owner.</h2>
          <p>
            Choose your own trusted record of who can sign for this Scape. The player will check the signatures and the
            file before it opens. A stranger can name anyone in a trust file.
          </p>
          <label>
            Trust file (.json)
            <input
              type="file"
              accept=".json"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                trust(file)
              }}
            />
          </label>
          {pending && <p role="status">Checking the selected release…</p>}
          {(error || failure) && <p role="alert">{error || failure}</p>}
          <p>Without a trust file you can check only that the Scape matches the catalog.</p>
          <button
            className="text-link"
            onClick={() => {
              verifier?.clear()
              select({ file: selection.file, pin: selection.pin })
            }}
          >
            Open without checking the owner <Icon name="next" />
          </button>
        </section>
      ) : (
        <Frame source={selection} />
      )}
    </dialog>
  )
}
