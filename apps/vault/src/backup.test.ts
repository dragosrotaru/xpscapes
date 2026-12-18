import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it } from 'vitest'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { createVaultBackup, restoreVaultBackup, verifyVaultBackup } from './modules/backup/_services/backup-service.ts'

const encodeB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

async function authedPost(
  app: RunningVaultApp,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: { Origin: app.url, 'Content-Type': 'application/json', 'X-XP-Token': app.csrfToken, ...extraHeaders },
    body: JSON.stringify(body),
  })
}

describe('Vault Home SHA-256 verified backup & restore (encrypted keystore + zero private key leakage)', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-backup-'))
  let vaultA: RunningVaultApp | null = null
  let vaultRestored: RunningVaultApp | null = null

  afterAll(async () => {
    await vaultRestored?.stop().catch(() => {})
    await vaultA?.stop().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  })

  it('snapshots encrypted keystore, identity, contacts, checkpoints, and blobs, detects tampering, excludes caches, and restores cleanly with 0600 perms', async () => {
    const homeA = join(workDir, 'home-a')
    vaultA = await startVaultApp({ homeDir: homeA, host: '127.0.0.1', port: 0, scryptN: 1024 })

    // 1. Seed identity + contact + AEAD double-wrapped PQ vault item
    const aliceSk = testKey('sk-ed25519')
    const aliceEntry0 = await inception([aliceSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])
    expect(
      (
        await authedPost(vaultA, '/api/identity/import', {
          displayName: 'Alice',
          log: [{ bytes: encodeB64(aliceEntry0.bytes), signatures: aliceEntry0.signatures }],
        })
      ).status,
    ).toBe(200)

    const bobSk = testKey('sk-ed25519')
    const bobEntry0 = await inception([bobSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])
    expect(
      (
        await authedPost(vaultA, '/api/contacts', {
          displayName: 'Bob',
          log: [{ bytes: encodeB64(bobEntry0.bytes), signatures: bobEntry0.signatures }],
        })
      ).status,
    ).toBe(201)

    const setupRes = await authedPost(vaultA, '/api/vault/setup', {
      primarySecret: 'primary-secret-1234',
      recoverySecret: 'recovery-secret-5678',
    })
    expect(setupRes.status).toBe(201)
    const { sessionToken } = (await setupRes.json()) as { sessionToken: string }

    const sealRes = await authedPost(
      vaultA,
      '/api/vault/seal',
      { label: 'Backup Note', scope: 'private', plaintextText: 'survives device migration' },
      { 'X-XP-Vault-Session': sessionToken },
    )
    expect(sealRes.status).toBe(201)
    const sealedItem = (await sealRes.json()) as { id: string }

    // Create an ephemeral cache file that MUST be excluded from backups
    mkdirSync(join(homeA, 'cache', 'expressions'), { recursive: true })
    writeFileSync(join(homeA, 'cache', 'expressions', 'scratch.tmp'), 'ephemeral')

    // 2. Run backup.ts CLI create + verify
    const backupDir = join(workDir, 'vault-backup-snap')
    const createOut = execFileSync(
      process.execPath,
      [join(import.meta.dirname, 'tools', 'backup.ts'), 'create', homeA, backupDir],
      { encoding: 'utf8' },
    )
    const manifest = JSON.parse(createOut) as {
      protocol: string
      fileCount: number
      encryptedKeystoreVerified: boolean
      files: Array<{ path: string }>
    }
    expect(manifest.protocol).toBe('xpscapes-vault-backup@1')
    expect(manifest.encryptedKeystoreVerified).toBe(true)
    expect(manifest.files.some((f) => f.path === 'vault/keystore.v1.json')).toBe(true)
    expect(manifest.files.some((f) => f.path === 'identity/keylog.json')).toBe(true)
    expect(manifest.files.some((f) => f.path.startsWith('cache/'))).toBe(false)

    const verifyOut = execFileSync(
      process.execPath,
      [join(import.meta.dirname, 'tools', 'backup.ts'), 'verify', backupDir],
      { encoding: 'utf8' },
    )
    expect((JSON.parse(verifyOut) as { ok: boolean }).ok).toBe(true)

    // 3. Tampering 1 byte inside backup fails verify & blocks restore!
    const ksBackupPath = join(backupDir, 'home', 'vault', 'keystore.v1.json')
    const origKs = readFileSync(ksBackupPath)
    const tamperedKs = Buffer.from(origKs)
    tamperedKs[0] = (tamperedKs[0]! ^ 0xff) & 0xff
    writeFileSync(ksBackupPath, tamperedKs)
    expect(verifyVaultBackup(backupDir).ok).toBe(false)
    expect(() => restoreVaultBackup(backupDir, join(workDir, 'bad-restore'))).toThrow(/verification failed/i)
    writeFileSync(ksBackupPath, origKs)

    // 4. Restore to fresh Vault home via CLI -> verify 0600 permissions + unlock with recovery passphrase + decrypt item!
    const restoredHome = join(workDir, 'home-restored')
    const restoreOut = execFileSync(
      process.execPath,
      [join(import.meta.dirname, 'tools', 'backup.ts'), 'restore', backupDir, restoredHome],
      { encoding: 'utf8' },
    )
    expect((JSON.parse(restoreOut) as { ok: boolean }).ok).toBe(true)
    expect(statSync(join(restoredHome, 'vault', 'keystore.v1.json')).mode & 0o777).toBe(0o600)

    vaultRestored = await startVaultApp({ homeDir: restoredHome, host: '127.0.0.1', port: 0, scryptN: 1024 })
    const contacts = (await (await fetch(`${vaultRestored.url}/api/contacts`)).json()) as {
      contacts: Array<{ displayName: string }>
    }
    expect(contacts.contacts.map((c) => c.displayName)).toEqual(['Bob'])

    const unlockRes = await authedPost(vaultRestored, '/api/vault/unlock', { secret: 'recovery-secret-5678' })
    expect(unlockRes.status).toBe(200)
    const { sessionToken: restoredSession } = (await unlockRes.json()) as { sessionToken: string }

    const openRes = await authedPost(
      vaultRestored,
      '/api/vault/open',
      { itemId: sealedItem.id },
      { 'X-XP-Vault-Session': restoredSession },
    )
    expect(openRes.status).toBe(200)
    const opened = (await openRes.json()) as { plaintextText: string }
    expect(opened.plaintextText).toBe('survives device migration')
  })

  it('refuses to back up raw SSH/PEM private key files accidentally placed inside $XPSCAPES_HOME', () => {
    const poisonedHome = join(workDir, 'poisoned-home')
    mkdirSync(join(poisonedHome, 'identity'), { recursive: true })
    writeFileSync(
      join(poisonedHome, 'identity', 'accidental.txt'),
      '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n',
    )
    expect(() => createVaultBackup(poisonedHome, join(workDir, 'poisoned-backup'))).toThrow(/raw private key material/i)
  })
})
