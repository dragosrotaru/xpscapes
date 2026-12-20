import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyLog } from '@xpscapes/protocol/keylog'
import { encode, NAMESPACES } from '@xpscapes/protocol/people/records'
import { SUITE_SK_ED25519, SUITE_WEBAUTHN_SK_P256 } from '@xpscapes/protocol/suites'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SignerAdapter } from '../../../lib/signer.ts'
import { encodeB64 } from '../../../lib/store.ts'
import { IdentityRepo } from '../../identity/_repo/identity-repo.ts'
import { IdentityService } from '../../identity/_services/identity-service.ts'
import { ContactsRepo } from '../_repo/contacts-repo.ts'
import { ContactsService } from './contacts-service.ts'

const dirs: string[] = []
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xp-vault-contacts-suites-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function syntheticKeyLine(suite: string): string {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(suite.length)
  return `${suite} ${Buffer.concat([len, Buffer.from(suite)]).toString('base64')}`
}

describe('ContactsService human custody guards', () => {
  it('refuses plain software keys, passkeys, and fake sk-* keys on importMet, importWithdraw, and importDiscovery when head holds a hardware key', async () => {
    const homeDir = tempHome()
    const hwKey = testKey('sk-ed25519', 'contacts-custody-hw')
    const swKey = testKey('ed25519', 'contacts-custody-sw')
    const rotKey = testKey('sk-ed25519', 'contacts-custody-rot')
    const peerKey = testKey('sk-ed25519', 'contacts-custody-peer')
    const peerEntry = await inception(
      [peerKey],
      [testKey('sk-ed25519', 'contacts-custody-peer-rot')],
      [SUITE_SK_ED25519],
    )
    const peerChecked = await verifyLog([peerEntry])
    if (peerChecked.status !== 'valid') throw new Error(peerChecked.reason)

    const selfEntry = await inception([hwKey, swKey], [rotKey], [SUITE_SK_ED25519])
    const selfChecked = await verifyLog([selfEntry])
    if (selfChecked.status !== 'valid') throw new Error(selfChecked.reason)
    const { person, head } = selfChecked.state

    const signer: SignerAdapter = {
      sign: async ({ bytes, namespace }) => ({ key: hwKey.publicKey, signature: hwKey.sign(bytes, namespace) }),
    }
    const identity = new IdentityService({ repo: new IdentityRepo(homeDir), signer })
    await identity.saveIdentity({
      log: [{ bytes: encodeB64(selfEntry.bytes), signatures: selfEntry.signatures }],
      displayName: 'Self',
    })
    const contacts = new ContactsService({ repo: new ContactsRepo(homeDir), identity })

    const now = new Date()
    const expires = new Date(now.getTime() + 7 * 86_400_000).toISOString()

    const metBytes = encode({
      v: 1,
      kind: 'met',
      issuer: person,
      subject: peerChecked.state.person,
      channel: 'in-person',
      issued: now.toISOString(),
      expires,
      salt: '0123456789abcdef0123456789abcdef',
    })
    const withdrawBytes = encode({
      v: 1,
      kind: 'withdraw',
      issuer: person,
      sequence: 0,
      previous: null,
      withdrawn: ['sha256:' + '1'.repeat(64)],
    })
    const discoveryBytes = encode({
      v: 1,
      kind: 'discovery',
      person,
      peer: peerChecked.state.person,
      exclude: [],
      salt: 'fedcba9876543210fedcba9876543210',
      expires,
    })

    const badKeys = [
      { key: swKey.publicKey, sig: (b: Uint8Array, ns: string) => swKey.sign(b, ns) },
      {
        key: syntheticKeyLine(SUITE_WEBAUTHN_SK_P256),
        sig: () => '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----',
      },
      {
        key: syntheticKeyLine('sk-fake@openssh.com'),
        sig: () => '-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----',
      },
    ]

    for (const bad of badKeys) {
      await expect(
        contacts.importMet({
          bytesBase64: encodeB64(metBytes),
          signer: { key: bad.key, keylog: head, signature: bad.sig(metBytes, NAMESPACES.met) },
        }),
      ).rejects.toBeInstanceOf(VaultHttpError)

      await expect(
        contacts.importWithdraw({
          bytesBase64: encodeB64(withdrawBytes),
          signer: { key: bad.key, keylog: head, signature: bad.sig(withdrawBytes, NAMESPACES.withdraw) },
        }),
      ).rejects.toBeInstanceOf(VaultHttpError)

      await expect(
        contacts.importDiscovery({
          bytesBase64: encodeB64(discoveryBytes),
          signer: { key: bad.key, keylog: head, signature: bad.sig(discoveryBytes, NAMESPACES.discovery) },
        }),
      ).rejects.toBeInstanceOf(VaultHttpError)
    }

    // Sanity check: the real FIDO2 hardware key on the same head succeeds for all three records.
    const savedMet = await contacts.importMet({
      bytesBase64: encodeB64(metBytes),
      signer: { key: hwKey.publicKey, keylog: head, signature: hwKey.sign(metBytes, NAMESPACES.met) },
    })
    expect(savedMet.met.issuer).toBe(person)

    const savedWithdraw = await contacts.importWithdraw({
      bytesBase64: encodeB64(withdrawBytes),
      signer: { key: hwKey.publicKey, keylog: head, signature: hwKey.sign(withdrawBytes, NAMESPACES.withdraw) },
    })
    expect(savedWithdraw.withdraw.issuer).toBe(person)

    const savedDiscovery = await contacts.importDiscovery({
      bytesBase64: encodeB64(discoveryBytes),
      signer: { key: hwKey.publicKey, keylog: head, signature: hwKey.sign(discoveryBytes, NAMESPACES.discovery) },
    })
    expect(savedDiscovery.discovery.person).toBe(person)
  })
})
