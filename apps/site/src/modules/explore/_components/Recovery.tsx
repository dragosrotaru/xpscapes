'use client'
import { useEffect, useRef, useState } from 'react'
import { MAX_REPLICAS, type Attempt, type Directory, type Recovered } from '../_services/recovery'
import { download } from '@/modules/docs/_components/Tools'
import type { OwnerReview } from '../_services/owner-review'
import { Review, VerifiedOwners, offerNotes, readyToVerify } from './OwnerReview'
import { LaterProofs } from './LaterProofs'
import { useInspection } from './useInspection'
import s from './Recovery.module.css'

type Fields = { file?: File; proof?: File; trust?: File }
type Props = { inspect: (result: Recovered) => void; reset: () => void }

export function Recovery({ inspect, reset }: Props) {
  const panel = useRef<HTMLDetailsElement>(null)
  const { pending, error, start, clear } = useInspection()
  const [files, setFiles] = useState<Fields>({})
  const [later, setLater] = useState<File[]>([])
  const [directory, setDirectory] = useState<Directory>()
  const [keys, setKeys] = useState<string[]>([])
  const [releaseId, setId] = useState('')
  const [scapeLater, setScapeLater] = useState<File[]>([])
  const [owners, setOwners] = useState<File>()
  const [registryReview, setRegistryReview] = useState<OwnerReview>()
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
    resetSearch()
    setRegistryReview(undefined)
    setDirectory(undefined)
    setKeys([])
    setId('')
    setOwners(undefined)
    setScapeLater([])
  }
  const { file, proof, trust } = files
  const checked = file && proof && trust ? { file, proof, trust, later } : undefined
  function input(label: string, field: keyof Fields) {
    return (
      <label>
        {label}
        <input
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
  const progress = (update: Attempt) =>
    setReport((current) => [...current.filter((row) => row.nodeKey !== update.nodeKey), update])
  function find(op: 'recover' | 'serverOwners') {
    if (!ready || !checked || !directory || !owners) return
    clearResult()
    const search = { files: checked, registryId: directory.id, keys, releaseId, trust: owners, later: scapeLater }
    if (op === 'serverOwners') {
      setReview(undefined)
      start({ op, search }, setReview, progress)
      return
    }
    function findCopy(local: OwnerReview) {
      if (!readyToVerify(local)) {
        setReview(local)
        return
      }
      start({ op: 'recover', search: { ...search, trust: local.file, notes: offerNotes(local) } }, setResult, progress)
    }
    if (review) findCopy(review)
    else start({ op: 'owners', input: { file: owners } }, findCopy)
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
        <strong>Recover a Scape from another server</strong>
      </summary>
      <div className={s.step}>
        <h3>01 / Check the server list</h3>
        <p>
          A registry is a signed list of servers. Get its package and proof from the people who maintain the list. Use a
          trust file whose owners you checked separately. These files stay on this device.
        </p>
        <div className={s.fields}>
          {input('Registry package (.scape)', 'file')}
          {input('Registry proof (.json)', 'proof')}
          {input('Registry trust file (.json)', 'trust')}
        </div>
        <LaterProofs
          subject="registry"
          files={later}
          choose={(selected) => {
            resetDirectory()
            setLater(selected)
          }}
        />
        {registryReview && (
          <Review
            review={registryReview}
            busy={!!pending}
            choose={(id) => start({ op: 'choose', input: { file: registryReview.file }, id }, download)}
          />
        )}
        {pending === 'registry' || (pending === 'owners' && !directory) ? (
          <button type="button" onClick={resetSearch}>
            Cancel check
          </button>
        ) : (
          <button
            type="button"
            disabled={!checked || !!pending || !!registryReview}
            onClick={() => {
              resetDirectory()
              if (checked)
                start({ op: 'owners', input: { file: checked.trust } }, (reading) => {
                  if (!readyToVerify(reading)) setRegistryReview(reading)
                  else start({ op: 'registry', files: { ...checked, trust: reading.file } }, setDirectory)
                })
            }}
          >
            {directory ? 'Check registry again' : 'Check registry'}
          </button>
        )}
        <div role="status">
          {pending === 'registry' && <p>Checking registry signatures and dates…</p>}
          {directory && (
            <div className={s.receipt}>
              <strong>
                Verified registry · <bdi>{directory.project}</bdi> / <bdi>{directory.branch}</bdi> · #
                {directory.sequence}
              </strong>
              <span>Expires {new Date(directory.expires).toUTCString()}</span>
              <code>{directory.id}</code>
              <VerifiedOwners record={directory} registry />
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
                      <bdi>{node.region}</bdi> · {node.roles.join(', ')} · Until {new Date(node.expires).toUTCString()}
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
              choose={(id) => start({ op: 'choose', input: { file: review.file }, id }, download)}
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
                <button type="button" onClick={() => inspect(result)}>
                  Inspect verified copy
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className={s.error}>
          {error}
        </p>
      )}
    </details>
  )
}
