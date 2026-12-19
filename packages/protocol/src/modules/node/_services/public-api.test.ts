import { describe, expect, it } from 'vitest'
import { BodyTooLarge, NodeHttpError, readBoundedBody, readBoundedBytes, readBoundedJson } from './public-api.ts'

/** A stream of the given pieces, with a count of the pieces that were pulled and of each cancel. */
function source(pieces: Uint8Array[], options: { endless?: boolean; failAt?: number } = {}) {
  const seen = { pulled: 0, cancelled: 0 }
  let at = 0
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        seen.pulled++
        if (options.failAt === at) return controller.error(Error('The connection broke.'))
        if (options.endless) return controller.enqueue(new Uint8Array(1000).fill(7))
        const piece = pieces[at++]
        if (piece) controller.enqueue(piece)
        else controller.close()
      },
      cancel() {
        seen.cancelled++
      },
    },
    // Pull only when the reader asks: the counts then show each read.
    { highWaterMark: 0 },
  )
  return { stream, seen }
}

const bytes = (size: number, fill = 1) => new Uint8Array(size).fill(fill)

function answer(stream: ReadableStream<Uint8Array> | null, status = 200, length?: number) {
  return new Response(stream, { status, headers: length === undefined ? {} : { 'content-length': String(length) } })
}

describe('the shared reader of a node answer with a byte limit', () => {
  it('reads a body of exactly the limit, and refuses one byte more', async () => {
    // With no declared length, and with a declared length that is true.
    for (const declared of [false, true]) {
      const exact = source([bytes(4), bytes(6, 2)])
      expect(await readBoundedBody(answer(exact.stream, 200, declared ? 10 : undefined), 10)).toEqual(
        Uint8Array.of(1, 1, 1, 1, 2, 2, 2, 2, 2, 2),
      )
      const over = source([bytes(4), bytes(7, 2)])
      const error = await readBoundedBody(answer(over.stream, 200, declared ? 11 : undefined), 10).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(BodyTooLarge)
      expect((error as Error).message).toBe('The node response is too large.')
      expect(over.seen.cancelled).toBe(1)
    }
  })

  it('refuses a declared length over the limit before it reads, even when the body is small', async () => {
    const small = source([bytes(3)])
    const error = await readBoundedBody(answer(small.stream, 200, 11), 10).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BodyTooLarge)
    expect(small.seen.pulled).toBe(0)
    expect(small.seen.cancelled).toBe(1)
  })

  it('counts the bytes that arrive when there is no declared length, or a declared length that is false', async () => {
    const many = source(Array.from({ length: 100 }, () => bytes(100)))
    expect((await readBoundedBody(answer(many.stream), 10_000)).byteLength).toBe(10_000)
    // A declared length that is too small, or no number, changes nothing: the arrived bytes count.
    const lies = source([bytes(50), bytes(50)])
    expect((await readBoundedBody(answer(lies.stream, 200, 5), 100)).byteLength).toBe(100)
    const words = new Response(source([bytes(50)]).stream, { headers: { 'content-length': 'many' } })
    expect((await readBoundedBody(words, 100)).byteLength).toBe(50)
  })

  it('never allocates for a declared length alone', async () => {
    const small = source([bytes(3)])
    const got = await readBoundedBody(answer(small.stream, 200, 1 << 30), 1 << 30)
    expect(got.byteLength).toBe(3)
    expect(got.buffer.byteLength).toBeLessThanOrEqual(4096)
  })

  it('stops a body that never ends at the limit, and cancels it', async () => {
    const endless = source([], { endless: true })
    await expect(readBoundedBody(answer(endless.stream), 50_000)).rejects.toBeInstanceOf(BodyTooLarge)
    expect(endless.seen.pulled).toBe(51)
    expect(endless.seen.cancelled).toBe(1)
  })

  it('reads the body of a status 500 up to the limit', async () => {
    const text = new TextEncoder().encode('{"error":"Disk full."}')
    expect(await readBoundedBody(answer(source([text]).stream, 500), 100)).toEqual(text)
    const large = source([bytes(60), bytes(60)])
    await expect(readBoundedBody(answer(large.stream, 500), 100)).rejects.toBeInstanceOf(BodyTooLarge)
    expect(large.seen.cancelled).toBe(1)
  })

  it('gives the error of a stream that breaks in the middle, not a refusal for size', async () => {
    const broken = source([bytes(5), bytes(5)], { failAt: 1 })
    const error = await readBoundedBody(answer(broken.stream), 100).catch((caught: unknown) => caught)
    expect(error).not.toBeInstanceOf(BodyTooLarge)
    expect((error as Error).message).toBe('The connection broke.')
  })

  it('stops with the error of onBytes, and cancels the stream', async () => {
    const counted = source([bytes(5), bytes(5)])
    const sizes: number[] = []
    const error = await readBoundedBody(answer(counted.stream), 100, (n) => {
      sizes.push(n)
      if (sizes.length === 2) throw Error('The budget is spent.')
    }).catch((caught: unknown) => caught)
    expect((error as Error).message).toBe('The budget is spent.')
    expect(sizes).toEqual([5, 5])
    expect(counted.seen.cancelled).toBe(1)
  })

  it('refuses a second read after a refusal, so the missing bytes never look like an empty answer', async () => {
    const response = answer(source([bytes(20)]).stream)
    await expect(readBoundedBody(response, 10)).rejects.toBeInstanceOf(BodyTooLarge)
    await expect(readBoundedBody(response, 100)).rejects.toThrow('The node response was read before.')
    const declared = answer(source([bytes(3)]).stream, 200, 20)
    await expect(readBoundedBody(declared, 10)).rejects.toBeInstanceOf(BodyTooLarge)
    await expect(readBoundedBody(declared, 100)).rejects.toThrow('The node response was read before.')
  })

  it('refuses a declared length over the limit also for an answer with no body', async () => {
    const empty = new Response(null, { status: 204, headers: { 'content-length': '11' } })
    await expect(readBoundedBody(empty, 10)).rejects.toBeInstanceOf(BodyTooLarge)
  })

  it('gives no bytes for an answer with no body, and refuses a limit that is not a positive whole number', async () => {
    expect((await readBoundedBody(new Response(null, { status: 204 }), 10)).byteLength).toBe(0)
    for (const limit of [0, -1, 1.5, Number.NaN, 2 ** 60])
      await expect(readBoundedBody(answer(null), limit)).rejects.toThrow('Invalid response byte limit.')
  })
})

