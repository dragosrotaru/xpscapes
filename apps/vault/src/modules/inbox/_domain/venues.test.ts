import { describe, expect, it } from 'vitest'
import type { LogState } from '@xpscapes/protocol/keylog'
import { SUITE_SK_ED25519 } from '@xpscapes/protocol/suites'
import { testKey, webAuthnKey } from '@xpscapes/protocol/testing'
import { VaultHttpError } from '../../../lib/security.ts'
import { verifySignedVenueStatement } from './venues.ts'

const HEAD = 'keylog1:' + 'e'.repeat(64)

function syntheticKeyLine(suite: string): string {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(suite.length)
  return `${suite} ${Buffer.concat([len, Buffer.from(suite)]).toString('base64')}`
}

const CURATOR_STATE = {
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
        devices: [syntheticKeyLine(SUITE_SK_ED25519)],
        next: ['sha384:' + 'f'.repeat(96)],
        suites: [SUITE_SK_ED25519],
        retain: [],
      },
    },
  ],
} as unknown as LogState

describe('verifySignedVenueStatement hardware suite guard', () => {
  it('refuses passkeys, fake sk-* prefixes, and plain software keys with 403', async () => {
    const plainEd = testKey('ed25519', 'venue-guard-plain').publicKey
    const passkey = webAuthnKey('localhost').publicKey
    const fakeSk = syntheticKeyLine('sk-fake@openssh.com')

    for (const signerKey of [passkey, fakeSk, plainEd]) {
      let caught: unknown
      try {
        await verifySignedVenueStatement(
          {
            recordBytesBase64: Buffer.from('opaque-venue-record').toString('base64'),
            signer: {
              key: signerKey,
              keylog: HEAD,
              signature: '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----',
            },
          },
          { curatorState: CURATOR_STATE },
        )
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(VaultHttpError)
      expect((caught as VaultHttpError).status).toBe(403)
    }
  })
})
