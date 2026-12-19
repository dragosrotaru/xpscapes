/**
 * Target 3: `.scape` Binary Container Unpacker Fuzzer
 * Targets `@xpscapes/scape-core/package` (`pack`, `unpack`, `digest`, `fileRole`).
 *
 * Invariants verified:
 * 1. Valid multi-file Scape archives (with deduplicated bodies, statements, media, and separate books)
 *    round-trip byte-identically through `pack()` -> `unpack()`.
 * 2. Every raw binary mutation (magic corruption, manifest length lies, pin corruption, truncation,
 *    single-bit payload flip, trailing garbage) MUST be cleanly rejected by `unpack()` with an Error.
 * 3. Every valid-pin adversarial archive (recomputed SHA-256 manifest pin with unsorted/duplicate/traversal
 *    paths, name collisions, non-canonical JSON/BOM, size lies, role violations, deduplication length lies,
 *    body digest mismatch, trailing bytes) MUST be cleanly rejected by `unpack()` with zero crashes.
 */

import { digest, pack, unpack } from '@xpscapes/scape-core/package'
import {
  UTF8_BOM,
  bytesEqual,
  concatBytes,
  createPrng,
  createTargetTracker,
  deriveSeed,
  isUnexpectedCrash,
  mutateBinaryLengthLie,
  mutateBitFlip,
  mutateTrailingGarbage,
  mutateTruncate,
  toHexPreview,
} from './prng.mjs'

const utf8Enc = new TextEncoder()
const MAGIC = utf8Enc.encode('XPSCAPE1')

