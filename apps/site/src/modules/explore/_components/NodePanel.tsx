'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import { useEffect, useRef, useState } from 'react'
import type { OfficialNode } from '../_domain/official-nodes'
import { nodeStatus } from '../_services/status'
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

type Props = {
  origin: string
  officialNode?: OfficialNode
  initialProof?: ProofData
}

export function NodePanel({ origin, officialNode, initialProof }: Props) {
  const [key, setKey] = useState(officialNode?.nodeKey ?? '')
  const [manual, setManual] = useState(false)
  const { data, error, pending, reset, run } = useRead<ProofData>()
  const displayed = manual ? data : (data ?? initialProof)

  return (
    <section className={s.panel} aria-label="Node Ed25519 signature verification">
      <p className={s.eyebrow}>Node Signature Check</p>
      <h3 className={s.heading}>Verify node identity ({officialNode ? officialNode.name : origin})</h3>
      <p className={s.intro}>
        Your browser asks this node to sign a fresh random challenge, then checks its operator statement and removal
        notices. For official nodes, the pinned Ed25519 key is filled in automatically.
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
          <button type="button" className={styles.secondaryBtn} onClick={reset}>
            Cancel check
          </button>
        ) : (
          <button type="submit" className={styles.primaryBtn}>
            {displayed ? 'Re-check signature' : 'Check signature'}
          </button>
        )}
      </form>
      <div role="status" className={s.status}>
        {pending && <p>Checking signed records…</p>}
        {error && <p className={styles.error}>{error}</p>}
        {displayed && (
          <>
            <p>
              <strong className={s.good}>
                {displayed.live.matched ? 'Expected key matched.' : 'Signature valid. No expected key supplied.'}
              </strong>{' '}
              This confirms the node’s identity right now. Individual releases are verified separately.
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
    </section>
  )
}
