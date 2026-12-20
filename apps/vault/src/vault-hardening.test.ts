import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateVaultKeyPair } from '@xpscapes/protocol/vault'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { opensshSigner } from './lib/signer.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'
import {
  countWeakWraps,
  createEncryptedKeystore,
  DEFAULT_SCRYPT_N,
  InvalidScryptParamsError,
  isWeakWrap,
  unlockEncryptedKeystore,
  validateScryptParams,
  wrapMasterKey,
  type EncryptedVaultKeystore,
} from './modules/vault/_domain/keystore.ts'
import { LocalVaultRepo, serializeKeyPair } from './modules/vault/_repo/vault-repo.ts'
import { LocalVaultService } from './modules/vault/_services/vault-service.ts'

vi.setConfig({ testTimeout: 30_000 })

function rawHttp(options: {
  readonly port: number
  readonly method?: string
  readonly path: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        let data = ''
        res.on('data', (chunk: Buffer) => {
          data += chunk.toString('utf8')
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }))
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function authedPost(
  baseUrl: string,
  csrfToken: string,
  path: string,
  body: unknown,
  vaultSession?: string,
  extraHeaders: Record<string, string> = {},
) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-XP-Token': csrfToken,
      ...(vaultSession ? { 'X-XP-Vault-Session': vaultSession } : {}),
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  })
}

