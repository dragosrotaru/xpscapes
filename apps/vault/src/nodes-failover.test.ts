import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy } from '@xpscapes/protocol/release'
import { folderName } from '@xpscapes/protocol/scope'
import {
  anchorAll,
  bootstrap as makeRootBootstrap,
  grant as makeScopeGrant,
  head as makeScopeHead,
  headScope,
  person as makeScopePerson,
  rootPolicy,
  rootRef,
} from '@xpscapes/protocol/scope/testing'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { evidenceToJson, OFFICIAL_REGISTRY_BRANCH, OFFICIAL_REGISTRY_PROJECT } from '@xpscapes/scape-core/proof'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 })

import { startNode, type RunningNode } from '../../node/src/app.ts'
import { REPO_CREATE_NAMESPACE } from '../../node/src/modules/repos/_domain/policy.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'

const encodeB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const encodeHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))
const scopeIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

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
    headers: { Origin: app.url, 'Content-Type': 'application/json', 'X-XP-Token': app.csrfToken },
    body: JSON.stringify(body),
  })
}

describe('Vault Signed Node Registry, Ed25519 nodeKey probe, Hedged Parallel K=3 failover, and Equivocation Detection', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-nodes-'))
  const cleanupNodes: RunningNode[] = []
  let vault: RunningVaultApp | null = null

  afterAll(async () => {
    if (vault) await vault.stop().catch(() => {})
    await Promise.all(cleanupNodes.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('imports signed registry releases, rejects forged/rollback/private lookups, escapes dead+imposter+tarpit nodes, and catches equivocation', async () => {
    const node1 = await startNode({ dataDir: join(workDir, 'n1'), host: '127.0.0.1', port: 0 })
    const node2 = await startNode({ dataDir: join(workDir, 'n2'), host: '127.0.0.1', port: 0 })
    const imposter = await startNode({ dataDir: join(workDir, 'imp'), host: '127.0.0.1', port: 0 })
    cleanupNodes.push(node1, node2, imposter)

    // Create a real scoped root and head signer for the official registry scope.
    const rootOwner = await makeScopePerson('failover-root-owner')
    const headSigner = await makeScopePerson('failover-head-signer')
    const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
    const root = rootRef(rootFirst, 'xpscapes', 'root')
    const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
    const rootBootstrapHex = encodeHex(boot.bytes)

    vault = await startVaultApp({
      homeDir: join(workDir, 'vault-home'),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      rootBootstrapHex,
    })

    // Create signed author + registry delegate identity
    const aliceSk = testKey('sk-ed25519')
    const gitKeyPath = join(workDir, 'alice-git')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', gitKeyPath])
    const gitPub = keyLine(readFileSync(`${gitKeyPath}.pub`, 'utf8'))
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
              const sig = readFileSync(`${f}.sig`, 'utf8')
              rmSync(f, { force: true })
              rmSync(`${f}.sig`, { force: true })
              return sig
            },
          },
        ],
        [testKey('sk-ed25519')],
        ['sk-ssh-ed25519@openssh.com'],
      ),
    ]
    const va = await verifyLog(aliceLog)
    if (va.status !== 'valid') throw new Error(va.reason)

    // Publish Scape on Node 1 and mirror onto Node 2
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
    const policy: OwnerPolicy = { id: await policyId(policyBody), ...policyBody }
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node1.origin,
      issued: new Date().toISOString(),
      name: 'aurora-k3',
      owner: va.state.person,
      branch: 'main',
      project: 'proj-aurora-k3',
      releaseBranch: 'main',
      policy,
    })
    expect(
      (
        await fetch(`${node1.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeB64(createBytes),
            signer: {
              key: aliceSk.publicKey,
              keylog: va.state.head,
              signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    const srcDir = join(workDir, 'src')
    await runGit(workDir, ['init', '--initial-branch=main', srcDir])
    await runGit(srcDir, ['config', 'user.name', 'Alice'])
    await runGit(srcDir, ['config', 'user.email', 'alice@example.test'])
    await runGit(srcDir, ['config', 'gpg.format', 'ssh'])
    await runGit(srcDir, ['config', 'user.signingkey', gitKeyPath])
    writeFileSync(join(srcDir, 'scape.pal'), '(scape "Aurora K3" :language 2)\n')
    await runGit(srcDir, ['add', '.'])
    await runGit(srcDir, ['commit', '-m', 'init'])
    const commitId = (await runGit(srcDir, ['rev-parse', 'HEAD'])).stdout.trim()
    const sourceTree = (await readWorkTree(srcDir, commitId)).tree
    expect((await runGit(srcDir, ['push', '--signed', `${node1.url}/git/aurora-k3.git`, 'main'])).status).toBe(0)

    const enc = new TextEncoder()
    const pkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "Aurora K3" :language 2)\n')],
        ['content/beam.pal', enc.encode('0.88\n')],
      ]),
    )
    const relBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: 'proj-aurora-k3',
      branch: 'main',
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
        await fetch(`${node1.url}/api/v1/repos/aurora-k3/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            proof: {
              bytes: encodeB64(relBytes),
              signatures: [
                {
                  person: va.state.person,
                  key: aliceSk.publicKey,
                  signature: aliceSk.sign(relBytes, RELEASE_NAMESPACE),
                },
              ],
            },
            packageBase64: encodeB64(pkg.data),
          }),
        })
      ).status,
    ).toBe(201)

    const exprs = (await (await fetch(`${node1.url}/api/v1/expressions?summary=1`)).json()) as {
      expressions: Array<{ id: string; sources: Array<{ entry: string }> }>
    }
    const beamV2 = exprs.expressions.find(
      (e) => e.sources.some((s) => s.entry === 'beam') && e.id.startsWith('closure2:'),
    )!.id

    expect((await node2.syncFromPeer(node1.url, 'aurora-k3')).syncedReleases).toBe(1)

    // Build and import a real cryptographically signed scoped Node Registry `.scape` release into Vault.
    const now = new Date()
    const future = scopeIso(now.getTime() + 90 * 86_400_000)
    const headExpiry = scopeIso(now.getTime() + 14 * 86_400_000)
    const grantExpiry = scopeIso(now.getTime() + 180 * 86_400_000)
    const opStmt1 = 'stmt1:' + '1'.repeat(64)
    const opStmt2 = 'stmt1:' + '2'.repeat(64)
    const opStmt3 = 'stmt1:' + '3'.repeat(64)
    const regPkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "Seed Registry" :language 2)\n')],
        [
          'statements/nodes.json',
          enc.encode(
            JSON.stringify({
              v: 1,
              kind: 'node-registry',
              sequence: 0,
              issued: now.toISOString(),
              expires: future,
              nodes: [
                {
                  nodeKey: node1.nodeKey,
                  originHint: node1.origin,
                  operator: va.state.person,
                  operatorStatement: opStmt1,
                  roles: ['seed', 'mirror'],
                  region: 'us-east',
                  since: now.toISOString(),
                  expires: future,
                },
                {
                  nodeKey: 'nodekey1:' + 'e'.repeat(64), // WRONG pinned nodeKey for imposter!
                  originHint: imposter.origin,
                  operator: 'keylog1:' + '2'.repeat(64),
                  operatorStatement: opStmt2,
                  roles: ['mirror'],
                  region: 'eu-west',
                  since: now.toISOString(),
                  expires: future,
                },
                {
                  nodeKey: node2.nodeKey,
                  originHint: node2.origin,
                  operator: 'keylog1:' + '3'.repeat(64),
                  operatorStatement: opStmt3,
                  roles: ['mirror'],
                  region: 'ca-central',
                  since: now.toISOString(),
                  expires: future,
                },
              ],
            }),
          ),
        ],
      ]),
    )
    const regGrant = await makeScopeGrant({
      root,
      delegate: policy,
      previous: null,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      expires: grantExpiry,
    })
    await anchorAll(rootOwner, [regGrant])
    const regHead = await makeScopeHead({
      root,
      by: [headSigner],
      scopes: [headScope(regGrant)],
      expires: headExpiry,
    })
    const evidence = evidenceToJson({
      v: 1,
      kind: 'xpscapes-scope-evidence',
      root,
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [regGrant.bytes],
      heads: [regHead.file],
      logs: [rootOwner.snap(), headSigner.snap(), [...aliceLog]],
      later: [],
    })
    const regRelBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest: regPkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: va.state.person, keylog: va.state.head }],
    })

    // Forged signature MUST be refused (403 invalid for forged sig under known key; 422 cannot-verify for unknown key),
    // even if the body supplies an attacker trust.policy!
    const rogue = testKey('sk-ed25519')
    const forgedImport = await authedPost(vault, '/api/nodes/registry', {
      packageBase64: encodeB64(regPkg.data),
      proof: {
        bytes: encodeB64(regRelBytes),
        signatures: [
          { person: va.state.person, key: aliceSk.publicKey, signature: rogue.sign(regRelBytes, RELEASE_NAMESPACE) },
        ],
      },
      evidence,
      trust: { policy, logs: [toWire(aliceLog)] },
    })
    expect(forgedImport.status).toBe(403)

    const unknownKeyImport = await authedPost(vault, '/api/nodes/registry', {
      packageBase64: encodeB64(regPkg.data),
      proof: {
        bytes: encodeB64(regRelBytes),
        signatures: [
          { person: va.state.person, key: rogue.publicKey, signature: rogue.sign(regRelBytes, RELEASE_NAMESPACE) },
        ],
      },
      evidence,
      trust: { policy, logs: [toWire(aliceLog)] },
    })
    expect(unknownKeyImport.status).toBe(422)

    // Valid signed scoped registry release imports cleanly (201) and persists scope files on disk.
    const validImport = await authedPost(vault, '/api/nodes/registry', {
      packageBase64: encodeB64(regPkg.data),
      proof: {
        bytes: encodeB64(regRelBytes),
        signatures: [
          { person: va.state.person, key: aliceSk.publicKey, signature: aliceSk.sign(regRelBytes, RELEASE_NAMESPACE) },
        ],
      },
      evidence,
    })
    expect(validImport.status).toBe(201)
    const regScopeDir = join(
      vault.homeDir,
      'releases',
      folderName(OFFICIAL_REGISTRY_PROJECT),
      folderName(OFFICIAL_REGISTRY_BRANCH),
    )
    expect(existsSync(join(regScopeDir, 'root.json'))).toBe(true)
    expect(existsSync(join(regScopeDir, 'records.json'))).toBe(true)
    expect(existsSync(join(regScopeDir, 'heads.json'))).toBe(true)
    expect(existsSync(join(regScopeDir, 'logs.json'))).toBe(true)
    expect(existsSync(join(regScopeDir, 'registry-artifact.json'))).toBe(true)
    expect(existsSync(join(regScopeDir, 'checkpoint.json'))).toBe(true)

    // Probe detects Node 1 & Node 2 as verified live, and rejects Imposter's mismatched nodeKey!
    const probeRes = await authedPost(vault, '/api/nodes/probe', {})
    expect(probeRes.status).toBe(200)
    const probe = (await probeRes.json()) as {
      results: Array<{ origin: string; ok: boolean; nodeKeyVerified: boolean }>
    }
    expect(probe.results.find((r) => r.origin === node1.origin)?.nodeKeyVerified).toBe(true)
    expect(probe.results.find((r) => r.origin === node2.origin)?.nodeKeyVerified).toBe(true)
    expect(probe.results.find((r) => r.origin === imposter.origin)?.ok).toBe(false)

    // Consistent multi-node check across Node 1 & Node 2 -> status 'consistent'
    const consistentRes = await authedPost(vault, '/api/nodes/check-repo', { repo: 'aurora-k3' })
    expect(consistentRes.status).toBe(200)
    const consistent = (await consistentRes.json()) as {
      observedCount: number
      result: { status: string; highestSequence: number }
    }
    expect(consistent.observedCount).toBe(2)
    expect(consistent.result.status).toBe('consistent')
    expect(consistent.result.highestSequence).toBe(0)

    // Kill Node 1 -> Vault Hedged Parallel K=3 resolves closure2: from Node 2 and caches in Layer 1!
    await node1.stop()
    const resolvedRes = await authedPost(vault, '/api/nodes/resolve-expression', { id: beamV2 })
    expect(resolvedRes.status).toBe(200)
    const resolved = (await resolvedRes.json()) as { source: string; nodeOrigin: string; nodeKeyVerified: boolean }
    expect(resolved.source).toBe('remote-node')
    expect(resolved.nodeOrigin).toBe(node2.origin)
    expect(resolved.nodeKeyVerified).toBe(true)

    // Layer 1 cache stores closure2 files directly under cache/expressions/<hex>.{meta.json,scape} (no closure1/ subdir)
    const beamHex = beamV2.slice('closure2:'.length)
    expect(existsSync(join(vault.homeDir, 'cache', 'expressions', `${beamHex}.meta.json`))).toBe(true)
    expect(existsSync(join(vault.homeDir, 'cache', 'expressions', `${beamHex}.scape`))).toBe(true)
    expect(existsSync(join(vault.homeDir, 'cache', 'expressions', 'closure1'))).toBe(false)

    // Second lookup serves straight from Layer 1 verified local cache!
    const cachedRes = await authedPost(vault, '/api/nodes/resolve-expression', { id: beamV2 })
    expect(cachedRes.status).toBe(200)
    expect(((await cachedRes.json()) as { source: string }).source).toBe('local-cache')

    // Pure closure2: rule: closure1: IDs MUST be refused (400)!
    expect(
      (await authedPost(vault, '/api/nodes/resolve-expression', { id: 'closure1:' + 'c'.repeat(64) })).status,
    ).toBe(400)

    // Pure sources[] rule: a node returning only top-level { repo, manifest, entry } (no sources[]) MUST be rejected!
    const legacyExprServer = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/expressions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: beamV2,
            repo: 'aurora-k3',
            manifest: pkg.id,
            entry: 'beam',
          }),
        )
        return
      }
      if (req.url?.includes('/packages/')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(pkg.data)
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => legacyExprServer.listen(0, '127.0.0.1', r))
    const legacyExprOrigin = `http://127.0.0.1:${(legacyExprServer.address() as AddressInfo).port}`
    const freshVault = await startVaultApp({
      homeDir: join(workDir, 'vault-sources-only'),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
    })
    try {
      const legacyResolve = await authedPost(freshVault, '/api/nodes/resolve-expression', {
        id: beamV2,
        nodeUrl: legacyExprOrigin,
      })
      expect(legacyResolve.status).toBe(502)
      const legacyBody = (await legacyResolve.json()) as { error?: string }
      expect(legacyBody.error).toContain('missing-sources')
    } finally {
      await freshVault.stop()
      await new Promise<void>((r) => legacyExprServer.close(() => r()))
    }

    // Hard privacy rule: cipher1: / env1: MUST be refused (400)!
    expect((await authedPost(vault, '/api/nodes/resolve-expression', { id: 'cipher1:' + 'a'.repeat(64) })).status).toBe(
      400,
    )
    expect((await authedPost(vault, '/api/nodes/resolve-expression', { id: 'env1:' + 'b'.repeat(64) })).status).toBe(
      400,
    )

    // Multi-node Equivocation Alarm: hostile personal node advertises a conflicting stmt1: at seq=0!
    const evilServer = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/repos/aurora-k3/releases')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            repo: 'aurora-k3',
            releases: [{ id: 'stmt1:' + 'f'.repeat(64), sequence: 0, previous: null }],
          }),
        )
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => evilServer.listen(0, '127.0.0.1', r))
    const evilOrigin = `http://127.0.0.1:${(evilServer.address() as AddressInfo).port}`
    try {
      expect((await authedPost(vault, '/api/nodes/personal', { urls: [evilOrigin] })).status).toBe(200)
      const eqRes = await authedPost(vault, '/api/nodes/check-repo', { repo: 'aurora-k3' })
      expect(eqRes.status).toBe(200)
      const eq = (await eqRes.json()) as {
        result: { status: string; conflicts?: Array<{ sequence: number; idsByOrigin: Record<string, string> }> }
      }
      expect(eq.result.status).toBe('equivocation')
      expect(eq.result.conflicts?.[0]?.sequence).toBe(0)
      expect(Object.keys(eq.result.conflicts?.[0]?.idsByOrigin ?? {})).toEqual(
        expect.arrayContaining([evilOrigin, node2.origin]),
      )
    } finally {
      await new Promise<void>((r) => evilServer.close(() => r()))
    }
  })
})
