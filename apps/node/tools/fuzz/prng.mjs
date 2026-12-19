/**
 * Deterministic seeded PRNG (SplitMix32 + xoshiro128**) and byte/structured
 * mutation engine for the XP Scapes weird-machines & differential fuzz suite.
 *
 * Zero external dependencies. Given the same `(seed, iterations)`, every case
 * and mutation across all targets is 100% reproducible across machines.
 */

const utf8Enc = new TextEncoder()

/** FNV-1a 32-bit hash for deterministic sub-seed derivation per target/case. */
export function deriveSeed(masterSeed, label) {
  let h = (masterSeed >>> 0) ^ 0x811c9dc5
  const text = String(label)
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** SplitMix32 state expander used to seed xoshiro128** without zero-state collapse. */
function splitmix32(state) {
  let a = state >>> 0
  return () => {
    a = (a + 0x9e3779b9) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 16), 0x21f0aaad) >>> 0
    t = Math.imul(t ^ (t >>> 15), 0x735a2d97) >>> 0
    return (t ^ (t >>> 15)) >>> 0
  }
}

/** Mulberry32 PRNG (lightweight single-word fallback/utility). */
export function createMulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
  }
}

function rotl32(x, k) {
  return ((x << k) | (x >>> (32 - k))) >>> 0
}

/**
 * Creates a deterministic xoshiro128** PRNG instance with helper methods.
 */
export function createPrng(seed) {
  const sm = splitmix32(seed >>> 0)
  let s0 = sm()
  let s1 = sm()
  let s2 = sm()
  let s3 = sm()
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1

  const nextU32 = () => {
    const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0
    const t = (s1 << 9) >>> 0
    s2 = (s2 ^ s0) >>> 0
    s3 = (s3 ^ s1) >>> 0
    s1 = (s1 ^ s2) >>> 0
    s0 = (s0 ^ s3) >>> 0
    s2 = (s2 ^ t) >>> 0
    s3 = rotl32(s3, 11)
    return result
  }

  const nextFloat = () => nextU32() / 0x100000000

  const int = (min, max) => {
    if (max <= min) return min
    const span = max - min + 1
    return min + (nextU32() % span)
  }

  const bool = (probability = 0.5) => nextFloat() < probability

  const pick = (items) => items[nextU32() % items.length]

  const shuffle = (items) => {
    const copy = [...items]
    for (let i = copy.length - 1; i > 0; i--) {
      const j = nextU32() % (i + 1)
      const tmp = copy[i]
      copy[i] = copy[j]
      copy[j] = tmp
    }
    return copy
  }

  const bytes = (length) => {
    const out = new Uint8Array(length)
    for (let i = 0; i < length; i++) out[i] = nextU32() & 0xff
    return out
  }

  const fork = (label) => createPrng(deriveSeed(seed, label))

  return {
    seed: seed >>> 0,
    nextU32,
    nextFloat,
    int,
    bool,
    pick,
    shuffle,
    bytes,
    fork,
  }
}

// ------------------------------------------------------------------ Shared Utilities

export function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function concatBytes(...parts) {
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

export function toHexPreview(bytes, maxBytes = 48) {
  const slice = bytes.subarray(0, maxBytes)
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, '0')).join('')
  return bytes.byteLength > maxBytes ? `${hex}...(${bytes.byteLength}B)` : hex
}

export function truncatePreview(text, maxChars = 160) {
  const escaped = JSON.stringify(String(text))
  return escaped.length > maxChars ? `${escaped.slice(0, maxChars)}...(len=${text.length})` : escaped
}

/**
 * Classifies whether a thrown value is an unexpected crash (stack overflow,
 * allocation failure, non-Error throw, or internal JS error) vs a clean parser rejection.
 */
export function isUnexpectedCrash(error) {
  if (!(error instanceof Error)) return true
  if (error instanceof ReferenceError || error instanceof EvalError) return true
  if (error instanceof RangeError) {
    return /stack|allocation|array length|typedarray|buffer|memory|offset/i.test(error.message)
  }
  if (error instanceof TypeError) {
    // Allow fatal UTF-8 TextDecoder rejections, flag null-deref/property crashes.
    return /cannot read|cannot set|is not a function|is not iterable|undefined|null/i.test(error.message)
  }
  return false
}

