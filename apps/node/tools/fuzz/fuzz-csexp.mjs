/**
 * Target 1: `csexp1` Canonical Record & Framing Parser Fuzzer
 * Targets `@xpscapes/protocol/record` (`encodeRecord`, `decodeRecord`) and
 * `@xpscapes/protocol/canonical` (`encodeCanonical`, `decodeCanonical`, `readCanonicalRecord`).
 *
 * Invariants verified:
 * 1. Every valid generated JS `Value` round-trips byte-identically through `encodeRecord` -> `decodeRecord` -> `encodeRecord`.
 * 2. Every valid generated `CanonicalValue` (all 9 atom tags + nested lists) round-trips byte-identically through `encodeCanonical` -> `decodeCanonical` -> `encodeCanonical`.
 * 3. Every mutated/adversarial byte buffer accepted by `decodeRecord(x)` MUST satisfy `encodeRecord(decodeRecord(x)) === x` byte-for-byte.
 * 4. Every mutated/adversarial byte buffer accepted by `decodeCanonical(x)` MUST satisfy `encodeCanonical(decodeCanonical(x)) === x` byte-for-byte.
 * 5. Zero crashes, stack overflows, or hangs on 10,000-deep nesting bombs, length-prefix lies, overlong UTF-8, NFD text, and non-canonical floats.
 */

import {
  MAX_CANONICAL_DEPTH,
  cBool,
  cBytes,
  cInt,
  cKw,
  cList,
  cNull,
  cNum,
  cRecord,
  cStr,
  cSym,
  decodeCanonical,
  encodeCanonical,
} from '@xpscapes/protocol/canonical'
import { decodeRecord, encodeRecord } from '@xpscapes/protocol/record'
import {
  bytesEqual,
  concatBytes,
  createPrng,
  createTargetTracker,
  deriveSeed,
  isUnexpectedCrash,
  makeNestingBomb,
  mutateBitFlip,
  mutateByteSplice,
  mutateDecimalLengthLie,
  mutateInjectControlOrUtf8,
  mutateTrailingGarbage,
  mutateTruncate,
  toHexPreview,
} from './prng.mjs'

const utf8Enc = new TextEncoder()

// Keys designed to stress UTF-8 vs UTF-16 sorting (U+E000..U+FFFF vs U+10000+),
// prototype pollution names, and NFC Unicode.
const KEY_POOL = [
  'a',
  'b',
  'z',
  'v',
  'seq',
  'kind',
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  '',
  'caf\u00e9', // NFC 'café'
  '\uE000', // BMP Private Use (UTF-16 0xE000 < 0xD800? No: UTF-16 0xE000 > surrogate 0xD83D, whereas UTF-8 U+E000 < U+1F600!)
  '\u{1F600}', // Astral U+1F600 (UTF-16 starts with 0xD83D < 0xE000, UTF-8 starts with 0xF0 > 0xEE!)
  '\uFFFD',
  '\u{10000}',
  '0',
  '00',
  'key/sub',
]

function randomNfcString(rng) {
  const choice = rng.int(0, 6)
  if (choice === 0) return ''
  if (choice === 1) return rng.pick(KEY_POOL)
  if (choice === 2) return '\uFEFFbom-prefixed'
  if (choice === 3) return 'line1\nline2\t"quoted"\\slash'
  if (choice === 4) return 'caf\u00e9-\u{1F3B5}-\u{10000}'
  const len = rng.int(1, 24)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(rng.int(0x20, 0x7e))
  }
  return out
}

function generateRecordValue(rng, depth = 0) {
  if (depth >= 4) {
    const leaf = rng.int(0, 4)
    if (leaf === 0) return null
    if (leaf === 1) return rng.bool()
    if (leaf === 2)
      return rng.pick([0, 1, -1, 42, -42, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, rng.int(-1e9, 1e9)])
    return randomNfcString(rng)
  }
  const kind = rng.int(0, 5)
  if (kind === 0) return null
  if (kind === 1) return rng.bool()
  if (kind === 2)
    return rng.pick([0, 1, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, rng.int(-100000, 100000)])
  if (kind === 3) return randomNfcString(rng)
  if (kind === 4) {
    const len = rng.int(0, 5)
    const arr = []
    for (let i = 0; i < len; i++) arr.push(generateRecordValue(rng, depth + 1))
    return arr
  }
  const obj = Object.create(null)
  const fieldCount = rng.int(0, 5)
  for (let i = 0; i < fieldCount; i++) {
    const k = rng.bool(0.7) ? rng.pick(KEY_POOL) : randomNfcString(rng)
    obj[k] = generateRecordValue(rng, depth + 1)
  }
  return obj
}

