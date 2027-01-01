import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class DesktopHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function buildDesktopCsp(studioOrigin?: string): string {
  const frameSrc = studioOrigin ? `frame-src 'self' ${studioOrigin}` : "frame-src 'self'"
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    frameSrc,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ')
}

export const DESKTOP_CSP = buildDesktopCsp()

export const EMBEDDED_VAULT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ')

/** Hardened local desktop security headers: no CORS, strict CSP, no framing, no MIME sniffing. */
export function applyDesktopHeaders(res: ServerResponse, studioOrigin?: string): void {
  res.setHeader('Content-Security-Policy', buildDesktopCsp(studioOrigin))
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
}

/** Hardened headers for `/embedded-vault/*` framed strictly inside the Desktop Space 3 iframe. */
export function applyEmbeddedVaultHeaders(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', EMBEDDED_VAULT_CSP)
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Cache-Control', 'no-store')
}

/**
 * Enforces the loopback-only desktop boundary matching `@xpscapes/vault`:
 * - Host must match listening loopback authority (`localhost:<port>`, `127.0.0.1:<port>`, or `[::1]:<port>`)
 * - Sec-Fetch-Site (when sent by a browser) must be `same-origin` or `none`
 * - Origin (required on non-GET/HEAD; validated whenever present) must equal `http://<host>`
 * - Referer (validated whenever present) must parse to `http://<host>` with no credentials
 * - Per-session `X-XP-Token` CSRF header required on every non-GET/HEAD request
 */
export function verifyDesktopRequest(req: IncomingMessage, csrfToken: string): boolean {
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

export function sendDesktopJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body, null, 2) + '\n', 'utf8')
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', payload.byteLength)
  res.setHeader('Cache-Control', 'no-store')
  res.end(payload)
}

export function readDesktopJsonBody(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<Record<string, unknown>> {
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
        fail(new DesktopHttpError(413, 'Request body too large.'))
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
          fail(new DesktopHttpError(400, 'Expected a JSON object body.'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        fail(new DesktopHttpError(400, 'Malformed JSON body.'))
      }
    })
    req.on('error', fail)
  })
}
