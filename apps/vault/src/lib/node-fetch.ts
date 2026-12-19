import { BodyTooLarge, readBoundedBody } from '@xpscapes/protocol/node/public-api'
import { VaultHttpError } from './security.ts'

export const DEFAULT_VAULT_NODE_TIMEOUT_MS = 30_000
export const DEFAULT_VAULT_NODE_JSON_LIMIT = 2 * 1024 * 1024

/**
 * Hardened outbound HTTP reader for Vault companion requests to `xpscapes-node@1` servers:
 * - Blocks ALL HTTP redirects (`redirect: 'error'`) so hostile nodes cannot redirect `X-XP-Auth` or SSRF to internal hosts.
 * - Enforces an `AbortSignal.timeout` deadline.
 * - Reads every response (both 2xx and `allowNonOk` error bodies) through the shared protocol
 *   `readBoundedBody` core so oversized `Content-Length` headers and streams are refused and cancelled.
 */
export async function fetchVaultNodeBytes(
  url: string,
  options: {
    init?: RequestInit
    maxBytes: number
    timeoutMs?: number
    allowNonOk?: boolean
  },
): Promise<{ status: number; ok: boolean; bytes: Uint8Array<ArrayBuffer> }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_VAULT_NODE_TIMEOUT_MS
  const signal = options.init?.signal
    ? AbortSignal.any([options.init.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  let response: Response
  try {
    response = await fetch(url, {
      ...options.init,
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
  } catch (error) {
    throw new VaultHttpError(
      502,
      `Node request failed (redirects are blocked): ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!response.ok && !options.allowNonOk) {
    await response.body?.cancel().catch(() => {})
    throw new VaultHttpError(
      response.status >= 400 && response.status < 600 ? response.status : 502,
      `Node returned HTTP ${response.status}.`,
    )
  }

  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await readBoundedBody(response, options.maxBytes)
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      const kind = response.ok ? 'response' : 'error response'
      throw new VaultHttpError(502, `Node ${kind} exceeded size limit (${options.maxBytes} bytes): ${error.message}`)
    }
    throw new VaultHttpError(
      502,
      `Node response exceeded size limit or failed to read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  return { status: response.status, ok: response.ok, bytes }
}

export async function fetchVaultNodeJson<T = unknown>(
  url: string,
  options: {
    init?: RequestInit
    maxBytes?: number
    timeoutMs?: number
    allowNonOk?: boolean
  } = {},
): Promise<{ status: number; ok: boolean; data: T }> {
  const { status, ok, bytes } = await fetchVaultNodeBytes(url, {
    init: options.init,
    maxBytes: options.maxBytes ?? DEFAULT_VAULT_NODE_JSON_LIMIT,
    timeoutMs: options.timeoutMs,
    allowNonOk: options.allowNonOk,
  })
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as T
    return { status, ok, data }
  } catch {
    throw new VaultHttpError(502, 'Node returned malformed UTF-8 JSON.')
  }
}
