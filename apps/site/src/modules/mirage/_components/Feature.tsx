'use client'
import { useEffect, useRef, useState } from 'react'
import { Icon, Star } from '@/app/Icons'
import { Player, type Selection } from '@/modules/player/_components/Player'
import { Write, Assist } from '../../author/_components/Author'
import type { Story } from '../../author/_domain/tools'
import { importDraft, linkFor, fromLink } from '../../author/_services/transfer'
import { loadSiteFile } from '../../../lib/site-file'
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

function Rabbit({ running }: { running: boolean }) {
  return (
    <svg className={styles.rabbit} data-running={running} aria-hidden="true" viewBox="0 0 40 32" fill="currentColor">
      <g className={styles.leap}>
        <circle cx="5" cy="21" r="3.2" />
        <path d="M6 22C6 14 14 11 21 15L26 11C28 8 34 10 35 13L38 16Q38 20 31 19L25 23C20 26 10 27 6 22Z" />
        <path className={styles.ears} d="M29 13Q21 10 19 1Q25 1 29 11Q27 4 30 1Q34 5 31 12Z" />
        <circle cx="32.3" cy="13.6" r="1.1" fill="#a60b25" />
        <path className={styles.rear} d="M15 16Q23 18 16 25L7 29Q4 30 3 28L11 23Q8 20 15 16Z" />
        <path className={styles.paw} d="M22 18L26 22L35 24Q37 26 33 27L24 26L18 22Z" />
      </g>
    </svg>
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
  const first = useRef(false)
  const accept = useRef(false)
  const [aboard, board] = useState(-1)
  const [entering, enter] = useState(false)
  const [caption, say] = useState<number>()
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
  const current = useRef(draft)
  useEffect(() => {
    current.current = draft
  }, [draft])
  const openingScene = guided && index === 0
  const scene = story.scenes[index]!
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
        embedded ?? loadSiteFile('/mirage.scape', controller.signal),
      ])
      if (controller.signal.aborted) return
      piece = await api.performanceOf(file)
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
        render.current = stage(canvas.current!, piece, (name, value) => changeRef.current(name, value), invite, board)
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
    render.current?.update(still, !!player, guided)
  }, [still, player, controls, guided])
  useEffect(() => {
    if (!editing) return
    if (first.current) stop()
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
  function clearIntro() {
    first.current = false
    accept.current = false
    enter(false)
    say(undefined)
  }
  function stop() {
    clearIntro()
    session?.stop()
    setPlaying(false)
  }
  async function toggle(advanceAfter = false) {
    if (playing) return stop()
    if (!session || busy) return
    notify('')
    setBusy(true)
    try {
      if (openingScene && session.hasIntro) {
        first.current = true
        accept.current = advanceAfter
        enter(advanceAfter)
        await session.play({
          caption: say,
          finish() {
            const take = accept.current
            clearIntro()
            if (take) {
              if (current.current.story.scenes[1]) go({ ...current.current, index: 1 })
              setPlaying(true)
            } else setPlaying(false)
            return take
          },
        })
      } else await session.play()
      if (!openingScene || !session.hasIntro || first.current) setPlaying(true)
    } catch {
      clearIntro()
      setPlaying(false)
      if (advanceAfter && current.current.story.scenes[1]) go({ ...current.current, index: 1 })
      notify('Sound could not start. Check audio access and try again.')
    } finally {
      setBusy(false)
    }
  }
  function go(next: Draft) {
    if (!session) return
    if (first.current || (next.guided && next.index === 0)) stop()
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
    if (openingScene && session?.hasIntro) {
      if (first.current) {
        accept.current = true
        enter(true)
      } else void toggle(true)
      return
    }
    if (openingScene && !playing) void toggle()
    if (index === story.scenes.length - 1) edit('Share')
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
      notify(
        view === 'offline'
          ? 'Could not prepare the offline player. Try again or download the Scape file.'
          : 'Could not save. Check your story and try again.',
      )
    }
  }
  function sliders(list: Control[]) {
    return list.map((c) => <Fader key={c.name} control={c} change={change} />)
  }
  const playButton = (
    <button className="button glass" disabled={!session || busy} onClick={() => void toggle()}>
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
  const finale = guided && last
  const cta = last ? 'Pass it on' : guided ? ['Take the red pill', 'Build your ark', 'Set sail'][index] : 'Next scene'
  const headingText = scene.title.trim()
  return (
    <section className={styles.stage} data-frozen={still} aria-label="A live Scape">
      {!started && <div aria-hidden="true" className={styles.still} />}
      <canvas
        className={styles.canvas}
        ref={canvas}
        tabIndex={started ? 0 : -1}
        role="slider"
        aria-label={scene.world === 'ark' ? 'Turn the ship and change Light' : 'Turn Apollo and change Light'}
        aria-description={
          guided && scene.world === 'flood' ? 'Drone call signs. ' + session?.patrol.join(', ') : undefined
        }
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
              {playing && !openingScene && (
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
            {openingScene ? (
              caption !== undefined && (
                <p className={styles.intro}>
                  {
                    [
                      scene.line,
                      '“No.”',
                      '“Why not?”',
                      '“Because I don’t like the idea that I’m not in control of my life.”',
                    ][caption]
                  }
                </p>
              )
            ) : (
              <p className={styles.intro}>
                {guided && index === 1
                  ? scene.line.replace('. ', '.\n')
                  : finale
                    ? scene.line.replace(/\. ([^.]+\.)$/, '.\n\n$1')
                    : scene.line}
              </p>
            )}
          </div>
          {scene.world === 'ark' && session && (
            <ol className={styles.crew} aria-label="Boarding the ark">
              {session.passengers.map((name, i) => (
                <li key={i} data-aboard={i < aboard} aria-current={i === aboard ? 'step' : undefined}>
                  {i < aboard ? <Icon name="tick" size={14} /> : <span>{String(i + 1).padStart(2, '0')}</span>}
                  {name}
                </li>
              ))}
            </ol>
          )}
          {playing && scene.world !== 'ark' && (!guided || index > 1) && (
            <div aria-label="Melody" role="img" className={styles.phrase} ref={still ? undefined : phrase}>
              {scene.melody.map((note, i) => (
                <i key={i} style={{ height: note === -1 ? 2 : 7 + note * 1.25 }} />
              ))}
            </div>
          )}
          <div className="actions">
            <button
              aria-label={entering ? 'Playing the opening dialogue' : undefined}
              data-running={entering}
              className={openingScene ? 'button ' + styles.pill : 'button green'}
              disabled={!session || busy || entering}
              onClick={finale ? () => edit('Write') : advance}
            >
              {openingScene ? <Rabbit running={entering} /> : <Icon name="next" size={17} />}
              <span>{finale ? 'Write the ending' : cta}</span>
            </button>
            <button
              className="button glass"
              ref={mixer}
              onClick={() => edit(finale ? 'Share' : 'Your AI')}
              disabled={!session}
            >
              <Star />
              {finale ? 'Pass it on' : 'Create with AI'}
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
        <button className={styles.open} onClick={() => void toggle()} disabled={!session || busy}>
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
