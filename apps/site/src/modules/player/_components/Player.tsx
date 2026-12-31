'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { LaterProofs } from '@/modules/explore/_components/LaterProofs'
import { checkLaterProofs } from '@/lib/later-proofs'
import { Icon } from '@/app/Icons'
import type { useInspection } from '@/modules/explore/_components/useInspection'
import type { Release } from '@/modules/explore/_services/catalog'
import styles from './Player.module.css'

export type Selection = { file: File; proof?: File; pin?: string; trust?: File; later?: readonly File[] }
export type PlayerSource = 'local' | (Selection & { listing?: Release })

// The iframe has an opaque origin. Only its window can offer the one-use port.
// A reload (Open another file) must never resend a previous selection.
export function PlayerFrame({ source, className }: { source: PlayerSource; className?: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  useEffect(() => {
    setStatus('loading')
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
        const payload =
          source.proof && source.trust
            ? {
                type: 'xpscapes:open',
                file: source.file,
                pin: source.pin,
                proof: source.proof,
                trust: source.trust,
                later: source.later,
              }
            : { type: 'xpscapes:open', file: source.file, pin: source.pin }
        port.postMessage(payload)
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
        className={className}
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
  source: PlayerSource
  close: () => void
  verifier?: ReturnType<typeof useInspection>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [later, chooseLater] = useState<File[]>([])
  const [record, chooseRecord] = useState<File>()
  const [verifiedSelection, setVerifiedSelection] = useState<PlayerSource>()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [error, setError] = useState('')
  const pending = verifier?.pending
  const failure = verifier?.error

  const activeSource = useMemo<PlayerSource>(() => {
    if (verifiedSelection) return verifiedSelection
    if (typeof source === 'object' && source.proof && !source.trust) {
      return { file: source.file, pin: source.pin }
    }
    return source
  }, [source, verifiedSelection])

  const hasProof = typeof source === 'object' && !!source.proof
  const hasTrust = typeof activeSource === 'object' && !!activeSource.trust

  useEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])

  function check() {
    verifier?.clear()
    setError('')
    if (!record || typeof source === 'string') return
    if (!record.size || record.size > 2 * 1024 * 1024) {
      setError('Choose a nonempty trust file of at most 2 MiB.')
      return
    }
    try {
      checkLaterProofs(later)
      const { proof, listing, pin } = source
      const checked: Selection = { file: source.file, pin, proof, trust: record, later }
      if (!proof || !listing) {
        setVerifiedSelection(checked)
        setDrawerOpen(false)
        return
      }
      if (!verifier) return setError('Open the catalog again to check this release.')
      verifier.start(
        { op: 'play', source: { file: source.file, pin }, evidence: { proof, trust: record, listing, later } },
        () => {
          setVerifiedSelection(checked)
          setDrawerOpen(false)
        },
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Check your later proofs.')
    }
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
        <div className={styles.topActions}>
          {hasProof && (
            <button
              type="button"
              className={styles.verifyToggle}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((open) => !open)}
            >
              {hasTrust && <span className={styles.verifiedDot} aria-hidden="true" />}
              {hasTrust ? 'Signed & verified' : 'Verify with trust file'}
            </button>
          )}
          <button onClick={close} className="exit">
            Close <Icon name="close" size={18} />
          </button>
        </div>
      </div>

      {drawerOpen && typeof source === 'object' && (
        <section className={styles.drawer} aria-label="Optional trust verification">
          <div className={styles.drawerInner}>
            <p>
              This Scape is already verified against its manifest and playing below. Optionally supply your own trust
              file (.json) to verify owner signatures against your local record.
            </p>
            <label>
              Custom trust file (.json)
              <input
                type="file"
                accept=".json"
                onChange={(e) => {
                  verifier?.clear()
                  setError('')
                  chooseRecord(e.target.files?.[0])
                }}
              />
            </label>
            <LaterProofs
              subject="Scape"
              files={later}
              choose={(files) => {
                verifier?.clear()
                setError('')
                chooseLater(files)
              }}
            />
            {pending && <p role="status">Checking the selected release…</p>}
            {(error || failure) && <p role="alert">{error || failure}</p>}
            <div className={styles.drawerActions}>
              <button type="button" className={styles.primaryBtn} onClick={check} disabled={!record || !!pending}>
                Verify and reload
              </button>
              <button type="button" className={styles.secondaryBtn} onClick={() => setDrawerOpen(false)}>
                Close panel
              </button>
            </div>
          </div>
        </section>
      )}

      <PlayerFrame source={activeSource} />
    </dialog>
  )
}
