'use client'

import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/app/Icons'
import { proposal } from '../../author/_services/assist'
import { linkFor } from '../../author/_services/transfer'
import type { Story } from '../../author/_domain/tools'
import s from './Guide.module.css'

export function Contents({ topics }: { topics: readonly (readonly [string, string])[] }) {
  const [selected, select] = useState(0)
  const [query, search] = useState('')
  const [open, toggle] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const menu = useRef<HTMLButtonElement>(null)
  const links = useRef<HTMLElement>(null)
  useEffect(() => {
    const sections = topics.map(([id]) => document.getElementById(id)!)
    function update() {
      select(
        Math.max(
          0,
          sections.findLastIndex((section) => section.getBoundingClientRect().top <= 120),
        ),
      )
    }
    function shortcut(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        search('')
        toggle(false)
        if (links.current?.contains(document.activeElement)) {
          input.current?.blur()
          if (menu.current?.offsetWidth) menu.current.focus()
        }
      }
      if (
        e.key !== '/' ||
        e.metaKey ||
        e.altKey ||
        e.ctrlKey ||
        (e.target instanceof HTMLElement && e.target.closest('textarea,input,select,[contenteditable]'))
      )
        return
      e.preventDefault()
      toggle(true)
      requestAnimationFrame(() => input.current?.focus())
    }
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('keydown', shortcut)
    return () => {
      window.removeEventListener('scroll', update)
      window.removeEventListener('keydown', shortcut)
    }
  }, [topics])
  const term = query.trim().toLowerCase()
  const matches = topics
    .map(([id, label], index) => ({ id, label, index }))
    .filter(({ id }) => !term || document.getElementById(id)?.textContent?.toLowerCase().includes(term))
  const close = () => {
    search('')
    toggle(false)
  }
  return (
    <nav ref={links} className={s.contents} aria-label="Guide">
      <button
        aria-controls="guide-index"
        aria-expanded={open}
        ref={menu}
        onClick={() => toggle(!open)}
        className={s.menu}
      >
        <span>Docs / {topics[selected]?.[1]}</span>
        <Icon name={open ? 'close' : 'menu'} size={18} />
      </button>
      <div id="guide-index" data-open={open}>
        <label className={s.find}>
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            aria-hidden="true"
          >
            <circle cx="10" cy="10" r="7" />
            <path d="m15 15 6 6" />
          </svg>
          <input
            type="search"
            value={query}
            ref={input}
            placeholder="Search docs"
            aria-label="Search docs"
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && matches.length) links.current?.querySelector('a')?.click()
            }}
          />
          {!query && <kbd>/</kbd>}
        </label>
        <p>{term ? 'Matching sections' : 'On this page'}</p>
        {matches.map(({ id, label, index }) => (
          <a key={id} href={'#' + id} onClick={close} aria-current={selected === index ? 'location' : undefined}>
            <span>{String(index + 1).padStart(2, '0')}</span>
            {label}
          </a>
        ))}
        {!matches.length && <div role="status">No matching sections.</div>}
      </div>
    </nav>
  )
}

export function Snippet({ title, code }: { title: string; code: string }) {
  const [state, set] = useState('Copy')
  const pre = useRef<HTMLPreElement>(null)
  useEffect(() => {
    if (state === 'Copy') return
    const timer = setTimeout(() => set('Copy'), 2300)
    return () => clearTimeout(timer)
  }, [state])
  return (
    <div className={s.snippet}>
      <div className={s.bar}>
        <span>{title}</span>
        <button
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code)
              set('Copied')
            } catch {
              window.getSelection()?.selectAllChildren(pre.current!)
              set('Select & copy')
            }
          }}
          aria-live="polite"
        >
          <Icon name={state === 'Copied' ? 'tick' : 'copy'} size={15} /> {state}
        </button>
      </div>
      <pre ref={pre}>
        <code>{code}</code>
      </pre>
    </div>
  )
}

const seed: Story = {
  title: 'After the storm',
  scenes: [
    {
      title: 'Low tide',
      line: 'The water covers the steps.',
      world: 'flood',
      tempo: 110,
      light: 0.4,
      space: 0.65,
      pulse: 0.6,
      melody: [0, -1, -1, 4, -1, -1, 3, -1, 7, -1, -1, 2, -1, -1, 0, -1],
    },
  ],
}
const example = JSON.stringify(
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'scape_edit',
      arguments: { index: 0, title: 'First light', line: 'A thousand windows open.', world: 'bloom', tempo: 144 },
    },
  },
  null,
  2,
)

export function ToolLab() {
  const [text, edit] = useState(example)
  const [story, show] = useState<Story>()
  const [error, report] = useState('')
  function change(value: string) {
    edit(value)
    show(undefined)
    report('')
  }
  return (
    <div className={s.tool}>
      <div className={s.bar}>
        <label htmlFor="request">MCP / tools/call</label>
        <button onClick={() => change(example)}>Reset</button>
      </div>
      <textarea
        id="request"
        aria-label="Edit tool call"
        spellCheck={false}
        value={text}
        onChange={(e) => change(e.target.value)}
        rows={16}
        maxLength={65536}
      />
      <div className={s.buttons}>
        <button
          className="button green"
          onClick={() => {
            try {
              show(proposal(text, seed))
              report('')
            } catch (e) {
              report((e as Error).message)
            }
          }}
        >
          Run locally <Icon name="enter" size={14} />
        </button>
        {story && (
          <button className="button glass" onClick={() => window.open(linkFor(story), '_blank', 'noopener,noreferrer')}>
            Play draft <Icon name="launch" size={16} />
          </button>
        )}
      </div>
      {error && <div role="alert">{error}</div>}
      <div role="status">
        <div className={s.mono}>
          {story ? 'Result' : 'Starting scene'} / {(story ?? seed).title}
        </div>
        {(story ?? seed).scenes.map((scene, i) => (
          <p key={i}>
            <strong>{scene.title}</strong> · {scene.world} · {scene.tempo} BPM
            <br />
            {scene.line}
          </p>
        ))}
      </div>
    </div>
  )
}
