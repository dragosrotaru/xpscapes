import { useEffect, useRef, useState } from 'react'
import { nodeApi } from '../_services/node-api'
import type { Catalog } from '../_services/catalog'
import styles from './Explorer.module.css'

type Branch = Catalog['repos'][number]['branches'][number]
type Response = Awaited<ReturnType<ReturnType<typeof nodeApi>['ownership']>>
type Summary = Pick<Response, 'report' | 'forked' | 'logsLeftOut'> & { records: number; logs: number }

export function LogsLeftOut({ people, className }: { people: readonly string[]; className?: string }) {
  if (!people.length) return null
  return (
    <div className={className}>
      <p>
        The node left out some key histories to keep the reply small. Ask these people for any histories you still need.
      </p>
      <details>
        <summary>People whose key histories were left out ({people.length})</summary>
        <ul>
          {people.map((person) => (
            <li key={person}>
              <code>{person}</code>
            </li>
          ))}
        </ul>
      </details>
    </div>
  )
}

function Report({ summary }: { summary: Summary }) {
  const { report, forked, records, logs } = summary
  return (
    <>
      {report.status === 'unknown' && <p>The node could not identify the current owners.</p>}
      {report.status === 'conflict' && (
        <>
          <p>
            The node reports competing decisions about who can approve releases at version {report.version}. Check with
            the owners before you choose.
          </p>
          <dl>
            {report.previousPolicy && (
              <>
                <dt>Last shared policy</dt>
                <dd>
                  <code>{report.previousPolicy}</code>
                </dd>
              </>
            )}
            <dt>Rival records</dt>
            <dd>
              {report.ids.map((id) => (
                <code key={id}>{id}</code>
              ))}
            </dd>
          </dl>
        </>
      )}
      {report.status === 'current' && (
        <>
          <p>
            {report.version === 1
              ? 'The node still uses the first set of approval rules.'
              : 'The node says the approval rules have changed.'}{' '}
            It reports version {report.version}.
          </p>
          <dl>
            <dt>Policy on node</dt>
            <dd>
              <code>{report.policy}</code>
            </dd>
            {report.rotation && (
              <>
                <dt>Change ID</dt>
                <dd>
                  <code>{report.rotation}</code>
                </dd>
              </>
            )}
            {report.operatorChoices.length > 0 && (
              <>
                <dt>Operator choices</dt>
                <dd>
                  {report.operatorChoices.map((id) => (
                    <code key={id}>{id}</code>
                  ))}
                </dd>
              </>
            )}
          </dl>
        </>
      )}
      <p>
        The node sent {records} ownership {records === 1 ? 'record' : 'records'} and {logs} key{' '}
        {logs === 1 ? 'log' : 'logs'}. A key log lists the devices a person has authorized or removed.
      </p>
      <LogsLeftOut people={summary.logsLeftOut} />
      {forked.length > 0 && (
        <>
          <p>The node has conflicting copies of these key logs. Ask each person to confirm their copy.</p>
          <ul>
            {forked.map(({ person, at }) => (
              <li key={person}>
                <code>{person}</code> · Entry {at}
              </li>
            ))}
          </ul>
        </>
      )}
      <p>
        This report is unverified. The operator’s choices stay separate from yours. To check a release, select{' '}
        <strong>Inspect files</strong> and use your own trust file.
      </p>
    </>
  )
}

export function Ownership({ origin, repo, branch }: { origin: string; repo: string; branch: Branch }) {
  const active = useRef<AbortController | null>(null)
  const [summary, show] = useState<Summary>()
  const [error, fail] = useState(false)
  const [busy, pending] = useState(false)

  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )
  function clear() {
    active.current?.abort()
    active.current = null
    pending(false)
    fail(false)
    show(undefined)
  }
  async function load() {
    clear()
    const controller = new AbortController()
    active.current = controller
    pending(true)
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const { report, forked, logsLeftOut, offered } = await nodeApi(origin, controller.signal).ownership(repo, branch)
      controller.signal.throwIfAborted()
      // Retain only the summary. Nothing the node sends here becomes part of the visitor's trust file.
      show({ report, forked, logsLeftOut, records: offered.changes.length, logs: offered.logs.length })
    } catch {
      if (active.current === controller) fail(true)
    } finally {
      clearTimeout(timer)
      if (active.current === controller) {
        active.current = null
        pending(false)
      }
    }
  }
  return (
    <div className={styles.ownership}>
      <button type="button" onClick={busy || summary ? clear : () => void load()}>
        {busy ? 'Cancel report' : summary ? 'Close report' : 'Read node’s ownership report'}
      </button>
      <div role="status">
        {busy && <p>Reading the node’s report…</p>}
        {error && (
          <p className={styles.error}>
            Could not read a matching report. Refresh the catalog or check whether this node shares ownership records.
          </p>
        )}
        {summary && <Report summary={summary} />}
      </div>
    </div>
  )
}
