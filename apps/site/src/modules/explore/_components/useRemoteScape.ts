'use client'

import '../../../../../player/src/lib/browser-mldsa.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { OFFICIAL_NODES } from '../_domain/official-nodes'
import { findCatalogScape, sanitizeNodeOrigin, type ResolvedCatalogScape } from '../_domain/scape-route'
import {
  readCatalog,
  readRelease,
  readReleaseTrustPreview,
  withReportSource,
  type Catalog,
  type Release,
} from '../_services/catalog'
import type { Inspection } from '../_services/inspect'
import { checkLaterProofs } from '@/lib/later-proofs'
import { useInspection } from './useInspection'

export type VerificationKind = 'signed' | 'manifest' | 'custom-trust'

export type RemoteScapeState =
  | { phase: 'invalid-node'; message: string }
  | { phase: 'consent-required'; origin: string }
  | { phase: 'connecting'; attempting: string }
  | { phase: 'downloading'; catalog: Catalog; resolved: ResolvedCatalogScape }
  | { phase: 'verifying'; catalog: Catalog; resolved: ResolvedCatalogScape }
  | {
      phase: 'ready'
      catalog: Catalog
      resolved: ResolvedCatalogScape
      listing: Release
      file: File
      proof: File
      trust?: File
      later?: readonly File[]
      inspection: Inspection
      verificationKind: VerificationKind
    }
  | {
      phase: 'tampered'
      catalog: Catalog
      resolved: ResolvedCatalogScape
      message: string
    }
  | { phase: 'not-found'; origin: string }
  | { phase: 'error'; message: string }

function describeLoadError(cause: unknown, aborted: boolean): string {
  if (aborted) return 'The node took too long to respond. Try again.'
  if (cause instanceof TypeError) return 'Cannot reach the node. Check your connection or node address and try again.'
  if (cause instanceof Error) return cause.message
  return 'Could not load this Scape from the node.'
}

function initialStateForNode(requestedNode?: string): RemoteScapeState {
  const sanitized = sanitizeNodeOrigin(requestedNode)
  if (sanitized.status === 'invalid') {
    return { phase: 'invalid-node', message: sanitized.message }
  }
  if (sanitized.status === 'valid' && !sanitized.isOfficial) {
    return { phase: 'consent-required', origin: sanitized.origin }
  }
  return {
    phase: 'connecting',
    attempting: sanitized.status === 'valid' ? sanitized.origin : (OFFICIAL_NODES[0]?.origin ?? ''),
  }
}

