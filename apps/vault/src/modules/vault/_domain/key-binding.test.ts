import { describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import type { LogState } from '@xpscapes/protocol/keylog'
import { SUITE_SK_ED25519 } from '@xpscapes/protocol/suites'
import { webAuthnKey } from '@xpscapes/protocol/testing'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SerializedVaultPublicKey } from '../_repo/vault-repo.ts'
import { deriveVaultPublicKeyId, encodeVaultKeyBindingRecord, verifyVaultKeyBinding } from './key-binding.ts'

function makePublicKey(): SerializedVaultPublicKey {
  const x25519 = generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' })
  const base: SerializedVaultPublicKey = {
    id: '',
    suite: 'hybrid-mlkem1024-x25519@1',
    x25519SpkiBase64: x25519.toString('base64'),
    mlkemSpkiBase64: Buffer.alloc(32, 7).toString('base64'),
  }
  return { ...base, id: deriveVaultPublicKeyId(base) }
}

const HEAD = 'keylog1:' + 'a'.repeat(64)

function syntheticKeyLine(suite: string): string {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(suite.length)
  return `${suite} ${Buffer.concat([len, Buffer.from(suite)]).toString('base64')}`
}
const STATE = {
  id: HEAD,
  head: HEAD,
  entries: [
    {
      id: HEAD,
      entry: {
        v: 1,
        kind: 'inception',
        seq: 0,
        previous: null,
        reveal: null,
        devices: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(35)],
        next: ['sha384:' + 'b'.repeat(96)],
        suites: ['ssh-ed25519'],
        retain: [],
        anchors: [],
      },
    },
  ],
  anchors: new Set<string>(),
} as unknown as LogState

describe('verifyVaultKeyBinding invalid key door errors', () => {
  it('returns VaultHttpError 400 (never 500) on OpenSSH 10.5 hybrid key name or malformed signer key', async () => {
    const pk = makePublicKey()
    const recordBytes = encodeVaultKeyBindingRecord(HEAD, pk)
    const badKeys = [
      'not-a-valid-key',
      'ssh-mldsa44-ed25519@openssh.com AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(35),
      // Small-order Ed25519 identity point (y = 1, 32 bytes LE: 0x01 followed by 31 zero bytes)
      'ssh-ed25519 ' +
        Buffer.concat([
          Buffer.from([0, 0, 0, 11]),
          Buffer.from('ssh-ed25519'),
          Buffer.from([0, 0, 0, 32]),
          Buffer.from([1, ...Array(31).fill(0)]),
        ]).toString('base64'),
    ]

    for (const badKey of badKeys) {
      let caught: unknown
      try {
        await verifyVaultKeyBinding({
          binding: {
            recordBytesBase64: Buffer.from(recordBytes).toString('base64'),
            signer: {
              key: badKey,
              keylog: HEAD,
              signature: '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----',
            },
          },
          expectedPerson: HEAD,
          expectedPublicKey: pk,
          state: STATE,
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(VaultHttpError)
      expect((caught as VaultHttpError).status).toBe(400)
    }
  })

  it('refuses passkey and fake sk-* signer keys with VaultHttpError 403 when head holds a hardware device', async () => {
    const hwKeyLine = syntheticKeyLine(SUITE_SK_ED25519)
    const passkeyLine = webAuthnKey('localhost').publicKey
    const fakeSkLine = syntheticKeyLine('sk-fake@openssh.com')

    const hwState = {
      person: HEAD,
      head: HEAD,
      entries: [
        {
          id: HEAD,
          entry: {
            v: 1,
            kind: 'inception',
            seq: 0,
            previous: null,
            reveal: null,
            devices: [hwKeyLine, passkeyLine, fakeSkLine],
            next: ['sha384:' + 'b'.repeat(96)],
            suites: [SUITE_SK_ED25519],
            retain: [],
          },
        },
      ],
    } as unknown as LogState

    const pk = makePublicKey()
    const recordBytes = encodeVaultKeyBindingRecord(HEAD, pk)
    for (const nonHardwareKey of [passkeyLine, fakeSkLine]) {
      let caught: unknown
      try {
        await verifyVaultKeyBinding({
          binding: {
            recordBytesBase64: Buffer.from(recordBytes).toString('base64'),
            signer: {
              key: nonHardwareKey,
              keylog: HEAD,
              signature: '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----',
            },
          },
          expectedPerson: HEAD,
          expectedPublicKey: pk,
          state: hwState,
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(VaultHttpError)
      expect((caught as VaultHttpError).status).toBe(403)
    }
  })
})
