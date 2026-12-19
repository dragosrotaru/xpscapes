import { BodyTooLarge, readBoundedBody } from '@xpscapes/protocol/node/public-api'
import { HttpError } from './http.ts'

export const DEFAULT_PEER_TIMEOUT_MS = 30_000
export const DEFAULT_PEER_JSON_LIMIT = 4 * 1024 * 1024

/**
 * Hardened outbound HTTP reader for peer nodes & resolvers:
 * - Blocks all HTTP redirects (`redirect: 'error'`) to prevent SSRF redirect hopping.
 * - Enforces an `AbortSignal.timeout` deadline.
 * - Reads every response (both 2xx and `allowNonOk` error bodies) through the shared protocol
 *   `readBoundedBody` core so oversized `Content-Length` headers and streams are refused and cancelled.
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

  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await readBoundedBody(response, options.maxBytes)
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      const kind = response.ok ? 'response' : 'error response'
      throw new HttpError(502, `Peer ${kind} from ${url} exceeded ${options.maxBytes} bytes.`)
    }
    throw new HttpError(
      502,
      `Peer response from ${url} failed to read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return { status: response.status, ok: response.ok, bytes }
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
