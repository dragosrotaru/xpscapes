import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { policyProblem } from '../../release/_domain/policy.ts'
import { commitment, encodeEntry, keyLine, KEYLOG_NAMESPACE, verifyLog, type Entry } from './keylog.ts'
import {
  ALL_KEY_TYPES,
  armorSignature,
  canonicalSignature,
  ED25519,
  hasMlDsa65,
  hasSlhDsa192,
  KEY_TYPES,
  MLDSA44_ED25519,
  readKeyBlob,
  readPublicKey,
  SIGNATURE_FORM_TEXT,
  signatureBlob,
  signatureForm,
  SIGNER_FORM_TEXT,
  SK_ED25519,
  SK_P256,
  verifySignature,
  WEBAUTHN_SK_P256,
  XPS_MLDSA65_ED25519,
  XPS_SLHDSA_SHAKE_192S,
  XPSCAPES_APPLICATION,
  type PqVerifyCheck,
} from './sshsig.ts'
import { hybrid65Key, inception, slhDsa192Key, testKey, webAuthnKey } from './testing.ts'

type PqVector = {
  name: string
  suite: typeof XPS_MLDSA65_ED25519 | typeof XPS_SLHDSA_SHAKE_192S
  publicKey: string
  namespace: string
  message: string
  signature: string
  sizes: {
    publicKeyBlob: number
    innerSignature: number
    outerBlob: number
    armoredChars: number
  }
}

type PqRefusedKey = {
  name: string
  suite: string
  publicKey: string
  reason: string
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

type PqVectorFile = {
  version: number
  about: string
  vectors: PqVector[]
  refusedKeys: PqRefusedKey[]
  refusedSignatures: PqRefusedSig[]
}

type WebAuthnVector = {
  name: string
  suite: typeof WEBAUTHN_SK_P256
  rpId: string
  allowedWebAuthnRpIds: string[]
  publicKey: string
  namespace: string
  message: string
  signature: string
  flags: number
  counter: number
}

type WebAuthnRefusedKey = {
  name: string
  publicKey: string
  reason: string
}

type WebAuthnRefusedSig = {
  name: string
  publicKey: string
  namespace: string
  message: string
  signature: string
  allowedWebAuthnRpIds: string[] | null
  counterAbove?: number
  formValid: boolean
  reason: string
}

type WebAuthnVectorFile = {
  version: number
  about: string
  vectors: WebAuthnVector[]
  refusedKeys: WebAuthnRefusedKey[]
  refusedSignatures: WebAuthnRefusedSig[]
}

const pqFile = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-pq-v1.json'), 'utf8'),
) as PqVectorFile

const waFile = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../test-vectors/sshsig-webauthn-v1.json'), 'utf8'),
) as WebAuthnVectorFile

const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const sshStr = (b: Uint8Array | string) => {
  const raw = typeof b === 'string' ? Buffer.from(b, 'utf8') : Buffer.from(b)
  return Buffer.concat([u32(raw.length), raw])
}
const OPENSSH_BIN = (() => {
  for (const candidate of ['/opt/homebrew/bin/ssh-keygen', 'ssh-keygen']) {
    if (candidate.startsWith('/') && !existsSync(candidate)) continue
    try {
      execFileSync(candidate, ['-?'], { stdio: 'ignore' })
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return candidate
    }
  }
  return undefined
})()

const fields = (blob: Uint8Array, at = 0) => {
  const out: Uint8Array[] = []
  while (at < blob.length) {
    const n = new DataView(blob.buffer, blob.byteOffset + at).getUint32(0)
    out.push(blob.subarray(at + 4, at + 4 + n))
    at += 4 + n
  }
  return out
}

async function loadReader(options: { native65?: boolean; nativeSlh?: boolean } = {}) {
  const native65 = options.native65 ?? true
  const nativeSlh = options.nativeSlh ?? true
  if (!native65 || !nativeSlh) {
    const origGen = crypto.subtle.generateKey.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'generateKey').mockImplementation(((alg: AlgorithmIdentifier, ...rest: unknown[]) => {
      const name = (alg as { name?: string }).name
      if ((!native65 && name === 'ML-DSA-65') || (!nativeSlh && name === 'SLH-DSA-SHAKE-192s')) {
        return Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
      }
      return (origGen as (...a: unknown[]) => Promise<unknown>)(alg, ...rest)
    }) as typeof crypto.subtle.generateKey)
  }
  if (!nativeSlh) {
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined)
  }
  return import('./sshsig.ts')
}

