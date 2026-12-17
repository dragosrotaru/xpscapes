/**
 * Layer 0 Fixed Verify-Before-Parse Outer Envelope (`XPS1`).
 *
 * Wire layout (all lengths unsigned big-endian):
 *   byte[4]   magic = "XPS1" (0x58 0x50 0x53 0x31)
 *   u16       namespaceLen + UTF-8 namespace (e.g. "xpscapes-release@1")
 *   u16       suiteCount   + repeated (u16 suiteLen + UTF-8 suiteId), strictly sorted & unique
 *   u32       payloadLen   + opaque canonical payload bytes
 *   u16       sigCount     + repeated:
 *               u16 signerLen + UTF-8 signerId
 *               u16 suiteLen  + UTF-8 suiteId
 *               u32 sigLen    + raw signature bytes (e.g. armored SSHSIG UTF-8)
 *
 * Anti-downgrade rule:
 *   Every signature covers `signingInput(namespace, suites, payload)`:
 *     "XPS1-SIG\0" || u16(nsLen) || ns || u16(suiteCount) || ...suites || u32(payloadLen) || payload
 *   so stripping one suite or signature invalidates all remaining signatures.
 *
 * Verify-before-parse rule:
 *   `unwrapVerifiedEnvelope` authenticates signatures over the opaque payload BEFORE `decodeCanonical()` runs.
 *   Unverified envelopes NEVER touch the AST/record parser.
 */
import { decodeCanonical, type CanonicalValue } from '../../canonical/_domain/canonical.ts'

export const ENVELOPE_MAGIC = new Uint8Array([0x58, 0x50, 0x53, 0x31]) // "XPS1"
export const MAX_ENVELOPE_BYTES = 16 * 1024 * 1024

export const NAMESPACES = {
  release: 'xpscapes-release@1',
  keylog: 'xpscapes-keylog@1',
  know: 'xpscapes-know@1',
  checkpoint: 'xpscapes-checkpoint@1',
  statement: 'xpscapes-statement@1',
} as const

export interface DetachedSignature {
  readonly signer: string
  readonly suite: string
  readonly signature: Uint8Array
}

export interface SignedEnvelope {
  readonly namespace: string
  readonly suites: readonly string[]
  readonly payload: Uint8Array
  readonly signatures: readonly DetachedSignature[]
}

export type SignatureCheckOutcome = 'verified' | 'invalid' | 'cannot-verify'

export type SignatureVerifier = (input: {
  readonly signer: string
  readonly suite: string
  readonly namespace: string
  readonly suites: readonly string[]
  readonly signedBytes: Uint8Array
  readonly signature: Uint8Array
}) => Promise<SignatureCheckOutcome> | SignatureCheckOutcome

export interface UnwrapResult {
  readonly status: SignatureCheckOutcome
  readonly namespace: string
  readonly suites: readonly string[]
  readonly verifiedSigners: readonly string[]
  readonly value?: CanonicalValue
  readonly payload?: Uint8Array
  readonly reason?: string
}

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })

