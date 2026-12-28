import { describe, expect, it } from 'vitest'
import {
  GUARDIAN_RECOVERY_NAMESPACE,
  KEYLOG_NAMESPACE,
  KEYLOG_VERSION,
  encodeEntry,
  localGuardianReader,
  verifyLog,
  type Entry,
  type LogState,
  type Signed,
  type VerifyLogOptions,
} from './keylog.ts'
import { WEBAUTHN_SK_P256, XPSCAPES_APPLICATION, readPublicKey, signatureForm, verifySignature } from './sshsig.ts'
import { inception, testKey } from './testing.ts'
import {
  derEcdsaToRawRS,
  encodeWebAuthnPublicKey,
  encodeWebAuthnSignature,
  sshsigPreimage,
  toBase64Url,
} from './webauthn.ts'
import { recordId } from '../../release/_domain/record.ts'
import { compareUtf8 } from '../../canonical/_domain/canonical.ts'

const text = new TextEncoder()

function encodeDerInt(slice: Uint8Array): Uint8Array {
  let start = 0
  while (start < slice.length - 1 && slice[start] === 0) start++
  const body = slice.subarray(start)
  const padded = body[0]! & 0x80 ? Uint8Array.from([0x00, ...body]) : body
  return Uint8Array.from([0x02, padded.length, ...padded])
}

/** Encodes a raw 64-byte IEEE P1363 ECDSA (r || s) signature into canonical ASN.1 DER (WebAuthn format). */
function rawP1363ToDer(p1363: Uint8Array): Uint8Array {
  const rDer = encodeDerInt(p1363.subarray(0, 32))
  const sDer = encodeDerInt(p1363.subarray(32, 64))
  return Uint8Array.from([0x30, rDer.length + sDer.length, ...rDer, ...sDer])
}

/** Generates a real WebCrypto P-256 keypair and signs WebAuthn assertions end-to-end. */
async function createWebCryptoPasskey(rpId = 'localhost', origin = 'http://localhost:4191') {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
  const publicKeyLine = encodeWebAuthnPublicKey(rawPub, rpId)

  async function signMessage(
    message: Uint8Array,
    namespace: string,
    opts: { flags?: number; counter?: number; extensions?: Uint8Array; overrideOrigin?: string } = {},
  ): Promise<string> {
    const preimage = await sshsigPreimage(message, namespace)
    const challenge = toBase64Url(preimage)
    const useOrigin = opts.overrideOrigin ?? origin
    const clientDataJSON = text.encode(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin: useOrigin,
        crossOrigin: false,
      }),
    )
    const extensions = opts.extensions ?? new Uint8Array(0)
    const flags = opts.flags ?? (extensions.length > 0 ? 0x85 : 0x05)
    const counter = opts.counter ?? 1
    const rpIdHash = new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(rpId)))
    const counterBytes = new Uint8Array(4)
    new DataView(counterBytes.buffer).setUint32(0, counter)
    const authenticatorData = new Uint8Array(32 + 1 + 4 + extensions.length)
    authenticatorData.set(rpIdHash, 0)
    authenticatorData[32] = flags
    authenticatorData.set(counterBytes, 33)
    authenticatorData.set(extensions, 37)

    const clientDataHash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataJSON))
    const signedPayload = new Uint8Array(authenticatorData.length + clientDataHash.length)
    signedPayload.set(authenticatorData, 0)
    signedPayload.set(clientDataHash, authenticatorData.length)

    const p1363 = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, signedPayload),
    )
    const signatureDer = rawP1363ToDer(p1363)

    return encodeWebAuthnSignature({
      publicKeyLine,
      namespace,
      authenticatorData,
      clientDataJSON,
      signatureDer,
      origin: useOrigin,
    })
  }

  return { rawPub, publicKeyLine, signMessage }
}