describe('Vault scrypt hardening (DEFAULT_SCRYPT_N = 131_072, DoS bounds, auto-upgrade, upgrade-wrap)', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-scrypt-'))

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  it('wraps and unwraps cleanly with real DEFAULT_SCRYPT_N = 131_072 under Node 24', () => {
    expect(DEFAULT_SCRYPT_N).toBe(131_072)
    expect(DEFAULT_SCRYPT_N).toBe(1 << 17)

    const pair = generateVaultKeyPair()
    const { keystore, masterKey } = createEncryptedKeystore({
      current: serializeKeyPair(pair),
      primarySecret: 'strong-primary-passphrase-131072!',
      recoverySecret: 'strong-recovery-passphrase-131072!',
    })
    try {
      expect(keystore.wraps).toHaveLength(2)
      expect(keystore.wraps[0]!.N).toBe(131_072)
      expect(keystore.wraps[1]!.N).toBe(131_072)
      expect(keystore.wraps[0]!.r).toBe(8)
      expect(keystore.wraps[0]!.p).toBe(1)
      expect(countWeakWraps(keystore)).toBe(0)

      const openedPrimary = unlockEncryptedKeystore(keystore, 'strong-primary-passphrase-131072!')
      try {
        expect(openedPrimary.masterKey.equals(masterKey)).toBe(true)
        expect(openedPrimary.matchedWrap.kind).toBe('primary')
        expect(openedPrimary.matchedWrap.weak).toBe(false)
        expect(openedPrimary.payload.current.id).toBe(pair.publicKey.id)
      } finally {
        openedPrimary.masterKey.fill(0)
      }

      const openedRecovery = unlockEncryptedKeystore(keystore, 'strong-recovery-passphrase-131072!')
      try {
        expect(openedRecovery.masterKey.equals(masterKey)).toBe(true)
        expect(openedRecovery.matchedWrap.kind).toBe('recovery')
        expect(openedRecovery.matchedWrap.weak).toBe(false)
      } finally {
        openedRecovery.masterKey.fill(0)
      }
    } finally {
      masterKey.fill(0)
    }
  })

  it('strictly refuses out-of-bounds deserialized { N, r, p } parameters before invoking scrypt', () => {
    const pair = generateVaultKeyPair()
    const { keystore, masterKey } = createEncryptedKeystore({
      current: serializeKeyPair(pair),
      primarySecret: 'bounds-primary-secret!',
      recoverySecret: 'bounds-recovery-secret!',
      scryptN: 16_384,
    })
    masterKey.fill(0)

    const hostileParams: Array<{ N: unknown; r: unknown; p: unknown }> = [
      { N: 1 << 20, r: 8, p: 1 }, // N = 1_048_576 > 262_144
      { N: 1 << 19, r: 8, p: 1 }, // N = 524_288 > 262_144
      { N: 8_192, r: 8, p: 1 }, // N < 16_384
      { N: 1_024, r: 8, p: 1 }, // N < 16_384
      { N: 0, r: 8, p: 1 },
      { N: -16_384, r: 8, p: 1 },
      { N: 20_000, r: 8, p: 1 }, // non-power-of-2
      { N: 16_385, r: 8, p: 1 }, // non-power-of-2
      { N: Number.NaN, r: 8, p: 1 },
      { N: Number.POSITIVE_INFINITY, r: 8, p: 1 },
      { N: 16_384.5, r: 8, p: 1 },
      { N: '16384', r: 8, p: 1 },
      { N: 16_384, r: 0, p: 1 },
      { N: 16_384, r: -1, p: 1 },
      { N: 16_384, r: 17, p: 1 },
      { N: 16_384, r: 8.5, p: 1 },
      { N: 16_384, r: 8, p: 0 },
      { N: 16_384, r: 8, p: -2 },
      { N: 16_384, r: 8, p: 9 },
      { N: 16_384, r: 8, p: 99 },
      { N: 262_144, r: 8, p: 1 }, // OpenSSL 128*r*(N+2) + 128*r*p = 256 MiB + 3 KiB > 256 MiB
      { N: 262_144, r: 16, p: 1 }, // 512 MiB > 256 MiB
      { N: 131_072, r: 8, p: 3 }, // scaled cost 384 MiB > 256 MiB
    ]

    for (const bad of hostileParams) {
      expect(() => validateScryptParams(bad)).toThrow(InvalidScryptParamsError)
      const tampered: EncryptedVaultKeystore = {
        ...keystore,
        wraps: [
          { ...keystore.wraps[0]!, N: bad.N as number, r: bad.r as number, p: bad.p as number },
          keystore.wraps[1]!,
        ],
      }
      expect(() => unlockEncryptedKeystore(tampered, 'bounds-primary-secret!')).toThrow(InvalidScryptParamsError)
    }

    // Valid edge bounds pass validation cleanly.
    expect(() => validateScryptParams({ N: 16_384, r: 1, p: 1 })).not.toThrow()
    expect(() => validateScryptParams({ N: 131_072, r: 8, p: 1 })).not.toThrow()
    expect(() => validateScryptParams({ N: 262_144, r: 4, p: 2 })).not.toThrow()

    // Weaker r at nominal N is still detected as a weak wrap.
    expect(isWeakWrap({ ...keystore.wraps[0]!, N: DEFAULT_SCRYPT_N, r: 4, p: 1 })).toBe(true)
    expect(isWeakWrap({ ...keystore.wraps[0]!, N: DEFAULT_SCRYPT_N, r: 8, p: 1 })).toBe(false)
  })

  it('auto-upgrades weak legacy wraps on unlock(), exposes weakWraps, and supports authenticated POST /api/vault/upgrade-wrap', async () => {
    const homeDir = join(workDir, 'legacy-upgrade-home')
    const vault = await startVaultApp({ homeDir, port: 0 })
    try {
      // Seed a legacy keystore on disk containing weak wraps: primary (N=16_384), recovery (N=32_768), device (N=65_536).
      const pair = generateVaultKeyPair()
      const created = createEncryptedKeystore({
        current: serializeKeyPair(pair),
        primarySecret: 'legacy-primary-secret-1!',
        recoverySecret: 'legacy-recovery-secret-2!',
        scryptN: 16_384,
      })
      const recoveryWeak32k = wrapMasterKey({
        masterKey: created.masterKey,
        secret: 'legacy-recovery-secret-2!',
        kind: 'recovery',
        label: 'Recovery Passphrase',
        scryptN: 32_768,
      })
      const deviceWeak64k = wrapMasterKey({
        masterKey: created.masterKey,
        secret: 'legacy-device-secret-3!',
        kind: 'device',
        label: 'Legacy Device Wrap',
        scryptN: 65_536,
      })
      created.masterKey.fill(0)

      const legacyKeystore: EncryptedVaultKeystore = {
        ...created.keystore,
        wraps: [created.keystore.wraps[0]!, recoveryWeak32k, deviceWeak64k],
      }
      const keystorePath = join(homeDir, 'vault', 'keystore.v1.json')
      writeFileSync(keystorePath, JSON.stringify(legacyKeystore, null, 2) + '\n', { mode: 0o600 })

      // 1. Before unlock, GET /api/vault surfaces weakWraps = 3.
      const beforeStatus = (await (await fetch(`${vault.url}/api/vault`)).json()) as {
        initialized: boolean
        locked: boolean
        weakWraps: number
        wraps: Array<{ id: string; weak?: boolean }>
      }
      expect(beforeStatus.initialized).toBe(true)
      expect(beforeStatus.locked).toBe(true)
      expect(beforeStatus.weakWraps).toBe(3)
      expect(beforeStatus.wraps.every((w) => w.weak === true)).toBe(true)

      // 2. While locked, POST /api/vault/upgrade-wrap refuses with 423.
      const lockedUpgrade = await authedPost(vault.url, vault.csrfToken, '/api/vault/upgrade-wrap', {
        currentSecret: 'legacy-recovery-secret-2!',
      })
      expect(lockedUpgrade.status).toBe(423)

      // 3. Unlocking with weak primary (N=16_384) transparently upgrades ONLY primary in place to 131_072 on disk!
      const primaryId = legacyKeystore.wraps[0]!.id
      const primaryOldSalt = legacyKeystore.wraps[0]!.saltBase64
      const primaryOldNonce = legacyKeystore.wraps[0]!.nonceBase64
      const unlockPrimary = await authedPost(vault.url, vault.csrfToken, '/api/vault/unlock', {
        secret: 'legacy-primary-secret-1!',
      })
      expect(unlockPrimary.status).toBe(200)
      const unlockedJson = (await unlockPrimary.json()) as {
        sessionToken: string
        unlockedVia: { id: string; kind: string; weak?: boolean }
        status: { weakWraps: number; wrapUpgradeError: string | null }
      }
      expect(unlockedJson.unlockedVia.id).toBe(primaryId)
      expect(unlockedJson.unlockedVia.kind).toBe('primary')
      expect(unlockedJson.unlockedVia.weak).toBe(false)
      expect(unlockedJson.status.weakWraps).toBe(2)
      expect(unlockedJson.status.wrapUpgradeError).toBeNull()
      let sessionToken = unlockedJson.sessionToken

      const diskAfterUnlock = JSON.parse(readFileSync(keystorePath, 'utf8')) as EncryptedVaultKeystore
      expect(diskAfterUnlock.wraps[0]!.id).toBe(primaryId)
      expect(diskAfterUnlock.wraps[0]!.N).toBe(DEFAULT_SCRYPT_N)
      expect(diskAfterUnlock.wraps[0]!.saltBase64).not.toBe(primaryOldSalt)
      expect(diskAfterUnlock.wraps[0]!.nonceBase64).not.toBe(primaryOldNonce)
      expect(diskAfterUnlock.wraps[1]!.N).toBe(32_768)
      expect(diskAfterUnlock.wraps[2]!.N).toBe(65_536)

      // 4. POST /api/vault/upgrade-wrap requires CSRF token, Origin, X-XP-Vault-Session, and valid passphrase!
      const noCsrf = await fetch(`${vault.url}/api/vault/upgrade-wrap`, {
        method: 'POST',
        headers: {
          Origin: vault.url,
          'X-XP-Vault-Session': sessionToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ currentSecret: 'legacy-recovery-secret-2!' }),
      })
      expect(noCsrf.status).toBe(403)

      const noSession = await authedPost(vault.url, vault.csrfToken, '/api/vault/upgrade-wrap', {
        currentSecret: 'legacy-recovery-secret-2!',
      })
      expect(noSession.status).toBe(401)

      const wrongPass = await authedPost(
        vault.url,
        vault.csrfToken,
        '/api/vault/upgrade-wrap',
        { currentSecret: 'not-a-real-passphrase!' },
        sessionToken,
      )
      expect(wrongPass.status).toBe(401)

      // 5. Upgrading the weak 32_768 recovery wrap via POST /api/vault/upgrade-wrap succeeds and updates disk atomically!
      const upgradeRecovery = await authedPost(
        vault.url,
        vault.csrfToken,
        '/api/vault/upgrade-wrap',
        { currentSecret: 'legacy-recovery-secret-2!' },
        sessionToken,
      )
      expect(upgradeRecovery.status).toBe(200)
      const upgradedRecoveryJson = (await upgradeRecovery.json()) as {
        upgraded: number
        upgradedWrapIds: string[]
        weakWraps: number
        status: { weakWraps: number }
      }
      expect(upgradedRecoveryJson.upgraded).toBe(1)
      expect(upgradedRecoveryJson.upgradedWrapIds).toEqual([recoveryWeak32k.id])
      expect(upgradedRecoveryJson.weakWraps).toBe(1)
      expect(upgradedRecoveryJson.status.weakWraps).toBe(1)

      // Re-running upgrade-wrap for an already-strong passphrase is a safe no-op (upgraded: 0).
      const idempotent = await authedPost(
        vault.url,
        vault.csrfToken,
        '/api/vault/upgrade-wrap',
        { currentSecret: 'legacy-recovery-secret-2!' },
        sessionToken,
      )
      expect(idempotent.status).toBe(200)
      expect(((await idempotent.json()) as { upgraded: number }).upgraded).toBe(0)

      // 6. Lock and unlock with the remaining weak 65_536 device wrap -> auto-upgrades to 131_072, weakWraps becomes 0!
      expect((await authedPost(vault.url, vault.csrfToken, '/api/vault/lock', {}, sessionToken)).status).toBe(200)
      const unlockDevice = await authedPost(vault.url, vault.csrfToken, '/api/vault/unlock', {
        secret: 'legacy-device-secret-3!',
      })
      expect(unlockDevice.status).toBe(200)
      const deviceUnlockedJson = (await unlockDevice.json()) as {
        sessionToken: string
        status: { weakWraps: number }
      }
      sessionToken = deviceUnlockedJson.sessionToken
      expect(deviceUnlockedJson.status.weakWraps).toBe(0)

      const diskFinal = JSON.parse(readFileSync(keystorePath, 'utf8')) as EncryptedVaultKeystore
      expect(diskFinal.wraps.map((w) => w.N)).toEqual([DEFAULT_SCRYPT_N, DEFAULT_SCRYPT_N, DEFAULT_SCRYPT_N])

      // 7. Re-verify primary & recovery passphrases still unlock the upgraded keystore cleanly.
      expect((await authedPost(vault.url, vault.csrfToken, '/api/vault/lock', {}, sessionToken)).status).toBe(200)
      const reUnlockPrimary = await authedPost(vault.url, vault.csrfToken, '/api/vault/unlock', {
        secret: 'legacy-primary-secret-1!',
      })
      expect(reUnlockPrimary.status).toBe(200)
      sessionToken = ((await reUnlockPrimary.json()) as { sessionToken: string }).sessionToken
      expect((await authedPost(vault.url, vault.csrfToken, '/api/vault/lock', {}, sessionToken)).status).toBe(200)
      const reUnlockRecovery = await authedPost(vault.url, vault.csrfToken, '/api/vault/unlock', {
        secret: 'legacy-recovery-secret-2!',
      })
      expect(reUnlockRecovery.status).toBe(200)

      // 8. UI exposes weak-wrap status hint and upgrade action wired to POST /api/vault/upgrade-wrap.
      const uiHtml = await (await fetch(`${vault.url}/`)).text()
      const uiAppJs = await (await fetch(`${vault.url}/app.js`)).text()
      expect(uiHtml).toContain('id="vault-wrap-hint"')
      expect(uiHtml).toContain('id="vault-upgrade-wrap-btn"')
      expect(uiAppJs).toContain('/api/vault/upgrade-wrap')
      expect(uiAppJs).toContain('weakWraps')

      // 9. Poisoning keystore.v1.json with an out-of-bounds N returns 400 cleanly without hanging/OOM.
      const poisoned: EncryptedVaultKeystore = {
        ...diskFinal,
        wraps: [{ ...diskFinal.wraps[0]!, N: 1 << 20 }, ...diskFinal.wraps.slice(1)],
      }
      writeFileSync(keystorePath, JSON.stringify(poisoned, null, 2) + '\n', { mode: 0o600 })
      const poisonedUnlock = await authedPost(vault.url, vault.csrfToken, '/api/vault/unlock', {
        secret: 'legacy-primary-secret-1!',
      })
      expect(poisonedUnlock.status).toBe(400)
    } finally {
      await vault.stop()
    }
  })

  it('keeps unlock() best-effort when saveKeystore fails: vault stays unlocked and usable, weakWraps stays 1, and wrapUpgradeError is surfaced', async () => {
    const homeDir = join(workDir, 'best-effort-upgrade-home')
    const repo = new LocalVaultRepo(homeDir)
    const identity = new IdentityService({ repo: new IdentityRepo(homeDir), signer: opensshSigner })
    const service = new LocalVaultService({ repo, identity })

    // Create a keystore with 1 weak primary wrap (N=16_384) and 1 already-strong recovery wrap (N=131_072).
    const pair = generateVaultKeyPair()
    const created = createEncryptedKeystore({
      current: serializeKeyPair(pair),
      primarySecret: 'disk-full-primary-secret!',
      recoverySecret: 'disk-full-recovery-secret!',
      scryptN: DEFAULT_SCRYPT_N,
    })
    const weakPrimary = wrapMasterKey({
      masterKey: created.masterKey,
      secret: 'disk-full-primary-secret!',
      kind: 'primary',
      label: 'Primary Passphrase',
      scryptN: 16_384,
    })
    created.masterKey.fill(0)
    repo.saveKeystore({
      ...created.keystore,
      wraps: [weakPrimary, created.keystore.wraps[1]!],
    })
    expect(service.status().weakWraps).toBe(1)

    // Simulate full/read-only disk on saveKeystore during unlock().
    const saveSpy = vi.spyOn(repo, 'saveKeystore').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device')
    })
    try {
      const unlocked = service.unlock({ secret: 'disk-full-primary-secret!' })
      expect(unlocked.sessionToken).toMatch(/^[0-9a-f]{64}$/)
      expect(unlocked.unlockedVia.id).toBe(weakPrimary.id)
      expect(unlocked.unlockedVia.weak).toBe(true)
      expect(unlocked.status.locked).toBe(false)
      expect(unlocked.status.weakWraps).toBe(1)
      expect(unlocked.status.wrapUpgradeError).toBe('ENOSPC: no space left on device')

      // Vault must remain fully usable despite the best-effort auto-upgrade failure.
      const item = service.seal({ label: 'Offline Note', plaintextText: 'accessible even when disk is read-only' })
      const reopened = await service.open({ itemId: item.id })
      expect(reopened.plaintextText).toBe('accessible even when disk is read-only')

      // Explicit upgradeWrap() MUST still fail/throw when saveKeystore throws.
      expect(() => service.upgradeWrap({ currentSecret: 'disk-full-primary-secret!' })).toThrow(/ENOSPC/)
    } finally {
      saveSpy.mockRestore()
    }

    // Once disk writes recover, explicit upgradeWrap() succeeds and clears wrapUpgradeError.
    const upgraded = service.upgradeWrap({ currentSecret: 'disk-full-primary-secret!' })
    expect(upgraded.upgraded).toBe(1)
    expect(upgraded.weakWraps).toBe(0)
    expect(upgraded.status.weakWraps).toBe(0)
    expect(upgraded.status.wrapUpgradeError).toBeNull()

    // Locking also clears wrapUpgradeError cleanly.
    const persisted = repo.readKeystore()!
    expect(persisted.wraps[0]!.N).toBe(DEFAULT_SCRYPT_N)
    expect(persisted.wraps[0]!.saltBase64).not.toBe(weakPrimary.saltBase64)
    expect(persisted.wraps[0]!.nonceBase64).not.toBe(weakPrimary.nonceBase64)
    service.lock()
    expect(service.status().wrapUpgradeError).toBeNull()
  })
})

