import { readBoundedBytes } from '@xpscapes/protocol/node/public-api'
import { VaultHttpError } from './security.ts'

export const DEFAULT_VAULT_NODE_TIMEOUT_MS = 30_000
export const DEFAULT_VAULT_NODE_JSON_LIMIT = 2 * 1024 * 1024

/**
 * Hardened outbound HTTP reader for Vault companion requests to `xpscapes-node@1` servers:
 * - Blocks ALL HTTP redirects (`redirect: 'error'`) so hostile nodes cannot redirect `X-XP-Auth` or SSRF to internal hosts.
 * - Enforces an `AbortSignal.timeout` deadline.
 * - Enforces a streaming hard byte cap (`readBoundedBytes` or manual bounded stream on non-2xx) to prevent OOM.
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

  if (!response.ok) {
    if (!options.allowNonOk) {
      await response.body?.cancel().catch(() => {})
      throw new VaultHttpError(
        response.status >= 400 && response.status < 600 ? response.status : 502,
        `Node returned HTTP ${response.status}.`,
      )
    }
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
          throw new VaultHttpError(502, `Node error response exceeded ${options.maxBytes} bytes.`)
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

  let raw: Uint8Array
  try {
    raw = await readBoundedBytes(response, options.maxBytes)
  } catch (error) {
    throw new VaultHttpError(
      502,
      `Node response exceeded size limit or failed to read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const owned = new Uint8Array(new ArrayBuffer(raw.byteLength))
  owned.set(raw)
  return { status: response.status, ok: true, bytes: owned }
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
