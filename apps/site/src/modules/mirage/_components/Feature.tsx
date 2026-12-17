'use client'
import { useEffect, useRef, useState } from 'react'
import { Icon, Star } from '@/app/Icons'
import { Player, type Selection } from '@/modules/player/_components/Player'
import { Write, Assist } from '../../author/_components/Author'
import { answer } from '../../author/_domain/score'
import type { Story } from '../../author/_domain/tools'
import { importDraft, linkFor, fromLink } from '../../author/_services/transfer'
import { offlinePage } from '../../author/_services/page'
import { stage, type Session } from '../_services/stage'
import styles from './Feature.module.css'

type Control = Session['controls'][number]
type View = 'Write' | 'Your AI' | 'Mix' | 'Share'
type Draft = { story: Story; index: number; guided: boolean }
const tabs: View[] = ['Write', 'Your AI', 'Mix', 'Share']
function Fader({ control, change }: { control: Control; change: (name: string, value: number) => void }) {
  const amount = Math.round(control.value * 100)
  return (
    <label className={styles.fader}>
      <span>{control.name.split('/').at(-1)}</span>
      <input
        type="range"
        min="0"
        max="100"
        value={amount}
        aria-valuetext={amount + ' percent'}
        onChange={(e) => change(control.name, e.target.valueAsNumber / 100)}
        style={{ '--progress': amount + '%' } as React.CSSProperties}
      />
      <output>{amount}</output>
    </label>
  )
}

