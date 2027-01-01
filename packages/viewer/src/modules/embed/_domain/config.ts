import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import { MAX_LATER_PROOFS } from '@xpscapes/scape-core/proof'

export const DEFAULT_VIEWER_URL = '/player.html'
export const DEFAULT_VIEWER_SANDBOX = 'allow-scripts'
export const DEFAULT_TIMEOUT_MS = 30_000
export const MIN_TIMEOUT_MS = 1_000
export const MAX_TIMEOUT_MS = 120_000
export const MAX_SLUG_LENGTH = 256
export const MAX_URL_LENGTH = 2048
export const MAX_TITLE_LENGTH = 256
export const MAX_SCENE_LENGTH = 128

const BAD_CHARS = /[\s\\\p{Cc}\p{Cf}\p{Bidi_Control}]/u
const DISPLAY_CONTROL_CHARS = /[\p{Cc}\p{Bidi_Control}]/u
const MANIFEST_DIGEST = /^sha256:[0-9a-f]{64}$/
const STATEMENT_ID = /^stmt1:[0-9a-f]{64}$/
const SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
const SCENE_PATTERN = /^(?:picture|scene\/[a-z0-9][a-z0-9_-]*|[a-z0-9][a-z0-9_-]*)$/
const RELATIVE_PATH_PATTERN = /^\/(?!\/)[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=-]*$/
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c|00)/i
const RAW_TRAVERSAL = /(?:^|\/)\.\.(?:\/|$)/

export type ViewerPhase = 'idle' | 'loading' | 'verifying' | 'ready' | 'playing' | 'tampered' | 'error'

export type TrustSource = 'node-preview' | 'user-trust' | 'manifest-only' | 'unverified'

export interface VerificationSummary {
  readonly verified: boolean
  readonly trustSource: TrustSource
  readonly manifest?: string
  readonly releaseId?: string
  readonly title?: string
  readonly scenes: readonly string[]
  readonly author?: string
  readonly signers?: readonly string[]
  readonly warnings?: readonly string[]
  readonly reason?: string
}

export interface ViewerState {
  readonly phase: ViewerPhase
  readonly verification?: VerificationSummary
  readonly activeScene?: string
  readonly playing: boolean
  readonly controlsSupported: boolean
  readonly error?: string
}

export type ViewerBytesSource = {
  readonly kind: 'bytes'
  readonly bytes: Uint8Array
  readonly proof?: unknown
  readonly trust?: unknown
  readonly later?: readonly unknown[]
  readonly expectedManifest?: string
  readonly title?: string
}

export type ViewerNodeSource = {
  readonly kind: 'node'
  readonly node: string
  readonly slug: string
  readonly releaseId?: string
  readonly trust?: unknown
  readonly later?: readonly unknown[]
}

export type ViewerUrlSource = {
  readonly kind: 'url'
  readonly scapeUrl: string
  readonly proofUrl?: string
  readonly trustUrl?: string
  readonly trust?: unknown
  readonly later?: readonly unknown[]
  readonly expectedManifest?: string
  readonly title?: string
}

export type ViewerSource = ViewerBytesSource | ViewerNodeSource | ViewerUrlSource

export interface MountViewerOptions {
  readonly source?: ViewerSource
  readonly viewerUrl?: string
  readonly sandbox?: string
  readonly scene?: string | number
  readonly autoplay?: boolean
  readonly showBadge?: boolean
  readonly timeoutMs?: number
  readonly title?: string
  readonly fetch?: typeof fetch
  readonly now?: Date
}

export interface NormalizedMountOptions {
  readonly source?: ViewerSource
  readonly viewerUrl: string
  readonly sandbox: string
  readonly scene?: string | number
  readonly autoplay: boolean
  readonly showBadge: boolean
  readonly timeoutMs: number
  readonly title: string
  readonly fetch?: typeof fetch
  readonly now?: Date
}

/**
 * Validates and canonicalizes a node origin using `@xpscapes/protocol/node/address`.
 * Rejects `javascript:`, `data:`, non-HTTPS remote hosts, paths, queries, credentials, and malformed hosts.
 */
export function validateNodeOrigin(input: string): string {
  return nodeOrigin(input)
}

