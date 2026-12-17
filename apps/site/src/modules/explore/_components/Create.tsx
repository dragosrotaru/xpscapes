'use client'
import { useState } from 'react'
import type { Draft, Edit, Entry } from '../_services/inspect'
import s from './Inspect.module.css'

export function Create({ submit, close, busy }: { submit: (draft: Draft) => void; close: () => void; busy: boolean }) {
  const [type, select] = useState<'page' | 'pal'>('page')
  const [title, name] = useState('')
  const [page, write] = useState('')
  return (
    <form
      className={s.notice}
      onSubmit={(event) => {
        event.preventDefault()
        submit(type === 'page' ? { type, text: page } : { type, title })
      }}
    >
      <h3>New Scape</h3>
      <p>Start a package in this tab. Download it to keep it. This creates no account or Git branch.</p>
      <fieldset className={s.scope}>
        <legend>What would you like to start with?</legend>
        <label>
          <input type="radio" name="format" checked={type === 'page'} onChange={() => select('page')} />A page of text
        </label>
        <label>
          <input type="radio" name="format" checked={type === 'pal'} onChange={() => select('pal')} />
          Pal expressions
        </label>
      </fieldset>
      {type === 'page' ? (
        <label>
          Write your page
          <textarea rows={6} required value={page} onChange={(e) => write(e.target.value)} />
        </label>
      ) : (
        <label>
          Scape title
          <input
            maxLength={120}
            required
            placeholder="My first Scape"
            value={title}
            onChange={(e) => name(e.target.value)}
          />
        </label>
      )}
      <div className={s.actions}>
        <button className={s.primary} disabled={busy || !(type === 'page' ? page : title).trim()}>
          Create in this tab
        </button>
        <button type="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  )
}

export function ExpressionForm({
  entry,
  review,
  first = false,
}: {
  entry?: Entry
  review: (edit: Edit) => void
  first?: boolean
}) {
  const [name, setName] = useState(entry?.name ?? '')
  const [text, write] = useState(entry?.source ?? '')
  const blank = !name.trim() && !text.trim()
  return (
    <details className={s.disclosure} open={first || undefined}>
      <summary>{entry ? 'Edit expression' : 'Add an expression'}</summary>
      <p>
        An entry file holds one Pal expression. Use a name like <code>control/glow</code> to refer to it from another
        file.{' '}
        <a href="/docs#language" target="_blank" rel="noreferrer">
          Pal examples ↗
        </a>
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          review({ kind: 'expression', name: name.trim(), text, create: !entry })
        }}
      >
        {!entry && (
          <>
            {blank && (
              <div className={s.actions}>
                <button
                  type="button"
                  className={s.action}
                  onClick={() => {
                    setName('picture')
                    write('(stack (rings :glow 0.5))')
                  }}
                >
                  Try a picture
                </button>
                <button
                  type="button"
                  className={s.action}
                  onClick={() => {
                    setName('band/melody')
                    write('(pluck :notes (0 . 4 . 7 . 2 .) :level 0.35)')
                  }}
                >
                  Try a melody
                </button>
              </div>
            )}
            <label>
              Entry name
              <input
                value={name}
                placeholder="control/glow"
                maxLength={500}
                required
                spellCheck={false}
                autoCapitalize="none"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </>
        )}
        <label>
          Pal expression
          <textarea
            spellCheck={false}
            className={s.source}
            value={text}
            required
            maxLength={65536}
            placeholder="0.55"
            rows={Math.min(14, Math.max(3, text.split('\n').length + 1))}
            onChange={(e) => write(e.target.value)}
          />
        </label>
        <button className={s.action} disabled={!name.trim() || !text.trim() || text.trim() === entry?.source}>
          Review expression
        </button>
      </form>
      <p className={s.hint}>
        The editor checks syntax and links. Use the preview to test playback. Your package keeps its existing language
        and feature declarations.
      </p>
    </details>
  )
}
