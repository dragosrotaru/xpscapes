import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 })

import { ReleasesRepo } from './modules/releases/_repo/releases-repo.ts'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { REPO_BRANCH_NAMESPACE, REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

function makeGitKey(
  dir: string,
  name: string,
): { path: string; pubLine: string; sign: (msg: Uint8Array, ns: string) => string } {
  const keyPath = join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath])
  const pubLine = keyLine(readFileSync(`${keyPath}.pub`, 'utf8'))
  const sign = (msg: Uint8Array, ns: string): string => {
    const file = join(dir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    writeFileSync(file, msg)
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', ns, file])
    const sig = readFileSync(`${file}.sig`, 'utf8')
    rmSync(file, { force: true })
    rmSync(`${file}.sig`, { force: true })
    return sig
  }
  return { path: keyPath, pubLine, sign }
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

async function makeScapePackage(title: string, word: string, depth: string) {
  const enc = new TextEncoder()
  const files = new Map<string, Uint8Array<ArrayBuffer>>([
    ['scape.pal', enc.encode(`(scape "${title}" :language 2)\n`)],
    [
      `content/words/${word}.pal`,
      enc.encode(
        `(define ${word} :length (bars 4) :depth (range 0 0.5 ${depth} 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n`,
      ),
    ],
    ['content/scene.pal', enc.encode(`(scene (rings (radius (${word}))))\n`)],
  ])
  return pack(files)
}

async function makeSignedPerson(dir: string, label: string) {
  const sk = testKey('sk-ed25519')
  const rot = testKey('sk-ed25519')
  const gitKey = makeGitKey(dir, `${label}-git`)
  const gitTestKey: TestKey = {
    publicKey: gitKey.pubLine,
    sign: (msg, ns) => gitKey.sign(msg, ns),
  }
  const log = [await inception([sk, gitTestKey], [rot], ['sk-ssh-ed25519@openssh.com'])]
  const checked = await verifyLog(log)
  if (checked.status !== 'valid') throw new Error(checked.reason)
  return { sk, rot, gitKey, log, person: checked.state.person, head: checked.state.head }
}

async function initSignedCommit(
  workDir: string,
  folder: string,
  branch: string,
  gitKeyPath: string,
  fileContent: string,
): Promise<{ dir: string; commitId: string }> {
  const dir = join(workDir, folder)
  execFileSync('mkdir', ['-p', dir])
  await runGit(dir, ['init', `--initial-branch=${branch}`])
  await runGit(dir, ['config', 'user.name', 'Author'])
  await runGit(dir, ['config', 'user.email', 'author@example.test'])
  await runGit(dir, ['config', 'gpg.format', 'ssh'])
  await runGit(dir, ['config', 'user.signingkey', gitKeyPath])
  writeFileSync(join(dir, 'scape.pal'), fileContent)
  await runGit(dir, ['add', '.'])
  await runGit(dir, ['commit', '-m', `commit on ${branch}`])
  const head = await runGit(dir, ['rev-parse', 'HEAD'])
  return { dir, commitId: head.stdout.trim() }
}

describe('Wave 3B-2 multi-branch repositories, per-branch release chains, and multi-branch federation', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-multibranch-'))
  const cleanupNodes: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanupNodes.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('hosts main + delegated scape/* branches in one repo with isolated Git push rules, independent release chains, and verified federation', async () => {
    const primary = await startNode({
      dataDir: join(workDir, 'primary'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    const mirror = await startNode({
      dataDir: join(workDir, 'mirror'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    cleanupNodes.push(primary, mirror)

    const alice = await makeSignedPerson(workDir, 'alice')
    const bob = await makeSignedPerson(workDir, 'bob')

    for (const user of [alice, bob]) {
      const reg = await fetch(`${primary.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWire(user.log) }),
      })
      expect(reg.status).toBe(201)
    }

    // 1. Alice creates multi-branch repo `xpscapes` with primary branch `main`.
    const mainPolicyBase = { owners: [alice.person], threshold: 1 }
    const mainPolicy: OwnerPolicy = { id: await policyId(mainPolicyBase), ...mainPolicyBase }
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: primary.origin,
      issued: new Date().toISOString(),
      name: 'xpscapes',
      owner: alice.person,
      branch: 'main',
      project: 'xpscapes-core',
      releaseBranch: 'main',
      policy: mainPolicy,
    })
    const createRes = await fetch(`${primary.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(createBytes),
        signer: {
          key: alice.sk.publicKey,
          keylog: alice.head,
          signature: alice.sk.sign(createBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(createRes.status).toBe(201)

    // 2. Bob (NOT a root owner) MUST be refused when trying to add a branch.
    const bobPolicyBase = { owners: [bob.person], threshold: 1 }
    const bobPolicy: OwnerPolicy = { id: await policyId(bobPolicyBase), ...bobPolicyBase }
    const forgedBranchBytes = encodeRecord({
      v: 1,
      kind: 'repo-branch',
      node: primary.origin,
      issued: new Date().toISOString(),
      repo: 'xpscapes',
      owner: bob.person,
      branch: 'scape/rogue',
      project: 'xpscapes-scapes',
      releaseBranch: 'scape/rogue',
      policy: bobPolicy,
    })
    const rogueRes = await fetch(`${primary.url}/api/v1/repos/xpscapes/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(forgedBranchBytes),
        signer: {
          key: bob.sk.publicKey,
          keylog: bob.head,
          signature: bob.sk.sign(forgedBranchBytes, REPO_BRANCH_NAMESPACE),
        },
      }),
    })
    expect(rogueRes.status).toBe(403)

    // 3. Unsafe branch name (`scape/bad.lock`) refused (400).
    const badNameBytes = encodeRecord({
      v: 1,
      kind: 'repo-branch',
      node: primary.origin,
      issued: new Date().toISOString(),
      repo: 'xpscapes',
      owner: alice.person,
      branch: 'scape/bad.lock',
      project: 'xpscapes-scapes',
      releaseBranch: 'scape/bad',
      policy: bobPolicy,
    })
    const badNameRes = await fetch(`${primary.url}/api/v1/repos/xpscapes/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(badNameBytes),
        signer: {
          key: alice.sk.publicKey,
          keylog: alice.head,
          signature: alice.sk.sign(badNameBytes, REPO_BRANCH_NAMESPACE),
        },
      }),
    })
    expect(badNameRes.status).toBe(400)

    // 4. Alice adds `scape/first-light` owned by Bob!
    const addBranchBytes = encodeRecord({
      v: 1,
      kind: 'repo-branch',
      node: primary.origin,
      issued: new Date().toISOString(),
      repo: 'xpscapes',
      owner: alice.person,
      branch: 'scape/first-light',
      project: 'xpscapes-scapes',
      releaseBranch: 'scape/first-light',
      policy: bobPolicy,
    })
    const addBranchPayload = {
      recordBytesBase64: encodeBase64(addBranchBytes),
      signer: {
        key: alice.sk.publicKey,
        keylog: alice.head,
        signature: alice.sk.sign(addBranchBytes, REPO_BRANCH_NAMESPACE),
      },
    }
    const addRes = await fetch(`${primary.url}/api/v1/repos/xpscapes/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(addBranchPayload),
    })
    expect(addRes.status).toBe(201)

    // Duplicate branch add MUST return 409.
    const dupRes = await fetch(`${primary.url}/api/v1/repos/xpscapes/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(addBranchPayload),
    })
    expect(dupRes.status).toBe(409)

    // 5. Git push isolation: Alice pushes `main`, Bob pushes `scape/first-light`, cross-branch pushes refused!
    const mainWork = await initSignedCommit(
      workDir,
      'work-main',
      'main',
      alice.gitKey.path,
      '(scape "Core Starter" :language 2)\n',
    )
    const scapeWork = await initSignedCommit(
      workDir,
      'work-scape',
      'scape/first-light',
      bob.gitKey.path,
      '(scape "First Light" :language 2)\n',
    )
    const gitUrl = `${primary.url}/git/xpscapes.git`

    const alicePushMain = await runGit(mainWork.dir, ['push', '--signed', gitUrl, 'HEAD:refs/heads/main'])
    expect(alicePushMain.status).toBe(0)

    const bobPushMain = await runGit(scapeWork.dir, ['push', '--force', '--signed', gitUrl, 'HEAD:refs/heads/main'])
    expect(bobPushMain.status).not.toBe(0)
    expect(bobPushMain.stderr).toMatch(/not an owner of refs\/heads\/main/)

    const alicePushScape = await runGit(mainWork.dir, ['push', '--signed', gitUrl, 'HEAD:refs/heads/scape/first-light'])
    expect(alicePushScape.status).not.toBe(0)
    expect(alicePushScape.stderr).toMatch(/not an owner of refs\/heads\/scape\/first-light/)

    const bobPushScape = await runGit(scapeWork.dir, ['push', '--signed', gitUrl, 'HEAD:refs/heads/scape/first-light'])
    expect(bobPushScape.status).toBe(0)

    // 6. Publish independent seq=0 release on `main` (Alice) AND seq=0 release on `scape/first-light` (Bob)!
    const mainPkg = await makeScapePackage('Core Starter', 'pulse', '0.25')
    const scapePkg = await makeScapePackage('First Light', 'glow', '0.40')
    const mainTree = (await readWorkTree(mainWork.dir, mainWork.commitId)).tree
    const scapeTree = (await readWorkTree(scapeWork.dir, scapeWork.commitId)).tree

    const mainRelease: Release = {
      v: 1,
      kind: 'release',
      project: 'xpscapes-core',
      branch: 'main',
      sequence: 0,
      previous: null,
      manifest: mainPkg.id,
      commit: { algorithm: 'sha1', id: mainWork.commitId },
      sourceTree: mainTree,
      policy: mainPolicy.id,
      signers: [{ person: alice.person, keylog: alice.head }],
    }
    const mainRelBytes = encodeRelease(mainRelease)
    const mainPub = await fetch(`${primary.url}/api/v1/repos/xpscapes/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(mainRelBytes),
          signatures: [
            {
              person: alice.person,
              key: alice.sk.publicKey,
              signature: alice.sk.sign(mainRelBytes, RELEASE_NAMESPACE),
            },
          ],
        },
        packageBase64: encodeBase64(mainPkg.data),
      }),
    })
    expect(mainPub.status).toBe(201)

    // Cross-branch commit check: Bob signing a release on `scape/first-light` pointing to Alice's `main` commit MUST fail (409)!
    const badCommitRelease: Release = {
      v: 1,
      kind: 'release',
      project: 'xpscapes-scapes',
      branch: 'scape/first-light',
      sequence: 0,
      previous: null,
      manifest: scapePkg.id,
      commit: { algorithm: 'sha1', id: mainWork.commitId },
      sourceTree: mainTree,
      policy: bobPolicy.id,
      signers: [{ person: bob.person, keylog: bob.head }],
    }
    const badCommitBytes = encodeRelease(badCommitRelease)
    const badCommitRes = await fetch(`${primary.url}/api/v1/repos/xpscapes/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(badCommitBytes),
          signatures: [
            {
              person: bob.person,
              key: bob.sk.publicKey,
              signature: bob.sk.sign(badCommitBytes, RELEASE_NAMESPACE),
            },
          ],
        },
        packageBase64: encodeBase64(scapePkg.data),
      }),
    })
    expect(badCommitRes.status).toBe(409)

    // Valid seq=0 release on `scape/first-light` signed by Bob with Bob's `scape/first-light` commit succeeds!
    const scapeRelease: Release = {
      v: 1,
      kind: 'release',
      project: 'xpscapes-scapes',
      branch: 'scape/first-light',
      sequence: 0,
      previous: null,
      manifest: scapePkg.id,
      commit: { algorithm: 'sha1', id: scapeWork.commitId },
      sourceTree: scapeTree,
      policy: bobPolicy.id,
      signers: [{ person: bob.person, keylog: bob.head }],
    }
    const scapeRelBytes = encodeRelease(scapeRelease)
    const scapePub = await fetch(`${primary.url}/api/v1/repos/xpscapes/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(scapeRelBytes),
          signatures: [
            {
              person: bob.person,
              key: bob.sk.publicKey,
              signature: bob.sk.sign(scapeRelBytes, RELEASE_NAMESPACE),
            },
          ],
        },
        packageBase64: encodeBase64(scapePkg.data),
      }),
    })
    expect(scapePub.status).toBe(201)

    // Verify per-branch listing, branches endpoint, catalog, and expressions tagging
    const brRes = (await (await fetch(`${primary.url}/api/v1/repos/xpscapes/branches`)).json()) as {
      branches: Array<{ branch: string; releaseBranch: string; latest: { title: string } | null }>
    }
    expect(brRes.branches.map((b) => b.branch)).toEqual(['main', 'scape/first-light'])
    expect(brRes.branches[0]!.latest?.title).toBe('Core Starter')
    expect(brRes.branches[1]!.latest?.title).toBe('First Light')

    const filtered = (await (
      await fetch(`${primary.url}/api/v1/repos/xpscapes/releases?branch=${encodeURIComponent('scape/first-light')}`)
    ).json()) as { total: number; latest: { title: string }; releases: Array<{ releaseBranch: string }> }
    expect(filtered.total).toBe(1)
    expect(filtered.latest.title).toBe('First Light')
    expect(filtered.releases[0]!.releaseBranch).toBe('scape/first-light')

    const catalog = (await (await fetch(`${primary.url}/api/v1/catalog`)).json()) as {
      repos: Array<{ branches: Array<{ branch: string }> }>
      releases: Array<{ branch: string; title: string }>
    }
    expect(catalog.repos[0]!.branches.map((b) => b.branch)).toEqual(['main', 'scape/first-light'])
    expect(catalog.releases.map((r) => `${r.branch}:${r.title}`)).toEqual([
      'main:Core Starter',
      'scape/first-light:First Light',
    ])

    const exprs = (await (await fetch(`${primary.url}/api/v1/expressions?repo=xpscapes`)).json()) as {
      expressions: Array<{ id: string; sources: Array<{ entry: string; branch: string }> }>
    }
    expect(
      exprs.expressions.some(
        (e) => e.id.startsWith('closure2:') && e.sources.some((s) => s.entry === 'words/pulse' && s.branch === 'main'),
      ),
    ).toBe(true)
    expect(
      exprs.expressions.some(
        (e) =>
          e.id.startsWith('closure2:') &&
          e.sources.some((s) => s.entry === 'words/glow' && s.branch === 'scape/first-light'),
      ),
    ).toBe(true)

    // 7. Peer mirror cryptographically re-verifies BOTH branches, BOTH Git heads, and BOTH release chains!
    const sync = await mirror.syncFromPeer(primary.url, 'xpscapes')
    expect(sync.syncedIdentities).toBe(2)
    expect(sync.syncedReleases).toBe(2)

    const mirrorBranches = (await (await fetch(`${mirror.url}/api/v1/repos/xpscapes/branches`)).json()) as {
      branches: Array<{ branch: string; latest: { title: string } | null }>
    }
    expect(mirrorBranches.branches.map((b) => `${b.branch}:${b.latest?.title}`)).toEqual([
      'main:Core Starter',
      'scape/first-light:First Light',
    ])

    // Mirror evidence stays on disk after a rewind, but only active releases may advertise a part or artifact.
    const store = new ReleasesRepo(join(workDir, 'mirror'))
    const index = store.getIndex('xpscapes')
    const hidden = index.releases.find((r) => r.branch === 'scape/first-light')!
    const active = index.releases.find((r) => r.branch === 'main')!
    expect(hidden.expressions.length).toBeGreaterThan(0)
    store.saveIndex({ ...index, latest: active, releases: [active], rewound: [hidden] })
    for (const path of [hidden.scapeUrl, hidden.proofUrl, hidden.trustUrl]) {
      expect((await fetch(mirror.url + path)).status).toBe(404)
    }
    expect(store.readArtifact(store.releaseProofPath('xpscapes', hidden.releaseHex))).not.toBeNull()
    expect((await fetch(mirror.url + active.proofUrl)).status).toBe(200)
    const visible = (await (await fetch(mirror.url + '/api/v1/expressions?repo=xpscapes')).json()) as typeof exprs
    expect(visible.expressions.length).toBeGreaterThan(0)
    expect(visible.expressions.every((part) => part.sources.every((s) => s.branch === 'main'))).toBe(true)
    const hiddenPart = hidden.expressions.find((id) => !active.expressions.includes(id))!
    expect(hiddenPart).toBeDefined()
    expect((await fetch(mirror.url + '/api/v1/expressions/' + hiddenPart)).status).toBe(404)

    // 8. Malicious peer injecting an unsigned extra branch MUST be refused by mirror federation!
    const evilMeta = (await (await fetch(`${primary.url}/api/v1/repos/xpscapes/meta`)).json()) as Record<
      string,
      unknown
    >
    const evilPeer = createServer((req, res) => {
      if (req.url === '/api/v1/repos/xpscapes/meta') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            ...evilMeta,
            branches: [
              {
                branch: 'scape/injected',
                project: 'xpscapes-scapes',
                releaseBranch: 'scape/injected',
                policy: bobPolicy,
              },
            ],
          }),
        )
        return
      }
      if (req.url?.startsWith('/api/v1/identities/')) {
        void fetch(`${primary.url}${req.url}`).then(async (upstream) => {
          res.writeHead(upstream.status, { 'Content-Type': 'application/json' })
          res.end(await upstream.text())
        })
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => evilPeer.listen(0, '127.0.0.1', r))
    const evilOrigin = `http://127.0.0.1:${(evilPeer.address() as AddressInfo).port}`
    const victimMirror = await startNode({
      dataDir: join(workDir, 'victim-mirror'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    cleanupNodes.push(victimMirror)
    try {
      await expect(victimMirror.syncFromPeer(evilOrigin, 'xpscapes')).rejects.toThrow(/unsigned branch/)
    } finally {
      await new Promise<void>((r) => evilPeer.close(() => r()))
    }
  })
})
