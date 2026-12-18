'use client'

import { useEffect, useId, useRef, useState } from 'react'
import {
  readCatalog,
  readRelease,
  withReportSource,
  type Catalog,
  type Release,
  type ListedPart,
} from '../_services/catalog'
import styles from './Explorer.module.css'
import { NodePanel } from './NodePanel'
import { Expressions } from './Expressions'
import { Ownership } from './Ownership'

type Action = (file: File, proof: File, pin: string, listing: Release, part?: ListedPart) => void
type Props = { open: Action; inspect: Action; recovery: React.ReactNode }
type Target = 'catalog' | Release

function Field({ label, value }: { label: string; value?: string }) {
  if (!value) return null
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <code>
          <bdi>{value}</bdi>
        </code>
      </dd>
    </>
  )
}

function Source({ label, url }: { label: string; url: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <code>{url}</code>
        <a href={url + '/info/refs'} rel="noopener noreferrer" target="_blank">
          {label} refs <span aria-hidden="true">↗</span>
        </a>
      </dd>
    </>
  )
}

export default function Explorer({ open, inspect, recovery }: Props) {
  const inputId = useId()
  const addressInput = useRef<HTMLInputElement>(null)
  const active = useRef<AbortController | null>(null)
  const [catalog, setCatalog] = useState<Catalog>()
  const [partTarget, targetPart] = useState<Release>()
  const [pending, setPending] = useState<Target>()
  const [error, setError] = useState<{ target: Target; message: string }>()

  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [],
  )

  function cancel() {
    active.current?.abort()
    active.current = null
    setPending(undefined)
    setError(undefined)
    targetPart(undefined)
  }

  async function load(target: Target, action: Action = open, part?: ListedPart) {
    cancel()
    const controller = new AbortController()
    active.current = controller
    setPending(target)
    if (part && target !== 'catalog') targetPart(target)
    const timeout = setTimeout(() => controller.abort(), target === 'catalog' ? 15000 : 120000)
    try {
      if (target === 'catalog') {
        setCatalog(undefined)
        const result = await readCatalog(addressInput.current?.value ?? '', controller.signal)
        controller.signal.throwIfAborted()
        setCatalog(result)
      } else {
        const { file, proof } = await readRelease(target, controller.signal)
        controller.signal.throwIfAborted()
        if (!catalog) throw Error('Open the catalog again.')
        action(file, proof, target.manifest, withReportSource(catalog, target), part)
      }
    } catch (cause) {
      if (active.current !== controller) return
      const message = controller.signal.aborted
        ? 'The node took too long to respond. Try again.'
        : cause instanceof TypeError
          ? 'Cannot reach the node. Check its address and whether it allows this site to read it.'
          : cause instanceof Error
            ? cause.message
            : 'Cannot read this response.'
      setError({ target, message })
    } finally {
      clearTimeout(timeout)
      if (active.current === controller) {
        active.current = null
        setPending(undefined)
      }
    }
  }

  return (
    <div className={styles.explorer}>
      <form
        className={styles.connect}
        onSubmit={(event) => {
          event.preventDefault()
          void load('catalog')
        }}
      >
        <div>
          <label htmlFor={inputId}>Node address</label>
          <div className={styles.controls}>
            <input
              id={inputId}
              ref={addressInput}
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={2048}
              placeholder="https://node.example.org"
              aria-describedby={inputId + '-privacy'}
              aria-invalid={error?.target === 'catalog'}
              onChange={() => {
                cancel()
                setCatalog(undefined)
              }}
            />
            {pending === 'catalog' ? (
              <button type="button" onClick={cancel}>
                Cancel
              </button>
            ) : (
              <button disabled={!!pending} type="submit">
                {catalog ? 'Refresh' : 'Connect'} <span aria-hidden="true">→</span>
              </button>
            )}
          </div>
          <div role="status">
            {pending === 'catalog' && <p>Reading the catalog…</p>}
            {error?.target === 'catalog' && <p className={styles.error}>{error.message}</p>}
          </div>
        </div>
        <p id={inputId + '-privacy'}>
          Use HTTPS or a local node such as <code>http://127.0.0.1:4180</code>. Your browser contacts the node directly.
          It can see your IP address and which releases you request.
        </p>
      </form>
      {recovery}

      {catalog && (
        <>
          <div className={styles.summary} role="status">
            <strong>{catalog.origin}</strong>
            <span>Identities {catalog.identities}</span>
            <span>Expressions {catalog.expressions}</span>
            <span>Repositories {catalog.repos.length}</span>
            <span>Releases {catalog.repos.reduce((total, repo) => total + repo.releases.length, 0)}</span>
          </div>
          <NodePanel
            key={catalog.origin}
            catalog={catalog}
            busy={!!pending}
            inspect={(release) => void load(release, inspect)}
            active={
              pending && pending !== 'catalog' ? pending : error?.target !== 'catalog' ? error?.target : undefined
            }
            error={error?.message}
            cancel={cancel}
          />
          {catalog.expressions > 0 && (
            <Expressions
              key={catalog.origin}
              catalog={catalog}
              busy={!!pending}
              active={partTarget && (pending === partTarget || error?.target === partTarget) ? partTarget : undefined}
              error={error?.target === partTarget ? error?.message : undefined}
              cancel={cancel}
              inspect={({ id, entry, language, release }) => void load(release, inspect, { id, entry, language })}
            />
          )}
          {catalog.repos.length === 0 ? (
            <p>This node lists no repositories.</p>
          ) : (
            <p>
              The node supplies this list. Opening or inspecting a release downloads the package and its proof. Use your
              own trust file to check who approved it.
            </p>
          )}
          {catalog.repos.map((repo, index) => (
            <details className={styles.repo} key={repo.name} open={index === 0}>
              <summary>
                <strong>
                  <bdi>{repo.title ?? repo.name}</bdi>
                </strong>
                <span>
                  {repo.branches.length} {repo.branches.length === 1 ? 'branch' : 'branches'} · {repo.releases.length}{' '}
                  {repo.releases.length === 1 ? 'release' : 'releases'}
                </span>
              </summary>
              <dl>
                <Source label="Git" url={repo.gitUrl} />
                <Source label="Mirror" url={repo.mirrorUrl} />
                <Field label="Listed owner" value={repo.owner} />
                <Field label="Head" value={repo.head} />
                <Field label="Updated" value={repo.updatedAt} />
              </dl>
              {repo.branches.map((branch) => (
                <details key={branch.branch} className={styles.branch} open={branch.isPrimary}>
                  <summary>
                    <strong>
                      <bdi>{branch.branch}</bdi>
                    </strong>
                    <span>
                      {branch.isPrimary && 'Primary · '}
                      {branch.releases.length} {branch.releases.length === 1 ? 'release' : 'releases'}
                    </span>
                  </summary>
                  <dl>
                    <Field label="Project" value={branch.project} />
                    <Field label="Release branch" value={branch.releaseBranch} />
                    <Field label="Listed policy" value={branch.policyId} />
                  </dl>
                  <Ownership origin={catalog.origin} repo={repo.name} branch={branch} />
                  {branch.releases.length === 0 && <p>No releases on this branch yet.</p>}
                  {branch.releases.map((release) => (
                    <details key={release.id} className={styles.release}>
                      <summary>
                        <strong>
                          <bdi>{release.title ?? release.project}</bdi>
                        </strong>
                        <code>
                          <bdi>{release.branch}</bdi>
                        </code>
                        <span>#{release.sequence}</span>
                      </summary>
                      <dl>
                        <Field label="Project" value={release.project} />
                        <Field label="Published" value={release.publishedAt} />
                        <Field label="Release" value={release.id} />
                        <Field label="Manifest" value={release.manifest} />
                        <Field label="Commit" value={release.commit} />
                        <Field label="Policy listed by the server" value={release.policy} />
                        {release.id === repo.latestReleaseId && release.manifest === repo.latestManifest && (
                          <Field label="Node status" value="Listed as latest for this repository" />
                        )}
                        {release.previewUrl && (
                          <>
                            <dt>Key records</dt>
                            <dd>
                              <a href={release.previewUrl} target="_blank" rel="noopener noreferrer">
                                Node preview <span aria-hidden="true">↗</span>
                              </a>
                              <p>The node supplies this preview. Use your own trusted records for verification.</p>
                            </dd>
                          </>
                        )}
                      </dl>
                      <div className={styles.controls}>
                        {!partTarget && pending === release ? (
                          <>
                            <button type="button" onClick={cancel}>
                              Cancel
                            </button>{' '}
                            <p role="status">Loading proof and Scape…</p>
                          </>
                        ) : (
                          <>
                            <button disabled={!!pending} type="button" onClick={() => void load(release, inspect)}>
                              Inspect files
                            </button>
                            <button disabled={!!pending} type="button" onClick={() => void load(release)}>
                              Open in player <span aria-hidden="true">→</span>
                            </button>
                          </>
                        )}
                        {!partTarget && error?.target === release && (
                          <p className={styles.error} role="alert">
                            {error.message}
                          </p>
                        )}
                      </div>
                    </details>
                  ))}
                </details>
              ))}
            </details>
          ))}
        </>
      )}
    </div>
  )
}
