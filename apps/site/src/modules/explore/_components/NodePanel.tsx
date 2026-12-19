'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import { useEffect, useRef, useState } from 'react'
import type { Catalog, Release } from '../_services/catalog'
import { nodeApi } from '../_services/node-api'
import { nodeStatus } from '../_services/status'
import { readVenues, type Venue } from '../_services/venues'
import styles from './Explorer.module.css'
import s from './NodePanel.module.css'

function useRead<T>() {
  const current = useRef<AbortController | null>(null)
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(
    () => () => {
      current.current?.abort()
      current.current = null
    },
    [],
  )
  function reset() {
    current.current?.abort()
    current.current = null
    setPending(false)
    setData(undefined)
    setError('')
  }
  async function run(read: (signal: AbortSignal) => Promise<T>) {
    reset()
    const task = new AbortController()
    current.current = task
    setPending(true)
    const timer = setTimeout(() => task.abort(), 20000)
    try {
      const value = await read(task.signal)
      task.signal.throwIfAborted()
      if (current.current === task) setData(value)
    } catch (e) {
      if (current.current === task)
        setError(
          task.signal.aborted
            ? 'The node took too long to respond.'
            : e instanceof Error && e.name === 'Error'
              ? e.message
              : 'The check failed. Check your connection and browser support for Ed25519.',
        )
    } finally {
      clearTimeout(timer)
      if (current.current === task) {
        current.current = null
        setPending(false)
      }
    }
  }
  return { data, error, pending, reset, run }
}

