/**
 * Target 2: SSHSIG Armor & Public-Key Parser Fuzzer
 * Targets `@xpscapes/protocol/sshsig` (`signatureForm`, `signatureBlob`,
 * `canonicalSignature`, `armorSignature`, `verifySignature`, `readKeyBlob`, `readPublicKey`).
 *
 * Invariants verified:
 * 1. Strict one-form signature canonicality: any armored string where `signatureForm(s)` is true
 *    MUST decode via `signatureBlob(s)` and round-trip byte-identically via `armorSignature(blob) === s`.
 * 2. Mutated signatures (71-col wrap, CRLF, whitespace padding, non-minimal mpint, high-s, S >= L,
 *    extra armor lines, invalid base64, truncated blobs, trailing bytes, bit flips) MUST NEVER verify as `valid`.
 * 3. `canonicalSignature(s)` is idempotent: whenever it returns `c`, `signatureForm(c)` is true and `canonicalSignature(c) === c`.
 * 4. Every known-type key blob accepted by `readKeyBlob(blob)` re-encodes byte-identically to `blob`.
 * 5. Public key lines passed to `readPublicKey` with non-canonical base64 (stripped `=` padding or non-zero unused bits)
 *    are checked for strict one-form base64 canonicality (flags differentials without silencing them).
 */

import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ED25519,
  KEY_TYPES,
  MLDSA44_ED25519,
  SK_ED25519,
  SK_P256,
  XPSCAPES_APPLICATION,
  armorSignature,
  canonicalSignature,
  readKeyBlob,
  readPublicKey,
  signatureBlob,
  signatureForm,
  verifySignature,
} from '@xpscapes/protocol/sshsig'
import { p256Body, testKey } from '@xpscapes/protocol/testing'
import {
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
  truncatePreview,
} from './prng.mjs'

const utf8Enc = new TextEncoder()
const BASE64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const ED25519_P = 2n ** 255n - 19n
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n
const ED25519_Y8 = 0x5fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

function u32(n) {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n >>> 0, false)
  return b
}

function sshStr(value) {
  const bytes = typeof value === 'string' ? utf8Enc.encode(value) : value
  return concatBytes(u32(bytes.byteLength), bytes)
}

