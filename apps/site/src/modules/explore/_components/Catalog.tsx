'use client'

import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/app/Icons'
import { Player, type Selection } from '@/modules/player/_components/Player'
import type { Release, ListedPart } from '../_services/catalog'
import { Drafts } from './Drafts'
import { loadDraft, stillStored, storageMessage } from '../_repo/drafts'
import { retainSaved, type DraftInfo } from '../_domain/drafts'
import { Create } from './Create'
import type { Draft, Inspection } from '../_services/inspect'
import Explorer from './Explorer'
import { Recovery } from './Recovery'
import type { Recovered } from '../_services/recovery'
import { useInspection } from './useInspection'
import { Workspace } from './Workspace'
import styles from './Explorer.module.css'
import s from './Inspect.module.css'

type LocalOrNode = Selection & { created?: boolean; restored?: string; listing?: Release; part?: ListedPart }
type Start = LocalOrNode | { saved: DraftInfo } | 'iris' | { draft: Draft } | { recovered: Recovered }
type Session = { key: number; start: LocalOrNode; original: Inspection }

export function Catalog() {
  const [player, play] = useState<Selection & { listing?: Release }>()
  const [session, setSession] = useState<Session>()
  const [creating, setCreating] = useState(false)
  const [showDrafts, setShowDrafts] = useState(false)
  const [showRecovery, setShowRecovery] = useState(false)
  const [work, mark] = useState<string>()
  const [saved, remember] = useState(() => new Set<string>())
  const [revision, refresh] = useState(0)
  const edits = useRef(0)
  const dirty = !!work && !saved.has(work)

  useEffect(() => {
    const syncHash = () => {
      if (window.location.hash === '#recover') setShowRecovery(true)
    }
    syncHash()
    window.addEventListener('hashchange', syncHash)
    return () => window.removeEventListener('hashchange', syncHash)
  }, [])

  function changed(modified: boolean, id?: string) {
    edits.current++
    mark(modified ? (id ?? 'uncommitted') : undefined)
  }
  function savedVersion(id: string) {
    remember((previous) => new Set(previous).add(id))
    refresh((n) => n + 1)
  }
  function removedVersion(id: string) {
    if (work === id) edits.current++
    remember((previous) => {
      const next = new Set(previous)
      next.delete(id)
      return next
    })
  }

  const [replace, ask] = useState<Start>()
  const [loading, sample] = useState(false)
  const [message, warn] = useState('')
  const selection = useRef(0)
  const openingRecovery = useRef(false)
  const playFileInput = useRef<HTMLInputElement>(null)
  const inspectFileInput = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const { start, error, pending, clear } = useInspection()
  const playback = useInspection()

  function focus() {
    requestAnimationFrame(() => panel.current?.focus())
  }
  function cancel() {
    selection.current++
    openingRecovery.current = false
    sample(false)
    clear()
    warn('')
    ask(undefined)
  }

  async function playIrisNow() {
    cancel()
    const current = selection.current
    sample(true)
    try {
      const { archive, iris } = await import('../../docs/_domain/iris')
      const { data, id } = await archive(iris())
      if (current !== selection.current) return
      play({ file: new File([data], 'iris.scape', { type: 'application/octet-stream' }), pin: id })
    } catch {
      if (current === selection.current)
        warn('Cannot load Iris. Check that this page is open over HTTPS or on localhost.')
    } finally {
      if (current === selection.current) sample(false)
    }
  }

  async function read(request: Start) {
    cancel()
    const current = selection.current
    const before = edits.current
    async function opened(source: LocalOrNode, original: Inspection) {
      if (current !== selection.current) return
      if (work && saved.has(work)) {
        sample(true)
        const kept = await stillStored(work)
        if (current !== selection.current) return
        sample(false)
        if (!kept) removedVersion(work)
      }
      if (edits.current !== before) {
        ask(request)
        focus()
        return
      }
      setCreating(false)
      if (source.restored) savedVersion(original.id)
      setSession({ key: current, start: source, original })
      changed(!!source.created || !!source.restored, original.id)
      requestAnimationFrame(() =>
        panel.current?.querySelector<HTMLElement>('[data-workspace]')?.scrollIntoView({ block: 'start' }),
      )
    }
    if (typeof request !== 'string' && 'draft' in request) {
      start({ op: 'create', draft: request.draft }, (original) =>
        opened({ file: original.file, pin: original.id, created: true }, original),
      )
      return
    }
    if (typeof request !== 'string' && 'recovered' in request) {
      openingRecovery.current = true
      try {
        await opened(request.recovered.source, request.recovered.original)
      } finally {
        if (current === selection.current) openingRecovery.current = false
      }
      return
    }
    let source: LocalOrNode
    if (typeof request !== 'string' && 'saved' in request) {
      sample(true)
      try {
        source = await loadDraft(request.saved)
      } catch (cause) {
        if (current === selection.current) warn(storageMessage(cause))
        return
      } finally {
        if (current === selection.current) sample(false)
      }
    } else if (request === 'iris') {
      sample(true)
      try {
        const { archive, iris } = await import('../../docs/_domain/iris')
        const { data, id } = await archive(iris())
        source = { file: new File([data], 'iris.scape', { type: 'application/octet-stream' }), pin: id }
      } catch {
        if (current === selection.current)
          warn('Cannot load Iris. Check that this page is open over HTTPS or on localhost.')
        return
      } finally {
        if (current === selection.current) sample(false)
      }
    } else source = request
    if (current !== selection.current) return
    start({ op: 'open', source: { file: source.file, pin: source.pin }, part: source.part }, (original) =>
      opened(source, original),
    )
  }

  function requestFile(source: Start) {
    cancel()
    if (dirty) ask(source)
    else void read(source)
    focus()
  }

  const busy = pending || loading

  return (
    <>
      <div className={s.panel} ref={panel} tabIndex={-1}>
        <input
          hidden
          ref={playFileInput}
          type="file"
          aria-label="Open a local Scape file"
          accept=".scape"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) play({ file })
          }}
        />
        <input
          hidden
          ref={inspectFileInput}
          type="file"
          aria-label="Inspect a local Scape file"
          accept=".scape"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) requestFile({ file })
          }}
        />

        <div className={styles.localBar} role="region" aria-label="Local Scape actions">
          <button type="button" className={styles.localPillPrimary} onClick={() => playFileInput.current?.click()}>
            <Icon name="folder" size={15} />
            Open local .scape file
          </button>
          <button type="button" className={styles.localPill} onClick={() => void playIrisNow()}>
            <Icon name="mix" size={15} />
            Try Iris demo
          </button>
          <button
            type="button"
            className={styles.localPill}
            aria-expanded={creating}
            onClick={() => {
              cancel()
              setCreating((open) => !open)
            }}
          >
            <Icon name="enter" size={14} />
            Create new Scape
          </button>
          <button type="button" className={styles.localTextBtn} onClick={() => inspectFileInput.current?.click()}>
            Inspect local file
          </button>
          <button
            type="button"
            className={styles.localTextBtn}
            aria-expanded={showDrafts}
            onClick={() => setShowDrafts((open) => !open)}
          >
            Saved drafts
          </button>
        </div>

        {showDrafts && (
          <div className={styles.localDrawer}>
            <Drafts
              embedded
              open={(info) => requestFile({ saved: info })}
              revision={revision}
              onRemove={removedVersion}
              onList={(rows) => remember((known) => retainSaved(known, rows))}
            />
          </div>
        )}

        {creating && (
          <div className={styles.localDrawer}>
            <Create
              submit={(draft) => requestFile({ draft })}
              close={() => {
                cancel()
                setCreating(false)
              }}
              busy={!!busy || !!replace}
            />
          </div>
        )}

        {busy && (
          <div className={styles.localStatus} role="status">
            <span>Reading local Scape…</span>
            <button type="button" className={styles.secondaryBtn} onClick={cancel}>
              Cancel
            </button>
          </div>
        )}

        {(error || message) && (
          <p className={styles.error} role="alert">
            {error || message}
          </p>
        )}

        {replace && (
          <div className={s.notice} role="alert">
            {typeof replace !== 'string' && 'recovered' in replace && (
              <p>
                Recovered release <code>{replace.recovered.source.listing.id}</code>
              </p>
            )}
            <p>Opening another Scape closes this copy. Keep your changes and save or download this version first.</p>
            <div className={s.actions}>
              <button onClick={cancel}>Keep editing</button>
              <button onClick={() => void read(replace)}>Open another Scape</button>
            </div>
          </div>
        )}

        {session && (
          <div className={styles.localWorkspaceWrap}>
            <div className={styles.localWorkspaceHead}>
              <span>Local Scape workbench</span>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => {
                  setSession(undefined)
                  mark(undefined)
                }}
              >
                Close workbench
              </button>
            </div>
            <Workspace
              key={session.key}
              original={session.original}
              source={session.start}
              play={play}
              changed={changed}
              saved={savedVersion}
              stored={saved}
            />
          </div>
        )}
      </div>

      <div id="node" className={styles.networkWrap}>
        <Explorer
          showRecovery={showRecovery}
          toggleRecovery={() => setShowRecovery((open) => !open)}
          recovery={
            <Recovery
              embedded
              inspect={(recovered) => requestFile({ recovered })}
              reset={() => {
                if (openingRecovery.current) cancel()
                else
                  ask((previous) =>
                    previous && typeof previous !== 'string' && 'recovered' in previous ? undefined : previous,
                  )
              }}
            />
          }
        />
      </div>

      {player && (
        <Player
          source={player}
          verifier={playback}
          close={() => {
            playback.clear()
            play(undefined)
          }}
        />
      )}
    </>
  )
}
