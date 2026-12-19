'use client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from '@/app/Icons'
import { callTool, validate, type Story } from '../_domain/tools'
import {
  THINKING_LEVELS,
  brief,
  browserModel,
  proposal,
  useBrowser,
  useGeminiHelium,
  useLocal,
  type ThinkingLevel,
} from '../_services/assist'
import { registerDraftTools, webMCP, type Registry } from '../_services/webmcp'
import s from './Author.module.css'

type Props = { story: Story; index: number; apply: (story: Story, index: number) => void }

export function Write({ story, index, apply }: Props) {
  const scene = story.scenes[index]!
  const [melody, compose] = useState(scene.melody)
  const [error, report] = useState('')
  function save(fields: FormData) {
    try {
      const updated = callTool(story, 'scape_edit', {
        index,
        title: fields.get('heading'),
        line: fields.get('line'),
        world: fields.get('world'),
        tempo: Number(fields.get('tempo')),
        melody,
      })
      const next = validate({ ...updated, title: fields.get('title') })
      if (fields.get('add')) {
        apply(
          callTool(next, 'scape_append', { ...next.scenes[index], title: 'Next scene', line: 'What happens next?' }),
          next.scenes.length,
        )
      } else apply(next, index)
    } catch (e) {
      report((e as Error).message)
    }
  }
  return (
    <form className={s.form} action={save}>
      <div className={s.pair}>
        <label>
          Scape name
          <input name="title" required maxLength={48} defaultValue={story.title} />
        </label>
        <label>
          Scene {index + 1} title
          <input name="heading" required maxLength={48} defaultValue={scene.title} />
        </label>
      </div>
      <label>
        What happens here?
        <textarea name="line" rows={2} maxLength={180} required defaultValue={scene.line} />
      </label>
      <div className={s.pair}>
        <label>
          World
          <select name="world" defaultValue={scene.world}>
            <option value="stone">Marble</option>
            <option value="flood">Flood</option>
            <option value="ark">Ark</option>
            <option value="signal">Signal</option>
            <option value="bloom">Bloom</option>
          </select>
        </label>
        <label>
          Tempo · BPM
          <input name="tempo" type="number" min="50" max="170" required defaultValue={scene.tempo} />
        </label>
      </div>
      <div>Melody · drag each note up or down</div>
      <div className={s.notes}>
        {melody.map((step, i) => (
          <input
            key={i}
            type="range"
            min="-1"
            max="14"
            aria-label={'Note ' + (i + 1)}
            aria-valuetext={step < 0 ? 'Rest' : String(step)}
            value={step}
            onChange={(e) => compose(melody.with(i, e.target.valueAsNumber))}
          />
        ))}
      </div>
      {error && <div role="alert">{error}</div>}
      <div className={s.actions}>
        <button className="button green" type="submit">
          Apply scene
        </button>
        {story.scenes.length < 8 && (
          <button className="button glass" name="add" value="yes" type="submit">
            Apply & add
          </button>
        )}
      </div>
    </form>
  )
}

type Mode = 'chat' | 'helium' | 'local' | 'browser' | 'webmcp'

function AgentTools({ context, story, review }: { context: Registry; story: Story; review: (draft: Story) => void }) {
  const [share, allow] = useState(false)
  const [state, setState] = useState<'off' | 'starting' | 'ready'>('off')
  const [pending, stage] = useState<Story>()
  const [failed, fail] = useState(false)
  const active = useRef<AbortController | null>(null)
  function stop() {
    active.current?.abort()
    active.current = null
    setState('off')
    allow(false)
    stage(undefined)
  }
  useLayoutEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )
  async function enable() {
    if (active.current) return
    const session = new AbortController()
    active.current = session
    setState('starting')
    fail(false)
    try {
      await registerDraftTools(context, share ? story : undefined, stage, session)
      if (active.current === session) setState('ready')
    } catch {
      if (active.current !== session) return
      stop()
      fail(true)
    }
  }
  return (
    <>
      <p>Ask your browser agent to draft a Scape in this tab. You review the changes before they take effect.</p>
      {state === 'off' ? (
        <>
          <label className={s.check}>
            <input type="checkbox" checked={share} onChange={(e) => allow(e.target.checked)} />
            Let the agent read and edit a copy of this story and score
          </label>
          <p>Your agent may send shared text to its provider. Leave this off to start a new draft.</p>
          {failed && <div role="alert">Could not enable WebMCP. Try again or use copy and paste.</div>}
          <div className={s.actions}>
            <button className="button green" onClick={() => void enable()}>
              Enable tools
            </button>
          </div>
        </>
      ) : (
        <>
          <div role="status">
            {state === 'starting'
              ? 'Enabling tools…'
              : share
                ? 'Tools on. The agent can read the draft.'
                : 'Tools on. Ask the agent to create a new story.'}
            {pending && <p>Draft received · {pending.title}</p>}
          </div>
          <div className={s.actions}>
            {pending && (
              <button
                className="button green"
                onClick={() => {
                  stop()
                  review(pending)
                }}
              >
                Stop and review
              </button>
            )}
            <button className="button glass" onClick={stop}>
              {pending ? 'Stop and discard' : 'Stop tools'}
            </button>
          </div>
        </>
      )}
    </>
  )
}

