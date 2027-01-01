'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { PlayerFrame, type PlayerSource } from '@/modules/player/_components/Player'
import { findOfficialNode } from '../_domain/official-nodes'
import { safeDecodeSlug, sanitizeNodeOrigin, scapeHref } from '../_domain/scape-route'
import { formatVenueExpiry, shortCuratorId, summarizeVerifiedSigners } from '../_domain/venues-view'
import { LaterProofs } from './LaterProofs'
import { useRemoteScape } from './useRemoteScape'
import styles from './ScapePage.module.css'

type Props = {
  slug: string
  node?: string
  releaseId?: string
}

export function ScapePlayerPage({ slug, node, releaseId }: Props) {
  const { state, retry, approveExternalNode, verifyWithCustomTrust, customChecking, customError, clearCustomError } =
    useRemoteScape(slug, node, releaseId)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [customTrust, setCustomTrust] = useState<File>()
  const [customLater, setCustomLater] = useState<File[]>([])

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
  const inspectUrl = scapeHref({
    slug:
      state.phase === 'downloading' ||
      state.phase === 'verifying' ||
      state.phase === 'ready' ||
      state.phase === 'tampered'
        ? state.resolved.slug
        : decodedSlug,
    origin: activeOrigin,
    mode: 'inspect',
    releaseId,
  })

  const frameSource = useMemo<PlayerSource | undefined>(() => {
    if (state.phase !== 'ready') return undefined
    if (state.trust) {
      return {
        file: state.file,
        pin: state.resolved.release.manifest,
        proof: state.proof,
        trust: state.trust,
        later: state.later,
      }
    }
    return { file: state.file, pin: state.resolved.release.manifest }
  }, [state])

  const signerSummary =
    state.phase === 'ready'
      ? summarizeVerifiedSigners(state.inspection.approval?.owners.path, state.resolved.repo.owner)
      : undefined
  const extraOwnersCount =
    signerSummary && signerSummary.verifiedOwners.length > 1 ? signerSummary.verifiedOwners.length - 1 : 0

  return (
    <main id="main" className={styles.playShell}>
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
            {officialNode ? (
              <span className={styles.subtleChip}>{officialNode.name}</span>
            ) : (
              activeOrigin && <span className={styles.subtleChip}>{activeOrigin}</span>
            )}
          </div>
        </div>

        <div className={styles.topRight}>
          {state.phase === 'ready' && (
            <button
              type="button"
              className={styles.statusPill}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((open) => !open)}
              title={
                signerSummary?.verifiedOwners.length
                  ? `Verified signer(s): ${signerSummary.verifiedOwners.join(', ')}`
                  : 'Archive SHA-256 verified (no signature preview on this node)'
              }
            >
              <span
                className={state.verificationKind === 'manifest' ? styles.dotMuted : styles.dotVerified}
                aria-hidden="true"
              />
              <span>
                {state.verificationKind === 'custom-trust'
                  ? 'Verified with your trust file'
                  : state.verificationKind === 'signed'
                    ? 'Signed & verified'
                    : 'Archive verified · no signature preview'}
              </span>
              {state.verificationKind !== 'manifest' && signerSummary?.primaryOwner && (
                <code>
                  {shortCuratorId(signerSummary.primaryOwner)}
                  {extraOwnersCount > 0 ? ` +${extraOwnersCount}` : ''}
                </code>
              )}
            </button>
          )}

          {(state.phase === 'connecting' || state.phase === 'downloading' || state.phase === 'verifying') && (
            <span className={styles.statusPill} role="status">
              <span className={styles.dotMuted} aria-hidden="true" />
              {state.phase === 'connecting'
                ? 'Connecting…'
                : state.phase === 'downloading'
                  ? 'Loading Scape…'
                  : 'Verifying signatures…'}
            </span>
          )}

          {state.phase === 'tampered' && (
            <span className={styles.statusPill} role="alert">
              <span className={styles.dotWarn} aria-hidden="true" />
              Verification failed
            </span>
          )}

          {state.phase !== 'invalid-node' && (
            <Link href={inspectUrl} className={styles.secondaryLink}>
              Inspect files →
            </Link>
          )}
        </div>
      </div>

      {drawerOpen && state.phase === 'ready' && (
        <section className={styles.drawer} aria-label="Verification details and custom trust check">
          <div className={styles.drawerGrid}>
            <div>
              <p className={styles.drawerEyebrow}>Cryptographic Verification</p>
              <h2 className={styles.drawerHeading}>
                {state.verificationKind === 'custom-trust'
                  ? 'Owner approval verified against your trust file'
                  : state.verificationKind === 'signed'
                    ? 'Signed release verified (node preview)'
                    : 'Archive verified · no signature preview'}
              </h2>
              <p className={styles.drawerText}>
                {state.verificationKind === 'signed'
                  ? 'Your browser verified the package bytes, SHA-256 manifest digest, and cryptographic release signatures against the preview trust record served by this node. Supply your own trust file on the right to verify owner identity independently.'
                  : state.verificationKind === 'custom-trust'
                    ? 'Your browser verified the package bytes and owner signatures against the trust file you supplied.'
                    : 'This node did not advertise a signature preview. Your browser verified that the downloaded archive matches the catalog SHA-256 manifest digest.'}
              </p>
              <dl className={styles.metaList}>
                {signerSummary && signerSummary.verifiedOwners.length > 0 && (
                  <>
                    <dt>{signerSummary.verifiedOwners.length === 1 ? 'Verified signer' : 'Verified signers'}</dt>
                    <dd>
                      {signerSummary.verifiedOwners.map((id) => (
                        <div key={id}>
                          <code>{id}</code>
                        </div>
                      ))}
                    </dd>
                  </>
                )}
                {signerSummary && !signerSummary.matchesRepoOwner && (
                  <>
                    <dt>Catalog listed owner</dt>
                    <dd>
                      <code>{state.resolved.repo.owner}</code>
                      {signerSummary.verifiedOwners.length > 0 && ' (differs from verified release signer)'}
                    </dd>
                  </>
                )}
                <dt>Release</dt>
                <dd>
                  <code>{state.resolved.release.id}</code>
                </dd>
                <dt>Manifest</dt>
                <dd>
                  <code>{state.resolved.release.manifest}</code>
                </dd>
                <dt>Branch</dt>
                <dd>
                  <code>{state.resolved.release.branch}</code> · Release #{state.resolved.release.sequence}
                  {state.resolved.release.publishedAt
                    ? ` · ${formatVenueExpiry(state.resolved.release.publishedAt)}`
                    : ''}
                </dd>
                <dt>Node</dt>
                <dd>
                  <code>{state.catalog.origin}</code>
                </dd>
              </dl>
            </div>

            <div className={styles.drawerForm}>
              <p className={styles.drawerEyebrow}>Optional Custom Trust Check</p>
              <h2 className={styles.drawerHeading}>Check against your own trust file</h2>
              <p className={styles.drawerText}>
                Playback is never blocked. If you keep your own independently verified trust file (.json), supply it
                here to confirm owner approval locally without leaving the page.
              </p>
              <label>
                Trust file (.json)
                <input
                  type="file"
                  accept=".json"
                  onChange={(event) => {
                    clearCustomError()
                    setCustomTrust(event.target.files?.[0])
                  }}
                />
              </label>
              <LaterProofs
                subject="Scape"
                files={customLater}
                choose={(files) => {
                  clearCustomError()
                  setCustomLater(files)
                }}
              />
              {customError && (
                <p className={styles.errorNote} role="alert">
                  {customError}
                </p>
              )}
              <div className={styles.drawerActions}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={!customTrust || customChecking}
                  onClick={() => {
                    if (customTrust) verifyWithCustomTrust(customTrust, customLater)
                  }}
                >
                  {customChecking ? 'Verifying…' : 'Verify against my trust file'}
                </button>
                <button type="button" className={styles.secondaryBtn} onClick={() => setDrawerOpen(false)}>
                  Close panel
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      <div className={styles.stage}>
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

        {state.phase === 'ready' && !state.resolved.isSystem && frameSource && <PlayerFrame source={frameSource} />}

        {state.phase === 'ready' && state.resolved.isSystem && (
          <div className={styles.centerCardWrap}>
            <div className={styles.centerCard}>
              <p className={styles.drawerEyebrow}>System &amp; Protocol Package</p>
              <h2>
                <bdi>{resolvedTitle}</bdi>
              </h2>
              <p>
                This package contains signed XP Scapes software or registry data rather than an interactive audio-visual
                Scape. Open the inspector to review its files and cryptographic proofs.
              </p>
              <div className={styles.cardActions}>
                <Link href={inspectUrl} className={styles.primaryLink}>
                  Inspect package files →
                </Link>
                <Link href="/explore" className={styles.secondaryLink}>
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
                    : 'Verifying integrity'}
              </p>
              <h2>
                <bdi>{resolvedTitle}</bdi>
              </h2>
              <p>
                {state.phase === 'connecting'
                  ? `Reading live catalog from ${findOfficialNode(state.attempting)?.name ?? state.attempting}…`
                  : state.phase === 'downloading'
                    ? 'Downloading the .scape archive and cryptographic release proof…'
                    : 'Checking SHA-256 manifest digest and release signatures in your browser…'}
              </p>
            </div>
          </div>
        )}

        {state.phase === 'tampered' && (
          <div className={styles.centerCardWrap}>
            <div className={`${styles.centerCard} ${styles.centerCardWarn}`} role="alert">
              <p className={styles.drawerEyebrow}>Playback Blocked</p>
              <h2>This Scape failed cryptographic verification.</h2>
              <p>
                The files returned by this node did not match their expected SHA-256 manifest or release signatures, so
                your browser did not open them.
              </p>
              <div className={styles.errorNote}>{state.message}</div>
              <div className={styles.cardActions}>
                <button type="button" className={styles.primaryBtn} onClick={retry}>
                  Try again
                </button>
                <Link href={inspectUrl} className={styles.secondaryLink}>
                  Inspect files
                </Link>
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
                This Scape may have moved, or it may only be hosted on a different XP Scapes node. Private Scapes and
                work shared with people you know are end-to-end encrypted in your Vault and never appear in public
                discovery.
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
      </div>
    </main>
  )
}
