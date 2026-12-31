'use client'

import Link from 'next/link'
import { useState } from 'react'
import { Player, type Selection } from '@/modules/player/_components/Player'
import { findOfficialNode } from '../_domain/official-nodes'
import { safeDecodeSlug, sanitizeNodeOrigin, scapeHref } from '../_domain/scape-route'
import { formatVenueExpiry } from '../_domain/venues-view'
import { Ownership } from './Ownership'
import { Workspace } from './Workspace'
import { useInspection } from './useInspection'
import { useRemoteScape } from './useRemoteScape'
import styles from './ScapePage.module.css'
import inspectStyles from './Inspect.module.css'

type Props = {
  slug: string
  node?: string
  releaseId?: string
}

export function ScapeInspectPage({ slug, node, releaseId }: Props) {
  const { state, retry, approveExternalNode } = useRemoteScape(slug, node, releaseId)
  const [previewPlayer, setPreviewPlayer] = useState<Selection>()
  const [saved, setSaved] = useState(() => new Set<string>())
  const playback = useInspection()

  const decodedSlug = safeDecodeSlug(slug)
  const sanitizedRequested = sanitizeNodeOrigin(node)

  const resolvedTitle =
    state.phase === 'downloading' ||
    state.phase === 'verifying' ||
    state.phase === 'ready' ||
    state.phase === 'tampered'
      ? (state.resolved.repo.title ?? state.resolved.release.title ?? state.resolved.slug)
      : decodedSlug

  const activeOrigin =
    state.phase === 'downloading' ||
    state.phase === 'verifying' ||
    state.phase === 'ready' ||
    state.phase === 'tampered'
      ? state.catalog.origin
      : state.phase === 'consent-required'
        ? state.origin
        : sanitizedRequested.status === 'valid'
          ? sanitizedRequested.origin
          : undefined

  const officialNode = activeOrigin ? findOfficialNode(activeOrigin) : undefined
  const playUrl = scapeHref({
    slug:
      state.phase === 'downloading' ||
      state.phase === 'verifying' ||
      state.phase === 'ready' ||
      state.phase === 'tampered'
        ? state.resolved.slug
        : decodedSlug,
    origin: activeOrigin,
    mode: 'play',
    releaseId,
  })

  return (
    <main id="main" className={styles.inspectShell}>
      <div className={styles.topBar}>
        <div className={styles.topLeft}>
          <Link href="/explore" className={styles.backLink}>
            ← Explore
          </Link>
          <span className={styles.divider} aria-hidden="true" />
          <div className={styles.titleGroup}>
            <h1 className={styles.title}>
              <bdi>{resolvedTitle}</bdi>
            </h1>
            <span className={styles.subtleChip}>Inspector</span>
            {officialNode ? (
              <span className={styles.subtleChip}>{officialNode.name}</span>
            ) : (
              activeOrigin && <span className={styles.subtleChip}>{activeOrigin}</span>
            )}
          </div>
        </div>

        <div className={styles.topRight}>
          {state.phase !== 'invalid-node' && !(state.phase === 'ready' && state.resolved.isSystem) && (
            <Link href={playUrl} className={styles.primaryLink}>
              Play Scape →
            </Link>
          )}
        </div>
      </div>

      <div className={styles.inspectBody}>
        {state.phase === 'consent-required' && (
          <div className={styles.centerCardWrap}>
            <div className={styles.centerCard}>
              <p className={styles.drawerEyebrow}>External Node</p>
              <h2>Connect to external node?</h2>
              <p>
                This link points to a node outside the official XP Scapes network:
                <br />
                <code>{state.origin}</code>
              </p>
              <p>
                Your browser will contact this server directly and share your IP address and requested release. Continue
                only if you trust this address.
              </p>
              <div className={styles.cardActions}>
                <button type="button" className={styles.primaryBtn} onClick={() => approveExternalNode(state.origin)}>
                  Connect &amp; load
                </button>
                <Link href="/explore" className={styles.secondaryLink}>
                  ← Back to Explore
                </Link>
              </div>
            </div>
          </div>
        )}

        {state.phase === 'invalid-node' && (
          <div className={styles.centerCardWrap}>
            <div className={`${styles.centerCard} ${styles.centerCardWarn}`} role="alert">
              <p className={styles.drawerEyebrow}>Invalid Node Address</p>
              <h2>This node address cannot be used.</h2>
              <p>{state.message}</p>
              <div className={styles.cardActions}>
                <Link href="/explore" className={styles.primaryLink}>
                  ← Back to Explore
                </Link>
              </div>
            </div>
          </div>
        )}

        {(state.phase === 'connecting' || state.phase === 'downloading' || state.phase === 'verifying') && (
          <div className={styles.centerCardWrap}>
            <div className={styles.centerCard} role="status">
              <p className={styles.drawerEyebrow}>
                {state.phase === 'connecting'
                  ? 'Connecting to node'
                  : state.phase === 'downloading'
                    ? 'Fetching package'
                    : 'Inspecting files'}
              </p>
              <h2>
                <bdi>{resolvedTitle}</bdi>
              </h2>
              <p>
                {state.phase === 'connecting'
                  ? `Reading live catalog from ${findOfficialNode(state.attempting)?.name ?? state.attempting}…`
                  : state.phase === 'downloading'
                    ? 'Downloading the .scape package and signed release proof…'
                    : 'Checking package files, Pal expressions, and cryptographic signatures…'}
              </p>
            </div>
          </div>
        )}

        {state.phase === 'tampered' && (
          <div className={styles.centerCardWrap}>
            <div className={`${styles.centerCard} ${styles.centerCardWarn}`} role="alert">
              <p className={styles.drawerEyebrow}>Verification Failed</p>
              <h2>This release did not pass verification.</h2>
              <p>
                The files returned by this node failed SHA-256 manifest or signature verification and were not opened.
              </p>
              <div className={styles.errorNote}>{state.message}</div>
              <div className={styles.cardActions}>
                <button type="button" className={styles.primaryBtn} onClick={retry}>
                  Try again
                </button>
                <Link href="/explore" className={styles.secondaryLink}>
                  ← Back to Explore
                </Link>
              </div>
            </div>
          </div>
        )}

        {state.phase === 'not-found' && (
          <div className={styles.centerCardWrap}>
            <div className={styles.centerCard}>
              <p className={styles.drawerEyebrow}>Not Found</p>
              <h2>We couldn’t find “{decodedSlug}” on this node.</h2>
              <p>
                Check the Scape name or return to Explorer to browse active Curated Venues and published public Scapes.
              </p>
              <div className={styles.cardActions}>
                <Link href="/explore" className={styles.primaryLink}>
                  ← Back to Explore
                </Link>
              </div>
            </div>
          </div>
        )}

        {state.phase === 'error' && (
          <div className={styles.centerCardWrap}>
            <div className={styles.centerCard} role="alert">
              <p className={styles.drawerEyebrow}>Connection Issue</p>
              <h2>Could not load this Scape right now.</h2>
              <p>{state.message}</p>
              <div className={styles.cardActions}>
                <button type="button" className={styles.primaryBtn} onClick={retry}>
                  Retry
                </button>
                <Link href="/explore" className={styles.secondaryLink}>
                  ← Back to Explore
                </Link>
              </div>
            </div>
          </div>
        )}

        {state.phase === 'ready' && (
          <>
            <div className={inspectStyles.panel}>
              <Workspace
                key={state.resolved.release.id}
                original={state.inspection}
                trustSource={state.verificationKind === 'custom-trust' ? 'user-trust' : 'node-preview'}
                source={{
                  file: state.file,
                  proof: state.proof,
                  trust: state.trust,
                  pin: state.resolved.release.manifest,
                  listing: state.listing,
                }}
                play={(selection) => setPreviewPlayer(selection)}
                changed={() => {}}
                saved={(id) => setSaved((prev) => new Set(prev).add(id))}
                stored={saved}
              />
            </div>

            <section className={styles.releaseMetaCard} aria-label="Release and ownership metadata">
              <div>
                <p className={styles.drawerEyebrow}>Release &amp; Source Metadata</p>
                <h2>
                  <bdi>{state.resolved.repo.title ?? state.resolved.repo.name}</bdi>
                </h2>
              </div>
              <dl className={styles.metaList}>
                <dt>Node</dt>
                <dd>
                  <code>{state.catalog.origin}</code>
                </dd>
                <dt>Project</dt>
                <dd>
                  <code>{state.resolved.release.project}</code>
                </dd>
                <dt>Branch</dt>
                <dd>
                  <code>{state.resolved.release.branch}</code> · Release #{state.resolved.release.sequence}
                </dd>
                {state.resolved.release.publishedAt && (
                  <>
                    <dt>Published</dt>
                    <dd>{formatVenueExpiry(state.resolved.release.publishedAt)}</dd>
                  </>
                )}
                <dt>Listed author</dt>
                <dd>
                  <code>{state.resolved.repo.owner}</code>
                </dd>
                <dt>Release ID</dt>
                <dd>
                  <code>{state.resolved.release.id}</code>
                </dd>
                <dt>Manifest</dt>
                <dd>
                  <code>{state.resolved.release.manifest}</code>
                </dd>
                {state.resolved.release.commit && (
                  <>
                    <dt>Commit</dt>
                    <dd>
                      <code>{state.resolved.release.commit}</code>
                    </dd>
                  </>
                )}
              </dl>
              <div className={styles.metaLinks}>
                <a href={state.resolved.repo.gitUrl + '/info/refs'} target="_blank" rel="noopener noreferrer">
                  Git refs ↗
                </a>
                <a href={state.resolved.repo.mirrorUrl + '/info/refs'} target="_blank" rel="noopener noreferrer">
                  Mirror refs ↗
                </a>
                {state.resolved.release.previewUrl && (
                  <a href={state.resolved.release.previewUrl} target="_blank" rel="noopener noreferrer">
                    Node trust preview ↗
                  </a>
                )}
              </div>
              {state.resolved.repo.branches
                .filter((branch) => branch.branch === state.resolved.release.gitBranch)
                .map((branch) => (
                  <Ownership
                    key={branch.branch}
                    origin={state.catalog.origin}
                    repo={state.resolved.repo.name}
                    branch={branch}
                  />
                ))}
            </section>
          </>
        )}
      </div>

      {previewPlayer && (
        <Player
          source={previewPlayer}
          verifier={playback}
          close={() => {
            playback.clear()
            setPreviewPlayer(undefined)
          }}
        />
      )}
    </main>
  )
}