describe('readBoundedBytes on the shared reader', () => {
  it('reads a good answer as before', async () => {
    expect(await readBoundedBytes(answer(source([bytes(4)]).stream, 201), 4)).toEqual(bytes(4))
    await expect(readBoundedBytes(answer(source([bytes(5)]).stream), 4)).rejects.toThrow(
      'The node response is too large.',
    )
    expect(await readBoundedJson(new Response('{"a":1}'), 100)).toEqual({ a: 1 })
  })

  it('throws NodeHttpError with no read of the body for another status, and cancels the body', async () => {
    const failed = source([bytes(4)])
    const error = await readBoundedBytes(answer(failed.stream, 500), 100).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NodeHttpError)
    expect((error as NodeHttpError).status).toBe(500)
    expect((error as Error).message).toBe('The node returned HTTP 500.')
    expect(failed.seen.pulled).toBe(0)
    expect(failed.seen.cancelled).toBe(1)
  })

  it('throws NodeHttpError for a good answer with no body, and checks the limit first', async () => {
    await expect(readBoundedBytes(new Response(null, { status: 200 }), 10)).rejects.toBeInstanceOf(NodeHttpError)
    await expect(readBoundedBytes(answer(null, 500), 0)).rejects.toThrow('Invalid response byte limit.')
  })
})