function generateCanonicalValue(rng, depth = 0) {
  if (depth >= 4) {
    const leaf = rng.int(0, 7)
    if (leaf === 0) return cNull()
    if (leaf === 1) return cBool(rng.bool())
    if (leaf === 2) return cInt(BigInt(rng.int(-100000, 100000)))
    if (leaf === 3) return cNum(rng.pick([0, 0.5, -3.14159, 1e-12, 1e20, -1e-7]))
    if (leaf === 4) return cStr(randomNfcString(rng))
    if (leaf === 5) return cSym(rng.pick(['alpha', 'map@1', 'rec', 'x/y']))
    if (leaf === 6) return cKw(rng.pick(['a', 'b', 'kind', 'seq']))
    return cBytes(rng.bytes(rng.int(0, 16)))
  }
  const kind = rng.int(0, 9)
  if (kind <= 6) return generateCanonicalValue(rng, 4)
  if (kind === 7) {
    const len = rng.int(0, 5)
    const items = []
    for (let i = 0; i < len; i++) items.push(generateCanonicalValue(rng, depth + 1))
    return cList(items)
  }
  const fields = Object.create(null)
  const count = rng.int(0, 4)
  for (let i = 0; i < count; i++) {
    fields[rng.pick(KEY_POOL)] = generateCanonicalValue(rng, depth + 1)
  }
  return cRecord(rng.pick(['stmt@1', 'keylog@1', 'map@1', 'custom@1']), fields)
}

function makeFloatAtom(viewSetter) {
  const buf = new Uint8Array(11)
  buf[0] = 0x39 // '9'
  buf[1] = 0x3a // ':'
  buf[2] = 0x6e // 'n'
  const view = new DataView(buf.buffer, 3, 8)
  viewSetter(view)
  return buf
}

