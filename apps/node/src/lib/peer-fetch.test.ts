import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpError } from './http.ts'
import { fetchPeerBytes, fetchPeerJson } from './peer-fetch.ts'

describe('fetchPeerBytes / fetchPeerJson (shared readBoundedBody core)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('refuses an oversized declared Content-Length on allowNonOk error bodies before pulling bytes and cancels the stream', async () => {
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
      vi.fn(async () => new Response(stream, { status: 409, headers: { 'content-length': '9999' } })),
    )

    await expect(
      fetchPeerBytes('https://peer.example/api/v1/owners', { maxBytes: 128, allowNonOk: true }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpError && error.status === 502 && /exceeded 128 bytes/.test(error.message),
    )
    expect(pulled).toBe(0)
    expect(cancelled).toBe(true)
  })

  it('refuses a streaming overflow on allowNonOk error bodies without Content-Length and cancels the stream', async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(100))
      },
      cancel() {
        cancelled = true
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 500 })),
    )

    await expect(
      fetchPeerBytes('https://peer.example/api/v1/owners', { maxBytes: 150, allowNonOk: true }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof HttpError && error.status === 502 && /exceeded 150 bytes/.test(error.message),
    )
    expect(cancelled).toBe(true)
  })

  it('reads bounded allowNonOk error payloads cleanly and parses valid 2xx JSON', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'conflict' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', mockFetch)

    const nonOk = await fetchPeerBytes('https://peer.example/err', { maxBytes: 256, allowNonOk: true })
    expect(nonOk.status).toBe(409)
    expect(nonOk.ok).toBe(false)
    expect(new TextDecoder().decode(nonOk.bytes)).toBe('{"error":"conflict"}')

    const parsed = await fetchPeerJson<{ ok: boolean }>('https://peer.example/ok', { maxBytes: 256 })
    expect(parsed).toEqual({ ok: true })
  })
})
