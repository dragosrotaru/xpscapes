'use client'
import { useEffect, useRef, useState } from 'react'
import {
  MAX_REPLICAS,
  REGISTRY_BRANCH,
  REGISTRY_PROJECT,
  type Attempt,
  type Directory,
  type Recovered,
} from '../_services/recovery'
import { scopeProblem } from '../../downloads/_domain/scope-report'
import { watchDeadline } from '../../../lib/watch-deadline'
import { download } from '@/modules/docs/_components/Tools'
import type { OwnerReview } from '../_services/owner-review'
import { Review, VerifiedOwners, offerNotes, readyToVerify } from './OwnerReview'
import { LaterProofs } from './LaterProofs'
import { useInspection } from './useInspection'
import s from './Recovery.module.css'

type Fields = { file?: File; proof?: File; trust?: File; evidence?: File }
type Props = { inspect: (result: Recovered) => void; reset: () => void; embedded?: boolean }

export function Recovery({ inspect, reset, embedded = false }: Props) {
  const panel = useRef<HTMLDetailsElement>(null)
  const trustInput = useRef<HTMLInputElement>(null)
  const evidenceInput = useRef<HTMLInputElement>(null)
  const { pending, error, scopeError, start, clear } = useInspection()
  const [files, setFiles] = useState<Fields>({})
  const [later, setLater] = useState<File[]>([])
  const [directory, setDirectory] = useState<Directory>()
  const [expired, setExpired] = useState(false)
  const [serverEnded, setServerEnded] = useState(false)
  const validity = useRef<ReturnType<typeof watchDeadline> | undefined>(undefined)
  useEffect(() => () => validity.current?.close(), [])
  const [keys, setKeys] = useState<string[]>([])
  const [releaseId, setId] = useState('')
  const [scapeLater, setScapeLater] = useState<File[]>([])
  const [owners, setOwners] = useState<File>()
  const [review, setReview] = useState<OwnerReview>()
  const [report, setReport] = useState<Attempt[]>([])
  const [result, setResult] = useState<Recovered>()
  useEffect(() => {
    function reveal() {
      if (window.location.hash === '#recover' && panel.current) panel.current.open = true
    }
    reveal()
    window.addEventListener('hashchange', reveal)
    return () => window.removeEventListener('hashchange', reveal)
  }, [])

  // Keep the other choices when a single server reaches its end date.
  useEffect(() => {
    if (!directory?.nodes.length) return
    const next = Math.min(...directory.nodes.map((node) => node.deadline))
    if (next >= directory.deadline) return
    return watchDeadline(next, () => {
      const now = Date.now()
      const nodes = directory.nodes.filter((node) => now < node.deadline)
      const active = new Set(nodes.map((node) => node.nodeKey))
      setKeys((previous) => previous.filter((key) => active.has(key)))
      setReport((previous) => previous.filter((row) => active.has(row.nodeKey)))
      setDirectory((previous) => (previous === directory ? { ...directory, nodes } : previous))
      setServerEnded(true)
    }).close
  }, [directory])

  function resetSearch() {
    setReview(undefined)
    clearResult()
  }
  function clearResult() {
    reset()
    clear()
    setReport([])
    setResult(undefined)
  }
  function resetDirectory() {
    validity.current?.close()
    validity.current = undefined
    setExpired(false)
    setServerEnded(false)
    resetSearch()
    setDirectory(undefined)
    setKeys([])
    setId('')
    setOwners(undefined)
    setScapeLater([])
  }
  function showDirectory(checked: Directory) {
    const watch = watchDeadline(checked.deadline, () => {
      resetDirectory()
      setExpired(true)
    })
    if (watch.current()) {
      validity.current = watch
      setDirectory(checked)
    }
  }
  // A sleeping page can receive a worker result or a click before its timer runs.
  function whileCurrent<T>(done: (item: T) => void) {
    const watch = validity.current
    return (item: T) => {
      if (watch?.current()) done(item)
    }
  }
  function serverReply<T extends { serverDeadline: number }>(accept: (item: T) => void) {
    return whileCurrent((item: T) => {
      if (Date.now() < item.serverDeadline) accept(item)
      else setServerEnded(true)
    })
  }
  const { file, proof, trust, evidence } = files
  const checked =
    file && proof ? { file, proof, ...(trust ? { trust } : {}), ...(evidence ? { evidence } : {}), later } : undefined
  function input(label: string, field: keyof Fields, ref?: React.RefObject<HTMLInputElement | null>) {
    return (
      <label>
        {label}
        <input
          ref={ref}
          type="file"
          accept={field === 'file' ? '.scape' : '.json'}
          onChange={(event) => {
            resetDirectory()
            setFiles({ ...files, [field]: event.target.files?.[0] })
          }}
        />
      </label>
    )
  }
  const validId = /^stmt1:[0-9a-f]{64}$/.test(releaseId)
  const ready = !!checked && !!directory && !!owners && !!keys.length && validId && !pending
  function progress(update: Attempt) {
    if (directory?.nodes.some((node) => node.nodeKey === update.nodeKey && Date.now() < node.deadline))
      setReport((current) => [...current.filter((row) => row.nodeKey !== update.nodeKey), update])
  }
  function find(op: 'recover' | 'serverOwners') {
    if (!ready || !checked || !directory || !owners || !validity.current?.current()) return
    clearResult()
    const search = { files: checked, registryId: directory.id, keys, releaseId, trust: owners, later: scapeLater }
    if (op === 'serverOwners') {
      setReview(undefined)
      start(
        { op, search },
        serverReply((value) => setReview(value)),
        whileCurrent(progress),
      )
      return
    }
    function findCopy(local: OwnerReview) {
      if (!readyToVerify(local)) {
        setReview(local)
        return
      }
      start(
        { op: 'recover', search: { ...search, trust: local.file, notes: offerNotes(local) } },
        serverReply((value) => setResult(value)),
        whileCurrent(progress),
      )
    }
    if (review) findCopy(review)
    else start({ op: 'owners', input: { file: owners } }, whileCurrent(findCopy))
  }

  const problemView = scopeError
    ? scopeProblem(scopeError.problem, { project: REGISTRY_PROJECT, branch: REGISTRY_BRANCH })
    : undefined

  const content = (
    <>
      <div className={s.step}>
        <h3>01 / Check the server list</h3>
        <p>
          A registry is a signed list of servers. Get its package and proof from the people who maintain the list.
          Explorer starts from the built-in first policy for <code>{REGISTRY_PROJECT}</code> /{' '}
          <code>{REGISTRY_BRANCH}</code>. You can add a saved registry trust file or one evidence file (up to 2 MiB).
          These files stay on this device.
        </p>
        <div className={s.fields}>
          {input('Registry package (.scape)', 'file')}
          {input('Registry proof (.json)', 'proof')}
          {input('Saved registry trust file (.json, optional)', 'trust', trustInput)}
          {input('Evidence (.json, optional)', 'evidence', evidenceInput)}
        </div>
        {(trust || evidence) && (
          <div className={s.clears}>
            {trust && (
              <button
                type="button"
                onClick={() => {
                  if (trustInput.current) trustInput.current.value = ''
                  resetDirectory()
                  setFiles({ ...files, trust: undefined })
                }}
              >
                Clear saved trust file
              </button>
            )}
            {evidence && (
              <button
                type="button"
                onClick={() => {
                  if (evidenceInput.current) evidenceInput.current.value = ''
                  resetDirectory()
                  setFiles({ ...files, evidence: undefined })
                }}
              >
                Clear evidence
              </button>
            )}
          </div>
        )}
        <LaterProofs
          subject="registry"
          files={later}
          choose={(selected) => {
            resetDirectory()
            setLater(selected)
          }}
        />
        {pending === 'registry' ? (
          <button type="button" onClick={resetSearch}>
            Cancel check
          </button>
        ) : (
          <button
            type="button"
            disabled={!checked || !!pending}
            onClick={() => {
              resetDirectory()
              if (checked) start({ op: 'registry', files: checked }, showDirectory)
            }}
          >
            {directory ? 'Check registry again' : 'Check registry'}
          </button>
        )}
        <div role="status">
          {pending === 'registry' && <p>Checking registry signatures and dates…</p>}
          {expired && (
            <p>Approval ended: verify again. The registry has expired. Check an updated list before searching again.</p>
          )}
          {directory?.trustIgnored && <p className={s.notice}>{directory.trustIgnored}</p>}
          {directory?.evidenceRefusal && <p className={s.notice}>Evidence file ignored. {directory.evidenceRefusal}</p>}
          {directory && (
            <div className={s.receipt}>
              <strong>
                Verified registry · <bdi>{directory.project}</bdi> / <bdi>{directory.branch}</bdi> · #
                {directory.sequence}
              </strong>
              <span>Use until {new Date(directory.deadline).toUTCString()}</span>
              {directory.usableUntil && <span>Permission ends at {directory.usableUntil}</span>}
              <code>{directory.id}</code>
              <VerifiedOwners
                record={directory}
                saveRegistry={(next) => {
                  if (validity.current?.current()) download(next)
                }}
              />
            </div>
          )}
        </div>
      </div>
      {directory && (
        <div className={s.step}>
          <h3>02 / Choose servers</h3>
          <p>
            Choose up to {MAX_REPLICAS} in the order you want to try them. Each server you contact can see your IP
            address and which release you request. Explorer stops at the first verified copy.
          </p>
          {serverEnded && (
            <p role="status">
              {directory.nodes.length
                ? 'Expired servers were removed. You can use the remaining servers.'
                : 'All servers have expired. Check an updated registry.'}
            </p>
          )}
          <div className={s.servers}>
            {directory.nodes.map((node) => {
              const index = keys.indexOf(node.nodeKey)
              return (
                <label key={node.nodeKey}>
                  <input
                    type="checkbox"
                    checked={index >= 0}
                    disabled={index < 0 && keys.length >= MAX_REPLICAS}
                    onChange={() => {
                      if (!validity.current?.current() || Date.now() >= node.deadline) return
                      resetSearch()
                      setKeys(index < 0 ? [...keys, node.nodeKey] : keys.filter((key) => key !== node.nodeKey))
                    }}
                  />
                  <span>
                    <strong>
                      {index >= 0 && index + 1 + ' · '}
                      <bdi>{node.originHint}</bdi>
                    </strong>
                    <span>
                      <bdi>{node.region}</bdi> · {node.roles.join(', ')} · Until {new Date(node.deadline).toUTCString()}
                    </span>
                    <code>{node.nodeKey}</code>
                  </span>
                </label>
              )
            })}
          </div>
          <h3>03 / Find the exact release</h3>
          <p>
            Use the release ID you saved or got from the creator. The Scape has its own owners. Choose your trust file
            for this Scape to check their signatures locally.
          </p>
          <div className={s.target}>
            <label>
              Release ID
              <input
                type="text"
                placeholder="stmt1:…"
                value={releaseId}
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="off"
                maxLength={100}
                aria-invalid={!!releaseId && !validId}
                onChange={(event) => {
                  resetSearch()
                  setId(event.target.value.trim())
                }}
              />
            </label>
            <label>
              Scape trust file (.json)
              <input
                type="file"
                accept=".json"
                onChange={(event) => {
                  resetSearch()
                  setOwners(event.target.files?.[0])
                }}
              />
            </label>
          </div>
          <LaterProofs
            subject="Scape"
            files={scapeLater}
            choose={(selection) => {
              clearResult()
              setScapeLater(selection)
            }}
          />
          {releaseId && !validId && (
            <p>
              Use <code>stmt1:</code> followed by 64 digits or lowercase letters a to f.
            </p>
          )}
          <p>
            If the owners changed, you can ask the selected servers for public records first. Explorer stops at the
            first matching report, even if the records disagree. Each server you ask can see the branch name. Your files
            stay on this device.
          </p>
          {review && (
            <Review
              review={review}
              busy={!!pending}
              choose={(id) => {
                if (validity.current?.current())
                  start({ op: 'choose', input: { file: review.file }, id }, whileCurrent(download))
              }}
            />
          )}
          {review?.node ? (
            <button type="button" disabled={!!pending} onClick={resetSearch}>
              Discard public records
            </button>
          ) : (
            <button type="button" disabled={!ready} onClick={() => find('serverOwners')}>
              Review public ownership records
            </button>
          )}
          {pending === 'recover' || pending === 'serverOwners' || pending === 'owners' ? (
            <button type="button" onClick={clearResult}>
              Cancel search
            </button>
          ) : (
            <button
              type="button"
              disabled={!ready || (!!review && !readyToVerify(review))}
              onClick={() => find('recover')}
            >
              {review?.node ? 'Find verified copy with reviewed records' : 'Find verified copy'}
            </button>
          )}
          <div role="status">
            {(pending === 'recover' || pending === 'serverOwners') && !report.length && (
              <p>Rechecking registry dates…</p>
            )}
            {report.map((row) => (
              <p key={row.nodeKey}>
                <bdi>{row.origin}</bdi> · <code>{row.nodeKey.slice(9, 17)}</code> · {row.message}
              </p>
            ))}
            {result && (
              <div className={s.receipt}>
                <strong>
                  <bdi>{result.source.listing.project}</bdi> / <bdi>{result.source.listing.branch}</bdi> · #
                  {result.source.listing.sequence}
                </strong>
                <code>{result.original.id}</code>
                <button
                  type="button"
                  onClick={() => {
                    if (validity.current?.current()) inspect(result)
                  }}
                >
                  Inspect verified copy
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {scopeError && problemView ? (
        <div role="alert" className={s.scopeError}>
          {scopeError.trustIgnored && <p className={s.notice}>{scopeError.trustIgnored}</p>}
          {scopeError.evidenceRefusal && (
            <p className={s.notice}>Evidence file ignored. {scopeError.evidenceRefusal}</p>
          )}
          <p className={s.error}>
            <strong>
              {scopeError.problem.code === 'D-USABLE' ? 'Approval ended: verify again' : problemView.label}
            </strong>
          </p>
          <p>{problemView.note}</p>
          <dl className={s.details}>
            {Object.entries(problemView.values).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        error && (
          <p role="alert" className={s.error}>
            {error}
          </p>
        )
      )}
    </>
  )

  if (embedded) {
    return (
      <section id="recover" className={s.recovery} aria-label="Recover a Scape from a backup server list">
        <p className={s.eyebrow}>Backup recovery</p>
        <h3 className={s.heading}>Recover a Scape from a backup server list</h3>
        {content}
      </section>
    )
  }

  return (
    <details
      id="recover"
      ref={panel}
      className={s.recovery}
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          if (pending) clearResult()
          else reset()
        }
      }}
    >
      <summary>
        <strong>Recover a Scape from a backup server list</strong>
        <span>Backup recovery</span>
      </summary>
      {content}
    </details>
  )
}