export function Assist({ story, apply, offline }: Props & { offline: boolean }) {
  const [request, direct] = useState('')
  const [include, includeCurrent] = useState(false)
  const [mode, choose] = useState<Mode>('chat')
  const [context, register] = useState<Registry>()
  const [available, ready] = useState(false)
  const [model, setModel] = useState('')
  const [port, setPort] = useState('11434')
  // BYOK API key stays strictly in React memory — NEVER saved to localStorage or sessionStorage.
  const [apiKey, setApiKey] = useState('')
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('medium')
  const [reply, paste] = useState('')
  const [draft, review] = useState<Story>()
  const [busy, wait] = useState(false)
  const [error, report] = useState('')
  const [copied, copy] = useState(false)
  const [fallback, manual] = useState('')
  const active = useRef<AbortController | null>(null)
  const source = include ? story : undefined
  useEffect(() => {
    register(webMCP())
    void browserModel()
      ?.availability()
      .then((status) => ready(status === 'available'))
      .catch(() => {})
    return () => active.current?.abort()
  }, [])
  async function generate() {
    const controller = new AbortController()
    active.current = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90000)])
    wait(true)
    report('')
    try {
      const result =
        mode === 'helium'
          ? await useGeminiHelium(apiKey, thinkingLevel, request, source, signal)
          : mode === 'local'
            ? await useLocal(port, model, request, source, signal)
            : mode === 'browser'
              ? await useBrowser(request, source, signal)
              : proposal(reply, source)
      if (!signal.aborted) review(result)
    } catch (e) {
      if (!controller.signal.aborted)
        report(
          signal.aborted
            ? 'Timed out. Try a shorter scene.'
            : e instanceof TypeError
              ? mode === 'helium'
                ? 'Cannot reach Google Gemini API. Check your connection and try again.'
                : 'Cannot reach the model. Check the port and allow this site in your local server.'
              : (e as Error).message,
        )
    } finally {
      wait(false)
    }
  }
  async function copyBrief() {
    const text = brief(request, source)
    try {
      await navigator.clipboard.writeText(text)
      copy(true)
    } catch {
      manual(text)
    }
  }
  const modeTabs: Array<{ id: Mode; label: string }> = [
    { id: 'chat', label: 'Copy-Paste' },
    ...(!offline ? [{ id: 'helium' as const, label: 'Gemini Helium' }] : []),
    ...(!offline ? [{ id: 'local' as const, label: 'Local AI' }] : []),
    ...(available ? [{ id: 'browser' as const, label: 'Browser AI' }] : []),
    ...(context ? [{ id: 'webmcp' as const, label: 'WebMCP' }] : []),
  ]
  const choice = (
    <div className={s.modeGroup}>
      <span className={s.modeLabel}>Build with your own AI</span>
      <div className={s.modes} role="group" aria-label="AI provider">
        {modeTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            disabled={busy}
            aria-pressed={mode === tab.id}
            onClick={() => {
              choose(tab.id)
              report('')
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
    </div>
  )
  if (draft)
    return (
      <div className={s.form}>
        <span className="eyebrow">Review your draft</span>
        <h3>{draft.title}</h3>
        <ol className={s.review}>
          {draft.scenes.map((scene, i) => (
            <li key={i}>
              <strong>{scene.title}</strong> · {scene.world} / {scene.tempo} BPM<p>{scene.line}</p>
              {mode === 'webmcp' && (
                <details>
                  <summary>Score and controls</summary>
                  <p>Melody · {scene.melody.join(' ')}</p>
                  <p>
                    Light {scene.light} · Space {scene.space} · Pulse {scene.pulse}
                  </p>
                </details>
              )}
            </li>
          ))}
        </ol>
        <div className={s.actions}>
          <button className="button green" onClick={() => apply(draft, 0)}>
            Use this Scape <Icon name="next" size={17} />
          </button>
          <button onClick={() => review(undefined)}>Back</button>
        </div>
      </div>
    )
  if (mode === 'webmcp' && context)
    return (
      <div className={s.form}>
        {choice}
        <AgentTools context={context} story={story} review={review} />
      </div>
    )
  return (
    <div
      className={s.form}
      onChange={() => {
        report('')
        copy(false)
        manual('')
      }}
    >
      {choice}
      <label>
        Describe a world
        <textarea
          rows={3}
          value={request}
          disabled={busy}
          maxLength={1500}
          placeholder="A pirate radio station in a drowned city. Three nights. Each night a different voice gets through."
          onChange={(e) => direct(e.target.value)}
        />
      </label>
      <label className={s.check}>
        <input type="checkbox" disabled={busy} checked={include} onChange={(e) => includeCurrent(e.target.checked)} />
        Include this story and score in the prompt
      </label>
      {mode === 'chat' ? (
        <>
          <div className={s.actions}>
            <button className="button glass" onClick={() => void copyBrief()}>
              <Icon name={copied ? 'tick' : 'copy'} size={15} />
              {copied ? 'Copied' : 'Copy prompt'}
            </button>
            <span>Give it to your AI.</span>
          </div>
          {fallback && (
            <label>
              Copy this prompt
              <textarea readOnly value={fallback} onFocus={(e) => e.target.select()} />
            </label>
          )}
          <label>
            Paste the reply or an MCP tool call
            <textarea
              rows={2}
              value={reply}
              placeholder="Story JSON"
              maxLength={65536}
              onChange={(e) => paste(e.target.value)}
            />
          </label>
        </>
      ) : mode === 'helium' ? (
        <>
          <div className={s.pair}>
            <label>
              Gemini API key
              <input
                type="password"
                disabled={busy}
                placeholder="AIza…"
                value={apiKey}
                maxLength={256}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
            <label>
              Thinking level
              <select
                disabled={busy}
                value={thinkingLevel}
                onChange={(e) => setThinkingLevel(e.target.value as ThinkingLevel)}
              >
                {THINKING_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p>Sent only from your browser directly to Google&apos;s Gemini API. Never saved or sent to XP Scapes.</p>
        </>
      ) : mode === 'local' ? (
        <>
          <div className={s.pair}>
            <label>
              Model name
              <input
                disabled={busy}
                placeholder="e.g. qwen3"
                value={model}
                maxLength={128}
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
            <label>
              Local port
              <input
                disabled={busy}
                inputMode="numeric"
                value={port}
                maxLength={5}
                onChange={(e) => setPort(e.target.value)}
              />
            </label>
          </div>
          <p>Send the prompt to 127.0.0.1 on this device. Your model server decides where it runs.</p>
        </>
      ) : (
        <p>The installed model runs in this browser.</p>
      )}
      {error && <div role="alert">{error}</div>}
      <div className={s.actions}>
        {busy ? (
          <button className="button glass" onClick={() => active.current?.abort()}>
            Cancel generation
          </button>
        ) : (
          <button
            className="button green"
            disabled={
              mode === 'chat' ? !reply.trim() : mode === 'helium' ? !request.trim() || !apiKey.trim() : !request.trim()
            }
            onClick={() => void generate()}
          >
            {mode === 'chat' ? 'Review draft' : 'Generate draft'}
            <Icon name="next" size={17} />
          </button>
        )}
        {!offline && (
          <a href="/tools#mcp" target="_blank" rel="noreferrer">
            MCP setup ↗
          </a>
        )}
      </div>
    </div>
  )
}
