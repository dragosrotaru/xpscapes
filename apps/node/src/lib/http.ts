import type { IncomingMessage, ServerResponse } from 'node:http'

export class HttpError extends Error {
  readonly status: number
  readonly details?: Record<string, unknown>
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message)
    this.status = status
    this.details = details
  }
}

export function applySecurityHeaders(res: ServerResponse, corsOrigin: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin')
  if (corsOrigin) {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin)
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS, HEAD')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-XP-Auth')
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, cacheControl = 'no-store'): void {
  const payload = Buffer.from(JSON.stringify(body, null, 2) + '\n', 'utf8')
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', payload.byteLength)
  res.setHeader('Cache-Control', cacheControl)
  res.end(payload)
}

export function sendBytes(
  res: ServerResponse,
  status: number,
  bytes: Uint8Array,
  contentType: string,
  cacheControl = 'public, max-age=31536000, immutable',
): void {
  res.statusCode = status
  res.setHeader('Content-Type', contentType)
  res.setHeader('Content-Length', bytes.byteLength)
  res.setHeader('Cache-Control', cacheControl)
  res.end(bytes)
}

export function readBodyBytes(req: IncomingMessage, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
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
        fail(new HttpError(413, `Request body exceeds ${maxBytes} byte limit.`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      const combined = Buffer.concat(chunks, total)
      const ab = new ArrayBuffer(combined.byteLength)
      const out = new Uint8Array(ab)
      out.set(combined)
      resolve(out)
    })
    req.on('error', (err) => fail(err))
  })
}

export const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const bytes = await readBodyBytes(req, maxBytes)
  if (!bytes.byteLength) return {}
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    throw new HttpError(400, 'Malformed JSON request body.')
  }
}

export async function readStrictJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const bytes = await readBodyBytes(req, maxBytes)
  if (!bytes.byteLength) {
    throw new HttpError(400, 'Request body must be a JSON object.')
  }
  let text: string
  try {
    text = EXACT_UTF8.decode(bytes)
  } catch {
    throw new HttpError(400, 'Request body must be valid UTF-8.')
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new HttpError(400, 'Malformed JSON request body.')
  }
}

export function decodeBase64Strict(input: string, maxDecodedBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string' || !input.length) {
    throw new HttpError(400, 'Expected non-empty base64 payload.')
  }
  const normalized = input.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new HttpError(400, 'Invalid base64 encoding.')
  }
  const estimated = Math.floor((normalized.length * 3) / 4)
  if (estimated > maxDecodedBytes + 3) {
    throw new HttpError(413, 'Base64 payload exceeds allowed limit.')
  }
  const buf = Buffer.from(normalized, 'base64')
  if (buf.byteLength > maxDecodedBytes) {
    throw new HttpError(413, 'Decoded payload exceeds allowed limit.')
  }
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}
