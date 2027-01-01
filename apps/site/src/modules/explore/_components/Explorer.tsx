'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import Link from 'next/link'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { OFFICIAL_NODES, findOfficialNode } from '../_domain/official-nodes'
import { findRepoSlugForRelease, repoSlug, scapeHref } from '../_domain/scape-route'
import { formatVenueExpiry, isSystemRepo, matchVenueRelease, mergeVenues, shortCuratorId } from '../_domain/venues-view'
import { kindLabel, libraryHref } from '@/modules/library/_domain/library'
import { buildTryPromptHref } from '@/modules/prompts/_domain/prompts'
import { readCatalog, type Catalog } from '../_services/catalog'
import { nodeApi } from '../_services/node-api'
import { nodeStatus } from '../_services/status'
import { readVenues, type Venue } from '../_services/venues'
import styles from './Explorer.module.css'
import { NodePanel } from './NodePanel'

type Props = {
  recovery: React.ReactNode
  showRecovery: boolean
  toggleRecovery: () => void
}

type NodeStatusData = Awaited<ReturnType<typeof nodeStatus>>
type OfficialVerification =
  | { state: 'checking' }
  | { state: 'verified'; data: NodeStatusData }
  | { state: 'offline'; error: string }

type VenuesState = {
  origin: string
  status: 'idle' | 'loading' | 'ready'
  venues: Venue[]
  omitted: number
  nextCursor: string | null
  loadingMore: boolean
}

const EMPTY_VENUES: VenuesState = {
  origin: '',
  status: 'idle',
  venues: [],
  omitted: 0,
  nextCursor: null,
  loadingMore: false,
}

function describeError(cause: unknown, aborted: boolean): string {
  if (aborted) return 'The node took too long to respond. Try again.'
  if (cause instanceof TypeError)
    return 'Cannot reach the node. Check its address and whether it allows this site to read it.'
  if (cause instanceof Error) return cause.message
  return 'Cannot read this response.'
}