function toBase64(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function bigToBytes(n, size) {
  const hex = n.toString(16).padStart(size * 2, '0')
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function bytesToBig(bytes) {
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  return n
}

function reencodeKeyParts(parts) {
  if (parts.type === ED25519) return concatBytes(sshStr(parts.type), sshStr(parts.key))
  if (parts.type === SK_ED25519) {
    return concatBytes(sshStr(parts.type), sshStr(parts.key), sshStr(parts.application ?? ''))
  }
  if (parts.type === SK_P256) {
    return concatBytes(sshStr(parts.type), sshStr('nistp256'), sshStr(parts.key), sshStr(parts.application ?? ''))
  }
  if (parts.type === MLDSA44_ED25519) {
    return concatBytes(sshStr(parts.type), sshStr(parts.key))
  }
  return parts.key
}

function splitSshFields(blob, start = 0) {
  const fields = []
  let at = start
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  while (at + 4 <= blob.byteLength) {
    const len = view.getUint32(at, false)
    if (at + 4 + len > blob.byteLength) break
    fields.push(blob.subarray(at + 4, at + 4 + len))
    at += 4 + len
  }
  return fields
}

/** Synthesizes a valid SK-P256 key & canonical SSHSIG signature offline. */
function makeSkP256Fixture(namespace, message) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const x = Buffer.from(jwk.x, 'base64url')
  const y = Buffer.from(jwk.y, 'base64url')
  const point = concatBytes(new Uint8Array([0x04]), x, y)
  const blob = concatBytes(sshStr(SK_P256), sshStr('nistp256'), sshStr(point), sshStr(XPSCAPES_APPLICATION))
  const pubLine = `${SK_P256} ${toBase64(blob)}`

  const sha = (alg, bytes) => new Uint8Array(createHash(alg).update(bytes).digest())
  const data = concatBytes(
    utf8Enc.encode('SSHSIG'),
    sshStr(namespace),
    sshStr(''),
    sshStr('sha512'),
    sshStr(sha('sha512', message)),
  )
  const flags = 0x05
  const counter = 7
  const toSign = concatBytes(
    sha('sha256', utf8Enc.encode(XPSCAPES_APPLICATION)),
    new Uint8Array([flags]),
    u32(counter),
    sha('sha256', data),
  )
  const rawRs = new Uint8Array(cryptoSign('sha256', toSign, { key: privateKey, dsaEncoding: 'ieee-p1363' }))
  const sigField = concatBytes(sshStr(SK_P256), sshStr(p256Body(rawRs)), new Uint8Array([flags]), u32(counter))
  const sigBlob = concatBytes(
    utf8Enc.encode('SSHSIG'),
    u32(1),
    sshStr(blob),
    sshStr(namespace),
    sshStr(''),
    sshStr('sha512'),
    sshStr(sigField),
  )
  return {
    name: 'sk-p256',
    publicKey: pubLine,
    keyBlob: blob,
    namespace,
    message,
    signature: armorSignature(sigBlob),
  }
}

function loadFixtures(seed) {
  const ns = 'xpscapes-fuzz@1'
  const msg = utf8Enc.encode(`xp-scapes-sshsig-fuzz-${seed}`)
  const ed = testKey('ed25519', `fuzz-ed-${seed}`)
  const skEd = testKey('sk-ed25519', `fuzz-sked-${seed}`)
  const fixtures = [
    {
      name: 'ed25519',
      publicKey: ed.publicKey,
      keyBlob: readPublicKey(ed.publicKey).blob,
      namespace: ns,
      message: msg,
      signature: ed.sign(msg, ns),
    },
    {
      name: 'sk-ed25519',
      publicKey: skEd.publicKey,
      keyBlob: readPublicKey(skEd.publicKey).blob,
      namespace: ns,
      message: msg,
      signature: skEd.sign(msg, ns, 0x05, 1),
    },
    makeSkP256Fixture(ns, msg),
  ]

  // Also include the official hybrid ML-DSA-44 + Ed25519 test vector if present on disk.
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const vecPath = join(here, '../../../../packages/protocol/test-vectors/sshsig-v1.json')
    const json = JSON.parse(readFileSync(vecPath, 'utf8'))
    const hybrid = json.vectors?.find((v) => v.name === 'mldsa44-ed25519: good')
    if (hybrid) {
      const mBytes = Uint8Array.from(atob(hybrid.message), (c) => c.charCodeAt(0))
      fixtures.push({
        name: 'mldsa44-ed25519',
        publicKey: hybrid.publicKey,
        keyBlob: readPublicKey(hybrid.publicKey).blob,
        namespace: hybrid.namespace,
        message: mBytes,
        signature: hybrid.signature,
      })
    }
  } catch {
    // Optional vector file absent; generated fixtures still cover Ed25519, SK-Ed25519, SK-P256.
  }

  return fixtures
}

