'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import { useEffect, useRef, useState } from 'react'
import type { OfficialNode } from '../_domain/official-nodes'
import type { Catalog, Release } from '../_services/catalog'
import { nodeApi } from '../_services/node-api'
import { nodeStatus } from '../_services/status'
import { readVenues, type Venue } from '../_services/venues'
import styles from './Explorer.module.css'
import s from './NodePanel.module.css'

type ProofData = Awaited<ReturnType<typeof nodeStatus>>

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

function Proof({
  origin,
  officialNode,
  initialProof,
}: {
  origin: string
  officialNode?: OfficialNode
  initialProof?: ProofData
}) {
  const [key, setKey] = useState(officialNode?.nodeKey ?? '')
  const [manual, setManual] = useState(false)
  const { data, error, pending, reset, run } = useRead<ProofData>()
  const displayed = manual ? data : (data ?? initialProof)

  return (
    <details className={s.panel}>
      <summary>
        <strong>Verify node signature &amp; details</strong>
        <span>{displayed?.live.matched ? 'Verified' : 'Ed25519 check'}</span>
      </summary>
      <p>
        Your browser asks this node to sign a fresh random challenge, then checks its operator statement and removal
        notices. For official nodes, the pinned key is filled in automatically.
      </p>
      <form
        className={s.check}
        onSubmit={(e) => {
          e.preventDefault()
          setManual(true)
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
              setManual(true)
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
          <button type="submit">{displayed ? 'Re-check signature' : 'Check signature'}</button>
        )}
      </form>
      <div role="status">
        {pending && <p>Checking signed records…</p>}
        {error && <p className={styles.error}>{error}</p>}
        {displayed && (
          <>
            <p>
              <strong className={s.good}>
                {displayed.live.matched ? 'Expected key matched.' : 'Signature valid. No expected key supplied.'}
              </strong>{' '}
              This confirms the node’s identity right now. Check individual releases separately.
            </p>
            <dl>
              <dt>Node ID</dt>
              <dd>
                <code>{displayed.live.nodeKey}</code>
              </dd>
              <dt>Signed at</dt>
              <dd>{displayed.live.issued}</dd>
              {displayed.info && (
                <>
                  <dt>Operator ID</dt>
                  <dd>
                    <code>{displayed.info.person}</code>
                  </dd>
                  <dt>Statement</dt>
                  <dd>Signature checked · expires {displayed.info.expires}</dd>
                  <dt>Region</dt>
                  <dd>
                    <bdi>{displayed.info.region}</bdi>
                  </dd>
                  <dt>Roles</dt>
                  <dd>{displayed.info.roles.join(', ')}</dd>
                </>
              )}
            </dl>
            {displayed.warning && <p className={s.notice}>{displayed.warning}</p>}
            {displayed.removed && (
              <>
                <p>
                  Signed removal notices returned by this node: {displayed.removed.length}. The node can withhold newer
                  records.
                </p>
                {displayed.removed.length > 0 && (
                  <ul className={s.list}>
                    {displayed.removed.map((n) => (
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
  officialNode?: OfficialNode
  initialProof?: ProofData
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
      <Proof origin={origin} officialNode={props.officialNode} initialProof={props.initialProof} />
      <details className={s.panel}>
        <summary>
          <strong>Curated collections</strong>
          <span>Venues</span>
        </summary>
        <p>
          Browse signed collections curated on this node. Explorer verifies the curator’s signature on every issue and
          hides expired or unverified lists.
        </p>
        {pending ? (
          <button onClick={reset}>Cancel</button>
        ) : (
          <>
            <button onClick={() => browse()}>
              {!data ? 'Browse collections' : data.first ? 'Refresh collections' : 'Back to first page'}
            </button>
            {data?.nextCursor && <button onClick={() => browse(data.nextCursor ?? undefined)}>Next collections</button>}
          </>
        )}
        <div role="status">
          {pending && <p>Checking collection signatures…</p>}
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
