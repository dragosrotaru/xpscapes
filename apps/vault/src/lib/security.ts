import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Expiry, Need, ScopeCheckpoint, ScopeCode } from '@xpscapes/protocol/scope'

const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class VaultHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type ScopeVerificationErrorDetails = {
  readonly code: ScopeCode
  readonly checkStatus: 'invalid' | 'cannot-verify' | 'conflict'
  readonly reason: string
  readonly expiry?: Expiry
  readonly need?: readonly Need[]
  readonly ids?: readonly string[]
  readonly reset?: ScopeCheckpoint | null
  readonly evidenceRefused?: string | null
}

export class ScopeVerificationError extends VaultHttpError {
  readonly code: ScopeCode
  readonly checkStatus: 'invalid' | 'cannot-verify' | 'conflict'
  readonly expiry?: Expiry
  readonly need?: readonly Need[]
  readonly ids?: readonly string[]
  readonly reset?: ScopeCheckpoint | null
  readonly evidenceRefused?: string | null

  constructor(httpStatus: number, details: ScopeVerificationErrorDetails) {
    super(httpStatus, details.reason)
    this.code = details.code
    this.checkStatus = details.checkStatus
    if (details.expiry !== undefined) this.expiry = details.expiry
    if (details.need !== undefined) this.need = details.need
    if (details.ids !== undefined) this.ids = details.ids
    if (details.reset !== undefined) this.reset = details.reset
    if (details.evidenceRefused !== undefined) this.evidenceRefused = details.evidenceRefused
  }
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ')

const OFFLINE_VIEWER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob: data:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  'connect-src blob:',
  'worker-src blob:',
  'frame-src about:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ')

/** Hardened companion headers: NO CORS, strict CSP, no framing, no sniffing. */
export function applyCompanionHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', CSP)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
}

/** Strict zero-network offline CSP for the sandboxed `/viewer.html` Scape player. */
export function applyOfflineViewerHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', OFFLINE_VIEWER_CSP)
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Cache-Control', 'no-store')
}

/**
 * Enforces local companion boundary:
 * - Host must match listening loopback authority (`localhost:<port>`, `127.0.0.1:<port>`, or `[::1]:<port>`)
 * - Sec-Fetch-Site (when sent by a browser) must be `same-origin` or `none`
 * - Origin (required on non-GET; validated whenever present) must exactly match `http://<host>`
 * - Referer (validated whenever present) must parse to `http://<host>` with no credentials
 * - Per-session `X-XP-Token` CSRF header required on every non-GET/HEAD request
 */
export function verifyCompanionRequest(req: IncomingMessage, csrfToken: string): boolean {
  const port = req.socket.localPort
  const hostHeader = req.headers.host?.toLowerCase()
  if (!port || !hostHeader) return false

  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`])
  if (!allowedHosts.has(hostHeader)) return false

  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false
  }

  const origin = req.headers.origin
  const expectedOrigin = `http://${hostHeader}`
  const method = req.method ?? 'GET'
  const isRead = method === 'GET' || method === 'HEAD'

  if (origin !== undefined) {
    if (origin.toLowerCase() !== expectedOrigin) return false
  } else if (!isRead) {
    return false
  }

  const referer = req.headers.referer
  if (referer !== undefined) {
    if (typeof referer !== 'string') return false
    let parsedReferer: URL
    try {
      parsedReferer = new URL(referer)
    } catch {
      return false
    }
    if (
      parsedReferer.protocol !== 'http:' ||
      parsedReferer.username !== '' ||
      parsedReferer.password !== '' ||
      parsedReferer.origin.toLowerCase() !== expectedOrigin
    ) {
      return false
    }
  }

  if (!isRead) {
    const provided = req.headers['x-xp-token']
    if (typeof provided !== 'string' || provided.length !== csrfToken.length) return false
    const a = Buffer.from(provided, 'utf8')
    const b = Buffer.from(csrfToken, 'utf8')
    if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) return false
  }

  return true
}

export function sendVaultJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body, null, 2) + '\n', 'utf8')
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', payload.byteLength)
  res.setHeader('Cache-Control', 'no-store')
  res.end(payload)
}

export function readVaultJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const fail = (err: Error) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.byteLength
      if (total > maxBytes) {
        req.pause()
        fail(new VaultHttpError(413, 'Request body too large.'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      if (total === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(EXACT_UTF8.decode(Buffer.concat(chunks, total))) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(new VaultHttpError(400, 'Expected a JSON object body.'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        fail(new VaultHttpError(400, 'Malformed JSON body.'))
      }
    })
    req.on('error', fail)
  })
}