describe('pure WebAuthn SSHSIG helpers (webauthn.ts)', () => {
  it('encodes a real WebCrypto P-256 public key and validates round-trip with readPublicKey', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))
    const line = encodeWebAuthnPublicKey(rawPub, 'localhost')
    expect(line.startsWith(`${WEBAUTHN_SK_P256} `)).toBe(true)
    const parsed = readPublicKey(line)
    expect(parsed.type).toBe(WEBAUTHN_SK_P256)

    // Rejects wrong length, non-0x04 prefix, off-curve point, and invalid RP ID
    expect(() => encodeWebAuthnPublicKey(rawPub.subarray(0, 64), 'localhost')).toThrow(/uncompressed/)
    const badPrefix = rawPub.slice()
    badPrefix[0] = 0x02
    expect(() => encodeWebAuthnPublicKey(badPrefix, 'localhost')).toThrow(/uncompressed/)
    const offCurve = rawPub.slice()
    offCurve[64] = (offCurve[64] ?? 0) ^ 0x01
    expect(() => encodeWebAuthnPublicKey(offCurve, 'localhost')).toThrow(/not on the curve/)
    expect(() => encodeWebAuthnPublicKey(rawPub, '')).toThrow(/RP ID/)
    expect(() => encodeWebAuthnPublicKey(rawPub, 'https://localhost')).toThrow(/RP ID/)
    expect(() => encodeWebAuthnPublicKey(rawPub, '127.0.0.1')).toThrow(/RP ID/)
  })

  it('strictly parses ASN.1 DER ECDSA signatures and rejects malformed DER', () => {
    const p1363 = new Uint8Array(64)
    p1363[0] = 0x80 // high bit set -> needs DER 0x00 sign pad
    p1363[31] = 0x05
    p1363[32] = 0x00 // leading zero -> shorter minimal unsigned s
    p1363[33] = 0x7f
    p1363[63] = 0x09
    const der = rawP1363ToDer(p1363)
    const { r, s } = derEcdsaToRawRS(der)
    expect(r.length).toBe(32)
    expect(r[0]).toBe(0x80)
    expect(r[31]).toBe(0x05)
    expect(s.length).toBe(31)
    expect(s[0]).toBe(0x7f)
    expect(s[30]).toBe(0x09)

    // Trailing byte rejected
    expect(() => derEcdsaToRawRS(Uint8Array.from([...der, 0x00]))).toThrow(/trailing/)
    // Negative integer rejected
    expect(() => derEcdsaToRawRS(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01))).toThrow(/positive/)
    // Zero integer rejected
    expect(() => derEcdsaToRawRS(Uint8Array.of(0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01))).toThrow(/minimal/)
    // Non-minimal leading zero rejected
    expect(() => derEcdsaToRawRS(Uint8Array.of(0x30, 0x07, 0x02, 0x02, 0x00, 0x7f, 0x02, 0x01, 0x01))).toThrow(
      /minimal/,
    )
    // Truncated rejected
    expect(() => derEcdsaToRawRS(der.subarray(0, der.length - 1))).toThrow()
  })

  it('round-trips WebCrypto ECDSA -> DER -> encodeWebAuthnSignature -> verifySignature with low-s one-form', async () => {
    const passkey = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const message = text.encode('hello webauthn sshsig')
    const sig = await passkey.signMessage(message, KEYLOG_NAMESPACE, { counter: 7 })

    expect(signatureForm(sig)).toBe(true)
    const keyBlob = readPublicKey(passkey.publicKeyLine).blob
    const ok = await verifySignature(sig, message, {
      namespace: KEYLOG_NAMESPACE,
      key: keyBlob,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
      allowedWebAuthnRpIds: ['localhost'],
    })
    expect(ok).toEqual({ status: 'valid', type: WEBAUTHN_SK_P256, flags: 0x05, counter: 7 })

    // Fails closed when allowedWebAuthnRpIds is omitted
    const denied = await verifySignature(sig, message, {
      namespace: KEYLOG_NAMESPACE,
      key: keyBlob,
      application: XPSCAPES_APPLICATION,
      present: true,
      verified: true,
    })
    expect(denied.status).toBe('invalid')

    // Also works with CBOR extensions + ED flag (0x85)
    const sigWithExt = await passkey.signMessage(message, KEYLOG_NAMESPACE, {
      counter: 8,
      extensions: Uint8Array.of(0xa1, 0x63, 0x66, 0x6f, 0x6f, 0xf5), // {"foo": true}
    })
    const okExt = await verifySignature(sigWithExt, message, {
      namespace: KEYLOG_NAMESPACE,
      key: keyBlob,
      application: XPSCAPES_APPLICATION,
      allowedWebAuthnRpIds: ['localhost'],
    })
    expect(okExt).toEqual({ status: 'valid', type: WEBAUTHN_SK_P256, flags: 0x85, counter: 8 })
  })

  it('rejects bad authenticatorData flags (AT set, ED mismatch, UP/UV missing) in encodeWebAuthnSignature', async () => {
    const passkey = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const msg = text.encode('flag check')
    await expect(passkey.signMessage(msg, KEYLOG_NAMESPACE, { flags: 0x45 })).rejects.toThrow(/AT flag/)
    await expect(passkey.signMessage(msg, KEYLOG_NAMESPACE, { flags: 0x85 })).rejects.toThrow(/ED flag/)
    await expect(
      passkey.signMessage(msg, KEYLOG_NAMESPACE, { flags: 0x05, extensions: Uint8Array.of(0xa0) }),
    ).rejects.toThrow(/ED flag/)
    await expect(passkey.signMessage(msg, KEYLOG_NAMESPACE, { flags: 0x01 })).rejects.toThrow(/UV/)
    await expect(passkey.signMessage(msg, KEYLOG_NAMESPACE, { flags: 0x04 })).rejects.toThrow(/UP/)
  })

  it('rejects origins that do not match the key RP ID inside encodeWebAuthnSignature', async () => {
    const passkey = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const msg = text.encode('origin check')
    await expect(
      passkey.signMessage(msg, KEYLOG_NAMESPACE, { overrideOrigin: 'https://evil.example.com' }),
    ).rejects.toThrow(/does not match the RP ID/)
    await expect(
      passkey.signMessage(msg, KEYLOG_NAMESPACE, { overrideOrigin: 'http://sub.localhost:4191' }),
    ).rejects.toThrow(/does not match the RP ID/)
    await expect(
      passkey.signMessage(msg, KEYLOG_NAMESPACE, { overrideOrigin: 'http://localhost:4191/' }),
    ).rejects.toThrow(/does not match the RP ID/)

    const prodKey = await createWebCryptoPasskey('vault.example.com', 'https://vault.example.com')
    await expect(
      prodKey.signMessage(msg, KEYLOG_NAMESPACE, { overrideOrigin: 'http://vault.example.com' }),
    ).rejects.toThrow(/does not match the RP ID/)
  })

  it('blocks smuggling guardianLogs through localGuardianReader options', async () => {
    const g1Key = testKey('sk-ed25519')
    const g2Key = testKey('sk-ed25519')
    const g1Entry = await inception([g1Key], [testKey()], ['sk-ssh-ed25519@openssh.com'])
    const g2Entry = await inception([g2Key], [testKey()], ['sk-ssh-ed25519@openssh.com'])
    const g1Res = await verifyLog([g1Entry])
    const g2Res = await verifyLog([g2Entry])
    if (g1Res.status !== 'valid' || g2Res.status !== 'valid') throw new Error('setup failed')

    const members = [g1Res.state.person, g2Res.state.person].toSorted(compareUtf8)
    const p1 = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const p2 = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const e0Bytes = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [p1.publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardians: { threshold: 2, members },
    })
    const personId = await recordId('keylog1', e0Bytes)
    const e0: Signed = { bytes: e0Bytes, signatures: [await p1.signMessage(e0Bytes, KEYLOG_NAMESPACE)] }

    const approvers = [
      { person: g1Res.state.person, state: g1Res.state, key: g1Key },
      { person: g2Res.state.person, state: g2Res.state, key: g2Key },
    ].toSorted((a, b) => compareUtf8(a.person, b.person))
    const e1Bytes = encodeEntry({
      v: KEYLOG_VERSION,
      kind: 'guardian-rotation',
      seq: 1,
      previous: personId,
      devices: [p2.publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardians: { threshold: 2, members },
      guardianSigners: approvers.map((g) => ({ person: g.person, keylog: g.state.head })),
    })
    const e1: Signed = {
      bytes: e1Bytes,
      signatures: [
        await p2.signMessage(e1Bytes, KEYLOG_NAMESPACE),
        ...approvers.map((g) => g.key.sign(e1Bytes, GUARDIAN_RECOVERY_NAMESPACE)),
      ],
    }

    const smuggled = new Map<string, LogState>(approvers.map((g) => [g.person, g.state]))
    const reader = localGuardianReader(() => undefined, {
      allowedWebAuthnRpIds: ['localhost'],
      guardianLogs: smuggled,
    } as unknown as Omit<VerifyLogOptions, 'guardianLogs'>)
    const result = await reader([e0, e1])
    expect(result.status).toBe('cannot-verify')
    if (result.status === 'cannot-verify') {
      expect(result.missingGuardians).toEqual(approvers.map((g) => g.person))
    }
  })

  it('verifies a full v: 2 WebAuthn inception + 2-of-3 guardian recovery in verifyLog', async () => {
    // 3 trusted friend guardians (hardware keys)
    const guardians: { person: string; state: LogState; key: ReturnType<typeof testKey> }[] = []
    for (let i = 0; i < 3; i++) {
      const gKey = testKey('sk-ed25519')
      const gEntry = await inception([gKey], [testKey()], ['sk-ssh-ed25519@openssh.com'])
      const gRes = await verifyLog([gEntry])
      expect(gRes.status).toBe('valid')
      if (gRes.status !== 'valid') throw new Error('guardian setup failed')
      guardians.push({ person: gRes.state.person, state: gRes.state, key: gKey })
    }
    const members = guardians.map((g) => g.person).toSorted(compareUtf8)

    // 1. User creates WebAuthn passkey inception (next: [], guardians: 2-of-3)
    const passkey1 = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const inceptionObj: Entry = {
      v: KEYLOG_VERSION,
      kind: 'inception',
      seq: 0,
      previous: null,
      devices: [passkey1.publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardians: { threshold: 2, members },
    }
    const inceptionBytes = encodeEntry(inceptionObj)
    const inceptionSig = await passkey1.signMessage(inceptionBytes, KEYLOG_NAMESPACE, { counter: 1 })
    const entry0: Signed = { bytes: inceptionBytes, signatures: [inceptionSig] }
    const personId = await recordId('keylog1', inceptionBytes)

    // 2. User loses passkey1 and recovers with passkey2 approved by 2 guardians
    const passkey2 = await createWebCryptoPasskey('localhost', 'http://localhost:4191')
    const approvers = [guardians[0]!, guardians[2]!].toSorted((a, b) => compareUtf8(a.person, b.person))
    const recoveryObj: Entry = {
      v: KEYLOG_VERSION,
      kind: 'guardian-rotation',
      seq: 1,
      previous: personId,
      devices: [passkey2.publicKeyLine],
      next: [],
      retain: [],
      suites: [WEBAUTHN_SK_P256],
      guardians: { threshold: 2, members },
      guardianSigners: approvers.map((g) => ({ person: g.person, keylog: g.state.head })),
    }
    const recoveryBytes = encodeEntry(recoveryObj)
    const passkey2Sig = await passkey2.signMessage(recoveryBytes, KEYLOG_NAMESPACE, { counter: 1 })
    const guardianSigs = approvers.map((g) => g.key.sign(recoveryBytes, GUARDIAN_RECOVERY_NAMESPACE))
    const entry1: Signed = { bytes: recoveryBytes, signatures: [passkey2Sig, ...guardianSigs] }

    const guardianLogs = new Map<string, LogState>(approvers.map((g) => [g.person, g.state]))
    const verified = await verifyLog([entry0, entry1], {
      allowedWebAuthnRpIds: ['localhost'],
      guardianLogs,
    })
    expect(verified.status).toBe('valid')
    if (verified.status === 'valid') {
      expect(verified.state.person).toBe(personId)
      expect(verified.state.entries).toHaveLength(2)
      expect(verified.state.entries[1]!.entry.devices).toEqual([passkey2.publicKeyLine])
      expect(verified.state.everHadGuardians).toBe(true)
    }
  })
})
