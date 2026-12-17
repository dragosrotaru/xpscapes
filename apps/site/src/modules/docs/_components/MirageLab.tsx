'use client'

import { useState } from 'react'
import { Icon } from '@/app/Icons'
import { proposal } from '../../author/_services/assist'
import { linkFor } from '../../author/_services/transfer'
import type { Story } from '../../author/_domain/tools'
import s from './Guide.module.css'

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

export function MirageLab() {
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
        <label htmlFor="request">Mirage / tools/call</label>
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
