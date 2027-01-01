import { readBoundedBytes, readNodeCatalog } from '@xpscapes/protocol/node/public-api'
import type { Catalog, Release } from '@xpscapes/protocol/node/catalog'
import { decodeRecord, recordId } from '@xpscapes/protocol/record'
import { MAX_BYTES, unpack } from '@xpscapes/scape-core/package'
import { MAX_PROOF, openRelease, type OpenedRelease } from '@xpscapes/scape-core/proof'
import { header } from '@xpscapes/scape-core/scape/header'
import { sanitizeDisplayText, serializeJsonInput, toArrayBufferBytes } from '../../../lib/bytes.ts'
import {
  DEFAULT_TIMEOUT_MS,
  validateTimeoutMs,
  validateViewerSource,
  type TrustSource,
  type VerificationSummary,
  type ViewerSource,
} from '../../embed/_domain/config.ts'

const utf8 = new TextDecoder('utf-8', { fatal: true })

export interface LoadVerifiedOptions {
  readonly fetch?: typeof fetch
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly now?: Date
  readonly onPhase?: (phase: 'loading' | 'verifying') => void
}

export type LoadVerifiedResult =
  | {
      readonly ok: true
      readonly phase: 'ready'
      readonly bytes: Uint8Array<ArrayBuffer>
      readonly proofJson?: string
      readonly trustJson?: string
      readonly laterJsons?: readonly string[]
      readonly summary: VerificationSummary
      readonly opened?: OpenedRelease
      readonly item: Awaited<ReturnType<typeof unpack>>
    }
  | {
      readonly ok: false
      readonly phase: 'tampered' | 'error'
      readonly summary: VerificationSummary
      readonly reason: string
    }

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) return sanitizeDisplayText(cause.message, 512)
  return fallback
}

function unverifiedFailure(phase: 'tampered' | 'error', reason: string): LoadVerifiedResult {
  return {
    ok: false,
    phase,
    reason,
    summary: {
      verified: false,
      trustSource: 'unverified',
      scenes: [],
      reason,
    },
  }
}

function extractScenes(files: ReadonlyMap<string, Uint8Array>): string[] {
  const scenes: string[] = []
  for (const path of files.keys()) {
    if (path.startsWith('content/scene/') && path.endsWith('.pal')) {
      scenes.push(path.slice('content/'.length, -'.pal'.length))
    }
  }
  scenes.sort()
  if (scenes.length > 0) return scenes
  if (files.has('content/picture.pal')) return ['picture']
  return []
}

function extractTitle(item: Awaited<ReturnType<typeof unpack>>, fallback?: string): string | undefined {
  const scapeHeader = item.files.get('scape.pal')
  if (scapeHeader) {
    const parsed = header(utf8.decode(scapeHeader))
    return sanitizeDisplayText(parsed.title)
  }
  if (fallback) {
    const clean = sanitizeDisplayText(fallback)
    return clean || undefined
  }
  return undefined
}

function selectRelease(repo: Catalog['repos'][number], releaseId?: string): Release | undefined {
  if (releaseId !== undefined) {
    return repo.releases.find((r) => r.id === releaseId)
  }
  if (repo.latest) return repo.latest
  if (repo.latestReleaseId) {
    const found = repo.releases.find((r) => r.id === repo.latestReleaseId)
    if (found) return found
  }
  return repo.releases.reduce<Release | undefined>(
    (best, current) => (!best || current.sequence >= best.sequence ? current : best),
    undefined,
  )
}

function findCatalogRelease(
  catalog: Catalog,
  slug: string,
  releaseId?: string,
): { repo: Catalog['repos'][number]; release: Release } | undefined {
  const needle = slug.toLowerCase()
  for (const repo of catalog.repos) {
    const repoBase = repo.name.replace(/\.git$/i, '').toLowerCase()
    if (repoBase === needle || repo.name.toLowerCase() === needle) {
      const release = selectRelease(repo, releaseId)
      return release ? { repo, release } : undefined
    }
  }
  for (const repo of catalog.repos) {
    const matched = repo.releases.find((r) => r.id.toLowerCase() === needle)
    if (matched) {
      if (releaseId !== undefined && matched.id !== releaseId) return undefined
      return { repo, release: matched }
    }
  }
  return undefined
}