/** Deterministic targeted weird-machine corpus for `csexp1`. */
function buildTargetedCorpus() {
  return [
    { name: 'empty-payload', bytes: new Uint8Array(0) },
    { name: 'zero-length-atom', bytes: utf8Enc.encode('0:') },
    { name: 'leading-zero-length', bytes: utf8Enc.encode('01:z') },
    { name: 'double-zero-length', bytes: utf8Enc.encode('00:') },
    { name: 'octal-length-prefix', bytes: utf8Enc.encode('010:t123456789') },
    { name: 'huge-length-i32max', bytes: utf8Enc.encode('2147483647:tabc') },
    { name: 'huge-length-u32max', bytes: utf8Enc.encode('4294967295:tabc') },
    { name: 'huge-length-overflow', bytes: utf8Enc.encode('99999999999999999999999:ta') },
    { name: 'negative-length', bytes: utf8Enc.encode('-1:t') },
    { name: 'missing-colon', bytes: utf8Enc.encode('4tabc') },
    { name: 'unknown-tag', bytes: utf8Enc.encode('2:xa') },
    { name: 'bool-false-nonempty', bytes: utf8Enc.encode('2:0x') },
    { name: 'bool-true-nonempty', bytes: utf8Enc.encode('2:1x') },
    { name: 'null-nonempty', bytes: utf8Enc.encode('2:zx') },
    { name: 'float64-neg-zero', bytes: makeFloatAtom((v) => v.setBigUint64(0, 0x8000000000000000n, false)) },
    { name: 'float64-nan', bytes: makeFloatAtom((v) => v.setFloat64(0, Number.NaN, false)) },
    { name: 'float64-snan', bytes: makeFloatAtom((v) => v.setBigUint64(0, 0x7ff0000000000001n, false)) },
    { name: 'float64-pos-inf', bytes: makeFloatAtom((v) => v.setFloat64(0, Number.POSITIVE_INFINITY, false)) },
    { name: 'float64-neg-inf', bytes: makeFloatAtom((v) => v.setFloat64(0, Number.NEGATIVE_INFINITY, false)) },
    { name: 'float64-short-7b', bytes: concatBytes(utf8Enc.encode('8:n'), new Uint8Array(7)) },
    { name: 'int64-short-7b', bytes: concatBytes(utf8Enc.encode('8:i'), new Uint8Array(7)) },
    { name: 'int64-as-float42-in-record', bytes: encodeCanonical(cNum(42)) },
    { name: 'sym-as-str-in-record', bytes: encodeCanonical(cSym('hello')) },
    { name: 'kw-as-str-in-record', bytes: encodeCanonical(cKw('hello')) },
    { name: 'int64-beyond-safe-int', bytes: encodeCanonical(cInt(1n << 60n)) },
    {
      name: 'nfd-non-nfc-string',
      bytes: encodeCanonical(cStr('e\u0301')), // NFD 'é'
    },
    {
      name: 'nfd-non-nfc-key',
      bytes: encodeCanonical(cList([cSym('map@1'), cList([cKw('e\u0301'), cInt(1n)])])),
    },
    {
      name: 'overlong-utf8-in-str',
      bytes: concatBytes(utf8Enc.encode('3:t'), new Uint8Array([0xc0, 0xaf])),
    },
    {
      name: 'lone-surrogate-utf8-in-str',
      bytes: concatBytes(utf8Enc.encode('4:t'), new Uint8Array([0xed, 0xa0, 0x80])),
    },
    {
      name: 'utf8-bom-in-str',
      bytes: concatBytes(utf8Enc.encode('4:t'), new Uint8Array([0xef, 0xbb, 0xbf])),
    },
    {
      name: 'map-unsorted-keys-ascii',
      bytes: encodeCanonical(cList([cSym('map@1'), cList([cKw('b'), cInt(1n)]), cList([cKw('a'), cInt(2n)])])),
    },
    {
      // UTF-16 order puts U+1F600 (0xD83D) before U+E000, but UTF-8 order puts U+E000 before U+1F600!
      name: 'map-unsorted-utf16-vs-utf8-trap',
      bytes: encodeCanonical(
        cList([cSym('map@1'), cList([cKw('\u{1F600}'), cInt(1n)]), cList([cKw('\uE000'), cInt(2n)])]),
      ),
    },
    {
      name: 'map-duplicate-keys',
      bytes: encodeCanonical(cList([cSym('map@1'), cList([cKw('a'), cInt(1n)]), cList([cKw('a'), cInt(2n)])])),
    },
    {
      name: 'trailing-bytes-after-root',
      bytes: concatBytes(encodeRecord({ a: 1 }), utf8Enc.encode('1:z')),
    },
    { name: 'unclosed-list', bytes: utf8Enc.encode('(1:z') },
    { name: 'stray-close-paren', bytes: utf8Enc.encode(')') },
    { name: 'depth-at-limit-256', bytes: utf8Enc.encode(makeNestingBomb('(', ')', MAX_CANONICAL_DEPTH)) },
    { name: 'depth-over-limit-257', bytes: utf8Enc.encode(makeNestingBomb('(', ')', MAX_CANONICAL_DEPTH + 1)) },
    { name: 'nesting-bomb-5000', bytes: utf8Enc.encode(makeNestingBomb('(', ')', 5000)) },
    { name: 'nesting-bomb-10000-unclosed', bytes: utf8Enc.encode('('.repeat(10000)) },
  ]
}

