import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { inception, rotation, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })
import { startVaultApp, type RunningVaultApp } from '../../vault/src/app.ts'
import type { SignerAdapter } from '../../vault/src/lib/signer.ts'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

function makeSigner(key: TestKey): SignerAdapter {
  return {
    async sign({ bytes, namespace }) {
      return { key: key.publicKey, signature: key.sign(bytes, namespace) }
    },
  }
}

function makeOpenSshKey(dir: string, name: string) {
  const path = join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path])
  const pubLine = keyLine(readFileSync(path + '.pub', 'utf8'))
  const sign = (msg: Uint8Array, ns: string): string => {
    const f = join(dir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    writeFileSync(f, msg)
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', path, '-n', ns, f])
    const sig = readFileSync(f + '.sig', 'utf8')
    rmSync(f, { force: true })
    rmSync(f + '.sig', { force: true })
    return sig
  }
  return { path, pubLine, sign }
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
    headers: { Origin: app.url, 'X-XP-Token': app.csrfToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function makePackage(title: string, depth: string) {
  const enc = new TextEncoder()
  return pack(
    new Map([
      ['scape.pal', enc.encode(`(scape "${title}" :language 2)\n`)],
      [
        'content/words/swell.pal',
        enc.encode(
          `(define swell :length (bars 4) :depth (range 0 0.5 ${depth} 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n`,
        ),
      ],
      ['content/scene.pal', enc.encode('(scene (rings (radius (swell))))\n')],
    ]),
  )
}

describe('full-stack adversarial network, federation failover, key rotation, withdrawal, and rate-limit simulation', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-adv-net-'))
  let nodeA: RunningNode
  let nodeB: RunningNode
  let limitedNode: RunningNode
  let aliceVault: RunningVaultApp
  let bobVault: RunningVaultApp

  beforeAll(async () => {
    nodeA = await startNode({ dataDir: join(workDir, 'node-a'), host: '127.0.0.1', port: 0, requireHardware: true })
    nodeB = await startNode({ dataDir: join(workDir, 'node-b'), host: '127.0.0.1', port: 0, requireHardware: true })
    limitedNode = await startNode({
      dataDir: join(workDir, 'node-limited'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
      rateLimitPerMinute: 3,
    })
  })

  afterAll(async () => {
    await Promise.allSettled([nodeA?.stop(), nodeB?.stop(), limitedNode?.stop(), aliceVault?.stop(), bobVault?.stop()])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('federates signed repos from Node A to Node B, paginates releases, survives total Node A death, and serves Bob via Node B', async () => {
    const aliceSk = testKey('sk-ed25519')
    const aliceRot = testKey('sk-ed25519')
    const aliceGit = makeOpenSshKey(workDir, 'alice_fed_git')
    const bobSk = testKey('sk-ed25519')

    const aliceEntry0 = await inception(
      [aliceSk, { publicKey: aliceGit.pubLine, sign: aliceGit.sign }],
      [aliceRot],
      ['sk-ssh-ed25519@openssh.com'],
    )
    const bobEntry0 = await inception([bobSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])

    const va = await verifyLog([aliceEntry0])
    const vb = await verifyLog([bobEntry0])
    if (va.status !== 'valid' || vb.status !== 'valid') throw new Error('Invalid logs.')

    aliceVault = await startVaultApp({
      homeDir: join(workDir, 'alice-v'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(aliceSk),
    })
    bobVault = await startVaultApp({
      homeDir: join(workDir, 'bob-v'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(bobSk),
    })

    expect(
      (
        await authedPost(aliceVault, '/api/identity/import', {
          log: toWire([aliceEntry0]),
          displayName: 'Alice',
          primaryKeyPath: '/virtual/alice',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await authedPost(bobVault, '/api/identity/import', {
          log: toWire([bobEntry0]),
          displayName: 'Bob',
          primaryKeyPath: '/virtual/bob',
        })
      ).status,
    ).toBe(200)

    // Public identity & PQ vault card exposes ZERO private key fields.
    const cardRes = await fetch(`${aliceVault.url}/api/identity/card`)
    expect(cardRes.status).toBe(200)
    const cardText = await cardRes.text()
    expect(cardText).not.toContain('Pkcs8')
    expect(cardText).toContain(va.state.person)

    // Alice registers on Node A, creates repo, pushes 2 signed commits, publishes seq 0 & seq 1.
    expect((await authedPost(aliceVault, '/api/identity/register-node', { nodeUrl: nodeA.url })).status).toBe(200)

    const policyBody = { owners: [va.state.person], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const project = 'project1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const releaseBranch = 'branch1:main'

    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: nodeA.origin,
      issued: new Date().toISOString(),
      name: 'federated-song',
      owner: va.state.person,
      branch: 'main',
      project,
      releaseBranch,
      policy,
    })
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(createBytes),
            signer: {
              key: aliceSk.publicKey,
              keylog: va.state.head,
              signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    const src = join(workDir, 'fed-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', src])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.signingkey', aliceGit.path])).status).toBe(0)

    writeFileSync(join(src, 'scape.pal'), '(scape "Federated v0" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'v0'])).status).toBe(0)
    const c0 = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
    const c0Tree = (await readWorkTree(src, c0)).tree
    expect((await runGit(src, ['push', '--signed', `${nodeA.url}/git/federated-song.git`, 'main'])).status).toBe(0)

    const pkg0 = await makePackage('Federated v0', '0.25')
    const rel0Bytes = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch: releaseBranch,
      commit: { algorithm: 'sha1', id: c0 },
      sourceTree: c0Tree,
      manifest: pkg0.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: va.state.person, keylog: va.state.head }],
    })
    const rel0Id = await recordId('stmt1', rel0Bytes)
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos/federated-song/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            proof: {
              bytes: encodeBase64(rel0Bytes),
              signatures: [
                {
                  person: va.state.person,
                  key: aliceSk.publicKey,
                  signature: aliceSk.sign(rel0Bytes, RELEASE_NAMESPACE),
                },
              ],
            },
            packageBase64: encodeBase64(pkg0.data),
          }),
        })
      ).status,
    ).toBe(201)

    writeFileSync(join(src, 'scape.pal'), '(scape "Federated v1" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'v1'])).status).toBe(0)
    const c1 = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
    const c1Tree = (await readWorkTree(src, c1)).tree
    expect((await runGit(src, ['push', '--signed', `${nodeA.url}/git/federated-song.git`, 'main'])).status).toBe(0)

    const pkg1 = await makePackage('Federated v1', '0.45')
    const rel1Bytes = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch: releaseBranch,
      commit: { algorithm: 'sha1', id: c1 },
      sourceTree: c1Tree,
      manifest: pkg1.id,
      previous: rel0Id,
      sequence: 1,
      policy: policy.id,
      signers: [{ person: va.state.person, keylog: va.state.head }],
    })
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos/federated-song/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            proof: {
              bytes: encodeBase64(rel1Bytes),
              signatures: [
                {
                  person: va.state.person,
                  key: aliceSk.publicKey,
                  signature: aliceSk.sign(rel1Bytes, RELEASE_NAMESPACE),
                },
              ],
            },
            packageBase64: encodeBase64(pkg1.data),
          }),
        })
      ).status,
    ).toBe(201)

    // Test release-index pagination (?limit=1 -> cursor 0 -> page 2 -> null).
    const page1 = (await (await fetch(`${nodeA.url}/api/v1/repos/federated-song/releases?limit=1`)).json()) as {
      total: number
      releases: { sequence: number }[]
      nextCursor: number | null
    }
    expect(page1.total).toBe(2)
    expect(page1.releases.map((r) => r.sequence)).toEqual([0])
    expect(page1.nextCursor).toBe(0)

    const page2 = (await (
      await fetch(`${nodeA.url}/api/v1/repos/federated-song/releases?limit=1&cursor=0`)
    ).json()) as {
      total: number
      releases: { sequence: number }[]
      nextCursor: number | null
    }
    expect(page2.releases.map((r) => r.sequence)).toEqual([1])
    expect(page2.nextCursor).toBeNull()

    // Node B cryptographically mirrors Node A (verifying key logs, policy hash, Git mirror, and both releases).
    const synced = await nodeB.syncFromPeer(nodeA.url, 'federated-song')
    expect(synced.syncedIdentities).toBe(1)
    expect(synced.syncedReleases).toBe(2)

    // KILL NODE A COMPLETELY!
    await nodeA.stop()

    // Bob now verifies release seq 1, pins checkpoint, exports portable trust.json, browses closure2: expressions,
    // AND clones Git source exclusively from Node B while Node A is dead!
    const catB = (await (await fetch(`${nodeB.url}/api/v1/catalog`)).json()) as {
      repos: { latest: { scapeUrl: string; proofUrl: string; trustUrl: string } }[]
    }
    const latestB = catB.repos[0]!.latest
    const verifyRes = await authedPost(bobVault, '/api/scapes/verify-remote', {
      scapeUrl: `${nodeB.url}${latestB.scapeUrl}`,
      proofUrl: `${nodeB.url}${latestB.proofUrl}`,
      trustUrl: `${nodeB.url}${latestB.trustUrl}`,
      accept: true,
    })
    expect(verifyRes.status).toBe(200)
    const verified = (await verifyRes.json()) as { title: string; sequence: number }
    expect(verified.title).toBe('Federated v1')
    expect(verified.sequence).toBe(1)

    // Portable trust export embeds Bob's pinned seq 1 checkpoint.
    const exportedTrust = (await (
      await authedPost(bobVault, '/api/scapes/export-trust', {
        project,
        branch: releaseBranch,
        policy,
        logs: [toWire([aliceEntry0])],
      })
    ).json()) as { checkpoint?: { sequence: number } }
    expect(exportedTrust.checkpoint?.sequence).toBe(1)

    // Shared expression browser pulls closure2: words from surviving Node B.
    const exprRes = await authedPost(bobVault, '/api/scapes/expressions', {
      nodeUrl: nodeB.url,
      repo: 'federated-song',
    })
    expect(exprRes.status).toBe(200)
    const exprData = (await exprRes.json()) as {
      expressions: { id: string; sources: Array<{ entry: string; repo: string }> }[]
    }
    expect(
      exprData.expressions.some(
        (e) => e.id.startsWith('closure2:') && e.sources.some((s) => s.entry === 'words/swell'),
      ),
    ).toBe(true)

    // Git clone from Node B's static mirror succeeds after Node A is dead.
    const cloneAfterDeath = join(workDir, 'clone-from-node-b')
    expect((await runGit(workDir, ['clone', `${nodeB.url}/mirrors/federated-song.git`, cloneAfterDeath])).status).toBe(
      0,
    )
    expect(readFileSync(join(cloneAfterDeath, 'scape.pal'), 'utf8')).toBe('(scape "Federated v1" :language 2)\n')

    // Metrics endpoint on Node B reports accurate zero-PII counts.
    const metrics = (await (await fetch(`${nodeB.url}/api/v1/metrics`)).json()) as {
      counts: { identities: number; repos: number; releases: number; expressions: number }
    }
    expect(metrics.counts.identities).toBe(1)
    expect(metrics.counts.repos).toBe(1)
    expect(metrics.counts.releases).toBe(2)
    expect(metrics.counts.expressions).toBeGreaterThanOrEqual(2)
  })

  it('immediately revokes a removed device from git push --signed after key-log rotation', async () => {
    const devSk = testKey('sk-ed25519')
    const rot1 = testKey('sk-ed25519')
    const rot2 = testKey('sk-ed25519')
    const lostGit = makeOpenSshKey(workDir, 'lost_git_key')
    const newGit = makeOpenSshKey(workDir, 'new_git_key')

    const e0 = await inception(
      [devSk, { publicKey: lostGit.pubLine, sign: lostGit.sign }],
      [rot1],
      ['sk-ssh-ed25519@openssh.com'],
    )
    const v0 = await verifyLog([e0])
    if (v0.status !== 'valid') throw new Error('Invalid e0')

    expect(
      (
        await fetch(`${nodeB.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWire([e0]) }),
        })
      ).status,
    ).toBe(201)

    const policyBody = { owners: [v0.state.person], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: nodeB.origin,
      issued: new Date().toISOString(),
      name: 'rotated-repo',
      owner: v0.state.person,
      branch: 'main',
      project: 'project1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      releaseBranch: 'branch1:main',
      policy,
    })
    expect(
      (
        await fetch(`${nodeB.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(createBytes),
            signer: {
              key: devSk.publicKey,
              keylog: v0.state.head,
              signature: devSk.sign(createBytes, REPO_CREATE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    const src = join(workDir, 'rot-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', src])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.name', 'Owner'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.email', 'owner@example.invalid'])).status).toBe(0)
    expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.signingkey', lostGit.path])).status).toBe(0)
    writeFileSync(join(src, 'scape.pal'), '(scape "Before Rotation" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'c0'])).status).toBe(0)
    expect((await runGit(src, ['push', '--signed', `${nodeB.url}/git/rotated-repo.git`, 'main'])).status).toBe(0)

    // Rotate key log to REMOVE lostGit and ADD newGit -> register on Node B -> syncOwnerSigners updates bare repo!
    const e1 = await rotation(e0, 1, rot1, [devSk, { publicKey: newGit.pubLine, sign: newGit.sign }], [rot2], {
      suites: ['sk-ssh-ed25519@openssh.com'],
    })
    expect(
      (
        await fetch(`${nodeB.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWire([e0, e1]) }),
        })
      ).status,
    ).toBe(200)

    // Old lostGit key is now IMMEDIATELY refused on git push --signed!
    writeFileSync(join(src, 'scape.pal'), '(scape "Stolen Key Push" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'stolen'])).status).toBe(0)
    const stolenPush = await runGit(src, ['push', '--signed', `${nodeB.url}/git/rotated-repo.git`, 'main'])
    expect(stolenPush.status).not.toBe(0)

    // Replacement newGit key succeeds cleanly!
    expect((await runGit(src, ['config', 'user.signingkey', newGit.path])).status).toBe(0)
    const goodPush = await runGit(src, ['push', '--signed', `${nodeB.url}/git/rotated-repo.git`, 'main'])
    expect(goodPush.status).toBe(0)
  })

  it('tears down 2-hop discovery upon salted met withdrawal and caps Sybil inbox floods locally', async () => {
    const aliceCard = (await (await fetch(`${aliceVault.url}/api/identity/card`)).json()) as {
      person: string
      log: unknown[]
    }

    expect(
      (
        await authedPost(bobVault, '/api/contacts', {
          displayName: 'Alice',
          log: aliceCard.log,
        })
      ).status,
    ).toBe(201)

    const metRes = await authedPost(bobVault, '/api/contacts/met', { subject: aliceCard.person, channel: 'in-person' })
    expect(metRes.status).toBe(201)
    const met = (await metRes.json()) as { id: string }

    const beforeWithdraw = (await (
      await authedPost(bobVault, '/api/contacts/discovery/preview', { peer: aliceCard.person })
    ).json()) as { metInPerson: boolean }
    expect(beforeWithdraw.metInPerson).toBe(true)

    // Issue salted withdrawal record -> immediately revokes in-person meeting status!
    const wRes = await authedPost(bobVault, '/api/contacts/withdraw', { metIds: [met.id] })
    expect(wRes.status).toBe(201)

    const afterWithdraw = (await (
      await authedPost(bobVault, '/api/contacts/discovery/preview', { peer: aliceCard.person })
    ).json()) as { metInPerson: boolean }
    expect(afterWithdraw.metInPerson).toBe(false)

    // Sybil flood: Mallory sends 20 offers via introducer route "mallory-bot"; quiet friend Alice sends 1 via "alice-route".
    for (let i = 0; i < 20; i++) {
      await authedPost(bobVault, '/api/inbox/offers', {
        id: `stmt1:spam-${i}`,
        author: `keylog1:sybil-${i}`,
        route: 'mallory-bot',
        at: Date.now() + i,
      })
    }
    await authedPost(bobVault, '/api/inbox/offers', {
      id: 'stmt1:quiet-gem',
      author: 'keylog1:quiet-friend',
      route: 'alice-route',
      at: Date.now() - 1000,
    })

    const inbox = (await (await fetch(`${bobVault.url}/api/inbox`)).json()) as {
      introduced: { route: string; id: string }[]
    }
    const malloryCount = inbox.introduced.filter((o) => o.route === 'mallory-bot').length
    expect(malloryCount).toBeLessThanOrEqual(2)
    expect(inbox.introduced.some((o) => o.id === 'stmt1:quiet-gem')).toBe(true)
  })

  it('enforces per-IP write rate limiting (429 + Retry-After) and records rateLimited count in metrics', async () => {
    const statuses: number[] = []
    let retryAfter: string | null = null
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`${limitedNode.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: [] }),
      })
      statuses.push(res.status)
      if (res.status === 429) retryAfter = res.headers.get('retry-after')
    }
    expect(statuses.slice(0, 3)).toEqual([400, 400, 400])
    expect(statuses.slice(3)).toEqual([429, 429])
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1)

    const metrics = (await (await fetch(`${limitedNode.url}/api/v1/metrics`)).json()) as {
      requests: { rateLimited: number }
    }
    expect(metrics.requests.rateLimited).toBe(2)
  })

  it('federates kept-chain releases (seq 0..2) after device removal retaining only [seq 2] and strictly refuses unretained or tampered chains', async () => {
    const srcNode = await startNode({
      dataDir: join(workDir, 'kept-src-node'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    const mirrorNode = await startNode({
      dataDir: join(workDir, 'kept-mirror-node'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    const partialNode = await startNode({
      dataDir: join(workDir, 'kept-partial-node'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })

    try {
      const aliceLaptop = testKey('sk-ed25519')
      const aliceDevice1 = testKey('sk-ed25519')
      const aliceRot1 = testKey('sk-ed25519')
      const aliceRot2 = testKey('sk-ed25519')
      const aliceGit = makeOpenSshKey(workDir, 'alice_kept_chain_git')

      const entry0 = await inception(
        [aliceLaptop, aliceDevice1, { publicKey: aliceGit.pubLine, sign: aliceGit.sign }],
        [aliceRot1],
        ['sk-ssh-ed25519@openssh.com'],
      )
      const v0 = await verifyLog([entry0])
      if (v0.status !== 'valid') throw new Error('Invalid inception log.')

      // Register Alice's initial key log on Node A.
      expect(
        (
          await fetch(`${srcNode.url}/api/v1/identities`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ log: toWire([entry0]) }),
          })
        ).status,
      ).toBe(201)

      const policyBody = { owners: [v0.state.person], threshold: 1 }
      const policy = { id: await policyId(policyBody), ...policyBody }
      const project = 'project1:cccccccccccccccccccccccccccccccc'
      const releaseBranch = 'branch1:main'

      const createRepo = async (targetNode: RunningNode, name: string, keylogHead: string) => {
        const createBytes = encodeRecord({
          v: 1,
          kind: 'repo-create',
          node: targetNode.origin,
          issued: new Date().toISOString(),
          name,
          owner: v0.state.person,
          branch: 'main',
          project,
          releaseBranch,
          policy,
        })
        const res = await fetch(`${targetNode.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(createBytes),
            signer: {
              key: aliceLaptop.publicKey,
              keylog: keylogHead,
              signature: aliceLaptop.sign(createBytes, REPO_CREATE_NAMESPACE),
            },
          }),
        })
        expect(res.status).toBe(201)
      }

      // (a) Alice creates a repo on Node A and publishes seq 0, seq 1, seq 2 signed by Device 1.
      await createRepo(srcNode, 'kept-chain-song', v0.state.head)

      const src = join(workDir, 'kept-chain-src')
      expect((await runGit(workDir, ['init', '--initial-branch=main', src])).status).toBe(0)
      expect((await runGit(src, ['config', 'user.name', 'Alice'])).status).toBe(0)
      expect((await runGit(src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
      expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
      expect((await runGit(src, ['config', 'user.signingkey', aliceGit.path])).status).toBe(0)

      const signWithDevice1 = (recordBytes: Uint8Array) => ({
        bytes: encodeBase64(recordBytes),
        signatures: [
          {
            person: v0.state.person,
            key: aliceDevice1.publicKey,
            signature: aliceDevice1.sign(recordBytes, RELEASE_NAMESPACE),
          },
        ],
      })

      const published: {
        id: string
        bytes: Uint8Array
        proof: ReturnType<typeof signWithDevice1>
        pkgData: Uint8Array
        commit: string
      }[] = []

      for (const seq of [0, 1, 2]) {
        writeFileSync(join(src, 'scape.pal'), `(scape "Kept Chain v${seq}" :language 2)\n`)
        expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
        expect((await runGit(src, ['commit', '-m', `v${seq}`])).status).toBe(0)
        const commitId = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
        const commitTree = (await readWorkTree(src, commitId)).tree
        expect((await runGit(src, ['push', '--signed', `${srcNode.url}/git/kept-chain-song.git`, 'main'])).status).toBe(
          0,
        )

        const pkg = await makePackage(`Kept Chain v${seq}`, `0.${seq + 1}5`)
        const relBytes = encodeRelease({
          v: 1,
          kind: 'release',
          project,
          branch: releaseBranch,
          commit: { algorithm: 'sha1', id: commitId },
          sourceTree: commitTree,
          manifest: pkg.id,
          previous: published.at(-1)?.id ?? null,
          sequence: seq,
          policy: policy.id,
          signers: [{ person: v0.state.person, keylog: v0.state.head }],
        })
        const relId = await recordId('stmt1', relBytes)
        const proof = signWithDevice1(relBytes)

        const pubRes = await fetch(`${srcNode.url}/api/v1/repos/kept-chain-song/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proof, packageBase64: encodeBase64(pkg.data) }),
        })
        expect(pubRes.status).toBe(201)
        published.push({ id: relId, bytes: relBytes, proof, pkgData: pkg.data, commit: commitId })

        // Sync partialNode right after seq 0 (before rotation) to also cover incremental seq 1..2 kept-chain sync.
        if (seq === 0) {
          const initialSync = await partialNode.syncFromPeer(srcNode.url, 'kept-chain-song')
          expect(initialSync.syncedReleases).toBe(1)
        }
      }

      const [rel0, rel1, rel2] = published as [
        (typeof published)[number],
        (typeof published)[number],
        (typeof published)[number],
      ]

      // (b) Alice rotates Device 1 OFF her key log retaining ONLY [seq 2] (NOT seq 0 or seq 1!), and pushes to Node A.
      const entry1 = await rotation(
        entry0,
        1,
        aliceRot1,
        [aliceLaptop, { publicKey: aliceGit.pubLine, sign: aliceGit.sign }],
        [aliceRot2],
        { retain: [rel2.id], suites: ['sk-ssh-ed25519@openssh.com'] },
      )
      const v1 = await verifyLog([entry0, entry1])
      if (v1.status !== 'valid') throw new Error('Invalid rotated log.')
      expect(v1.state.entries[1]!.entry.retain).toEqual([rel2.id])

      expect(
        (
          await fetch(`${srcNode.url}/api/v1/identities`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ log: toWire([entry0, entry1]) }),
          })
        ).status,
      ).toBe(200)

      // (c) Fresh Peer Node B federates Alice's repo from Node A and SUCCEEDS syncing ALL 3 releases (seq 0, 1, 2)!
      const synced = await mirrorNode.syncFromPeer(srcNode.url, 'kept-chain-song')
      expect(synced.syncedIdentities).toBe(1)
      expect(synced.syncedReleases).toBe(3)
      expect(synced.latestReleaseId).toBe(rel2.id)

      const mirrorReleases = (await (
        await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-song/releases`)
      ).json()) as {
        total: number
        releases: { id: string; sequence: number }[]
      }
      expect(mirrorReleases.total).toBe(3)
      expect(mirrorReleases.releases.map((r) => ({ id: r.id, sequence: r.sequence }))).toEqual([
        { id: rel0.id, sequence: 0 },
        { id: rel1.id, sequence: 1 },
        { id: rel2.id, sequence: 2 },
      ])

      // Incremental mirror that already had seq 0 before rotation also succeeds syncing seq 1..2 using seq 2 as `later`!
      const incrementalSync = await partialNode.syncFromPeer(srcNode.url, 'kept-chain-song')
      expect(incrementalSync.syncedReleases).toBe(2)
      expect(incrementalSync.latestReleaseId).toBe(rel2.id)

      // (d) Adversarial negative checks on Node B:
      // (d1) Forged unretained seq 3 signed by removed Device 1 without `later` -> strictly refused (403).
      const forgedPkg = await makePackage('Forged v3', '0.45')
      const forgedBytes = encodeRelease({
        v: 1,
        kind: 'release',
        project,
        branch: releaseBranch,
        commit: { algorithm: 'sha1', id: rel2.commit },
        manifest: forgedPkg.id,
        previous: rel2.id,
        sequence: 3,
        policy: policy.id,
        signers: [{ person: v0.state.person, keylog: v0.state.head }],
      })
      const forgedProof = signWithDevice1(forgedBytes)

      const forgedNoLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-song/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof: forgedProof, packageBase64: encodeBase64(forgedPkg.data) }),
      })
      expect(forgedNoLaterRes.status).toBe(403)

      // (d2) Forged seq 3 citing earlier retained seq 2 inside `later` -> still strictly refused (403).
      const forgedBogusLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-song/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: forgedProof,
          packageBase64: encodeBase64(forgedPkg.data),
          later: [rel2.proof],
        }),
      })
      expect(forgedBogusLaterRes.status).toBe(403)

      // (d3) Fresh repo on Node B (with rotated keylog active) strictly rejects seq 0 without a valid intact `later` chain.
      await createRepo(mirrorNode, 'kept-chain-check', v1.state.head)
      expect(
        (await runGit(src, ['push', '--signed', `${mirrorNode.url}/git/kept-chain-check.git`, 'main'])).status,
      ).toBe(0)

      // Missing `later` -> 403
      const noLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-check/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof: rel0.proof, packageBase64: encodeBase64(rel0.pkgData) }),
      })
      expect(noLaterRes.status).toBe(403)

      // Broken `later` with gap (missing seq 1) -> 403
      const gapLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-check/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: rel0.proof,
          packageBase64: encodeBase64(rel0.pkgData),
          later: [rel2.proof],
        }),
      })
      expect(gapLaterRes.status).toBe(403)

      // Reversed `later` order -> 403
      const reversedLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-check/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: rel0.proof,
          packageBase64: encodeBase64(rel0.pkgData),
          later: [rel2.proof, rel1.proof],
        }),
      })
      expect(reversedLaterRes.status).toBe(403)

      // Tampered `later` intermediate record breaking the hash link to retained seq 2 -> 403
      const tamperedPkg = await makePackage('Tampered v1', '0.49')
      const tamperedRel1Bytes = encodeRelease({
        v: 1,
        kind: 'release',
        project,
        branch: releaseBranch,
        commit: { algorithm: 'sha1', id: rel0.commit },
        manifest: tamperedPkg.id,
        previous: rel0.id,
        sequence: 1,
        policy: policy.id,
        signers: [{ person: v0.state.person, keylog: v0.state.head }],
      })
      const tamperedLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-check/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: rel0.proof,
          packageBase64: encodeBase64(rel0.pkgData),
          later: [signWithDevice1(tamperedRel1Bytes), rel2.proof],
        }),
      })
      expect(tamperedLaterRes.status).toBe(403)

      // Malformed `later` payload -> 400
      const malformedLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-check/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: rel0.proof,
          packageBase64: encodeBase64(rel0.pkgData),
          later: ['not-a-proof'],
        }),
      })
      expect(malformedLaterRes.status).toBe(400)

      // Valid intact `later: [seq1, seq2]` via HTTP POST succeeds -> 201!
      const validLaterRes = await fetch(`${mirrorNode.url}/api/v1/repos/kept-chain-check/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: rel0.proof,
          packageBase64: encodeBase64(rel0.pkgData),
          later: [rel1.proof, rel2.proof],
        }),
      })
      expect(validLaterRes.status).toBe(201)
    } finally {
      await Promise.allSettled([srcNode.stop(), mirrorNode.stop(), partialNode.stop()])
    }
  })
})
