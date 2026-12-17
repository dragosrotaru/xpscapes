import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { cRecord, cStr, encodeCanonical } from '../../canonical/_domain/canonical.ts'
import {
  NAMESPACES,
  envelopeSigningInput,
  packEnvelope,
  unpackEnvelopeFrame,
  unwrapVerifiedEnvelope,
  type SignatureVerifier,
} from './envelope.ts'

const hmacSign = (secret: string, bytes: Uint8Array): Uint8Array =>
  new Uint8Array(createHmac('sha256', secret).update(bytes).digest())

const makeVerifier = (
  secrets: Record<string, string>,
  unsupportedSuites: Set<string> = new Set(),
): SignatureVerifier => {
  return ({ signer, suite, signedBytes, signature }) => {
    if (unsupportedSuites.has(suite)) return 'cannot-verify'
    const key = secrets[`${signer}:${suite}`]
    if (!key) return 'cannot-verify'
    const expected = hmacSign(key, signedBytes)
    if (expected.length !== signature.length) return 'invalid'
    let diff = 0
    for (let i = 0; i < expected.length; i++) diff |= expected[i]! ^ signature[i]!
    return diff === 0 ? 'verified' : 'invalid'
  }
}

describe('Layer 0 XPS1 verify-before-parse envelope', () => {
  const payload = encodeCanonical(cRecord('note@1', { text: cStr('hello') }))
  const secrets = {
    'alice:ed25519-sk@1': 'alice-classical',
    'alice:mldsa44-ed25519@1': 'alice-pq',
  }

  it('verifies a dual-suite envelope and decodes canonical payload only after verification', async () => {
    const suites = ['ed25519-sk@1', 'mldsa44-ed25519@1']
    const toSign = envelopeSigningInput(NAMESPACES.release, suites, payload)
    const packed = packEnvelope({
      namespace: NAMESPACES.release,
      suites,
      payload,
      signatures: [
        { signer: 'alice', suite: 'ed25519-sk@1', signature: hmacSign(secrets['alice:ed25519-sk@1'], toSign) },
        {
          signer: 'alice',
          suite: 'mldsa44-ed25519@1',
          signature: hmacSign(secrets['alice:mldsa44-ed25519@1'], toSign),
        },
      ],
    })

    const res = await unwrapVerifiedEnvelope(packed, {
      expectedNamespace: NAMESPACES.release,
      requiredSuites: suites,
      verify: makeVerifier(secrets),
    })
    expect(res.status).toBe('verified')
    expect(res.verifiedSigners).toEqual(['alice'])
    expect(res.value).toBeDefined()
  })

  it('blocks verify-before-parse on malformed payload when signature is invalid', async () => {
    const garbagePayload = new TextEncoder().encode('NOT_VALID_CSEXP(((((')
    const suites = ['ed25519-sk@1']
    const packed = packEnvelope({
      namespace: NAMESPACES.statement,
      suites,
      payload: garbagePayload,
      signatures: [{ signer: 'alice', suite: 'ed25519-sk@1', signature: new Uint8Array(32) }],
    })
    const res = await unwrapVerifiedEnvelope(packed, {
      expectedNamespace: NAMESPACES.statement,
      requiredSuites: suites,
      verify: makeVerifier(secrets),
    })
    expect(res.status).toBe('invalid')
    expect(res.reason).toContain('Invalid signature')
    expect(res.value).toBeUndefined()
  })

  it('blocks suite stripping (anti-downgrade), namespace swap, trailing bytes, and reports cannot-verify honestly', async () => {
    const fullSuites = ['ed25519-sk@1', 'mldsa44-ed25519@1']
    const toSign = envelopeSigningInput(NAMESPACES.release, fullSuites, payload)
    const edSig = hmacSign(secrets['alice:ed25519-sk@1'], toSign)
    const pqSig = hmacSign(secrets['alice:mldsa44-ed25519@1'], toSign)

    // Attacker strips PQ suite from header and keeps classical signature -> signingInput changes -> INVALID!
    const stripped = packEnvelope({
      namespace: NAMESPACES.release,
      suites: ['ed25519-sk@1'],
      payload,
      signatures: [{ signer: 'alice', suite: 'ed25519-sk@1', signature: edSig }],
    })
    const strippedRes = await unwrapVerifiedEnvelope(stripped, {
      expectedNamespace: NAMESPACES.release,
      requiredSuites: ['ed25519-sk@1'],
      verify: makeVerifier(secrets),
    })
    expect(strippedRes.status).toBe('invalid')

    // Namespace mismatch fails
    const fullPacked = packEnvelope({
      namespace: NAMESPACES.release,
      suites: fullSuites,
      payload,
      signatures: [
        { signer: 'alice', suite: 'ed25519-sk@1', signature: edSig },
        { signer: 'alice', suite: 'mldsa44-ed25519@1', signature: pqSig },
      ],
    })
    const wrongNs = await unwrapVerifiedEnvelope(fullPacked, {
      expectedNamespace: NAMESPACES.keylog,
      requiredSuites: fullSuites,
      verify: makeVerifier(secrets),
    })
    expect(wrongNs.status).toBe('invalid')

    // Unknown suite reports cannot-verify cleanly (not invalid/forged!)
    const oldReader = await unwrapVerifiedEnvelope(fullPacked, {
      expectedNamespace: NAMESPACES.release,
      requiredSuites: fullSuites,
      verify: makeVerifier(secrets, new Set(['mldsa44-ed25519@1'])),
    })
    expect(oldReader.status).toBe('cannot-verify')

    // Trailing byte fails unpack
    const withTrail = new Uint8Array(fullPacked.length + 1)
    withTrail.set(fullPacked)
    expect(() => unpackEnvelopeFrame(withTrail)).toThrow(/Trailing/)
  })
})