// ------------------------------------------------------------------ Byte & Structured Mutators

export const INTERESTING_LENGTHS = [0, 1, 2, 0x7f, 0x80, 0xffff, 0x10000, 0x7fffffff, 0x80000000, 0xffffffff]

export const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf])

/** Adversarial byte sequences: NUL, BOM, overlong UTF-8, lone UTF-8 surrogates, invalid continuations, CRLF. */
export const ADVERSARIAL_BYTE_SEQUENCES = [
  new Uint8Array([0x00]),
  UTF8_BOM,
  new Uint8Array([0xc0, 0xaf]), // overlong '/'
  new Uint8Array([0xe0, 0x80, 0xaf]), // 3-byte overlong '/'
  new Uint8Array([0xf0, 0x80, 0x80, 0xaf]), // 4-byte overlong '/'
  new Uint8Array([0xed, 0xa0, 0x80]), // UTF-8 encoded lone high surrogate U+D800
  new Uint8Array([0xed, 0xbf, 0xbf]), // UTF-8 encoded lone low surrogate U+DFFF
  new Uint8Array([0x80]), // orphan continuation byte
  new Uint8Array([0xff, 0xfe]), // invalid UTF-8 / UTF-16 BOM
  new Uint8Array([0x0d, 0x0a]), // CRLF
  new Uint8Array([0x0d]), // bare CR
]

/** Flips `count` random bits in a copy of `bytes`. */
export function mutateBitFlip(bytes, rng, count = 1) {
  if (bytes.byteLength === 0) return new Uint8Array([rng.int(0, 255)])
  const out = bytes.slice()
  for (let i = 0; i < count; i++) {
    const pos = rng.int(0, out.byteLength - 1)
    const bit = 1 << rng.int(0, 7)
    out[pos] ^= bit
  }
  return out
}

/** Splices a slice of `donor` (or random bytes) into `bytes`. */
export function mutateByteSplice(bytes, rng, donor) {
  const src = donor && donor.byteLength > 0 ? donor : rng.bytes(rng.int(1, 32))
  const cutA = rng.int(0, bytes.byteLength)
  const cutB = rng.int(cutA, bytes.byteLength)
  const dStart = rng.int(0, src.byteLength - 1)
  const dEnd = rng.int(dStart + 1, src.byteLength)
  return concatBytes(bytes.subarray(0, cutA), src.subarray(dStart, dEnd), bytes.subarray(cutB))
}

/** Injects a 32-bit binary length lie at `offset` (or random offset) in `bytes`. */
export function mutateBinaryLengthLie(bytes, rng, offset = 0, littleEndian = false) {
  const out = bytes.byteLength >= offset + 4 ? bytes.slice() : concatBytes(bytes, new Uint8Array(offset + 4))
  const value = rng.pick(INTERESTING_LENGTHS)
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(offset, value >>> 0, littleEndian)
  return out
}

/** Replaces the first ASCII decimal length prefix (`<digits>:`) with a hostile length lie or leading zero. */
export function mutateDecimalLengthLie(bytes, rng) {
  const text = new TextDecoder('latin1').decode(bytes)
  const match = /\d+:/.exec(text)
  if (!match) {
    const lie = rng.pick(['0:', '00:', '01:', '2147483647:', '4294967295:', '99999999999999999999:', '-1:', '+1:'])
    return concatBytes(utf8Enc.encode(lie), bytes)
  }
  const origDigits = match[0].slice(0, -1)
  const choice = rng.int(0, 6)
  let replacement
  if (choice === 0) replacement = `0${origDigits}:`
  else if (choice === 1) replacement = `00${origDigits}:`
  else if (choice === 2) replacement = '0:'
  else if (choice === 3) replacement = '2147483647:'
  else if (choice === 4) replacement = '4294967295:'
  else if (choice === 5) replacement = `${Number(origDigits) + rng.int(1, 50)}:`
  else replacement = `${Math.max(0, Number(origDigits) - 1)}:`

  const head = bytes.subarray(0, match.index)
  const tail = bytes.subarray(match.index + match[0].length)
  return concatBytes(head, utf8Enc.encode(replacement), tail)
}