function u16be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 out of range: ${n}`)
  const b = new Uint8Array(2)
  new DataView(b.buffer).setUint16(0, n, false)
  return b
}

function u32be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`u32 out of range: ${n}`)
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n, false)
  return b
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

function assertSortedUnique(items: readonly string[], label: string): void {
  if (items.length === 0) throw new Error(`${label} must not be empty.`)
  for (let i = 0; i < items.length; i++) {
    if (!items[i]) throw new Error(`${label} contains an empty item.`)
    if (i > 0 && !(items[i - 1]! < items[i]!)) {
      throw new Error(`${label} must be strictly sorted and unique.`)
    }
  }
}

/** Exact bytes signed by every signer for every suite, binding namespace + full suite list + opaque payload. */
export function envelopeSigningInput(namespace: string, suites: readonly string[], payload: Uint8Array): Uint8Array {
  if (!namespace) throw new Error('Envelope namespace must be non-empty.')
  assertSortedUnique(suites, 'suites')
  const parts: Uint8Array[] = [enc.encode('XPS1-SIG\0')]
  const nsBytes = enc.encode(namespace)
  parts.push(u16be(nsBytes.length), nsBytes, u16be(suites.length))
  for (const s of suites) {
    const sb = enc.encode(s)
    parts.push(u16be(sb.length), sb)
  }
  parts.push(u32be(payload.length), payload)
  return concatBytes(parts)
}

export function packEnvelope(envelope: SignedEnvelope): Uint8Array {
  if (!envelope.namespace) throw new Error('Envelope namespace must be non-empty.')
  assertSortedUnique(envelope.suites, 'suites')
  const suiteSet = new Set(envelope.suites)
  const parts: Uint8Array[] = [ENVELOPE_MAGIC]
  const nsBytes = enc.encode(envelope.namespace)
  parts.push(u16be(nsBytes.length), nsBytes, u16be(envelope.suites.length))
  for (const s of envelope.suites) {
    const sb = enc.encode(s)
    parts.push(u16be(sb.length), sb)
  }
  parts.push(u32be(envelope.payload.length), envelope.payload, u16be(envelope.signatures.length))
  for (const sig of envelope.signatures) {
    if (!sig.signer) throw new Error('Signature signer must be non-empty.')
    if (!suiteSet.has(sig.suite)) throw new Error(`Signature suite "${sig.suite}" not declared in envelope suites.`)
    const signerB = enc.encode(sig.signer)
    const suiteB = enc.encode(sig.suite)
    parts.push(u16be(signerB.length), signerB, u16be(suiteB.length), suiteB, u32be(sig.signature.length), sig.signature)
  }
  const packed = concatBytes(parts)
  if (packed.length > MAX_ENVELOPE_BYTES) throw new Error(`Envelope exceeds ${MAX_ENVELOPE_BYTES} bytes.`)
  return packed
}

/** Frame-only unpacking: extracts opaque payload bytes and signature entries WITHOUT parsing payload content. */
export function unpackEnvelopeFrame(raw: Uint8Array, maxBytes = MAX_ENVELOPE_BYTES): SignedEnvelope {
  if (raw.length > maxBytes) throw new Error(`Envelope exceeds ${maxBytes} bytes.`)
  if (raw.length < 12) throw new Error('Truncated envelope header.')
  for (let i = 0; i < 4; i++) {
    if (raw[i] !== ENVELOPE_MAGIC[i]) throw new Error('Invalid envelope magic.')
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  let pos = 4

  const readU16 = (): number => {
    if (pos + 2 > raw.length) throw new Error('Unexpected EOF reading u16.')
    const v = view.getUint16(pos, false)
    pos += 2
    return v
  }
  const readU32 = (): number => {
    if (pos + 4 > raw.length) throw new Error('Unexpected EOF reading u32.')
    const v = view.getUint32(pos, false)
    pos += 4
    return v
  }
  const readSlice = (len: number): Uint8Array => {
    if (pos + len > raw.length) throw new Error('Unexpected EOF reading slice.')
    const slice = raw.subarray(pos, pos + len)
    pos += len
    return slice
  }

  const namespace = dec.decode(readSlice(readU16()))
  if (!namespace) throw new Error('Empty envelope namespace.')
  const suiteCount = readU16()
  const suites: string[] = []
  for (let i = 0; i < suiteCount; i++) suites.push(dec.decode(readSlice(readU16())))
  assertSortedUnique(suites, 'suites')
  const suiteSet = new Set(suites)

  const payload = readSlice(readU32()).slice()
  const sigCount = readU16()
  const signatures: DetachedSignature[] = []
  for (let i = 0; i < sigCount; i++) {
    const signer = dec.decode(readSlice(readU16()))
    const suite = dec.decode(readSlice(readU16()))
    const signature = readSlice(readU32()).slice()
    if (!signer) throw new Error('Empty signer in envelope.')
    if (!suiteSet.has(suite)) throw new Error(`Undeclared signature suite "${suite}".`)
    signatures.push({ signer, suite, signature })
  }
  if (pos !== raw.length) throw new Error(`Trailing ${raw.length - pos} bytes after envelope.`)
  return { namespace, suites, payload, signatures }
}

/**
 * Strict verify-before-parse unwrap:
 *   1. Unpacks only fixed outer frame.
 *   2. Checks expected namespace and required suites.
 *   3. Verifies signatures over `envelopeSigningInput()` BEFORE touching `decodeCanonical()`.
 *   4. Decodes canonical payload ONLY if status === 'verified'.
 */
export async function unwrapVerifiedEnvelope(
  raw: Uint8Array,
  options: {
    readonly expectedNamespace: string
    readonly requiredSuites: readonly string[]
    readonly verify: SignatureVerifier
    readonly minVerifiedSigners?: number
    readonly decodePayload?: boolean
  },
): Promise<UnwrapResult> {
  let frame: SignedEnvelope
  try {
    frame = unpackEnvelopeFrame(raw)
  } catch (err) {
    return {
      status: 'invalid',
      namespace: '',
      suites: [],
      verifiedSigners: [],
      reason: err instanceof Error ? err.message : String(err),
    }
  }

  if (frame.namespace !== options.expectedNamespace) {
    return {
      status: 'invalid',
      namespace: frame.namespace,
      suites: frame.suites,
      verifiedSigners: [],
      reason: `Namespace mismatch: expected "${options.expectedNamespace}", got "${frame.namespace}".`,
    }
  }

  const declared = new Set(frame.suites)
  for (const req of options.requiredSuites) {
    if (!declared.has(req)) {
      return {
        status: 'invalid',
        namespace: frame.namespace,
        suites: frame.suites,
        verifiedSigners: [],
        reason: `Missing required suite "${req}" (downgrade blocked).`,
      }
    }
  }

  const signedBytes = envelopeSigningInput(frame.namespace, frame.suites, frame.payload)
  const bySigner = new Map<string, Map<string, SignatureCheckOutcome>>()
  for (const sig of frame.signatures) {
    let suiteMap = bySigner.get(sig.signer)
    if (!suiteMap) {
      suiteMap = new Map()
      bySigner.set(sig.signer, suiteMap)
    }
    if (suiteMap.has(sig.suite)) {
      return {
        status: 'invalid',
        namespace: frame.namespace,
        suites: frame.suites,
        verifiedSigners: [],
        reason: `Duplicate signature for signer "${sig.signer}" suite "${sig.suite}".`,
      }
    }
    const outcome = await options.verify({
      signer: sig.signer,
      suite: sig.suite,
      namespace: frame.namespace,
      suites: frame.suites,
      signedBytes,
      signature: sig.signature,
    })
    if (outcome === 'invalid') {
      return {
        status: 'invalid',
        namespace: frame.namespace,
        suites: frame.suites,
        verifiedSigners: [],
        reason: `Invalid signature from "${sig.signer}" under suite "${sig.suite}".`,
      }
    }
    suiteMap.set(sig.suite, outcome)
  }

  const verifiedSigners: string[] = []
  let sawUnknown = false
  for (const [signer, suiteMap] of bySigner.entries()) {
    const allDeclaredPresent = frame.suites.every((suite) => suiteMap.has(suite))
    if (!allDeclaredPresent) {
      return {
        status: 'invalid',
        namespace: frame.namespace,
        suites: frame.suites,
        verifiedSigners: [],
        reason: `Signer "${signer}" did not sign all declared suites.`,
      }
    }
    const outcomes = frame.suites.map((suite) => suiteMap.get(suite)!)
    if (outcomes.every((o) => o === 'verified')) verifiedSigners.push(signer)
    else if (outcomes.includes('cannot-verify')) sawUnknown = true
  }

  const needed = options.minVerifiedSigners ?? 1
  if (verifiedSigners.length < needed) {
    return {
      status: sawUnknown ? 'cannot-verify' : 'invalid',
      namespace: frame.namespace,
      suites: frame.suites,
      verifiedSigners: verifiedSigners.toSorted(),
      reason: sawUnknown
        ? 'Insufficient verifiable signatures (unsupported suite or missing key material).'
        : `Need at least ${needed} verified signer(s), got ${verifiedSigners.length}.`,
    }
  }

  if (options.decodePayload === false) {
    return {
      status: 'verified',
      namespace: frame.namespace,
      suites: frame.suites,
      verifiedSigners: verifiedSigners.toSorted(),
      payload: frame.payload,
    }
  }

  try {
    const value = decodeCanonical(frame.payload)
    return {
      status: 'verified',
      namespace: frame.namespace,
      suites: frame.suites,
      verifiedSigners: verifiedSigners.toSorted(),
      payload: frame.payload,
      value,
    }
  } catch (err) {
    return {
      status: 'invalid',
      namespace: frame.namespace,
      suites: frame.suites,
      verifiedSigners: verifiedSigners.toSorted(),
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}
