'use client'
import { useEffect, useId, useRef, useState } from 'react'
import { readExpressions, type Match, type Catalog, type Release } from '../_services/catalog'
import styles from './Explorer.module.css'

const size = 12
type Props = {
  catalog: Catalog
  busy: boolean
  active?: Release
  error?: string
  inspect: (item: Match) => void
  cancel: () => void
}

export function Expressions({ catalog, busy, active, error, inspect, cancel }: Props) {
  const input = useId()
  const [index, setIndex] = useState<Awaited<ReturnType<typeof readExpressions>>>()
  const [loading, setLoading] = useState(false)
  const [problem, setProblem] = useState('')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [selected, select] = useState<Match>()
  const current = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      current.current?.abort()
      current.current = null
    },
    [],
  )
  function stop() {
    current.current?.abort()
    current.current = null
    setLoading(false)
  }
  async function read() {
    stop()
    setProblem('')
    setLoading(true)
    const request = new AbortController()
    current.current = request
    const timeout = setTimeout(() => request.abort(), 15000)
    try {
      const data = await readExpressions(catalog, request.signal)
      request.signal.throwIfAborted()
      setIndex(data)
    } catch (reason) {
      if (current.current === request)
        setProblem(
          request.signal.aborted
            ? 'The node took too long to respond.'
            : reason instanceof Error
              ? reason.message
              : 'Cannot read the list of parts.',
        )
    } finally {
      clearTimeout(timeout)
      if (current.current === request) stop()
    }
  }
  const search = query.toLowerCase().trim()
  const matches =
    index?.matches.filter((item) =>
      [
        item.id,
        item.entry,
        item.repo,
        item.release.project,
        item.release.gitBranch,
        item.release.branch,
        item.release.title ?? '',
      ].some((label) => label.toLowerCase().includes(search)),
    ) ?? []
  return (
    <section className={styles.parts} aria-label="Shared parts">
      <h3>Find a part to reuse</h3>
      {!index ? (
        <>
          <p>
            Look for a synth, a picture or another expression. You can also search for a part ID that starts with{' '}
            <code>closure2:</code>.
          </p>
          <div className={styles.controls}>
            {loading ? (
              <>
                <button onClick={stop}>Cancel</button>
                <span role="status">Reading the list…</span>
              </>
            ) : (
              <button disabled={busy} onClick={read}>
                Browse expressions
              </button>
            )}
          </div>
          {problem && (
            <p className={styles.error} role="alert">
              {problem} You can still inspect a release below.
            </p>
          )}
        </>
      ) : (
        <>
          <p>
            Several releases can share the same part. Choose a source to download its package and proof. Explorer checks
            the part ID against the files. Check owner approval to include the project, branch and release in the source
            credit.
          </p>
          <label htmlFor={input}>Part name, ID, project or branch</label>
          <div className={styles.controls}>
            <input
              id={input}
              type="search"
              value={query}
              maxLength={512}
              onChange={(e) => {
                setQuery(e.target.value)
                setPage(0)
              }}
              placeholder="synth, control/glow, closure2:…"
            />
          </div>
          <p role="status">
            {matches.length
              ? 'Showing ' +
                (page * size + 1) +
                '–' +
                Math.min((page + 1) * size, matches.length) +
                ' of ' +
                matches.length
              : 'No matching parts.'}
          </p>
          {!!index.omitted && (
            <p>Skipped {index.omitted} listings with no matching release in this catalog. Reconnect to refresh it.</p>
          )}
          <ul>
            {matches.slice(page * size, (page + 1) * size).map((item) => (
              <li key={item.id + item.release.proofUrl + '/' + item.entry}>
                <div>
                  <strong>{item.entry}</strong>
                  <span>
                    {item.release.title && (
                      <>
                        <bdi>{item.release.title}</bdi> ·{' '}
                      </>
                    )}
                    <bdi>{item.repo}</bdi> · <bdi>{item.release.gitBranch}</bdi> · #{item.release.sequence}
                  </span>
                  <span>
                    Project <bdi>{item.release.project}</bdi> · Release branch <bdi>{item.release.branch}</bdi>
                  </span>
                  <code>{item.id}</code>
                </div>
                <button
                  disabled={busy}
                  onClick={() => {
                    select(item)
                    inspect(item)
                  }}
                >
                  Inspect part
                </button>
              </li>
            ))}
          </ul>
          {selected && active === selected.release && (
            <div className={styles.controls}>
              {error ? (
                <p role="alert" className={styles.error}>
                  {error}
                </p>
              ) : (
                <>
                  <button onClick={cancel}>Cancel</button>
                  <p role="status">Loading {selected.entry}…</p>
                </>
              )}
            </div>
          )}
          {matches.length > size && (
            <div className={styles.controls}>
              {page > 0 && <button onClick={() => setPage(page - 1)}>Previous parts</button>}
              {(page + 1) * size < matches.length && <button onClick={() => setPage(page + 1)}>More parts</button>}
            </div>
          )}
        </>
      )}
    </section>
  )
}