/** Mutates armor framing or inner SSHSIG blob of a valid fixture. */
function mutateSignature(fixture, rng, kind) {
  const sig = fixture.signature
  const blob = signatureBlob(sig)
  const b64 = toBase64(blob)

  if (kind === 'wrap-71') {
    let body = ''
    for (let i = 0; i < b64.length; i += 71) body += b64.slice(i, i + 71) + '\n'
    return `-----BEGIN SSH SIGNATURE-----\n${body}-----END SSH SIGNATURE-----\n`
  }
  if (kind === 'wrap-single-line') {
    return `-----BEGIN SSH SIGNATURE-----\n${b64}\n-----END SSH SIGNATURE-----\n`
  }
  if (kind === 'crlf') return sig.replaceAll('\n', '\r\n')
  if (kind === 'bare-cr') return sig.replaceAll('\n', '\r')
  if (kind === 'no-final-lf') return sig.slice(0, -1)
  if (kind === 'extra-final-lf') return sig + '\n'
  if (kind === 'leading-space') return ' ' + sig
  if (kind === 'trailing-line-space') return sig.replace('\n', ' \n')
  if (kind === 'bom-prefix') return '\uFEFF' + sig
  if (kind === 'extra-armor-line') return sig + '-----END SSH SIGNATURE-----\n'
  if (kind === 'blank-line-inside') {
    const lines = sig.split('\n')
    lines.splice(2, 0, '')
    return lines.join('\n')
  }
  if (kind === 'invalid-base64') {
    return sig.replace(/[A-Za-z0-9]/, '!')
  }
  if (kind === 'unpadded-base64') {
    const unpadded = b64.replace(/=+$/, '')
    let body = ''
    for (let i = 0; i < unpadded.length; i += 70) body += unpadded.slice(i, i + 70) + '\n'
    return `-----BEGIN SSH SIGNATURE-----\n${body}-----END SSH SIGNATURE-----\n`
  }
  if (kind === 'nonzero-pad-bits') {
    const padIdx = b64.indexOf('=')
    if (padIdx > 0) {
      const code = BASE64_ALPHA.indexOf(b64[padIdx - 1])
      const bad = b64.slice(0, padIdx - 1) + BASE64_ALPHA[code ^ 1] + b64.slice(padIdx)
      let body = ''
      for (let i = 0; i < bad.length; i += 70) body += bad.slice(i, i + 70) + '\n'
      return `-----BEGIN SSH SIGNATURE-----\n${body}-----END SSH SIGNATURE-----\n`
    }
    return sig + 'extra'
  }
  if (kind === 'blob-truncate') return armorSignature(mutateTruncate(blob, rng))
  if (kind === 'blob-trailing-bytes') return armorSignature(mutateTrailingGarbage(blob, rng))
  if (kind === 'blob-bitflip') return armorSignature(mutateBitFlip(blob, rng, 1))
  if (kind === 'blob-length-lie') {
    const off = rng.pick([6, 10, 14, Math.max(0, blob.byteLength - 4)])
    return armorSignature(mutateBinaryLengthLie(blob, rng, off, false))
  }
  if (kind === 'blob-bad-version') {
    const copy = blob.slice()
    new DataView(copy.buffer).setUint32(6, rng.pick([0, 2, 0xffffffff]), false)
    return armorSignature(copy)
  }
  if (kind === 'blob-nonminimal-mpint-or-scalar') {
    const [key, namespace, reserved, hash, sigField] = splitSshFields(blob, 10)
    const sigParts = splitSshFields(sigField, 0)
    if (sigParts.length < 2) return armorSignature(mutateBitFlip(blob, rng, 1))
    const type = sigParts[0]
    const body = sigParts[1]
    const rest = sigField.subarray(8 + type.byteLength + body.byteLength)

    if (fixture.name === 'sk-p256') {
      const [rBytes, sBytes] = splitSshFields(body, 0)
      const variant = rng.int(0, 3)
      let newR = rBytes
      let newS = sBytes
      if (variant === 0) {
        // Non-minimal mpint: extra needless leading 0x00 byte.
        newR = concatBytes(new Uint8Array([0x00]), rBytes)
      } else if (variant === 1) {
        // High-s malleability: replace s with N - s (> (N-1)/2).
        const sVal = bytesToBig(sBytes)
        const highS = P256_N - sVal
        const raw = bigToBytes(highS, 32)
        newS = raw[0] & 0x80 ? concatBytes(new Uint8Array([0x00]), raw) : raw
      } else if (variant === 2) {
        // Negative mpint (top bit set without leading 0x00).
        const neg = rBytes.slice()
        neg[0] |= 0x80
        newR = neg
      } else {
        // Zero r.
        newR = new Uint8Array(0)
      }
      const newSig = concatBytes(sshStr(type), sshStr(concatBytes(sshStr(newR), sshStr(newS))), rest)
      return armorSignature(
        concatBytes(
          blob.subarray(0, 10),
          sshStr(key),
          sshStr(namespace),
          sshStr(reserved),
          sshStr(hash),
          sshStr(newSig),
        ),
      )
    }

    // Ed25519 / SK-Ed25519 / ML-DSA-44+Ed25519: bump S by +L so S >= L (non-canonical scalar).
    const edOffset = body.byteLength - 64
    if (edOffset >= 0) {
      const edSig = body.subarray(edOffset)
      const sBig = bytesToBig(edSig.subarray(32).toReversed())
      const badS = (sBig + ED25519_L) & ((1n << 256n) - 1n)
      const newBody = concatBytes(body.subarray(0, edOffset), edSig.subarray(0, 32), bigToBytes(badS, 32).toReversed())
      const newSig = concatBytes(sshStr(type), sshStr(newBody), rest)
      return armorSignature(
        concatBytes(
          blob.subarray(0, 10),
          sshStr(key),
          sshStr(namespace),
          sshStr(reserved),
          sshStr(hash),
          sshStr(newSig),
        ),
      )
    }
  }
  return armorSignature(mutateBitFlip(blob, rng, 1))
}