async function fetchBounded(
  url: string,
  maxBytes: number,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<Uint8Array<ArrayBuffer>> {
  signal.throwIfAborted()
  const response = await fetchFn(url, {
    signal,
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })
  const bytes = await readBoundedBytes(response, maxBytes)
  if (bytes.byteLength === 0) {
    throw Error('The server returned an empty file.')
  }
  return bytes
}

function decodeBase64Strict(text: string): Uint8Array<ArrayBuffer> {
  let binary: string
  try {
    binary = atob(text)
  } catch {
    throw Error('The proof file holds bytes that are not base64.')
  }
  if (btoa(binary) !== text) {
    throw Error('The proof file holds bytes that are not base64.')
  }
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

/**
 * Checks that a proof JSON file is structurally sound and names the unpacked manifest digest
 * (and expected release ID when known), even when no trust file is available for signature verification.
 */
async function checkProofMatchesManifest(
  proofJson: string,
  manifestId: string,
  expectedReleaseId?: string,
): Promise<string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(proofJson) as unknown
  } catch {
    throw Error('The proof file is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('Invalid proof fields.')
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.bytes !== 'string' || !Array.isArray(record.signatures)) {
    throw Error('Invalid proof fields.')
  }
  const raw = decodeBase64Strict(record.bytes)
  const decoded = decodeRecord(raw) as unknown as Record<string, unknown>
  if (!decoded || typeof decoded !== 'object' || decoded.kind !== 'release') {
    throw Error('The proof does not hold a release record.')
  }
  if (decoded.manifest !== manifestId) {
    throw Error('The release proof manifest digest does not match the .scape archive.')
  }
  const id = await recordId('stmt1', raw)
  if (expectedReleaseId !== undefined && id !== expectedReleaseId) {
    throw Error('The release proof ID does not match the catalog release.')
  }
  return id
}

function serializeLaterProofs(later?: readonly unknown[]): string[] | undefined {
  if (later === undefined) return undefined
  if (!Array.isArray(later)) throw Error('The later proofs must be a list.')
  return later.map((entry) => serializeJsonInput(entry, 'later release proof', MAX_PROOF))
}

function createStepSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parent?.reason)
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason)
    } else {
      parent.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  const timer = setTimeout(() => controller.abort(Error('The request timed out.')), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

async function verifyBytesAndProofs(params: {
  bytes: Uint8Array<ArrayBuffer>
  proofJson?: string
  trustJson?: string
  trustSourceWhenSigned?: 'user-trust' | 'node-preview'
  laterJsons?: readonly string[]
  expectedManifest?: string
  expectedReleaseId?: string
  fallbackTitle?: string
  now?: Date
}): Promise<LoadVerifiedResult> {
  const {
    bytes,
    proofJson,
    trustJson,
    trustSourceWhenSigned,
    laterJsons,
    expectedManifest,
    expectedReleaseId,
    fallbackTitle,
    now,
  } = params

  try {
    if (trustJson !== undefined) {
      if (proofJson === undefined) {
        return unverifiedFailure('tampered', 'A trust file was provided without a release proof.')
      }
      const opened = await openRelease(bytes, proofJson, trustJson, expectedManifest, {
        ...(laterJsons !== undefined ? { later: laterJsons } : {}),
        ...(now !== undefined ? { now } : {}),
      })
      if (expectedReleaseId !== undefined && opened.release.id !== expectedReleaseId) {
        return unverifiedFailure('tampered', 'The signed release ID does not match the advertised catalog release.')
      }
      const title = extractTitle(opened.item, fallbackTitle)
      const scenes = extractScenes(opened.item.files)
      const signers = [...opened.policy.owners]
      const trustSource: TrustSource = trustSourceWhenSigned ?? 'user-trust'
      const summary: VerificationSummary = {
        verified: true,
        trustSource,
        manifest: opened.item.id,
        releaseId: opened.release.id,
        ...(title !== undefined ? { title } : {}),
        scenes,
        ...(signers[0] !== undefined ? { author: signers[0] } : {}),
        signers,
        ...(opened.warnings.length > 0 ? { warnings: [...opened.warnings] } : {}),
      }
      return {
        ok: true,
        phase: 'ready',
        bytes,
        proofJson,
        trustJson,
        ...(laterJsons !== undefined ? { laterJsons } : {}),
        summary,
        opened,
        item: opened.item,
      }
    }

    const item = await unpack(bytes, expectedManifest)
    const releaseId =
      proofJson !== undefined ? await checkProofMatchesManifest(proofJson, item.id, expectedReleaseId) : undefined
    const title = extractTitle(item, fallbackTitle)
    const scenes = extractScenes(item.files)
    const summary: VerificationSummary = {
      verified: true,
      trustSource: 'manifest-only',
      manifest: item.id,
      ...(releaseId !== undefined ? { releaseId } : {}),
      ...(title !== undefined ? { title } : {}),
      scenes,
    }
    return {
      ok: true,
      phase: 'ready',
      bytes,
      ...(proofJson !== undefined ? { proofJson } : {}),
      summary,
      item,
    }
  } catch (cause) {
    return unverifiedFailure('tampered', errorMessage(cause, 'Cryptographic verification failed.'))
  }
}

/**
 * Fetches (when remote) and cryptographically verifies a `.scape` package using
 * `@xpscapes/protocol` and `@xpscapes/scape-core`.
 *
 * Security invariants:
 * - Node origins, slugs, and URLs are validated strictly before any network call.
 * - All network reads enforce `redirect: 'error'`, `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`,
 *   strict byte caps (`MAX_BYTES` / `MAX_PROOF`), and timeouts.
 * - Fails CLOSED into `phase: 'tampered'` whenever an advertised `trustUrl` preview fails to download
 *   or whenever SHA-256 manifest, file digest, release record, or cryptographic signature checks fail.
 * - Reports `trustSource` honestly: `'user-trust'`, `'node-preview'`, `'manifest-only'`, or `'unverified'`.
 */
export async function loadVerifiedScape(
  rawSource: ViewerSource,
  options: LoadVerifiedOptions = {},
): Promise<LoadVerifiedResult> {
  let source: ViewerSource
  let timeoutMs: number
  try {
    source = validateViewerSource(rawSource)
    timeoutMs = validateTimeoutMs(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  } catch (cause) {
    return unverifiedFailure('error', errorMessage(cause, 'Invalid viewer source.'))
  }

  const fetchFn = options.fetch ?? globalThis.fetch

  if (source.kind === 'bytes') {
    options.onPhase?.('verifying')
    let proofJson: string | undefined
    let trustJson: string | undefined
    let laterJsons: string[] | undefined
    try {
      proofJson = source.proof !== undefined ? serializeJsonInput(source.proof, 'release proof', MAX_PROOF) : undefined
      trustJson = source.trust !== undefined ? serializeJsonInput(source.trust, 'trust file', MAX_PROOF) : undefined
      laterJsons = serializeLaterProofs(source.later)
    } catch (cause) {
      return unverifiedFailure('tampered', errorMessage(cause, 'Invalid verification file.'))
    }
    return verifyBytesAndProofs({
      bytes: toArrayBufferBytes(source.bytes),
      proofJson,
      trustJson,
      trustSourceWhenSigned: trustJson !== undefined ? 'user-trust' : undefined,
      laterJsons,
      expectedManifest: source.expectedManifest,
      fallbackTitle: source.title,
      now: options.now,
    })
  }

  if (typeof fetchFn !== 'function') {
    return unverifiedFailure('error', 'No fetch implementation is available to load remote Scapes.')
  }

  const step = createStepSignal(options.signal, timeoutMs)
  try {
    options.onPhase?.('loading')

    if (source.kind === 'node') {
      let userTrustJson: string | undefined
      let laterJsons: string[] | undefined
      try {
        userTrustJson =
          source.trust !== undefined ? serializeJsonInput(source.trust, 'trust file', MAX_PROOF) : undefined
        laterJsons = serializeLaterProofs(source.later)
      } catch (cause) {
        return unverifiedFailure('tampered', errorMessage(cause, 'Invalid trust file.'))
      }

      let catalog: Catalog
      try {
        catalog = await readNodeCatalog(source.node, step.signal, fetchFn)
      } catch (cause) {
        return unverifiedFailure('error', errorMessage(cause, 'Could not load the node catalog.'))
      }

      const matched = findCatalogRelease(catalog, source.slug, source.releaseId)
      if (!matched) {
        return unverifiedFailure('error', `Could not find "${source.slug}" on ${catalog.origin}.`)
      }

      const { repo, release } = matched
      const needsPreview = userTrustJson === undefined && release.previewUrl !== undefined

      const [pkgResult, proofResult, previewResult] = await Promise.all([
        fetchBounded(release.packageUrl, MAX_BYTES, step.signal, fetchFn).then(
          (bytes) => ({ ok: true as const, bytes }),
          (cause: unknown) => ({ ok: false as const, cause }),
        ),
        fetchBounded(release.proofUrl, MAX_PROOF, step.signal, fetchFn).then(
          (bytes) => ({ ok: true as const, bytes }),
          (cause: unknown) => ({ ok: false as const, cause }),
        ),
        needsPreview && release.previewUrl
          ? fetchBounded(release.previewUrl, MAX_PROOF, step.signal, fetchFn).then(
              (bytes) => ({ ok: true as const, bytes }),
              (cause: unknown) => ({ ok: false as const, cause }),
            )
          : Promise.resolve({ ok: true as const, bytes: undefined }),
      ])

      step.signal.throwIfAborted()

      // Fail closed when the catalog advertised a signature preview (`trustUrl`) and it could not be loaded.
      if (!previewResult.ok) {
        return unverifiedFailure(
          'tampered',
          'Could not load the release signature preview advertised by this node. ' +
            errorMessage(previewResult.cause, 'Preview fetch failed.'),
        )
      }
      if (!pkgResult.ok) {
        return unverifiedFailure('error', errorMessage(pkgResult.cause, 'Could not download the .scape package.'))
      }
      if (!proofResult.ok) {
        return unverifiedFailure('error', errorMessage(proofResult.cause, 'Could not download the release proof.'))
      }

      options.onPhase?.('verifying')

      let proofJson: string
      let trustJson: string | undefined = userTrustJson
      try {
        proofJson = utf8.decode(proofResult.bytes)
        if (trustJson === undefined && previewResult.bytes !== undefined) {
          trustJson = utf8.decode(previewResult.bytes)
        }
      } catch {
        return unverifiedFailure('tampered', 'The node returned non-UTF-8 verification JSON.')
      }

      return verifyBytesAndProofs({
        bytes: pkgResult.bytes,
        proofJson,
        trustJson,
        trustSourceWhenSigned: userTrustJson !== undefined ? 'user-trust' : 'node-preview',
        laterJsons,
        expectedManifest: release.manifest,
        expectedReleaseId: release.id,
        fallbackTitle: repo.title ?? release.title ?? source.slug,
        now: options.now,
      })
    }

    // source.kind === 'url'
    let userTrustJson: string | undefined
    let laterJsons: string[] | undefined
    try {
      userTrustJson = source.trust !== undefined ? serializeJsonInput(source.trust, 'trust file', MAX_PROOF) : undefined
      laterJsons = serializeLaterProofs(source.later)
    } catch (cause) {
      return unverifiedFailure('tampered', errorMessage(cause, 'Invalid trust file.'))
    }

    const needsTrustUrl = userTrustJson === undefined && source.trustUrl !== undefined

    const [pkgResult, proofResult, trustUrlResult] = await Promise.all([
      fetchBounded(source.scapeUrl, MAX_BYTES, step.signal, fetchFn).then(
        (bytes) => ({ ok: true as const, bytes }),
        (cause: unknown) => ({ ok: false as const, cause }),
      ),
      source.proofUrl !== undefined
        ? fetchBounded(source.proofUrl, MAX_PROOF, step.signal, fetchFn).then(
            (bytes) => ({ ok: true as const, bytes }),
            (cause: unknown) => ({ ok: false as const, cause }),
          )
        : Promise.resolve({ ok: true as const, bytes: undefined }),
      needsTrustUrl && source.trustUrl !== undefined
        ? fetchBounded(source.trustUrl, MAX_PROOF, step.signal, fetchFn).then(
            (bytes) => ({ ok: true as const, bytes }),
            (cause: unknown) => ({ ok: false as const, cause }),
          )
        : Promise.resolve({ ok: true as const, bytes: undefined }),
    ])

    step.signal.throwIfAborted()

    if (!trustUrlResult.ok) {
      return unverifiedFailure(
        'tampered',
        'Could not load the advertised trust file. ' + errorMessage(trustUrlResult.cause, 'Trust fetch failed.'),
      )
    }
    if (!pkgResult.ok) {
      return unverifiedFailure('error', errorMessage(pkgResult.cause, 'Could not download the .scape package.'))
    }
    if (!proofResult.ok) {
      return unverifiedFailure(
        userTrustJson !== undefined || needsTrustUrl ? 'tampered' : 'error',
        errorMessage(proofResult.cause, 'Could not download the release proof.'),
      )
    }

    options.onPhase?.('verifying')

    let proofJson: string | undefined
    let trustJson: string | undefined = userTrustJson
    try {
      if (proofResult.bytes !== undefined) proofJson = utf8.decode(proofResult.bytes)
      if (trustJson === undefined && trustUrlResult.bytes !== undefined) {
        trustJson = utf8.decode(trustUrlResult.bytes)
      }
    } catch {
      return unverifiedFailure('tampered', 'The server returned non-UTF-8 verification JSON.')
    }

    return verifyBytesAndProofs({
      bytes: pkgResult.bytes,
      proofJson,
      trustJson,
      trustSourceWhenSigned: userTrustJson !== undefined ? 'user-trust' : 'node-preview',
      laterJsons,
      expectedManifest: source.expectedManifest,
      fallbackTitle: source.title,
      now: options.now,
    })
  } catch (cause) {
    return unverifiedFailure('error', errorMessage(cause, 'Could not load this Scape.'))
  } finally {
    step.cleanup()
  }
}
