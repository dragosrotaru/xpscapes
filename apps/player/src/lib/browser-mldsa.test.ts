import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ml_dsa44, ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { slh_dsa_shake_192s } from '@noble/post-quantum/slh-dsa.js'
import type { PqVerifyCheck } from '@xpscapes/protocol/sshsig'

type SshsigV1Vector = {
  name: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  openssh: boolean
}

type PqVector = {
  name: string
  suite: 'xps-mldsa65-ed25519' | 'xps-slhdsa-shake-192s'
  publicKey: string
  namespace: string
  message: string
  signature: string
}

type PqRefusedSig = {
  name: string
  suite: string
  from: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  formValid: boolean
  reason: string
}

const protocolRoot = join(import.meta.dirname, '../../../../packages/protocol/test-vectors')
const sshsigV1 = JSON.parse(readFileSync(join(protocolRoot, 'sshsig-v1.json'), 'utf8')) as {
  vectors: SshsigV1Vector[]
}
const sshsigPqV1 = JSON.parse(readFileSync(join(protocolRoot, 'sshsig-pq-v1.json'), 'utf8')) as {
  vectors: PqVector[]
  refusedSignatures: PqRefusedSig[]
}

const mldsa44Vector = sshsigV1.vectors.find((v) => v.name === 'mldsa44-ed25519: good')!
const text = new TextEncoder()

function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}

function sshString(bytes: Uint8Array | string): Uint8Array {
  const raw = typeof bytes === 'string' ? text.encode(bytes) : bytes
  return concat(u32(raw.length), raw)
}

function fields(blob: Uint8Array, start = 0): Uint8Array[] {
  const out: Uint8Array[] = []
  let at = start
  while (at < blob.length) {
    const len = new DataView(blob.buffer, blob.byteOffset + at).getUint32(0)
    out.push(blob.subarray(at + 4, at + 4 + len))
    at += 4 + len
  }
  return out
}

function unarmor(armored: string): Uint8Array {
  return fromBase64(armored.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''))
}

async function sha512(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-512', bytes as Uint8Array<ArrayBuffer>))
}

async function extractPqInputs(v: {
  publicKey: string
  namespace: string
  message: string
  signature: string
  suite: 'ssh-mldsa44-ed25519' | 'xps-mldsa65-ed25519' | 'xps-slhdsa-shake-192s'
}): Promise<{ publicKey: Uint8Array; message: Uint8Array; signature: Uint8Array; context: Uint8Array }> {
  const outer = unarmor(v.signature)
  const [pubKeyBlob, nsBytes, reservedBytes, hashNameBytes, innerSigBlob] = fields(outer, 10)
  const data = concat(
    text.encode('SSHSIG'),
    sshString(nsBytes!),
    sshString(reservedBytes!),
    sshString(hashNameBytes!),
    sshString(await sha512(fromBase64(v.message))),
  )
  const rawKeyField = fields(pubKeyBlob!)[1]!
  const rawSigField = fields(innerSigBlob!)[1]!
  if (v.suite === 'xps-slhdsa-shake-192s') {
    return {
      publicKey: rawKeyField.slice(),
      message: data,
      signature: rawSigField.slice(),
      context: text.encode('xps-slhdsa-shake-192s'),
    }
  }
  const pqKeyBytes = v.suite === 'ssh-mldsa44-ed25519' ? 1312 : 1952
  const pqSigBytes = v.suite === 'ssh-mldsa44-ed25519' ? 2420 : 3309
  const label = v.suite === 'ssh-mldsa44-ed25519' ? 'COMPSIG-MLDSA44-Ed25519-SHA512' : 'COMPSIG-MLDSA65-Ed25519-SHA512'
  const signed = concat(
    text.encode('CompositeAlgorithmSignatures2025'),
    text.encode(label),
    new Uint8Array([0]),
    await sha512(data),
  )
  return {
    publicKey: rawKeyField.subarray(0, pqKeyBytes).slice(),
    message: signed,
    signature: rawSigField.subarray(0, pqSigBytes).slice(),
    context: text.encode(label),
  }
}

function flipBit(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice()
  copy[index] = copy[index]! ^ 1
  return copy
}

function withOffset(bytes: Uint8Array, pad = 7): Uint8Array {
  const padded = new Uint8Array(bytes.length + pad * 2)
  padded.fill(0xa5)
  padded.set(bytes, pad)
  return padded.subarray(pad, pad + bytes.length)
}