const SIG_MUTATIONS = [
  'wrap-71',
  'wrap-single-line',
  'crlf',
  'bare-cr',
  'no-final-lf',
  'extra-final-lf',
  'leading-space',
  'trailing-line-space',
  'bom-prefix',
  'extra-armor-line',
  'blank-line-inside',
  'invalid-base64',
  'unpadded-base64',
  'nonzero-pad-bits',
  'blob-truncate',
  'blob-trailing-bytes',
  'blob-bitflip',
  'blob-length-lie',
  'blob-bad-version',
  'blob-nonminimal-mpint-or-scalar',
]

/** Builds adversarial SSH public key blobs targeting `readKeyBlob`. */
function buildHostileKeyBlobs(fixtures, rng) {
  const smallY = [0n, 1n, ED25519_P - 1n, ED25519_Y8, ED25519_P - ED25519_Y8]
  const cases = []
  for (const y of smallY) {
    const pt = bigToBytes(y, 32).toReversed()
    cases.push({
      name: `ed25519-small-order-${y.toString(16).slice(0, 8)}`,
      blob: concatBytes(sshStr(ED25519), sshStr(pt)),
    })
  }
  // y >= P (non-canonical)
  const overP = bigToBytes(ED25519_P + BigInt(rng.int(0, 18)), 32).toReversed()
  cases.push({ name: 'ed25519-y-ge-p', blob: concatBytes(sshStr(ED25519), sshStr(overP)) })
  // Negative zero (y = 1 with sign bit 1)
  const negZeroPt = bigToBytes(1n, 32).toReversed()
  negZeroPt[31] |= 0x80
  cases.push({ name: 'ed25519-neg-zero', blob: concatBytes(sshStr(ED25519), sshStr(negZeroPt)) })
  // P-256 compressed point (0x02 prefix, 33 bytes)
  const compressed = concatBytes(new Uint8Array([0x02]), rng.bytes(32))
  cases.push({
    name: 'p256-compressed',
    blob: concatBytes(sshStr(SK_P256), sshStr('nistp256'), sshStr(compressed), sshStr(XPSCAPES_APPLICATION)),
  })
  // P-256 off-curve point
  const offCurve = concatBytes(new Uint8Array([0x04]), new Uint8Array(64))
  cases.push({
    name: 'p256-off-curve',
    blob: concatBytes(sshStr(SK_P256), sshStr('nistp256'), sshStr(offCurve), sshStr(XPSCAPES_APPLICATION)),
  })
  // Old OpenSSH 10.5 hybrid type
  cases.push({
    name: 'old-hybrid-type',
    blob: concatBytes(sshStr('ssh-mldsa44-ed25519@openssh.com'), sshStr(rng.bytes(1312 + 32))),
  })
  // Trailing bytes on valid Ed25519 blob
  cases.push({
    name: 'ed25519-trailing-bytes',
    blob: concatBytes(fixtures[0].keyBlob, new Uint8Array([0x00])),
  })
  // Wrong hybrid size
  cases.push({
    name: 'hybrid-wrong-size',
    blob: concatBytes(sshStr(MLDSA44_ED25519), sshStr(rng.bytes(100))),
  })
  return cases
}

