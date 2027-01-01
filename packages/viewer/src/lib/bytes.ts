const encoder = new TextEncoder()
const UNSAFE_DISPLAY_CHARS = /[\p{Cc}\p{Bidi_Control}]/gu

/**
 * Ensures a `Uint8Array` is backed by a standard `ArrayBuffer` (copying if backed by a
 * `SharedArrayBuffer` or slicing view boundaries cleanly) so WebCrypto and `unpack()` accept it.
 */
export function toArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (input.buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) {
    return input as Uint8Array<ArrayBuffer>
  }
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength))
  copy.set(input)
  return copy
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
  if (text.length > maxBytes || encoder.encode(text).byteLength > maxBytes) {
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
