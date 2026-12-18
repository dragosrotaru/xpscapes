import { expect, it, vi } from 'vitest'
import { MAX_BYTES } from '@xpscapes/scape-core/package'
import { MAX_PROOF } from '@xpscapes/scape-core/proof'
import { readBoundedBytes } from '@xpscapes/protocol/node/public-api'
import { downloadArtifacts } from './artifacts.ts'

const url = 'https://node.example.org/'
const scape = url + 'release.scape'
const proof = url + 'release.proof.json'
const trust = url + 'owner-records.json'
const later = url + 'later.proof.json'

it('allows an exact byte limit, preserves chunk order and cancels a stream over the limit', async () => {
  const cancel = vi.fn()
  const stream = (end: boolean) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(1, 2))
          c.enqueue(Uint8Array.of(3, 4))
          if (end) c.close()
        },
        cancel,
      }),
    )
  expect(await readBoundedBytes(stream(true), 4)).toEqual(Uint8Array.of(1, 2, 3, 4))
  const response = stream(false)
  await expect(readBoundedBytes(response, 3)).rejects.toThrow(/too large/)
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
})

it('limits the package and every proof and refuses redirects on every request', async () => {
  const request = vi.spyOn(globalThis, 'fetch')
  try {
    for (const target of [scape, proof, trust, later]) {
      for (const redirect of [true, false]) {
        request.mockClear()
        request.mockImplementation(async (address) => {
          if (address !== target) return Response.json({})
          if (redirect) return new Response(null, { status: 302, headers: { Location: url + 'moved' } })
          const size = target === scape ? MAX_BYTES : MAX_PROOF
          return new Response('{}', { headers: { 'Content-Length': String(size + 1) } })
        })
        await expect(downloadArtifacts(scape, proof, trust, [later])).rejects.toMatchObject({ status: 502 })
        const visited = request.mock.calls.map(([address]) => address)
        expect(visited).toContain(target)
        if (target !== scape) expect(visited).not.toContain(scape)
        for (const [, options] of request.mock.calls) {
          expect(options).toMatchObject({
            redirect: 'error',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
          })
          expect(options!.signal!.aborted).toBe(true)
        }
      }
    }
  } finally {
    request.mockRestore()
  }
})

it('shares a single byte budget across overlapping later proof reads', async () => {
  const chunk = new Uint8Array(MAX_PROOF).fill(32)
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (address) => {
    if (address === later)
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(chunk)
            c.close()
          },
        }),
      )
    return Response.json({})
  })
  try {
    await expect(downloadArtifacts(scape, proof, trust, Array(17).fill(later))).rejects.toThrow(/32 MiB/)
    expect(request.mock.calls.some(([address]) => address === scape)).toBe(false)
  } finally {
    request.mockRestore()
  }
})