export function Feature({
  opening,
  embedded,
  invite,
}: {
  opening: Story
  embedded?: Uint8Array<ArrayBuffer>
  invite: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const render = useRef<ReturnType<typeof stage> | null>(null)
  const [session, connect] = useState<Session>()
  const [playing, setPlaying] = useState(false)
  const [busy, setBusy] = useState(false)
  const [still, freeze] = useState(false)
  const [editing, edit] = useState<View>()
  const [controls, show] = useState<Control[]>([])
  const [player, open] = useState<Selection>()
  const [warning, notify] = useState('')
  const [started, lit] = useState(false)
  const [draft, update] = useState<Draft>({ story: opening, index: 0, guided: invite })
  const { story, index, guided } = draft
  const scene = story.scenes[index]!
  const [memory, remember] = useState('')
  const [undo, saveUndo] = useState<{ draft: Draft; mix: Control[] }>()
  const [copied, copy] = useState(false)
  const [fallback, manual] = useState('')
  const initial = useRef<Control[]>([])
  const resetValues = useRef<Control[]>([])
  const mixer = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const choose = useRef<HTMLInputElement>(null)
  const phrase = useRef<HTMLDivElement>(null)

  function change(name: string, value: number) {
    session?.set(name, value)
    if (session) show([...session.controls])
    const key = name.slice('control/'.length)
    if (name.startsWith('control/'))
      update((prev) => {
        const scenes = prev.story.scenes.with(prev.index, {
          ...prev.story.scenes[prev.index]!,
          [key]: Math.max(0, Math.min(1, value)),
        })
        return { ...prev, story: { ...prev.story, scenes } }
      })
    copy(false)
    manual('')
  }
  const changeRef = useRef(change)
  useEffect(() => {
    changeRef.current = change
  })
  useEffect(() => {
    const controller = new AbortController()
    let piece: Session | undefined
    async function begin() {
      const [api, file] = await Promise.all([
        import('../_services/performance'),
        embedded ? new Response(embedded) : fetch('/mirage.scape', { credentials: 'omit', signal: controller.signal }),
      ])
      if (!file.ok) throw Error('Missing Scape')
      piece = await api.performanceOf(new Uint8Array(await file.arrayBuffer()))
      if (controller.signal.aborted) {
        piece.close()
        return
      }
      initial.current = piece.controls.map((c) => ({ ...c }))
      let shared: ReturnType<typeof fromLink>
      try {
        if (!embedded) shared = fromLink(location.hash)
      } catch {
        notify('This link does not contain a valid story. Playing Mirage.')
      }
      if (shared) {
        piece.direct(shared.story.scenes[0]!)
        update({ ...shared, index: 0 })
      } else if (embedded) piece.direct(opening.scenes[0]!)
      piece.onStep((step) => {
        const bars = phrase.current?.children
        if (!bars) return
        for (let i = 0; i < bars.length; i++) bars[i]?.toggleAttribute('data-beat', i === step % 16)
      })
      resetValues.current = piece.controls.map((c) => ({ ...c }))
      show([...piece.controls])
      connect(piece)
      try {
        render.current = stage(canvas.current!, piece, (name, value) => changeRef.current(name, value))
        lit(true)
      } catch {
        notify('3D is unavailable here. You can still write and play.')
      }
    }
    void begin().catch(() => {
      if (!controller.signal.aborted) notify('Mirage could not load. Reload to try again.')
    })
    return () => {
      controller.abort()
      render.current?.close()
      piece?.close()
    }
  }, [])
  useEffect(() => {
    render.current?.update(still, !!player)
  }, [still, player, controls])
  useEffect(() => {
    if (!editing) return
    heading.current?.focus({ preventScroll: true })
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !player) endEdit()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [editing, player])
  useEffect(() => {
    const previous = document.title
    document.title = story.title + ' · XP Scapes'
    return () => {
      document.title = previous
    }
  }, [story.title])
  function endEdit() {
    edit(undefined)
    requestAnimationFrame(() => mixer.current?.focus({ preventScroll: true }))
  }
  function stop() {
    session?.stop()
    setPlaying(false)
  }
  async function toggle() {
    if (playing) return stop()
    if (!session || busy) return
    setBusy(true)
    try {
      await session.play()
      setPlaying(true)
    } catch {
      notify('Sound could not start. Check audio access and try again.')
    } finally {
      setBusy(false)
    }
  }
  function go(next: Draft) {
    if (!session) return
    session.direct(next.story.scenes[next.index]!)
    resetValues.current = session.controls.map((c) => ({ ...c }))
    show([...session.controls])
    update(next)
    edit(undefined)
    copy(false)
    manual('')
    notify('')
  }
  function apply(next: Story, at: number, mix?: Control[], interactive = false) {
    saveUndo({ draft, mix: controls.map((c) => ({ ...c })) })
    if (mix) for (const c of [...initial.current, ...mix]) session?.set(c.name, c.value)
    go({ story: next, index: at, guided: interactive })
  }
  useEffect(() => {
    if (!session || embedded) return
    const receive = () => {
      try {
        const shared = fromLink(location.hash)
        if (shared) apply(shared.story, 0, [], shared.guided)
      } catch {
        notify('Invalid story link. Kept your current version.')
      }
    }
    window.addEventListener('hashchange', receive)
    return () => window.removeEventListener('hashchange', receive)
  })
  function advance() {
    if (guided && (index === 0 || (index === 1 && memory.trim())) && !playing) void toggle()
    if (guided && index === 1 && memory.trim()) {
      try {
        go({ ...draft, story: answer(story, memory), index: 2 })
      } catch {
        notify('Use a few words on one line.')
      }
    } else if (index === story.scenes.length - 1) edit('Share')
    else go({ ...draft, index: index + 1 })
  }
  function reset() {
    for (const { name, value } of resetValues.current) change(name, value)
  }
  async function load(file: File) {
    if (!session) return
    try {
      const result = await importDraft(file, session.controls)
      if (!result) {
        if (embedded) throw Error('Unsupported story.')
        stop()
        open({ file })
        return
      }
      apply(result.story, result.index, result.mix, result.guided)
    } catch {
      notify('Could not read this file. Choose a valid Scape or story JSON.')
    }
  }
  async function snapshot(view: boolean | 'offline') {
    if (!session) return
    try {
      const name =
        story.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'story'
      const pack = new File([await session.save(story, index, guided)], name + '.scape', {
        type: 'application/octet-stream',
      })
      const file = view === 'offline' ? await offlinePage(pack) : pack
      if (view === true) {
        stop()
        open({ file })
        return
      }
      const a = document.createElement('a')
      const url = URL.createObjectURL(file)
      a.download = file.name
      a.href = url
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 30000)
    } catch {
      notify('Could not save. Check your story and try again.')
    }
  }
  function sliders(list: Control[]) {
    return list.map((c) => <Fader key={c.name} control={c} change={change} />)
  }
  const playButton = (
    <button className="button glass" disabled={!session || busy} onClick={toggle}>
      <Icon name={playing ? 'pause' : 'enter'} size={16} />
      {playing ? 'Stop sound' : 'Play sound'}
    </button>
  )
  const saveButton = (
    <button className="button green" onClick={() => void snapshot(false)}>
      Save Scape <Icon name="download" size={17} />
    </button>
  )
  const last = index === story.scenes.length - 1
  const cta = last
    ? 'Pass it on'
    : guided
      ? ['Enter the flood', memory.trim() ? 'Play my words' : 'Let it pass', 'Break the wall'][index]
      : 'Next scene'
  const headingText = scene.title.trim()
  return (
    <section className={styles.stage} aria-label="A live Scape">
      {!started && <div aria-hidden="true" className={styles.still} />}
      <canvas
        className={styles.canvas}
        ref={canvas}
        tabIndex={started ? 0 : -1}
        role="slider"
        aria-label="Turn Apollo and change Light"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(100 * scene.light)}
        style={{ opacity: started ? 1 : 0 }}
      />
      <div className={styles.shade} />
      {editing ? (
        <div className={styles.mixer}>
          <div className={styles.mixTop}>
            <h2 tabIndex={-1} ref={heading}>
              {editing === 'Your AI'
                ? 'Create with AI'
                : editing === 'Share'
                  ? 'Pass it on'
                  : editing === 'Write'
                    ? 'Write a scene'
                    : 'Mix your sound'}
            </h2>
            <button className="exit" onClick={endEdit}>
              Done <Icon name="close" size={17} />
            </button>
          </div>
          <div className={styles.tabs}>
            {tabs.map((tab) => (
              <button key={tab} aria-pressed={editing === tab} onClick={() => edit(tab)}>
                {tab}
              </button>
            ))}
          </div>
          {editing === 'Write' ? (
            <Write story={story} index={index} apply={apply} />
          ) : editing === 'Your AI' ? (
            <Assist offline={!!embedded} story={story} index={index} apply={apply} />
          ) : editing === 'Mix' ? (
            <>
              <div className={styles.sliders}>{sliders(controls)}</div>
              <div className="actions">
                {playButton}
                {saveButton}
              </div>
              <div className={styles.mixTop}>
                {!embedded && (
                  <button className="text-link" onClick={() => void snapshot(true)}>
                    Full player <Icon name="launch" size={16} />
                  </button>
                )}
                <button className="text-link" onClick={reset}>
                  Reset mix
                </button>
              </div>
            </>
          ) : (
            <div className={styles.share}>
              <p>
                Keep a file with all {story.scenes.length === 1 ? 'your work' : story.scenes.length + ' scenes'}, the
                model and your mix. Open it here to keep writing.
              </p>
              <div className="actions">
                {saveButton}
                {!embedded && (
                  <button className="button glass" onClick={() => void snapshot('offline')}>
                    Save offline page <Icon name="download" size={15} />
                  </button>
                )}
              </div>
              {!embedded && (
                <>
                  <p>
                    The offline page plays the 3D story in a browser without this site. It includes a copy of the
                    editor.
                  </p>
                  <p>
                    Anyone with the link can read your words, play the story and make their own version. The link uses
                    the default mix.
                  </p>
                  {['127.0.0.1', 'localhost'].includes(location.hostname) && (
                    <p>Local preview links only work on this computer. Send the offline page to a friend.</p>
                  )}
                  <button
                    className="text-link"
                    onClick={async () => {
                      const url = linkFor(story, guided)
                      try {
                        await navigator.clipboard.writeText(url)
                        copy(true)
                      } catch {
                        manual(url)
                      }
                    }}
                  >
                    <Icon name={copied ? 'tick' : 'copy'} size={16} />
                    {copied ? 'Story link copied' : 'Copy story link'}
                  </button>
                  {fallback && (
                    <input aria-label="Story link" readOnly value={fallback} onFocus={(e) => e.target.select()} />
                  )}
                </>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className={styles.hero}>
          <div key={index + story.title} className={styles.chapter} aria-live="polite">
            <p className="eyebrow">
              <Icon name="bars" size={22} />
              {story.title} <b>/</b> {guided ? 'Live Scape' : 'Remix'}
              {playing && (
                <>
                  <b>/</b>
                  {scene.tempo} BPM
                </>
              )}
            </p>
            <h1 data-length={headingText.length > 24 ? 'long' : headingText.length > 17 ? 'medium' : 'short'}>
              {headingText.replace(/\.$/, '')}
              {headingText.endsWith('.') && <span>.</span>}
            </h1>
            <p className={styles.intro}>{guided && index === 0 ? scene.line.replace('. ', '.\n') : scene.line}</p>
          </div>
          {playing && (!guided || index > 1) && (
            <div aria-label="Melody" role="img" className={styles.phrase} ref={still ? undefined : phrase}>
              {scene.melody.map((note, i) => (
                <i key={i} style={{ height: note === -1 ? 2 : 7 + note * 1.25 }} />
              ))}
            </div>
          )}
          {guided && index === 1 && (
            <form
              className={styles.memory}
              onSubmit={(e) => {
                e.preventDefault()
                advance()
              }}
            >
              <input
                maxLength={64}
                value={memory}
                onChange={(e) => remember(e.target.value)}
                aria-label="What would you save?"
                placeholder="My mother’s laugh…"
              />
            </form>
          )}
          <div className="actions">
            <button className="button green" disabled={!session || busy} onClick={advance}>
              <Icon name={guided && index === 0 ? 'enter' : 'next'} size={17} />
              {cta}
            </button>
            <button className="button glass" ref={mixer} onClick={() => edit('Your AI')} disabled={!session}>
              <Star />
              Create with AI
            </button>
          </div>
          <div className={styles.steps} aria-label="Scenes">
            {story.scenes.map((part, i) => (
              <button
                key={i}
                aria-current={i === index ? 'step' : undefined}
                disabled={!session}
                aria-label={'Scene ' + (i + 1) + ', ' + part.title}
                onClick={() => go({ ...draft, index: i })}
              >
                {String(i + 1).padStart(2, '0')}
              </button>
            ))}
            {undo && (
              <button
                className={styles.undo}
                onClick={() => {
                  for (const c of undo.mix) session?.set(c.name, c.value)
                  go(undo.draft)
                  saveUndo(undefined)
                }}
              >
                Undo edit
              </button>
            )}
          </div>
        </div>
      )}
      {warning && (
        <p className={styles.note} role="status">
          {warning}
          <button onClick={() => notify('')} aria-label="Dismiss">
            <Icon name="close" size={15} />
          </button>
        </p>
      )}
      <div className={styles.console}>
        <button className={styles.open} onClick={toggle} disabled={!session || busy}>
          <Icon name={playing ? 'pause' : 'enter'} size={15} />
          {playing ? 'Stop sound' : 'Play sound'}
        </button>
        <button className={styles.open} onClick={() => edit('Mix')} disabled={!session}>
          <Icon name="mix" size={18} />
          Remix
        </button>
        <div className={styles.macros}>
          {!editing && sliders(controls.filter((c) => c.name.startsWith('control/')))}
        </div>
        <button className={styles.open} disabled={busy || !session} onClick={() => choose.current?.click()}>
          <Icon name="folder" size={18} />
          Open file
        </button>
        <input
          ref={choose}
          hidden
          type="file"
          accept=".scape,.json"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void load(file)
            e.target.value = ''
          }}
        />
        {started && (
          <button
            className={styles.motion}
            aria-label={still ? 'Resume motion' : 'Pause motion'}
            onClick={() => freeze(!still)}
          >
            <Icon name={still ? 'enter' : 'pause'} size={14} />
          </button>
        )}
      </div>
      {player && <Player source={player} close={() => open(undefined)} />}
    </section>
  )
}
