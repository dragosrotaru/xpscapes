'use client'
import { useState } from 'react'
import { encodeReference } from '../../../../../../packages/scape-core/src/modules/package/_domain/reuse'
import { download } from '@/modules/docs/_components/Tools'
import type { Inspection, compareSource } from '../_services/inspect'
import { useInspection } from './useInspection'
import s from './Inspect.module.css'

function Compare({ view, name }: { view: Inspection; name: string }) {
  const [result, show] = useState<Awaited<ReturnType<typeof compareSource>>>()
  const { pending, error, start, clear } = useInspection()
  return (
    <div className={s.compare}>
      <label>
        Compare with the original package
        <input
          type="file"
          accept=".scape"
          onChange={(e) => {
            const original = e.target.files?.[0]
            clear()
            show(undefined)
            if (original) start({ op: 'compare', source: { file: view.file, pin: view.id }, name, original }, show)
          }}
        />
      </label>
      {pending && (
        <p role="status">
          Comparing files… <button onClick={clear}>Cancel</button>
        </p>
      )}
      {error && <p role="alert">Cannot compare this part. {error}</p>}
      {result && (
        <div role="status">
          <p>
            The original package matches the recorded package ID.{' '}
            {result.sameId ? 'The part ID is the same.' : 'The part ID changed.'}
          </p>
          {!result.changed.length && !result.added.length && !result.removed.length ? (
            <p>All files for this part have the same names and bytes.</p>
          ) : (
            <ul className={s.paths}>
              {result.changed.map((path) => (
                <li key={path}>
                  Changed · <code>{path}</code>
                </li>
              ))}
              {result.removed.map((path) => (
                <li key={path}>
                  Only in the original part · <code>{path}</code>
                </li>
              ))}
              {result.added.map((path) => (
                <li key={path}>
                  Only in the current part · <code>{path}</code>
                </li>
              ))}
            </ul>
          )}
          <small>This checks the files for the part. The receiving Scape can supply different settings.</small>
        </div>
      )}
    </div>
  )
}

export function Records({ view, choose }: { view: Inspection; choose: (name: string) => void }) {
  const { credits, invalid } = view.sources
  const [query, filter] = useState('')
  const [comparing, set] = useState('')
  const [limit, more] = useState(12)
  if (!credits.length && !invalid.length) return null
  const matches = credits.filter(({ reference: r }) =>
    [r.entry, r.closure, r.manifest, r.mode === '@dynamic' ? r.project : ''].some((v) =>
      v.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  )
  return (
    <details
      className={s.disclosure}
      onToggle={(e) => {
        if (!e.currentTarget.open) set('')
      }}
    >
      <summary>
        Source credits · {credits.length}
        {invalid.length ? ' · Check records' : ''}
      </summary>
      <p>
        The author included these references. A reference records an earlier part. The copy here may have changed. Check
        the original package and its approval separately.
      </p>
      {invalid.length > 0 && (
        <p role="alert">
          Could not check {invalid.length} source {invalid.length === 1 ? 'record' : 'records'}. The first is{' '}
          <code>{invalid[0]}</code>. Check the file name and contents before you reuse the package.
        </p>
      )}
      {credits.length > 12 && (
        <label>
          Search credits
          <input
            type="search"
            value={query}
            onChange={(e) => {
              filter(e.target.value)
              more(12)
            }}
          />
        </label>
      )}
      {matches.slice(0, limit).map(({ name, reference: r }) => {
        const present =
          view.content?.entries.some((e) => e.name === r.entry) || view.content?.assets.some((a) => a.name === r.entry)
        return (
          <article key={name}>
            <h3>{r.entry}</h3>
            <p>
              Part ID <code>{r.closure}</code>
              <br />
              Source package <code>{r.manifest}</code>
            </p>
            {r.mode === '@dynamic' && (
              <p>
                Recorded release · <bdi>{r.project}</bdi> · <bdi>{r.branch}</bdi> · #{r.sequence}
                <br />
                <code>{r.release}</code>
              </p>
            )}
            <div className={s.actions}>
              {present && (
                <button className={s.action} onClick={() => choose(r.entry)}>
                  Inspect current part
                </button>
              )}
              <button
                className={s.action}
                onClick={() => download(new File([encodeReference(r)], name, { type: 'application/json' }))}
              >
                Save source record
              </button>
              {present && (
                <button
                  className={s.action}
                  aria-expanded={comparing === name}
                  onClick={() => set(comparing === name ? '' : name)}
                >
                  {comparing === name ? 'Close comparison' : 'Compare files'}
                </button>
              )}
            </div>
            {comparing === name && <Compare view={view} name={name} />}
          </article>
        )
      })}
      {limit < matches.length && <button onClick={() => more(limit + 12)}>More credits</button>}
      {!matches.length && !!query && <p>No matching credits.</p>}
    </details>
  )
}