/**
 * Validates a Scape slug or statement release ID.
 * Rejects path traversal (`..`, `/`, `\`), percent-encoding tricks, schemes, queries, fragments, and control characters.
 */
export function validateSlug(input: string): string {
  if (typeof input !== 'string' || !input.length) throw Error('The Scape slug is empty.')
  if (input.length > MAX_SLUG_LENGTH) throw Error(`The Scape slug exceeds ${MAX_SLUG_LENGTH} characters.`)
  if (BAD_CHARS.test(input)) throw Error('The Scape slug contains disallowed whitespace or control characters.')
  if (
    input.includes('..') ||
    input.includes('/') ||
    input.includes('%') ||
    input.includes('?') ||
    input.includes('#')
  ) {
    throw Error('The Scape slug must not contain path traversal, slashes, query, or encoded characters.')
  }
  if (STATEMENT_ID.test(input)) return input
  if (!SLUG_PATTERN.test(input)) {
    throw Error('The Scape slug must start with a letter or digit and use only letters, digits, ".", "_" or "-".')
  }
  return input
}

/**
 * Validates a remote HTTPS URL (or loopback HTTP URL on localhost, 127.0.0.1, or [::1]).
 * Rejects `javascript:`, `data:`, `blob:`, `file:`, credentials, port 0, non-HTTPS remote hosts, and path traversal.
 */