function checkRawBytes(bytes, label, caseIndex, tracker) {
  tracker.stats.cases += 1

  // 1. Check `decodeRecord` canonicality + crash safety.
  let recordAccepted = false
  try {
    const val = decodeRecord(bytes)
    recordAccepted = true
    const reencoded = encodeRecord(val)
    if (!bytesEqual(reencoded, bytes)) {
      tracker.recordFinding(
        'differential',
        `csexp-record-noncanonical-${label}`,
        caseIndex,
        'decodeRecord accepted bytes that do not round-trip identically via encodeRecord',
        { label, inputHex: toHexPreview(bytes), reencodedHex: toHexPreview(reencoded) },
      )
    }
  } catch (error) {
    if (isUnexpectedCrash(error)) {
      tracker.recordFinding(
        'crash',
        `csexp-record-crash-${label}`,
        caseIndex,
        `decodeRecord threw unexpected crash: ${error?.stack ?? String(error)}`,
        { label, inputHex: toHexPreview(bytes) },
      )
    }
  }

  // 2. Check `decodeCanonical` canonicality + crash safety.
  let canonicalAccepted = false
  try {
    const cv = decodeCanonical(bytes)
    canonicalAccepted = true
    const reencoded = encodeCanonical(cv)
    if (!bytesEqual(reencoded, bytes)) {
      tracker.recordFinding(
        'differential',
        `csexp-canonical-noncanonical-${label}`,
        caseIndex,
        'decodeCanonical accepted bytes that do not round-trip identically via encodeCanonical',
        { label, inputHex: toHexPreview(bytes), reencodedHex: toHexPreview(reencoded) },
      )
    }
  } catch (error) {
    if (isUnexpectedCrash(error)) {
      tracker.recordFinding(
        'crash',
        `csexp-canonical-crash-${label}`,
        caseIndex,
        `decodeCanonical threw unexpected crash: ${error?.stack ?? String(error)}`,
        { label, inputHex: toHexPreview(bytes) },
      )
    }
  }

  if (recordAccepted || canonicalAccepted) tracker.stats.accepted += 1
  else tracker.stats.rejected += 1
}

export async function runCsexpFuzz({ seed = 1337, iterations = 500 } = {}) {
  const rng = createPrng(deriveSeed(seed, 'csexp'))
  const tracker = createTargetTracker('csexp')

  // Phase 1: Targeted weird-machine corpus.
  const targeted = buildTargetedCorpus()
  for (let i = 0; i < targeted.length; i++) {
    const item = targeted[i]
    checkRawBytes(item.bytes, item.name, i, tracker)
  }

  // Phase 2: Seeded valid round-trips + byte-level mutations.
  const validPool = []
  for (let i = 0; i < iterations; i++) {
    const caseIndex = targeted.length + i

    // 2a. Generate valid JS Value and verify exact encode -> decode -> encode round-trip.
    const val = generateRecordValue(rng)
    const encodedRecord = encodeRecord(val)
    if (validPool.length < 32) validPool.push(encodedRecord)
    checkRawBytes(encodedRecord, 'valid-record', caseIndex, tracker)

    // 2b. Generate valid CanonicalValue (all 9 tags) and verify round-trip.
    if (i % 2 === 0) {
      const cv = generateCanonicalValue(rng)
      const encodedCanonical = encodeCanonical(cv)
      if (validPool.length < 48) validPool.push(encodedCanonical)
      checkRawBytes(encodedCanonical, 'valid-canonical', caseIndex, tracker)
    }

    // 2c. Mutate a valid sample with structured & byte-level mutators.
    const base = rng.bool(0.5) ? encodedRecord : rng.pick(validPool)
    const mutKind = rng.int(0, 7)
    let mutated
    let mutName
    if (mutKind === 0) {
      mutated = mutateBitFlip(base, rng, rng.int(1, 3))
      mutName = 'bit-flip'
    } else if (mutKind === 1) {
      mutated = mutateDecimalLengthLie(base, rng)
      mutName = 'decimal-length-lie'
    } else if (mutKind === 2) {
      mutated = mutateTruncate(base, rng)
      mutName = 'truncate'
    } else if (mutKind === 3) {
      mutated = mutateTrailingGarbage(base, rng)
      mutName = 'trailing-garbage'
    } else if (mutKind === 4) {
      mutated = mutateInjectControlOrUtf8(base, rng)
      mutName = 'control-utf8-inject'
    } else if (mutKind === 5) {
      mutated = mutateByteSplice(base, rng, rng.pick(validPool))
      mutName = 'byte-splice'
    } else if (mutKind === 6) {
      // Unsorted or duplicate map@1 key mutation.
      const k1 = rng.pick(KEY_POOL)
      const k2 = rng.bool(0.4) ? k1 : rng.pick(KEY_POOL)
      mutated = encodeCanonical(cList([cSym('map@1'), cList([cKw(k1), cInt(1n)]), cList([cKw(k2), cInt(2n)])]))
      mutName = 'map-key-order'
    } else {
      mutated = rng.bytes(rng.int(1, 96))
      mutName = 'random-bytes'
    }
    checkRawBytes(mutated, mutName, caseIndex, tracker)
  }

  return tracker.finish()
}