/** Disables native WebCrypto and Node PQ backends so every PQ check MUST use the browser fallback. */
function disableNativePq(): void {
  const origGenerateKey = crypto.subtle.generateKey.bind(crypto.subtle)
  vi.spyOn(crypto.subtle, 'generateKey').mockImplementation(((alg: AlgorithmIdentifier, ...rest: unknown[]) => {
    const name = (alg as { name?: string }).name
    if (name === 'ML-DSA-44' || name === 'ML-DSA-65' || name === 'SLH-DSA-SHAKE-192s') {
      return Promise.reject(new DOMException(`No native ${name}`, 'NotSupportedError'))
    }
    return (origGenerateKey as (...args: unknown[]) => Promise<unknown>)(alg, ...rest)
  }) as typeof crypto.subtle.generateKey)
  vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined)
}

async function loadOfflineModules() {
  disableNativePq()
  const sshsig = await import('@xpscapes/protocol/sshsig')
  const browser = await import('./browser-mldsa.ts')
  return { sshsig, browser }
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('browser-mldsa offline PQ verifier registration', () => {
  it('installs mldsa44, mldsa65, and slhdsa192 on import and makes repeat registration idempotent', async () => {
    const { sshsig, browser } = await loadOfflineModules()

    expect(Object.isFrozen(browser.browserPqVerifiers)).toBe(true)
    expect(await sshsig.hasMlDsa()).toBe(false)
    expect(await sshsig.hasMlDsa65()).toBe(false)
    expect(await sshsig.hasSlhDsa192()).toBe(false)

    // Repeat calls to both helpers are safe no-ops and never throw.
    expect(() => browser.provideBrowserPq()).not.toThrow()
    expect(() => browser.installBrowserPq()).not.toThrow()
    expect(() => browser.provideBrowserPq()).not.toThrow()
    expect(() => browser.installBrowserPq()).not.toThrow()

    // All three slots are genuinely locked in @xpscapes/protocol/sshsig.
    expect(() => sshsig.providePqVerifiers({ mldsa44: () => true })).toThrow(
      'A check of ML-DSA-44 was provided already.',
    )
    expect(() => sshsig.providePqVerifiers({ mldsa65: () => true })).toThrow(
      'A check of ML-DSA-65 was provided already.',
    )
    expect(() => sshsig.providePqVerifiers({ slhdsa192: () => true })).toThrow(
      'A check of SLH-DSA-SHAKE-192s was provided already.',
    )
  })

  it('preserves lock-once enforcement if another verifier was registered before import', async () => {
    disableNativePq()
    const sshsig = await import('@xpscapes/protocol/sshsig')
    sshsig.provideMldsa44(() => false)
    await expect(import('./browser-mldsa.ts')).rejects.toThrow('A check of ML-DSA-44 was provided already.')
  })
})

describe('end-to-end offline SSHSIG verification with native PQ disabled', () => {
  it('verifies all valid ssh-mldsa44-ed25519, xps-mldsa65-ed25519, and xps-slhdsa-shake-192s vectors with zero network access', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected network request')
    })
    const { sshsig } = await loadOfflineModules()

    expect(await sshsig.hasMlDsa()).toBe(false)
    expect(await sshsig.hasMlDsa65()).toBe(false)
    expect(await sshsig.hasSlhDsa192()).toBe(false)

    // ssh-mldsa44-ed25519 from sshsig-v1.json
    const ml44Result = await sshsig.verifySignature(mldsa44Vector.signature, fromBase64(mldsa44Vector.message), {
      namespace: mldsa44Vector.namespace,
      key: sshsig.readPublicKey(mldsa44Vector.publicKey).blob,
      application: sshsig.XPSCAPES_APPLICATION,
    })
    expect(ml44Result).toEqual({ status: 'valid', type: sshsig.MLDSA44_ED25519 })

    // All xps-mldsa65-ed25519 and xps-slhdsa-shake-192s vectors from sshsig-pq-v1.json
    expect(sshsigPqV1.vectors.length).toBeGreaterThanOrEqual(4)
    for (const v of sshsigPqV1.vectors) {
      const result = await sshsig.verifySignature(v.signature, fromBase64(v.message), {
        namespace: v.namespace,
        key: sshsig.readPublicKey(v.publicKey).blob,
        application: sshsig.XPSCAPES_APPLICATION,
      })
      expect([v.name, result]).toEqual([v.name, { status: 'valid', type: v.suite }])
    }

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects every refusedSignatures vector in sshsig-pq-v1.json and tampered ssh-mldsa44-ed25519 signatures offline', async () => {
    const { sshsig } = await loadOfflineModules()

    expect(sshsigPqV1.refusedSignatures.length).toBeGreaterThanOrEqual(25)
    for (const c of sshsigPqV1.refusedSignatures) {
      const result = await sshsig.verifySignature(c.signature, fromBase64(c.message), {
        namespace: c.namespace,
        key: sshsig.readPublicKey(c.publicKey).blob,
        application: sshsig.XPSCAPES_APPLICATION,
      })
      expect([c.name, result]).toEqual([c.name, { status: 'invalid', reason: c.reason }])
    }

    // Tampered ssh-mldsa44-ed25519: damaged PQ half, damaged Ed25519 half, tampered message, wrong namespace
    const ml44Policy = {
      namespace: mldsa44Vector.namespace,
      key: sshsig.readPublicKey(mldsa44Vector.publicKey).blob,
      application: sshsig.XPSCAPES_APPLICATION,
    }
    const ml44Blob = unarmor(mldsa44Vector.signature)
    const damagedPq = sshsig.armorSignature(flipBit(ml44Blob, ml44Blob.length - (64 + 100)))
    const damagedEd = sshsig.armorSignature(flipBit(ml44Blob, ml44Blob.length - 1))

    expect(await sshsig.verifySignature(damagedPq, fromBase64(mldsa44Vector.message), ml44Policy)).toEqual({
      status: 'invalid',
      reason: 'The post-quantum half of the signature does not match the message.',
    })
    expect(await sshsig.verifySignature(damagedEd, fromBase64(mldsa44Vector.message), ml44Policy)).toEqual({
      status: 'invalid',
      reason: 'The classical half of the signature does not match the message.',
    })
    expect(
      await sshsig.verifySignature(mldsa44Vector.signature, flipBit(fromBase64(mldsa44Vector.message), 0), ml44Policy),
    ).toEqual({
      status: 'invalid',
      reason: 'The classical half of the signature does not match the message.',
    })
    expect(
      await sshsig.verifySignature(mldsa44Vector.signature, fromBase64(mldsa44Vector.message), {
        ...ml44Policy,
        namespace: 'wrong-namespace@1',
      }),
    ).toEqual({
      status: 'invalid',
      reason: 'The signature is for another purpose.',
    })
  })
})