export function validateRemoteUrl(input: string, label = 'URL'): string {
  if (typeof input !== 'string' || !input.length) throw Error(`The ${label} is empty.`)
  if (input.length > MAX_URL_LENGTH) throw Error(`The ${label} exceeds ${MAX_URL_LENGTH} characters.`)
  if (BAD_CHARS.test(input)) throw Error(`The ${label} contains whitespace, backslashes, or control characters.`)
  if (ENCODED_TRAVERSAL.test(input)) throw Error(`The ${label} must not contain encoded path traversal sequences.`)

  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw Error(`The ${label} is not a valid absolute URL.`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Error(`The ${label} must use https (or loopback http).`)
  }
  if (parsed.username || parsed.password) {
    throw Error(`The ${label} must not contain credentials.`)
  }
  if (parsed.port === '0') {
    throw Error(`The ${label} must not use port 0.`)
  }

  // Extract raw authority and path before URL parser normalization so tricks like
  // https://user@host, https://127.1/, or /../ are refused consistently with nodeOrigin().
  const afterScheme = input.slice(parsed.protocol.length)
  if (!afterScheme.startsWith('//')) {
    throw Error(`The ${label} must include "//" after the scheme.`)
  }
  const rest = afterScheme.slice(2)
  const slashIndex = rest.search(/[/?#]/)
  const rawAuthority = slashIndex === -1 ? rest : rest.slice(0, slashIndex)
  const rawPathAndQuery = slashIndex === -1 ? '/' : rest.slice(slashIndex)
  const rawPath = rawPathAndQuery.split(/[?#]/, 1)[0] ?? '/'
  if (rawAuthority.includes('@')) {
    throw Error(`The ${label} must not contain credentials.`)
  }
  if (RAW_TRAVERSAL.test(rawPath) || RAW_TRAVERSAL.test(parsed.pathname)) {
    throw Error(`The ${label} must not contain path traversal segments ("..").`)
  }

  // Canonicalize and enforce HTTPS-or-loopback + IPv4/host rules via protocol nodeOrigin().
  nodeOrigin(`${parsed.protocol}//${rawAuthority}`)
  return parsed.href
}

/**
 * Validates the sandboxed iframe `viewerUrl`.
 * Accepts either a clean same-origin root-relative path (default `/player.html`) or a validated
 * `https://` / loopback `http://` URL. Refuses `javascript:`, `data:`, protocol-relative `//`, and `..`.
 */
export function validateViewerUrl(input?: string): string {
  const value = input === undefined ? DEFAULT_VIEWER_URL : input
  if (typeof value !== 'string' || !value.length) throw Error('The viewer URL is empty.')
  if (value.length > MAX_URL_LENGTH) throw Error(`The viewer URL exceeds ${MAX_URL_LENGTH} characters.`)
  if (BAD_CHARS.test(value)) {
    throw Error('The viewer URL contains whitespace, backslashes, or control characters.')
  }
  if (ENCODED_TRAVERSAL.test(value)) {
    throw Error('The viewer URL must not contain encoded path traversal sequences.')
  }

  if (value.startsWith('/')) {
    if (value.startsWith('//')) {
      throw Error('The viewer URL must not be a protocol-relative URL.')
    }
    const rawPath = value.split(/[?#]/, 1)[0] ?? value
    if (RAW_TRAVERSAL.test(rawPath)) {
      throw Error('The viewer URL must not contain path traversal segments ("..").')
    }
    if (!RELATIVE_PATH_PATTERN.test(value)) {
      throw Error('The viewer URL contains invalid characters.')
    }
    return value
  }

  return validateRemoteUrl(value, 'viewer URL')
}

/**
 * Enforces strict opaque-origin iframe sandboxing (`allow-scripts` only).
 * Never allows `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-forms`, or arbitrary tokens.
 */
export function validateSandbox(input?: string): string {
  const value = input === undefined ? DEFAULT_VIEWER_SANDBOX : input.trim()
  if (value !== DEFAULT_VIEWER_SANDBOX) {
    throw Error(
      `The iframe sandbox must be strictly "${DEFAULT_VIEWER_SANDBOX}" with no allow-same-origin or extra privileges.`,
    )
  }
  return value
}

export function validateManifestDigest(input?: string): string | undefined {
  if (input === undefined) return undefined
  if (typeof input !== 'string' || !MANIFEST_DIGEST.test(input)) {
    throw Error('The expected manifest digest must be a sha256:<64 hex> string.')
  }
  return input
}

export function validateReleaseId(input?: string): string | undefined {
  if (input === undefined) return undefined
  if (typeof input !== 'string' || !STATEMENT_ID.test(input)) {
    throw Error('The release ID must be a stmt1:<64 hex> string.')
  }
  return input
}

export function validateTitle(input?: string): string | undefined {
  if (input === undefined) return undefined
  if (typeof input !== 'string') throw Error('The title must be a string.')
  if (DISPLAY_CONTROL_CHARS.test(input)) throw Error('The title must not contain control characters.')
  const trimmed = input.trim()
  if (!trimmed) return undefined
  if (trimmed.length > MAX_TITLE_LENGTH) throw Error(`The title exceeds ${MAX_TITLE_LENGTH} characters.`)
  return trimmed
}

export function validateSceneInput(input: string | number): string | number {
  if (typeof input === 'number') {
    if (!Number.isSafeInteger(input) || input < 0) {
      throw Error('The scene index must be a non-negative safe integer.')
    }
    return input
  }
  if (typeof input !== 'string' || !input.length || input.length > MAX_SCENE_LENGTH) {
    throw Error('The scene name is empty or too long.')
  }
  if (BAD_CHARS.test(input) || input.includes('..')) {
    throw Error('The scene name contains disallowed characters.')
  }
  if (!SCENE_PATTERN.test(input)) {
    throw Error('The scene name must match "picture", "scene/<name>", or a lowercase scene identifier.')
  }
  return input
}

export function validateNow(now?: Date): Date {
  if (now === undefined) return new Date()
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw Error('The verification timestamp must be a valid Date.')
  }
  return now
}

function validateLaterList(later: readonly unknown[] | undefined, hasProofAndTrust: boolean): void {
  if (later === undefined) return
  if (!Array.isArray(later)) {
    throw Error('The proofs of later releases must be a list.')
  }
  if (later.length > MAX_LATER_PROOFS) {
    throw Error(`Give at most ${MAX_LATER_PROOFS} proofs of later releases.`)
  }
  if (later.length > 0 && !hasProofAndTrust) {
    throw Error('Later release proofs require both a release proof and a trust file.')
  }
}

/**
 * Validates and normalizes a `ViewerSource` before any network or cryptographic work begins.
 */
export function validateViewerSource(source: ViewerSource): ViewerSource {
  if (!source || typeof source !== 'object') {
    throw Error('A viewer source object is required.')
  }
  switch (source.kind) {
    case 'bytes': {
      if (!(source.bytes instanceof Uint8Array)) {
        throw Error('The bytes source requires a Uint8Array.')
      }
      if (source.bytes.byteLength === 0) {
        throw Error('The Scape byte buffer is empty.')
      }
      if (source.bytes.byteLength > MAX_BYTES) {
        throw Error('The Scape byte buffer exceeds the 256 MiB package limit.')
      }
      if (source.trust !== undefined && source.proof === undefined) {
        throw Error('A trust record requires a release proof.')
      }
      validateLaterList(source.later, source.proof !== undefined && source.trust !== undefined)
      return {
        kind: 'bytes',
        bytes: source.bytes,
        ...(source.proof !== undefined ? { proof: source.proof } : {}),
        ...(source.trust !== undefined ? { trust: source.trust } : {}),
        ...(source.later !== undefined ? { later: source.later } : {}),
        ...(source.expectedManifest !== undefined
          ? { expectedManifest: validateManifestDigest(source.expectedManifest) }
          : {}),
        ...(source.title !== undefined ? { title: validateTitle(source.title) } : {}),
      }
    }
    case 'node': {
      const origin = validateNodeOrigin(source.node)
      const slug = validateSlug(source.slug)
      const releaseId = validateReleaseId(source.releaseId)
      validateLaterList(source.later, source.trust !== undefined)
      return {
        kind: 'node',
        node: origin,
        slug,
        ...(releaseId !== undefined ? { releaseId } : {}),
        ...(source.trust !== undefined ? { trust: source.trust } : {}),
        ...(source.later !== undefined ? { later: source.later } : {}),
      }
    }
    case 'url': {
      const scapeUrl = validateRemoteUrl(source.scapeUrl, 'scapeUrl')
      const proofUrl = source.proofUrl !== undefined ? validateRemoteUrl(source.proofUrl, 'proofUrl') : undefined
      const trustUrl = source.trustUrl !== undefined ? validateRemoteUrl(source.trustUrl, 'trustUrl') : undefined
      if ((trustUrl !== undefined || source.trust !== undefined) && proofUrl === undefined) {
        throw Error('Signature verification requires proofUrl when trust or trustUrl is provided.')
      }
      validateLaterList(source.later, proofUrl !== undefined && (trustUrl !== undefined || source.trust !== undefined))
      const expectedManifest = validateManifestDigest(source.expectedManifest)
      const title = validateTitle(source.title)
      return {
        kind: 'url',
        scapeUrl,
        ...(proofUrl !== undefined ? { proofUrl } : {}),
        ...(trustUrl !== undefined ? { trustUrl } : {}),
        ...(source.trust !== undefined ? { trust: source.trust } : {}),
        ...(source.later !== undefined ? { later: source.later } : {}),
        ...(expectedManifest !== undefined ? { expectedManifest } : {}),
        ...(title !== undefined ? { title } : {}),
      }
    }
    default:
      throw Error('Unsupported viewer source kind.')
  }
}

export function validateTimeoutMs(timeoutMs?: number): number {
  const value = timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : timeoutMs
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw Error(`The timeout must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms.`)
  }
  return value
}

export function validateMountOptions(options: MountViewerOptions = {}): NormalizedMountOptions {
  if (!options || typeof options !== 'object') {
    throw Error('Mount options must be an object.')
  }
  const source = options.source !== undefined ? validateViewerSource(options.source) : undefined
  const viewerUrl = validateViewerUrl(options.viewerUrl)
  const sandbox = validateSandbox(options.sandbox)
  const scene = options.scene !== undefined ? validateSceneInput(options.scene) : undefined
  const timeoutMs = validateTimeoutMs(options.timeoutMs)
  const title = validateTitle(options.title) ?? 'XP Scapes viewer'
  const now = options.now !== undefined ? validateNow(options.now) : undefined
  return {
    ...(source !== undefined ? { source } : {}),
    viewerUrl,
    sandbox,
    ...(scene !== undefined ? { scene } : {}),
    autoplay: options.autoplay === true,
    showBadge: options.showBadge !== false,
    timeoutMs,
    title,
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(now !== undefined ? { now } : {}),
  }
}

export function createInitialViewerState(): ViewerState {
  return {
    phase: 'idle',
    playing: false,
    controlsSupported: false,
  }
}
