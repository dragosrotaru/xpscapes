import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord, type Value } from '@xpscapes/protocol/record'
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
      ['content/tempo.pal', enc.encode('128\n')],
    ]),
  )
}

describe('Node Git --object-format=sha256 opt-in (default sha1)', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-sha256-'))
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

  async function postCreateRepo(options: {
    readonly name: string
    readonly project: string
    readonly recordObjectFormat?: Value
    readonly bodyObjectFormat?: unknown
  }) {
    const policyBody = { owners: [alicePerson], threshold: 1, requireSourceTree: true }
    const policy = { id: await policyId(policyBody), ...policyBody }
    const record: Record<string, Value> = {
      v: 1,
      kind: 'repo-create',
      node: nodeA.origin,
      issued: new Date().toISOString(),
      name: options.name,
      owner: alicePerson,
      branch: 'main',
      project: options.project,
      releaseBranch: 'branch1:main',
      policy,
    }
    if (options.recordObjectFormat !== undefined) {
      record.objectFormat = options.recordObjectFormat
    }
    const bytes = encodeRecord(record)
    const body: Record<string, unknown> = {
      recordBytesBase64: encodeBase64(bytes),
      signer: {
        key: aliceSk.publicKey,
        keylog: aliceHead,
        signature: aliceSk.sign(bytes, REPO_CREATE_NAMESPACE),
      },
    }
    if (options.bodyObjectFormat !== undefined) {
      body.objectFormat = options.bodyObjectFormat
    }
    const res = await fetch(`${nodeA.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { res, policy }
  }

  function signRelease(release: Release) {
    const bytes = encodeRelease(release)
    return {
      bytes: encodeBase64(bytes),
      signatures: [{ person: alicePerson, key: aliceSk.publicKey, signature: aliceSk.sign(bytes, RELEASE_NAMESPACE) }],
    }
  }

  it('rejects any invalid objectFormat string or value with 400 in both signed record and request body', async () => {
    const invalidValues: Value[] = ['md5', 'sha512', 'SHA256', 'sha-256', '', 256, null, true]
    for (const [idx, bad] of invalidValues.entries()) {
      const inRecord = await postCreateRepo({
        name: `bad-rec-${idx}`,
        project: `project1:${String(idx).padStart(32, '1')}`,
        recordObjectFormat: bad,
      })
      expect(inRecord.res.status, `signed record objectFormat=${String(bad)} must return 400`).toBe(400)
      expect(((await inRecord.res.json()) as { error: string }).error).toMatch(/objectFormat/i)

      const inBody = await postCreateRepo({
        name: `bad-body-${idx}`,
        project: `project1:${String(idx).padStart(32, '2')}`,
        bodyObjectFormat: bad,
      })
      expect(inBody.res.status, `body objectFormat=${String(bad)} must return 400`).toBe(400)
      expect(((await inBody.res.json()) as { error: string }).error).toMatch(/objectFormat/i)
    }

    // Conflicting objectFormat between signed record and outer request body -> 400.
    const mismatch = await postCreateRepo({
      name: 'bad-mismatch',
      project: 'project1:99999999999999999999999999999999',
      recordObjectFormat: 'sha256',
      bodyObjectFormat: 'sha1',
    })
    expect(mismatch.res.status).toBe(400)
    expect(((await mismatch.res.json()) as { error: string }).error).toMatch(/does not match/i)
  })

  it('initializes sha256 bare repo on opt-in, accepts signed push, exposes format & commits, verifies tree1: sourceTree, and federates cleanly', async () => {
    const health = (await (await fetch(`${nodeA.url}/api/v1/health`)).json()) as { capabilities: string[] }
    expect(health.capabilities).toContain('git-sha256')

    const project = 'project1:25602560256025602560256025602560'
    const { res: createRes, policy } = await postCreateRepo({
      name: 'scape-sha256',
      project,
      recordObjectFormat: 'sha256',
    })
    expect(createRes.status).toBe(201)
    const createdMeta = (await createRes.json()) as { objectFormat: string; name: string }
    expect(createdMeta.objectFormat).toBe('sha256')

    // Confirm bare repository on disk was initialized with --object-format=sha256.
    const bareDir = join(workDir, 'node-a', 'git', 'scape-sha256.git')
    const fmt = execFileSync('git', ['-C', bareDir, 'config', '--get', 'extensions.objectformat'], {
      encoding: 'utf8',
    }).trim()
    expect(fmt).toBe('sha256')

    // Create local SHA-256 Git repository, commit Scape files, compute tree1:, and push --signed.
    const src = join(workDir, 'sha256-src')
    expect((await runGit(workDir, ['init', '--object-format=sha256', '--initial-branch=main', src])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.signingkey', aliceGit.path])).status).toBe(0)
    writeFileSync(join(src, 'scape.pal'), '(scape "SHA256 Light" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'sha256 init'])).status).toBe(0)

    const commitId = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
    expect(commitId).toMatch(/^[0-9a-f]{64}$/)

    const computed = await readWorkTree(src, commitId, { algorithm: 'sha256' })
    expect(computed.tree).toMatch(/^tree1:[0-9a-f]{64}$/)

    const push = await runGit(src, ['push', '--signed', `${nodeA.url}/git/scape-sha256.git`, 'main'])
    expect(push.status, push.stderr).toBe(0)

    // Verify bare repo directly computes the identical tree1: digest.
    const bareTree = await readBareRepository(bareDir, commitId, { algorithm: 'sha256' })
    expect(bareTree.tree).toBe(computed.tree)

    const pkg = await makePackage('SHA256 Light')

    // Mismatched sha1 commit algorithm against a sha256 repo is refused with 409.
    const wrongAlgoProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
      sourceTree: computed.tree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const wrongAlgoRes = await fetch(`${nodeA.url}/api/v1/repos/scape-sha256/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: wrongAlgoProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(wrongAlgoRes.status).toBe(409)

    // Mismatched sourceTree on a sha256 repo is refused with 409.
    const wrongTreeProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha256', id: commitId },
      sourceTree: 'tree1:' + '0'.repeat(64),
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const wrongTreeRes = await fetch(`${nodeA.url}/api/v1/repos/scape-sha256/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: wrongTreeProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(wrongTreeRes.status).toBe(409)

    // Valid SHA-256 commit + matching tree1: sourceTree publishes cleanly (201)!
    const goodProof = signRelease({
      v: 1,
      kind: 'release',
      project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha256', id: commitId },
      sourceTree: computed.tree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const pubRes = await fetch(`${nodeA.url}/api/v1/repos/scape-sha256/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof: goodProof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(pubRes.status).toBe(201)
    const release = (await pubRes.json()) as {
      commit: { algorithm: string; id: string }
      sourceTree: string
    }
    expect(release.commit).toEqual({ algorithm: 'sha256', id: commitId })
    expect(release.sourceTree).toBe(computed.tree)

    // Meta, repo detail, and catalog expose objectFormat: 'sha256' and the SHA-256 commit cleanly.
    const meta = (await (await fetch(`${nodeA.url}/api/v1/repos/scape-sha256/meta`)).json()) as {
      objectFormat: string
      latest: { commit: { algorithm: string; id: string }; sourceTree: string }
    }
    expect(meta.objectFormat).toBe('sha256')
    expect(meta.latest.commit).toEqual({ algorithm: 'sha256', id: commitId })
    expect(meta.latest.sourceTree).toBe(computed.tree)

    const detail = (await (await fetch(`${nodeA.url}/api/v1/repos/scape-sha256`)).json()) as {
      objectFormat: string
    }
    expect(detail.objectFormat).toBe('sha256')

    const catalog = (await (await fetch(`${nodeA.url}/api/v1/catalog`)).json()) as {
      repos: Array<{ slug: string; objectFormat: string; latest: { commit: { algorithm: string; id: string } } | null }>
    }
    const catEntry = catalog.repos.find((r) => r.slug === 'scape-sha256')
    expect(catEntry?.objectFormat).toBe('sha256')
    expect(catEntry?.latest?.commit).toEqual({ algorithm: 'sha256', id: commitId })

    // Peer mirror federation initializes a matching SHA-256 bare repo and verifies tree1: from mirrored objects.
    const synced = await nodeB.syncFromPeer(nodeA.url, 'scape-sha256')
    expect(synced.syncedReleases).toBe(1)
    const mirroredMeta = (await (await fetch(`${nodeB.url}/api/v1/repos/scape-sha256/meta`)).json()) as {
      objectFormat: string
      latest: { commit: { algorithm: string; id: string }; sourceTree: string }
    }
    expect(mirroredMeta.objectFormat).toBe('sha256')
    expect(mirroredMeta.latest.commit).toEqual({ algorithm: 'sha256', id: commitId })
    expect(mirroredMeta.latest.sourceTree).toBe(computed.tree)
  })

  it('defaults to sha1 when objectFormat is omitted and also supports body-level objectFormat opt-in without regression', async () => {
    // 1. Default omitted objectFormat -> sha1 bare repo, accepts 40-char SHA-1 push and tree1: verification.
    const sha1Project = 'project1:11110000111100001111000011110000'
    const { res: defaultRes, policy: sha1Policy } = await postCreateRepo({
      name: 'scape-default-sha1',
      project: sha1Project,
    })
    expect(defaultRes.status).toBe(201)
    expect(((await defaultRes.json()) as { objectFormat: string }).objectFormat).toBe('sha1')

    const sha1Src = join(workDir, 'sha1-src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', sha1Src])).status).toBe(0)
    expect((await runGit(sha1Src, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(sha1Src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(sha1Src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(sha1Src, ['config', 'user.signingkey', aliceGit.path])).status).toBe(0)
    writeFileSync(join(sha1Src, 'scape.pal'), '(scape "Default SHA1" :language 2)\n')
    expect((await runGit(sha1Src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(sha1Src, ['commit', '-m', 'sha1 init'])).status).toBe(0)
    const sha1Commit = (await runGit(sha1Src, ['rev-parse', 'HEAD'])).stdout.trim()
    expect(sha1Commit).toMatch(/^[0-9a-f]{40}$/)
    const sha1Tree = (await readWorkTree(sha1Src, sha1Commit)).tree
    expect(
      (await runGit(sha1Src, ['push', '--signed', `${nodeA.url}/git/scape-default-sha1.git`, 'main'])).status,
    ).toBe(0)

    const pkg = await makePackage('Default SHA1')
    const proof = signRelease({
      v: 1,
      kind: 'release',
      project: sha1Project,
      branch: 'branch1:main',
      commit: { algorithm: 'sha1', id: sha1Commit },
      sourceTree: sha1Tree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: sha1Policy.id,
      signers: [{ person: alicePerson, keylog: aliceHead }],
    })
    const pub = await fetch(`${nodeA.url}/api/v1/repos/scape-default-sha1/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof, packageBase64: encodeBase64(pkg.data) }),
    })
    expect(pub.status).toBe(201)

    // 2. Request-body opt-in objectFormat: 'sha256' initializes a sha256 bare repo cleanly.
    const bodyOptInProject = 'project1:22220000222200002222000022220000'
    const { res: bodyRes } = await postCreateRepo({
      name: 'scape-body-sha256',
      project: bodyOptInProject,
      bodyObjectFormat: 'sha256',
    })
    expect(bodyRes.status).toBe(201)
    expect(((await bodyRes.json()) as { objectFormat: string }).objectFormat).toBe('sha256')
    const bodyBareDir = join(workDir, 'node-a', 'git', 'scape-body-sha256.git')
    expect(
      execFileSync('git', ['-C', bodyBareDir, 'config', '--get', 'extensions.objectformat'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('sha256')
  })
})
