'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { OFFICIAL_NODES, findOfficialNode } from '../_domain/official-nodes'
import {
  readCatalog,
  readRelease,
  withReportSource,
  type Catalog,
  type Release,
  type ListedPart,
} from '../_services/catalog'
import { nodeStatus } from '../_services/status'
import styles from './Explorer.module.css'
import { NodePanel } from './NodePanel'
import { Expressions } from './Expressions'
import { Ownership } from './Ownership'

type Action = (file: File, proof: File, pin: string, listing: Release, part?: ListedPart) => void
type Props = { open: Action; inspect: Action; recovery: React.ReactNode }
type Target = 'catalog' | Release

type NodeStatusData = Awaited<ReturnType<typeof nodeStatus>>
type OfficialVerification =
  | { state: 'checking' }
  | { state: 'verified'; data: NodeStatusData }
  | { state: 'offline'; error: string }

function isSystemRepo(repo: Catalog['repos'][number]): boolean {
  return (
    repo.name === 'registry-xpscapes' ||
    repo.name === 'software-xpscapes-cli' ||
    repo.branches.some((b) => b.project.startsWith('registry:') || b.project.startsWith('software:'))
  )
}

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

function describeError(cause: unknown, aborted: boolean): string {
  if (aborted) return 'The node took too long to respond. Try again.'
  if (cause instanceof TypeError)
    return 'Cannot reach the node. Check its address and whether it allows this site to read it.'
  if (cause instanceof Error) return cause.message
  return 'Cannot read this response.'
}