export function useRemoteScape(slug: string, requestedNode?: string, requestedRelease?: string) {
  const [state, setState] = useState<RemoteScapeState>(() => initialStateForNode(requestedNode))
  const [approvedExternalOrigin, setApprovedExternalOrigin] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [customChecking, setCustomChecking] = useState(false)
  const [customError, setCustomError] = useState('')
  const runIdRef = useRef(0)
  const verifier = useInspection()
  const customVerifier = useInspection()

  const retry = useCallback(() => {
    setCustomError('')
    setAttempt((n) => n + 1)
  }, [])

  const approveExternalNode = useCallback((origin: string) => {
    setApprovedExternalOrigin(origin)
  }, [])

  useEffect(() => {
    const runId = ++runIdRef.current
    verifier.clear()
    customVerifier.clear()
    setCustomError('')
    setCustomChecking(false)

    const sanitized = sanitizeNodeOrigin(requestedNode)
    if (sanitized.status === 'invalid') {
      setState({ phase: 'invalid-node', message: sanitized.message })
      return
    }
    if (sanitized.status === 'valid' && !sanitized.isOfficial && approvedExternalOrigin !== sanitized.origin) {
      setState({ phase: 'consent-required', origin: sanitized.origin })
      return
    }

    const candidates = sanitized.status === 'valid' ? [sanitized.origin] : OFFICIAL_NODES.map((node) => node.origin)

    const controller = new AbortController()

    void (async () => {
      let matchedCatalog: Catalog | undefined
      let matchedResolved: ResolvedCatalogScape | undefined
      let firstConnectedOrigin: string | undefined
      let lastError = 'Could not reach an XP Scapes node.'

      for (const candidate of candidates) {
        if (controller.signal.aborted || runIdRef.current !== runId) return
        setState({ phase: 'connecting', attempting: candidate })
        const step = new AbortController()
        const onAbort = () => step.abort()
        controller.signal.addEventListener('abort', onAbort, { once: true })
        const timer = setTimeout(() => step.abort(), 12000)
        try {
          const catalog = await readCatalog(candidate, step.signal)
          if (!firstConnectedOrigin) firstConnectedOrigin = catalog.origin
          const resolved = findCatalogScape(catalog, slug, requestedRelease)
          if (resolved) {
            matchedCatalog = catalog
            matchedResolved = resolved
            break
          }
        } catch (cause) {
          lastError = describeLoadError(cause, step.signal.aborted)
        } finally {
          clearTimeout(timer)
          controller.signal.removeEventListener('abort', onAbort)
        }
      }

      if (controller.signal.aborted || runIdRef.current !== runId) return
      if (!matchedCatalog || !matchedResolved) {
        if (firstConnectedOrigin) {
          setState({ phase: 'not-found', origin: firstConnectedOrigin })
        } else {
          setState({ phase: 'error', message: lastError })
        }
        return
      }

      const catalog = matchedCatalog
      const resolved = matchedResolved
      setState({ phase: 'downloading', catalog, resolved })

      const dlTimeout = setTimeout(() => controller.abort(), 120000)
      let file: File
      let proof: File
      let trustPreview: File | undefined
      try {
        const [{ file: pkgFile, proof: proofFile }, previewResult] = await Promise.all([
          readRelease(resolved.release, controller.signal),
          resolved.release.previewUrl
            ? readReleaseTrustPreview(resolved.release, controller.signal).then(
                (preview) => ({ ok: true as const, preview }),
                (cause) => ({ ok: false as const, cause }),
              )
            : Promise.resolve({ ok: true as const, preview: undefined }),
        ])
        controller.signal.throwIfAborted()
        file = pkgFile
        proof = proofFile
        if (!previewResult.ok) {
          // Never silently downgrade when the catalog explicitly advertised a signature preview.
          setState({
            phase: 'tampered',
            catalog,
            resolved,
            message:
              'Could not load the release signature preview advertised by this node. ' +
              describeLoadError(previewResult.cause, controller.signal.aborted),
          })
          return
        }
        trustPreview = previewResult.preview
      } catch (cause) {
        if (controller.signal.aborted && runIdRef.current !== runId) return
        setState({ phase: 'error', message: describeLoadError(cause, controller.signal.aborted) })
        return
      } finally {
        clearTimeout(dlTimeout)
      }

      if (controller.signal.aborted || runIdRef.current !== runId) return
      setState({ phase: 'verifying', catalog, resolved })

      const listing = withReportSource(catalog, resolved.release)

      const verifyRequest = trustPreview
        ? {
            op: 'open' as const,
            source: { file, pin: resolved.release.manifest },
            evidence: { proof, trust: trustPreview, listing },
          }
        : {
            op: 'open' as const,
            source: { file, pin: resolved.release.manifest },
          }

      verifier.start(verifyRequest, (inspection) => {
        if (runIdRef.current !== runId) return
        setState({
          phase: 'ready',
          catalog,
          resolved,
          listing,
          file,
          proof,
          trust: trustPreview,
          inspection,
          verificationKind: trustPreview ? 'signed' : 'manifest',
        })
      })
    })()

    return () => {
      controller.abort()
      verifier.clear()
      customVerifier.clear()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, requestedNode, requestedRelease, approvedExternalOrigin, attempt])

  useEffect(() => {
    if (!verifier.error) return
    setState((current) => {
      if (current.phase !== 'verifying') return current
      return {
        phase: 'tampered',
        catalog: current.catalog,
        resolved: current.resolved,
        message: verifier.error,
      }
    })
  }, [verifier.error])

  useEffect(() => {
    if (!customVerifier.error) return
    setCustomChecking(false)
    setCustomError(customVerifier.error)
  }, [customVerifier.error])

  const verifyWithCustomTrust = useCallback(
    (trustFile: File, laterProofs: readonly File[] = []) => {
      if (state.phase !== 'ready') return
      setCustomError('')
      if (!trustFile.size || trustFile.size > 2 * 1024 * 1024) {
        setCustomError('Choose a nonempty trust file of at most 2 MiB.')
        return
      }
      try {
        checkLaterProofs(laterProofs)
      } catch (cause) {
        setCustomError(cause instanceof Error ? cause.message : 'Check your later proofs.')
        return
      }
      const runId = runIdRef.current
      setCustomChecking(true)
      customVerifier.start(
        {
          op: 'open',
          source: { file: state.file, pin: state.resolved.release.manifest },
          evidence: {
            proof: state.proof,
            trust: trustFile,
            later: laterProofs,
            listing: state.listing,
          },
        },
        (inspection) => {
          if (runIdRef.current !== runId) return
          setCustomChecking(false)
          setCustomError('')
          setState((current) => {
            if (current.phase !== 'ready') return current
            return {
              ...current,
              trust: trustFile,
              later: laterProofs,
              inspection,
              verificationKind: 'custom-trust',
            }
          })
        },
      )
    },
    [customVerifier, state],
  )

  return {
    state,
    retry,
    approveExternalNode,
    verifyWithCustomTrust,
    customChecking,
    customError,
    clearCustomError: () => setCustomError(''),
  }
}
