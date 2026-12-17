import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })
import { startNode, type RunningNode } from '../../node/src/app.ts'
import { computePolicyId, REPO_CREATE_NAMESPACE } from '../../node/src/modules/repos/_domain/policy.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { encodeB64 } from './lib/store.ts'
import { CheckpointsRepo, checkpointSegment } from './modules/scapes/_repo/checkpoints-repo.ts'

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

async function authedPost(app: RunningVaultApp, path: string, body: unknown) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: {
      Origin: app.url,
      'X-XP-Token': app.csrfToken,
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
    })
    bobVault = await startVaultApp({
      homeDir: join(workDir, 'bob-home'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(bobSk),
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
    expect(html).not.toMatch(/\sonclick=/i)

    const appJsRes = await fetch(`${aliceVault.url}/app.js`)
    expect(appJsRes.status).toBe(200)
    const appJs = await appJsRes.text()
    expect(appJs).not.toContain('e.currentTarget.reset()')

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
    const policyBody = { owners: [alicePerson], threshold: 1, version: 1 }
    const policy = { id: await computePolicyId(policyBody), ...policyBody }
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
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      policyVersion: 1,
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

    const verifyRes = await authedPost(bobVault, '/api/scapes/verify-remote', {
      scapeUrl: `${node.url}${published.scapeUrl}`,
      proofUrl: `${node.url}${published.proofUrl}`,
      trustUrl: `${node.url}${published.trustUrl}`,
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

    // 5. Hybrid ML-KEM-1024 + X25519 private vault: Alice seals for Alice + Bob, syncs ciphertext to apps/node, Bob decrypts!
    const bobVaultStatus = (await (await fetch(`${bobVault.url}/api/vault`)).json()) as { publicKey: unknown }
    const sealRes = await authedPost(aliceVault, '/api/vault/seal', {
      label: 'Secret Unreleased Track',
      plaintextText: 'Hybrid ML-KEM-1024 + X25519 private scape notes!',
      extraRecipients: [bobVaultStatus.publicKey],
    })
    expect(sealRes.status).toBe(201)
    const sealedItem = (await sealRes.json()) as { id: string; ciphertextId: string; envelopeId: string }

    const syncRes = await authedPost(aliceVault, '/api/vault/sync-node', {
      itemId: sealedItem.id,
      nodeUrl: node.url,
    })
    expect(syncRes.status).toBe(200)

    // Bob has neither blob locally -> fetches opaque cipher1: & env1: from apps/node and decrypts!
    const bobOpenRes = await authedPost(bobVault, '/api/vault/open', {
      ciphertextId: sealedItem.ciphertextId,
      envelopeId: sealedItem.envelopeId,
      nodeUrl: node.url,
    })
    expect(bobOpenRes.status).toBe(200)
    const bobOpened = (await bobOpenRes.json()) as { plaintextText: string }
    expect(bobOpened.plaintextText).toBe('Hybrid ML-KEM-1024 + X25519 private scape notes!')
  })

  it('closes V1: checkpoints pin policy, refuse rollback/conflict, and separate uppercase/long IDs on case-insensitive disks', () => {
    expect(checkpointSegment('project1:abc')).toBe('project1%3Aabc')
    expect(checkpointSegment('PROJECT1:ABC')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(checkpointSegment('PROJECT1:ABC')).not.toBe(checkpointSegment('project1:abc'))
    expect(checkpointSegment('a'.repeat(101))).toMatch(/^sha256-[0-9a-f]{64}$/)

    const repo = new CheckpointsRepo(join(workDir, 'cp-v1-test'))
    const p1 = 'policy1:' + '1'.repeat(64)
    const p2 = 'policy1:' + '2'.repeat(64)
    const id0 = 'stmt1:' + 'a'.repeat(64)
    const id1 = 'stmt1:' + 'b'.repeat(64)
    const idConflict = 'stmt1:' + 'c'.repeat(64)
    const m = 'sha256:' + '9'.repeat(64)

    repo.save('project1:alpha', 'branch1:main', {
      project: 'project1:alpha',
      branch: 'branch1:main',
      policy: p1,
      id: id0,
      sequence: 0,
      manifest: m,
      updatedAt: new Date().toISOString(),
    })
    repo.save('project1:alpha', 'branch1:main', {
      project: 'project1:alpha',
      branch: 'branch1:main',
      policy: p1,
      id: id1,
      sequence: 1,
      manifest: m,
      updatedAt: new Date().toISOString(),
    })
    // Rollback refused
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p1,
        id: id0,
        sequence: 0,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/rollback/)
    // Same-sequence conflict refused
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p1,
        id: idConflict,
        sequence: 1,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/conflict/)
    // Policy swap refused
    expect(() =>
      repo.save('project1:alpha', 'branch1:main', {
        project: 'project1:alpha',
        branch: 'branch1:main',
        policy: p2,
        id: idConflict,
        sequence: 2,
        manifest: m,
        updatedAt: new Date().toISOString(),
      }),
    ).toThrow(/policy/)

    // Tampered checkpoint file naming a different project/branch is refused on read
    const cpFile = join(
      workDir,
      'cp-v1-test',
      'releases',
      checkpointSegment('project1:alpha'),
      checkpointSegment('branch1:main'),
      'checkpoint.json',
    )
    const raw = JSON.parse(readFileSync(cpFile, 'utf8')) as Record<string, unknown>
    writeFileSync(cpFile, JSON.stringify({ ...raw, project: 'project1:other' }))
    expect(() => repo.get('project1:alpha', 'branch1:main')).toThrow(/mismatch/)

    // Contract 1 folderName edge cases match tooling/cli (`''`, `'.'`, `'..'`)
    expect(checkpointSegment('')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(checkpointSegment('.')).toMatch(/^sha256-[0-9a-f]{64}$/)
    expect(checkpointSegment('..')).toMatch(/^sha256-[0-9a-f]{64}$/)
  })

  it('maintains Contract 1 CLI interop (identity/{config,keylog}, contact keylog+label) and PQ contact card seal-to-person', async () => {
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

    // Valid card import stores BOTH log & keylog (Contract 1 CLI compatibility) plus Bob's PQ vaultPublicKey
    const importRes = await authedPost(aliceVault, '/api/contacts/import-card', {
      card: bobCard,
      displayName: 'Bob PQ',
    })
    expect(importRes.status).toBe(201)
    const contactFile = JSON.parse(
      readFileSync(join(aliceVault.homeDir, 'contacts', `${bobPerson.slice('keylog1:'.length)}.json`), 'utf8'),
    ) as { log?: unknown[]; keylog?: unknown[]; vaultPublicKey?: { id: string } }
    expect(Array.isArray(contactFile.log) && contactFile.log.length > 0).toBe(true)
    expect(Array.isArray(contactFile.keylog) && contactFile.keylog.length > 0).toBe(true)
    expect(contactFile.vaultPublicKey?.id).toBe(bobCard.vaultPublicKey.id)

    // 2. Alice seals a private item using ONLY recipientPersons: [bobPerson] -> syncs to node -> Bob opens it!
    const sealByPerson = await authedPost(aliceVault, '/api/vault/seal', {
      label: 'Card-Shared Secret',
      plaintextText: 'Sealed directly to Bob via imported PQ Identity Card!',
      recipientPersons: [bobPerson],
    })
    expect(sealByPerson.status).toBe(201)
    const sealed = (await sealByPerson.json()) as { id: string; ciphertextId: string; envelopeId: string }
    expect(
      (await authedPost(aliceVault, '/api/vault/sync-node', { itemId: sealed.id, nodeUrl: node.url })).status,
    ).toBe(200)
    const bobOpen = await authedPost(bobVault, '/api/vault/open', {
      ciphertextId: sealed.ciphertextId,
      envelopeId: sealed.envelopeId,
      nodeUrl: node.url,
    })
    expect(bobOpen.status).toBe(200)
    expect(((await bobOpen.json()) as { plaintextText: string }).plaintextText).toBe(
      'Sealed directly to Bob via imported PQ Identity Card!',
    )

    // Re-wrap the existing item for Alice ONLY -> cipher1: stays identical, env1: changes, Alice opens, Bob cannot!
    const rewrapRes = await authedPost(aliceVault, '/api/vault/rewrap', {
      itemId: sealed.id,
      recipientPersons: [],
    })
    expect(rewrapRes.status).toBe(200)
    const rewrapped = (await rewrapRes.json()) as { id: string; ciphertextId: string; envelopeId: string }
    expect(rewrapped.ciphertextId).toBe(sealed.ciphertextId)
    expect(rewrapped.envelopeId).not.toBe(sealed.envelopeId)
    expect(
      (await authedPost(aliceVault, '/api/vault/sync-node', { itemId: sealed.id, nodeUrl: node.url })).status,
    ).toBe(200)
    const aliceReopened = await authedPost(aliceVault, '/api/vault/open', { itemId: sealed.id })
    expect(aliceReopened.status).toBe(200)
    expect(((await aliceReopened.json()) as { plaintextText: string }).plaintextText).toBe(
      'Sealed directly to Bob via imported PQ Identity Card!',
    )
    const bobRevokedOpen = await authedPost(bobVault, '/api/vault/open', {
      ciphertextId: rewrapped.ciphertextId,
      envelopeId: rewrapped.envelopeId,
      nodeUrl: node.url,
    })
    expect(bobRevokedOpen.status).toBeGreaterThanOrEqual(400)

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

    // A CLI-written contact with `label` (no `displayName`) and only `keylog` must list cleanly without throwing!
    const syntheticHex = 'f'.repeat(64)
    writeFileSync(
      join(aliceVault.homeDir, 'contacts', `${syntheticHex}.json`),
      JSON.stringify({
        person: `keylog1:${syntheticHex}`,
        personHex: syntheticHex,
        label: 'CLI-Only Friend',
        head: 'entry1:' + '0'.repeat(64),
        seq: 0,
        devices: [],
        suites: [],
        keylog: bobCard.log,
        addedAt: new Date().toISOString(),
      }),
    )
    const listed = (await (await fetch(`${aliceVault.url}/api/contacts`)).json()) as {
      contacts: Array<{ displayName: string; person: string }>
    }
    expect(
      listed.contacts.some((c) => c.person === `keylog1:${syntheticHex}` && c.displayName === 'CLI-Only Friend'),
    ).toBe(true)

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
})
