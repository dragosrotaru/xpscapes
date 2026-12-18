import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { readBareRepository, readWorkTree } from '@xpscapes/protocol/tree-git'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'

vi.setConfig({ testTimeout: 30_000 })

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

function makeGitKey(dir: string, name: string) {
  const path = join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path])
  const pubLine = keyLine(readFileSync(`${path}.pub`, 'utf8'))
  return {
    path,
    pubLine,
    sign(msg: Uint8Array, ns: string): string {
      const f = join(dir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
      writeFileSync(f, msg)
      execFileSync('ssh-keygen', ['-Y', 'sign', '-f', path, '-n', ns, f])
      const sig = readFileSync(`${f}.sig`, 'utf8')
      rmSync(f, { force: true })
      rmSync(`${f}.sig`, { force: true })
      return sig
    },
  }
}

async function makePackage(title: string) {
  const enc = new TextEncoder()
  return pack(
    new Map([
      ['scape.pal', enc.encode(`(scape "${title}" :language 2)\n`)],
      ['content/tempo.pal', enc.encode('120\n')],
    ]),
  )
}

describe('Step 4 tree1 sourceTree enforcement on nodes and federation', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-tree1-'))
  let nodeA: RunningNode
  let nodeB: RunningNode
  let aliceSk: TestKey
  let aliceGit: ReturnType<typeof makeGitKey>
  let alicePerson: string
  let aliceHead: string
  let aliceLog: Signed[]

  beforeAll(async () => {
    nodeA = await startNode({ dataDir: join(workDir, 'node-a'), host: '127.0.0.1', port: 0, requireHardware: true })
    nodeB = await startNode({ dataDir: join(workDir, 'node-b'), host: '127.0.0.1', port: 0, requireHardware: true })

    aliceSk = testKey('sk-ed25519')
    aliceGit = makeGitKey(workDir, 'alice_git')
    aliceLog = [
      await inception(
        [aliceSk, { publicKey: aliceGit.pubLine, sign: aliceGit.sign }],
        [testKey('sk-ed25519')],
        ['sk-ssh-ed25519@openssh.com'],
      ),
    ]
    const v = await verifyLog(aliceLog)
    if (v.status !== 'valid') throw new Error('Invalid Alice keylog')
    alicePerson = v.state.person
    aliceHead = v.state.head

    for (const n of [nodeA, nodeB]) {
      const res = await fetch(`${n.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWire(aliceLog) }),
      })
      expect(res.status).toBe(201)
    }
  })

  afterAll(async () => {
    await nodeA?.stop()
    await nodeB?.stop()
    rmSync(workDir, { recursive: true, force: true })
  })

  async function createRepo(name: string, project: string, requireSourceTree = false) {
    const policyBody = {
      owners: [alicePerson],
      threshold: 1,
      ...(requireSourceTree ? { requireSourceTree: true } : {}),
    }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const bytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: nodeA.origin,
      issued: new Date().toISOString(),
      name,
      owner: alicePerson,
      branch: 'main',
      project,
      releaseBranch: 'branch1:main',
      policy,
    })
    const res = await fetch(`${nodeA.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(bytes),
        signer: {
          key: aliceSk.publicKey,
          keylog: aliceHead,
          signature: aliceSk.sign(bytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(res.status).toBe(201)
    return policy
  }

  function signRelease(release: Release) {
    const bytes = encodeRelease(release)
    return {
      bytes: encodeBase64(bytes),
      signatures: [{ person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(bytes, RELEASE_NAMESPACE) }],
    }
  }

  it('advertises source-tree capability, accepts matching sourceTree, exposes it in releases & catalog, and federates cleanly', async () => {
    const health = (await (await fetch(`${nodeA.url}/api/v1/health`)).json()) as { capabilities: string[] }
    expect(health.capabilities).toContain('source-tree')

    const project = 'project1:aaaa1111aaaa1111aaaa1111aaaa1111'
    const policy = await createRepo('tree-ok', project)

    const src = join(workDir, 'tree-ok-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', src])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.signingkey', aliceGit.path])).status).toBe(0)
    writeFileSync(join(src, 'scape.pal'), '(scape "Tree OK" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'init'])).status).toBe(0)
    const commitId = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
    const computed = await readWorkTree(src, commitId)
    expect((await runGit(src, ['push', '--signed', `${nodeA.url}/git/tree-ok.git`, 'main'])).status).toBe(0)

    const pkg = await makePackage('Tree OK')
    const proof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: commitId },
      sourceTree: computed.tree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })

    const pub = await fetch(`${nodeA.url}/api/v1/repos/tree-ok/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(pub.status).toBe(201)
    const created = (await pub.json()) as { sourceTree?: string }
    expect(created.sourceTree).toBe(computed.tree)

    const catalog = (await (await fetch(`${nodeA.url}/api/v1/catalog`)).json()) as {
      repos: Array<{ slug: string; latest: { sourceTree?: string } | null }>
      releases: Array<{ repo: string; sourceTree?: string }>
    }
    expect(catalog.repos.find((r) => r.slug === 'tree-ok')?.latest?.sourceTree).toBe(computed.tree)
    expect(catalog.releases.find((r) => r.repo === 'tree-ok.git')?.sourceTree).toBe(computed.tree)

    // Federation mirror re-verifies sourceTree directly from mirrored bare Git objects.
    const synced = await nodeB.syncFromPeer(nodeA.url, 'tree-ok')
    expect(synced.syncedReleases).toBe(1)
    const mirrorIndex = (await (await fetch(`${nodeB.url}/api/v1/repos/tree-ok/releases`)).json()) as {
      latest: { sourceTree?: string }
    }
    expect(mirrorIndex.latest.sourceTree).toBe(computed.tree)
  })

  it('refuses missing sourceTree (422), requireSourceTree policy omission (403), and mismatched sourceTree (409)', async () => {
    const project = 'project1:bbbb2222bbbb2222bbbb2222bbbb2222'
    const policy = await createRepo('tree-checks', project, false)
    const strictProject = 'project1:cccc3333cccc3333cccc3333cccc3333'
    const strictPolicy = await createRepo('tree-strict', strictProject, true)

    const src = join(workDir, 'tree-checks-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', src])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.signingkey', aliceGit.path])).status).toBe(0)
    writeFileSync(join(src, 'scape.pal'), '(scape "Tree Checks" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'init'])).status).toBe(0)
    const commitId = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
    const computed = await readWorkTree(src, commitId)
    expect((await runGit(src, ['push', '--signed', `${nodeA.url}/git/tree-checks.git`, 'main'])).status).toBe(0)
    expect((await runGit(src, ['push', '--signed', `${nodeA.url}/git/tree-strict.git`, 'main'])).status).toBe(0)

    const pkg = await makePackage('Tree Checks')

    // 1. Missing sourceTree under non-strict policy -> 422 on both /uploads and /releases (Q4 zero-legacy).
    const missingProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: commitId },
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const uploadMissing = await fetch(`${nodeA.url}/api/v1/repos/tree-checks/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: missingProof }),
    })
    expect(uploadMissing.status).toBe(422)

    const pubMissing = await fetch(`${nodeA.url}/api/v1/repos/tree-checks/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: missingProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(pubMissing.status).toBe(422)
    expect(((await pubMissing.json()) as { error: string }).error).toContain(
      'The release names no digest of its source tree.',
    )

    // 2. Missing sourceTree under requireSourceTree: true policy -> 403 from verifyRelease.
    const strictMissingProof = signRelease({
      v: 1,
      kind: 'release',
      project: strictProject,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: commitId },
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: strictPolicy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const pubStrictMissing = await fetch(`${nodeA.url}/api/v1/repos/tree-strict/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: strictMissingProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(pubStrictMissing.status).toBe(403)

    // 3. Mismatched sourceTree for reachable commit -> 409 with exact contract wording.
    const wrongTree = 'tree1:' + '0'.repeat(64)
    const wrongProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: commitId },
      sourceTree: wrongTree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const pubWrong = await fetch(`${nodeA.url}/api/v1/repos/tree-checks/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: wrongProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(pubWrong.status).toBe(409)
    expect(((await pubWrong.json()) as { error: string }).error).toBe(
      `The release names the source tree ${wrongTree}, and commit ${commitId} gives ${computed.tree}.`,
    )

    // Confirm zero releases were stored after all rejections.
    const idx = (await (await fetch(`${nodeA.url}/api/v1/repos/tree-checks/releases`)).json()) as { total: number }
    expect(idx.total).toBe(0)
  })

  it('refuses commits containing forbidden paths (Windows device name F19) or submodules (160000) with 409', async () => {
    const project = 'project1:dddd4444dddd4444dddd4444dddd4444'
    const policy = await createRepo('tree-bad-paths', project)

    // Build a bare commit with a forbidden Windows device filename (CON.txt) directly in the node bare repo objects
    // via git mktree so the test works identically on case-insensitive macOS and Linux.
    const bareDir = join(workDir, 'node-a', 'git', 'tree-bad-paths.git')
    const blobOid = execFileSync('git', ['-C', bareDir, 'hash-object', '-w', '--stdin'], {
      input: '(scape "Bad" :language 2)\n',
      encoding: 'utf8',
    }).trim()

    // Case A: Windows device filename CON.txt (F19)
    const conTree = execFileSync('git', ['-C', bareDir, 'mktree'], {
      input: `100644 blob ${blobOid}\tCON.txt\n100644 blob ${blobOid}\tscape.pal\n`,
      encoding: 'utf8',
    }).trim()
    const conCommit = execFileSync('git', ['-C', bareDir, 'commit-tree', conTree, '-m', 'con'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Alice',
        GIT_AUTHOR_EMAIL: 'alice@example.invalid',
        GIT_COMMITTER_NAME: 'Alice',
        GIT_COMMITTER_EMAIL: 'alice@example.invalid',
      },
    }).trim()
    execFileSync('git', ['-C', bareDir, 'update-ref', 'refs/heads/main', conCommit])
    await expect(readBareRepository(bareDir, conCommit)).rejects.toThrow(/Windows/)

    const pkg = await makePackage('Bad')
    const conProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: conCommit },
      sourceTree: 'tree1:' + '1'.repeat(64),
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const conRes = await fetch(`${nodeA.url}/api/v1/repos/tree-bad-paths/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: conProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(conRes.status).toBe(409)

    // Case B: Submodule (gitlink mode 160000)
    const subTree = execFileSync('git', ['-C', bareDir, 'mktree'], {
      input: `100644 blob ${blobOid}\tscape.pal\n160000 commit ${conCommit}\tsub\n`,
      encoding: 'utf8',
    }).trim()
    const subCommit = execFileSync('git', ['-C', bareDir, 'commit-tree', subTree, '-p', conCommit, '-m', 'sub'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Alice',
        GIT_AUTHOR_EMAIL: 'alice@example.invalid',
        GIT_COMMITTER_NAME: 'Alice',
        GIT_COMMITTER_EMAIL: 'alice@example.invalid',
      },
    }).trim()
    execFileSync('git', ['-C', bareDir, 'update-ref', 'refs/heads/main', subCommit])

    const subProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: subCommit },
      sourceTree: 'tree1:' + '2'.repeat(64),
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const subRes = await fetch(`${nodeA.url}/api/v1/repos/tree-bad-paths/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: subProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(subRes.status).toBe(409)
  })
})
