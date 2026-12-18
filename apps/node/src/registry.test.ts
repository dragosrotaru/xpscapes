import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE } from '@xpscapes/protocol/release'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })

import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { parseAndCheckNodeRegistry, verifySignedNodeRegistryRelease } from './modules/registry/_domain/registry.ts'
import { candidatesFromRegistry, LayeredCasResolver } from './modules/registry/_services/resolver.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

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

describe('Wave 3B-2 Signed Node Registry strict expiry and Layered Verifying CAS Resolver failover', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-registry-resolver-'))
  const cleanup: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanup.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('enforces strict expiry on Node Registry documents and rejects private cipher1:/env1: lookups', async () => {
    const node = await startNode({ dataDir: join(workDir, 'reg-check-node'), host: '127.0.0.1', port: 0 })
    cleanup.push(node)

    const opSk = testKey('sk-ed25519')
    const opLog = [await inception([opSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const checked = await verifyLog(opLog)
    if (checked.status !== 'valid') throw new Error('Invalid test log')

    const expired = parseAndCheckNodeRegistry(
      {
        v: 1,
        kind: 'node-registry',
        sequence: 1,
        issued: '2025-01-01T00:00:00.000Z',
        expires: '2025-03-01T00:00:00.000Z',
        nodes: [
          {
            nodeKey: node.nodeKey,
            originHint: node.origin,
            operator: checked.state.person,
            roles: ['seed', 'mirror'],
            region: 'us-east',
            since: '2025-01-01T00:00:00.000Z',
            expires: '2025-03-01T00:00:00.000Z',
          },
        ],
      },
      new Date('2026-12-18T00:00:00.000Z'),
    )
    expect(expired.status).toBe('expired')

    // DR-2: Future-dated registry stretching validity past 180 days MUST be rejected!
    expect(() =>
      parseAndCheckNodeRegistry(
        {
          v: 1,
          kind: 'node-registry',
          sequence: 1,
          issued: '2027-06-01T00:00:00.000Z',
          expires: '2027-11-01T00:00:00.000Z',
          nodes: [
            {
              nodeKey: node.nodeKey,
              originHint: node.origin,
              operator: checked.state.person,
              roles: ['seed', 'mirror'],
              region: 'us-east',
              since: '2027-06-01T00:00:00.000Z',
              expires: '2027-11-01T00:00:00.000Z',
            },
          ],
        },
        new Date('2026-12-18T00:00:00.000Z'),
      ),
    ).toThrow(/in the future/)

    // FACT-2: Real end-to-end cryptographic verification of a signed `.scape` Node Registry release!
    const now = new Date('2026-12-18T00:00:00.000Z')
    const future = new Date(now.getTime() + 90 * 86_400_000).toISOString()
    const nodesJson = JSON.stringify({
      v: 1,
      kind: 'node-registry',
      sequence: 0,
      issued: now.toISOString(),
      expires: future,
      nodes: [
        {
          nodeKey: node.nodeKey,
          originHint: node.origin,
          operator: checked.state.person,
          roles: ['seed', 'mirror'],
          region: 'us-east',
          since: now.toISOString(),
          expires: future,
        },
      ],
    })
    const enc = new TextEncoder()
    const regPkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "Node Registry" :language 2)\n')],
        ['statements/nodes.json', enc.encode(nodesJson)],
      ]),
    )
    const regPolicyBase = { owners: [checked.state.person], threshold: 1 }
    const regPolicy = { id: await policyId(regPolicyBase), ...regPolicyBase }
    const regRelBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: 'registry:nodes',
      branch: 'main',
      commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
      manifest: regPkg.id,
      previous: null,
      sequence: 0,
      policy: regPolicy.id,
      signers: [{ person: checked.state.person, keylog: checked.state.head }],
    })
    const regSigs = [
      { person: checked.state.person, key: opSk.publicKey, signature: opSk.sign(regRelBytes, RELEASE_NAMESPACE) },
    ]
    const logs = new Map([[checked.state.person, checked.state]])
    const verifiedReg = await verifySignedNodeRegistryRelease({
      packageBytes: regPkg.data,
      releaseRecordBytes: regRelBytes,
      signatures: regSigs,
      policy: regPolicy,
      logs,
      expectedProject: 'registry:nodes',
      expectedBranch: 'main',
      now,
    })
    expect(verifiedReg.status).toBe('active')
    expect(verifiedReg.releaseSequence).toBe(0)

    // Rollback against a newer checkpoint (seq 1) MUST fail!
    await expect(
      verifySignedNodeRegistryRelease({
        packageBytes: regPkg.data,
        releaseRecordBytes: regRelBytes,
        signatures: regSigs,
        policy: regPolicy,
        logs,
        checkpoint: { id: 'stmt1:' + '9'.repeat(64), sequence: 1 },
        now,
      }),
    ).rejects.toThrow(/rollback/)

    // Forged signature MUST fail!
    const rogue = testKey('sk-ed25519')
    await expect(
      verifySignedNodeRegistryRelease({
        packageBytes: regPkg.data,
        releaseRecordBytes: regRelBytes,
        signatures: [
          { person: checked.state.person, key: rogue.publicKey, signature: rogue.sign(regRelBytes, RELEASE_NAMESPACE) },
        ],
        policy: regPolicy,
        logs,
        now,
      }),
    ).rejects.toThrow(/verification failed/)

    const resolver = new LayeredCasResolver({ cacheDir: join(workDir, 'priv-cache') })
    await expect(
      resolver.resolvePublicExpression('cipher1:' + 'a'.repeat(64), [{ origin: node.origin }]),
    ).rejects.toThrow(/NEVER query public CAS/)
    await expect(resolver.resolvePublicExpression('env1:' + 'b'.repeat(64), [{ origin: node.origin }])).rejects.toThrow(
      /NEVER query public CAS/,
    )
  })

  it('fails over past a dead node and an imposter node (wrong nodeKey) to recover & cache verified bytes from Node 2', async () => {
    const node1 = await startNode({ dataDir: join(workDir, 'seed-1'), host: '127.0.0.1', port: 0 })
    const node2 = await startNode({ dataDir: join(workDir, 'seed-2'), host: '127.0.0.1', port: 0 })
    const imposter = await startNode({ dataDir: join(workDir, 'imposter'), host: '127.0.0.1', port: 0 })
    cleanup.push(node1, node2, imposter)

    // Publish a Scape onto Node 1 and mirror it onto Node 2
    const aliceSk = testKey('sk-ed25519')
    const gitKeyPath = join(workDir, 'alice_git')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', gitKeyPath])
    const gitPub = keyLine(readFileSync(gitKeyPath + '.pub', 'utf8'))
    const aliceLog = [
      await inception(
        [
          aliceSk,
          {
            publicKey: gitPub,
            sign(msg, ns) {
              const f = join(workDir, `m-${Date.now()}-${Math.random().toString(16).slice(2)}`)
              writeFileSync(f, msg)
              execFileSync('ssh-keygen', ['-Y', 'sign', '-f', gitKeyPath, '-n', ns, f])
              const sig = readFileSync(f + '.sig', 'utf8')
              rmSync(f, { force: true })
              rmSync(f + '.sig', { force: true })
              return sig
            },
          },
        ],
        [testKey('sk-ed25519')],
        ['sk-ssh-ed25519@openssh.com'],
      ),
    ]
    const va = await verifyLog(aliceLog)
    if (va.status !== 'valid') throw new Error('Invalid alice log')

    expect(
      (
        await fetch(`${node1.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWire(aliceLog) }),
        })
      ).status,
    ).toBe(201)

    const policyBody = { owners: [va.state.person], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const project = 'project1:77777777777777777777777777777777'
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node1.origin,
      issued: new Date().toISOString(),
      name: 'cas-failover',
      owner: va.state.person,
      branch: 'main',
      project,
      releaseBranch: 'branch1:main',
      policy,
    })
    expect(
      (
        await fetch(`${node1.url}/api/v1/repos`, {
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

    const srcDir = join(workDir, 'cas-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', srcDir])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.signingkey', gitKeyPath])).status).toBe(0)
    writeFileSync(join(srcDir, 'scape.pal'), '(scape "CAS Failover" :language 2)\n')
    expect((await runGit(srcDir, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(srcDir, ['commit', '-m', 'init'])).status).toBe(0)
    const commitId = (await runGit(srcDir, ['rev-parse', 'HEAD'])).stdout.trim()
    const sourceTree = (await readWorkTree(srcDir, commitId)).tree
    expect((await runGit(srcDir, ['push', '--signed', `${node1.url}/git/cas-failover.git`, 'main'])).status).toBe(0)

    const enc = new TextEncoder()
    const pkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "CAS Failover" :language 2)\n')],
        ['content/glow.pal', enc.encode('0.77\n')],
      ]),
    )
    const relBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: commitId },
      sourceTree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: va.state.person, keylog: va.state.head }],
    })
    expect(
      (
        await fetch(`${node1.url}/api/v1/repos/cas-failover/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            proof: {
              bytes: encodeBase64(relBytes),
              signatures: [
                {
                  person: va.state.person,
                  key: aliceSk.publicKey,
                  signature: aliceSk.sign(relBytes, RELEASE_NAMESPACE),
                },
              ],
            },
            packageBase64: encodeBase64(pkg.data),
          }),
        })
      ).status,
    ).toBe(201)

    const exprs = (await (await fetch(`${node1.url}/api/v1/expressions?summary=1`)).json()) as {
      expressions: Array<{ id: string; sources: Array<{ entry: string; repo: string; manifest: string }> }>
    }
    const glowExpr = exprs.expressions.find((e) => e.sources.some((s) => s.entry === 'glow'))!
    const glowId = glowExpr.id
    expect(glowId).toMatch(/^closure2:[0-9a-f]{64}$/)

    // Mirror onto Node 2, then KILL Node 1 completely!
    expect((await node2.syncFromPeer(node1.url, 'cas-failover')).syncedReleases).toBe(1)
    await node1.stop()

    // Also spin up a tampered-package node (no nodeKey pin) serving corrupted bytes for glowId!
    const badPkgServer = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname.startsWith('/api/v1/expressions/')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            id: glowId,
            sources: [{ entry: 'glow', repo: 'cas-failover', manifest: pkg.id }],
          }),
        )
        return
      }
      res.end(Buffer.from('corrupted-not-a-valid-scape-package'))
    })
    await new Promise<void>((resolve) => badPkgServer.listen(0, '127.0.0.1', () => resolve()))
    const badPkgUrl = `http://127.0.0.1:${(badPkgServer.address() as AddressInfo).port}`

    try {
      // Build active signed registry listing: [Node 1 (dead), Imposter (wrong nodeKey!), Node 2 (honest live)]
      const now = new Date()
      const future = new Date(now.getTime() + 60 * 86_400_000).toISOString()
      const regCheck = parseAndCheckNodeRegistry(
        {
          v: 1,
          kind: 'node-registry',
          sequence: 1,
          issued: now.toISOString(),
          expires: future,
          nodes: [
            {
              nodeKey: node1.nodeKey,
              originHint: node1.origin, // DEAD!
              operator: va.state.person,
              roles: ['seed'],
              region: 'us-east',
              since: now.toISOString(),
              expires: future,
            },
            {
              nodeKey: 'nodekey1:' + 'f'.repeat(64), // WRONG pinned key for imposter!
              originHint: imposter.origin,
              operator: va.state.person,
              roles: ['mirror'],
              region: 'eu-central',
              since: now.toISOString(),
              expires: future,
            },
            {
              nodeKey: node2.nodeKey,
              originHint: node2.origin, // HONEST & LIVE!
              operator: va.state.person,
              roles: ['mirror'],
              region: 'ca-central',
              since: now.toISOString(),
              expires: future,
            },
          ],
        },
        now,
      )
      expect(regCheck.status).toBe('active')
      if (regCheck.status !== 'active') return

      const cacheDir = join(workDir, 'cas-cache')
      const resolver = new LayeredCasResolver({ cacheDir, fanoutK: 1 })
      const candidates = [{ origin: badPkgUrl }, ...candidatesFromRegistry(regCheck.activeNodes)]
      const firstHit = await resolver.resolvePublicExpression(glowId, candidates)
      expect(firstHit.source).toBe('remote-node')
      expect(firstHit.nodeOrigin).toBe(node2.origin)
      expect(firstHit.nodeKeyVerified).toBe(true)
      expect(firstHit.attempts.length).toBe(4) // badPkgUrl + dead node1 + failed imposter challenge + verified node2

      // Flat cache path (<cacheDir>/<hex>.{meta.json,scape}) without prefix subdir
      const glowHex = glowId.slice('closure2:'.length)
      expect(existsSync(join(cacheDir, `${glowHex}.meta.json`))).toBe(true)
      expect(existsSync(join(cacheDir, `${glowHex}.scape`))).toBe(true)

      // Second lookup hits Layer 1 local verified cache even with ZERO remote nodes!
      const cachedHit = await resolver.resolvePublicExpression(glowId, [])
      expect(cachedHit.source).toBe('local-cache')
      expect(cachedHit.manifest).toBe(pkg.id)

      // Hedged Parallel K=3 escapes a 1500ms tarpit primary in ~150ms via backup mirror!
      const tarpitServer = createServer((_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(504).end('slow')
        }, 1500)
      })
      await new Promise<void>((resolve) => tarpitServer.listen(0, '127.0.0.1', () => resolve()))
      const tarpitUrl = `http://127.0.0.1:${(tarpitServer.address() as AddressInfo).port}`
      try {
        const hedgedResolver = new LayeredCasResolver({
          cacheDir: join(workDir, 'hedged-cache'),
          fanoutK: 3,
          hedgeDelayMs: 80,
          timeoutMs: 2000,
        })
        const t0 = Date.now()
        const v2Hit = await hedgedResolver.resolvePublicExpression(glowId, [
          { origin: tarpitUrl },
          ...candidatesFromRegistry(regCheck.activeNodes),
        ])
        const elapsed = Date.now() - t0
        expect(v2Hit.source).toBe('remote-node')
        expect(v2Hit.nodeOrigin).toBe(node2.origin)
        expect(v2Hit.nodeKeyVerified).toBe(true)
        expect(v2Hit.manifest).toBe(pkg.id)
        expect(elapsed).toBeLessThan(900)
      } finally {
        await new Promise<void>((resolve) => tarpitServer.close(() => resolve()))
      }
    } finally {
      await new Promise<void>((resolve) => badPkgServer.close(() => resolve()))
    }
  })
})
