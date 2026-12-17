'use client'

import { useEffect, useState } from 'react'
import { Icon } from '@/app/Icons'
import { Player, type Selection } from '@/modules/player/_components/Player'
import { origin, poem, response, writtenReply } from '../_domain/writing'
import { download } from './Tools'
import s from './Guide.module.css'

export function Writing() {
  const [idea, editIdea] = useState(response)
  const [text, editText] = useState(poem)
  const [value, ready] = useState<{ file: File; id: string; ideaId: string; idea: string; text: string }>()
  const [player, open] = useState<Selection>()
  const [message, report] = useState('')
  useEffect(() => {
    let active = true
    report('')
    const timer = setTimeout(() => {
      writtenReply(idea, text).then(
        ({ id, data, idea: ideaId }) => {
          if (active)
            ready({
              idea,
              text,
              id,
              ideaId,
              file: new File([data], 'page.scape', { type: 'application/octet-stream' }),
            })
        },
        (error) => {
          if (active) report(error.message)
        },
      )
    }, 180)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [idea, text])
  const current = value?.idea === idea && value.text === text ? value : undefined
  return (
    <div className={s.tool}>
      <div className={s.bar}>
        <span>Jane’s idea</span>
        <button
          onClick={() => {
            editIdea(response)
            editText(poem)
          }}
        >
          Reset page
        </button>
      </div>
      <div className={s.quote}>{origin}</div>
      <div className={s.bar}>
        <label htmlFor="reply">Your public reply</label>
      </div>
      <textarea id="reply" rows={2} value={idea} maxLength={1500} onChange={(e) => editIdea(e.target.value)} />
      <div className={s.bar}>
        <label htmlFor="page-text">Your page</label>
      </div>
      <textarea id="page-text" rows={3} value={text} maxLength={8000} onChange={(e) => editText(e.target.value)} />
      {message ? (
        <div role="alert">{message}</div>
      ) : (
        <div className={s.hashes}>
          <span>Reply ID</span>
          <code>{current?.ideaId ?? 'Reading…'}</code>
          <span>Manifest</span>
          <code>{current?.id ?? 'Packing…'}</code>
        </div>
      )}
      <div className={s.buttons}>
        <button className="button green" disabled={!current} onClick={() => current && open({ file: current.file })}>
          Read your page <Icon name="launch" size={16} />
        </button>
        <button className="button glass" disabled={!current} onClick={() => current && download(current.file)}>
          Download page.scape <Icon name="download" size={16} />
        </button>
      </div>
      {player && <Player source={player} close={() => open(undefined)} />}
    </div>
  )
}