describe('browserPqVerifiers defensive callback unit tests', () => {
  type SuiteCase = {
    slot: 'mldsa44' | 'mldsa65' | 'slhdsa192'
    suite: 'ssh-mldsa44-ed25519' | 'xps-mldsa65-ed25519' | 'xps-slhdsa-shake-192s'
    publicKeyBytes: number
    signatureBytes: number
    vector: { publicKey: string; namespace: string; message: string; signature: string }
    otherContext: Uint8Array
  }

  const suiteCases: SuiteCase[] = [
    {
      slot: 'mldsa44',
      suite: 'ssh-mldsa44-ed25519',
      publicKeyBytes: 1312,
      signatureBytes: 2420,
      vector: mldsa44Vector,
      otherContext: text.encode('COMPSIG-MLDSA65-Ed25519-SHA512'),
    },
    {
      slot: 'mldsa65',
      suite: 'xps-mldsa65-ed25519',
      publicKeyBytes: 1952,
      signatureBytes: 3309,
      vector: sshsigPqV1.vectors.find((v) => v.name === 'xps-mldsa65-ed25519: release good')!,
      otherContext: text.encode('COMPSIG-MLDSA44-Ed25519-SHA512'),
    },
    {
      slot: 'slhdsa192',
      suite: 'xps-slhdsa-shake-192s',
      publicKeyBytes: 48,
      signatureBytes: 16224,
      vector: sshsigPqV1.vectors.find((v) => v.name === 'xps-slhdsa-shake-192s: release good')!,
      otherContext: text.encode('COMPSIG-MLDSA65-Ed25519-SHA512'),
    },
  ]

  for (const sc of suiteCases) {
    it(`${sc.slot}: accepts valid vector and subarray views, rejects tampered/wrong-context/wrong-length/malformed inputs cleanly`, async () => {
      const { browser } = await loadOfflineModules()
      const verify: PqVerifyCheck = browser.browserPqVerifiers[sc.slot]
      const { publicKey, message, signature, context } = await extractPqInputs({ ...sc.vector, suite: sc.suite })

      expect(publicKey.length).toBe(sc.publicKeyBytes)
      expect(signature.length).toBe(sc.signatureBytes)

      // Valid exact inputs and non-zero byteOffset subarray views
      expect(verify(publicKey, message, signature, context)).toBe(true)
      expect(verify(withOffset(publicKey), withOffset(message), withOffset(signature), withOffset(context))).toBe(true)

      // Tampered publicKey
      expect(verify(flipBit(publicKey, 0), message, signature, context)).toBe(false)
      expect(verify(flipBit(publicKey, publicKey.length - 1), message, signature, context)).toBe(false)

      // Tampered message
      expect(verify(publicKey, flipBit(message, 0), signature, context)).toBe(false)
      expect(verify(publicKey, concat(message, new Uint8Array([0])), signature, context)).toBe(false)
      expect(verify(publicKey, new Uint8Array(0), signature, context)).toBe(false)

      // Tampered signature
      expect(verify(publicKey, message, flipBit(signature, 0), context)).toBe(false)
      expect(verify(publicKey, message, flipBit(signature, signature.length >> 1), context)).toBe(false)
      expect(verify(publicKey, message, flipBit(signature, signature.length - 1), context)).toBe(false)
      expect(verify(publicKey, message, new Uint8Array(sc.signatureBytes), context)).toBe(false)

      // Wrong context (empty, 1-bit flip, another suite's context, > 255 bytes FIPS overflow)
      expect(verify(publicKey, message, signature, new Uint8Array(0))).toBe(false)
      expect(verify(publicKey, message, signature, flipBit(context, 0))).toBe(false)
      expect(verify(publicKey, message, signature, sc.otherContext)).toBe(false)
      expect(verify(publicKey, message, signature, new Uint8Array(256))).toBe(false)

      // Wrong publicKey / signature lengths (must return false cleanly, never throw)
      expect(verify(new Uint8Array(0), message, signature, context)).toBe(false)
      expect(verify(publicKey.subarray(0, sc.publicKeyBytes - 1), message, signature, context)).toBe(false)
      expect(verify(concat(publicKey, new Uint8Array([0])), message, signature, context)).toBe(false)
      expect(verify(publicKey, message, new Uint8Array(0), context)).toBe(false)
      expect(verify(publicKey, message, signature.subarray(0, sc.signatureBytes - 1), context)).toBe(false)
      expect(verify(publicKey, message, concat(signature, new Uint8Array([0])), context)).toBe(false)

      // Malformed / non-Uint8Array values in every parameter position (must return false cleanly, never throw)
      const throwingProxy = new Proxy(new Uint8Array(sc.publicKeyBytes), {
        get() {
          throw new Error('hostile getter')
        },
      })
      const badValues: unknown[] = [
        null,
        undefined,
        'bytes',
        42,
        {},
        [1, 2, 3],
        new ArrayBuffer(sc.publicKeyBytes),
        new Int8Array(sc.publicKeyBytes),
        new Uint8ClampedArray(sc.publicKeyBytes),
        new DataView(new ArrayBuffer(sc.publicKeyBytes)),
        throwingProxy,
      ]
      for (const bad of badValues) {
        expect(verify(bad as Uint8Array, message, signature, context)).toBe(false)
        expect(verify(publicKey, bad as Uint8Array, signature, context)).toBe(false)
        expect(verify(publicKey, message, bad as Uint8Array, context)).toBe(false)
        expect(verify(publicKey, message, signature, bad as Uint8Array)).toBe(false)
      }
    })
  }

  it('rejects cross-suite inputs cleanly without throwing', async () => {
    const { browser } = await loadOfflineModules()
    const in44 = await extractPqInputs({ ...mldsa44Vector, suite: 'ssh-mldsa44-ed25519' })
    const in65 = await extractPqInputs({
      ...sshsigPqV1.vectors.find((v) => v.name === 'xps-mldsa65-ed25519: release good')!,
      suite: 'xps-mldsa65-ed25519',
    })
    const inSlh = await extractPqInputs({
      ...sshsigPqV1.vectors.find((v) => v.name === 'xps-slhdsa-shake-192s: release good')!,
      suite: 'xps-slhdsa-shake-192s',
    })

    expect(browser.browserPqVerifiers.mldsa44(in65.publicKey, in65.message, in65.signature, in65.context)).toBe(false)
    expect(browser.browserPqVerifiers.mldsa44(inSlh.publicKey, inSlh.message, inSlh.signature, inSlh.context)).toBe(
      false,
    )
    expect(browser.browserPqVerifiers.mldsa65(in44.publicKey, in44.message, in44.signature, in44.context)).toBe(false)
    expect(browser.browserPqVerifiers.mldsa65(inSlh.publicKey, inSlh.message, inSlh.signature, inSlh.context)).toBe(
      false,
    )
    expect(browser.browserPqVerifiers.slhdsa192(in44.publicKey, in44.message, in44.signature, in44.context)).toBe(false)
    expect(browser.browserPqVerifiers.slhdsa192(in65.publicKey, in65.message, in65.signature, in65.context)).toBe(false)
  })

  it('catches unexpected errors thrown by @noble/post-quantum and returns false cleanly', async () => {
    const { browser } = await loadOfflineModules()
    const in44 = await extractPqInputs({ ...mldsa44Vector, suite: 'ssh-mldsa44-ed25519' })
    const in65 = await extractPqInputs({
      ...sshsigPqV1.vectors.find((v) => v.name === 'xps-mldsa65-ed25519: release good')!,
      suite: 'xps-mldsa65-ed25519',
    })
    const inSlh = await extractPqInputs({
      ...sshsigPqV1.vectors.find((v) => v.name === 'xps-slhdsa-shake-192s: release good')!,
      suite: 'xps-slhdsa-shake-192s',
    })

    // @noble/post-quantum signer objects are Object.freeze()d; verifying detached ArrayBuffer views or invalid proxy
    // exercises the defensive catch path as well as verifying exact lengths against @noble/post-quantum constants.
    expect(ml_dsa44.lengths.publicKey).toBe(1312)
    expect(ml_dsa44.lengths.signature).toBe(2420)
    expect(ml_dsa65.lengths.publicKey).toBe(1952)
    expect(ml_dsa65.lengths.signature).toBe(3309)
    expect(slh_dsa_shake_192s.lengths.publicKey).toBe(48)
    expect(slh_dsa_shake_192s.lengths.signature).toBe(16224)

    // All valid PQ vectors (including empty-message vectors) also verify directly via browserPqVerifiers.
    for (const v of sshsigPqV1.vectors) {
      const slot = v.suite === 'xps-mldsa65-ed25519' ? 'mldsa65' : 'slhdsa192'
      const raw = await extractPqInputs(v)
      expect(browser.browserPqVerifiers[slot](raw.publicKey, raw.message, raw.signature, raw.context)).toBe(true)
    }

    // A Uint8Array whose buffer is transferred/detached mid-read or overridden view throws inside @noble/post-quantum.
    class ExplodingBytes extends Uint8Array {
      override subarray(): Uint8Array<ArrayBuffer> {
        throw new Error('simulated noble internal failure')
      }
    }
    const exploding44Pk = new ExplodingBytes(in44.publicKey)
    const exploding65Pk = new ExplodingBytes(in65.publicKey)
    const explodingSlhPk = new ExplodingBytes(inSlh.publicKey)

    expect(() => ml_dsa44.verify(in44.signature, in44.message, exploding44Pk, { context: in44.context })).toThrow(
      'simulated noble internal failure',
    )
    expect(() => ml_dsa65.verify(in65.signature, in65.message, exploding65Pk, { context: in65.context })).toThrow(
      'simulated noble internal failure',
    )
    expect(() =>
      slh_dsa_shake_192s.verify(inSlh.signature, inSlh.message, explodingSlhPk, { context: inSlh.context }),
    ).toThrow('simulated noble internal failure')

    expect(browser.browserPqVerifiers.mldsa44(exploding44Pk, in44.message, in44.signature, in44.context)).toBe(false)
    expect(browser.browserPqVerifiers.mldsa65(exploding65Pk, in65.message, in65.signature, in65.context)).toBe(false)
    expect(browser.browserPqVerifiers.slhdsa192(explodingSlhPk, inSlh.message, inSlh.signature, inSlh.context)).toBe(
      false,
    )
  })
})
