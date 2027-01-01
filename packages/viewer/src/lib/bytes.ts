const encoder = new TextEncoder()
const UNSAFE_DISPLAY_CHARS = /[\p{Cc}\p{Bidi_Control}]/gu

/**
 * Always copies a caller-supplied `Uint8Array` into a fresh `ArrayBuffer`-backed buffer so later
 * mutations to the caller's view cannot race with verification or sandboxed iframe transfer.
 */
export function toArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength))
  copy.set(input)
  return copy
}

/**
 * Returns the UTF-8 byte length of `text`, short-circuiting when UTF-16 code units already exceed `limit`.
 */
export function utf8ByteLength(text: string, limit?: number): number {
  if (limit !== undefined && text.length > limit) return text.length
  return encoder.encode(text).byteLength
}

/**
 * Converts a caller-supplied JSON string or plain object into a bounded UTF-8 JSON string.
 */
export function serializeJsonInput(value: unknown, label: string, maxBytes: number): string {
  let text: string
  if (typeof value === 'string') {
    text = value
  } else if (value !== null && typeof value === 'object') {
    try {
      text = JSON.stringify(value)
    } catch {
      throw Error(`The ${label} could not be serialized to JSON.`)
    }
  } else {
    throw Error(`The ${label} must be a JSON string or object.`)
  }
  if (!text.length) throw Error(`The ${label} is empty.`)
  if (utf8ByteLength(text, maxBytes) > maxBytes) {
    throw Error(`The ${label} exceeds the ${maxBytes}-byte limit.`)
  }
  return text
}

/**
 * Removes control and bidirectional override characters and clamps display text length.
 */
export function sanitizeDisplayText(input: string, maxLength = 256): string {
  const cleaned = input.replace(UNSAFE_DISPLAY_CHARS, '').trim()
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned
}
