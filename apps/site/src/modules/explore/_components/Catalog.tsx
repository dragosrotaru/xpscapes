'use client'
import { useRef, useState } from 'react'
import { Icon } from '@/app/Icons'
import { Player, type Selection } from '@/modules/player/_components/Player'
import type { Release, ListedPart } from '../_services/catalog'
import type { Inspection } from '../_services/inspect'
import Explorer from './Explorer'
import { useInspection } from './useInspection'
import { Workspace } from './Workspace'
import s from './Inspect.module.css'

type LocalOrNode = Selection & { listing?: Release; part?: ListedPart }
type Start = LocalOrNode | 'iris'
type Session = { key: number; start: LocalOrNode; original: Inspection }

export function Catalog() {
  const [player, play] = useState<Selection>()
  const [session, setSession] = useState<Session>()
  const [dirty, changed] = useState(false)
  const [replace, ask] = useState<Start>()
  const [loading, sample] = useState(false)
  const [message, warn] = useState('')
  const selection = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const { start, error, pending, clear } = useInspection()
  function focus() {
    requestAnimationFrame(() => panel.current?.focus())
  }
  function cancel() {
    selection.current++
    sample(false)
    clear()
    warn('')
    ask(undefined)
  }
  async function read(request: Start) {
    cancel()
    const current = selection.current
    let source: LocalOrNode
    if (request === 'iris') {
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
    start({ op: 'open', source: { file: source.file, pin: source.pin }, part: source.part }, (original) => {
      setSession({ key: current, start: source, original })
      changed(false)
      requestAnimationFrame(() =>
        panel.current?.querySelector<HTMLElement>('[data-workspace]')?.scrollIntoView({ block: 'start' }),
      )
    })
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
        <div className={s.actions}>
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
          <button type="button" className="button green" onClick={() => input.current?.click()}>
            <Icon name="folder" />
            Open a file
          </button>
          <button type="button" className="button glass" onClick={() => requestFile('iris')}>
            Try Iris <Icon name="mix" />
          </button>
          <a href="#node" className={s.nodeLink}>
            Connect to a node <Icon name="down" size={16} />
          </a>
        </div>
        <p className={s.hint}>
          Open a .scape file or try Jane’s example, Iris. Your files stay in this tab. Download your copy before you
          close it.
        </p>
        {busy && (
          <div className={s.actions}>
            <span role="status">Reading files…</span>
            <button onClick={cancel}>Cancel</button>
          </div>
        )}
        {(error || message) && <p role="alert">{error || message}</p>}
        {replace && (
          <div className={s.notice} role="alert">
            <p>Opening another Scape will close your edited copy. Download it first if you want to keep it.</p>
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
          />
        )}
      </div>
      <h2 className={s.heading} id="node">
        Explore a node.
      </h2>
      <p className={s.intro}>
        A node is a server where people share Scapes. Enter its address to see the projects it hosts. You can play a
        release or inspect its files here.
      </p>
      <Explorer
        open={(file, proof, pin) => play({ file, proof, pin })}
        inspect={(file, proof, pin, listing, part) => requestFile({ file, proof, pin, listing, part })}
      />
      {player && <Player source={player} close={() => play(undefined)} />}
    </>
  )
}