export default function Explorer({ open, inspect, recovery }: Props) {
  const inputId = useId()
  const active = useRef<AbortController | null>(null)
  const [selectedOrigin, setSelectedOrigin] = useState<string>(OFFICIAL_NODES[0]?.origin ?? '')
  const [customAddress, setCustomAddress] = useState('')
  const [catalog, setCatalog] = useState<Catalog>()
  const [partTarget, targetPart] = useState<Release>()
  const [pending, setPending] = useState<Target>()
  const [error, setError] = useState<{ target: Target; message: string }>()
  const [verifications, setVerifications] = useState<Record<string, OfficialVerification>>(() =>
    Object.fromEntries(OFFICIAL_NODES.map((node) => [node.origin, { state: 'checking' as const }])),
  )

  const cancel = useCallback(() => {
    active.current?.abort()
    active.current = null
    setPending(undefined)
    setError(undefined)
    targetPart(undefined)
  }, [])

  const connectCatalog = useCallback(
    async (address: string) => {
      cancel()
      const controller = new AbortController()
      active.current = controller
      setSelectedOrigin(address)
      setPending('catalog')
      setCatalog(undefined)
      const timeout = setTimeout(() => controller.abort(), 15000)
      try {
        const result = await readCatalog(address, controller.signal)
        controller.signal.throwIfAborted()
        setCatalog(result)
      } catch (cause) {
        if (active.current !== controller) return
        setError({ target: 'catalog', message: describeError(cause, controller.signal.aborted) })
      } finally {
        clearTimeout(timeout)
        if (active.current === controller) {
          active.current = null
          setPending(undefined)
        }
      }
    },
    [cancel],
  )

  // Verify every official seed node against its pinned Ed25519 key in parallel on mount.
  useEffect(() => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15000)

    for (const node of OFFICIAL_NODES) {
      void (async () => {
        try {
          const data = await nodeStatus(node.origin, node.nodeKey, controller.signal)
          if (controller.signal.aborted) return
          setVerifications((prev) => ({
            ...prev,
            [node.origin]: data.live.matched
              ? { state: 'verified', data }
              : { state: 'offline', error: 'Pinned node key did not match.' },
          }))
        } catch (cause) {
          if (controller.signal.aborted) return
          setVerifications((prev) => ({
            ...prev,
            [node.origin]: {
              state: 'offline',
              error: cause instanceof Error ? cause.message : 'Node unreachable.',
            },
          }))
        }
      })()
    }

    return () => {
      clearTimeout(timeout)
      controller.abort()
    }
  }, [])

  // Auto-connect to Ulysses on page load, falling back to Odysseus if unreachable.
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    let cancelled = false

    void (async () => {
      setPending('catalog')
      setError(undefined)
      let lastError = 'Could not reach the official XP Scapes nodes.'
      for (const node of OFFICIAL_NODES) {
        if (cancelled || active.current !== controller) return
        setSelectedOrigin(node.origin)
        const attempt = new AbortController()
        const onParentAbort = () => attempt.abort()
        controller.signal.addEventListener('abort', onParentAbort, { once: true })
        const timer = setTimeout(() => attempt.abort(), 10000)
        try {
          const result = await readCatalog(node.origin, attempt.signal)
          if (cancelled || active.current !== controller) return
          setCatalog(result)
          setPending(undefined)
          active.current = null
          return
        } catch (cause) {
          lastError = describeError(cause, attempt.signal.aborted)
        } finally {
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', onParentAbort)
        }
      }
      if (!cancelled && active.current === controller) {
        active.current = null
        setPending(undefined)
        setError({ target: 'catalog', message: lastError })
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      if (active.current === controller) active.current = null
    }
  }, [])

  async function loadRelease(target: Release, action: Action = open, part?: ListedPart) {
    cancel()
    const controller = new AbortController()
    active.current = controller
    setPending(target)
    if (part) targetPart(target)
    const timeout = setTimeout(() => controller.abort(), 120000)
    try {
      const { file, proof } = await readRelease(target, controller.signal)
      controller.signal.throwIfAborted()
      if (!catalog) throw Error('Open the catalog again.')
      action(file, proof, target.manifest, withReportSource(catalog, target), part)
    } catch (cause) {
      if (active.current !== controller) return
      setError({ target, message: describeError(cause, controller.signal.aborted) })
    } finally {
      clearTimeout(timeout)
      if (active.current === controller) {
        active.current = null
        setPending(undefined)
      }
    }
  }

  const activeOfficial = findOfficialNode(catalog?.origin ?? selectedOrigin)
  const activeVerification = activeOfficial ? verifications[activeOfficial.origin] : undefined
  const activeVerifiedData = activeVerification?.state === 'verified' ? activeVerification.data : undefined

  return (
    <div className={styles.explorer}>
      <section id="official-nodes" className={styles.officialSection} aria-label="Official XP Scapes Nodes">
        <div className={styles.officialHead}>
          <div>
            <p className={styles.sectionEyebrow}>Official Network</p>
            <h2 className={styles.sectionHeading}>Official XP Scapes Nodes</h2>
            <p className={styles.sectionIntro}>
              Select a node to browse live Scapes. Your browser automatically runs an Ed25519 signature check against
              each official node’s pinned key.
            </p>
          </div>
        </div>

        <div className={styles.nodeGrid}>
          {OFFICIAL_NODES.map((node) => {
            const status = verifications[node.origin] ?? { state: 'checking' as const }
            const isSelected = (catalog?.origin ?? selectedOrigin) === node.origin
            return (
              <button
                key={node.origin}
                type="button"
                className={`${styles.nodeCard} ${isSelected ? styles.nodeCardActive : ''}`}
                aria-pressed={isSelected}
                onClick={() => void connectCatalog(node.origin)}
              >
                <span className={styles.nodeCardTop}>
                  <span className={styles.nodeCardTitle}>
                    <strong>{node.name}</strong>
                    {isSelected && <span className={styles.activeTag}>Active</span>}
                  </span>
                  <span
                    className={
                      styles.badge +
                      ' ' +
                      (status.state === 'verified'
                        ? styles.badgeVerified
                        : status.state === 'offline'
                          ? styles.badgeOffline
                          : styles.badgeChecking)
                    }
                  >
                    <span className={styles.badgeDot} aria-hidden="true" />
                    {status.state === 'verified'
                      ? 'Verified · Online'
                      : status.state === 'offline'
                        ? 'Offline'
                        : 'Checking…'}
                  </span>
                </span>
                <span className={styles.nodeCardDesc}>{node.description}</span>
                <span className={styles.nodeCardMeta}>
                  <code>{node.origin}</code>
                  <span className={styles.regionChip}>{node.region}</span>
                </span>
              </button>
            )
          })}
        </div>

        <div role="status" className={styles.connectStatus}>
          {pending === 'catalog' && (
            <div className={styles.loadingRow}>
              <p>Connecting to {activeOfficial ? activeOfficial.name : selectedOrigin || 'node'}…</p>
              <button type="button" className={styles.secondaryBtn} onClick={cancel}>
                Cancel
              </button>
            </div>
          )}
          {error?.target === 'catalog' && (
            <div className={styles.errorRow}>
              <p className={styles.error}>{error.message}</p>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => void connectCatalog(selectedOrigin || OFFICIAL_NODES[0]!.origin)}
              >
                Retry
              </button>
            </div>
          )}
        </div>
      </section>

      {catalog && (
        <section className={styles.catalogSection} aria-label="Node catalog">
          <div className={styles.summary} role="status">
            <div className={styles.summaryIdentity}>
              <strong>{activeOfficial ? `${activeOfficial.name} · ${catalog.origin}` : catalog.origin}</strong>
              {activeVerification?.state === 'verified' && (
                <span className={`${styles.badge} ${styles.badgeVerified}`}>
                  <span className={styles.badgeDot} aria-hidden="true" />
                  Verified · Online
                </span>
              )}
            </div>
            <span>Repositories {catalog.repos.length}</span>
            <span>Releases {catalog.repos.reduce((total, repo) => total + repo.releases.length, 0)}</span>
            <span>Identities {catalog.identities}</span>
            <span>Expressions {catalog.expressions}</span>
            <button
              type="button"
              className={styles.refreshBtn}
              disabled={!!pending}
              onClick={() => void connectCatalog(catalog.origin)}
            >
              Refresh
            </button>
          </div>

          {(() => {
            const playableRepos = catalog.repos.filter((repo) => !isSystemRepo(repo))
            const systemRepos = catalog.repos.filter(isSystemRepo)
            const renderRepo = (repo: Catalog['repos'][number], openByDefault: boolean, isSystem: boolean) => (
              <details className={styles.repo} key={repo.name} open={openByDefault}>
                <summary>
                  <strong>
                    <bdi>{repo.title ?? repo.name}</bdi>
                  </strong>
                  <span>
                    {isSystem ? 'Official XP Scapes · ' : ''}
                    {repo.releases.length} {repo.releases.length === 1 ? 'release' : 'releases'}
                  </span>
                </summary>

                {repo.branches.map((branch) => (
                  <div key={branch.branch} className={styles.branchGroup}>
                    {branch.releases.length === 0 ? (
                      <p className={styles.emptyBranch}>No releases on branch {branch.branch} yet.</p>
                    ) : (
                      branch.releases.map((release) => (
                        <div key={release.id} className={styles.releaseCard}>
                          <div className={styles.releaseHead}>
                            <div>
                              <h3 className={styles.releaseTitle}>
                                <bdi>{release.title ?? release.project}</bdi>
                              </h3>
                              <p className={styles.releaseMeta}>
                                <code>
                                  <bdi>{release.branch}</bdi>
                                </code>{' '}
                                · Release #{release.sequence}
                                {release.publishedAt ? ` · ${release.publishedAt}` : ''}
                                {release.id === repo.latestReleaseId && release.manifest === repo.latestManifest
                                  ? ' · Latest'
                                  : ''}
                              </p>
                            </div>
                            <div className={styles.controls}>
                              {!partTarget && pending === release ? (
                                <>
                                  <p role="status">Loading…</p>
                                  <button type="button" className={styles.secondaryBtn} onClick={cancel}>
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  {!isSystem && (
                                    <button
                                      disabled={!!pending}
                                      type="button"
                                      onClick={() => void loadRelease(release)}
                                    >
                                      Open in player <span aria-hidden="true">→</span>
                                    </button>
                                  )}
                                  <button
                                    disabled={!!pending}
                                    type="button"
                                    className={isSystem ? undefined : styles.secondaryBtn}
                                    onClick={() => void loadRelease(release, inspect)}
                                  >
                                    Inspect files
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                          {!partTarget && error?.target === release && (
                            <p className={styles.error} role="alert">
                              {error.message}
                            </p>
                          )}
                          <details className={styles.techDetails}>
                            <summary>
                              <strong>Technical release details</strong>
                              <span>IDs &amp; signatures</span>
                            </summary>
                            <dl>
                              <Field label="Project" value={release.project} />
                              <Field label="Published" value={release.publishedAt} />
                              <Field label="Release" value={release.id} />
                              <Field label="Manifest" value={release.manifest} />
                              <Field label="Commit" value={release.commit} />
                              <Field label="Policy listed by the server" value={release.policy} />
                              {release.previewUrl && (
                                <>
                                  <dt>Key records</dt>
                                  <dd>
                                    <a href={release.previewUrl} target="_blank" rel="noopener noreferrer">
                                      Node preview <span aria-hidden="true">↗</span>
                                    </a>
                                    <p>
                                      The node supplies this preview. Use your own trusted records for verification.
                                    </p>
                                  </dd>
                                </>
                              )}
                            </dl>
                          </details>
                        </div>
                      ))
                    )}

                    <details className={styles.techDetails}>
                      <summary>
                        <strong>Ownership history &amp; branch policy ({branch.branch})</strong>
                        <span>{branch.isPrimary ? 'Primary branch' : 'Branch'}</span>
                      </summary>
                      <dl>
                        <Field label="Project" value={branch.project} />
                        <Field label="Release branch" value={branch.releaseBranch} />
                        <Field label="Listed policy" value={branch.policyId} />
                      </dl>
                      <Ownership origin={catalog.origin} repo={repo.name} branch={branch} />
                    </details>
                  </div>
                ))}

                <details className={styles.techDetails}>
                  <summary>
                    <strong>Repository details &amp; Git links</strong>
                    <span>Source</span>
                  </summary>
                  <dl>
                    <Source label="Git" url={repo.gitUrl} />
                    <Source label="Mirror" url={repo.mirrorUrl} />
                    <Field label="Listed owner" value={repo.owner} />
                    <Field label="Head" value={repo.head} />
                    <Field label="Updated" value={repo.updatedAt} />
                  </dl>
                </details>
              </details>
            )
            return (
              <>
                {playableRepos.length === 0 ? (
                  <p className={styles.emptyNotice}>
                    No creative Scapes are published on this node yet. Try the interactive Iris demo above, or publish
                    your first Scape from the Companion App.
                  </p>
                ) : (
                  <>
                    <p className={styles.catalogHint}>Pick a Scape to play it right away or inspect its files.</p>
                    {playableRepos.map((repo, index) => renderRepo(repo, index === 0, false))}
                  </>
                )}
                {systemRepos.length > 0 && (
                  <details className={styles.techDetails}>
                    <summary>
                      <strong>System &amp; protocol releases</strong>
                      <span>
                        {systemRepos.length} official {systemRepos.length === 1 ? 'package' : 'packages'}
                      </span>
                    </summary>
                    {systemRepos.map((repo) => renderRepo(repo, false, true))}
                  </details>
                )}
              </>
            )
          })()}

          <div className={styles.advancedTools}>
            <NodePanel
              key={catalog.origin}
              catalog={catalog}
              officialNode={activeOfficial}
              initialProof={activeVerifiedData}
              busy={!!pending}
              inspect={(release) => void loadRelease(release, inspect)}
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
                inspect={({ id, entry, language, release }) =>
                  void loadRelease(release, inspect, { id, entry, language })
                }
              />
            )}
          </div>
        </section>
      )}

      <div className={styles.moreTools}>
        <details className={styles.customNode}>
          <summary>
            <strong>Connect to another node</strong>
            <span>Custom server or localhost</span>
          </summary>
          <form
            className={styles.connect}
            onSubmit={(event) => {
              event.preventDefault()
              if (customAddress.trim()) void connectCatalog(customAddress.trim())
            }}
          >
            <div>
              <label htmlFor={inputId}>Node address</label>
              <div className={styles.controls}>
                <input
                  id={inputId}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  maxLength={2048}
                  value={customAddress}
                  placeholder="https://node.example.org or http://127.0.0.1:4180"
                  aria-describedby={inputId + '-privacy'}
                  aria-invalid={error?.target === 'catalog' && selectedOrigin === customAddress}
                  onChange={(event) => setCustomAddress(event.target.value)}
                />
                {pending === 'catalog' ? (
                  <button type="button" onClick={cancel}>
                    Cancel
                  </button>
                ) : (
                  <button disabled={!!pending} type="submit">
                    Connect <span aria-hidden="true">→</span>
                  </button>
                )}
              </div>
            </div>
            <p id={inputId + '-privacy'}>
              Connect to a friend’s server or a local node such as <code>http://127.0.0.1:4180</code>. Your browser
              contacts the node directly and shares your IP address and requested releases with that server.
            </p>
          </form>
        </details>

        {recovery}
      </div>
    </div>
  )
}
