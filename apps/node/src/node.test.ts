import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, policyOrder } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { inception, rotation, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { generateVaultKeyPair, openVaultObject, sealVaultObject } from '@xpscapes/protocol/vault'
import { pack } from '@xpscapes/scape-core/package'
import { openRelease } from '@xpscapes/scape-core/proof'
import { borrow } from '@xpscapes/scape-core/reuse'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { ExpressionsRepo } from './modules/expressions/_repo/expressions-repo.ts'
import { VAULT_KEY_BIND_NAMESPACE } from './modules/identities/_domain/identity.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'
import { VAULT_PUT_NAMESPACE } from './modules/vault/_domain/vault-auth.ts'

const toWireLog = (log: readonly Signed[]) =>
  log.map((entry) => ({
    bytes: encodeBase64(entry.bytes),
    signatures: entry.signatures,
  }))

function makeGitKey(
  dir: string,
  name: string,
): { path: string; pubLine: string; sign: (msg: Uint8Array, ns: string) => string } {
  const keyPath = join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath])
  const pubLine = keyLine(readFileSync(keyPath + '.pub', 'utf8'))
  const sign = (msg: Uint8Array, ns: string): string => {
    const file = join(dir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    writeFileSync(file, msg)
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', ns, file])
    const sig = readFileSync(file + '.sig', 'utf8')
    rmSync(file, { force: true })
    rmSync(file + '.sig', { force: true })
    return sig
  }
  return { path: keyPath, pubLine, sign }
}

async function makeScapePackage(title: string, depth: string) {
  const enc = new TextEncoder()
  const files = new Map<string, Uint8Array<ArrayBuffer>>([
    ['scape.pal', enc.encode(`(scape "${title}" :language 2)\n`)],
    [
      'content/words/swell.pal',
      enc.encode(
        `(define swell :length (bars 4) :depth (range 0 0.5 ${depth} 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n`,
      ),
    ],
    ['content/scene.pal', enc.encode('(scene (rings (radius (swell))))\n')],
  ])
  return pack(files)
}