describe('Vault localhost loopback shift & Host/Origin/Referer security checks', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-loopback-'))
  let vault: RunningVaultApp

  afterAll(async () => {
    await vault?.stop()
    rmSync(workDir, { recursive: true, force: true })
  })

  it('refuses non-loopback bind hosts (such as 0.0.0.0) and advertises http://localhost:<port> while binding 127.0.0.1', async () => {
    await expect(
      startVaultApp({ homeDir: join(workDir, 'bad-host'), host: '0.0.0.0', port: 0, scryptN: 1024 }),
    ).rejects.toThrow(/loopback|127\.0\.0\.1/i)

    vault = await startVaultApp({ homeDir: join(workDir, 'loopback-home'), port: 0, scryptN: 1024 })
    expect(vault.url).toBe(`http://localhost:${vault.port}`)

    // 1. Primary http://localhost:<port> accepted for GET and mutating POST (with valid Origin, Referer, CSRF).
    const getLocalhost = await fetch(`http://localhost:${vault.port}/api/health`, {
      headers: {
        Origin: `http://localhost:${vault.port}`,
        Referer: `http://localhost:${vault.port}/#vault`,
      },
    })
    expect(getLocalhost.status).toBe(200)

    const postLocalhost = await authedPost(
      `http://localhost:${vault.port}`,
      vault.csrfToken,
      '/api/identity/config',
      { displayName: 'Localhost User' },
      undefined,
      { Referer: `http://localhost:${vault.port}/#identity` },
    )
    expect(postLocalhost.status).toBe(200)

    // 2. Backwards-compatible http://127.0.0.1:<port> accepted for GET and mutating POST (Tauri / bookmarks).
    const getIp = await fetch(`http://127.0.0.1:${vault.port}/api/health`, {
      headers: {
        Origin: `http://127.0.0.1:${vault.port}`,
        Referer: `http://127.0.0.1:${vault.port}/#identity`,
      },
    })
    expect(getIp.status).toBe(200)

    const postIp = await authedPost(
      `http://127.0.0.1:${vault.port}`,
      vault.csrfToken,
      '/api/identity/config',
      { displayName: 'Loopback IP User' },
      undefined,
      { Referer: `http://127.0.0.1:${vault.port}/#identity` },
    )
    expect(postIp.status).toBe(200)

    // 3. DNS rebinding / foreign Host headers strictly rejected with 403.
    for (const badHost of [
      `evil.example:${vault.port}`,
      `localhost.evil.example:${vault.port}`,
      `127.0.0.1.nip.io:${vault.port}`,
      `0.0.0.0:${vault.port}`,
      `localhost:${vault.port + 1}`,
      `127.0.0.1:${vault.port + 1}`,
    ]) {
      const res = await rawHttp({
        port: vault.port,
        path: '/api/health',
        headers: { Host: badHost },
      })
      expect(res.status, `Host ${badHost} must be rejected`).toBe(403)
    }

    // 4. Foreign Origin and cross-loopback Origin mismatches strictly rejected with 403.
    for (const badOrigin of [
      'https://evil.example',
      `http://localhost.evil.example:${vault.port}`,
      `http://127.0.0.1:${vault.port}`, // mismatched against Host: localhost:<port>
      `http://localhost:${vault.port + 1}`,
      `https://localhost:${vault.port}`,
    ]) {
      const res = await rawHttp({
        port: vault.port,
        path: '/api/health',
        headers: {
          Host: `localhost:${vault.port}`,
          Origin: badOrigin,
        },
      })
      expect(res.status, `Origin ${badOrigin} must be rejected`).toBe(403)
    }

    // 5. Foreign, cross-loopback, credentialed, and malformed Referer headers strictly rejected with 403.
    for (const badReferer of [
      'https://evil.example/phish',
      `http://localhost.evil.example:${vault.port}/`,
      `http://127.0.0.1:${vault.port}/#identity`, // mismatched against Host: localhost:<port>
      `http://localhost:${vault.port + 1}/`,
      `https://localhost:${vault.port}/`,
      `http://user:pass@localhost:${vault.port}/`,
      'not-a-valid-url',
    ]) {
      const res = await rawHttp({
        port: vault.port,
        path: '/api/health',
        headers: {
          Host: `localhost:${vault.port}`,
          Referer: badReferer,
        },
      })
      expect(res.status, `Referer ${badReferer} must be rejected`).toBe(403)
    }
  })
})