/** Injects NUL, BOM, overlong UTF-8, lone surrogate UTF-8, or CRLF into `bytes`. */
export function mutateInjectControlOrUtf8(bytes, rng) {
  const seq = rng.pick(ADVERSARIAL_BYTE_SEQUENCES)
  const pos = rng.bool(0.35) ? 0 : rng.bool(0.5) ? bytes.byteLength : rng.int(0, bytes.byteLength)
  return concatBytes(bytes.subarray(0, pos), seq, bytes.subarray(pos))
}

/** Truncates `bytes` at a boundary (empty, 1 byte, random interior offset, or `length - 1`). */
export function mutateTruncate(bytes, rng) {
  if (bytes.byteLength === 0) return new Uint8Array(0)
  const mode = rng.int(0, 3)
  if (mode === 0) return new Uint8Array(0)
  if (mode === 1) return bytes.slice(0, 1)
  if (mode === 2) return bytes.slice(0, bytes.byteLength - 1)
  return bytes.slice(0, rng.int(0, bytes.byteLength - 1))
}

/** Appends trailing garbage bytes to `bytes`. */
export function mutateTrailingGarbage(bytes, rng) {
  const extraLen = rng.bool(0.5) ? 1 : rng.int(2, 24)
  const extra = rng.bool(0.3) ? new Uint8Array([0x00]) : rng.bool(0.5) ? utf8Enc.encode('\n') : rng.bytes(extraLen)
  return concatBytes(bytes, extra)
}

/** Builds a deep nesting bomb of `depth` pairs of `open`/`close` around `payload`. */
export function makeNestingBomb(open, close, depth, payload = '') {
  return open.repeat(depth) + payload + close.repeat(depth)
}

/** Randomly toggles ASCII letter casing of `text` so at least one character flips case when possible. */
export function mutateCaseMangle(text, rng) {
  let out = ''
  let flipped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (/[a-zA-Z]/.test(ch) && rng.bool(0.5)) {
      const next = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()
      if (next !== ch) flipped = true
      out += next
    } else {
      out += ch
    }
  }
  if (!flipped && /[a-zA-Z]/.test(out)) {
    const idx = out.search(/[a-zA-Z]/)
    const ch = out[idx]
    out = out.slice(0, idx) + (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()) + out.slice(idx + 1)
  }
  return out
}

/** Inserts whitespace characters (`' '`, `'\t'`, `'\n'`, `'\r'`) inside `text`. */
export function mutateInsertWhitespace(text, rng, chars = [' ', '\t', '\n']) {
  if (text.length < 2) return text
  const mode = rng.int(0, 2)
  if (mode === 0) {
    // Spread whitespace between every letter (`j a v a s c r i p t`).
    const sep = rng.pick(chars)
    return text.split('').join(sep)
  }
  // Insert 1..3 whitespace chars at random interior offsets (`java\tscript`).
  let out = text
  const count = rng.int(1, Math.min(3, text.length - 1))
  for (let i = 0; i < count; i++) {
    const pos = rng.int(1, out.length - 1)
    out = out.slice(0, pos) + rng.pick(chars) + out.slice(pos)
  }
  return out
}

/**
 * Helper to create a standardized fuzz target result tracker with deduplicated
 * minimal reproducer storage.
 */
export function createTargetTracker(target) {
  const started = performance.now()
  const seenKeys = new Set()
  const findings = []
  const stats = {
    target,
    cases: 0,
    accepted: 0,
    rejected: 0,
    crashes: 0,
    differentials: 0,
    bypasses: 0,
    durationMs: 0,
    findings,
  }

  function recordFinding(kind, id, caseIndex, summary, reproducer) {
    if (kind === 'crash') stats.crashes += 1
    else if (kind === 'differential') stats.differentials += 1
    else if (kind === 'bypass') stats.bypasses += 1
    const key = `${kind}:${id}`
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      findings.push({ kind, id, caseIndex, summary, reproducer })
    }
  }

  function finish() {
    stats.durationMs = Math.round((performance.now() - started) * 100) / 100
    return stats
  }

  return { stats, recordFinding, finish }
}