async function readVenuesSoft(
  address: string,
  signal: AbortSignal,
  after?: string,
): Promise<{ venues: Venue[]; omitted: number; nextCursor: string | null }> {
  try {
    return await readVenues(nodeApi(address, signal, 'venues').read, Date.now(), after)
  } catch (cause) {
    if (signal.aborted || (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError'))) {
      throw cause
    }
    return { venues: [], omitted: 0, nextCursor: null }
  }
}

export default function Explorer({ recovery, showRecovery, toggleRecovery }: Props) {
  const inputId = useId()
  const active = useRef<AbortController | null>(null)
  const venuesActive = useRef<AbortController | null>(null)
  const [selectedOrigin, setSelectedOrigin] = useState<string>(OFFICIAL_NODES[0]?.origin ?? '')
  const [customOpen, setCustomOpen] = useState(false)
  const [customAddress, setCustomAddress] = useState('')
  const [catalog, setCatalog] = useState<Catalog>()
  const [venuesState, setVenuesState] = useState<VenuesState>(EMPTY_VENUES)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const [showNodeCatalog, setShowNodeCatalog] = useState(false)
  const [showNodeVerify, setShowNodeVerify] = useState(false)
  const [verifications, setVerifications] = useState<Record<string, OfficialVerification>>(() =>
    Object.fromEntries(OFFICIAL_NODES.map((node) => [node.origin, { state: 'checking' as const }])),
  )

  const cancel = useCallback(() => {
    active.current?.abort()
    active.current = null
    venuesActive.current?.abort()
    venuesActive.current = null
    setPending(false)
    setError(undefined)
  }, [])

  const startVenuesFetch = useCallback((address: string) => {
    venuesActive.current?.abort()
    const controller = new AbortController()
    venuesActive.current = controller
    setVenuesState({
      origin: address,
      status: 'loading',
      venues: [],
      omitted: 0,
      nextCursor: null,
      loadingMore: false,
    })
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 15000)

    void (async () => {
      try {
        const result = await readVenuesSoft(address, controller.signal)
        if (venuesActive.current !== controller) return
        setVenuesState({
          origin: address,
          status: 'ready',
          venues: result.venues,
          omitted: result.omitted,
          nextCursor: result.nextCursor,
          loadingMore: false,
        })
      } catch {
        if (venuesActive.current !== controller) return
        if (timedOut || controller.signal.aborted) {
          setVenuesState({
            origin: address,
            status: 'ready',
            venues: [],
            omitted: 0,
            nextCursor: null,
            loadingMore: false,
          })
        }
      } finally {
        clearTimeout(timeout)
        if (venuesActive.current === controller) venuesActive.current = null
      }
    })()

    return controller
  }, [])

  const connectCatalog = useCallback(
    async (address: string) => {
      cancel()
      const controller = new AbortController()
      active.current = controller
      setSelectedOrigin(address)
      setPending(true)
      setCatalog(undefined)
      const venueController = startVenuesFetch(address)
      const timeout = setTimeout(() => controller.abort(), 15000)
      try {
        const result = await readCatalog(address, controller.signal)
        controller.signal.throwIfAborted()
        setCatalog(result)
      } catch (cause) {
        if (active.current !== controller) return
        venueController.abort()
        setVenuesState(EMPTY_VENUES)
        setError(describeError(cause, controller.signal.aborted))
      } finally {
        clearTimeout(timeout)
        if (active.current === controller) {
          active.current = null
          setPending(false)
        }
      }
    },
    [cancel, startVenuesFetch],
  )

  const loadMoreVenues = useCallback(() => {
    if (!catalog || !venuesState.nextCursor || venuesState.loadingMore) return
    const cursor = venuesState.nextCursor
    const origin = catalog.origin
    venuesActive.current?.abort()
    const controller = new AbortController()
    venuesActive.current = controller
    setVenuesState((prev) => ({ ...prev, loadingMore: true }))
    const timeout = setTimeout(() => controller.abort(), 15000)
    void (async () => {
      try {
        const result = await readVenuesSoft(origin, controller.signal, cursor)
        if (venuesActive.current !== controller) return
        setVenuesState((prev) => ({
          origin,
          status: 'ready',
          venues: mergeVenues(prev.venues, result.venues),
          omitted: prev.omitted + result.omitted,
          nextCursor: result.nextCursor,
          loadingMore: false,
        }))
      } catch {
        if (venuesActive.current !== controller) return
        setVenuesState((prev) => ({ ...prev, loadingMore: false }))
      } finally {
        clearTimeout(timeout)
        if (venuesActive.current === controller) venuesActive.current = null
      }
    })()
  }, [catalog, venuesState.loadingMore, venuesState.nextCursor])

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

  // Auto-connect to Ulysses on page load (fetching venues in parallel), falling back to Odysseus if unreachable.
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    let cancelled = false

    void (async () => {
      setPending(true)
      setError(undefined)
      let lastError = 'Could not reach the official XP Scapes nodes.'
      for (const node of OFFICIAL_NODES) {
        if (cancelled || active.current !== controller) return
        setSelectedOrigin(node.origin)
        const attempt = new AbortController()
        const onParentAbort = () => attempt.abort()
        controller.signal.addEventListener('abort', onParentAbort, { once: true })
        const timer = setTimeout(() => attempt.abort(), 10000)
        const venueAttempt = startVenuesFetch(node.origin)
        try {
          const result = await readCatalog(node.origin, attempt.signal)
          if (cancelled || active.current !== controller) {
            venueAttempt.abort()
            return
          }
          setCatalog(result)
          setPending(false)
          active.current = null
          return
        } catch (cause) {
          venueAttempt.abort()
          lastError = describeError(cause, attempt.signal.aborted)
        } finally {
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', onParentAbort)
        }
      }
      if (!cancelled && active.current === controller) {
        active.current = null
        setPending(false)
        setVenuesState(EMPTY_VENUES)
        setError(lastError)
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      venuesActive.current?.abort()
      if (active.current === controller) active.current = null
    }
  }, [startVenuesFetch])

  const activeOrigin = catalog?.origin ?? selectedOrigin
  const activeOfficial = findOfficialNode(activeOrigin)
  const activeVerification = activeOfficial ? verifications[activeOfficial.origin] : undefined
  const activeVerifiedData = activeVerification?.state === 'verified' ? activeVerification.data : undefined

  const activeVenues = catalog && venuesState.origin === catalog.origin ? venuesState : EMPTY_VENUES
  const playableRepos = catalog ? catalog.repos.filter((repo) => !isSystemRepo(repo)) : []
  const systemRepos = catalog ? catalog.repos.filter(isSystemRepo) : []

  return (
    <div className={styles.explorer}>
      <section id="official-nodes" className={styles.nodeBarSection} aria-label="XP Scapes nodes">
        <div className={styles.nodeBar}>
          <div className={styles.nodePills} role="group" aria-label="Select a node">
            <span className={styles.nodeBarLabel}>Node</span>
            {OFFICIAL_NODES.map((node) => {
              const status = verifications[node.origin] ?? { state: 'checking' as const }
              const isSelected = activeOrigin === node.origin
              return (
                <button
                  key={node.origin}
                  type="button"
                  className={`${styles.nodePill} ${isSelected ? styles.nodePillActive : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => {
                    setCustomOpen(false)
                    void connectCatalog(node.origin)
                  }}
                >
                  <span
                    className={
                      styles.statusDot +
                      ' ' +
                      (status.state === 'verified'
                        ? styles.dotVerified
                        : status.state === 'offline'
                          ? styles.dotOffline
                          : styles.dotChecking)
                    }
                    aria-hidden="true"
                  />
                  <span>{node.name}</span>
                </button>
              )
            })}
            <button
              type="button"
              className={`${styles.nodePill} ${customOpen || (!activeOfficial && !!catalog) ? styles.nodePillActive : ''}`}
              aria-expanded={customOpen}
              onClick={() => setCustomOpen((open) => !open)}
            >
              Custom node
            </button>
          </div>

          <div className={styles.nodeBarMeta}>
            {activeVerification?.state === 'verified' && (
              <span className={styles.verifiedMeta}>
                <span className={`${styles.statusDot} ${styles.dotVerified}`} aria-hidden="true" />
                Verified · Online
              </span>
            )}
            {catalog && activeVenues.status === 'ready' && (
              <span className={styles.countMeta}>
                {activeVenues.venues.length} {activeVenues.venues.length === 1 ? 'curated venue' : 'curated venues'}
              </span>
            )}
            {catalog && (
              <button
                type="button"
                className={`${styles.nodePill} ${showNodeCatalog ? styles.nodePillActive : ''}`}
                aria-expanded={showNodeCatalog}
                aria-controls={showNodeCatalog ? 'direct-node-catalog' : undefined}
                onClick={() => setShowNodeCatalog((open) => !open)}
              >
                <span>Node Catalog (Advanced)</span>
                <span className={styles.catalogCount}>{playableRepos.length}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.refreshBtn}
              disabled={pending}
              onClick={() => void connectCatalog(activeOrigin || OFFICIAL_NODES[0]!.origin)}
            >
              Refresh
            </button>
          </div>
        </div>

        {customOpen && (
          <form
            className={styles.customForm}
            onSubmit={(event) => {
              event.preventDefault()
              if (customAddress.trim()) {
                setCustomOpen(false)
                void connectCatalog(customAddress.trim())
              }
            }}
          >
            <label htmlFor={inputId} className={styles.customLabel}>
              Connect to another node
            </label>
            <div className={styles.customRow}>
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
                onChange={(event) => setCustomAddress(event.target.value)}
              />
              <button type="submit" className={styles.primaryBtn} disabled={pending}>
                Connect →
              </button>
              <button type="button" className={styles.secondaryBtn} onClick={() => setCustomOpen(false)}>
                Close
              </button>
            </div>
            <p className={styles.customPrivacy}>
              Your browser contacts the node directly and shares your IP address and requested releases with that
              server.
            </p>
          </form>
        )}

        {pending && (
          <div className={styles.statusStrip} role="status">
            <span>Connecting to {activeOfficial ? activeOfficial.name : selectedOrigin || 'node'}…</span>
            <button type="button" className={styles.secondaryBtn} onClick={cancel}>
              Cancel
            </button>
          </div>
        )}

        {error && (
          <div className={styles.errorStrip} role="alert">
            <span>{error}</span>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => void connectCatalog(selectedOrigin || OFFICIAL_NODES[0]!.origin)}
            >
              Retry
            </button>
          </div>
        )}
      </section>

      {catalog && (
        <>
          {showNodeCatalog && (
            <section
              id="direct-node-catalog"
              className={styles.advancedCatalogDrawer}
              aria-label="Direct Node Catalog (Advanced)"
            >
              <div className={styles.advancedCatalogHead}>
                <div>
                  <p className={styles.eyebrow}>Advanced · Direct Node Catalog</p>
                  <h2 className={styles.advancedCatalogTitle}>
                    Raw Node Repositories <span className={styles.titleCount}>{playableRepos.length}</span>
                  </h2>
                  <p className={styles.sectionLead}>
                    Unfiltered repositories hosted directly on {activeOfficial ? activeOfficial.name : catalog.origin}.
                    Intended for node operators and developers inspecting or opening releases directly.
                  </p>
                </div>
                <button type="button" className={styles.secondaryBtn} onClick={() => setShowNodeCatalog(false)}>
                  Close catalog
                </button>
              </div>

              {playableRepos.length === 0 ? (
                <div className={styles.calmNote}>
                  No repositories are published on this node yet. Publish a Scape from the XP Scapes App or CLI.
                </div>
              ) : (
                <div className={styles.scapeGrid}>
                  {playableRepos.map((repo) => {
                    const slug = repoSlug(repo)
                    const latest = repo.latest ?? repo.releases.at(-1)
                    const expressionCount = latest && 'expressionCount' in latest ? latest.expressionCount : undefined
                    const playUrl = scapeHref({ slug, origin: catalog.origin, mode: 'play' })
                    const inspectUrl = scapeHref({ slug, origin: catalog.origin, mode: 'inspect' })
                    return (
                      <article key={repo.name} className={styles.scapeCard}>
                        <div className={styles.cardTopRow}>
                          <span className={styles.branchChip}>
                            <bdi>{repo.branch}</bdi>
                          </span>
                          <span className={styles.seqMeta}>
                            {latest ? `Release #${latest.sequence}` : 'No releases yet'}
                          </span>
                        </div>

                        <h3 className={styles.cardTitle}>
                          <bdi>{repo.title ?? latest?.title ?? slug}</bdi>
                        </h3>

                        <p className={styles.cardMetaLine}>
                          <code title={repo.owner}>{shortCuratorId(repo.owner)}</code>
                          {latest?.publishedAt && ` · ${formatVenueExpiry(latest.publishedAt)}`}
                          {expressionCount !== undefined &&
                            ` · ${expressionCount} ${expressionCount === 1 ? 'expression' : 'expressions'}`}
                        </p>

                        <div className={styles.cardActions}>
                          {latest ? (
                            <>
                              <Link href={playUrl} className={styles.primaryBtn}>
                                Open in player →
                              </Link>
                              <Link href={inspectUrl} className={styles.secondaryBtn}>
                                Inspect files
                              </Link>
                            </>
                          ) : (
                            <span className={styles.unavailableChip}>Awaiting first release</span>
                          )}
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          <section id="curated-venues" className={styles.section} aria-label="Curated Venues">
            <div className={styles.sectionHead}>
              <div>
                <p className={styles.eyebrow}>Curated Venues · Public Discovery</p>
                <h2 className={styles.sectionTitle}>
                  Curated Venues
                  {activeVenues.status === 'ready' && activeVenues.venues.length > 0 && (
                    <span className={styles.titleCount}>{activeVenues.venues.length}</span>
                  )}
                </h2>
                <p className={styles.sectionLead}>
                  Public discovery on XP Scapes happens only through signed Curated Venues assembled by independent
                  curators. Your browser checks every curator signature before showing a venue.
                </p>
              </div>
            </div>

            {activeVenues.status === 'loading' && (
              <div className={styles.calmNote} role="status">
                Verifying curator signatures on {activeOfficial ? activeOfficial.name : catalog.origin}…
              </div>
            )}

            {activeVenues.status === 'ready' && activeVenues.venues.length === 0 && (
              <div className={styles.calmNote}>
                No Curated Venues are active on {activeOfficial ? activeOfficial.name : 'this node'} yet. Switch nodes
                above, try the interactive Iris demo, or open <strong>Node Catalog (Advanced)</strong> to inspect
                repositories directly.
              </div>
            )}

            {activeVenues.venues.length > 0 && (
              <div className={styles.venueStack}>
                {activeVenues.venues.map((venue) => (
                  <article key={venue.id} className={styles.venueCard}>
                    <header className={styles.venueHeader}>
                      <div className={styles.venueTitleWrap}>
                        <h3 className={styles.venueTitle}>
                          <bdi>{venue.title}</bdi>
                        </h3>
                        {venue.description && (
                          <p className={styles.venueDescription}>
                            <bdi>{venue.description}</bdi>
                          </p>
                        )}
                      </div>
                      <div className={styles.venueBadges}>
                        <span className={styles.verifiedBadge} title={`Curator key log: ${venue.curator}`}>
                          <span className={`${styles.statusDot} ${styles.dotVerified}`} aria-hidden="true" />
                          <span>Curator verified</span>
                          <code>{shortCuratorId(venue.curator)}</code>
                        </span>
                        <span className={styles.expiryChip}>Active until {formatVenueExpiry(venue.expires)}</span>
                      </div>
                    </header>

                    <div className={styles.venueItemGrid}>
                      {venue.items.map((item) => {
                        const artifactKind = item.kind ?? 'scape'
                        const matched = matchVenueRelease(catalog, item)
                        const slug = matched ? findRepoSlugForRelease(catalog, matched.release) : undefined
                        const matchedRepo = slug ? catalog.repos.find((r) => repoSlug(r) === slug) : undefined
                        const releaseParam =
                          matched && matchedRepo && matched.release.id !== matchedRepo.latestReleaseId
                            ? matched.release.id
                            : undefined
                        const playUrl = slug
                          ? scapeHref({ slug, origin: catalog.origin, mode: 'play', releaseId: releaseParam })
                          : undefined
                        const inspectUrl = slug
                          ? scapeHref({ slug, origin: catalog.origin, mode: 'inspect', releaseId: releaseParam })
                          : undefined
                        const tryUrl =
                          artifactKind === 'prompt'
                            ? buildTryPromptHref({
                                prompt: item.note ?? item.title ?? item.project,
                                title: item.title ?? item.project,
                              })
                            : undefined
                        const libraryUrl =
                          artifactKind !== 'scape' && artifactKind !== 'prompt'
                            ? libraryHref({
                                query: item.slug ?? item.title ?? item.project,
                                kind: artifactKind,
                                origin: catalog.origin,
                              })
                            : undefined

                        return (
                          <div key={item.release} className={styles.venueItemCard}>
                            <div className={styles.cardTopRow}>
                              <div className={styles.cardPillGroup}>
                                {item.kind && <span className={styles.kindPill}>{kindLabel(item.kind)}</span>}
                                {item.topic ? (
                                  <span className={styles.topicPill}>
                                    <bdi>{item.topic}</bdi>
                                  </span>
                                ) : !item.kind ? (
                                  <span className={styles.branchChip}>
                                    <bdi>{item.branch}</bdi>
                                  </span>
                                ) : null}
                                {item.version && <span className={styles.branchChip}>v{item.version}</span>}
                                {item.license && <span className={styles.branchChip}>{item.license}</span>}
                              </div>
                              {matched && <span className={styles.seqMeta}>Release #{matched.release.sequence}</span>}
                            </div>

                            <h4 className={styles.cardTitle}>
                              <bdi>{item.title ?? matched?.release.title ?? item.project}</bdi>
                            </h4>

                            {item.note && (
                              <p className={styles.editorialNote}>
                                <bdi>{item.note}</bdi>
                              </p>
                            )}

                            <p className={styles.cardMetaLine}>
                              Curator’s pick · <code>{shortCuratorId(item.author)}</code>
                            </p>

                            <div className={styles.cardActions}>
                              {artifactKind === 'prompt' && tryUrl ? (
                                <>
                                  <Link href={tryUrl} className={styles.primaryBtn}>
                                    Try from scratch →
                                  </Link>
                                  {inspectUrl && (
                                    <Link href={inspectUrl} className={styles.secondaryBtn}>
                                      Inspect
                                    </Link>
                                  )}
                                </>
                              ) : libraryUrl ? (
                                <>
                                  <Link href={libraryUrl} className={styles.primaryBtn}>
                                    View in Library →
                                  </Link>
                                  {inspectUrl && (
                                    <Link href={inspectUrl} className={styles.secondaryBtn}>
                                      Inspect
                                    </Link>
                                  )}
                                </>
                              ) : matched && playUrl && inspectUrl ? (
                                <>
                                  {!matched.isSystem && (
                                    <Link href={playUrl} className={styles.primaryBtn}>
                                      Open in player →
                                    </Link>
                                  )}
                                  <Link
                                    href={inspectUrl}
                                    className={matched.isSystem ? styles.primaryBtn : styles.secondaryBtn}
                                  >
                                    Inspect
                                  </Link>
                                </>
                              ) : (
                                <span className={styles.unavailableChip}>Not hosted on this node</span>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </article>
                ))}

                {activeVenues.nextCursor && (
                  <div className={styles.loadMoreRow}>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      disabled={activeVenues.loadingMore}
                      onClick={loadMoreVenues}
                    >
                      {activeVenues.loadingMore ? 'Loading more venues…' : 'Load more venues'}
                    </button>
                  </div>
                )}

                {activeVenues.omitted > 0 && (
                  <p className={styles.omittedNote}>
                    {activeVenues.omitted} expired or unverified {activeVenues.omitted === 1 ? 'venue' : 'venues'}{' '}
                    hidden.
                  </p>
                )}
              </div>
            )}
          </section>

          <section className={styles.section} aria-label="How sharing and discovery work">
            <div className={styles.sectionHead}>
              <div>
                <p className={styles.eyebrow}>Human-Centered Sharing</p>
                <h2 className={styles.sectionTitle}>Built around who you know.</h2>
                <p className={styles.sectionLead}>
                  Scapes start private by default and move through real relationships. There is no global algorithmic
                  feed — public discovery happens only through Curated Venues.
                </p>
              </div>
            </div>

            <div className={styles.visibilityGrid}>
              <article className={styles.visibilityCard}>
                <span className={styles.visibilityStep}>01 / Private</span>
                <h3 className={styles.visibilityTitle}>Private</h3>
                <p className={styles.visibilityCopy}>
                  Only you — encrypted on your device and in your Vault. Never listed on public nodes.
                </p>
              </article>

              <article className={styles.visibilityCard}>
                <span className={styles.visibilityStep}>02 / People You Know</span>
                <h3 className={styles.visibilityTitle}>People You Know</h3>
                <p className={styles.visibilityCopy}>
                  Shared directly with friends, friends-of-friends, and trusted circles through end-to-end encrypted
                  exchange.
                </p>
              </article>

              <article className={styles.visibilityCard}>
                <span className={styles.visibilityStep}>03 / Curated Venues</span>
                <h3 className={styles.visibilityTitle}>Curated Venues</h3>
                <p className={styles.visibilityCopy}>
                  The only public discovery layer across the open network — signed collections curated by real people.
                </p>
              </article>
            </div>
          </section>

          <footer className={styles.utilityFooter} aria-label="Node tools and system packages">
            {systemRepos.length > 0 && (
              <div className={styles.systemRow}>
                <span className={styles.footerLabel}>System &amp; protocol packages</span>
                <div className={styles.systemLinks}>
                  {systemRepos.map((repo) => {
                    const slug = repoSlug(repo)
                    return (
                      <Link
                        key={repo.name}
                        href={scapeHref({ slug, origin: catalog.origin, mode: 'inspect' })}
                        className={styles.footerLinkPill}
                      >
                        <bdi>{repo.title ?? slug}</bdi> ↗
                      </Link>
                    )
                  })}
                </div>
              </div>
            )}

            <div className={styles.utilityLinks}>
              <button
                type="button"
                className={styles.footerLinkBtn}
                aria-expanded={showNodeVerify}
                onClick={() => setShowNodeVerify((open) => !open)}
              >
                {showNodeVerify ? 'Hide node signature check' : 'Verify node signature'}
              </button>
              <button
                type="button"
                className={styles.footerLinkBtn}
                aria-expanded={showRecovery}
                onClick={toggleRecovery}
              >
                {showRecovery ? 'Hide backup recovery' : 'Recover from backup list'}
              </button>
            </div>

            {showNodeVerify && (
              <div className={styles.utilityDrawer}>
                <NodePanel
                  key={catalog.origin}
                  origin={catalog.origin}
                  officialNode={activeOfficial}
                  initialProof={activeVerifiedData}
                />
              </div>
            )}

            {showRecovery && <div className={styles.utilityDrawer}>{recovery}</div>}
          </footer>
        </>
      )}

      {!catalog && showRecovery && <div className={styles.utilityDrawer}>{recovery}</div>}
    </div>
  )
}
