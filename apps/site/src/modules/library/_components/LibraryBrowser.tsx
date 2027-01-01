'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import Link from 'next/link'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { OFFICIAL_NODES, findOfficialNode } from '@/modules/explore/_domain/official-nodes'
import { sanitizeNodeOrigin } from '@/modules/explore/_domain/scape-route'
import type { Venue } from '@/modules/explore/_services/venues'
import { buildTryPromptHref } from '@/modules/prompts/_domain/prompts'
import {
  LIBRARY_KIND_FILTERS,
  filterLibraryPackages,
  kindLabel,
  parseLibraryQueryParams,
  sanitizeReferenceUrl,
  shortKeyId,
  type LibraryKindFilter,
  type LibraryPackageItem,
} from '../_domain/library'
import { readLibraryChannel } from '../_services/library-api'
import styles from './LibraryBrowser.module.css'

export function LibraryBrowser() {
  const customInputId = useId()
  const searchInputId = useId()
  const activeRef = useRef<AbortController | null>(null)

  const [selectedOrigin, setSelectedOrigin] = useState<string>(OFFICIAL_NODES[0]?.origin ?? '')
  const [connectedOrigin, setConnectedOrigin] = useState<string>('')
  const [customOpen, setCustomOpen] = useState(false)
  const [customAddress, setCustomAddress] = useState('')
  const [customError, setCustomError] = useState('')
  const [pendingConsentOrigin, setPendingConsentOrigin] = useState<string | null>(null)

  const [venues, setVenues] = useState<readonly Venue[]>([])
  const [packages, setPackages] = useState<readonly LibraryPackageItem[]>([])
  const [selectedVenueId, setSelectedVenueId] = useState<string | null>(null)
  const [kindFilter, setKindFilter] = useState<LibraryKindFilter>('all')
  const [query, setQuery] = useState('')

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [inspected, setInspected] = useState<LibraryPackageItem | null>(null)
  const [copiedCmd, setCopiedCmd] = useState(false)

  const connectChannel = useCallback(async (address: string) => {
    activeRef.current?.abort()
    const controller = new AbortController()
    activeRef.current = controller
    const timeout = setTimeout(() => controller.abort(), 15_000)

    setSelectedOrigin(address)
    setSelectedVenueId(null)
    setPendingConsentOrigin(null)
    setLoading(true)
    setError(undefined)

    try {
      const result = await readLibraryChannel(address, controller.signal)
      if (activeRef.current !== controller) return
      setConnectedOrigin(result.origin)
      setVenues(result.venues)
      setPackages(result.packages)
    } catch (cause) {
      if (activeRef.current !== controller) return
      setVenues([])
      setPackages([])
      setError(
        controller.signal.aborted
          ? 'The channel node took too long to respond. Try again.'
          : cause instanceof Error
            ? cause.message
            : 'Could not reach this Venue channel node.',
      )
    } finally {
      clearTimeout(timeout)
      if (activeRef.current === controller) {
        activeRef.current = null
        setLoading(false)
      }
    }
  }, [])

  // Parse URL params (?q=, ?kind=, ?node=) and auto-connect to Official Venue channels on mount.
  useEffect(() => {
    const parsed = parseLibraryQueryParams(typeof window !== 'undefined' ? window.location.search : '')
    if (parsed.query) setQuery(parsed.query)
    if (parsed.kind !== 'all') setKindFilter(parsed.kind)

    if (parsed.node.status === 'invalid') {
      setError(parsed.node.message)
      setLoading(false)
      return
    }
    if (parsed.node.status === 'valid' && !parsed.node.isOfficial) {
      setSelectedOrigin(parsed.node.origin)
      setPendingConsentOrigin(parsed.node.origin)
      setLoading(false)
      return
    }
    if (parsed.node.status === 'valid' && parsed.node.isOfficial) {
      void connectChannel(parsed.node.origin)
      return
    }

    // Default: try Official Nodes in failover order.
    const controller = new AbortController()
    activeRef.current = controller
    let cancelled = false

    void (async () => {
      setLoading(true)
      setError(undefined)
      let lastErr = 'Could not reach the official XP Scapes nodes.'
      for (const node of OFFICIAL_NODES) {
        if (cancelled || activeRef.current !== controller) return
        setSelectedOrigin(node.origin)
        const attempt = new AbortController()
        const onAbort = () => attempt.abort()
        controller.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => attempt.abort(), 10_000)
        try {
          const result = await readLibraryChannel(node.origin, attempt.signal)
          if (cancelled || activeRef.current !== controller) return
          setConnectedOrigin(result.origin)
          setVenues(result.venues)
          setPackages(result.packages)
          setLoading(false)
          activeRef.current = null
          return
        } catch (cause) {
          lastErr = cause instanceof Error ? cause.message : lastErr
        } finally {
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', onAbort)
        }
      }
      if (!cancelled && activeRef.current === controller) {
        activeRef.current = null
        setLoading(false)
        setError(lastErr)
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      if (activeRef.current === controller) activeRef.current = null
    }
  }, [connectChannel])

  useEffect(() => {
    if (!inspected) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInspected(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [inspected])

  useEffect(() => {
    if (!copiedCmd) return
    const timer = setTimeout(() => setCopiedCmd(false), 2000)
    return () => clearTimeout(timer)
  }, [copiedCmd])

  const filtered = useMemo(
    () => filterLibraryPackages(packages, { kind: kindFilter, query, venueId: selectedVenueId }),
    [packages, kindFilter, query, selectedVenueId],
  )

  const countsByKind = useMemo(() => {
    const map: Record<LibraryKindFilter, number> = {
      all: 0,
      skill: 0,
      expression: 0,
      content: 0,
      plugin: 0,
      prompt: 0,
    }
    for (const item of packages) {
      if (selectedVenueId && item.venueId !== selectedVenueId) continue
      map.all += 1
      if (item.kind !== 'scape') {
        map[item.kind] += 1
      }
    }
    return map
  }, [packages, selectedVenueId])

  const activeOfficial = findOfficialNode(connectedOrigin || selectedOrigin)

  function handleCustomSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setCustomError('')
    const parsed = sanitizeNodeOrigin(customAddress)
    if (parsed.status !== 'valid') {
      setCustomError(parsed.status === 'invalid' ? parsed.message : 'Enter a valid https:// node address.')
      return
    }
    setCustomOpen(false)
    void connectChannel(parsed.origin)
  }

  async function copyInstallCommand(cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedCmd(true)
    } catch {
      setCopiedCmd(false)
    }
  }

  return (
    <div className={styles.shell}>
      <section className={styles.channelBar} aria-label="Subscribed Venue channels">
        <div className={styles.pillGroup} role="group" aria-label="Select Venue channel node">
          <span className={styles.barLabel}>Channel</span>
          {OFFICIAL_NODES.map((node) => {
            const isSelected = (connectedOrigin || selectedOrigin) === node.origin
            return (
              <button
                key={node.origin}
                type="button"
                className={`${styles.pill} ${isSelected ? styles.pillActive : ''}`}
                aria-pressed={isSelected}
                onClick={() => {
                  setCustomOpen(false)
                  void connectChannel(node.origin)
                }}
              >
                <span
                  className={`${styles.statusDot} ${isSelected && !error ? styles.dotLive : ''}`}
                  aria-hidden="true"
                />
                <span>{node.name}</span>
              </button>
            )
          })}
          <button
            type="button"
            className={`${styles.pill} ${customOpen || (!activeOfficial && Boolean(connectedOrigin)) ? styles.pillActive : ''}`}
            aria-expanded={customOpen}
            onClick={() => {
              setCustomOpen((open) => !open)
              setCustomError('')
            }}
          >
            Custom channel
          </button>
        </div>

        <div className={styles.barMeta}>
          <span className={styles.metaText}>
            {venues.length} {venues.length === 1 ? 'venue' : 'venues'} · {packages.length}{' '}
            {packages.length === 1 ? 'artifact' : 'artifacts'}
          </span>
          <button
            type="button"
            className={styles.secondaryBtn}
            disabled={loading}
            onClick={() => void connectChannel(connectedOrigin || selectedOrigin || OFFICIAL_NODES[0]!.origin)}
          >
            Refresh
          </button>
        </div>
      </section>

      {customOpen && (
        <form className={styles.customForm} onSubmit={handleCustomSubmit}>
          <label htmlFor={customInputId} className={styles.barLabel}>
            Subscribe to another Venue channel node
          </label>
          <div className={styles.customRow}>
            <input
              id={customInputId}
              type="text"
              inputMode="url"
              className={styles.textInput}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={2048}
              value={customAddress}
              placeholder="https://venue.example.org or http://127.0.0.1:4192"
              onChange={(event) => {
                setCustomAddress(event.target.value)
                if (customError) setCustomError('')
              }}
            />
            <button type="submit" className={styles.primaryBtn}>
              Connect →
            </button>
            <button type="button" className={styles.secondaryBtn} onClick={() => setCustomOpen(false)}>
              Close
            </button>
          </div>
          {customError && (
            <p className={styles.listRowMeta} role="alert">
              {customError}
            </p>
          )}
        </form>
      )}

      {pendingConsentOrigin && (
        <div className={styles.noticeCard} role="region" aria-label="Confirm custom channel node">
          <span>
            Connect directly to external Venue channel node <code>{pendingConsentOrigin}</code>? Your browser will share
            your IP address with that node.
          </span>
          <div className={styles.badges}>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => void connectChannel(pendingConsentOrigin)}
            >
              Connect to channel →
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => void connectChannel(OFFICIAL_NODES[0]!.origin)}
            >
              Use Official Venue
            </button>
          </div>
        </div>
      )}

      {venues.length > 1 && (
        <div className={styles.channelBar} role="group" aria-label="Filter by Venue">
          <div className={styles.pillGroup}>
            <span className={styles.barLabel}>Venues</span>
            <button
              type="button"
              className={`${styles.pill} ${selectedVenueId === null ? styles.pillActive : ''}`}
              aria-pressed={selectedVenueId === null}
              onClick={() => setSelectedVenueId(null)}
            >
              All subscribed
            </button>
            {venues.map((venue) => (
              <button
                key={venue.id}
                type="button"
                className={`${styles.pill} ${selectedVenueId === venue.id ? styles.pillActive : ''}`}
                aria-pressed={selectedVenueId === venue.id}
                onClick={() => setSelectedVenueId(venue.id)}
              >
                <bdi>{venue.title}</bdi>
              </button>
            ))}
          </div>
        </div>
      )}

      <section className={styles.filterBar} aria-label="Filter Library artifacts">
        <div className={styles.pillGroup} role="group" aria-label="Artifact kind">
          {LIBRARY_KIND_FILTERS.map((f) => {
            const active = kindFilter === f.id
            return (
              <button
                key={f.id}
                type="button"
                className={`${styles.pill} ${active ? styles.pillActive : ''}`}
                aria-pressed={active}
                onClick={() => setKindFilter(f.id)}
              >
                <span>{f.label}</span>
                <span className={styles.pillCount}>{countsByKind[f.id]}</span>
              </button>
            )
          })}
        </div>

        <div className={styles.searchWrap}>
          <label htmlFor={searchInputId} className="sr-only">
            Search Library
          </label>
          <input
            id={searchInputId}
            type="search"
            className={styles.textInput}
            value={query}
            maxLength={120}
            placeholder="Search skills, expressions, licenses, tags…"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </section>

      {loading && (
        <div className={styles.noticeCard} role="status">
          <span>
            Loading verified Venue artifacts from {activeOfficial ? activeOfficial.name : selectedOrigin || 'channel'}…
          </span>
        </div>
      )}

      {error && (
        <div className={`${styles.noticeCard} ${styles.noticeWarn}`} role="alert">
          <span>{error}</span>
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={() => void connectChannel(selectedOrigin || OFFICIAL_NODES[0]!.origin)}
          >
            Retry
          </button>
        </div>
      )}

      {!loading && !error && !pendingConsentOrigin && filtered.length === 0 && (
        <section className={styles.emptyState} aria-label="Publish packages to a Venue channel">
          <p className={styles.eyebrow}>
            {packages.length === 0 ? 'Channel Ready · No Packages Distributed Yet' : 'No Matching Artifacts'}
          </p>
          <h2 className={styles.emptyTitle}>
            {packages.length === 0
              ? 'Publish signed Skills, Expressions, Content, and Plugins to a Venue.'
              : 'No artifacts match this filter in your active Venue channel.'}
          </h2>
          <p className={styles.emptyCopy}>
            {packages.length === 0
              ? 'XP Scapes has no uncurated global dump. Every Skill, Pal Lisp Expression, media pack, and Plugin is signed with your key and distributed through Curated Venues — starting with the Official Venue or any community channel you subscribe to.'
              : 'Clear your search query or switch artifact kind pills above to browse all artifacts in this Venue channel.'}
          </p>

          {packages.length === 0 ? (
            <div className={styles.cliSteps}>
              <div className={styles.cliStep}>
                <span className={styles.cliStepLabel}>01 / Scaffold Manifest</span>
                <code>xpscapes pkg init --kind skill</code>
              </div>
              <div className={styles.cliStep}>
                <span className={styles.cliStepLabel}>02 / Sign &amp; Publish</span>
                <code>xpscapes pkg publish --node &lt;origin&gt;</code>
              </div>
              <div className={styles.cliStep}>
                <span className={styles.cliStepLabel}>03 / Pin in a Scape</span>
                <code>xpscapes pkg add @xpscapes/&lt;slug&gt;</code>
              </div>
            </div>
          ) : (
            <div>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => {
                  setKindFilter('all')
                  setQuery('')
                  setSelectedVenueId(null)
                }}
              >
                Reset filters
              </button>
            </div>
          )}
        </section>
      )}

      {!loading && filtered.length > 0 && (
        <div className={styles.grid}>
          {filtered.map((item) => (
            <article key={item.id} className={styles.card}>
              <div className={styles.cardTop}>
                <div className={styles.badges}>
                  <span className={styles.kindPill}>{kindLabel(item.kind)}</span>
                  <span className={styles.metaPill}>v{item.version}</span>
                  <span className={styles.metaPill}>{item.license}</span>
                </div>
                {item.runtime && <span className={styles.metaPill}>{item.runtime}</span>}
              </div>

              <h2 className={styles.cardTitle}>
                <bdi>{item.title}</bdi>
              </h2>
              <p className={styles.cardSlug}>{item.name}</p>

              {item.description && (
                <p className={styles.cardDesc}>
                  <bdi>{item.description}</bdi>
                </p>
              )}

              {item.tags.length > 0 && (
                <div className={styles.badges}>
                  {item.tags.slice(0, 6).map((tag) => (
                    <span key={tag} className={styles.metaPill}>
                      #{tag}
                    </span>
                  ))}
                </div>
              )}

              <div className={styles.cardFooter}>
                <span className={styles.authorLine}>
                  By <bdi>{item.attribution.author}</bdi>
                  {item.venueTitle ? ` · ${item.venueTitle}` : ''}
                </span>
                <div className={styles.badges}>
                  {item.kind === 'prompt' && (
                    <Link
                      href={buildTryPromptHref({ prompt: item.description || item.title, title: item.title })}
                      className={styles.primaryBtn}
                    >
                      Try →
                    </Link>
                  )}
                  <button
                    type="button"
                    className={item.kind === 'prompt' ? styles.secondaryBtn : styles.primaryBtn}
                    onClick={() => {
                      setCopiedCmd(false)
                      setInspected(item)
                    }}
                  >
                    Inspect
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {inspected && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="library-inspector-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) setInspected(null)
          }}
        >
          <div className={styles.modalPanel}>
            <div className={styles.modalHead}>
              <div>
                <div className={styles.badges}>
                  <span className={styles.kindPill}>{kindLabel(inspected.kind)}</span>
                  <span className={styles.metaPill}>v{inspected.version}</span>
                  {inspected.runtime && <span className={styles.metaPill}>{inspected.runtime}</span>}
                  <span className={styles.metaPill}>{inspected.license}</span>
                </div>
                <h2 id="library-inspector-title" className={styles.modalTitle}>
                  <bdi>{inspected.title}</bdi>
                </h2>
                <p className={styles.cardSlug}>{inspected.name}</p>
              </div>
              <button type="button" className={styles.secondaryBtn} onClick={() => setInspected(null)}>
                Close
              </button>
            </div>

            {inspected.description && (
              <p className={styles.cardDesc}>
                <bdi>{inspected.description}</bdi>
              </p>
            )}

            <div className={styles.modalSection}>
              <h3 className={styles.sectionHeading}>Add to a Scape</h3>
              <div className={styles.installBox}>
                <code>{inspected.installCommand}</code>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => void copyInstallCommand(inspected.installCommand)}
                >
                  {copiedCmd ? 'Copied' : 'Copy command'}
                </button>
              </div>
            </div>

            <div className={styles.modalSection}>
              <h3 className={styles.sectionHeading}>Creator Attribution</h3>
              <div className={styles.listStack}>
                <div className={styles.listRow}>
                  <div className={styles.listRowMain}>
                    <span className={styles.listRowTitle}>
                      <bdi>{inspected.attribution.author}</bdi>
                    </span>
                    <span className={styles.listRowMeta}>
                      License: {inspected.license}
                      {inspected.attribution.person ? ` · ${shortKeyId(inspected.attribution.person)}` : ''}
                    </span>
                  </div>
                </div>
                {inspected.attribution.sources?.map((src, idx) => {
                  const safeUrl = sanitizeReferenceUrl(src.url)
                  return (
                    <div key={`${src.label}-${idx}`} className={styles.listRow}>
                      <div className={styles.listRowMain}>
                        <span className={styles.listRowTitle}>
                          <bdi>{src.label}</bdi>
                        </span>
                        <span className={styles.listRowMeta}>
                          {src.author ? `${src.author} · ` : ''}
                          {src.license}
                        </span>
                      </div>
                      {safeUrl && (
                        <a href={safeUrl} target="_blank" rel="noreferrer" className={styles.extLink}>
                          Source ↗
                        </a>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>

            {inspected.references.length > 0 && (
              <div className={styles.modalSection}>
                <h3 className={styles.sectionHeading}>References</h3>
                <div className={styles.listStack}>
                  {inspected.references.map((ref, idx) => {
                    const safeUrl = ref.kind === 'package' ? undefined : sanitizeReferenceUrl(ref.url)
                    return (
                      <div key={`${ref.kind}-${ref.title}-${idx}`} className={styles.listRow}>
                        <div className={styles.listRowMain}>
                          <span className={styles.listRowTitle}>
                            <bdi>{ref.title}</bdi>
                          </span>
                          <span className={styles.listRowMeta}>
                            {ref.kind}
                            {ref.publisher ? ` · ${ref.publisher}` : ''}
                            {ref.notes ? ` — ${ref.notes}` : ''}
                            {ref.ref ? ` · ${ref.ref}` : ''}
                          </span>
                        </div>
                        {safeUrl && (
                          <a href={safeUrl} target="_blank" rel="noreferrer" className={styles.extLink}>
                            Open ↗
                          </a>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            <footer className={styles.pinFooter} aria-label="Cryptographic pin metadata">
              {inspected.pkgId && (
                <p className={styles.pinLine}>
                  <strong>Package pin:</strong> {inspected.pkgId}
                </p>
              )}
              {inspected.tree && (
                <p className={styles.pinLine}>
                  <strong>Tree pin:</strong> {inspected.tree}
                </p>
              )}
              {inspected.releaseId && (
                <p className={styles.pinLine}>
                  <strong>Release statement:</strong> {inspected.releaseId}
                </p>
              )}
              {inspected.venueTitle && (
                <p className={styles.pinLine}>
                  <strong>Venue channel:</strong> {inspected.venueTitle}
                </p>
              )}
            </footer>
          </div>
        </div>
      )}
    </div>
  )
}
