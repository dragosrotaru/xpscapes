'use client'

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Icon } from '@/app/Icons'
import { Player, type Selection } from '@/modules/player/_components/Player'
import { Synth } from '../../../../../../packages/plugins/synthesis/synth.ts'
import { archive, cutoff, defaults, glowLabel, iris, notes, type Iris } from '../_domain/iris'
import { Snippet, download } from './Tools'
import s from './Guide.module.css'

type Lesson = { piece: Iris; set: (changes: Partial<typeof defaults>) => void }
const LessonContext = createContext<Lesson | null>(null)
const useLesson = () => useContext(LessonContext)!

export function LessonProvider({ children }: { children: ReactNode }) {
  const [settings, update] = useState(defaults)
  const set: Lesson['set'] = (changes) => update((old) => ({ ...old, ...changes }))
  const piece = useMemo(() => iris(settings), [settings])
  return <LessonContext.Provider value={{ piece, set }}>{children}</LessonContext.Provider>
}

function Slider({ name }: { name: 'tempo' | 'glow' }) {
  const { piece, set } = useLesson()
  const path = name === 'glow' ? 'control/glow' : 'tempo'
  const field = piece.controls(path)[0]!
  return (
    <label className={s.slider}>
      <span>{path}</span>
      <output>
        {piece[name]}
        {name === 'tempo' ? ' BPM' : ''}
      </output>
      <input
        type="range"
        min={field.min}
        max={field.max}
        step={field.step}
        aria-label={path}
        value={piece[name]}
        onChange={(e) => set({ [name]: e.target.valueAsNumber })}
      />
    </label>
  )
}

function Aperture({ radius }: { radius: number }) {
  // A diagram of the iris aperture. The full player renders the actual picture on the GPU.
  const hole = 10 + radius * 115
  return (
    <svg className={s.aperture} viewBox="-180 -146 360 292" aria-hidden="true">
      <defs>
        <radialGradient id="halo">
          <stop stopColor="#ee1fb4" stopOpacity=".84" />
          <stop offset=".6" stopColor="#712dc8" stopOpacity=".32" />
          <stop offset="1" stopColor="#401aaa" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="lash" x1="0" x2=".8" y1="0" y2="1">
          <stop stopColor="#684afd" />
          <stop offset=".32" stopColor="#f459fa" />
          <stop offset=".77" stopColor="#ff168f" />
          <stop offset="1" stopColor="#7246fa" />
        </linearGradient>
      </defs>
      <circle r={147} fill="url(#halo)" />
      <g fill="none" stroke="url(#lash)" strokeWidth=".86">
        {Array.from({ length: 96 }, (_, i) => (
          <ellipse
            key={i}
            rx={(113 + 12 * Math.sin((i * Math.PI) / 16)).toFixed(4)}
            ry={(hole + 9 + 7 * Math.cos((i * Math.PI) / 12)).toFixed(4)}
            transform={'rotate(' + i * 3.75 + ') translate(0 6)'}
          />
        ))}
      </g>
      <circle r={hole} fill="#0a0917" stroke="#ffc5f7" strokeWidth=".8" />
      <circle r={hole - 6} fill="none" stroke="#fc68c5" strokeWidth=".7" strokeDasharray="1 3" />
      <path d="M0-21Q0 0 15 0Q0 0 0 21Q0 0-15 0Q0 0 0-21" fill="var(--acid-green)" />
    </svg>
  )
}

function Hear() {
  const { piece } = useLesson()
  const active = useRef<AudioContext | null>(null)
  const [playing, play] = useState(false)
  const [error, report] = useState(false)
  useEffect(
    () => () => {
      void active.current?.close()
      active.current = null
    },
    [],
  )
  async function listen() {
    function stop() {
      void active.current?.close()
      active.current = null
      play(false)
    }
    if (active.current) return stop()
    report(false)
    try {
      const ctx = new AudioContext()
      active.current = ctx
      play(true)
      await ctx.resume()
      if (active.current !== ctx) return
      const output = ctx.createGain()
      output.gain.value = piece.level
      output.connect(ctx.destination)
      const synth = new Synth()
      const start = ctx.currentTime + 0.02
      for (const { offset, note } of notes(piece)) {
        synth.play(ctx, output, start + offset, note, piece.patch, () => undefined)
      }
      setTimeout(
        () => {
          if (active.current === ctx) stop()
        },
        240000 / piece.tempo + 350,
      )
    } catch {
      stop()
      report(true)
    }
  }
  return (
    <>
      <button className="button green" onClick={listen}>
        <Icon name={playing ? 'pause' : 'enter'} size={15} />
        {playing ? 'Stop' : 'Play one bar'}
      </button>
      {error && <span role="alert">Allow sound in your browser and try again.</span>}
    </>
  )
}

