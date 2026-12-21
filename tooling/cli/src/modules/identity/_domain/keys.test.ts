import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  SUITE_ED25519,
  SUITE_MLDSA44_ED25519,
  SUITE_SK_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
  XPSCAPES_APPLICATION,
} from '../../../deps.ts'
import { hybrid65Key, hybridKey, slhDsa192Key, testKey, webAuthnKey } from '../../../deps.testing.ts'
import { readKeyLine } from './keys.ts'

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (value: Buffer | string) => Buffer.concat([u32(Buffer.from(value).length), Buffer.from(value)])

function skP256Line(application: string): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')])
  const blob = Buffer.concat([str(SUITE_SK_P256), str('nistp256'), str(point), str(application)])
  return `${SUITE_SK_P256} ${blob.toString('base64')}`
}

function unknownSkLine(type: string, application: string): string {
  const blob = Buffer.concat([str(type), str(Buffer.alloc(32, 9)), str(application)])
  return `${type} ${blob.toString('base64')}`
}

describe('readKeyLine suite registry handling', () => {
  it('accepts valid FIDO2 hardware keys (Ed25519 and P-256) with ssh:xpscapes as hardware', () => {
    const skEd = testKey('sk-ed25519').publicKey
    expect(readKeyLine(`${skEd} yubikey`, 'primary')).toEqual({
      line: skEd,
      type: SUITE_SK_ED25519,
      hardware: true,
      application: XPSCAPES_APPLICATION,
    })

    const skP256 = skP256Line(XPSCAPES_APPLICATION)
    expect(readKeyLine(`${skP256} backup`, 'backup')).toEqual({
      line: skP256,
      type: SUITE_SK_P256,
      hardware: true,
      application: XPSCAPES_APPLICATION,
    })
  })

  it('refuses a valid FIDO2 P-256 hardware key with the wrong application', () => {
    expect(() => readKeyLine(skP256Line('ssh:other'), 'backup')).toThrow(`application=${XPSCAPES_APPLICATION}`)
  })

  it('reads software Ed25519 and active hybrid ML-DSA-44 keys as non-hardware with no application', async () => {
    const ed = testKey('ed25519').publicKey
    expect(readKeyLine(ed, 'soft')).toEqual({
      line: ed,
      type: SUITE_ED25519,
      hardware: false,
    })

    const pq = await hybridKey()
    if (pq) {
      expect(readKeyLine(pq.publicKey, 'pq')).toEqual({
        line: pq.publicKey,
        type: SUITE_MLDSA44_ED25519,
        hardware: false,
      })
    }
  })

  it('refuses a WebAuthn passkey and an unknown sk-* prefix, never treating either as a hardware key', () => {
    const passkey = webAuthnKey('example.com').publicKey
    expect(() => readKeyLine(passkey, 'passkey')).toThrow(`key type ${SUITE_WEBAUTHN_SK_P256}`)

    const unknownSk = unknownSkLine('sk-unknown@example.com', XPSCAPES_APPLICATION)
    expect(() => readKeyLine(unknownSk, 'unknown')).toThrow('key type sk-unknown@example.com')
  })

  it('keeps Key Log v1 isolation by refusing reserved post-quantum suites', async () => {
    const mldsa65 = await hybrid65Key()
    if (mldsa65) {
      expect(() => readKeyLine(mldsa65.publicKey, 'pq65')).toThrow(`key type ${SUITE_XPS_MLDSA65_ED25519}`)
    }

    const slh = slhDsa192Key()
    if (slh) {
      expect(() => readKeyLine(slh.publicKey, 'slh')).toThrow(`key type ${SUITE_XPS_SLHDSA_SHAKE_192S}`)
    }
  })
})
