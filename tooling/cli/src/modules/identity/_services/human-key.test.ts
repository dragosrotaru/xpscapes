import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  SUITE_ED25519,
  SUITE_SK_P256,
  SUITE_WEBAUTHN_SK_P256,
  XPSCAPES_APPLICATION,
  type Entry,
} from '../../../deps.ts'
import { testKey, webAuthnKey } from '../../../deps.testing.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import type { Identity } from '../_repo/home.ts'
import { humanKey } from './human-key.ts'

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (value: Buffer | string) => Buffer.concat([u32(Buffer.from(value).length), Buffer.from(value)])

function skP256Line(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')])
  const blob = Buffer.concat([str(SUITE_SK_P256), str('nistp256'), str(point), str(XPSCAPES_APPLICATION)])
  return `${SUITE_SK_P256} ${blob.toString('base64')}`
}

function unknownSkLine(): string {
  const type = 'sk-unknown@example.com'
  const blob = Buffer.concat([str(type), str(Buffer.alloc(32, 5)), str(XPSCAPES_APPLICATION)])
  return `${type} ${blob.toString('base64')}`
}

function makeSyntheticIdentity(devices: string[], paths: { primary: string; backup?: string }): Identity {
  const person = 'keylog1:' + 'a'.repeat(64)
  const entry: Entry = {
    v: 1,
    kind: 'inception',
    seq: 0,
    previous: null,
    devices,
    next: ['sha384:' + 'b'.repeat(96)],
    reveal: null,
    retain: [],
    suites: [...new Set(devices.map((line) => line.slice(0, line.indexOf(' '))))],
  }
  return {
    config: {
      person,
      label: 'Test',
      primaryKeyPath: paths.primary,
      ...(paths.backup ? { backupKeyPath: paths.backup } : {}),
      nodes: [],
    },
    log: [],
    state: {
      person,
      head: person,
      entries: [{ id: person, entry }],
    },
  }
}

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

describe('humanKey custody selection', () => {
  it('returns the FIDO2 hardware key when the head includes a valid FIDO2 Ed25519 or P-256 device', () => {
    const soft = t.software('soft')
    const hwEd = t.hardware('hw-ed')
    const idEd = makeSyntheticIdentity([soft.line, hwEd.line], { primary: soft.path, backup: hwEd.path })
    expect(humanKey(idEd).path).toBe(hwEd.path)
    expect(humanKey(idEd).hardware).toBe(true)

    const p256Path = join(t.dir, 'keys', 'hw-p256')
    const p256Pub = skP256Line()
    writeFileSync(p256Path + '.pub', p256Pub + ' test\n')
    const idP256 = makeSyntheticIdentity([soft.line, p256Pub], { primary: soft.path, backup: p256Path })
    expect(humanKey(idP256).path).toBe(p256Path)
    expect(humanKey(idP256).hardware).toBe(true)
  })

  it('refuses to fall back to a software key when the head includes a valid FIDO2 hardware device', () => {
    const soft = t.software('soft')
    const remoteHw = testKey('sk-ed25519').publicKey
    const id = makeSyntheticIdentity([soft.line, remoteHw], { primary: soft.path })
    expect(() => humanKey(id)).toThrow('This act needs your hardware key')

    const idP256 = makeSyntheticIdentity([soft.line, skP256Line()], { primary: soft.path })
    expect(() => humanKey(idP256)).toThrow('This act needs your hardware key')
  })

  it('never treats a WebAuthn passkey or an unknown sk-* line as a hardware device', () => {
    const soft = t.software('soft')
    const passkey = webAuthnKey('example.com').publicKey
    expect(passkey.startsWith(SUITE_WEBAUTHN_SK_P256 + ' ')).toBe(true)

    const withPasskey = makeSyntheticIdentity([passkey, soft.line], { primary: soft.path })
    expect(humanKey(withPasskey)).toMatchObject({ path: soft.path, type: SUITE_ED25519, hardware: false })

    const withUnknownSk = makeSyntheticIdentity([unknownSkLine(), soft.line], { primary: soft.path })
    expect(humanKey(withUnknownSk)).toMatchObject({ path: soft.path, type: SUITE_ED25519, hardware: false })
  })
})