export function Demo() {
  const { piece, set } = useLesson()
  return (
    <div className={s.demo}>
      <div className={s.preview}>
        <Aperture radius={piece.radius} />
        <div className={s.tag}>Iris / 01</div>
        <div className={s.readout}>Eye size {piece.radius.toFixed(3)}</div>
      </div>
      <div className={s.panel}>
        <div className={s.mono}>
          <Icon name="mix" size={16} /> Live example
        </div>
        <h2>One control, two effects</h2>
        <Slider name="glow" />
        <div className={s.equation}>
          <code>{cutoff}</code>
          <output>{piece.hz} Hz</output>
        </div>
        <div className={s.buttons}>
          <Hear />
          <button onClick={() => set(defaults)}>Reset</button>
        </div>
      </div>
    </div>
  )
}

export function Files() {
  const { piece } = useLesson()
  const [file, choose] = useState('synth/prism')
  const inputs = [...new Set(piece.controls(file).map((c) => c.key))]
  return (
    <div className={s.files}>
      <div role="group" aria-label="Select an Iris file" className={s.filesList}>
        {Object.keys(piece.entries).map((name) => (
          <button key={name} onClick={() => choose(name)} aria-pressed={file === name}>
            {name === 'scape' ? 'scape.pal' : name}
          </button>
        ))}
      </div>
      <Snippet title={piece.pathOf(file)} code={piece.entries[file]!} />
      {file === 'scape' ? (
        <p>This file gives Iris its name and lists the features it needs.</p>
      ) : (
        <dl className={s.fields}>
          <dt>Reads</dt>
          <dd>{piece.dependencies(file, 'reads').join(', ') || 'No other files'}</dd>
          <dt>Used by</dt>
          <dd>{piece.dependencies(file, 'usedBy').join(', ') || 'No other files'}</dd>
          <dt>Control names</dt>
          <dd>{inputs.join(', ') || 'None'}</dd>
        </dl>
      )}
    </div>
  )
}

export function PackageLab() {
  const { piece, set } = useLesson()
  const [pack, ready] = useState<{ piece: Iris; file: File; id: string; part: string; paths: string[] }>()
  const [failed, fail] = useState<Iris>()
  const [player, open] = useState<Selection>()
  useEffect(() => {
    let live = true
    void archive(piece)
      .then(({ data, id, part, paths }) => {
        if (live)
          ready({ piece, file: new File([data], 'iris.scape', { type: 'application/octet-stream' }), id, part, paths })
      })
      .catch(() => {
        if (live) fail(piece)
      })
    return () => {
      live = false
    }
  }, [piece])
  return (
    <>
      <div className={s.package}>
        <div className={s.bar}>
          <span>Iris / six files</span>
          <button onClick={() => set(defaults)}>Reset</button>
        </div>
        <div className={s.pair}>
          <Slider name="tempo" />
          <Slider name="glow" />
        </div>
        <label className={s.glowLabel}>
          <input type="checkbox" checked={piece.showGlow} onChange={(e) => set({ showGlow: e.target.checked })} />
          Show glow in the picture
        </label>
        {piece.showGlow && <Snippet title="New layer in picture" code={glowLabel} />}
        {failed === piece ? (
          <div role="alert">Open the guide over HTTPS or on localhost to build a package.</div>
        ) : (
          <div className={s.hashes}>
            <span>Package ID / all six files</span>
            <code>{pack?.piece === piece ? pack.id : 'Packing…'}</code>
            <span>Synth ID / synth/prism and its dependencies</span>
            <code>{pack?.piece === piece ? pack.part : 'Reading…'}</code>
            <span>Files the synth needs</span>
            <code>{pack?.piece === piece ? pack.paths.join(' · ') : 'Reading…'}</code>
          </div>
        )}
        <div className={s.buttons}>
          <button className="button green" disabled={pack?.piece !== piece} onClick={() => pack && download(pack.file)}>
            Download iris.scape <Icon name="download" size={16} />
          </button>
          <button
            className="button glass"
            disabled={pack?.piece !== piece}
            onClick={() => pack && open({ file: pack.file })}
          >
            Open in player <Icon name="launch" size={16} />
          </button>
        </div>
        {player && <Player source={player} close={() => open(undefined)} />}
      </div>
      <details>
        <summary>Try the Iris synth in River without changing any files</summary>
        <p>
          Start with the <a href="#local">River project</a>. Save <code>iris.scape</code> next to the <code>river</code>{' '}
          folder. Open a terminal in that folder.
        </p>
        <p>
          The command below uses the current package ID. If you change Iris after the download, save the file again. The
          client checks that the ID matches the file.
        </p>
        {pack?.piece === piece && (
          <Snippet
            title="Terminal / in the river folder"
            code={'xpscapes borrow ../iris.scape synth/prism --pin ' + pack.id + ' --dry-run'}
          />
        )}
        <p>
          Look for <strong>Files to add</strong> and <strong>Files that change</strong>. Prism needs a glow control.
          River already has one. Replacing it could also change River’s picture and the sound of its other synth.
        </p>
        <p>
          The <code>--dry-run</code> option lets you review those effects before you decide which files to keep.
        </p>
      </details>
    </>
  )
}