function runGit(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        ...env,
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

describe('xpscapes-node@1 hardened node service', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-test-'))
  let node: RunningNode
  let strictNode: RunningNode
  let tinyPushNode: RunningNode

  let aliceSk: TestKey
  let aliceRot: TestKey
  let aliceGitKey: ReturnType<typeof makeGitKey>
  let alicePerson: string
  let aliceHead: string
  let aliceLog: Signed[]

  let attackerSk: TestKey
  let attackerPerson: string
  let attackerHead: string

  beforeAll(async () => {
    node = await startNode({
      dataDir: join(workDir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    strictNode = await startNode({
      dataDir: join(workDir, 'strict-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    tinyPushNode = await startNode({
      dataDir: join(workDir, 'tiny-push-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: false,
      maxGitPushBytes: 64,
    })

    // Alice holds a hardware sk-ed25519 key (required suite) plus a real OpenSSH ed25519 key for git push --signed.
    aliceSk = testKey('sk-ed25519')
    aliceRot = testKey('sk-ed25519')
    aliceGitKey = makeGitKey(workDir, 'alice_git_ed25519')
    const gitTestKey: TestKey = {
      publicKey: aliceGitKey.pubLine,
      sign: (msg, ns) => aliceGitKey.sign(msg, ns),
    }
    const aliceEntry0 = await inception([aliceSk, gitTestKey], [aliceRot], ['sk-ssh-ed25519@openssh.com'])
    aliceLog = [aliceEntry0]
    const checkedAlice = await verifyLog(aliceLog)
    if (checkedAlice.status !== 'valid') throw new Error(checkedAlice.reason)
    alicePerson = checkedAlice.state.person
    aliceHead = checkedAlice.state.head

    // Attacker M also has a valid hardware identity registered on the node.
    attackerSk = testKey('sk-ed25519')
    const attackerRot = testKey('sk-ed25519')
    const attackerEntry0 = await inception([attackerSk], [attackerRot], ['sk-ssh-ed25519@openssh.com'])
    const checkedAttacker = await verifyLog([attackerEntry0])
    if (checkedAttacker.status !== 'valid') throw new Error(checkedAttacker.reason)
    attackerPerson = checkedAttacker.state.person
    attackerHead = checkedAttacker.state.head

    // Register Alice and Attacker M on the main node.
    const r1 = await fetch(`${node.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog(aliceLog) }),
    })
    expect(r1.status).toBe(201)
    const r2 = await fetch(`${node.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog([attackerEntry0]) }),
    })
    expect(r2.status).toBe(201)
  })

  afterAll(async () => {
    await Promise.all([node?.stop(), strictNode?.stop(), tinyPushNode?.stop()])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('exposes /api/v1/health with origin and configured limits and rejects unversioned /health', async () => {
    const res = await fetch(`${node.url}/api/v1/health`)
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-headers')).toBe('Content-Type, X-XP-Auth')
    const data = (await res.json()) as Record<string, unknown>
    expect(data.ok).toBe(true)
    expect(data.protocol).toBe('xpscapes-node@1')
    expect(data.origin).toBe(node.origin)
    expect(data.requireHardware).toBe(true)

    const legacyHealth = await fetch(`${node.url}/health`)
    expect(legacyHealth.status).toBe(404)
  })

  it('refuses software-only key logs when requireHardware is true and blocks rollbacks & conflicts', async () => {
    const swDev = testKey('ed25519')
    const swNext = testKey('ed25519')
    const swLog = [await inception([swDev], [swNext], ['ssh-ed25519'])]
    const refused = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog(swLog) }),
    })
    expect(refused.status).toBe(400)

    // Register a hardware identity, rotate it, then attempt rollback & conflicting fork.
    const dev1 = testKey('sk-ed25519')
    const rot1 = testKey('sk-ed25519')
    const dev2 = testKey('sk-ed25519')
    const rot2 = testKey('sk-ed25519')
    const e0 = await inception([dev1], [rot1], ['sk-ssh-ed25519@openssh.com'])
    const e1 = await rotation(e0, 1, rot1, [dev2], [rot2], { suites: ['sk-ssh-ed25519@openssh.com'] })
    const e1Fork = await rotation(e0, 1, rot1, [dev1], [rot2], { suites: ['sk-ssh-ed25519@openssh.com'] })

    const reg0 = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog([e0]) }),
    })
    expect(reg0.status).toBe(201)

    // Bare array on POST /api/v1/identities is strictly rejected with 400 (must be { log, vaultKeyBinding? }).
    const bareArray = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toWireLog([e0])),
    })
    expect(bareArray.status).toBe(400)

    const regSame = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog([e0]) }),
    })
    expect(regSame.status).toBe(200)

    const reg1 = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog([e0, e1]) }),
    })
    expect(reg1.status).toBe(200)

    const rollback = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog([e0]) }),
    })
    expect(rollback.status).toBe(409)

    const conflict = await fetch(`${strictNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog([e0, e1Fork]) }),
    })
    expect(conflict.status).toBe(409)
  })

  it('pins policy + node origin on repo-create, blocks attacker policy hijack, enforces git commit + strict freshness + borrow()', async () => {
    const policyBody = { owners: [alicePerson], threshold: 1 }
    const alicePolicyId = await policyId(policyBody)
    const policy = { id: alicePolicyId, ...policyBody }
    const project = 'project1:0123456789abcdef0123456789abcdef'
    const releaseBranch = 'branch1:main'

    // 1. Wrong node origin is refused (prevents cross-node replay).
    const wrongOriginBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: 'https://other-node.example',
      issued: new Date().toISOString(),
      name: 'aurora',
      owner: alicePerson,
      branch: 'main',
      project,
      releaseBranch,
      policy,
    })
    const wrongOriginRes = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(wrongOriginBytes),
        signer: {
          key: aliceSk.publicKey,
          keylog: aliceHead,
          signature: aliceSk.sign(wrongOriginBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(wrongOriginRes.status).toBe(403)

    // 2. Valid repo-create pins policy, project, releaseBranch and creates bare repo + mirror.
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'aurora',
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
        recordBytesBase64: encodeBase64(createBytes),
        signer: {
          key: aliceSk.publicKey,
          keylog: aliceHead,
          signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(createRes.status).toBe(201)

    // 3. Real git push --signed to smart HTTP + dumb-HTTP static mirror verification.
    const localRepo = join(workDir, 'alice-aurora-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', localRepo])).status).toBe(0)
    expect((await runGit(localRepo, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(localRepo, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(localRepo, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(localRepo, ['config', 'user.signingkey', aliceGitKey.path])).status).toBe(0)
    writeFileSync(join(localRepo, 'scape.pal'), '(scape "Aurora" :language 2)\n')
    expect((await runGit(localRepo, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(localRepo, ['commit', '-m', 'Initial Scape'])).status).toBe(0)
    const commit0 = (await runGit(localRepo, ['rev-parse', 'HEAD'])).stdout.trim()
    const sourceTree0 = (await readWorkTree(localRepo, commit0)).tree

    // Release naming commit0 BEFORE push must fail 409 (commit not on refs/heads/main).
    const pkg0 = await makeScapePackage('Aurora', '0.35')
    const rel0Record: Release = {
      v: 1,
      kind: 'release',
      project,
      branch: releaseBranch,
      commit: { algorithm: 'sha1', id: commit0 },
      sourceTree: sourceTree0,
      manifest: pkg0.id,
      previous: null,
      sequence: 0,
      policy: alicePolicyId,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    }
    const rel0Bytes = encodeRelease(rel0Record)
    const rel0Proof = {
      bytes: encodeBase64(rel0Bytes),
      signatures: [
        { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(rel0Bytes, RELEASE_NAMESPACE) },
      ],
    }

    const beforePushRes = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: rel0Proof, packageBase64: encodeBase64(pkg0.data) }),
    })
    expect(beforePushRes.status).toBe(409)

    // Push commit0 with --signed -> succeeds and updates static mirror.
    const push0 = await runGit(localRepo, ['push', '--signed', `${node.url}/git/aurora.git`, 'main'])
    expect(push0.status).toBe(0)

    // Clone from dumb-HTTP static mirror and confirm private files are blocked.
    const mirrorClone = join(workDir, 'mirror-clone')
    expect((await runGit(workDir, ['clone', `${node.url}/mirrors/aurora.git`, mirrorClone])).status).toBe(0)
    expect(readFileSync(join(mirrorClone, 'scape.pal'), 'utf8')).toBe('(scape "Aurora" :language 2)\n')
    expect((await fetch(`${node.url}/mirrors/aurora.git/config`)).status).toBe(404)
    expect((await fetch(`${node.url}/mirrors/aurora.git/xpscapes-signers`)).status).toBe(404)

    // 4. CLAUDE #1 REGRESSION: Attacker M tries to hijack Alice's repo with a spoofed policy {owners:[Alice,M],threshold:1}.
    const spoofPolicyBody = { owners: policyOrder([alicePerson, attackerPerson]), threshold: 1 }
    const spoofPolicyId = await policyId(spoofPolicyBody)
    const hijackRecord: Release = {
      v: 1,
      kind: 'release',
      project,
      branch: releaseBranch,
      commit: { algorithm: 'sha1', id: commit0 },
      sourceTree: sourceTree0,
      manifest: pkg0.id,
      previous: null,
      sequence: 0,
      policy: spoofPolicyId,
      signers: [{ person: attackerPerson, keylog: attackerHead }],
    }
    const hijackBytes = encodeRelease(hijackRecord)
    const hijackProof = {
      bytes: encodeBase64(hijackBytes),
      signatures: [
        {
          person: attackerPerson,
          key: attackerSk.publicKey,
          signature: attackerSk.sign(hijackBytes, RELEASE_NAMESPACE),
        },
      ],
    }
    const hijackRes = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: hijackProof, packageBase64: encodeBase64(pkg0.data) }),
    })
    expect(hijackRes.status).toBe(403)

    // 5. Streaming package upload PUT /packages/:manifestHex.scape requires a single-use ?upload=<ticket> from POST /uploads.
    const manifestHex0 = pkg0.id.slice('sha256:'.length)
    const unauthPut = await fetch(`${node.url}/api/v1/repos/aurora/packages/${manifestHex0}.scape`, {
      method: 'PUT',
      body: pkg0.data,
    })
    expect(unauthPut.status).toBe(401)

    // Legacy X-XP-Proof header without ?upload=<ticket> is rejected with 401.
    const legacyHeaderPut = await fetch(`${node.url}/api/v1/repos/aurora/packages/${manifestHex0}.scape`, {
      method: 'PUT',
      headers: { 'X-XP-Proof': encodeBase64(new TextEncoder().encode(JSON.stringify(rel0Proof))) },
      body: pkg0.data,
    })
    expect(legacyHeaderPut.status).toBe(401)

    const attackerTicket = await fetch(`${node.url}/api/v1/repos/aurora/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: hijackProof }),
    })
    expect(attackerTicket.status).toBe(403)

    const bogusTicketPut = await fetch(
      `${node.url}/api/v1/repos/aurora/packages/${manifestHex0}.scape?upload=bogusticket`,
      {
        method: 'PUT',
        body: pkg0.data,
      },
    )
    expect(bogusTicketPut.status).toBe(403)

    const goodTicketRes = await fetch(`${node.url}/api/v1/repos/aurora/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: rel0Proof }),
    })
    expect(goodTicketRes.status).toBe(201)
    const { upload: uploadTicket0 } = (await goodTicketRes.json()) as { upload: string; manifestHex: string }

    const goodPut = await fetch(
      `${node.url}/api/v1/repos/aurora/packages/${manifestHex0}.scape?upload=${encodeURIComponent(uploadTicket0)}`,
      {
        method: 'PUT',
        body: pkg0.data,
      },
    )
    expect(goodPut.status).toBe(201)

    // Upload ticket is single-use: replaying it returns 403.
    const reusedTicketPut = await fetch(
      `${node.url}/api/v1/repos/aurora/packages/${manifestHex0}.scape?upload=${encodeURIComponent(uploadTicket0)}`,
      {
        method: 'PUT',
        body: pkg0.data,
      },
    )
    expect(reusedTicketPut.status).toBe(403)

    // Publish seq 0 using ONLY { proof } (reads staged package!).
    const pub0Res = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: rel0Proof }),
    })
    expect(pub0Res.status).toBe(201)
    const pub0 = (await pub0Res.json()) as {
      id: string
      scapeUrl: string
      proofUrl: string
      trustUrl: string
      expressions: string[]
    }

    // Idempotent duplicate returns 200.
    const dup0 = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: rel0Proof }),
    })
    expect(dup0.status).toBe(200)

    // Artifacts verify end-to-end with openRelease()!
    const [scapeRes, proofRes, trustRes] = await Promise.all([
      fetch(`${node.url}${pub0.scapeUrl}`),
      fetch(`${node.url}${pub0.proofUrl}`),
      fetch(`${node.url}${pub0.trustUrl}`),
    ])
    expect(scapeRes.status).toBe(200)
    expect(proofRes.status).toBe(200)
    expect(trustRes.status).toBe(200)
    const scapeBuf = new Uint8Array(await scapeRes.arrayBuffer())
    const opened = await openRelease(scapeBuf, await proofRes.text(), await trustRes.text())
    expect(opened.release.id).toBe(pub0.id)
    expect(opened.project).toBe(project)

    // Shared expression IDs match borrow() bit-for-bit using the canonical sources[]-only closure2: schema!
    const expectedSwell = await borrow(pkg0.data, 'words/swell', { pin: pkg0.id })
    expect(pub0.expressions).toContain(expectedSwell.id)
    const exprRes = await fetch(`${node.url}/api/v1/expressions/${encodeURIComponent(expectedSwell.id)}`)
    expect(exprRes.status).toBe(200)
    const exprJson = (await exprRes.json()) as {
      id: string
      kind: string
      sources: Array<{ repo: string; entry: string; manifest: string; release: string; sequence: number }>
    }
    expect(exprJson.id).toBe(expectedSwell.id)
    expect(exprJson.kind).toBe('expression')
    expect('entry' in exprJson).toBe(false)
    expect('manifest' in exprJson).toBe(false)
    expect('repo' in exprJson).toBe(false)
    expect('ids' in exprJson).toBe(false)
    expect('closureVersion' in exprJson).toBe(false)
    expect(exprJson.sources[0]?.entry).toBe('words/swell')
    expect(exprJson.sources[0]?.manifest).toBe(pkg0.id)
    expect(exprJson.sources[0]?.repo).toBe('aurora')

    // GET /api/v1/repos/:name always returns full releases (no ?summary=1 alias; use /meta for lightweight summary).
    const repoGet = (await (await fetch(`${node.url}/api/v1/repos/aurora?summary=1`)).json()) as Record<string, unknown>
    expect('releases' in repoGet).toBe(true)

    // Catalog lists aurora.git with site Explorer-compatible repos[], releases[], counts, and GET packageUrl!
    const catalogRes = await fetch(`${node.url}/api/v1/catalog`)
    expect(catalogRes.status).toBe(200)
    const catalog = (await catalogRes.json()) as {
      identities: number
      expressions: number
      repos: { name: string; latest: { trustUrl: string; packageUrl: string } }[]
      releases: { repo: string; packageUrl: string; proofUrl: string; trustUrl: string }[]
    }
    expect(catalog.identities).toBeGreaterThanOrEqual(2)
    expect(catalog.expressions).toBeGreaterThanOrEqual(1)
    expect(catalog.repos[0]?.name).toBe('aurora.git')
    expect(catalog.releases[0]?.repo).toBe('aurora.git')
    const pkgGet = await fetch(`${node.url}${catalog.releases[0]!.packageUrl}`)
    expect(pkgGet.status).toBe(200)
    expect((await pkgGet.arrayBuffer()).byteLength).toBe(pkg0.data.byteLength)

    // 6. Strict freshness: gap (seq 2) -> 409; valid next (seq 1) -> 201; rollback (seq 0) -> 409.
    const pkg1 = await makeScapePackage('Aurora v2', '0.45')
    const rel0Id = await recordId('stmt1', rel0Bytes)

    const gapRecord: Release = {
      ...rel0Record,
      manifest: pkg1.id,
      previous: rel0Id,
      sequence: 2,
    }
    const gapBytes = encodeRelease(gapRecord)
    const gapRes = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(gapBytes),
          signatures: [
            { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(gapBytes, RELEASE_NAMESPACE) },
          ],
        },
        packageBase64: encodeBase64(pkg1.data),
      }),
    })
    expect(gapRes.status).toBe(409)

    const nextRecord: Release = {
      ...rel0Record,
      manifest: pkg1.id,
      previous: rel0Id,
      sequence: 1,
    }
    const nextBytes = encodeRelease(nextRecord)
    const nextRes = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(nextBytes),
          signatures: [
            { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(nextBytes, RELEASE_NAMESPACE) },
          ],
        },
        packageBase64: encodeBase64(pkg1.data),
      }),
    })
    expect(nextRes.status).toBe(201)

    // Rollback to seq 0 must fail 409!
    const rollbackRes = await fetch(`${node.url}/api/v1/repos/aurora/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: rel0Proof }),
    })
    expect(rollbackRes.status).toBe(409)

    // HG-7: Replaying an already-published public proof to POST /uploads must fail 409!
    const staleUploadTicket = await fetch(`${node.url}/api/v1/repos/aurora/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: rel0Proof }),
    })
    expect(staleUploadTicket.status).toBe(409)
  })

  it('caps oversized git push bodies with 413', async () => {
    const dev = testKey('ed25519')
    const rot = testKey('ed25519')
    const log = [await inception([dev], [rot], ['ssh-ed25519'])]
    const checked = await verifyLog(log)
    if (checked.status !== 'valid') throw new Error(checked.reason)
    await fetch(`${tinyPushNode.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog(log) }),
    })
    const policyBody = { owners: [checked.state.person], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: tinyPushNode.origin,
      issued: new Date().toISOString(),
      name: 'capped',
      owner: checked.state.person,
      branch: 'main',
      project: 'project1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      releaseBranch: 'branch1:main',
      policy,
    })
    const createRes = await fetch(`${tinyPushNode.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(createBytes),
        signer: {
          key: dev.publicKey,
          keylog: checked.state.head,
          signature: dev.sign(createBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(createRes.status).toBe(201)

    const hugeRes = await fetch(`${tinyPushNode.url}/git/capped.git/git-receive-pack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-git-receive-pack-request' },
      body: new Uint8Array(256),
    })
    expect(hugeRes.status).toBe(413)
  })

  it('stores and retrieves batch-authorized PQ vault ciphertext and envelopes with exact digest checks', async () => {
    const aliceVaultKeys = generateVaultKeyPair()
    const secret = new TextEncoder().encode('private family scape archive — zero plaintext on node')
    const sealed = sealVaultObject(secret, [aliceVaultKeys.publicKey])

    const issued = new Date().toISOString()
    const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    const authRecordBytes = encodeRecord({
      v: 1,
      kind: 'vault-put',
      node: node.origin,
      owner: alicePerson,
      ids: [sealed.ciphertextId, sealed.envelopeId],
      issued,
      expires,
    })
    const authHeader = encodeBase64(
      new TextEncoder().encode(
        JSON.stringify({
          recordBytesBase64: encodeBase64(authRecordBytes),
          signer: {
            key: aliceSk.publicKey,
            keylog: aliceHead,
            signature: aliceSk.sign(authRecordBytes, VAULT_PUT_NAMESPACE),
          },
        }),
      ),
    )

    // Upload BOTH ciphertext + envelope under ONE single hardware-signed batch record!
    const putCipher = await fetch(`${node.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`, {
      method: 'PUT',
      headers: { 'X-XP-Auth': authHeader },
      body: Buffer.from(sealed.ciphertextBlob),
    })
    expect(putCipher.status).toBe(201)

    const putEnv = await fetch(`${node.url}/api/v1/vault/${encodeURIComponent(sealed.envelopeId)}`, {
      method: 'PUT',
      headers: { 'X-XP-Auth': authHeader },
      body: Buffer.from(sealed.keyEnvelope),
    })
    expect(putEnv.status).toBe(201)

    // Tampered digest is refused (400).
    const badBytes = new Uint8Array(sealed.ciphertextBlob)
    badBytes[0] = (badBytes[0]! ^ 0xff) & 0xff
    const tamperedPut = await fetch(`${node.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`, {
      method: 'PUT',
      headers: { 'X-XP-Auth': authHeader },
      body: badBytes,
    })
    expect(tamperedPut.status).toBe(400)

    // Unauthorized object ID not listed in authRecord.ids is refused (403).
    const unauthId = 'cipher1:' + '0'.repeat(64)
    const unauthPut = await fetch(`${node.url}/api/v1/vault/${encodeURIComponent(unauthId)}`, {
      method: 'PUT',
      headers: { 'X-XP-Auth': authHeader },
      body: new Uint8Array([1, 2, 3]),
    })
    expect(unauthPut.status).toBe(403)

    // Download opaque blobs and decrypt locally with ML-KEM-1024 + X25519 key pair!
    const [gotCipher, gotEnv] = await Promise.all([
      fetch(`${node.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`).then((r) => r.arrayBuffer()),
      fetch(`${node.url}/api/v1/vault/${encodeURIComponent(sealed.envelopeId)}`).then((r) => r.arrayBuffer()),
    ])
    const plaintext = openVaultObject(new Uint8Array(gotCipher), new Uint8Array(gotEnv), aliceVaultKeys)
    expect(new TextDecoder().decode(plaintext)).toBe('private family scape archive — zero plaintext on node')
  })

  it('closes N1-N5 & P1: concurrent repo-create race, concurrent publish lost-update, P1 plain-key human act, IPv6/origin normalization, bad percent-escape', async () => {
    // N5: malformed percent-escape returns 400 (never 500 or internal paths).
    const badEsc = await fetch(`${node.url}/api/v1/repos/%E0%A4%A`)
    expect(badEsc.status).toBe(400)

    // N4: trailing slash on configured origin normalizes cleanly.
    const slashNode = await startNode({
      dataDir: join(workDir, 'slash-origin-data'),
      host: '127.0.0.1',
      port: 0,
      origin: 'https://node.example.org/',
      requireHardware: true,
    })
    try {
      expect(slashNode.origin).toBe('https://node.example.org')
      const h = (await (await fetch(`${slashNode.url}/api/v1/health`)).json()) as { origin: string }
      expect(h.origin).toBe('https://node.example.org')
    } finally {
      await slashNode.stop()
    }

    // P1: Alice has an sk-* hardware key on her head, so signing repo-create with her plain ed25519 git key is REFUSED (403).
    const policyBody = { owners: [alicePerson], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const p1Bytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'plain-key-blocked',
      owner: alicePerson,
      branch: 'main',
      project: 'project1:99999999999999999999999999999999',
      releaseBranch: 'branch1:main',
      policy,
    })
    const p1Res = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(p1Bytes),
        signer: {
          key: aliceGitKey.pubLine,
          keylog: aliceHead,
          signature: aliceGitKey.sign(p1Bytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(p1Res.status).toBe(403)

    // N1: Concurrent POST /api/v1/repos for the exact same name -> strictly ONE 201 and ONE 409!
    const aliceRaceBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'race-repo',
      owner: alicePerson,
      branch: 'main',
      project: 'project1:22222222222222222222222222222222',
      releaseBranch: 'branch1:main',
      policy,
    })
    const attackerPolicyBody = { owners: [attackerPerson], threshold: 1 }
    const attackerPolicy = { id: await policyId(attackerPolicyBody), ...attackerPolicyBody }
    const attackerRaceBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'race-repo',
      owner: attackerPerson,
      branch: 'main',
      project: 'project1:33333333333333333333333333333333',
      releaseBranch: 'branch1:main',
      policy: attackerPolicy,
    })
    const [raceA, raceB] = await Promise.all([
      fetch(`${node.url}/api/v1/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeBase64(aliceRaceBytes),
          signer: {
            key: aliceSk.publicKey,
            keylog: aliceHead,
            signature: aliceSk.sign(aliceRaceBytes, REPO_CREATE_NAMESPACE),
          },
        }),
      }),
      fetch(`${node.url}/api/v1/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeBase64(attackerRaceBytes),
          signer: {
            key: attackerSk.publicKey,
            keylog: attackerHead,
            signature: attackerSk.sign(attackerRaceBytes, REPO_CREATE_NAMESPACE),
          },
        }),
      }),
    ])
    expect([raceA.status, raceB.status].toSorted()).toEqual([201, 409])

    // N2: Concurrent competing seq 0 releases on a fresh repo -> strictly ONE 201 and ONE 409 (no lost update / fork).
    const srcDir = join(workDir, 'n2-race-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', srcDir])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(srcDir, ['config', 'user.signingkey', aliceGitKey.path])).status).toBe(0)
    writeFileSync(join(srcDir, 'scape.pal'), '(scape "N2 Race" :language 2)\n')
    expect((await runGit(srcDir, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(srcDir, ['commit', '-m', 'Race'])).status).toBe(0)
    const commitId = (await runGit(srcDir, ['rev-parse', 'HEAD'])).stdout.trim()
    const n2SourceTree = (await readWorkTree(srcDir, commitId)).tree

    const n2CreateBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'n2-serial',
      owner: alicePerson,
      branch: 'main',
      project: 'project1:44444444444444444444444444444444',
      releaseBranch: 'branch1:main',
      policy,
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(n2CreateBytes),
            signer: {
              key: aliceSk.publicKey,
              keylog: aliceHead,
              signature: aliceSk.sign(n2CreateBytes, REPO_CREATE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)
    expect((await runGit(srcDir, ['push', '--signed', `${node.url}/git/n2-serial.git`, 'main'])).status).toBe(0)

    const [pkgA, pkgB] = await Promise.all([makeScapePackage('Fork A', '0.25'), makeScapePackage('Fork B', '0.45')])
    const makeRel = (manifest: string) => {
      const bytes = encodeRelease({
        v: 1,
        kind: 'release',
        project: 'project1:44444444444444444444444444444444',
        branch: 'branch1:main',
        commit: { algorithm: 'sha1', id: commitId },
        sourceTree: n2SourceTree,
        manifest,
        previous: null,
        sequence: 0,
        policy: policy.id,
        signers: [{ person: alicePerson, keylog: aliceHead }],
      })
      return {
        bytes: encodeBase64(bytes),
        signatures: [
          { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(bytes, RELEASE_NAMESPACE) },
        ],
      }
    }
    const [pubA, pubB] = await Promise.all([
      fetch(`${node.url}/api/v1/repos/n2-serial/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof: makeRel(pkgA.id), packageBase64: encodeBase64(pkgA.data) }),
      }),
      fetch(`${node.url}/api/v1/repos/n2-serial/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof: makeRel(pkgB.id), packageBase64: encodeBase64(pkgB.data) }),
      }),
    ])
    expect([pubA.status, pubB.status].toSorted()).toEqual([201, 409])
    const idx = (await (await fetch(`${node.url}/api/v1/repos/n2-serial/releases`)).json()) as { releases: unknown[] }
    expect(idx.releases.length).toBe(1)
  })

  it('preserves multi-publisher expression sources[], rejects uppercase .PAL, indexes standalone media, and serves closure2: expressions alongside /api/v1/health capabilities', async () => {
    const health = (await (await fetch(`${node.url}/api/v1/health`)).json()) as { capabilities?: string[] }
    expect(health.capabilities).toEqual(
      expect.arrayContaining([
        'repos-meta',
        'release-single',
        'expressions-v2',
        'expressions-multi-source',
        'repo-create-proof',
        'identity-vault-binding',
      ]),
    )

    const policyBody = { owners: [alicePerson], threshold: 1 }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const enc = new TextEncoder()
    const fakeWav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])

    const publishRepoWithFiles = async (
      repoName: string,
      project: string,
      files: Map<string, Uint8Array<ArrayBuffer>>,
    ) => {
      const createBytes = encodeRecord({
        v: 1,
        kind: 'repo-create',
        node: node.origin,
        issued: new Date().toISOString(),
        name: repoName,
        owner: alicePerson,
        branch: 'main',
        project,
        releaseBranch: 'branch1:main',
        policy,
      })
      expect(
        (
          await fetch(`${node.url}/api/v1/repos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recordBytesBase64: encodeBase64(createBytes),
              signer: {
                key: aliceSk.publicKey,
                keylog: aliceHead,
                signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
              },
            }),
          })
        ).status,
      ).toBe(201)

      const srcDir = join(workDir, `${repoName}-src`)
      expect((await runGit(workDir, ['init', '--initial-branch=main', srcDir])).status).toBe(0)
      expect((await runGit(srcDir, ['config', 'user.name', 'Alice'])).status).toBe(0)
      expect((await runGit(srcDir, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
      expect((await runGit(srcDir, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
      expect((await runGit(srcDir, ['config', 'user.signingkey', aliceGitKey.path])).status).toBe(0)
      writeFileSync(join(srcDir, 'scape.pal'), '(scape "Shared Part" :language 2)\n')
      expect((await runGit(srcDir, ['add', 'scape.pal'])).status).toBe(0)
      expect((await runGit(srcDir, ['commit', '-m', repoName])).status).toBe(0)
      const commitId = (await runGit(srcDir, ['rev-parse', 'HEAD'])).stdout.trim()
      const sourceTree = (await readWorkTree(srcDir, commitId)).tree
      expect((await runGit(srcDir, ['push', '--signed', `${node.url}/git/${repoName}.git`, 'main'])).status).toBe(0)

      const pkg = await pack(files)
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
        signers: [{ person: alicePerson, keylog: aliceHead }],
      })
      const relId = await recordId('stmt1', relBytes)
      const res = await fetch(`${node.url}/api/v1/repos/${repoName}/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          proof: {
            bytes: encodeBase64(relBytes),
            signatures: [
              { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(relBytes, RELEASE_NAMESPACE) },
            ],
          },
          packageBase64: encodeBase64(pkg.data),
        }),
      })
      expect(res.status).toBe(201)
      return { pkg, commitId, sourceTree, relId }
    }

    // Strict lowercase .pal only: uppercase .PAL is rejected by pack() and by the node release endpoint.
    await expect(
      pack(
        new Map([
          ['scape.pal', enc.encode('(scape "Upper" :language 2)\n')],
          ['content/upper.PAL', enc.encode('0.42\n')],
        ]),
      ),
    ).rejects.toThrow(/Unsupported package path/)

    // Repo 1 publishes glow.pal, pulse.pal, and standalone media assets/horn.wav
    await publishRepoWithFiles(
      'shared-first',
      'project1:55555555555555555555555555555555',
      new Map([
        ['scape.pal', enc.encode('(scape "Shared First" :language 2)\n')],
        ['content/glow.pal', enc.encode('0.42\n')],
        ['content/pulse.pal', enc.encode('(* 0.5 0.5)\n')],
        ['content/assets/horn.wav', fakeWav],
      ]),
    )

    // Repo 2 publishes the exact same glow.pal — MUST preserve Repo 1 first in sources[]!
    const second = await publishRepoWithFiles(
      'shared-second',
      'project1:66666666666666666666666666666666',
      new Map([
        ['scape.pal', enc.encode('(scape "Shared Second" :language 2)\n')],
        ['content/glow.pal', enc.encode('0.42\n')],
      ]),
    )

    // Hand-crafted .scape containing uppercase content/upper.PAL is rejected with 400 on publish.
    const upperBody = enc.encode('0.42\n')
    const headerBody = enc.encode('(scape "Upper" :language 2)\n')
    const upperHash = 'sha256:' + createHash('sha256').update(upperBody).digest('hex')
    const headerHash = 'sha256:' + createHash('sha256').update(headerBody).digest('hex')
    const rawManifest = enc.encode(
      JSON.stringify([
        ['content/upper.PAL', upperHash, upperBody.byteLength],
        ['scape.pal', headerHash, headerBody.byteLength],
      ]),
    )
    const rawManifestDigest = createHash('sha256').update(rawManifest).digest()
    const rawManifestId = 'sha256:' + rawManifestDigest.toString('hex')
    const rawUpperScape = new Uint8Array(
      8 + 4 + 32 + rawManifest.byteLength + upperBody.byteLength + headerBody.byteLength,
    )
    rawUpperScape.set(enc.encode('XPSCAPE1'), 0)
    new DataView(rawUpperScape.buffer).setUint32(8, rawManifest.byteLength)
    rawUpperScape.set(rawManifestDigest, 12)
    rawUpperScape.set(rawManifest, 44)
    rawUpperScape.set(upperBody, 44 + rawManifest.byteLength)
    rawUpperScape.set(headerBody, 44 + rawManifest.byteLength + upperBody.byteLength)

    const upperRelBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project: 'project1:66666666666666666666666666666666',
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: second.commitId },
      sourceTree: second.sourceTree,
      manifest: rawManifestId,
      previous: second.relId,
      sequence: 1,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const upperRes = await fetch(`${node.url}/api/v1/repos/shared-second/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(upperRelBytes),
          signatures: [
            { person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(upperRelBytes, RELEASE_NAMESPACE) },
          ],
        },
        packageBase64: encodeBase64(rawUpperScape),
      }),
    })
    expect(upperRes.status).toBe(400)

    const listFirst = (await (await fetch(`${node.url}/api/v1/expressions?summary=1&repo=shared-first`)).json()) as {
      expressions: Array<{
        id: string
        kind: 'expression' | 'media'
        sources: Array<{ repo: string; entry: string }>
      }>
    }
    expect(
      listFirst.expressions.some((e) => e.sources.some((s) => s.entry === 'glow') && e.kind === 'expression'),
    ).toBe(true)
    expect(
      listFirst.expressions.some((e) => e.sources.some((s) => s.entry === 'pulse') && e.kind === 'expression'),
    ).toBe(true)
    expect(
      listFirst.expressions.some((e) => e.sources.some((s) => s.entry === 'assets/horn') && e.kind === 'media'),
    ).toBe(true)

    const glow = listFirst.expressions.find((e) => e.sources.some((s) => s.entry === 'glow'))!
    expect(glow.sources[0]?.repo).toBe('shared-first')
    expect(glow.sources.map((s) => s.repo)).toEqual(['shared-first', 'shared-second'])
    expect('repo' in glow).toBe(false)
    expect('entry' in glow).toBe(false)

    // Filtering by the second publisher STILL finds the shared expression via sources[]
    const listSecond = (await (await fetch(`${node.url}/api/v1/expressions?summary=1&repo=shared-second`)).json()) as {
      expressions: Array<{ id: string; sources: Array<{ repo: string; entry: string }> }>
    }
    expect(listSecond.expressions.some((e) => e.id === glow.id && e.sources[0]?.repo === 'shared-first')).toBe(true)

    // Seed a closure2: record on disk in the flat expressions/<hex>.json directory.
    const v2Hex = 'a'.repeat(64)
    const v2Id = `closure2:${v2Hex}`
    const repoDirect = new ExpressionsRepo(node.dataDir)
    repoDirect.save({
      id: v2Id,
      kind: 'expression',
      language: 2,
      context: [],
      signals: [],
      files: { 'content/glow.pal': encodeBase64(enc.encode('0.42\n')) },
      sources: [
        {
          repo: 'shared-first',
          release: 'stmt1:' + '2'.repeat(64),
          sequence: 0,
          manifest: 'sha256:' + '1'.repeat(64),
          project: 'project1:55555555555555555555555555555555',
          branch: 'branch1:main',
          entry: 'glow',
          indexedAt: new Date().toISOString(),
        },
      ],
    })
    expect(existsSync(join(node.dataDir, 'expressions', `${v2Hex}.json`))).toBe(true)

    const listedDefault = (await (await fetch(`${node.url}/api/v1/expressions?summary=1`)).json()) as {
      expressions: Array<{ id: string }>
    }
    expect(listedDefault.expressions.every((e) => e.id.startsWith('closure2:'))).toBe(true)
    expect(listedDefault.expressions.some((e) => e.id === glow.id)).toBe(true)
    expect(listedDefault.expressions.some((e) => e.id === v2Id)).toBe(true)

    const directV2 = await fetch(`${node.url}/api/v1/expressions/${encodeURIComponent(v2Id)}?summary=1`)
    expect(directV2.status).toBe(200)
    expect(((await directV2.json()) as { id: string }).id).toBe(v2Id)

    // Legacy closure1: IDs are strictly rejected with 400.
    const rejectedV1 = await fetch(`${node.url}/api/v1/expressions/${encodeURIComponent(`closure1:${v2Hex}`)}`)
    expect(rejectedV1.status).toBe(400)
  })

  it('stores verified vaultKeyBinding beside identities and rejects unsigned or tampered creationProof during federation', async () => {
    // 1. Hardware-signed xpscapes-vault-key@1 card is verified, stored, served, and updatable on POST /api/v1/identities
    const pair1 = generateVaultKeyPair()
    const makeBinding = (pair: ReturnType<typeof generateVaultKeyPair>, keyOverride?: TestKey) => {
      const x25519SpkiBase64 = encodeBase64(pair.publicKey.x25519Spki)
      const mlkemSpkiBase64 = encodeBase64(pair.publicKey.mlkemSpki)
      const recordBytes = encodeRecord({
        v: 1,
        kind: 'vault-key',
        person: alicePerson,
        vaultKeyId: pair.publicKey.id,
        suite: pair.publicKey.suite,
        x25519SpkiBase64,
        mlkemSpkiBase64,
      })
      const signerKey = keyOverride ?? aliceSk
      return {
        recordBytesBase64: encodeBase64(recordBytes),
        signer: {
          key: signerKey.publicKey,
          keylog: aliceHead,
          signature: signerKey.sign(recordBytes, VAULT_KEY_BIND_NAMESPACE),
        },
      }
    }

    // Forged signer key MUST fail (403)
    const forgedBinding = makeBinding(pair1, testKey('sk-ed25519'))
    const badCardRes = await fetch(`${node.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog(aliceLog), vaultKeyBinding: forgedBinding }),
    })
    expect(badCardRes.status).toBe(403)

    // Valid binding succeeds (200) and is served on GET /api/v1/identities/:person
    const okCardRes = await fetch(`${node.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog(aliceLog), vaultKeyBinding: makeBinding(pair1) }),
    })
    expect(okCardRes.status).toBe(200)
    const fetchedId = (await (
      await fetch(`${node.url}/api/v1/identities/${encodeURIComponent(alicePerson)}`)
    ).json()) as {
      vaultPublicKey?: { id: string }
      vaultKeyBinding?: { recordBytesBase64: string }
    }
    expect(fetchedId.vaultPublicKey?.id).toBe(pair1.publicKey.id)
    expect(fetchedId.vaultKeyBinding?.recordBytesBase64).toBeTruthy()

    // Rotating PQ vault keypair updates vaultKeyBinding cleanly even with unchanged SSH key log
    const pair2 = generateVaultKeyPair()
    expect(
      (
        await fetch(`${node.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWireLog(aliceLog), vaultKeyBinding: makeBinding(pair2) }),
        })
      ).status,
    ).toBe(200)
    const fetchedRotated = (await (
      await fetch(`${node.url}/api/v1/identities/${encodeURIComponent(alicePerson)}`)
    ).json()) as { vaultPublicKey?: { id: string } }
    expect(fetchedRotated.vaultPublicKey?.id).toBe(pair2.publicKey.id)

    // 2. Hostile peer serving unsigned /meta (no creationProof) OR tampered /meta MUST be rejected by syncFromPeer!
    const validMeta = (await (await fetch(`${node.url}/api/v1/repos/shared-first/meta`)).json()) as Record<
      string,
      unknown
    >
    expect(validMeta.creationProof).toBeTruthy()

    let mode: 'unsigned' | 'tampered' = 'unsigned'
    const hostileServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      res.setHeader('Content-Type', 'application/json')
      if (url.pathname.startsWith('/api/v1/identities/')) {
        res.end(JSON.stringify({ log: toWireLog(aliceLog) }))
        return
      }
      if (url.pathname === '/api/v1/repos/shared-first/meta') {
        if (mode === 'unsigned') {
          const { creationProof: _omitted, ...unsigned } = validMeta
          res.end(JSON.stringify(unsigned))
        } else {
          res.end(JSON.stringify({ ...validMeta, project: 'project1:99999999999999999999999999999999' }))
        }
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not found' }))
    })
    await new Promise<void>((resolve) => hostileServer.listen(0, '127.0.0.1', () => resolve()))
    const hostilePort = (hostileServer.address() as AddressInfo).port
    const hostileUrl = `http://127.0.0.1:${hostilePort}`

    const mirrorB = await startNode({ dataDir: join(workDir, 'mirror-b'), host: '127.0.0.1', port: 0 })
    const mirrorC = await startNode({ dataDir: join(workDir, 'mirror-c'), host: '127.0.0.1', port: 0 })
    try {
      mode = 'unsigned'
      await expect(mirrorB.syncFromPeer(hostileUrl, 'shared-first')).rejects.toThrow(/creationProof/)
      mode = 'tampered'
      await expect(mirrorB.syncFromPeer(hostileUrl, 'shared-first')).rejects.toThrow(/does not match/)

      // Honest multi-hop mirroring (Node A -> Mirror B -> Mirror C) succeeds and preserves signed creationProof + vaultKeyBinding!
      const syncB = await mirrorB.syncFromPeer(node.url, 'shared-first')
      expect(syncB.syncedReleases).toBe(1)
      const syncC = await mirrorC.syncFromPeer(mirrorB.url, 'shared-first')
      expect(syncC.syncedReleases).toBe(1)
      const mirroredId = (await (
        await fetch(`${mirrorC.url}/api/v1/identities/${encodeURIComponent(alicePerson)}`)
      ).json()) as { vaultPublicKey?: { id: string } }
      expect(mirroredId.vaultPublicKey?.id).toBe(pair2.publicKey.id)
    } finally {
      await Promise.all([
        mirrorB.stop(),
        mirrorC.stop(),
        new Promise<void>((resolve) => hostileServer.close(() => resolve())),
      ])
    }
  })
})
