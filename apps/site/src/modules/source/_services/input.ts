import { block } from '../_domain/tar.ts'
import { refuse } from '../_domain/tar-fault.ts'

// Consume each byte once. Only metadata and bounded attribute files need a contiguous copy.
export function input(file: Blob, signal?: AbortSignal, progress?: (percent: number) => void) {
  signal?.throwIfAborted()
  const reader = file.stream().getReader()
  let chunk: Uint8Array = new Uint8Array()
  let remaining = file.size
  let percent = -1
  let nextYield = performance.now() + 32
  let processed = 0
  function cancel() {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })

  async function take(count: number, consume?: (part: Uint8Array) => void) {
    signal?.throwIfAborted()
    if (count > remaining) refuse('tar-cut')
    while (count > 0) {
      if (!chunk.length) {
        const part = await reader.read()
        signal?.throwIfAborted()
        if (part.done || !part.value.length) refuse('tar-cut')
        chunk = part.value
      }
      // A buffered stream can resolve every read in the same event-loop turn. Leave time for Stop and repaint.
      if (processed >= 4 * 1024 * 1024 || performance.now() >= nextYield) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        signal?.throwIfAborted()
        processed = 0
        nextYield = performance.now() + 32
      }
      const n = Math.min(count, chunk.length, 256 * 1024)
      processed += n
      consume?.(chunk.subarray(0, n))
      chunk = chunk.subarray(n)
      count -= n
      remaining -= n
      const value = Math.floor(((file.size - remaining) * 100) / file.size)
      if (progress && value > percent) {
        progress(value)
        percent = value
      }
    }
  }

  async function bytes(count: number) {
    const out = new Uint8Array(count)
    let at = 0
    await take(count, (part) => {
      out.set(part, at)
      at += part.length
    })
    return out
  }

  return {
    get remaining() {
      return remaining
    },
    bytes,
    take,
    padding: (size: number) => take((block - (size % block)) % block),
    close() {
      signal?.removeEventListener('abort', cancel)
      cancel()
      reader.releaseLock()
    },
  }
}