describe('SSHSIG post-quantum conformance vectors (sshsig-pq-v1.json)', () => {
  it('verifies every valid xps-mldsa65-ed25519 and xps-slhdsa-shake-192s vector with exact byte sizes', async () => {
    expect(pqFile.version).toBe(1)
    expect(pqFile.vectors.length).toBeGreaterThanOrEqual(4)
    expect(await hasMlDsa65()).toBe(true)
    expect(await hasSlhDsa192()).toBe(true)

    for (const v of pqFile.vectors) {
      const parsed = readPublicKey(v.publicKey)
      expect(parsed.type).toBe(v.suite)
      expect(keyLine(v.publicKey)).toBe(v.publicKey)
      expect(parsed.blob.length).toBe(v.sizes.publicKeyBlob)

      const outer = signatureBlob(v.signature)
      expect(outer).toBeDefined()
      expect(outer!.length).toBe(v.sizes.outerBlob)
      expect(v.signature.length).toBe(v.sizes.armoredChars)
      const inner = fields(outer!, 10)[4]!
      expect(inner.length).toBe(v.sizes.innerSignature)
      expect(signatureForm(v.signature)).toBe(true)

      const result = await verifySignature(v.signature, fromBase64(v.message), {
        namespace: v.namespace,
        key: parsed.blob,
        application: XPSCAPES_APPLICATION,
      })
      expect([v.name, result]).toEqual([v.name, { status: 'valid', type: v.suite }])
    }
  })

  it('refuses every refusedKeys vector in sshsig-pq-v1.json with its exact reason', () => {
    expect(pqFile.refusedKeys.length).toBeGreaterThanOrEqual(20)
    for (const c of pqFile.refusedKeys) {
      expect(() => readPublicKey(c.publicKey), c.name).toThrow(c.reason)
      expect(() => keyLine(c.publicKey), c.name).toThrow(c.reason)
    }
  })

  it('refuses every refusedSignatures vector in sshsig-pq-v1.json with exact formValid and reason', async () => {
    expect(pqFile.refusedSignatures.length).toBeGreaterThanOrEqual(25)
    for (const c of pqFile.refusedSignatures) {
      expect([c.name, signatureForm(c.signature)]).toEqual([c.name, c.formValid])
      const result = await verifySignature(c.signature, fromBase64(c.message), {
        namespace: c.namespace,
        key: readPublicKey(c.publicKey).blob,
        application: XPSCAPES_APPLICATION,
      })
      expect([c.name, result]).toEqual([c.name, { status: 'invalid', reason: c.reason }])
    }
  })

  it('canonicalSignature normalizes fresh armor for xps-mldsa65-ed25519 and xps-slhdsa-shake-192s', () => {
    for (const v of pqFile.vectors) {
      const crlf = v.signature.replaceAll('\n', '\r\n').slice(0, -2)
      expect(canonicalSignature(crlf)).toBe(v.signature)
      const body = toBase64(signatureBlob(v.signature)!)
      const oneLine = `-----BEGIN SSH SIGNATURE-----\n${body}\n-----END SSH SIGNATURE-----`
      expect(canonicalSignature(oneLine)).toBe(v.signature)
    }
    for (const c of pqFile.refusedSignatures.filter((x) => !x.formValid && !x.name.includes('armor'))) {
      expect(() => canonicalSignature(c.signature), c.name).toThrow(SIGNER_FORM_TEXT)
    }
  })
})

