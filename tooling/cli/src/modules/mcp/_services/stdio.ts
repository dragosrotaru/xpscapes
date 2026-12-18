import { once } from 'node:events'
import type { Writable } from 'node:stream'

/** The two streams of the protocol. The Env of the CLI has no input stream, so a test gives its own here. */
export type Stdio = { input: AsyncIterable<Uint8Array>; output: Writable }

export function processStdio(): Stdio {
  return { input: process.stdin, output: process.stdout }
}

/**
 * The lines of the input, with no line break. It buffers at most one line of `max` bytes. A longer line gives
 * null, and the rest of that line up to its line break is discarded.
 */
export async function* lines(input: AsyncIterable<Uint8Array>, max: number): AsyncGenerator<Uint8Array | null> {
  const buffer = Buffer.alloc(max)
  let length = 0
  for await (const data of input) {
    const chunk = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const stop = end === -1 ? chunk.length : end
      if (length + stop - start <= buffer.length) chunk.copy(buffer, length, start, stop)
      length += stop - start
      if (end === -1) break
      // A copy: the next line reuses the buffer.
      yield length > buffer.length ? null : Buffer.from(buffer.subarray(0, length))
      length = 0
      start = end + 1
    }
  }
  if (length) yield length > buffer.length ? null : Buffer.from(buffer.subarray(0, length))
}

/** Writes one line and waits while the reader is slow. A reader that went away stops the wait too. */
export async function writeLine(output: Writable, line: string): Promise<void> {
  if (output.destroyed || output.write(line + '\n')) return
  const stop = new AbortController()
  await Promise.race([
    once(output, 'drain', { signal: stop.signal }),
    once(output, 'close', { signal: stop.signal }),
  ]).catch(() => undefined)
  stop.abort()
}
