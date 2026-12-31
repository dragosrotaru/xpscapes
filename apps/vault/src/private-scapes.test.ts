import { execFile } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { pack, unpack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startNode, type RunningNode } from '../../node/src/app.ts'
import { REQUIRED_UI_FILES } from '../build-daemon.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { encodeB64 } from './lib/store.ts'

vi.setConfig({ testTimeout: 30_000 })

const execFileAsync = promisify(execFile)
const CLI_BIN = join(import.meta.dirname, '..', '..', '..', 'tooling', 'cli', 'src', 'bin.ts')
const UI_DIR = join(import.meta.dirname, '..', 'ui')
const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))

function makeSigner(key: TestKey): SignerAdapter {
  return {
    async sign({ bytes, namespace }) {
      return { key: key.publicKey, signature: key.sign(bytes, namespace) }
    },
  }
}

async function authedPost(app: RunningVaultApp, path: string, body: unknown, vaultSession?: string) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: {
      Origin: app.url,
      'X-XP-Token': app.csrfToken,
      ...(vaultSession ? { 'X-XP-Vault-Session': vaultSession } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

async function buildTestScape(title: string, sceneBody = '(scene (rings (radius 0.42)))\n') {
  const enc = new TextEncoder()
  return pack(
    new Map<string, Uint8Array<ArrayBuffer>>([
      ['scape.pal', enc.encode(`(scape "${title}" :language 2)\n`)],
      ['content/scene.pal', enc.encode(sceneBody)],
    ]),
  )
}

describe('Private & Shared .scape sealing, encrypted node sync, and 1-click decrypt-and-play', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-private-scapes-'))
  const stagedUiDir = join(workDir, 'ui')
  const rawViewerHtml =
    '<!doctype html><html lang="en"><head><title>Viewer</title></head><body><section id="open-file"><input id="pin"><details class="verification"><input id="trust"><input id="proof"><input id="later"></details><input id="file"><p id="notice"></p></section><script>/* viewer */</script></body></html>'

  let node: RunningNode
  let aliceVault: RunningVaultApp
  let bobVault: RunningVaultApp
  let charlieVault: RunningVaultApp
  let aliceSession = ''
  let bobSession = ''
  let charlieSession = ''
  let bobPerson = ''

  beforeAll(async () => {
    mkdirSync(stagedUiDir, { recursive: true })
    for (const file of REQUIRED_UI_FILES) {
      copyFileSync(join(UI_DIR, file), join(stagedUiDir, file))
    }
    writeFileSync(join(stagedUiDir, 'viewer.html'), rawViewerHtml, 'utf8')

    node = await startNode({
      dataDir: join(workDir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })

    const aliceSk = testKey('sk-ed25519')
    const bobSk = testKey('sk-ed25519')
    const charlieSk = testKey('sk-ed25519')

    const aliceLog = [await inception([aliceSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const bobLog = [await inception([bobSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const charlieLog = [await inception([charlieSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]

    const vb = await verifyLog(bobLog)
    if (vb.status !== 'valid') throw new Error('Bob log invalid')
    bobPerson = vb.state.person

    aliceVault = await startVaultApp({
      homeDir: join(workDir, 'alice-home'),
      host: '127.0.0.1',
      port: 0,
      uiDir: stagedUiDir,
      signer: makeSigner(aliceSk),
      scryptN: 1024,
    })
    bobVault = await startVaultApp({
      homeDir: join(workDir, 'bob-home'),
      host: '127.0.0.1',
      port: 0,
      uiDir: stagedUiDir,
      signer: makeSigner(bobSk),
      scryptN: 1024,
    })
    charlieVault = await startVaultApp({
      homeDir: join(workDir, 'charlie-home'),
      host: '127.0.0.1',
      port: 0,
      uiDir: stagedUiDir,
      signer: makeSigner(charlieSk),
      scryptN: 1024,
    })

    for (const [vault, log, name] of [
      [aliceVault, aliceLog, 'Alice'],
      [bobVault, bobLog, 'Bob'],
      [charlieVault, charlieLog, 'Charlie'],
    ] as const) {
      expect(
        (
          await authedPost(vault, '/api/identity/import', {
            log: toWire(log),
            displayName: name,
            primaryKeyPath: `/virtual/${name.toLowerCase()}_sk`,
          })
        ).status,
      ).toBe(200)
      expect((await authedPost(vault, '/api/identity/register-node', { nodeUrl: node.url })).status).toBe(200)
    }

    const aliceSetup = await authedPost(aliceVault, '/api/vault/setup', {
      primarySecret: 'alice-primary-scape-secret!',
      recoverySecret: 'alice-recovery-scape-secret!',
    })
    expect(aliceSetup.status).toBe(201)
    aliceSession = ((await aliceSetup.json()) as { sessionToken: string }).sessionToken

    const bobSetup = await authedPost(bobVault, '/api/vault/setup', {
      primarySecret: 'bob-primary-scape-secret!',
      recoverySecret: 'bob-recovery-scape-secret!',
    })
    expect(bobSetup.status).toBe(201)
    bobSession = ((await bobSetup.json()) as { sessionToken: string }).sessionToken

    const charlieSetup = await authedPost(charlieVault, '/api/vault/setup', {
      primarySecret: 'charlie-primary-scape-secret!',
      recoverySecret: 'charlie-recovery-scape-secret!',
    })
    expect(charlieSetup.status).toBe(201)
    charlieSession = ((await charlieSetup.json()) as { sessionToken: string }).sessionToken

    // Bob signs his Identity & PQ Vault Card; Alice imports Bob so she can share private Scapes with him by identity.
    const bobCardRes = await authedPost(bobVault, '/api/identity/card/sign', {})
    expect(bobCardRes.status).toBe(200)
    const bobCard = await bobCardRes.json()
    const importBobRes = await authedPost(aliceVault, '/api/contacts/import-card', {
      card: bobCard,
      displayName: 'Bob',
    })
    expect(importBobRes.status).toBe(201)
  })

  afterAll(async () => {
    await Promise.all([node?.stop(), aliceVault?.stop(), bobVault?.stop(), charlieVault?.stop()])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('seals a Private (Only Me) .scape via scapeBase64 and filePath, enforces strict validation, and plays it back cleanly', async () => {
    const packed = await buildTestScape('Midnight Study')
    const scapePath = join(workDir, 'midnight-study.scape')
    writeFileSync(scapePath, packed.data)

    // Session file exists with strict 0600 permissions while unlocked, bound to port + homeDir, and excluded from backups.
    const sessionFilePath = join(aliceVault.homeDir, 'vault-session.json')
    expect(existsSync(sessionFilePath)).toBe(true)
    expect(statSync(sessionFilePath).mode & 0o777).toBe(0o600)
    const sessionRecord = JSON.parse(readFileSync(sessionFilePath, 'utf8')) as { port: number; homeDir: string }
    expect(sessionRecord.port).toBe(aliceVault.port)
    expect(sessionRecord.homeDir).toBe(aliceVault.homeDir)

    const backupRes = await authedPost(aliceVault, '/api/backup/create', {})
    expect(backupRes.status).toBe(201)
    const backup = (await backupRes.json()) as { manifest: { files: Array<{ path: string }> } }
    expect(backup.manifest.files.some((f) => f.path.includes('vault-session'))).toBe(false)

    // 1. Seal via filePath (Private / Only Me)
    const sealFileRes = await authedPost(
      aliceVault,
      '/api/vault/seal-scape',
      {
        filePath: scapePath,
        visibility: 'private',
      },
      aliceSession,
    )
    expect(sealFileRes.status).toBe(201)
    const sealedPrivate = (await sealFileRes.json()) as {
      id: string
      kind: string
      visibility: string
      scapeTitle: string
      label: string
      manifest: string
      ciphertextId: string
      envelopeId: string
      recipients: string[]
      recipientPersons: string[]
      syncedNodes: string[]
    }
    expect(sealedPrivate.kind).toBe('scape')
    expect(sealedPrivate.visibility).toBe('private')
    expect(sealedPrivate.scapeTitle).toBe('Midnight Study')
    expect(sealedPrivate.label).toBe('Midnight Study')
    expect(sealedPrivate.manifest).toBe(packed.id)
    expect(sealedPrivate.ciphertextId).toMatch(/^cipher1:[0-9a-f]{64}$/)
    expect(sealedPrivate.envelopeId).toMatch(/^env1:[0-9a-f]{64}$/)
    expect(sealedPrivate.recipients).toHaveLength(1)
    expect(sealedPrivate.recipientPersons).toEqual([])
    expect(sealedPrivate.syncedNodes).toEqual([])

    // 2. One-click decrypt-and-play via POST /api/vault/play-scape
    const playRes = await authedPost(aliceVault, '/api/vault/play-scape', { itemId: sealedPrivate.id }, aliceSession)
    expect(playRes.status).toBe(200)
    const playable = (await playRes.json()) as {
      viewerUrl: string
      fileName: string
      title: string
      manifest: string
      packageBase64: string
      ciphertextId: string
      envelopeId: string
      fileCount: number
      visibility: string
      itemId: string
    }
    expect(playable.viewerUrl).toBe('/viewer.html')
    expect(playable.fileName).toBe('midnight-study.scape')
    expect(playable.title).toBe('Midnight Study')
    expect(playable.manifest).toBe(packed.id)
    expect(playable.fileCount).toBe(2)
    expect(playable.visibility).toBe('private')
    expect(playable.itemId).toBe(sealedPrivate.id)

    const decryptedBytes = new Uint8Array(Buffer.from(playable.packageBase64, 'base64'))
    expect(decryptedBytes).toEqual(packed.data)
    const verifiedUnpack = await unpack(decryptedBytes, playable.manifest)
    expect(verifiedUnpack.id).toBe(packed.id)

    // 3. Seal via scapeBase64 with custom label
    const sealB64Res = await authedPost(
      aliceVault,
      '/api/vault/seal-scape',
      {
        scapeBase64: encodeB64(packed.data),
        label: 'Midnight Study (Studio Draft)',
      },
      aliceSession,
    )
    expect(sealB64Res.status).toBe(201)
    const sealedB64 = (await sealB64Res.json()) as { label: string; scapeTitle: string; visibility: string }
    expect(sealedB64.label).toBe('Midnight Study (Studio Draft)')
    expect(sealedB64.scapeTitle).toBe('Midnight Study')
    expect(sealedB64.visibility).toBe('private')

    // 4. Reject invalid inputs cleanly
    // Symlink file rejected
    const symlinkPath = join(workDir, 'link.scape')
    symlinkSync(scapePath, symlinkPath)
    expect(
      (await authedPost(aliceVault, '/api/vault/seal-scape', { filePath: symlinkPath }, aliceSession)).status,
    ).toBe(400)

    // Symlinked ancestor directory rejected
    const realSubdir = join(workDir, 'real-dir')
    mkdirSync(realSubdir, { recursive: true })
    writeFileSync(join(realSubdir, 'nested.scape'), packed.data)
    const symlinkDir = join(workDir, 'sym-dir')
    symlinkSync(realSubdir, symlinkDir)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          { filePath: join(symlinkDir, 'nested.scape') },
          aliceSession,
        )
      ).status,
    ).toBe(400)

    // Relative path and raw '..' segments rejected
    expect(
      (await authedPost(aliceVault, '/api/vault/seal-scape', { filePath: 'midnight-study.scape' }, aliceSession))
        .status,
    ).toBe(400)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          { filePath: `${workDir}/real-dir/../midnight-study.scape` },
          aliceSession,
        )
      ).status,
    ).toBe(400)

    // Non-.scape extension rejected
    const txtPath = join(workDir, 'notes.txt')
    writeFileSync(txtPath, 'hello')
    expect((await authedPost(aliceVault, '/api/vault/seal-scape', { filePath: txtPath }, aliceSession)).status).toBe(
      400,
    )

    // Corrupt non-archive bytes rejected
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          { scapeBase64: encodeB64(new TextEncoder().encode('not a scape')) },
          aliceSession,
        )
      ).status,
    ).toBe(400)

    // Both filePath and scapeBase64 rejected
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          { filePath: scapePath, scapeBase64: encodeB64(packed.data) },
          aliceSession,
        )
      ).status,
    ).toBe(400)

    // Private with recipients rejected; shared with no recipients rejected
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          { filePath: scapePath, visibility: 'private', recipientPersons: [bobPerson] },
          aliceSession,
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          { filePath: scapePath, visibility: 'shared', recipientPersons: [] },
          aliceSession,
        )
      ).status,
    ).toBe(400)

    // Auth boundaries: missing X-XP-Vault-Session -> 401; missing CSRF -> 403
    expect((await authedPost(aliceVault, '/api/vault/seal-scape', { filePath: scapePath })).status).toBe(401)
    expect((await authedPost(aliceVault, '/api/vault/play-scape', { itemId: sealedPrivate.id })).status).toBe(401)
    const noCsrf = await fetch(`${aliceVault.url}/api/vault/play-scape`, {
      method: 'POST',
      headers: { Origin: aliceVault.url, 'X-XP-Vault-Session': aliceSession, 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: sealedPrivate.id }),
    })
    expect(noCsrf.status).toBe(403)

    // Plain note item cannot be played as a .scape -> 400 and zero packageBase64 leaked
    const noteRes = await authedPost(
      aliceVault,
      '/api/vault/seal',
      { label: 'Plain Note', plaintextText: 'just a secret note' },
      aliceSession,
    )
    expect(noteRes.status).toBe(201)
    const noteItem = (await noteRes.json()) as { id: string }
    const playNoteRes = await authedPost(aliceVault, '/api/vault/play-scape', { itemId: noteItem.id }, aliceSession)
    expect(playNoteRes.status).toBe(400)
    expect(((await playNoteRes.json()) as Record<string, unknown>).packageBase64).toBeUndefined()
  })

  it('seals a Shared .scape for a contact by identity, syncs opaque blobs to apps/node with zero plaintext leakage, and lets only the recipient decrypt & play', async () => {
    const secretMarker = 'UNIQUE-SECRET-SOLO-MELODY-7749'
    const packed = await buildTestScape('Shared Horizon', `(scene (rings (radius 0.88)) ; ${secretMarker}\n)\n`)

    const sealRes = await authedPost(
      aliceVault,
      '/api/vault/seal-scape',
      {
        scapeBase64: encodeB64(packed.data),
        visibility: 'shared',
        recipientPersons: [bobPerson],
        syncNodeUrls: [node.url],
      },
      aliceSession,
    )
    expect(sealRes.status).toBe(201)
    const sharedItem = (await sealRes.json()) as {
      id: string
      kind: string
      visibility: string
      scapeTitle: string
      manifest: string
      ciphertextId: string
      envelopeId: string
      recipients: string[]
      recipientPersons: string[]
      syncedNodes: string[]
    }
    expect(sharedItem.kind).toBe('scape')
    expect(sharedItem.visibility).toBe('shared')
    expect(sharedItem.scapeTitle).toBe('Shared Horizon')
    expect(sharedItem.manifest).toBe(packed.id)
    expect(sharedItem.recipients).toHaveLength(2)
    expect(sharedItem.recipientPersons).toEqual([bobPerson])
    expect(sharedItem.syncedNodes).toEqual([node.url])

    // Node must have ZERO public repositories (/api/v1/repos empty) and ZERO plaintext in stored ciphertext blobs!
    const catalogRes = await fetch(`${node.url}/api/v1/catalog`)
    expect(catalogRes.status).toBe(200)
    const catalog = (await catalogRes.json()) as { repos: unknown[] }
    expect(catalog.repos).toEqual([])

    const cipherFetch = await fetch(`${node.url}/api/v1/vault/${encodeURIComponent(sharedItem.ciphertextId)}`)
    expect(cipherFetch.status).toBe(200)
    const rawCipherText = Buffer.from(await cipherFetch.arrayBuffer()).toString('latin1')
    expect(rawCipherText).not.toContain('Shared Horizon')
    expect(rawCipherText).not.toContain(secretMarker)
    expect(rawCipherText).not.toContain('XPSCAPE1')

    // Bob (remote recipient with NO local blobs) fetches opaque blobs from node, decrypts, verifies unpack(), and plays!
    const bobPlayRes = await authedPost(
      bobVault,
      '/api/vault/play-scape',
      {
        ciphertextId: sharedItem.ciphertextId,
        envelopeId: sharedItem.envelopeId,
        nodeUrl: node.url,
      },
      bobSession,
    )
    expect(bobPlayRes.status).toBe(200)
    const bobPlayable = (await bobPlayRes.json()) as {
      viewerUrl: string
      fileName: string
      title: string
      manifest: string
      packageBase64: string
    }
    expect(bobPlayable.viewerUrl).toBe('/viewer.html')
    expect(bobPlayable.fileName).toBe('shared-horizon.scape')
    expect(bobPlayable.title).toBe('Shared Horizon')
    expect(bobPlayable.manifest).toBe(packed.id)
    expect(new Uint8Array(Buffer.from(bobPlayable.packageBase64, 'base64'))).toEqual(packed.data)

    // Charlie (NOT a recipient) is refused (403) and receives zero plaintext bytes!
    const charliePlayRes = await authedPost(
      charlieVault,
      '/api/vault/play-scape',
      {
        ciphertextId: sharedItem.ciphertextId,
        envelopeId: sharedItem.envelopeId,
        nodeUrl: node.url,
      },
      charlieSession,
    )
    expect(charliePlayRes.status).toBe(403)
    expect(((await charliePlayRes.json()) as Record<string, unknown>).packageBase64).toBeUndefined()

    // Unknown recipient person -> 404
    const unknownPerson = `keylog1:${'9'.repeat(64)}`
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal-scape',
          {
            scapeBase64: encodeB64(packed.data),
            visibility: 'shared',
            recipientPersons: [unknownPerson],
          },
          aliceSession,
        )
      ).status,
    ).toBe(404)

    // Locking clears vault-session.json immediately and blocks seal-scape / play-scape with 423
    expect((await authedPost(aliceVault, '/api/vault/lock', {}, aliceSession)).status).toBe(200)
    expect(existsSync(join(aliceVault.homeDir, 'vault-session.json'))).toBe(false)
    expect(
      (await authedPost(aliceVault, '/api/vault/play-scape', { itemId: sharedItem.id }, aliceSession)).status,
    ).toBe(423)

    // Re-unlock Alice's vault and run real `xpscapes publish --share <bob> --node <node> --vault <aliceVault> --json`!
    const reUnlock = await authedPost(aliceVault, '/api/vault/unlock', { secret: 'alice-primary-scape-secret!' })
    expect(reUnlock.status).toBe(200)
    aliceSession = ((await reUnlock.json()) as { sessionToken: string }).sessionToken

    const cliScape = await buildTestScape('CLI Vault Bridge')
    const cliScapePath = join(workDir, 'cli-vault-bridge.scape')
    writeFileSync(cliScapePath, cliScape.data)

    const { stdout: cliStdout } = await execFileAsync(
      process.execPath,
      [CLI_BIN, 'publish', cliScapePath, '--share', bobPerson, '--node', node.url, '--vault', aliceVault.url, '--json'],
      {
        env: { ...process.env, XPSCAPES_HOME: aliceVault.homeDir },
      },
    )
    const cliResult = JSON.parse(cliStdout) as {
      visibility: string
      scapeTitle: string
      manifest: string
      ciphertextId: string
      envelopeId: string
      recipientCount: number
      syncedNodes: string[]
    }
    expect(cliResult.visibility).toBe('shared')
    expect(cliResult.scapeTitle).toBe('CLI Vault Bridge')
    expect(cliResult.manifest).toBe(cliScape.id)
    expect(cliResult.ciphertextId).toMatch(/^cipher1:[0-9a-f]{64}$/)
    expect(cliResult.envelopeId).toMatch(/^env1:[0-9a-f]{64}$/)
    expect(cliResult.recipientCount).toBe(2)
    expect(cliResult.syncedNodes).toEqual([node.url])

    // Confirm Bob can immediately decrypt & play what Alice sealed via CLI!
    const bobCliPlay = await authedPost(
      bobVault,
      '/api/vault/play-scape',
      {
        ciphertextId: cliResult.ciphertextId,
        envelopeId: cliResult.envelopeId,
        nodeUrl: node.url,
      },
      bobSession,
    )
    expect(bobCliPlay.status).toBe(200)
    const bobCliPlayable = (await bobCliPlay.json()) as { title: string; manifest: string; packageBase64: string }
    expect(bobCliPlayable.title).toBe('CLI Vault Bridge')
    expect(bobCliPlayable.manifest).toBe(cliScape.id)
    expect(new Uint8Array(Buffer.from(bobCliPlayable.packageBase64, 'base64'))).toEqual(cliScape.data)

    // Node still has ZERO public repositories!
    const catalogAfterCli = (await (await fetch(`${node.url}/api/v1/catalog`)).json()) as { repos: unknown[] }
    expect(catalogAfterCli.repos).toEqual([])
  })

  it('renders 3-level visibility UI cleanly (obsidian design, zero blue buttons, zero "players" copy) and plays Private Scapes via /api/vault/play-scape in VM', async () => {
    const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8')
    const css = readFileSync(join(UI_DIR, 'styles.css'), 'utf8')
    const appJs = readFileSync(join(UI_DIR, 'app.js'), 'utf8')

    // 3-level visibility picker & Curated Venues label present
    expect(html).toContain('id="scape-visibility-picker"')
    expect(html).toContain('Private (Only Me)')
    expect(html).toContain('Shared with People')
    expect(html).toContain('Public (Signed Release)')
    expect(html).toContain('Curated Venues')
    expect(html).toContain('id="seal-scape-form"')
    expect(html).toContain('id="private-scapes-list"')

    // Design & copy discipline: dark obsidian, zero off-brand blue buttons, zero calling people "players"
    expect(css).toContain('--bg: #0c0c10')
    expect(css).toContain('--acid-green: #c1ff00')
    expect(css).not.toMatch(/#(?:007aff|0a84ff|2563eb|3b82f6|1d4ed8)/i)
    expect(html).not.toMatch(/\bplayers\b/i)
    expect(appJs).not.toMatch(/\bplayers\b/i)

    // Specificity regression guard: locked notice uses class before .hidden so .hidden cleanly hides it when unlocked!
    expect(html).toContain('id="private-scape-locked-notice" class="warning-box private-locked-notice hidden"')
    expect(css).not.toContain('#private-scape-locked-notice {')
    const noticeIdx = css.indexOf('.private-locked-notice {')
    const hiddenIdx = css.indexOf('.hidden {')
    expect(noticeIdx).toBeGreaterThan(-1)
    expect(hiddenIdx).toBeGreaterThan(noticeIdx)

    // VM test: clicking Play on a Private Scape in #vault-items calls POST /api/vault/play-scape and hands off { file, pin }!
    type Listener = (event?: unknown) => void
    class MockClassList {
      private readonly set = new Set<string>()
      constructor(init: readonly string[] = []) {
        for (const c of init) this.set.add(c)
      }
      add(...t: string[]) {
        for (const x of t) this.set.add(x)
      }
      remove(...t: string[]) {
        for (const x of t) this.set.delete(x)
      }
      toggle(t: string, f?: boolean) {
        if (f === undefined) {
          if (this.set.has(t)) {
            this.set.delete(t)
            return false
          }
          this.set.add(t)
          return true
        }
        if (f) this.set.add(t)
        else this.set.delete(t)
        return f
      }
      contains(t: string) {
        return this.set.has(t)
      }
    }
    class MockEl {
      id: string
      readonly tagName: string
      readonly classList: MockClassList
      readonly dataset: Record<string, string>
      readonly attrs = new Map<string, string>()
      readonly listeners = new Map<string, Listener[]>()
      readonly children: MockEl[] = []
      textContent = ''
      value = ''
      disabled = false
      hidden = false
      checked = false
      contentWindow: Record<string, unknown> | null = null
      constructor(tag: string, id = '', classes: readonly string[] = [], dataset: Record<string, string> = {}) {
        this.tagName = tag.toUpperCase()
        this.id = id
        this.classList = new MockClassList(classes)
        this.dataset = dataset
        if (this.tagName === 'IFRAME') this.contentWindow = { tag: 'private-frame-win' }
      }
      set className(val: string) {
        for (const c of val.split(/\s+/).filter(Boolean)) this.classList.add(c)
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v)
        if (k === 'id') this.id = v
        if (k === 'class') this.className = v
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null
      }
      addEventListener(type: string, fn: Listener) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      click() {
        for (const fn of this.listeners.get('click') ?? []) fn({ currentTarget: this })
      }
      append(...nodes: (MockEl | string)[]) {
        for (const n of nodes) if (typeof n !== 'string') this.children.push(n)
      }
      replaceChildren(...nodes: (MockEl | string)[]) {
        this.children.length = 0
        this.append(...nodes)
      }
      querySelectorAll() {
        return []
      }
      findAll(pred: (el: MockEl) => boolean): MockEl[] {
        const hits: MockEl[] = []
        if (pred(this)) hits.push(this)
        for (const c of this.children) hits.push(...c.findAll(pred))
        return hits
      }
    }

    const byId = new Map<string, MockEl>()
    const reg = (el: MockEl) => {
      if (el.id) byId.set(el.id, el)
      return el
    }
    const tabNames = ['identity', 'scapes', 'play', 'people', 'inbox', 'vault'] as const
    const tabs = tabNames.map((n, i) => new MockEl('button', '', i === 0 ? ['tab', 'active'] : ['tab'], { tab: n }))
    const panels = tabNames.map((n, i) =>
      reg(new MockEl('section', `tab-${n}`, i === 0 ? ['panel', 'active'] : ['panel'])),
    )
    const vaultItems = reg(new MockEl('div', 'vault-items', ['list']))
    const privateScapesList = reg(new MockEl('div', 'private-scapes-list', ['list']))
    const playStage = reg(new MockEl('div', 'play-stage', ['player-stage']))
    const playStatus = reg(new MockEl('div', 'play-handoff-status', ['play-status', 'hidden']))
    reg(new MockEl('div', 'play-unavailable-notice', ['warning-box', 'hidden']))
    reg(new MockEl('div', 'toast', ['toast', 'hidden']))

    const packed = await buildTestScape('Obsidian Echo')
    const playScapeCalls: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = []
    const windowListeners = new Map<string, Listener[]>()
    const mockLocation = { hash: '' }

    const apiData: Record<string, unknown> = {
      '/api/identity': {
        initialized: true,
        person: bobPerson,
        head: 'entry1:1',
        suites: [],
        homeDir: '/tmp',
        config: {},
      },
      '/api/doctor': { checks: [] },
      '/api/scapes/checkpoints': { checkpoints: [] },
      '/api/scapes/published': { projects: [] },
      '/api/nodes': { registryStatus: 'none', officialNodes: [], activeNodes: [], personalNodes: [] },
      '/api/contacts': { contacts: [], mets: [], withdraws: [], discoveries: [] },
      '/api/inbox': { follow: [], introduced: [], showcase: [], venues: [] },
      '/api/backup/list': { backupsDir: '/tmp', backups: [] },
      '/api/vault': {
        initialized: true,
        locked: false,
        publicKey: { id: 'vaultkey1:abc', suite: 'hybrid-mlkem1024-x25519@1' },
        wraps: [{ id: 'w1' }, { id: 'w2' }],
        retiredKeyIds: [],
        items: [
          {
            id: 'item-private-1',
            label: 'Obsidian Echo',
            scope: 'shared-scape',
            kind: 'scape',
            visibility: 'shared',
            scapeTitle: 'Obsidian Echo',
            manifest: packed.id,
            recipientPersons: [bobPerson],
            ciphertextId: `cipher1:${'a'.repeat(64)}`,
            envelopeId: `env1:${'b'.repeat(64)}`,
            cipherBytes: 2048,
            recipients: ['vaultkey1:self', 'vaultkey1:bob'],
            syncedNodes: ['https://ulysses.xpscapes.net'],
            createdAt: new Date().toISOString(),
          },
        ],
      },
    }

    const sandbox: Record<string, unknown> = {
      document: {
        getElementById: (id: string) => byId.get(id) ?? null,
        querySelector: (sel: string) => {
          if (sel === 'meta[name="xp-csrf"]') {
            const m = new MockEl('meta')
            m.setAttribute('content', 'csrf-private-test')
            return m
          }
          return null
        },
        querySelectorAll: (sel: string) => {
          if (sel === '.tab') return tabs
          if (sel === '.panel') return panels
          return []
        },
        createElement: (tag: string) => new MockEl(tag),
        createTextNode: (t: string) => t,
        addEventListener() {},
      },
      window: {
        location: mockLocation,
        addEventListener(type: string, fn: Listener) {
          const list = windowListeners.get(type) ?? []
          list.push(fn)
          windowListeners.set(type, list)
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      },
      fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        if (url === '/viewer.html' && init?.method === 'HEAD') {
          return { ok: true, status: 200, json: async () => ({}) }
        }
        if (url === '/api/vault/play-scape' && init?.method === 'POST') {
          playScapeCalls.push({
            body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
            headers: init.headers ?? {},
          })
          return {
            ok: true,
            status: 200,
            json: async () => ({
              viewerUrl: '/viewer.html',
              fileName: 'obsidian-echo.scape',
              title: 'Obsidian Echo',
              manifest: packed.id,
              packageBase64: encodeB64(packed.data),
            }),
          }
        }
        return { ok: true, status: 200, json: async () => apiData[url] ?? {} }
      },
      atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
      btoa: (bin: string) => Buffer.from(bin, 'binary').toString('base64'),
      File,
      Blob,
      Event,
      FormData,
      URL,
      setTimeout,
      clearTimeout,
    }
    sandbox.globalThis = sandbox

    vm.runInNewContext(appJs, sandbox)
    await new Promise((r) => setTimeout(r, 25))

    // Verify rendered Private Scape badges & Play button in #vault-items and #private-scapes-list
    const allBadges = vaultItems.findAll((el) => el.classList.contains('status-pill')).map((el) => el.textContent)
    expect(allBadges).toContain('Shared · 1 person')
    expect(allBadges).toContain('Synced · Ulysses')
    expect(privateScapesList.findAll((el) => el.dataset.action === 'play-vault-scape')).toHaveLength(1)

    const playBtn = vaultItems.findAll((el) => el.dataset.action === 'play-vault-scape')[0]
    expect(playBtn).toBeDefined()
    playBtn!.click()
    await new Promise((r) => setTimeout(r, 25))

    expect(playScapeCalls).toHaveLength(1)
    expect(playScapeCalls[0]!.body).toEqual({ itemId: 'item-private-1' })
    expect(playScapeCalls[0]!.headers['X-XP-Token']).toBe('csrf-private-test')
    expect(mockLocation.hash).toBe('play')

    // Simulate sandboxed opaque-origin viewer iframe sending xpscapes:ready -> verify { file, pin } handoff!
    const iframe = playStage.children[0]!
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    const receivedMessages: unknown[] = []
    const portListeners: Listener[] = []
    const mockPort = {
      addEventListener(type: string, fn: Listener) {
        if (type === 'message') portListeners.push(fn)
      },
      start() {},
      close() {},
      postMessage(msg: unknown) {
        receivedMessages.push(msg)
      },
    }
    for (const fn of windowListeners.get('message') ?? []) {
      fn({ origin: 'null', source: iframe.contentWindow, data: { type: 'xpscapes:ready' }, ports: [mockPort] })
    }
    expect(receivedMessages).toHaveLength(1)
    const openMsg = receivedMessages[0] as { type: string; file: File; pin: string; proof?: unknown; trust?: unknown }
    expect(openMsg.type).toBe('xpscapes:open')
    expect(openMsg.file).toBeInstanceOf(File)
    expect(openMsg.file.name).toBe('obsidian-echo.scape')
    expect(openMsg.pin).toBe(packed.id)
    expect(openMsg.proof).toBeUndefined()
    expect(openMsg.trust).toBeUndefined()

    for (const fn of portListeners) fn({ data: { type: 'xpscapes:opened' } })
    await new Promise((r) => setTimeout(r, 15))
    expect(playStatus.textContent).toContain('Obsidian Echo')
  })
})