describe('SSHSIG narrow WebAuthn conformance vectors (sshsig-webauthn-v1.json)', () => {
  it('verifies every valid WebAuthn vector when rpId is allowed, and refuses by default when omitted or empty', async () => {
    expect(waFile.version).toBe(1)
    expect(waFile.vectors.length).toBeGreaterThanOrEqual(4)

    for (const v of waFile.vectors) {
      const parsed = readPublicKey(v.publicKey)
      expect(parsed.type).toBe(WEBAUTHN_SK_P256)
      expect(keyLine(v.publicKey)).toBe(v.publicKey)
      expect(readKeyBlob(parsed.blob).application).toBe(v.rpId)
      expect(signatureForm(v.signature)).toBe(true)

      const msg = fromBase64(v.message)
      // Default-closed: omitted or empty allowedWebAuthnRpIds MUST reject!
      expect(
        await verifySignature(v.signature, msg, {
          namespace: v.namespace,
          key: parsed.blob,
          application: XPSCAPES_APPLICATION,
        }),
      ).toEqual({ status: 'invalid', reason: `The WebAuthn RP ID (${v.rpId}) is not allowed.` })

      expect(
        await verifySignature(v.signature, msg, {
          namespace: v.namespace,
          key: parsed.blob,
          application: XPSCAPES_APPLICATION,
          allowedWebAuthnRpIds: [],
        }),
      ).toEqual({ status: 'invalid', reason: `The WebAuthn RP ID (${v.rpId}) is not allowed.` })

      // Allowed RP ID passes with exact flags & counter
      expect(
        await verifySignature(v.signature, msg, {
          namespace: v.namespace,
          key: parsed.blob,
          application: XPSCAPES_APPLICATION,
          allowedWebAuthnRpIds: v.allowedWebAuthnRpIds,
        }),
      ).toEqual({
        status: 'valid',
        type: WEBAUTHN_SK_P256,
        flags: v.flags,
        counter: v.counter,
      })
    }
  })

  it('refuses every refusedKeys vector in sshsig-webauthn-v1.json with its exact reason', () => {
    expect(waFile.refusedKeys.length).toBeGreaterThanOrEqual(15)
    for (const c of waFile.refusedKeys) {
      expect(() => readPublicKey(c.publicKey), c.name).toThrow(c.reason)
      expect(() => keyLine(c.publicKey), c.name).toThrow(c.reason)
    }
  })

  it('refuses every refusedSignatures vector in sshsig-webauthn-v1.json with exact formValid and reason', async () => {
    expect(waFile.refusedSignatures.length).toBeGreaterThanOrEqual(45)
    for (const c of waFile.refusedSignatures) {
      expect([c.name, signatureForm(c.signature)]).toEqual([c.name, c.formValid])
      const result = await verifySignature(c.signature, fromBase64(c.message), {
        namespace: c.namespace,
        key: readPublicKey(c.publicKey).blob,
        application: XPSCAPES_APPLICATION,
        ...(c.allowedWebAuthnRpIds === null ? {} : { allowedWebAuthnRpIds: c.allowedWebAuthnRpIds }),
        ...(c.counterAbove === undefined ? {} : { counterAbove: c.counterAbove }),
      })
      expect([c.name, result]).toEqual([c.name, { status: 'invalid', reason: c.reason }])
    }
  })

  it('requires challenge === base64urlNoPad(data), refuses SHA-256(data), and allows browser trailing fields', async () => {
    const key = webAuthnKey('localhost')
    const msg = new TextEncoder().encode('webauthn challenge binding')
    const ns = 'xpscapes-release@1'
    const data = Buffer.concat([
      Buffer.from('SSHSIG'),
      sshStr(ns),
      sshStr(''),
      sshStr('sha512'),
      sshStr(createHash('sha512').update(msg).digest()),
    ])
    const rawChallenge = data.toString('base64url')
    const hashedChallenge = createHash('sha256').update(data).digest('base64url')
    const pol = {
      namespace: ns,
      key: readPublicKey(key.publicKey).blob,
      application: XPSCAPES_APPLICATION,
      allowedWebAuthnRpIds: ['localhost'],
    }

    // Raw SSHSIG data preamble challenge passes, including with Chrome-style trailing member
    const withBrowserExtra = key.sign(msg, ns, {
      origin: 'http://localhost:43123',
      clientDataJSON: `{"type":"webauthn.get","challenge":"${rawChallenge}","origin":"http://localhost:43123","crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template"}`,
    })
    expect(await verifySignature(withBrowserExtra, msg, pol)).toEqual({
      status: 'valid',
      type: WEBAUTHN_SK_P256,
      flags: 0x05,
      counter: 1,
    })

    // Hashed SHA-256(data) challenge MUST be refused (matches OpenSSH ssh-keygen -Y verify)
    const hashedSig = key.sign(msg, ns, { challenge: hashedChallenge })
    expect(await verifySignature(hashedSig, msg, pol)).toEqual({
      status: 'invalid',
      reason: 'The WebAuthn challenge does not match the signed data.',
    })
  })

  it.runIf(OPENSSH_BIN !== undefined)(
    'matches OpenSSH ssh-keygen -Y verify on every valid WebAuthn vector when OpenSSH is installed',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'xps-wa-verify-'))
      try {
        for (const v of waFile.vectors) {
          const blob = readPublicKey(v.publicKey).blob
          const [, curve, q, rpId] = fields(blob) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array]
          const skBlob = Buffer.concat([sshStr(SK_P256), sshStr(curve), sshStr(q), sshStr(rpId)])
          const outer = signatureBlob(v.signature)!
          const [, nsBytes, resBytes, hashBytes, innerSig] = fields(outer, 10) as [
            Uint8Array,
            Uint8Array,
            Uint8Array,
            Uint8Array,
            Uint8Array,
          ]
          const opensshSig = armorSignature(
            Buffer.concat([
              Buffer.from(outer.subarray(0, 10)),
              sshStr(skBlob),
              sshStr(nsBytes),
              sshStr(resBytes),
              sshStr(hashBytes),
              sshStr(innerSig),
            ]),
          )
          const allowedPath = join(dir, 'allowed')
          const sigPath = join(dir, 'sig')
          writeFileSync(allowedPath, `tester ${SK_P256} ${skBlob.toString('base64')}\n`, 'utf8')
          writeFileSync(sigPath, opensshSig, 'utf8')
          const out = execFileSync(
            OPENSSH_BIN!,
            ['-Y', 'verify', '-f', allowedPath, '-I', 'tester', '-n', v.namespace, '-s', sigPath],
            { input: Buffer.from(v.message, 'base64'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
          )
          expect(out, v.name).toContain(`Good "${v.namespace}" signature`)
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('still requires UP and UV on WebAuthn even if policy sets present: false and verified: false', async () => {
    const key = webAuthnKey('localhost')
    const msg = new TextEncoder().encode('flag enforcement check')
    for (const flags of [0x00, 0x01, 0x04]) {
      const sig = key.sign(msg, 'xpscapes-test@1', { flags })
      const res = await verifySignature(sig, msg, {
        namespace: 'xpscapes-test@1',
        key: readPublicKey(key.publicKey).blob,
        application: XPSCAPES_APPLICATION,
        present: false,
        verified: false,
        allowedWebAuthnRpIds: ['localhost'],
      })
      expect(res.status).toBe('invalid')
    }
  })

  it('canonicalSignature normalizes a high-S WebAuthn P-256 signature and CRLF armor into valid one-form', async () => {
    const key = webAuthnKey('localhost')
    const msg = new TextEncoder().encode('canonicalize high-S webauthn')
    const highS = key.sign(msg, 'xpscapes-test@1', { highS: true, origin: 'http://localhost:43123', counter: 9 })
    expect(signatureForm(highS)).toBe(false)
    expect(
      await verifySignature(highS, msg, {
        namespace: 'xpscapes-test@1',
        key: readPublicKey(key.publicKey).blob,
        application: XPSCAPES_APPLICATION,
        allowedWebAuthnRpIds: ['localhost'],
      }),
    ).toEqual({ status: 'invalid', reason: SIGNATURE_FORM_TEXT })

    const normalized = canonicalSignature(highS.replaceAll('\n', '\r\n').slice(0, -2))
    expect(signatureForm(normalized)).toBe(true)
    expect(
      await verifySignature(normalized, msg, {
        namespace: 'xpscapes-test@1',
        key: readPublicKey(key.publicKey).blob,
        application: XPSCAPES_APPLICATION,
        allowedWebAuthnRpIds: ['localhost'],
      }),
    ).toEqual({ status: 'valid', type: WEBAUTHN_SK_P256, flags: 0x05, counter: 9 })
  })
})

describe('providePqVerifiers lock-once and fallback semantics', () => {
  const v65 = pqFile.vectors.find((x) => x.name === 'xps-mldsa65-ed25519: release good')!
  const v65BadPq = pqFile.refusedSignatures.find((x) => x.name === 'mldsa65: damaged ML-DSA-65 half')!
  const v65BadEd = pqFile.refusedSignatures.find((x) => x.name === 'mldsa65: damaged Ed25519 half')!
  const vSlh = pqFile.vectors.find((x) => x.name === 'xps-slhdsa-shake-192s: release good')!
  const vSlhBad = pqFile.refusedSignatures.find((x) => x.name === 'slhdsa192s: damaged signature byte')!
  const vSlhWrongCtx = pqFile.refusedSignatures.find((x) => x.name.includes('wrong FIPS 205 context'))!

  beforeEach(() => {
    vi.resetModules()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('prefers native ML-DSA-65 and SLH-DSA-SHAKE-192s checks over provided fallbacks', async () => {
    const r = await loadReader({ native65: true, nativeSlh: true })
    const spy65 = vi.fn<PqVerifyCheck>(() => true)
    const spySlh = vi.fn<PqVerifyCheck>(() => true)
    r.providePqVerifiers({ mldsa65: spy65, slhdsa192: spySlh })

    expect(
      await r.verifySignature(v65.signature, fromBase64(v65.message), {
        namespace: v65.namespace,
        key: r.readPublicKey(v65.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'valid', type: XPS_MLDSA65_ED25519 })

    expect(
      await r.verifySignature(v65BadPq.signature, fromBase64(v65BadPq.message), {
        namespace: v65BadPq.namespace,
        key: r.readPublicKey(v65BadPq.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'invalid', reason: 'The post-quantum half of the signature does not match the message.' })

    expect(
      await r.verifySignature(vSlh.signature, fromBase64(vSlh.message), {
        namespace: vSlh.namespace,
        key: r.readPublicKey(vSlh.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'valid', type: XPS_SLHDSA_SHAKE_192S })

    expect(
      await r.verifySignature(vSlhBad.signature, fromBase64(vSlhBad.message), {
        namespace: vSlhBad.namespace,
        key: r.readPublicKey(vSlhBad.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'invalid', reason: 'The signature does not match the message.' })

    expect(spy65).not.toHaveBeenCalled()
    expect(spySlh).not.toHaveBeenCalled()
  })

  it('uses provided ML-DSA-65 fallback when native is unavailable and enforces strict booleans & exact inputs', async () => {
    const r = await loadReader({ native65: false })
    expect(await r.hasMlDsa65()).toBe(false)

    // Without fallback: unsupported on valid & bad PQ half, invalid on bad Ed25519 half
    const pol = {
      namespace: v65.namespace,
      key: r.readPublicKey(v65.publicKey).blob,
      application: r.XPSCAPES_APPLICATION,
    }
    expect(await r.verifySignature(v65.signature, fromBase64(v65.message), pol)).toEqual({
      status: 'unsupported',
      reason: 'This reader cannot check the post-quantum half yet.',
    })
    expect(await r.verifySignature(v65BadEd.signature, fromBase64(v65BadEd.message), pol)).toEqual({
      status: 'invalid',
      reason: 'The classical half of the signature does not match the message.',
    })
    // Locked now after first check!
    expect(() => r.providePqVerifiers({ mldsa65: () => true })).toThrow(
      'A check of ML-DSA-65 must be provided before the first check.',
    )

    // Fresh module with real WebCrypto verify wired as fallback
    vi.resetModules()
    vi.restoreAllMocks()
    const r2 = await loadReader({ native65: false })
    const calls: Parameters<PqVerifyCheck>[] = []
    r2.providePqVerifiers({
      mldsa65: async (pk, msg, sig, ctx) => {
        calls.push([pk.slice(), msg.slice(), sig.slice(), ctx.slice()])
        const key = await crypto.subtle.importKey(
          'raw-public' as 'raw',
          pk as Uint8Array<ArrayBuffer>,
          { name: 'ML-DSA-65' } as unknown as AlgorithmIdentifier,
          false,
          ['verify'],
        )
        return crypto.subtle.verify(
          { name: 'ML-DSA-65', context: ctx } as unknown as AlgorithmIdentifier,
          key,
          sig as Uint8Array<ArrayBuffer>,
          msg as Uint8Array<ArrayBuffer>,
        )
      },
    })
    const pol2 = {
      namespace: v65.namespace,
      key: r2.readPublicKey(v65.publicKey).blob,
      application: r2.XPSCAPES_APPLICATION,
    }
    expect(await r2.verifySignature(v65.signature, fromBase64(v65.message), pol2)).toEqual({
      status: 'valid',
      type: XPS_MLDSA65_ED25519,
    })
    expect(await r2.verifySignature(v65BadPq.signature, fromBase64(v65BadPq.message), pol2)).toEqual({
      status: 'invalid',
      reason: 'The post-quantum half of the signature does not match the message.',
    })
    // Bad Ed25519 half must NOT invoke fallback
    expect(await r2.verifySignature(v65BadEd.signature, fromBase64(v65BadEd.message), pol2)).toEqual({
      status: 'invalid',
      reason: 'The classical half of the signature does not match the message.',
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]![0].length).toBe(1952)
    expect(calls[0]![1].length).toBe(127)
    expect(calls[0]![2].length).toBe(3309)
    expect(new TextDecoder().decode(calls[0]![3])).toBe('COMPSIG-MLDSA65-Ed25519-SHA512')

    // Non-boolean / throw -> unsupported
    for (const badFn of [
      () => 1 as unknown as boolean,
      () => 'true' as unknown as boolean,
      () => {
        throw new Error('boom')
      },
      () => Promise.reject(new Error('boom')),
    ]) {
      vi.resetModules()
      vi.restoreAllMocks()
      const rx = await loadReader({ native65: false })
      rx.providePqVerifiers({ mldsa65: badFn })
      expect(
        await rx.verifySignature(v65.signature, fromBase64(v65.message), {
          namespace: v65.namespace,
          key: rx.readPublicKey(v65.publicKey).blob,
          application: rx.XPSCAPES_APPLICATION,
        }),
      ).toEqual({ status: 'unsupported', reason: 'This reader cannot check the post-quantum half yet.' })
    }
  })

  it('uses provided SLH-DSA-SHAKE-192s fallback when native is unavailable and enforces lock-once & exact inputs', async () => {
    const nodeCrypto = process.getBuiltinModule('node:crypto') as typeof import('node:crypto')
    const spkiPrefix = Buffer.from('3040300b060960864801650304031c033100', 'hex')

    const r = await loadReader({ nativeSlh: false })
    expect(await r.hasSlhDsa192()).toBe(false)
    const pol = {
      namespace: vSlh.namespace,
      key: r.readPublicKey(vSlh.publicKey).blob,
      application: r.XPSCAPES_APPLICATION,
    }
    // Start check: lock must engage synchronously BEFORE first await!
    const started = r.verifySignature(vSlh.signature, fromBase64(vSlh.message), pol)
    expect(() => r.providePqVerifiers({ slhdsa192: () => true })).toThrow(
      'A check of SLH-DSA-SHAKE-192s must be provided before the first check.',
    )
    expect(await started).toEqual({
      status: 'unsupported',
      reason: 'This reader cannot check the post-quantum signature yet.',
    })

    // Fresh module with real SLH-DSA verify wired via providePqVerifiers
    vi.resetModules()
    vi.restoreAllMocks()
    const r2 = await loadReader({ nativeSlh: false })
    const calls: Parameters<PqVerifyCheck>[] = []
    r2.providePqVerifiers({
      slhdsa192: (pk, msg, sig, ctx) => {
        calls.push([pk.slice(), msg.slice(), sig.slice(), ctx.slice()])
        const key = nodeCrypto.createPublicKey({
          key: Buffer.concat([spkiPrefix, Buffer.from(pk)]),
          format: 'der',
          type: 'spki',
        })
        return nodeCrypto.verify(null, msg, { key, context: ctx } as unknown as import('node:crypto').KeyObject, sig)
      },
    })
    expect(() => r2.providePqVerifiers({ slhdsa192: () => false })).toThrow(
      'A check of SLH-DSA-SHAKE-192s was provided already.',
    )
    const pol2 = {
      namespace: vSlh.namespace,
      key: r2.readPublicKey(vSlh.publicKey).blob,
      application: r2.XPSCAPES_APPLICATION,
    }
    expect(await r2.verifySignature(vSlh.signature, fromBase64(vSlh.message), pol2)).toEqual({
      status: 'valid',
      type: XPS_SLHDSA_SHAKE_192S,
    })
    expect(await r2.verifySignature(vSlhBad.signature, fromBase64(vSlhBad.message), pol2)).toEqual({
      status: 'invalid',
      reason: 'The signature does not match the message.',
    })
    expect(await r2.verifySignature(vSlhWrongCtx.signature, fromBase64(vSlhWrongCtx.message), pol2)).toEqual({
      status: 'invalid',
      reason: 'The signature does not match the message.',
    })
    expect(calls).toHaveLength(3)
    expect(calls[0]![0].length).toBe(48)
    expect(calls[0]![2].length).toBe(16224)
    expect(new TextDecoder().decode(calls[0]![3])).toBe('xps-slhdsa-shake-192s')
  })

  it('validates providePqVerifiers atomically and keeps per-slot locks independent', async () => {
    const r = await loadReader({ native65: false, nativeSlh: false })
    for (const bad of [null, undefined, [], 'fn', 42, {}, { mldsa65: undefined }, { unknown: () => true }]) {
      expect(() => r.providePqVerifiers(bad as unknown as Parameters<typeof r.providePqVerifiers>[0])).toThrow(
        TypeError,
      )
    }
    // Atomicity: bad second slot must NOT register the valid first slot
    expect(() => r.providePqVerifiers({ mldsa65: () => true, slhdsa192: 'bad' as unknown as PqVerifyCheck })).toThrow(
      TypeError,
    )
    // mldsa65 is still free to register
    r.provideMldsa44(() => true)
    expect(() => r.providePqVerifiers({ mldsa44: () => false })).toThrow('A check of ML-DSA-44 was provided already.')
    // Atomicity on already-provided slot: mldsa65 must remain unregistered if mldsa44 fails
    expect(() => r.providePqVerifiers({ mldsa65: () => true, mldsa44: () => true })).toThrow(
      'A check of ML-DSA-44 was provided already.',
    )
    // A non-form signature must NOT lock mldsa65 or slhdsa192
    expect(
      await r.verifySignature(v65.signature.replace('\n', '\r\n'), fromBase64(v65.message), {
        namespace: v65.namespace,
        key: r.readPublicKey(v65.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'invalid', reason: SIGNATURE_FORM_TEXT })
    r.providePqVerifiers({ mldsa65: () => true, slhdsa192: () => true })
    expect(
      await r.verifySignature(v65.signature, fromBase64(v65.message), {
        namespace: v65.namespace,
        key: r.readPublicKey(v65.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'valid', type: XPS_MLDSA65_ED25519 })
    expect(
      await r.verifySignature(vSlh.signature, fromBase64(vSlh.message), {
        namespace: vSlh.namespace,
        key: r.readPublicKey(vSlh.publicKey).blob,
        application: r.XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'valid', type: XPS_SLHDSA_SHAKE_192S })
  })
})

describe('live test helpers and Key Log v1 / Policy v1 security isolation', () => {
  it('signs and verifies fresh keys for all three new suites', async () => {
    const msg = new TextEncoder().encode('fresh key round-trip')
    const ns = 'xpscapes-release@1'

    const k65 = (await hybrid65Key())!
    expect(k65).toBeDefined()
    const s65 = await k65.sign(msg, ns)
    expect(signatureForm(s65)).toBe(true)
    expect(
      await verifySignature(s65, msg, {
        namespace: ns,
        key: readPublicKey(k65.publicKey).blob,
        application: XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'valid', type: XPS_MLDSA65_ED25519 })

    const kSlh = slhDsa192Key()!
    expect(kSlh).toBeDefined()
    const sSlh = kSlh.sign(msg, ns)
    expect(signatureForm(sSlh)).toBe(true)
    expect(
      await verifySignature(sSlh, msg, {
        namespace: ns,
        key: readPublicKey(kSlh.publicKey).blob,
        application: XPSCAPES_APPLICATION,
      }),
    ).toEqual({ status: 'valid', type: XPS_SLHDSA_SHAKE_192S })

    const kWa = webAuthnKey('vault.example.com')
    const sWa = kWa.sign(msg, ns, { origin: 'https://vault.example.com', counter: 5 })
    expect(signatureForm(sWa)).toBe(true)
    expect(
      await verifySignature(sWa, msg, {
        namespace: ns,
        key: readPublicKey(kWa.publicKey).blob,
        application: XPSCAPES_APPLICATION,
        allowedWebAuthnRpIds: ['vault.example.com'],
      }),
    ).toEqual({ status: 'valid', type: WEBAUTHN_SK_P256, flags: 0x05, counter: 5 })
  })

  it('keeps KEY_TYPES unchanged and rejects all three new suites in Key Log v1 and OwnerPolicy v1', async () => {
    expect(KEY_TYPES).toEqual([ED25519, SK_ED25519, SK_P256, MLDSA44_ED25519])
    expect(ALL_KEY_TYPES).toEqual([
      ED25519,
      SK_ED25519,
      SK_P256,
      MLDSA44_ED25519,
      XPS_MLDSA65_ED25519,
      XPS_SLHDSA_SHAKE_192S,
      WEBAUTHN_SK_P256,
    ])

    const owner = 'keylog1:' + 'a'.repeat(64)
    for (const suite of [XPS_MLDSA65_ED25519, XPS_SLHDSA_SHAKE_192S, WEBAUTHN_SK_P256]) {
      expect(policyProblem({ owners: [owner], threshold: 1, requiredSuites: [suite] })).toBeDefined()
    }

    const ed = testKey()
    const nextKey = testKey('sk-ed25519')
    const k65 = (await hybrid65Key())!
    const kSlh = slhDsa192Key()!
    const kWa = webAuthnKey('localhost')

    // 1) Refused in entry.suites (step 8)
    for (const [suite, key] of [
      [XPS_MLDSA65_ED25519, k65.publicKey],
      [XPS_SLHDSA_SHAKE_192S, kSlh.publicKey],
      [WEBAUTHN_SK_P256, kWa.publicKey],
    ] as const) {
      const entry: Entry = {
        v: 1,
        kind: 'inception',
        seq: 0,
        previous: null,
        devices: [key],
        next: [await commitment(nextKey.publicKey)],
        reveal: null,
        retain: [],
        suites: [suite],
      }
      const bytes = encodeEntry(entry)
      const res = await verifyLog([{ bytes, signatures: ['placeholder'] }])
      expect(res).toEqual({ status: 'invalid', at: 0, reason: `The suite ${suite} is not known.` })
    }

    // 2) Refused in entry.devices even when suites is ['ssh-ed25519'] and all signatures are valid!
    for (const extra of [
      { publicKey: k65.publicKey, sign: (b: Uint8Array) => k65.sign(b, KEYLOG_NAMESPACE) },
      { publicKey: kSlh.publicKey, sign: async (b: Uint8Array) => kSlh.sign(b, KEYLOG_NAMESPACE) },
      { publicKey: kWa.publicKey, sign: async (b: Uint8Array) => kWa.sign(b, KEYLOG_NAMESPACE) },
    ]) {
      const entry: Entry = {
        v: 1,
        kind: 'inception',
        seq: 0,
        previous: null,
        devices: [ed.publicKey, extra.publicKey],
        next: [await commitment(nextKey.publicKey)],
        reveal: null,
        retain: [],
        suites: [ED25519],
      }
      const bytes = encodeEntry(entry)
      const signatures = [ed.sign(bytes, KEYLOG_NAMESPACE), await extra.sign(bytes)]
      const res = await verifyLog([{ bytes, signatures }])
      expect(res).toEqual({ status: 'invalid', at: 0, reason: 'A signature of the entry is missing or bad.' })
    }

    // 3) Refused as rotation reveal key even when committed and validly signed!
    for (const extra of [
      { publicKey: k65.publicKey, sign: (b: Uint8Array) => k65.sign(b, KEYLOG_NAMESPACE) },
      { publicKey: kSlh.publicKey, sign: async (b: Uint8Array) => kSlh.sign(b, KEYLOG_NAMESPACE) },
      { publicKey: kWa.publicKey, sign: async (b: Uint8Array) => kWa.sign(b, KEYLOG_NAMESPACE) },
    ]) {
      const first = await inception([ed], [{ publicKey: extra.publicKey, sign: () => '' }])
      const firstRes = await verifyLog([first])
      expect(firstRes.status).toBe('valid')
      if (firstRes.status !== 'valid') throw new Error('expected valid inception')
      const rotEntry: Entry = {
        v: 1,
        kind: 'rotation',
        seq: 1,
        previous: firstRes.state.head,
        devices: [ed.publicKey],
        next: [await commitment(nextKey.publicKey)],
        reveal: extra.publicKey,
        retain: [],
        suites: [ED25519],
      }
      const rotBytes = encodeEntry(rotEntry)
      const rotSig = await extra.sign(rotBytes)
      const res = await verifyLog([first, { bytes: rotBytes, signatures: [rotSig] }])
      expect(res).toEqual({ status: 'invalid', at: 1, reason: 'A signature of the entry is missing or bad.' })
    }
  })
})
