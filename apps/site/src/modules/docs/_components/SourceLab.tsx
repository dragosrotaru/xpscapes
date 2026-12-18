'use client'

import { useState } from 'react'
import type { SourceExamples } from '../_domain/source-examples'
import s from './Labs.module.css'

const choices = [
  ['original', 'Original'],
  ['notes', 'Edit notes'],
  ['rename', 'Rename file'],
  ['tempo', 'Change tempo'],
] as const

const explanation = {
  original: 'Both the repository and the package include the tempo file. Only the repository includes the notes.',
  notes: 'Jane edited a file she left out of the package. Only the source tree ID changes.',
  rename: 'The words stayed the same. The new path changes the source tree ID.',
  tempo: 'The tempo file belongs to both sets of files, so both IDs change.',
}

export function SourceLab({ examples }: { examples: SourceExamples }) {
  const [choice, select] = useState<keyof SourceExamples>('original')
  const { original } = examples
  const current = examples[choice]
  const result = choice === 'original' ? 'Original' : 'Unchanged'
  return (
    <div className={s.lab}>
      <div className={s.caption}>Which ID changes?</div>
      <div className={`${s.choices} ${s.variants}`} role="group" aria-label="Try a change to Iris">
        {choices.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={choice === key} onClick={() => select(key)}>
            {label}
          </button>
        ))}
      </div>
      <div className={s.result}>
        <div className={s.timeline} aria-live="polite">
          <div data-changed={current.package !== original.package}>
            Scape package ID<strong>{current.package === original.package ? result : 'Changed'}</strong>
          </div>
          <div data-changed={current.source !== original.source}>
            Source tree ID<strong>{current.source === original.source ? result : 'Changed'}</strong>
          </div>
        </div>
        <p>
          <code>{current.path}</code> · {current.note}
        </p>
        <p>
          <code>content/tempo.pal</code> · {current.tempo} BPM
        </p>
        <p>{explanation[choice]}</p>
        <details className={s.changeIds}>
          <summary>Show the full IDs</summary>
          <p>
            Scape package
            <br />
            <code>{current.package}</code>
          </p>
          <p>
            Source tree
            <br />
            <code>{current.source}</code>
          </p>
        </details>
      </div>
    </div>
  )
}
