'use client'
import { useRef, useState } from 'react'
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
import s from './Inspect.module.css'

type LocalOrNode = Selection & { created?: boolean; restored?: string; listing?: Release; part?: ListedPart }
type Start = LocalOrNode | { saved: DraftInfo } | 'iris' | { draft: Draft } | { recovered: Recovered }
type Session = { key: number; start: LocalOrNode; original: Inspection }

export function Catalog() {
  const [player, play] = useState<Selection & { listing?: Release }>()
  const [session, setSession] = useState<Session>()
  const [creating, form] = useState(false)
  const [work, mark] = useState<string>()
  const [saved, remember] = useState(() => new Set<string>())
  const [revision, refresh] = useState(0)
  const edits = useRef(0)
  const dirty = !!work && !saved.has(work)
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
  const input = useRef<HTMLInputElement>(null)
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
      // A slow file read must not replace an edit made after the visitor chose to open it.
      if (edits.current !== before) {
        ask(request)
        focus()
        return
      }
      form(false)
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
    // Check downloaded files and any selected part locally. Never send local files back to a node.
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
          ref={input}
          type="file"
          aria-label="Choose a Scape"
          accept=".scape"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) requestFile({ file })
          }}
        />
        <div className={s.quickGrid} role="region" aria-label="Quick start actions">
          <a href="#official-nodes" className={`${s.quickCard} ${s.quickCardPrimary}`}>
            <span className={s.quickCardHead}>
              <Icon name="bars" size={18} />
              <strong>Browse Official Network</strong>
            </span>
            <span className={s.quickCardDesc}>Explore live Scapes hosted on Ulysses &amp; Odysseus.</span>
          </a>
          <button type="button" className={s.quickCard} onClick={() => requestFile('iris')}>
            <span className={s.quickCardHead}>
              <Icon name="mix" size={18} />
              <strong>Try Iris (Interactive Demo)</strong>
            </span>
            <span className={s.quickCardDesc}>Open a ready-made musical and visual Scape right away.</span>
          </button>
          <button type="button" className={s.quickCard} onClick={() => input.current?.click()}>
            <span className={s.quickCardHead}>
              <Icon name="folder" size={18} />
              <strong>Open a .scape file</strong>
            </span>
            <span className={s.quickCardDesc}>Play, inspect, or remix a file saved on your computer.</span>
          </button>
          <button
            type="button"
            className={s.quickCard}
            aria-expanded={creating}
            onClick={() => {
              cancel()
              form(!creating)
            }}
          >
            <span className={s.quickCardHead}>
              <Icon name="enter" size={16} />
              <strong>Create a new Scape</strong>
            </span>
            <span className={s.quickCardDesc}>Start fresh with words, sound, or visuals in this tab.</span>
          </button>
        </div>
        <Drafts
          open={(info) => requestFile({ saved: info })}
          revision={revision}
          onRemove={removedVersion}
          onList={(rows) => remember((known) => retainSaved(known, rows))}
        />
        {creating && (
          <Create
            submit={(draft) => requestFile({ draft })}
            close={() => {
              cancel()
              form(false)
            }}
            busy={!!busy || !!replace}
          />
        )}
        {busy && (
          <div className={s.actions}>
            <span role="status">Reading files…</span>
            <button onClick={cancel}>Cancel</button>
          </div>
        )}
        {(error || message) && <p role="alert">{error || message}</p>}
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
          <Workspace
            key={session.key}
            original={session.original}
            source={session.start}
            play={play}
            changed={changed}
            saved={savedVersion}
            stored={saved}
          />
        )}
      </div>
      <div id="node" className={s.networkWrap}>
        <Explorer
          recovery={
            <Recovery
              inspect={(recovered) => requestFile({ recovered })}
              reset={() => {
                // An IndexedDB check may still be deciding whether it is safe to replace the editor.
                if (openingRecovery.current) cancel()
                else
                  ask((previous) =>
                    previous && typeof previous !== 'string' && 'recovered' in previous ? undefined : previous,
                  )
              }}
            />
          }
          open={(file, proof, pin, listing) => play({ file, proof, pin, listing })}
          inspect={(file, proof, pin, listing, part) => requestFile({ file, proof, pin, listing, part })}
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
