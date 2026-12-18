import { readBoundedBytes } from '@xpscapes/protocol/node/public-api'
import { HttpError } from './http.ts'

export const DEFAULT_PEER_TIMEOUT_MS = 30_000
export const DEFAULT_PEER_JSON_LIMIT = 4 * 1024 * 1024

/**
 * Hardened outbound HTTP reader for peer nodes & resolvers:
 * - Blocks all HTTP redirects (`redirect: 'error'`) to prevent SSRF redirect hopping.
 * - Enforces an `AbortSignal.timeout` deadline.
 * - Enforces a streaming hard byte cap (`readBoundedBytes`) so hostile peers cannot trigger OOM.
 */
export async function fetchPeerBytes(
  url: string,
  options: {
    init?: RequestInit
    maxBytes: number
    timeoutMs?: number
    allowNonOk?: boolean
  },
): Promise<{ status: number; ok: boolean; bytes: Uint8Array<ArrayBuffer> }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PEER_TIMEOUT_MS
  const signal = options.init?.signal
    ? AbortSignal.any([options.init.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  const response = await fetch(url, {
    ...options.init,
    signal,
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  })

  if (!response.ok && !options.allowNonOk) {
    await response.body?.cancel().catch(() => {})
    throw new HttpError(502, `Peer request to ${url} failed with HTTP ${response.status}.`)
  }

  // `readBoundedBytes` throws on !response.ok; for allowNonOk error payloads, bound manually.
  if (!response.ok) {
    const reader = response.body?.getReader()
    if (!reader) {
      return { status: response.status, ok: false, bytes: new Uint8Array(new ArrayBuffer(0)) }
    }
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > options.maxBytes) {
          await reader.cancel().catch(() => {})
          throw new HttpError(502, `Peer error response from ${url} exceeded ${options.maxBytes} bytes.`)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const out = new Uint8Array(new ArrayBuffer(total))
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { status: response.status, ok: false, bytes: out }
  }

  const raw = await readBoundedBytes(response, options.maxBytes)
  const owned = new Uint8Array(new ArrayBuffer(raw.byteLength))
  owned.set(raw)
  return { status: response.status, ok: true, bytes: owned }
}

export async function fetchPeerJson<T = unknown>(
  url: string,
  options: {
    init?: RequestInit
    maxBytes?: number
    timeoutMs?: number
  } = {},
): Promise<T> {
  const { bytes } = await fetchPeerBytes(url, {
    init: options.init,
    maxBytes: options.maxBytes ?? DEFAULT_PEER_JSON_LIMIT,
    timeoutMs: options.timeoutMs,
  })
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T
  } catch {
    throw new HttpError(502, `Peer response from ${url} was not valid UTF-8 JSON.`)
  }
}