export async function runSshsigFuzz({ seed = 1337, iterations = 500, includePubkeyBase64Check = true } = {}) {
  const rng = createPrng(deriveSeed(seed, 'sshsig'))
  const tracker = createTargetTracker('sshsig')
  const fixtures = loadFixtures(seed)

  // Phase 1: Verify every clean fixture is strictly valid and one-form canonical.
  for (let i = 0; i < fixtures.length; i++) {
    const f = fixtures[i]
    tracker.stats.cases += 1
    const formOk = signatureForm(f.signature)
    const blob = signatureBlob(f.signature)
    const policy = { namespace: f.namespace, key: f.keyBlob, application: XPSCAPES_APPLICATION }
    const res = await verifySignature(f.signature, f.message, policy)
    if (!formOk || !blob || armorSignature(blob) !== f.signature || res.status !== 'valid') {
      tracker.recordFinding(
        'differential',
        `sshsig-clean-fixture-failed-${f.name}`,
        i,
        `Valid fixture ${f.name} failed canonicality or verification: status=${res.status}`,
        { fixture: f.name, result: res },
      )
    } else {
      tracker.stats.accepted += 1
    }
  }

  // Phase 2: Targeted hostile key blobs.
  const hostileBlobs = buildHostileKeyBlobs(fixtures, rng)
  for (let i = 0; i < hostileBlobs.length; i++) {
    const item = hostileBlobs[i]
    tracker.stats.cases += 1
    try {
      const parts = readKeyBlob(item.blob)
      tracker.stats.accepted += 1
      if (KEY_TYPES.includes(parts.type)) {
        const reencoded = reencodeKeyParts(parts)
        if (!bytesEqual(reencoded, item.blob)) {
          tracker.recordFinding(
            'differential',
            `sshsig-keyblob-noncanonical-${item.name}`,
            i,
            `readKeyBlob accepted non-canonical key blob (${item.name})`,
            { name: item.name, inputHex: toHexPreview(item.blob) },
          )
        } else {
          tracker.recordFinding(
            'bypass',
            `sshsig-hostile-keyblob-accepted-${item.name}`,
            i,
            `readKeyBlob accepted hostile key blob (${item.name})`,
            { name: item.name, inputHex: toHexPreview(item.blob) },
          )
        }
      }
    } catch (error) {
      if (isUnexpectedCrash(error)) {
        tracker.recordFinding(
          'crash',
          `sshsig-keyblob-crash-${item.name}`,
          i,
          `readKeyBlob crashed: ${error?.stack ?? String(error)}`,
          { name: item.name, inputHex: toHexPreview(item.blob) },
        )
      } else {
        tracker.stats.rejected += 1
      }
    }
  }

  // Phase 3: Public key line base64 canonicality mutations (padded keys like sk-ed25519 / sk-p256).
  if (includePubkeyBase64Check) {
    for (const f of fixtures) {
      const [type, b64] = f.publicKey.split(' ')
      const padIdx = b64.indexOf('=')
      if (padIdx < 0) continue

      const variants = [
        { id: 'unpadded-b64', line: `${type} ${b64.replace(/=+$/, '')}` },
        {
          id: 'nonzero-pad-bits',
          line: `${type} ${b64.slice(0, padIdx - 1)}${BASE64_ALPHA[BASE64_ALPHA.indexOf(b64[padIdx - 1]) ^ 1]}${b64.slice(padIdx)}`,
        },
      ]
      for (const v of variants) {
        tracker.stats.cases += 1
        try {
          const parsed = readPublicKey(v.line)
          const canonicalB64 = toBase64(parsed.blob)
          const givenB64 = v.line.split(' ')[1]
          tracker.stats.accepted += 1
          if (givenB64 !== canonicalB64) {
            tracker.recordFinding(
              'differential',
              `sshsig-pubkey-noncanonical-${v.id}-${f.name}`,
              tracker.stats.cases,
              `readPublicKey accepted non-canonical base64 (${v.id}) for ${f.name}`,
              { fixture: f.name, variant: v.id, input: v.line, canonical: `${parsed.type} ${canonicalB64}` },
            )
          }
        } catch (error) {
          if (isUnexpectedCrash(error)) {
            tracker.recordFinding(
              'crash',
              `sshsig-pubkey-crash-${v.id}`,
              tracker.stats.cases,
              `readPublicKey crashed: ${error?.stack ?? String(error)}`,
              { input: v.line },
            )
          } else {
            tracker.stats.rejected += 1
          }
        }
      }
    }
  }

  // Phase 4: Seeded signature & key blob mutation loop.
  for (let i = 0; i < iterations; i++) {
    const f = fixtures[i % fixtures.length]
    const mutKind = SIG_MUTATIONS[i % SIG_MUTATIONS.length]
    const mutated =
      i < SIG_MUTATIONS.length * fixtures.length
        ? mutateSignature(f, rng, mutKind)
        : mutateSignature(f, rng, rng.pick(SIG_MUTATIONS))
    const policy = { namespace: f.namespace, key: f.keyBlob, application: XPSCAPES_APPLICATION }

    tracker.stats.cases += 1
    try {
      const formOk = signatureForm(mutated)
      const blob = signatureBlob(mutated)
      if (formOk) {
        if (!blob || armorSignature(blob) !== mutated) {
          tracker.recordFinding(
            'differential',
            `sshsig-form-roundtrip-${mutKind}`,
            i,
            `signatureForm accepted non-canonical armor (${mutKind})`,
            { mutKind, fixture: f.name, input: truncatePreview(mutated) },
          )
        }
      }

      // Check canonicalSignature idempotence when it accepts an input.
      try {
        const canon = canonicalSignature(mutated)
        if (!signatureForm(canon) || canonicalSignature(canon) !== canon) {
          tracker.recordFinding(
            'differential',
            `sshsig-canonical-not-idempotent-${mutKind}`,
            i,
            'canonicalSignature output failed signatureForm or idempotence check',
            { mutKind, fixture: f.name, input: truncatePreview(mutated) },
          )
        }
      } catch (err) {
        if (isUnexpectedCrash(err)) {
          tracker.recordFinding(
            'crash',
            `sshsig-canonical-crash-${mutKind}`,
            i,
            `canonicalSignature crashed: ${err?.stack ?? String(err)}`,
            { mutKind, fixture: f.name },
          )
        }
      }

      const res = await verifySignature(mutated, f.message, policy)
      if (res.status === 'valid' && mutated !== f.signature) {
        tracker.recordFinding(
          'bypass',
          `sshsig-mutated-sig-verified-${mutKind}-${f.name}`,
          i,
          `Mutated signature verified as valid (${mutKind}) on ${f.name}`,
          { mutKind, fixture: f.name, input: truncatePreview(mutated) },
        )
        tracker.stats.accepted += 1
      } else if (res.status === 'valid') {
        tracker.stats.accepted += 1
      } else {
        tracker.stats.rejected += 1
      }
    } catch (error) {
      tracker.recordFinding(
        'crash',
        `sshsig-verify-threw-${mutKind}`,
        i,
        `verifySignature threw instead of returning Result: ${error?.stack ?? String(error)}`,
        { mutKind, fixture: f.name, input: truncatePreview(mutated) },
      )
    }

    // Also fuzz readKeyBlob with random mutated blobs every 4th iteration.
    if (i % 4 === 0) {
      tracker.stats.cases += 1
      const mutBlob = rng.bool(0.35)
        ? mutateBitFlip(f.keyBlob, rng, rng.int(1, 3))
        : rng.bool(0.5)
          ? mutateTruncate(f.keyBlob, rng)
          : rng.bool(0.5)
            ? mutateBinaryLengthLie(f.keyBlob, rng, 0, false)
            : mutateTrailingGarbage(f.keyBlob, rng)
      try {
        const parts = readKeyBlob(mutBlob)
        tracker.stats.accepted += 1
        if (KEY_TYPES.includes(parts.type) && !bytesEqual(reencodeKeyParts(parts), mutBlob)) {
          tracker.recordFinding(
            'differential',
            'sshsig-random-keyblob-noncanonical',
            i,
            'readKeyBlob accepted a mutated known-type key blob that failed byte-exact re-encoding',
            { inputHex: toHexPreview(mutBlob) },
          )
        }
      } catch (error) {
        if (isUnexpectedCrash(error)) {
          tracker.recordFinding(
            'crash',
            'sshsig-random-keyblob-crash',
            i,
            `readKeyBlob crashed: ${error?.stack ?? String(error)}`,
            { inputHex: toHexPreview(mutBlob) },
          )
        } else {
          tracker.stats.rejected += 1
        }
      }
    }
  }

  return tracker.finish()
}