async function sha256Raw(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

/** Synthesizes a `.scape` container with a VALID manifest SHA-256 pin to reach deep parser logic. */
async function craftArchive(manifestBytes, bodyBytes, manifestSizeOverride) {
  const pin = await sha256Raw(manifestBytes)
  const header = new Uint8Array(8 + 4 + 32)
  header.set(MAGIC, 0)
  new DataView(header.buffer).setUint32(8, (manifestSizeOverride ?? manifestBytes.byteLength) >>> 0, false)
  header.set(pin, 12)
  return concatBytes(header, manifestBytes, bodyBytes)
}

function buildValidFiles(rng, index) {
  const header = utf8Enc.encode(`(scape :title "Fuzz ${index}" :language 2)\n`)
  const pic = utf8Enc.encode(`(stack (stars :seed ${rng.int(0, 999)}) (rings :glow 0.5))\n`)
  const shared = utf8Enc.encode(`(+ 0.5 (* 0.25 kick))\n`)
  const files = new Map([
    ['scape.pal', header],
    ['content/picture.pal', pic],
    ['content/control/a.pal', shared],
    ['content/control/b.pal', shared], // exercises content-addressed deduplication
  ])
  if (rng.bool(0.5)) {
    files.set(
      'content/assets/icon.svg',
      utf8Enc.encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>'),
    )
  }
  if (rng.bool(0.4)) {
    files.set('statements/note.json', utf8Enc.encode(`{"v":1,"n":${index}}`))
  }
  return files
}

async function buildHostileValidPinArchives() {
  const headerBytes = utf8Enc.encode('(scape :title "Hostile" :language 2)\n')
  const headerId = await digest(headerBytes)
  const palBytes = utf8Enc.encode('(stars)\n')
  const palId = await digest(palBytes)
  const bookBytes = utf8Enc.encode('A book text.\n')
  const bookId = await digest(bookBytes)

  const cases = []
  const addJson = async (name, entries, bodies) => {
    const manifestBytes = utf8Enc.encode(JSON.stringify(entries))
    cases.push({ name, bytes: await craftArchive(manifestBytes, concatBytes(...bodies)) })
  }

  // 1. Unsorted paths
  await addJson(
    'unsorted-paths',
    [
      ['scape.pal', headerId, headerBytes.byteLength],
      ['content/picture.pal', palId, palBytes.byteLength],
    ],
    [headerBytes, palBytes],
  )

  // 2. Duplicate paths
  await addJson(
    'duplicate-paths',
    [
      ['scape.pal', headerId, headerBytes.byteLength],
      ['scape.pal', headerId, headerBytes.byteLength],
    ],
    [headerBytes],
  )

  // 3. Path traversal & forbidden path variants
  const badPaths = [
    '../scape.pal',
    'content/../scape.pal',
    'content/a/../../x.pal',
    'public/screens/demo/../escape.html',
    '/scape.pal',
    'content\\a.pal',
    'content/.hidden.pal',
    'content/Tempo.pal',
    'content/notes.txt',
    '.git/config',
    'xpscapes.json',
    'content/' + 'a'.repeat(510) + '.pal',
  ]
  for (const bad of badPaths) {
    const entries =
      bad < 'scape.pal'
        ? [
            [bad, palId, palBytes.byteLength],
            ['scape.pal', headerId, headerBytes.byteLength],
          ]
        : [
            ['scape.pal', headerId, headerBytes.byteLength],
            [bad, palId, palBytes.byteLength],
          ]
    const bodies = bad < 'scape.pal' ? [palBytes, headerBytes] : [headerBytes, palBytes]
    await addJson(`bad-path-${bad.slice(0, 24)}`, entries, bodies)
  }

  // 4. Duplicate logical entry name across extensions (content/a.pal + content/a.png)
  await addJson(
    'duplicate-entry-name-ext',
    [
      ['content/a.pal', palId, palBytes.byteLength],
      ['content/a.png', palId, palBytes.byteLength],
      ['scape.pal', headerId, headerBytes.byteLength],
    ],
    [palBytes, headerBytes],
  )

  // 5. Non-canonical JSON (extra spaces, UTF-8 BOM, unicode-escaped ASCII)
  const validManifest = JSON.stringify([['scape.pal', headerId, headerBytes.byteLength]])
  cases.push({
    name: 'noncanonical-json-whitespace',
    bytes: await craftArchive(utf8Enc.encode(` ${validManifest} `), headerBytes),
  })
  cases.push({
    name: 'noncanonical-json-bom',
    bytes: await craftArchive(concatBytes(UTF8_BOM, utf8Enc.encode(validManifest)), headerBytes),
  })
  cases.push({
    name: 'noncanonical-json-unicode-escape',
    bytes: await craftArchive(utf8Enc.encode(validManifest.replace('scape.pal', '\\u0073cape.pal')), headerBytes),
  })
  cases.push({
    name: 'invalid-json-manifest',
    bytes: await craftArchive(utf8Enc.encode('[[not-json'), headerBytes),
  })

  // 6. Role violations: missing header, mixing book + header
  await addJson('missing-header', [['content/picture.pal', palId, palBytes.byteLength]], [palBytes])
  await addJson(
    'book-mixed-with-header',
    [
      ['book.txt', bookId, bookBytes.byteLength],
      ['scape.pal', headerId, headerBytes.byteLength],
    ],
    [bookBytes, headerBytes],
  )

  // 7. Size / digest lies
  await addJson('negative-size', [['scape.pal', headerId, -1]], [headerBytes])
  await addJson('float-size', [['scape.pal', headerId, 1.5]], [headerBytes])
  await addJson('uppercase-sha256', [['scape.pal', headerId.toUpperCase(), headerBytes.byteLength]], [headerBytes])
  await addJson('header-too-large-65537', [['scape.pal', headerId, 65537]], [new Uint8Array(65537)])
  await addJson(
    'body-digest-mismatch',
    [['scape.pal', headerId, headerBytes.byteLength]],
    [mutateBitFlip(headerBytes, createPrng(1), 1)],
  )
  await addJson(
    'dedup-length-lie',
    [
      ['content/a.pal', palId, palBytes.byteLength],
      ['content/b.pal', palId, palBytes.byteLength + 1],
      ['scape.pal', headerId, headerBytes.byteLength],
    ],
    [palBytes, headerBytes],
  )

  // 8. Trailing bytes after valid body with valid manifest pin
  cases.push({
    name: 'valid-pin-trailing-bytes',
    bytes: await craftArchive(utf8Enc.encode(validManifest), concatBytes(headerBytes, new Uint8Array([0x00]))),
  })

  // 9. Truncated body with valid manifest pin
  cases.push({
    name: 'valid-pin-truncated-body',
    bytes: await craftArchive(utf8Enc.encode(validManifest), headerBytes.subarray(0, headerBytes.byteLength - 1)),
  })

  return cases
}

async function expectRejectUnpack(bytes, label, caseIndex, tracker) {
  tracker.stats.cases += 1
  try {
    await unpack(bytes)
    tracker.stats.accepted += 1
    tracker.recordFinding(
      'bypass',
      `scape-tampered-accepted-${label}`,
      caseIndex,
      `unpack() accepted tampered/hostile .scape archive (${label})`,
      { label, byteLength: bytes.byteLength, hexPrefix: toHexPreview(bytes) },
    )
  } catch (error) {
    if (isUnexpectedCrash(error)) {
      tracker.recordFinding(
        'crash',
        `scape-unpack-crash-${label}`,
        caseIndex,
        `unpack() crashed unexpectedly: ${error?.stack ?? String(error)}`,
        { label, byteLength: bytes.byteLength, hexPrefix: toHexPreview(bytes) },
      )
    } else {
      tracker.stats.rejected += 1
    }
  }
}

export async function runScapeContainerFuzz({ seed = 1337, iterations = 500 } = {}) {
  const rng = createPrng(deriveSeed(seed, 'scape-container'))
  const tracker = createTargetTracker('scape-container')

  // Phase 1: Targeted valid-pin hostile archives.
  const hostile = await buildHostileValidPinArchives()
  for (let i = 0; i < hostile.length; i++) {
    await expectRejectUnpack(hostile[i].bytes, hostile[i].name, i, tracker)
  }

  // Phase 2: Valid round-trip checks + raw binary tampering mutations.
  // Cache a pool of valid packed archives so 1,000+ iterations stay super fast (< 200ms).
  const packedPool = []
  const poolSize = Math.min(24, Math.max(4, Math.floor(iterations / 20)))
  for (let p = 0; p < poolSize; p++) {
    const files = buildValidFiles(rng, p)
    const packed = await pack(files)
    packedPool.push({ files, packed })

    tracker.stats.cases += 1
    try {
      const res = await unpack(packed.data, packed.id)
      tracker.stats.accepted += 1
      let ok = res.id === packed.id && res.files.size === files.size
      if (ok) {
        for (const [path, expectedBytes] of files) {
          const got = res.files.get(path)
          if (!got || !bytesEqual(got, expectedBytes)) {
            ok = false
            break
          }
        }
      }
      if (!ok) {
        tracker.recordFinding(
          'differential',
          `scape-roundtrip-mismatch-${p}`,
          p,
          'Valid pack() -> unpack() round-trip returned mismatched files or id',
          { poolIndex: p, id: packed.id },
        )
      }
    } catch (error) {
      tracker.recordFinding(
        'crash',
        `scape-valid-roundtrip-failed-${p}`,
        p,
        `Valid packed archive failed unpack(): ${error?.stack ?? String(error)}`,
        { poolIndex: p },
      )
    }
  }

  // Also check a standalone book.txt round-trip.
  {
    const bookFiles = new Map([['book.txt', utf8Enc.encode('Chapter 1\nFirst light.\n')]])
    const packedBook = await pack(bookFiles)
    tracker.stats.cases += 1
    const unpackedBook = await unpack(packedBook.data, packedBook.id)
    if (unpackedBook.book !== 'Chapter 1\nFirst light.\n') {
      tracker.recordFinding('differential', 'scape-book-roundtrip', 0, 'book.txt round-trip text mismatch', {})
    } else {
      tracker.stats.accepted += 1
    }
  }

  for (let i = 0; i < iterations; i++) {
    const caseIndex = hostile.length + poolSize + i
    const { packed } = packedPool[i % packedPool.length]
    const data = packed.data
    const manifestLen = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(8, false)
    const bodyStart = 44 + manifestLen

    const mutKind = i % 9
    let mutated
    let label
    if (mutKind === 0) {
      // Corrupt header magic (bytes 0..7)
      mutated = data.slice()
      const pos = rng.int(0, 7)
      mutated[pos] ^= 1 << rng.int(0, 7)
      label = 'bad-magic'
    } else if (mutKind === 1) {
      // Manifest uint32 length lie (bytes 8..11)
      mutated = mutateBinaryLengthLie(data, rng, 8, false)
      if (bytesEqual(mutated, data)) mutated[11] ^= 1
      label = 'manifest-len-lie'
    } else if (mutKind === 2) {
      // Pin corruption (bytes 12..43)
      mutated = data.slice()
      mutated[rng.int(12, 43)] ^= 1 << rng.int(0, 7)
      label = 'pin-bitflip'
    } else if (mutKind === 3) {
      // Single-bit flip inside manifest JSON
      mutated = data.slice()
      mutated[rng.int(44, bodyStart - 1)] ^= 1 << rng.int(0, 7)
      label = 'manifest-bitflip'
    } else if (mutKind === 4) {
      // Single-bit flip inside file payload body
      mutated = data.slice()
      mutated[rng.int(bodyStart, data.byteLength - 1)] ^= 1 << rng.int(0, 7)
      label = 'payload-bitflip'
    } else if (mutKind === 5) {
      // Truncate at boundary
      mutated = mutateTruncate(data, rng)
      label = 'truncate'
    } else if (mutKind === 6) {
      // Trailing bytes appended
      mutated = mutateTrailingGarbage(data, rng)
      label = 'trailing-bytes'
    } else if (mutKind === 7) {
      // Concatenate two valid archives
      mutated = concatBytes(data, data)
      label = 'double-archive'
    } else {
      // Wrong expected pin check
      tracker.stats.cases += 1
      const wrongPin = 'sha256:' + '0'.repeat(64)
      try {
        await unpack(data, wrongPin)
        tracker.stats.accepted += 1
        tracker.recordFinding(
          'bypass',
          'scape-wrong-expected-pin',
          caseIndex,
          'unpack() accepted mismatched expected pin',
          {},
        )
      } catch (error) {
        if (isUnexpectedCrash(error)) {
          tracker.recordFinding('crash', 'scape-wrong-pin-crash', caseIndex, String(error), {})
        } else {
          tracker.stats.rejected += 1
        }
      }
      continue
    }

    await expectRejectUnpack(mutated, label, caseIndex, tracker)
  }

  return tracker.finish()
}
