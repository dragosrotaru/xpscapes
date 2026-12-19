import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it } from 'vitest'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { BranchTrustRepo } from './modules/scapes/_repo/branch-trust-repo.ts'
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

    // Seed Step 3/5 branch ownership state (9-field checkpoint with rotation + segment + follow.json + logs.json)
    const checkpointsA = new CheckpointsRepo(homeA)
    const branchProject = 'project1:' + 'a'.repeat(64)
    const branchName = 'branch1:main'
    const rotId = 'stmt1:' + '2'.repeat(64)
    const relId = 'stmt1:' + '1'.repeat(64)
    const polId = 'policy1:' + '3'.repeat(64)
    checkpointsA.save(branchProject, branchName, {
      project: branchProject,
      branch: branchName,
      id: relId,
      sequence: 1,
      policy: polId,
      rotation: rotId,
      segment: null,
      manifest: 'sha256:' + '4'.repeat(64),
      updatedAt: new Date().toISOString(),
    })
    const branchTrustA = new BranchTrustRepo(checkpointsA, branchProject, branchName)
    branchTrustA.prepare('follow', [rotId])()
    branchTrustA.prepare('logs', [[{ bytes: encodeB64(aliceEntry0.bytes), signatures: aliceEntry0.signatures }]])()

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

    // Verify Step 3 branch ownership checkpoint (rotation), follow.json, and logs.json survived restore intact!
    const restoredBranch = new BranchTrustRepo(new CheckpointsRepo(restoredHome), branchProject, branchName).readState()
    expect(restoredBranch.checkpoint?.id).toBe(relId)
    expect(restoredBranch.checkpoint?.rotation).toBe(rotId)
    expect(restoredBranch.follow).toEqual([rotId])
    expect(restoredBranch.logs.length).toBe(1)
  })

  it('exposes managed local backup create/list/verify HTTP routes without recursion and blocks traversal', async () => {
    expect(vaultA).not.toBeNull()
    const app = vaultA!

    // Initial list before any managed snapshot exists
    const initialListRes = await fetch(`${app.url}/api/backup/list`)
    expect(initialListRes.status).toBe(200)
    const initialList = (await initialListRes.json()) as { backupsDir: string; backups: unknown[] }
    expect(initialList.backups).toEqual([])

    // Create first managed snapshot via HTTP API
    const create1Res = await authedPost(app, '/api/backup/create', {})
    expect(create1Res.status).toBe(201)
    const snap1 = (await create1Res.json()) as {
      name: string
      path: string
      manifest: { fileCount: number; files: Array<{ path: string }>; encryptedKeystoreVerified: boolean }
      verified: { ok: boolean }
    }
    expect(snap1.verified.ok).toBe(true)
    expect(snap1.manifest.encryptedKeystoreVerified).toBe(true)
    expect(snap1.manifest.files.some((f) => f.path.startsWith('backups/'))).toBe(false)

    // Create second managed snapshot — MUST NOT recursively copy snap1!
    const create2Res = await authedPost(app, '/api/backup/create', {})
    expect(create2Res.status).toBe(201)
    const snap2 = (await create2Res.json()) as {
      name: string
      manifest: { fileCount: number; files: Array<{ path: string }> }
    }
    expect(snap2.name).not.toBe(snap1.name)
    expect(snap2.manifest.fileCount).toBe(snap1.manifest.fileCount)
    expect(snap2.manifest.files.some((f) => f.path.startsWith('backups/'))).toBe(false)

    // List shows both verified snapshots
    const listRes = await fetch(`${app.url}/api/backup/list`)
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as { backups: Array<{ name: string; ok: boolean }> }
    expect(listed.backups.length).toBe(2)
    expect(listed.backups.every((b) => b.ok)).toBe(true)

    // Explicit verify route passes for real snapshot, 404 for unknown, 400 for path traversal
    const verifyOkRes = await authedPost(app, '/api/backup/verify', { name: snap1.name })
    expect(verifyOkRes.status).toBe(200)
    expect(((await verifyOkRes.json()) as { ok: boolean }).ok).toBe(true)

    const verifyMissingRes = await authedPost(app, '/api/backup/verify', { name: 'vault-backup-nonexistent' })
    expect(verifyMissingRes.status).toBe(404)

    const verifyTraversalRes = await authedPost(app, '/api/backup/verify', { name: '../vault' })
    expect(verifyTraversalRes.status).toBe(400)

    const verifyEmptyRes = await authedPost(app, '/api/backup/verify', { name: '' })
    expect(verifyEmptyRes.status).toBe(400)

    // Tampering inside a managed snapshot surfaces ok: false via both /verify and /list
    const managedKeystore = join(snap1.path, 'home', 'vault', 'keystore.v1.json')
    writeFileSync(managedKeystore, `${readFileSync(managedKeystore, 'utf8')} `)
    const verifyBadRes = await authedPost(app, '/api/backup/verify', { name: snap1.name })
    expect(verifyBadRes.status).toBe(200)
    const verifyBad = (await verifyBadRes.json()) as { ok: boolean; errors: string[] }
    expect(verifyBad.ok).toBe(false)
    expect(verifyBad.errors.some((e) => e.includes('SHA-256 mismatch'))).toBe(true)

    const listAfterTamper = (await (await fetch(`${app.url}/api/backup/list`)).json()) as {
      backups: Array<{ name: string; ok: boolean }>
    }
    expect(listAfterTamper.backups.find((b) => b.name === snap1.name)?.ok).toBe(false)
    expect(listAfterTamper.backups.find((b) => b.name === snap2.name)?.ok).toBe(true)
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
