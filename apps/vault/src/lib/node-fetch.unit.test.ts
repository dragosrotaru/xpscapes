import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchVaultNodeBytes, fetchVaultNodeJson } from './node-fetch.ts'
import { VaultHttpError } from './security.ts'

describe('fetchVaultNodeBytes / fetchVaultNodeJson (shared readBoundedBody core)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('refuses an oversized declared Content-Length on allowNonOk responses before reading and cancels the stream', async () => {
    let pulled = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1
          controller.enqueue(new Uint8Array(64))
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 422, headers: { 'content-length': '4096' } })),
    )

    await expect(
      fetchVaultNodeBytes('https://node.example/api/v1/identities', { maxBytes: 256, allowNonOk: true }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof VaultHttpError && error.status === 502 && /exceeded size limit/i.test(error.message),
    )
    expect(pulled).toBe(0)
    expect(cancelled).toBe(true)
  })

  it('refuses a streaming overflow on allowNonOk responses without Content-Length and cancels the stream', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(128))
      },
      cancel() {
        cancelled = true
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 503 })),
    )

    await expect(
      fetchVaultNodeBytes('https://node.example/api/v1/identities', { maxBytes: 200, allowNonOk: true }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof VaultHttpError && error.status === 502 && /exceeded size limit/i.test(error.message),
    )
    expect(cancelled).toBe(true)
  })

  it('returns bounded allowNonOk JSON payloads without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ code: 'D-CONFLICT' }), { status: 409 })),
    )

    const result = await fetchVaultNodeJson<{ code: string }>('https://node.example/api/v1/scope', {
      maxBytes: 256,
      allowNonOk: true,
    })
    expect(result).toEqual({ status: 409, ok: false, data: { code: 'D-CONFLICT' } })
  })
})