function Proof({ origin }: { origin: string }) {
  const [key, setKey] = useState('')
  const { data, error, pending, reset, run } = useRead<Awaited<ReturnType<typeof nodeStatus>>>()
  return (
    <details className={s.panel}>
      <summary>
        <strong>Check this node</strong>
        <span>Identity</span>
      </summary>
      <p>
        Your browser asks the node to sign a new random value, then checks its operator and removal notices. To confirm
        a specific node, enter a key ID you received separately.
      </p>
      <form
        className={s.check}
        onSubmit={(e) => {
          e.preventDefault()
          void run((signal) => nodeStatus(origin, key, signal))
        }}
      >
        <label>
          Expected node ID (optional)
          <input
            type="text"
            value={key}
            maxLength={96}
            spellCheck={false}
            autoComplete="off"
            placeholder="nodekey1:…"
            onChange={(e) => {
              reset()
              setKey(e.target.value)
            }}
          />
        </label>
        {pending ? (
          <button type="button" onClick={reset}>
            Cancel check
          </button>
        ) : (
          <button type="submit">Check signature</button>
        )}
      </form>
      <div role="status">
        {pending && <p>Checking signed records…</p>}
        {error && <p className={styles.error}>{error}</p>}
        {data && (
          <>
            <p>
              <strong className={s.good}>
                {data.live.matched ? 'Expected key matched.' : 'Signature valid. No expected key supplied.'}
              </strong>{' '}
              This checks the response at the time shown. Check each release separately.
            </p>
            <dl>
              <dt>Node ID</dt>
              <dd>
                <code>{data.live.nodeKey}</code>
              </dd>
              <dt>Signed at</dt>
              <dd>{data.live.issued}</dd>
              {data.info && (
                <>
                  <dt>Operator ID</dt>
                  <dd>
                    <code>{data.info.person}</code>
                  </dd>
                  <dt>Statement</dt>
                  <dd>Signature checked · expires {data.info.expires}</dd>
                  <dt>Region</dt>
                  <dd>
                    <bdi>{data.info.region}</bdi>
                  </dd>
                  <dt>Roles</dt>
                  <dd>{data.info.roles.join(', ')}</dd>
                </>
              )}
            </dl>
            {data.warning && <p className={s.notice}>{data.warning}</p>}
            {data.removed && (
              <>
                <p>
                  Signed removal notices returned by this node: {data.removed.length}. The node can withhold newer
                  records.
                </p>
                {data.removed.length > 0 && (
                  <ul className={s.list}>
                    {data.removed.map((n) => (
                      <li key={n.id}>
                        <strong>{n.targetKind}</strong> · {n.issued}
                        <code>{n.targetId}</code>
                        {n.reason && (
                          <p>
                            <bdi>{n.reason}</bdi>
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </>
        )}
      </div>
    </details>
  )
}

type Props = {
  catalog: Catalog
  busy: boolean
  inspect: (release: Release) => void
  active?: Release
  error?: string
  cancel: () => void
}

function Shelf({ venue, props }: { venue: Venue; props: Props }) {
  const releases = props.catalog.repos.flatMap((repo) => repo.releases)
  return (
    <details className={s.shelf}>
      <summary>
        <strong>
          <bdi>{venue.title}</bdi>
        </strong>
        <span>{venue.items.length} picks</span>
      </summary>
      {venue.description && (
        <p>
          <bdi>{venue.description}</bdi>
        </p>
      )}
      <p>
        Issue {venue.sequence + 1} · Curator signature checked · expires {venue.expires}
      </p>
      <dl>
        <dt>Curator</dt>
        <dd>
          <code>{venue.curator}</code>
        </dd>
        <dt>Venue</dt>
        <dd>
          <code>{venue.id}</code>
        </dd>
      </dl>
      <ul className={s.list}>
        {venue.items.map((item) => {
          const release = releases.find(
            (r) =>
              r.id === item.release &&
              r.manifest === item.manifest &&
              r.project === item.project &&
              r.branch === item.branch,
          )
          return (
            <li key={item.release}>
              <strong>
                <bdi>{item.title ?? item.project}</bdi>
              </strong>
              {item.topic && (
                <>
                  {' '}
                  · <bdi>{item.topic}</bdi>
                </>
              )}
              {item.note && (
                <p>
                  <bdi>{item.note}</bdi>
                </p>
              )}
              {!item.ownershipConfirmed && <p className={s.notice}>Curator’s pick · Author unconfirmed</p>}
              <p>Listed author</p>
              <code>{item.author}</code>
              <p>
                Release on <bdi>{item.branch}</bdi>
              </p>
              <code>{item.release}</code>
              {release ? (
                <>
                  {props.active === release && props.busy ? (
                    <button onClick={props.cancel}>Cancel download</button>
                  ) : (
                    <button disabled={props.busy} onClick={() => props.inspect(release)}>
                      Inspect release
                    </button>
                  )}
                  {props.active === release && props.error && (
                    <p role="alert" className={styles.error}>
                      {props.error}
                    </p>
                  )}
                </>
              ) : (
                <p>This catalog has no matching release.</p>
              )}
            </li>
          )
        })}
      </ul>
    </details>
  )
}

export function NodePanel(props: Props) {
  const { data, error, pending, reset, run } = useRead<Awaited<ReturnType<typeof readVenues>> & { first: boolean }>()
  const origin = props.catalog.origin
  function browse(cursor?: string) {
    void run(async (signal) => ({
      ...(await readVenues(nodeApi(origin, signal, 'venues').read, Date.now(), cursor)),
      first: cursor === undefined,
    }))
  }
  return (
    <>
      <Proof origin={origin} />
      <details className={s.panel}>
        <summary>
          <strong>Curated venues</strong>
          <span>Discovery</span>
        </summary>
        <p>
          A venue is a collection of releases. Explorer checks up to 12 collections at a time. It verifies the curator’s
          signature on every issue, starting with the first. Check each release separately to confirm the author.
        </p>
        {pending ? (
          <button onClick={reset}>Cancel</button>
        ) : (
          <>
            <button onClick={() => browse()}>
              {!data ? 'Browse venues' : data.first ? 'Refresh venues' : 'Back to first page'}
            </button>
            {data?.nextCursor && <button onClick={() => browse(data.nextCursor ?? undefined)}>Next collections</button>}
          </>
        )}
        <div role="status">
          {pending && <p>Checking venue signatures…</p>}
          {error && <p className={styles.error}>{error}</p>}
          {data && (
            <p>
              {data.venues.length} shown · {data.omitted} skipped. Explorer hides expired collections and any history it
              cannot verify.
            </p>
          )}
        </div>
        {data?.venues.map((v) => (
          <Shelf key={v.id} venue={v} props={props} />
        ))}
      </details>
    </>
  )
}
