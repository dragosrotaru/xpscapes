import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })
import { startNode, type RunningNode } from '../../node/src/app.ts'
import { REPO_CREATE_NAMESPACE } from '../../node/src/modules/repos/_domain/policy.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { encodeB64 } from './lib/store.ts'
import { CHECKPOINT_GRANT, CHECKPOINT_ROTATION, folderName } from '@xpscapes/protocol/scope'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))

function makeSigner(key: TestKey): SignerAdapter {
  return {
    async sign({ bytes, namespace }) {
      return { key: key.publicKey, signature: key.sign(bytes, namespace) }
    },
  }
}

function runGit(cwd: string, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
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

describe('apps/vault local companion & end-to-end node integration', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-e2e-'))
  let node: RunningNode
  let aliceVault: RunningVaultApp
  let bobVault: RunningVaultApp
  let aliceVaultSession = ''
  let bobVaultSession = ''

  let aliceSk: TestKey
  let bobSk: TestKey
  let aliceGitKeyPath: string
  let aliceLog: Signed[]
  let bobLog: Signed[]
  let alicePerson: string
  let aliceHead: string

  beforeAll(async () => {
    node = await startNode({
      dataDir: join(workDir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })

    aliceSk = testKey('sk-ed25519')
    bobSk = testKey('sk-ed25519')

    aliceGitKeyPath = join(workDir, 'alice_git_key')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', aliceGitKeyPath])
    const aliceGitPub = keyLine(readFileSync(aliceGitKeyPath + '.pub', 'utf8'))
    const aliceGitTestKey: TestKey = {
      publicKey: aliceGitPub,
      sign(msg, ns) {
        const f = join(workDir, `m-${Date.now()}-${Math.random().toString(16).slice(2)}`)
        writeFileSync(f, msg)
        execFileSync('ssh-keygen', ['-Y', 'sign', '-f', aliceGitKeyPath, '-n', ns, f])
        const s = readFileSync(f + '.sig', 'utf8')
        rmSync(f, { force: true })
        rmSync(f + '.sig', { force: true })
        return s
      },
    }

    aliceLog = [await inception([aliceSk, aliceGitTestKey], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    bobLog = [await inception([bobSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]

    const va = await verifyLog(aliceLog)
    const vb = await verifyLog(bobLog)
    if (va.status !== 'valid' || vb.status !== 'valid') throw new Error('Test logs invalid.')
    alicePerson = va.state.person
    aliceHead = va.state.head

    aliceVault = await startVaultApp({
      homeDir: join(workDir, 'alice-home'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(aliceSk),
      scryptN: 1024,
    })
    bobVault = await startVaultApp({
      homeDir: join(workDir, 'bob-home'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(bobSk),
      scryptN: 1024,
    })
  })

  afterAll(async () => {
    await Promise.all([node?.stop(), aliceVault?.stop(), bobVault?.stop()])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('enforces strict local CSRF, Origin, Sec-Fetch-Site, zero-CORS, CSP, and 0700/0600 file permissions', async () => {
    // 1. HTML serves strict CSP, zero CORS, and embeds per-session CSRF token
    const homeRes = await fetch(`${aliceVault.url}/`)
    expect(homeRes.status).toBe(200)
    expect(homeRes.headers.get('access-control-allow-origin')).toBeNull()
    expect(homeRes.headers.get('x-frame-options')).toBe('DENY')
    expect(homeRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(homeRes.headers.get('content-security-policy')).toContain("script-src 'self'")
    const html = await homeRes.text()
    expect(html).toContain(aliceVault.csrfToken)
    expect(html).toContain('import-identity-form')
    expect(html).toContain('export-card-btn')
    expect(html).toContain('load-expressions-btn')
    expect(html).toContain('import-receipt-form')
    expect(html).toContain('discovery-peer-select')
    expect(html).toContain('discoveries-list')
    expect(html).not.toMatch(/\sonclick=/i)

    const appJsRes = await fetch(`${aliceVault.url}/app.js`)
    expect(appJsRes.status).toBe(200)
    const appJs = await appJsRes.text()
    expect(appJs).not.toContain('e.currentTarget.reset()')
    expect(appJs).not.toContain('innerHTML')
    expect(appJs).toContain('sourceTree')
    expect(appJs).toContain('policyVersion')
    expect(appJs).toContain('resolves')

    // 2. Foreign Origin -> 403
    const badOrigin = await fetch(`${aliceVault.url}/api/identity`, {
      headers: { Origin: 'https://evil.example' },
    })
    expect(badOrigin.status).toBe(403)

    // 3. Cross-site Sec-Fetch-Site -> 403
    const crossSite = await fetch(`${aliceVault.url}/api/identity`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    })
    expect(crossSite.status).toBe(403)

    // 4. POST without X-XP-Token -> 403
    const noToken = await fetch(`${aliceVault.url}/api/identity/config`, {
      method: 'POST',
      headers: { Origin: aliceVault.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Mallory' }),
    })
    expect(noToken.status).toBe(403)

    // 5. POST with wrong X-XP-Token -> 403
    const wrongToken = await fetch(`${aliceVault.url}/api/identity/config`, {
      method: 'POST',
      headers: { Origin: aliceVault.url, 'X-XP-Token': '0'.repeat(64), 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Mallory' }),
    })
    expect(wrongToken.status).toBe(403)

    // 6. Store permissions are strictly 0700 dirs and 0600 files
    expect(statSync(aliceVault.homeDir).mode & 0o777).toBe(0o700)
    const imp = await authedPost(aliceVault, '/api/identity/import', {
      log: toWire(aliceLog),
      displayName: 'Alice',
      primaryKeyPath: '/virtual/alice_sk',
    })
    expect(imp.status).toBe(200)
    expect(statSync(join(aliceVault.homeDir, 'identity', 'config.json')).mode & 0o777).toBe(0o600)
    expect(statSync(join(aliceVault.homeDir, 'identity', 'keylog.json')).mode & 0o777).toBe(0o600)
  })

  it('runs the full multi-user flow: identity -> node publish -> contacts & mutual discovery -> local inbox -> hybrid PQ vault sync', async () => {
    // 1. Bob imports identity; both Alice & Bob register on apps/node.
    expect(
      (
        await authedPost(bobVault, '/api/identity/import', {
          log: toWire(bobLog),
          displayName: 'Bob',
          primaryKeyPath: '/virtual/bob_sk',
        })
      ).status,
    ).toBe(200)

    expect((await authedPost(aliceVault, '/api/identity/register-node', { nodeUrl: node.url })).status).toBe(200)
    expect((await authedPost(bobVault, '/api/identity/register-node', { nodeUrl: node.url })).status).toBe(200)

    // 2. Alice creates repo on apps/node, pushes signed Git commit, uploads via body-authorized ticket, and publishes release 0.
    const policyBody = { owners: [alicePerson], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const project = 'project1:11111111111111111111111111111111'
    const releaseBranch = 'branch1:main'

    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'first-light',
      owner: alicePerson,
      branch: 'main',
      project,
      releaseBranch,
      policy,
    })
    const createRes = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeB64(createBytes),
        signer: {
          key: aliceSk.publicKey,
          keylog: aliceHead,
          signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(createRes.status).toBe(201)

    const srcDir = join(workDir, 'first-light-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', srcDir])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.signingkey', aliceGitKeyPath])).status).toBe(0)
    writeFileSync(join(srcDir, 'scape.pal'), '(scape "First Light Live" :language 2)\n')
    expect((await runGit(srcDir, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(srcDir, ['commit', '-m', 'First Light'])).status).toBe(0)
    const commitId = (await runGit(srcDir, ['rev-parse', 'HEAD'])).stdout.trim()
    const sourceTree = (await readWorkTree(srcDir, commitId)).tree
    expect((await runGit(srcDir, ['push', '--signed', `${node.url}/git/first-light.git`, 'main'])).status).toBe(0)

    const enc = new TextEncoder()
    const pkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "First Light Live" :language 2)\n')],
        [
          'content/words/swell.pal',
          enc.encode(
            '(define swell :length (bars 4) :depth (range 0 0.5 0.35 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n',
          ),
        ],
        ['content/scene.pal', enc.encode('(scene (rings (radius (swell))))\n')],
      ]),
    )
    const rel0: Release = {
      v: 1,
      kind: 'release',
      project,
      branch: releaseBranch,
      commit: { algorithm: 'sha1', id: commitId },
      sourceTree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    }
    const rel0Bytes = encodeRelease(rel0)
    const proof0 = {
      bytes: encodeB64(rel0Bytes),
      signatures: [
        { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(rel0Bytes, RELEASE_NAMESPACE) },
      ],
    }

    // Body-authorized upload ticket (no giant HTTP headers!) -> streaming PUT ?upload=<id> -> POST releases { proof }
    const ticketRes = await fetch(`${node.url}/api/v1/repos/first-light/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: proof0 }),
    })
    expect(ticketRes.status).toBe(201)
    const ticket = (await ticketRes.json()) as { upload: string; manifestHex: string }

    const putRes = await fetch(
      `${node.url}/api/v1/repos/first-light/packages/${ticket.manifestHex}.scape?upload=${ticket.upload}`,
      { method: 'PUT', body: Buffer.from(pkg.data) },
    )
    expect(putRes.status).toBe(201)

    // Reusing the same single-use ticket must be refused (403)
    const replayPut = await fetch(
      `${node.url}/api/v1/repos/first-light/packages/${ticket.manifestHex}.scape?upload=${ticket.upload}`,
      { method: 'PUT', body: Buffer.from(pkg.data) },
    )
    expect(replayPut.status).toBe(403)

    const pubRes = await fetch(`${node.url}/api/v1/repos/first-light/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: proof0 }),
    })
    expect(pubRes.status).toBe(201)
    const published = (await pubRes.json()) as { scapeUrl: string; proofUrl: string; trustUrl: string }

    // 3. Bob imports Alice from apps/node, records in-person met, previews real-name discovery, and enables discovery.
    const fetchedAlice = await authedPost(bobVault, '/api/contacts/fetch-node', {
      nodeUrl: node.url,
      person: alicePerson,
      displayName: 'Alice',
    })
    expect(fetchedAlice.status).toBe(201)

    const metRes = await authedPost(bobVault, '/api/contacts/met', {
      subject: alicePerson,
      channel: 'in-person',
    })
    expect(metRes.status).toBe(201)

    const previewRes = await authedPost(bobVault, '/api/contacts/discovery/preview', { peer: alicePerson })
    expect(previewRes.status).toBe(200)
    const preview = (await previewRes.json()) as { metInPerson: boolean; peerName: string; explanation: string }
    expect(preview.metInPerson).toBe(true)
    expect(preview.peerName).toBe('Alice')

    const discRes = await authedPost(bobVault, '/api/contacts/discovery', { peer: alicePerson })
    expect(discRes.status).toBe(201)

    // 4. Bob pulls node catalog into local choose() inbox -> Alice appears in Following; verifies & pins checkpoint.
    const pullRes = await authedPost(bobVault, '/api/inbox/pull-node', { nodeUrl: node.url })
    expect(pullRes.status).toBe(200)
    const inboxRes = await fetch(`${bobVault.url}/api/inbox`)
    const inbox = (await inboxRes.json()) as { follow: { title: string; author: string }[] }
    expect(inbox.follow.length).toBe(1)
    expect(inbox.follow[0]?.title).toBe('First Light Live')
    expect(inbox.follow[0]?.author).toBe(alicePerson)

    const listing = await authedPost(bobVault, '/api/scapes/catalog', { nodeUrl: node.url })
    expect(listing.status).toBe(200)
    const selected = (await listing.json()).repos.find(
      (repo: { name: string }) => repo.name === 'first-light.git',
    ).latest
    expect(selected.proofUrl).toBe(node.url + published.proofUrl.replace('/first-light/', '/first-light.git/'))
    expect(selected.trustUrl).toBe(node.url + published.trustUrl.replace('/first-light/', '/first-light.git/'))
    expect(selected.scapeUrl).toBe(node.url + '/api/v1/repos/first-light.git/packages/' + ticket.manifestHex + '.scape')
    const verifyRes = await authedPost(bobVault, '/api/scapes/verify-remote', {
      expected: {
        project: selected.project,
        branch: selected.branch,
        sequence: selected.sequence,
        id: selected.id,
        manifest: selected.manifest,
      },
      scapeUrl: selected.scapeUrl,
      proofUrl: selected.proofUrl,
      trustUrl: selected.trustUrl,
      accept: true,
    })
    expect(verifyRes.status).toBe(200)
    const verified = (await verifyRes.json()) as { verified: boolean; accepted: boolean; title: string }
    expect(verified.verified).toBe(true)
    expect(verified.accepted).toBe(true)
    expect(verified.title).toBe('First Light Live')

    // Local mute hides Alice on Bob's device with zero server call.
    expect((await authedPost(bobVault, '/api/inbox/mute', { author: alicePerson })).status).toBe(200)
    const mutedInbox = (await (await fetch(`${bobVault.url}/api/inbox`)).json()) as { follow: unknown[] }
    expect(mutedInbox.follow.length).toBe(0)

    // 5. Encrypted double-wrapped AEAD vault setup, session isolation, and hybrid ML-KEM-1024 + X25519 sync!
    // Daemon starts locked (423) and refuses identical primary/recovery secrets (400).
    expect((await authedPost(aliceVault, '/api/vault/seal', { label: 'Locked', plaintextText: 'nope' })).status).toBe(
      423,
    )
    expect(
      (
        await authedPost(aliceVault, '/api/vault/setup', {
          primarySecret: 'same-passphrase-123',
          recoverySecret: 'same-passphrase-123',
        })
      ).status,
    ).toBe(400)

    const aliceSetupRes = await authedPost(aliceVault, '/api/vault/setup', {
      primarySecret: 'alice-primary-secret-1!',
      recoverySecret: 'alice-recovery-secret-2!',
    })
    expect(aliceSetupRes.status).toBe(201)
    aliceVaultSession = ((await aliceSetupRes.json()) as { sessionToken: string }).sessionToken
    expect(aliceVaultSession).toMatch(/^[0-9a-f]{64}$/)

    const bobSetupRes = await authedPost(bobVault, '/api/vault/setup', {
      primarySecret: 'bob-primary-secret-1!',
      recoverySecret: 'bob-recovery-secret-2!',
    })
    expect(bobSetupRes.status).toBe(201)
    bobVaultSession = ((await bobSetupRes.json()) as { sessionToken: string }).sessionToken

    // Plaintext vault/keypair.json MUST NOT exist on disk; keystore.v1.json is AEAD encrypted (0600) with zero plaintext PKCS8!
    expect(existsSync(join(aliceVault.homeDir, 'vault', 'keypair.json'))).toBe(false)
    const keystorePath = join(aliceVault.homeDir, 'vault', 'keystore.v1.json')
    expect(statSync(keystorePath).mode & 0o777).toBe(0o600)
    const keystoreText = readFileSync(keystorePath, 'utf8')
    expect(keystoreText).not.toContain('x25519Pkcs8Base64')
    expect(keystoreText).not.toContain('mlkemPkcs8Base64')

    // Second local OS user scraping GET / gets CSRF token ONLY — NEVER vaultSessionToken! Calling /seal or /open without X-XP-Vault-Session -> 401!
    const scrapedHtml = await (await fetch(`${aliceVault.url}/`)).text()
    expect(scrapedHtml).not.toContain(aliceVaultSession)
    expect((await authedPost(aliceVault, '/api/vault/seal', { label: 'Hijack', plaintextText: 'stolen' })).status).toBe(
      401,
    )

    // Recovery wrap independently unlocks the vault and mints a fresh session token
    expect((await authedPost(aliceVault, '/api/vault/lock', {}, aliceVaultSession)).status).toBe(200)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/seal',
          { label: 'After Lock', plaintextText: 'nope' },
          aliceVaultSession,
        )
      ).status,
    ).toBe(423)
    const recoveryUnlock = await authedPost(aliceVault, '/api/vault/unlock', { secret: 'alice-recovery-secret-2!' })
    expect(recoveryUnlock.status).toBe(200)
    const unlockedJson = (await recoveryUnlock.json()) as {
      sessionToken: string
      unlockedVia: { kind: string }
    }
    expect(unlockedJson.unlockedVia.kind).toBe('recovery')
    aliceVaultSession = unlockedJson.sessionToken

    // Hybrid ML-KEM-1024 + X25519 private vault: Alice seals for Alice + Bob, syncs ciphertext to apps/node, Bob decrypts!
    const bobVaultStatus = (await (await fetch(`${bobVault.url}/api/vault`)).json()) as { publicKey: unknown }
    const sealRes = await authedPost(
      aliceVault,
      '/api/vault/seal',
      {
        label: 'Secret Unreleased Track',
        plaintextText: 'Hybrid ML-KEM-1024 + X25519 private scape notes!',
        extraRecipients: [bobVaultStatus.publicKey],
      },
      aliceVaultSession,
    )
    expect(sealRes.status).toBe(201)
    const sealedItem = (await sealRes.json()) as { id: string; ciphertextId: string; envelopeId: string }

    const syncRes = await authedPost(
      aliceVault,
      '/api/vault/sync-node',
      {
        itemId: sealedItem.id,
        nodeUrl: node.url,
      },
      aliceVaultSession,
    )
    expect(syncRes.status).toBe(200)

    // Bob has neither blob locally -> fetches opaque cipher1: & env1: from apps/node and decrypts!
    const bobOpenRes = await authedPost(
      bobVault,
      '/api/vault/open',
      {
        ciphertextId: sealedItem.ciphertextId,
        envelopeId: sealedItem.envelopeId,
        nodeUrl: node.url,
      },
      bobVaultSession,
    )
    expect(bobOpenRes.status).toBe(200)
    const bobOpened = (await bobOpenRes.json()) as { plaintextText: string }
    expect(bobOpened.plaintextText).toBe('Hybrid ML-KEM-1024 + X25519 private scape notes!')
  })

  it('closes V1: checkpoints pin policy, enforce checkpointMoves + segment rules, and use shared folderName', () => {
    expect(folderName('project1:abc')).toBe('project1%3Aabc')
    expect(folderName('PROJECT1:ABC')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(folderName('PROJECT1:ABC')).not.toBe(folderName('project1:abc'))
    expect(folderName('a'.repeat(101))).toMatch(/^sha256-[0-9a-f]{64}$/)

    const repo = new CheckpointsRepo(join(workDir, 'cp-v1-test'))
    const p1 = 'policy1:' + '1'.repeat(64)
    const p2 = 'policy1:' + '2'.repeat(64)
    const id0 = 'stmt1:' + 'a'.repeat(64)
    const id1 = 'stmt1:' + 'b'.repeat(64)
    const idConflict = 'stmt1:' + 'c'.repeat(64)
    const rot1 = 'stmt1:' + 'd'.repeat(64)
    const seg1 = 'stmt1:' + 'e'.repeat(64)
    const seg2 = 'stmt1:' + 'f'.repeat(64)
    const m = 'sha256:' + '9'.repeat(64)

    repo.save('project1:alpha', 'branch1:main', {
      project: 'project1:alpha',
      branch: 'branch1:main',
      policy: p1,
      id: id0,
      sequence: 0,
      rotation: null,
      segment: null,
      manifest: m,
      updatedAt: new Date().toISOString(),
    })
    repo.save('project1:alpha', 'branch1:main', {
      project: 'project1:alpha',
      branch: 'branch1:main',
      policy: p1,
      id: id1,
      sequence: 1,
      rotation: null,
      segment: null,
      manifest: m,
      updatedAt: new Date().toISOString(),
    })
    // Rollback refused (checkpointMoves G2)
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p1,
        id: id0,
        sequence: 0,
        rotation: null,
        segment: null,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/older and cannot replace it/)
    // Same-sequence conflict refused (checkpointMoves G3)
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p1,
        id: idConflict,
        sequence: 1,
        rotation: null,
        segment: null,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/conflict/)
    // Plain <-> scoped grant move refused (checkpointMoves G1)
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p1,
        id: idConflict,
        sequence: 2,
        rotation: null,
        segment: seg1,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(CHECKPOINT_GRANT)
    // Policy swap within same segment refused
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p2,
        id: idConflict,
        sequence: 2,
        rotation: null,
        segment: null,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/Checkpoint policy changed without an ownership change/)

    // Scoped segment transition allows a new delegate policy with rotation: null, while refusing rotation -> null inside one segment (G4)
    const scopedRepo = new CheckpointsRepo(join(workDir, 'cp-scoped-test'))
    scopedRepo.save('software:demo', 'main', {
      project: 'software:demo',
      branch: 'main',
      policy: p1,
      id: id0,
      sequence: 0,
      rotation: rot1,
      segment: seg1,
      manifest: m,
      updatedAt: new Date().toISOString(),
    })
    expect(() =>
      scopedRepo.save('software:demo', 'main', {
        project: 'software:demo',
        branch: 'main',
        policy: p1,
        id: id1,
        sequence: 1,
        rotation: null,
        segment: seg1,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(CHECKPOINT_ROTATION)
    scopedRepo.save('software:demo', 'main', {
      project: 'software:demo',
      branch: 'main',
      policy: p2,
      id: id1,
      sequence: 1,
      rotation: null,
      segment: seg2,
      manifest: m,
      updatedAt: new Date().toISOString(),
    })
    expect(scopedRepo.get('software:demo', 'main')).toMatchObject({ segment: seg2, policy: p2, rotation: null })

    // Tampered checkpoint file naming a different project/branch is refused on read
    const cpFile = join(
      workDir,
      'cp-v1-test',
      'releases',
      folderName('project1:alpha'),
      folderName('branch1:main'),
      'checkpoint.json',
    )
    const raw = JSON.parse(readFileSync(cpFile, 'utf8')) as Record<string, unknown>
    expect(repo.list()).toHaveLength(1)
    expect(repo.list()[0]?.policy).toBe(p1)

    writeFileSync(cpFile, JSON.stringify({ ...raw, project: 'project1:other' }))
    expect(() => repo.get('project1:alpha', 'branch1:main')).toThrow(/mismatch/)
    expect(repo.list()).toEqual([])

    // Strict 9-field fail-closed rule: missing/empty policy, rotation, or segment, invalid prefixes, extra fields, or broken JSON -> 409
    const withoutPolicy = { ...raw }
    delete withoutPolicy.policy
    const withoutRotation = { ...raw }
    delete withoutRotation.rotation
    const withoutSegment = { ...raw }
    delete withoutSegment.segment
    for (const badOnDisk of [
      JSON.stringify(withoutPolicy),
      JSON.stringify(withoutRotation),
      JSON.stringify(withoutSegment),
      JSON.stringify({ ...raw, rotation: 'not-a-stmt' }),
      JSON.stringify({ ...raw, segment: 'not-a-stmt' }),
      JSON.stringify({ ...raw, policy: '' }),
      JSON.stringify({ ...raw, policy: 'not-a-policy' }),
      JSON.stringify({ ...raw, id: 'not-a-stmt' }),
      JSON.stringify({ ...raw, manifest: 'not-a-manifest' }),
      JSON.stringify({ ...raw, updatedAt: '' }),
      JSON.stringify({ ...raw, extra: 'unexpected' }),
      '{corrupt json',
    ]) {
      writeFileSync(cpFile, badOnDisk)
      expect(() => repo.get('project1:alpha', 'branch1:main')).toThrow(/Malformed checkpoint/)
      try {
        repo.get('project1:alpha', 'branch1:main')
        throw new Error('Expected 409')
      } catch (err) {
        expect((err as { status?: number }).status).toBe(409)
      }
      // save() also fails closed instead of overwriting a malformed checkpoint
      expect(() =>
        repo.save('project1:alpha', 'branch1:main', {
          project: 'project1:alpha',
          branch: 'branch1:main',
          policy: p1,
          id: idConflict,
          sequence: 2,
          rotation: null,
          segment: null,
          manifest: m,
          updatedAt: new Date().toISOString(),
        }),
      ).toThrow(/Malformed checkpoint/)
      expect(repo.list()).toEqual([])
    }

    // Saving a checkpoint missing a valid policy1:/stmt1:/sha256:/updatedAt is rejected immediately
    const freshRepo = new CheckpointsRepo(join(workDir, 'cp-strict-save'))
    expect(() =>
      freshRepo.save('project1:beta', 'branch1:main', {
        project: 'project1:beta',
        branch: 'branch1:main',
        policy: '',
        id: id0,
        sequence: 0,
        rotation: null,
        segment: null,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/policy1:/)

    // Shared protocol folderName edge cases (`''`, `'.'`, `'..'`, Windows device, >100 encoded chars)
    expect(folderName('')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(folderName('.')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(folderName('..')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(folderName('con')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(folderName('a' + ':'.repeat(34))).toMatch(/^sha256-[0-9a-f]{64}$/)
  })

  it('maintains Contract 1 CLI interop (identity/{config,keylog}, canonical {displayName, log} contacts) and PQ contact card seal-to-person', async () => {
    const bobId = (await (await fetch(`${bobVault.url}/api/identity`)).json()) as { person: string }
    const bobPerson = bobId.person

    // 1. Unsigned card (no vaultKeyBinding) MUST be rejected before touching disk
    const unsignedCardRes = await fetch(`${bobVault.url}/api/identity/card`)
    expect(unsignedCardRes.status).toBe(200)
    const unsignedCard = (await unsignedCardRes.json()) as {
      person: string
      displayName: string
      log: unknown[]
      vaultPublicKey: { id: string }
      vaultKeyBinding: unknown
    }
    expect(unsignedCard.vaultKeyBinding).toBeNull()
    expect(
      (
        await authedPost(aliceVault, '/api/contacts/import-card', {
          card: unsignedCard,
          displayName: 'Unsigned Bob',
        })
      ).status,
    ).toBe(400)

    // Bob signs his Public Identity & PQ Vault Card via hardware key -> GET /api/identity/card now serves the cached binding
    const bobCardRes = await authedPost(bobVault, '/api/identity/card/sign', {})
    expect(bobCardRes.status).toBe(200)
    const bobCard = (await bobCardRes.json()) as {
      person: string
      displayName: string
      log: unknown[]
      vaultPublicKey: { id: string }
      vaultKeyBinding: unknown
    }
    expect(bobCard.person).toBe(bobPerson)
    expect(bobCard.vaultPublicKey.id).toMatch(/^vaultkey1:/)
    expect(bobCard.vaultKeyBinding).toBeTruthy()

    // MITM key-substitution attack: swapping vaultPublicKey with Alice's key while keeping Bob's log & binding MUST fail!
    const aliceVaultStatus = (await (await fetch(`${aliceVault.url}/api/vault`)).json()) as { publicKey: unknown }
    expect(
      (
        await authedPost(aliceVault, '/api/contacts/import-card', {
          card: { ...bobCard, vaultPublicKey: aliceVaultStatus.publicKey },
          displayName: 'MITM Bob',
        })
      ).status,
    ).toBe(400)

    // Mismatched person ID on card must be refused BEFORE saving to disk
    const badCardRes = await authedPost(aliceVault, '/api/contacts/import-card', {
      card: { ...bobCard, person: 'keylog1:' + '0'.repeat(64) },
      displayName: 'Imposter Bob',
    })
    expect(badCardRes.status).toBe(400)
    const aliceContactsBefore = (await (await fetch(`${aliceVault.url}/api/contacts`)).json()) as {
      contacts: Array<{ person: string }>
    }
    expect(aliceContactsBefore.contacts.some((c) => c.person === bobPerson)).toBe(false)

    // Card carrying only legacy `keylog` (no canonical `log`) MUST be rejected (400)
    const legacyCard = {
      person: bobCard.person,
      displayName: bobCard.displayName,
      keylog: bobCard.log,
      vaultPublicKey: bobCard.vaultPublicKey,
      vaultKeyBinding: bobCard.vaultKeyBinding,
    }
    expect(
      (
        await authedPost(aliceVault, '/api/contacts/import-card', {
          card: legacyCard,
          displayName: 'Legacy Bob',
        })
      ).status,
    ).toBe(400)

    // Valid card import stores ONLY canonical { displayName, log } (zero legacy `keylog` or `label` fields!)
    const importRes = await authedPost(aliceVault, '/api/contacts/import-card', {
      card: bobCard,
      displayName: 'Bob PQ',
    })
    expect(importRes.status).toBe(201)
    const contactFile = JSON.parse(
      readFileSync(join(aliceVault.homeDir, 'contacts', `${bobPerson.slice('keylog1:'.length)}.json`), 'utf8'),
    ) as Record<string, unknown> & { displayName?: string; log?: unknown[]; vaultPublicKey?: { id: string } }
    expect(contactFile.displayName).toBe('Bob PQ')
    expect(Array.isArray(contactFile.log) && contactFile.log.length > 0).toBe(true)
    expect(Object.hasOwn(contactFile, 'keylog')).toBe(false)
    expect(Object.hasOwn(contactFile, 'label')).toBe(false)
    expect(contactFile.vaultPublicKey?.id).toBe(bobCard.vaultPublicKey.id)

    // 2. Alice seals a private item using ONLY recipientPersons: [bobPerson] -> syncs to node -> Bob opens it!
    const sealByPerson = await authedPost(
      aliceVault,
      '/api/vault/seal',
      {
        label: 'Card-Shared Secret',
        plaintextText: 'Sealed directly to Bob via imported PQ Identity Card!',
        recipientPersons: [bobPerson],
      },
      aliceVaultSession,
    )
    expect(sealByPerson.status).toBe(201)
    const sealed = (await sealByPerson.json()) as { id: string; ciphertextId: string; envelopeId: string }
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/sync-node',
          { itemId: sealed.id, nodeUrl: node.url },
          aliceVaultSession,
        )
      ).status,
    ).toBe(200)
    const bobOpen = await authedPost(
      bobVault,
      '/api/vault/open',
      {
        ciphertextId: sealed.ciphertextId,
        envelopeId: sealed.envelopeId,
        nodeUrl: node.url,
      },
      bobVaultSession,
    )
    expect(bobOpen.status).toBe(200)
    expect(((await bobOpen.json()) as { plaintextText: string }).plaintextText).toBe(
      'Sealed directly to Bob via imported PQ Identity Card!',
    )

    // Attempting to REMOVE Bob via /api/vault/rewrap MUST be refused (400) because rewrap keeps the same content key!
    const badRewrap = await authedPost(
      aliceVault,
      '/api/vault/rewrap',
      {
        itemId: sealed.id,
        recipientPersons: [],
      },
      aliceVaultSession,
    )
    expect(badRewrap.status).toBe(400)

    // Re-wrap keeping Bob (superset) still succeeds without altering cipher1:
    const keepRewrap = await authedPost(
      aliceVault,
      '/api/vault/rewrap',
      {
        itemId: sealed.id,
        recipientPersons: [bobPerson],
      },
      aliceVaultSession,
    )
    expect(keepRewrap.status).toBe(200)
    expect(((await keepRewrap.json()) as { ciphertextId: string }).ciphertextId).toBe(sealed.ciphertextId)

    // True REKEY for Alice ONLY generates a brand-new symmetric content key (NEW cipher1: AND NEW env1:)!
    const rekeyRes = await authedPost(
      aliceVault,
      '/api/vault/rekey',
      {
        itemId: sealed.id,
        recipientPersons: [],
      },
      aliceVaultSession,
    )
    expect(rekeyRes.status).toBe(200)
    const rekeyed = (await rekeyRes.json()) as {
      item: { id: string; ciphertextId: string; envelopeId: string; rekeyedFrom?: string }
      previousCiphertextId: string
      note: string
    }
    expect(rekeyed.previousCiphertextId).toBe(sealed.ciphertextId)
    expect(rekeyed.item.ciphertextId).not.toBe(sealed.ciphertextId)
    expect(rekeyed.item.envelopeId).not.toBe(sealed.envelopeId)
    expect(rekeyed.item.rekeyedFrom).toBe(sealed.ciphertextId)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/sync-node',
          { itemId: sealed.id, nodeUrl: node.url },
          aliceVaultSession,
        )
      ).status,
    ).toBe(200)
    const aliceReopened = await authedPost(aliceVault, '/api/vault/open', { itemId: sealed.id }, aliceVaultSession)
    expect(aliceReopened.status).toBe(200)
    expect(((await aliceReopened.json()) as { plaintextText: string }).plaintextText).toBe(
      'Sealed directly to Bob via imported PQ Identity Card!',
    )
    const bobRevokedOpen = await authedPost(
      bobVault,
      '/api/vault/open',
      {
        ciphertextId: rekeyed.item.ciphertextId,
        envelopeId: rekeyed.item.envelopeId,
        nodeUrl: node.url,
      },
      bobVaultSession,
    )
    expect(bobRevokedOpen.status).toBeGreaterThanOrEqual(400)

    // UX-10: Missing or wrong currentSecret MUST fail 401 on rotate-key and wrap mutations!
    expect((await authedPost(aliceVault, '/api/vault/rotate-key', {}, aliceVaultSession)).status).toBe(401)
    expect(
      (await authedPost(aliceVault, '/api/vault/rotate-key', { currentSecret: 'wrong-passphrase!' }, aliceVaultSession))
        .status,
    ).toBe(401)

    // Rotating Alice's PQ vault keypair moves the old key into encrypted retired[] while keeping old items readable!
    const beforeRotate = (await (await fetch(`${aliceVault.url}/api/vault`)).json()) as { publicKey: { id: string } }
    const rotRes = await authedPost(
      aliceVault,
      '/api/vault/rotate-key',
      { currentSecret: 'alice-primary-secret-1!' },
      aliceVaultSession,
    )
    expect(rotRes.status).toBe(200)
    const rotated = (await rotRes.json()) as {
      previousKeyId: string
      publicKey: { id: string }
      retiredKeyIds: string[]
    }
    expect(rotated.previousKeyId).toBe(beforeRotate.publicKey.id)
    expect(rotated.publicKey.id).not.toBe(beforeRotate.publicKey.id)
    expect(rotated.retiredKeyIds).toContain(beforeRotate.publicKey.id)
    const afterRotateOpen = await authedPost(aliceVault, '/api/vault/open', { itemId: sealed.id }, aliceVaultSession)
    expect(afterRotateOpen.status).toBe(200)
    expect(((await afterRotateOpen.json()) as { plaintextText: string }).plaintextText).toBe(
      'Sealed directly to Bob via imported PQ Identity Card!',
    )

    // Minimum-2-wraps guard + UX-10 currentSecret check + adding/removing a 3rd wrap cleanly
    const wrapsBefore = ((await (await fetch(`${aliceVault.url}/api/vault`)).json()) as { wraps: { id: string }[] })
      .wraps
    expect(wrapsBefore.length).toBe(2)
    expect(
      (await authedPost(aliceVault, '/api/vault/wraps/remove', { wrapId: wrapsBefore[0]!.id }, aliceVaultSession))
        .status,
    ).toBe(401)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/wraps/remove',
          { currentSecret: 'alice-primary-secret-1!', wrapId: wrapsBefore[0]!.id },
          aliceVaultSession,
        )
      ).status,
    ).toBe(400)
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/wraps/add',
          { secret: 'alice-third-device-wrap-3!', kind: 'device', label: 'No Current Secret' },
          aliceVaultSession,
        )
      ).status,
    ).toBe(401)
    const addedWrap = await authedPost(
      aliceVault,
      '/api/vault/wraps/add',
      {
        currentSecret: 'alice-primary-secret-1!',
        secret: 'alice-third-device-wrap-3!',
        kind: 'device',
        label: 'Hardware Keychain Wrap',
      },
      aliceVaultSession,
    )
    expect(addedWrap.status).toBe(201)
    const newWrapId = ((await addedWrap.json()) as { wrap: { id: string } }).wrap.id
    expect(
      (
        await authedPost(
          aliceVault,
          '/api/vault/wraps/remove',
          { currentSecret: 'alice-primary-secret-1!', wrapId: newWrapId },
          aliceVaultSession,
        )
      ).status,
    ).toBe(200)

    // 3. Contract 1 CLI identity/config.json strict schema round-trip + label-only contact guard
    const cliConfig = JSON.parse(readFileSync(join(aliceVault.homeDir, 'identity', 'config.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const allowedCliKeys = new Set(['person', 'label', 'primaryKeyPath', 'backupKeyPath', 'pqKeyPath', 'nodes'])
    for (const k of Object.keys(cliConfig)) {
      expect(allowedCliKeys.has(k)).toBe(true)
    }
    expect(cliConfig.person).toBe(alicePerson)
    expect(Array.isArray(cliConfig.nodes)).toBe(true)

    // Legacy contact file with only `label` + `keylog` (no `displayName`/`log`) MUST NOT be read; canonical CLI contact MUST list cleanly!
    const legacyHex = 'f'.repeat(64)
    writeFileSync(
      join(aliceVault.homeDir, 'contacts', `${legacyHex}.json`),
      JSON.stringify({
        person: `keylog1:${legacyHex}`,
        personHex: legacyHex,
        label: 'Legacy-Only Friend',
        head: 'entry1:' + '0'.repeat(64),
        seq: 0,
        devices: [],
        suites: [],
        keylog: bobCard.log,
        addedAt: new Date().toISOString(),
      }),
    )
    const canonicalCliHex = 'e'.repeat(64)
    writeFileSync(
      join(aliceVault.homeDir, 'contacts', `${canonicalCliHex}.json`),
      JSON.stringify({
        person: `keylog1:${canonicalCliHex}`,
        personHex: canonicalCliHex,
        displayName: 'CLI Canonical Friend',
        head: 'entry1:' + '0'.repeat(64),
        seq: 0,
        devices: [],
        suites: [],
        log: bobCard.log,
        addedAt: new Date().toISOString(),
      }),
    )
    const listed = (await (await fetch(`${aliceVault.url}/api/contacts`)).json()) as {
      contacts: Array<Record<string, unknown> & { displayName: string; person: string }>
    }
    expect(listed.contacts.some((c) => c.person === `keylog1:${legacyHex}`)).toBe(false)
    const canonicalListed = listed.contacts.find((c) => c.person === `keylog1:${canonicalCliHex}`)
    expect(canonicalListed?.displayName).toBe('CLI Canonical Friend')
    expect(Object.hasOwn(canonicalListed ?? {}, 'keylog')).toBe(false)

    // 4. Refreshing Bob's key log from node preserves his displayName ('Bob PQ') and PQ vaultPublicKey
    const refreshRes = await authedPost(aliceVault, '/api/contacts/refresh-node', {
      nodeUrl: node.url,
      person: bobPerson,
    })
    expect(refreshRes.status).toBe(200)
    const refreshed = (await refreshRes.json()) as {
      updated: boolean
      contact: { displayName: string; vaultPublicKey?: { id: string } }
    }
    expect(refreshed.updated).toBe(false)
    expect(refreshed.contact.displayName).toBe('Bob PQ')
    expect(refreshed.contact.vaultPublicKey?.id).toBe(bobCard.vaultPublicKey.id)
  })

  it('closes Wave 3A audit findings: strict node URL validation, pre-sign hardware check before signer.sign(), and real PQC doctor probe', async () => {
    // 1. Non-loopback http://, credentials, and path suffixes are rejected across vault node routes
    for (const badUrl of [
      'http://evil.example',
      'https://user:pass@node.example',
      'https://node.example/extra/path',
      'javascript:alert(1)',
    ]) {
      expect((await authedPost(aliceVault, '/api/identity/register-node', { nodeUrl: badUrl })).status).toBe(400)
      expect((await authedPost(aliceVault, '/api/scapes/catalog', { nodeUrl: badUrl })).status).toBe(400)
      expect((await authedPost(aliceVault, '/api/inbox/pull-node', { nodeUrl: badUrl })).status).toBe(400)
    }

    // IdentityRepo uses canonical normalizeVaultNodeOrigin and strips paths/unsafe URLs from identity/config.json nodes[]
    const idRepo = new IdentityRepo(join(workDir, 'id-url-check'))
    idRepo.saveConfig({
      version: 1,
      person: alicePerson,
      personHex: alicePerson.slice('keylog1:'.length),
      displayName: 'Alice',
      primaryKeyPath: '/virtual/alice_sk',
      defaultNode: 'https://valid.example/',
      nodes: [
        'https://node.example/extra/path',
        'http://evil.example',
        'https://user:pass@node.example',
        'http://127.0.0.1:4180/',
      ],
    })
    const savedCli = JSON.parse(readFileSync(join(workDir, 'id-url-check', 'identity', 'config.json'), 'utf8')) as {
      nodes: string[]
    }
    expect(savedCli.nodes).toEqual(['https://valid.example', 'http://127.0.0.1:4180'])

    // 2. Pre-sign hardware guard refuses a non-sk .pub key BEFORE invoking signer.sign()
    let signCalls = 0
    const spyVault = await startVaultApp({
      homeDir: join(workDir, 'spy-home'),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      signer: {
        async sign({ bytes, namespace }) {
          signCalls += 1
          return { key: aliceSk.publicKey, signature: aliceSk.sign(bytes, namespace) }
        },
      },
    })
    try {
      expect(
        (
          await authedPost(spyVault, '/api/identity/import', {
            log: toWire(aliceLog),
            displayName: 'Alice PreSign Test',
            primaryKeyPath: aliceGitKeyPath, // software ed25519 .pub exists on disk!
          })
        ).status,
      ).toBe(200)
      const metAttempt = await authedPost(spyVault, '/api/contacts/met', {
        subject: alicePerson,
        channel: 'in-person',
      })
      expect(metAttempt.status).toBe(403)
      expect(signCalls).toBe(0)

      // 3. doctor() runs cleanly with real runtime PQC checks and Finder-safe host binary discovery
      const docRes = await fetch(`${spyVault.url}/api/doctor`)
      expect(docRes.status).toBe(200)
      const doc = (await docRes.json()) as { checks: Array<{ tool: string; status: string }> }
      expect(Array.isArray(doc.checks) && doc.checks.length > 0).toBe(true)

      // 4. UX-11: Per-launch HMAC readiness proof binds /api/health to Tauri's private spawned sidecar
      const launchSecret = 'a'.repeat(64)
      const proofVault = await startVaultApp({
        homeDir: join(workDir, 'proof-home'),
        host: '127.0.0.1',
        port: 0,
        scryptN: 1024,
        launchSecret,
      })
      try {
        const expectedProof = createHmac('sha256', launchSecret)
          .update(`xpscapes-vault-ready@${proofVault.port}`)
          .digest('hex')
        expect(proofVault.launchProof).toBe(expectedProof)
        const health = (await (await fetch(`${proofVault.url}/api/health`)).json()) as { launchProof?: string }
        expect(health.launchProof).toBe(expectedProof)
      } finally {
        await proofVault.stop()
      }
    } finally {
      await spyVault.stop()
    }
  })
})
