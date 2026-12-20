import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { generatePqKeyFile } from '@xpscapes/protocol/pq-signer'
import { encodeRecord } from '@xpscapes/protocol/record'
import { MLDSA44_ED25519, SK_ED25519, XPS_MLDSA65_ED25519 } from '@xpscapes/protocol/sshsig'
import { hybridKey, inception, testKey, webAuthnKey, type TestKey } from '@xpscapes/protocol/testing'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { pack, unpack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startNode, type RunningNode } from '../../node/src/app.ts'
import { REPO_CREATE_NAMESPACE } from '../../node/src/modules/repos/_domain/policy.ts'
import { startVaultApp } from './app.ts'
import { VaultHttpError } from './lib/security.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { encodeB64 } from './lib/store.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { PublishedProjectsRepo } from './modules/scapes/_repo/published-projects-repo.ts'
import { ScapesPublishService, type PublishScapeResult } from './modules/scapes/_services/publish-service.ts'

vi.setConfig({ testTimeout: 30_000 })

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))

function makeSigner(key: TestKey, onSign?: () => void): SignerAdapter {
  return {
    async sign({ bytes, namespace }) {
      onSign?.()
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

async function initVaultDevice(options: {
  readonly homeDir: string
  readonly log: readonly Signed[]
  readonly displayName: string
  readonly primaryKeyPath: string
  readonly pqKeyPath?: string
  readonly signer: SignerAdapter
}) {
  const identityRepo = new IdentityRepo(options.homeDir)
  const identity = new IdentityService({ repo: identityRepo, signer: options.signer })
  await identity.saveIdentity({
    log: toWire(options.log),
    displayName: options.displayName,
    primaryKeyPath: options.primaryKeyPath,
    ...(options.pqKeyPath !== undefined ? { pqKeyPath: options.pqKeyPath } : {}),
  })
  const checkpoints = new CheckpointsRepo(options.homeDir)
  const publishService = new ScapesPublishService({
    homeDir: options.homeDir,
    identity,
    checkpoints,
    signer: options.signer,
  })
  return { identity, checkpoints, publishService }
}

describe('ScapesPublishService 1-click end-to-end publish', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-publish-e2e-'))
  let node: RunningNode

  let aliceSk: TestKey
  let aliceSkKeyPath: string
  let aliceGitKeyPath: string
  let aliceLog: Signed[]
  let alicePerson: string

  let device1Home: string
  let device2Home: string
  let device1: Awaited<ReturnType<typeof initVaultDevice>>
  let device2: Awaited<ReturnType<typeof initVaultDevice>>

  let result1: PublishScapeResult
  let result2: PublishScapeResult

  beforeAll(async () => {
    node = await startNode({
      dataDir: join(workDir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })

    aliceSk = testKey('sk-ed25519')
    aliceSkKeyPath = join(workDir, 'alice_sk_handle')
    writeFileSync(`${aliceSkKeyPath}.pub`, `${aliceSk.publicKey}\n`, { mode: 0o600 })

    aliceGitKeyPath = join(workDir, 'alice_git_ed25519')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', aliceGitKeyPath])
    const aliceGitPub = keyLine(readFileSync(`${aliceGitKeyPath}.pub`, 'utf8'))
    const aliceGitTestKey: TestKey = {
      publicKey: aliceGitPub,
      sign(msg, ns) {
        const f = join(workDir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
        writeFileSync(f, msg)
        execFileSync('ssh-keygen', ['-Y', 'sign', '-f', aliceGitKeyPath, '-n', ns, f])
        const sig = readFileSync(`${f}.sig`, 'utf8')
        rmSync(f, { force: true })
        rmSync(`${f}.sig`, { force: true })
        return sig
      },
    }

    aliceLog = [await inception([aliceSk, aliceGitTestKey], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const checked = await verifyLog(aliceLog)
    if (checked.status !== 'valid') throw new Error(`Invalid test log: ${checked.reason}`)
    alicePerson = checked.state.person

    device1Home = join(workDir, 'vault-device-1')
    device2Home = join(workDir, 'vault-device-2')
    device1 = await initVaultDevice({
      homeDir: device1Home,
      log: aliceLog,
      displayName: 'Alice Studio',
      primaryKeyPath: aliceSkKeyPath,
      signer: makeSigner(aliceSk),
    })
    device2 = await initVaultDevice({
      homeDir: device2Home,
      log: aliceLog,
      displayName: 'Alice Laptop',
      primaryKeyPath: aliceSkKeyPath,
      signer: makeSigner(aliceSk),
    })
  })

  afterAll(async () => {
    await node?.stop()
    rmSync(workDir, { recursive: true, force: true })
  })

  it('Publish #1: publishes seq 0 from a local folder without leaking untracked private files or dirtying the folder', async () => {
    const folder1 = join(workDir, 'scape-folder-1')
    mkdirSync(join(folder1, 'content', 'words'), { recursive: true })
    mkdirSync(join(folder1, 'statements'), { recursive: true })

    const scapePal = '(scape "Horizon Pulse" :language 2)\n'
    const swellPal =
      '(define swell :length (bars 4) :depth (range 0 0.5 0.25 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n'
    const scenePal = '(scene (rings (radius (swell))))\n'
    const aboutJson = '{"note":"public statement"}\n'

    writeFileSync(join(folder1, 'scape.pal'), scapePal)
    writeFileSync(join(folder1, 'content', 'words', 'swell.pal'), swellPal)
    writeFileSync(join(folder1, 'content', 'scene.pal'), scenePal)
    writeFileSync(join(folder1, 'statements', 'about.json'), aboutJson)
    // Untracked private files that MUST NOT enter the Git mirror or .scape package!
    writeFileSync(join(folder1, 'secret-notes.txt'), 'TOP SECRET PRIVATE NOTES')
    writeFileSync(join(folder1, '.env'), 'API_TOKEN=do-not-leak')

    result1 = await device1.publishService.publish({
      repoName: 'horizon',
      nodeUrl: node.url,
      folderPath: folder1,
      gitSignKeyPath: aliceGitKeyPath,
    })

    expect(result1.published).toBe(true)
    expect(result1.repo).toBe('horizon')
    expect(result1.branch).toBe('main')
    expect(result1.releaseBranch).toBe('branch1:main')
    expect(result1.sequence).toBe(0)
    expect(result1.project).toMatch(/^project1:[0-9a-f]{32}$/)
    expect(result1.releaseId).toMatch(/^stmt1:[0-9a-f]{64}$/)
    expect(result1.manifest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(result1.commit.algorithm).toBe('sha1')
    expect(result1.commit.id).toMatch(/^[0-9a-f]{40}$/)
    expect(result1.scapeUrl.startsWith(`${node.url}/`)).toBe(true)
    expect(result1.proofUrl.startsWith(`${node.url}/`)).toBe(true)
    expect(result1.trustUrl.startsWith(`${node.url}/`)).toBe(true)

    // User's working folder is completely untouched (no .git created, private notes intact).
    expect(existsSync(join(folder1, '.git'))).toBe(false)
    expect(readFileSync(join(folder1, 'secret-notes.txt'), 'utf8')).toBe('TOP SECRET PRIVATE NOTES')

    // Strict 0700 dirs / 0600 metadata file permissions and genesis canonical policy (no version field).
    const projectsRepo = new PublishedProjectsRepo(device1Home)
    expect(statSync(projectsRepo.dir).mode & 0o777).toBe(0o700)
    expect(statSync(projectsRepo.pathFor('horizon')).mode & 0o777).toBe(0o600)
    expect(statSync(join(device1Home, 'publish-repos')).mode & 0o777).toBe(0o700)
    expect(statSync(join(device1Home, 'publish-repos', 'horizon.git')).mode & 0o777).toBe(0o700)

    const savedMeta = projectsRepo.get('horizon')
    expect(savedMeta).not.toBeNull()
    expect(savedMeta!.project).toBe(result1.project)
    expect(savedMeta!.branch).toBe('main')
    expect(savedMeta!.releaseBranch).toBe('branch1:main')
    expect(savedMeta!.nodeUrl).toBe(node.url)
    expect(savedMeta!.policy.owners).toEqual([alicePerson])
    expect(savedMeta!.policy.threshold).toBe(1)
    expect(savedMeta!.policy.version).toBeUndefined()

    const cp1 = device1.checkpoints.get(result1.project, result1.releaseBranch)
    expect(cp1).not.toBeNull()
    expect(cp1!.sequence).toBe(0)
    expect(cp1!.id).toBe(result1.releaseId)
    expect(cp1!.manifest).toBe(result1.manifest)

    // Clone the node's dumb-HTTP mirror and verify allowlisted files exist and ZERO secret-notes.txt!
    const clone1 = join(workDir, 'mirror-clone-1')
    const cloned = await runGit(workDir, ['clone', `${node.url}/mirrors/horizon.git`, clone1])
    expect(cloned.status).toBe(0)
    expect((await runGit(clone1, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(result1.commit.id)
    expect(readFileSync(join(clone1, 'scape.pal'), 'utf8')).toBe(scapePal)
    expect(readFileSync(join(clone1, 'content', 'words', 'swell.pal'), 'utf8')).toBe(swellPal)
    expect(readFileSync(join(clone1, 'content', 'scene.pal'), 'utf8')).toBe(scenePal)
    expect(readFileSync(join(clone1, 'statements', 'about.json'), 'utf8')).toBe(aboutJson)
    expect(existsSync(join(clone1, 'secret-notes.txt'))).toBe(false)
    expect(existsSync(join(clone1, '.env'))).toBe(false)

    // Verify published release carries the exact tree1: sourceTree matching the mirrored commit.
    expect(result1.sourceTree).toMatch(/^tree1:[0-9a-f]{64}$/)
    expect((await readWorkTree(clone1, result1.commit.id)).tree).toBe(result1.sourceTree)
    const uiSource = readFileSync(join(import.meta.dirname, '..', 'ui', 'app.js'), 'utf8')
    expect(uiSource).toContain('Source tree (named by the owners, not checked here): ')

    // Download the published .scape package and verify ZERO secret-notes.txt inside the package too!
    const scapeRes = await fetch(result1.scapeUrl)
    expect(scapeRes.status).toBe(200)
    const scapeBuf = new Uint8Array(await scapeRes.arrayBuffer())
    const unpacked = await unpack(scapeBuf, result1.manifest)
    expect([...unpacked.files.keys()].toSorted()).toEqual([
      'content/scene.pal',
      'content/words/swell.pal',
      'scape.pal',
      'statements/about.json',
    ])
  })

  it('Publish #2: fresh second Vault home (Device 2) fetches mirror commit, builds seq 1 with -p <commit0>, and advances checkpoint', async () => {
    // Confirm Device 2 starts completely fresh with no prior repo, project metadata, or checkpoint.
    expect(existsSync(join(device2Home, 'publish-repos', 'horizon.git'))).toBe(false)
    expect(device2.publishService.listPublishedProjects()).toEqual([])
    expect(device2.checkpoints.get(result1.project, result1.releaseBranch)).toBeNull()

    const folder2 = join(workDir, 'scape-folder-2')
    mkdirSync(join(folder2, 'content', 'words'), { recursive: true })
    const scapePal2 = '(scape "Horizon Pulse" :language 2)\n'
    const swellPal2 =
      '(define swell :length (bars 8) :depth (range 0 0.5 0.42 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n'
    const scenePal2 = '(scene (rings (radius (swell))))\n'

    writeFileSync(join(folder2, 'scape.pal'), scapePal2)
    writeFileSync(join(folder2, 'content', 'words', 'swell.pal'), swellPal2)
    writeFileSync(join(folder2, 'content', 'scene.pal'), scenePal2)
    writeFileSync(join(folder2, 'secret-notes.txt'), 'DEVICE 2 PRIVATE DRAFT')

    result2 = await device2.publishService.publish({
      repoName: 'horizon',
      nodeUrl: node.url,
      folderPath: folder2,
      gitSignKeyPath: aliceGitKeyPath,
    })

    expect(result2.published).toBe(true)
    expect(result2.repo).toBe('horizon')
    expect(result2.project).toBe(result1.project)
    expect(result2.branch).toBe('main')
    expect(result2.releaseBranch).toBe(result1.releaseBranch)
    expect(result2.sequence).toBe(1)
    expect(result2.releaseId).not.toBe(result1.releaseId)
    expect(result2.commit.id).not.toBe(result1.commit.id)

    // Verify commit ancestry on the node mirror: HEAD === commit1 and HEAD^ === commit0!
    const clone2 = join(workDir, 'mirror-clone-2')
    const cloned = await runGit(workDir, ['clone', `${node.url}/mirrors/horizon.git`, clone2])
    expect(cloned.status).toBe(0)
    expect((await runGit(clone2, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(result2.commit.id)
    expect((await runGit(clone2, ['rev-parse', 'HEAD^'])).stdout.trim()).toBe(result1.commit.id)
    expect(readFileSync(join(clone2, 'content', 'words', 'swell.pal'), 'utf8')).toBe(swellPal2)
    expect(existsSync(join(clone2, 'statements', 'about.json'))).toBe(false)
    expect(existsSync(join(clone2, 'secret-notes.txt'))).toBe(false)

    // Device 2 advanced its own checkpoint to seq 1 and recorded project metadata locally.
    const cp2 = device2.checkpoints.get(result2.project, result2.releaseBranch)
    expect(cp2).not.toBeNull()
    expect(cp2!.sequence).toBe(1)
    expect(cp2!.id).toBe(result2.releaseId)
    expect(cp2!.manifest).toBe(result2.manifest)
    expect(new PublishedProjectsRepo(device2Home).get('horizon')?.project).toBe(result1.project)
  })

  it('Publish #3: publishes seq 2 from raw .scape packageBase64 cleanly (and catches Device 1 up across Device 2)', async () => {
    const enc = new TextEncoder()
    const scapePal3 = '(scape "Horizon Pulse" :language 2)\n'
    const swellPal3 =
      '(define swell :length (bars 16) :depth (range 0 0.5 0.48 0.01) (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))\n'
    const scenePal3 = '(scene (rings (radius (swell))))\n'
    const packed3 = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode(scapePal3)],
        ['content/words/swell.pal', enc.encode(swellPal3)],
        ['content/scene.pal', enc.encode(scenePal3)],
      ]),
    )

    // Publish seq 2 from Device 1 (whose local checkpoint was still at seq 0 before catching up to Device 2's seq 1).
    const result3 = await device1.publishService.publish({
      repoName: 'horizon',
      nodeUrl: node.url,
      packageBase64: encodeB64(packed3.data),
      gitSignKeyPath: aliceGitKeyPath,
    })

    expect(result3.published).toBe(true)
    expect(result3.repo).toBe('horizon')
    expect(result3.project).toBe(result1.project)
    expect(result3.releaseBranch).toBe(result1.releaseBranch)
    expect(result3.sequence).toBe(2)
    expect(result3.manifest).toBe(packed3.id)

    // Verify 3-commit linear history on the node mirror: commit2 -> commit1 -> commit0.
    const clone3 = join(workDir, 'mirror-clone-3')
    const cloned = await runGit(workDir, ['clone', `${node.url}/mirrors/horizon.git`, clone3])
    expect(cloned.status).toBe(0)
    expect((await runGit(clone3, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(result3.commit.id)
    expect((await runGit(clone3, ['rev-parse', 'HEAD^'])).stdout.trim()).toBe(result2.commit.id)
    expect((await runGit(clone3, ['rev-parse', 'HEAD^^'])).stdout.trim()).toBe(result1.commit.id)
    expect(readFileSync(join(clone3, 'content', 'words', 'swell.pal'), 'utf8')).toBe(swellPal3)

    // Verify Device 1 checkpoint advanced cleanly to seq 2.
    const cp3 = device1.checkpoints.get(result3.project, result3.releaseBranch)
    expect(cp3).not.toBeNull()
    expect(cp3!.sequence).toBe(2)
    expect(cp3!.id).toBe(result3.releaseId)
    expect(cp3!.manifest).toBe(packed3.id)

    // Verify node release index shows unbroken seq 0 -> 1 -> 2 chain.
    const idxRes = await fetch(`${node.url}/api/v1/repos/horizon/releases`)
    expect(idxRes.status).toBe(200)
    const idx = (await idxRes.json()) as {
      releases: Array<{ id: string; sequence: number; previous: string | null }>
    }
    expect(idx.releases.map((r) => ({ id: r.id, sequence: r.sequence, previous: r.previous }))).toEqual([
      { id: result1.releaseId, sequence: 0, previous: null },
      { id: result2.releaseId, sequence: 1, previous: result1.releaseId },
      { id: result3.releaseId, sequence: 2, previous: result2.releaseId },
    ])
  })

  it('publishes an Explorer text page without inventing a Pal header or copying prose into the commit title', async () => {
    const page = 'The tide comes in.\nRien ne se perd. 🌊\n'
    const original = await pack(new Map([['book.txt', new TextEncoder().encode(page)]]))
    const result = await device1.publishService.publish({
      repoName: 'tide',
      nodeUrl: node.url,
      reviewedPackage: { bytes: original.data, expectedManifest: original.id },
      gitSignKeyPath: aliceGitKeyPath,
    })
    expect(result.manifest).toBe(original.id)
    expect(device1.checkpoints.get(result.project, result.releaseBranch)?.id).toBe(result.releaseId)

    const downloaded = await fetch(result.scapeUrl)
    expect(downloaded.status).toBe(200)
    const bytes = new Uint8Array(await downloaded.arrayBuffer())
    expect(bytes).toEqual(original.data)
    expect((await unpack(bytes, original.id)).book).toBe(page)

    const clone = join(workDir, 'page-clone')
    expect((await runGit(workDir, ['clone', node.url + '/mirrors/tide.git', clone])).status).toBe(0)
    expect((await runGit(clone, ['ls-tree', '-r', '--name-only', 'HEAD'])).stdout.trim()).toBe('book.txt')
    expect(readFileSync(join(clone, 'book.txt'), 'utf8')).toBe(page)
    expect((await runGit(clone, ['log', '-1', '--format=%s'])).stdout.trim()).toBe('Publish tide (seq 0)')
  })

  it('publishes cleanly via 1-click publish to a node repository whose policy sets requireSourceTree: true', async () => {
    const strictProject = 'project1:99998888777766665555444433332222'
    const strictPolicyBody = { owners: [alicePerson], threshold: 1, requireSourceTree: true } as const
    const strictPolicy = { id: await policyId(strictPolicyBody), ...strictPolicyBody }

    const checked = await verifyLog(aliceLog)
    if (checked.status !== 'valid') throw new Error('Invalid Alice key log')
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'strict-tree',
      owner: alicePerson,
      branch: 'main',
      project: strictProject,
      releaseBranch: 'branch1:main',
      policy: strictPolicy,
    })
    const createRes = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeB64(createBytes),
        signer: {
          key: aliceSk.publicKey,
          keylog: checked.state.head,
          signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(createRes.status).toBe(201)

    const enc = new TextEncoder()
    const strictPkg = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode('(scape "Strict Tree" :language 2)\n')],
        ['content/scene.pal', enc.encode('(scene (rings (radius 0.4)))\n')],
      ]),
    )
    const published = await device1.publishService.publish({
      repoName: 'strict-tree',
      nodeUrl: node.url,
      packageBase64: encodeB64(strictPkg.data),
      gitSignKeyPath: aliceGitKeyPath,
    })
    expect(published.published).toBe(true)
    expect(published.project).toBe(strictProject)
    expect(published.sequence).toBe(0)
    expect(published.sourceTree).toMatch(/^tree1:[0-9a-f]{64}$/)

    const relIdx = (await (await fetch(`${node.url}/api/v1/repos/strict-tree/releases`)).json()) as {
      latest: { id: string; sourceTree?: string } | null
    }
    expect(relIdx.latest?.id).toBe(published.releaseId)
    expect(relIdx.latest?.sourceTree).toBe(published.sourceTree)
  })

  it('refuses software primaryKeyPath before invoking signer.sign() and validates repoName, nodeUrl, and package input', async () => {
    const enc = new TextEncoder()
    const tinyPkg = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([['scape.pal', enc.encode('(scape "Guardrail" :language 2)\n')]]),
    )
    const tinyBase64 = encodeB64(tinyPkg.data)

    // Software key configured as primaryKeyPath -> MUST fail 403 BEFORE signer.sign() is ever called!
    let signCalls = 0
    const badKeyDevice = await initVaultDevice({
      homeDir: join(workDir, 'vault-sw-key'),
      log: aliceLog,
      displayName: 'Misconfigured',
      primaryKeyPath: aliceGitKeyPath, // .pub is ssh-ed25519, NOT sk-*
      signer: makeSigner(aliceSk, () => {
        signCalls += 1
      }),
    })

    await expect(
      badKeyDevice.publishService.publish({
        repoName: 'guardrail',
        nodeUrl: node.url,
        packageBase64: tinyBase64,
        gitSignKeyPath: aliceGitKeyPath,
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(signCalls).toBe(0)

    // Passkey and fake sk-* .pub keys must also fail 403 BEFORE signer.sign() is ever called!
    const fakeSkLen = Buffer.alloc(4)
    fakeSkLen.writeUInt32BE('sk-fake@openssh.com'.length)
    const nonHardwareCases: readonly [string, string][] = [
      ['webauthn-sk-ecdsa-sha2-nistp256@openssh.com', webAuthnKey('localhost').publicKey],
      [
        'sk-fake@openssh.com',
        `sk-fake@openssh.com ${Buffer.concat([fakeSkLen, Buffer.from('sk-fake@openssh.com')]).toString('base64')}`,
      ],
    ]
    for (const [nonHardwareSuite, pubLine] of nonHardwareCases) {
      const fakeKeyPath = join(workDir, `key-${nonHardwareSuite.replace(/[^a-z0-9]/gi, '_')}`)
      writeFileSync(`${fakeKeyPath}.pub`, pubLine)
      const nonHwDevice = await initVaultDevice({
        homeDir: join(workDir, `vault-${nonHardwareSuite.replace(/[^a-z0-9]/gi, '_')}`),
        log: aliceLog,
        displayName: 'NonHardware',
        primaryKeyPath: fakeKeyPath,
        signer: makeSigner(aliceSk, () => {
          signCalls += 1
        }),
      })
      await expect(
        nonHwDevice.publishService.publish({
          repoName: 'guardrail',
          nodeUrl: node.url,
          packageBase64: tinyBase64,
          gitSignKeyPath: aliceGitKeyPath,
        }),
      ).rejects.toMatchObject({ status: 403 })
    }
    expect(signCalls).toBe(0)

    // Invalid repoName -> 400
    await expect(
      device1.publishService.publish({
        repoName: '../escape',
        nodeUrl: node.url,
        packageBase64: tinyBase64,
      }),
    ).rejects.toBeInstanceOf(VaultHttpError)

    // Invalid non-HTTPS remote nodeUrl -> 400
    await expect(
      device1.publishService.publish({
        repoName: 'guardrail',
        nodeUrl: 'http://evil.example',
        packageBase64: tinyBase64,
      }),
    ).rejects.toMatchObject({ status: 400 })

    // Missing both packageBase64 and folderPath -> 400
    await expect(
      device1.publishService.publish({
        repoName: 'guardrail',
        nodeUrl: node.url,
      }),
    ).rejects.toMatchObject({ status: 400 })

    // Passing both packageBase64 and folderPath -> 400
    await expect(
      device1.publishService.publish({
        repoName: 'guardrail',
        nodeUrl: node.url,
        packageBase64: tinyBase64,
        folderPath: join(workDir, 'scape-folder-1'),
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('publishes multi-suite hybrid PQ releases (keylog suites AND policy requiredSuites) with 2 verified signatures', async () => {
    const pq = await hybridKey()
    if (!pq) throw new Error('Expected native ML-DSA-44 in Node 24 test runtime')

    const bobHw = testKey('sk-ed25519')
    const bobHwPath = join(workDir, 'bob_sk_handle')
    writeFileSync(`${bobHwPath}.pub`, `${bobHw.publicKey}\n`, { mode: 0o600 })

    const bobPqPath = join(workDir, 'bob_mldsa44_key')
    writeFileSync(`${bobPqPath}.pub`, `${pq.publicKey}\n`, { mode: 0o600 })

    const bobGitPath = join(workDir, 'bob_git_ed25519')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', bobGitPath])
    const bobGitPub = keyLine(readFileSync(`${bobGitPath}.pub`, 'utf8'))
    const signGit = (msg: Uint8Array, ns: string): string => {
      const f = join(workDir, `bob-msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
      writeFileSync(f, msg)
      execFileSync('ssh-keygen', ['-Y', 'sign', '-f', bobGitPath, '-n', ns, f])
      const sig = readFileSync(`${f}.sig`, 'utf8')
      rmSync(f, { force: true })
      rmSync(`${f}.sig`, { force: true })
      return sig
    }

    const makeMultiSuiteLog = async (suites: string[]): Promise<{ log: Signed[]; person: string; head: string }> => {
      const placeholders: TestKey[] = [
        { publicKey: bobHw.publicKey, sign: () => '' },
        { publicKey: pq.publicKey, sign: () => '' },
        { publicKey: bobGitPub, sign: () => '' },
      ]
      const base = await inception(placeholders, [testKey('sk-ed25519')], suites)
      const signatures = [
        bobHw.sign(base.bytes, 'xpscapes-keylog@1'),
        await pq.sign(base.bytes, 'xpscapes-keylog@1'),
        signGit(base.bytes, 'xpscapes-keylog@1'),
      ]
      const log = [{ bytes: base.bytes, signatures }]
      const checked = await verifyLog(log)
      if (checked.status !== 'valid') throw new Error(`Invalid multi-suite log: ${checked.reason}`)
      return { log, person: checked.state.person, head: checked.state.head }
    }

    const makeRoutedSigner = (onSign?: (keyPath: string) => void): SignerAdapter => ({
      async sign({ keyPath, bytes, namespace }) {
        onSign?.(keyPath)
        if (keyPath === bobHwPath) {
          return { key: bobHw.publicKey, signature: bobHw.sign(bytes, namespace) }
        }
        if (keyPath === bobPqPath) {
          return { key: pq.publicKey, signature: await pq.sign(bytes, namespace) }
        }
        throw new Error(`Unexpected signing keyPath: ${keyPath}`)
      },
    })

    const enc = new TextEncoder()
    const pkg = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode('(scape "Hybrid Dawn" :language 2)\n')],
        ['content/scene.pal', enc.encode('(scene (rings (radius 0.5)))\n')],
      ]),
    )
    const pkgBase64 = encodeB64(pkg.data)

    // Case A: Multi-suite in keylog head suites ([sk-ssh-ed25519@openssh.com, ssh-mldsa44-ed25519])
    const idMulti = await makeMultiSuiteLog([SK_ED25519, MLDSA44_ED25519])
    const bobHome = join(workDir, 'vault-bob-multisuite')
    const bobDevice = await initVaultDevice({
      homeDir: bobHome,
      log: idMulti.log,
      displayName: 'Bob PQ',
      primaryKeyPath: bobHwPath,
      pqKeyPath: bobPqPath,
      signer: makeRoutedSigner(),
    })

    const resA = await bobDevice.publishService.publish({
      repoName: 'hybrid-keylog-suite',
      nodeUrl: node.url,
      packageBase64: pkgBase64,
      gitSignKeyPath: bobGitPath,
    })
    expect(resA.published).toBe(true)
    expect(resA.sequence).toBe(0)
    const proofA = (await (await fetch(resA.proofUrl)).json()) as {
      signatures: Array<{ person: string; key: string; signature: string }>
    }
    expect(proofA.signatures).toHaveLength(2)
    expect(proofA.signatures.map((s) => s.key)).toEqual([bobHw.publicKey, pq.publicKey])

    // Case B: Single-suite keylog ([sk-ssh-ed25519@openssh.com]) publishing to a repo whose policy sets requiredSuites
    const idSingleSuite = await makeMultiSuiteLog([SK_ED25519])
    const regRes = await fetch(`${node.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWire(idSingleSuite.log) }),
    })
    expect(regRes.ok).toBe(true)

    const pqPolicyBody = {
      owners: [idSingleSuite.person],
      threshold: 1,
      requiredSuites: [SK_ED25519, MLDSA44_ED25519],
    } as const
    const pqPolicy = { id: await policyId(pqPolicyBody), ...pqPolicyBody }
    const pqProject = 'project1:11112222333344445555666677778888'
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: node.origin,
      issued: new Date().toISOString(),
      name: 'hybrid-policy-suite',
      owner: idSingleSuite.person,
      branch: 'main',
      project: pqProject,
      releaseBranch: 'branch1:main',
      policy: pqPolicy,
    })
    const createRes = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeB64(createBytes),
        signer: {
          key: bobHw.publicKey,
          keylog: idSingleSuite.head,
          signature: bobHw.sign(createBytes, REPO_CREATE_NAMESPACE),
        },
      }),
    })
    expect(createRes.status).toBe(201)

    // Missing pqKeyPath for multi-suite policy -> fails 403 BEFORE touching hardware signer or pushing any commit!
    let policyMissingCalls = 0
    const missingPolicyHome = join(workDir, 'vault-bob-policy-missing-pq')
    const missingPolicyDevice = await initVaultDevice({
      homeDir: missingPolicyHome,
      log: idSingleSuite.log,
      displayName: 'Bob Missing Policy PQ',
      primaryKeyPath: bobHwPath,
      signer: makeRoutedSigner(() => {
        policyMissingCalls += 1
      }),
    })
    new PublishedProjectsRepo(missingPolicyHome).save({
      repo: 'hybrid-policy-suite',
      project: pqProject,
      branch: 'main',
      releaseBranch: 'branch1:main',
      policy: pqPolicy,
      nodeUrl: node.url,
      createdAt: new Date().toISOString(),
    })
    await expect(
      missingPolicyDevice.publishService.publish({
        repoName: 'hybrid-policy-suite',
        nodeUrl: node.url,
        packageBase64: pkgBase64,
        gitSignKeyPath: bobGitPath,
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(policyMissingCalls).toBe(0)
    expect(existsSync(join(missingPolicyHome, 'publish-repos', 'hybrid-policy-suite.git'))).toBe(false)

    // Now configure pqKeyPath -> publishes cleanly with 2 verified signatures!
    const okPolicyHome = join(workDir, 'vault-bob-policy-ok')
    const okPolicyDevice = await initVaultDevice({
      homeDir: okPolicyHome,
      log: idSingleSuite.log,
      displayName: 'Bob Policy PQ',
      primaryKeyPath: bobHwPath,
      pqKeyPath: bobPqPath,
      signer: makeRoutedSigner(),
    })
    new PublishedProjectsRepo(okPolicyHome).save({
      repo: 'hybrid-policy-suite',
      project: pqProject,
      branch: 'main',
      releaseBranch: 'branch1:main',
      policy: pqPolicy,
      nodeUrl: node.url,
      createdAt: new Date().toISOString(),
    })
    const resB = await okPolicyDevice.publishService.publish({
      repoName: 'hybrid-policy-suite',
      nodeUrl: node.url,
      packageBase64: pkgBase64,
      gitSignKeyPath: bobGitPath,
    })
    expect(resB.published).toBe(true)
    const proofB = (await (await fetch(resB.proofUrl)).json()) as {
      signatures: Array<{ person: string; key: string; signature: string }>
    }
    expect(proofB.signatures).toHaveLength(2)
    expect(proofB.signatures.map((s) => s.key)).toEqual([bobHw.publicKey, pq.publicKey])

    // Case C: Missing pqKeyPath for multi-suite identity fails 403 BEFORE hardware touch or repo/commit creation
    let idMissingCalls = 0
    const missingIdHome = join(workDir, 'vault-bob-id-missing-pq')
    const missingIdDevice = await initVaultDevice({
      homeDir: missingIdHome,
      log: idMulti.log,
      displayName: 'Bob Missing Id PQ',
      primaryKeyPath: bobHwPath,
      signer: makeRoutedSigner(() => {
        idMissingCalls += 1
      }),
    })
    await expect(
      missingIdDevice.publishService.publish({
        repoName: 'never-created-repo',
        nodeUrl: node.url,
        packageBase64: pkgBase64,
        gitSignKeyPath: bobGitPath,
      }),
    ).rejects.toMatchObject({ status: 403 })
    expect(idMissingCalls).toBe(0)
    expect((await fetch(`${node.url}/api/v1/repos/never-created-repo/meta`)).status).toBe(404)
    expect(existsSync(join(missingIdHome, 'publish-repos', 'never-created-repo.git'))).toBe(false)

    // Case D: Wrong/mismatched PQ key (unenrolled ML-DSA-44 key OR wrong suite ssh-ed25519) fails 403 BEFORE hardware touch
    const strangerPq = await hybridKey()
    if (!strangerPq) throw new Error('Expected native ML-DSA-44 in Node 24 test runtime')
    const strangerPqPath = join(workDir, 'stranger_mldsa44_key')
    writeFileSync(`${strangerPqPath}.pub`, `${strangerPq.publicKey}\n`, { mode: 0o600 })

    for (const [label, badPqPath] of [
      ['unenrolled-pq', strangerPqPath],
      ['wrong-suite-ed25519', bobGitPath],
    ] as const) {
      let badCalls = 0
      const badDevice = await initVaultDevice({
        homeDir: join(workDir, `vault-bob-${label}`),
        log: idMulti.log,
        displayName: `Bob ${label}`,
        primaryKeyPath: bobHwPath,
        pqKeyPath: badPqPath,
        signer: makeRoutedSigner(() => {
          badCalls += 1
        }),
      })
      await expect(
        badDevice.publishService.publish({
          repoName: `never-created-${label}`,
          nodeUrl: node.url,
          packageBase64: pkgBase64,
          gitSignKeyPath: bobGitPath,
        }),
        label,
      ).rejects.toMatchObject({ status: 403 })
      expect(badCalls).toBe(0)
    }
  })

  it('publishes end-to-end with Git objectFormat sha256, reuses sha256 automatically, and refuses format conflicts (409)', async () => {
    const enc = new TextEncoder()
    const pkg0 = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode('(scape "SHA256 Horizon" :language 2)\n')],
        ['content/scene.pal', enc.encode('(scene (rings (radius 0.3)))\n')],
      ]),
    )
    const pkg1 = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode('(scape "SHA256 Horizon" :language 2)\n')],
        ['content/scene.pal', enc.encode('(scene (rings (radius 0.7)))\n')],
      ]),
    )

    // Invalid objectFormat -> 400
    await expect(
      device1.publishService.publish({
        repoName: 'sha256-scape',
        nodeUrl: node.url,
        packageBase64: encodeB64(pkg0.data),
        gitSignKeyPath: aliceGitKeyPath,
        objectFormat: 'md5' as unknown as 'sha256',
      }),
    ).rejects.toMatchObject({ status: 400 })

    // Publish seq 0 with objectFormat: 'sha256'
    const sha0 = await device1.publishService.publish({
      repoName: 'sha256-scape',
      nodeUrl: node.url,
      packageBase64: encodeB64(pkg0.data),
      gitSignKeyPath: aliceGitKeyPath,
      objectFormat: 'sha256',
    })
    expect(sha0.published).toBe(true)
    expect(sha0.sequence).toBe(0)
    expect(sha0.commit.algorithm).toBe('sha256')
    expect(sha0.commit.id).toMatch(/^[0-9a-f]{64}$/)
    expect(sha0.sourceTree).toMatch(/^tree1:[0-9a-f]{64}$/)
    expect(new PublishedProjectsRepo(device1Home).get('sha256-scape')?.objectFormat).toBe('sha256')

    // Verify mirrored repository uses sha256 object format and matches sourceTree
    const shaClone = join(workDir, 'sha256-clone-0')
    expect((await runGit(workDir, ['clone', `${node.url}/mirrors/sha256-scape.git`, shaClone])).status).toBe(0)
    expect((await runGit(shaClone, ['rev-parse', '--show-object-format'])).stdout.trim()).toBe('sha256')
    expect((await runGit(shaClone, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(sha0.commit.id)
    expect((await readWorkTree(shaClone, sha0.commit.id, { algorithm: 'sha256' })).tree).toBe(sha0.sourceTree)

    // Subsequent publish (seq 1) from fresh Device 2 WITHOUT objectFormat automatically reuses sha256
    const sha1 = await device2.publishService.publish({
      repoName: 'sha256-scape',
      nodeUrl: node.url,
      packageBase64: encodeB64(pkg1.data),
      gitSignKeyPath: aliceGitKeyPath,
    })
    expect(sha1.published).toBe(true)
    expect(sha1.sequence).toBe(1)
    expect(sha1.commit.algorithm).toBe('sha256')
    expect(sha1.commit.id).toMatch(/^[0-9a-f]{64}$/)
    expect(sha1.commit.id).not.toBe(sha0.commit.id)
    expect(new PublishedProjectsRepo(device2Home).get('sha256-scape')?.objectFormat).toBe('sha256')

    const shaClone1 = join(workDir, 'sha256-clone-1')
    expect((await runGit(workDir, ['clone', `${node.url}/mirrors/sha256-scape.git`, shaClone1])).status).toBe(0)
    expect((await runGit(shaClone1, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(sha1.commit.id)
    expect((await runGit(shaClone1, ['rev-parse', 'HEAD^'])).stdout.trim()).toBe(sha0.commit.id)

    // Explicit objectFormat: 'sha1' against a 'sha256' repo -> fails 409!
    await expect(
      device2.publishService.publish({
        repoName: 'sha256-scape',
        nodeUrl: node.url,
        packageBase64: encodeB64(pkg1.data),
        gitSignKeyPath: aliceGitKeyPath,
        objectFormat: 'sha1',
      }),
    ).rejects.toMatchObject({ status: 409 })

    // Corrupted/mismatched local bare repo (sha1 bare repo on disk for a sha256 remote repo) -> fails 409!
    const device2Bare = join(device2Home, 'publish-repos', 'sha256-scape.git')
    rmSync(device2Bare, { recursive: true, force: true })
    expect((await runGit(workDir, ['init', '--bare', '--quiet', '--object-format=sha1', device2Bare])).status).toBe(0)
    await expect(
      device2.publishService.publish({
        repoName: 'sha256-scape',
        nodeUrl: node.url,
        packageBase64: encodeB64(pkg1.data),
        gitSignKeyPath: aliceGitKeyPath,
      }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('refuses unencrypted PQ key files (403) and missing pqKeyPassphrase (400) before signing or network I/O, maps PQ decrypt failures to 403, and rejects non-string pqKeyPassphrase on POST /api/scapes/publish', async () => {
    const enc = new TextEncoder()
    const tinyPkg = await pack(
      new Map<string, Uint8Array<ArrayBuffer>>([['scape.pal', enc.encode('(scape "PQ Guard" :language 2)\n')]]),
    )
    const tinyBase64 = encodeB64(tinyPkg.data)

    const hwKey = testKey('sk-ed25519')
    const hwPath = join(workDir, 'pq-guard-hw')
    writeFileSync(`${hwPath}.pub`, `${hwKey.publicKey}\n`, { mode: 0o600 })

    const plainPqPath = join(workDir, 'pq-guard-plain')
    const plainPq = await generatePqKeyFile({
      suite: XPS_MLDSA65_ED25519,
      filePath: plainPqPath,
      allowUnencrypted: true,
    })

    const encPqPath = join(workDir, 'pq-guard-enc')
    const encPq = await generatePqKeyFile({
      suite: XPS_MLDSA65_ED25519,
      filePath: encPqPath,
      passphrase: 'correct-pq-passphrase',
    })

    const makeMockIdentity = (pqPub: string, pqKeyPath: string): IdentityService => {
      const headId = 'keylog1:' + 'a'.repeat(64)
      const state: LogState = {
        person: headId,
        head: headId,
        entries: [
          {
            id: headId,
            entry: {
              v: 1,
              kind: 'inception',
              seq: 0,
              previous: null,
              devices: [hwKey.publicKey, pqPub],
              next: ['sha384:' + 'b'.repeat(96)],
              reveal: null,
              retain: [],
              suites: [SK_ED25519, XPS_MLDSA65_ED25519],
            },
          },
        ],
      }
      return {
        loadVerified: async () => ({ state, wire: [] }),
        status: async () => ({
          initialized: true,
          homeDir: workDir,
          person: headId,
          head: headId,
          entries: 1,
          devices: [hwKey.publicKey, pqPub],
          suites: [SK_ED25519, XPS_MLDSA65_ED25519],
          config: { version: 1, primaryKeyPath: hwPath, pqKeyPath },
        }),
      } as unknown as IdentityService
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    try {
      // 1. Unencrypted PQ key file (cipher: 'none') -> 403 BEFORE signer.sign or any fetch!
      let plainSignCalls = 0
      const plainHome = join(workDir, 'vault-pq-guard-plain')
      const plainSvc = new ScapesPublishService({
        homeDir: plainHome,
        identity: makeMockIdentity(plainPq.publicKey, plainPqPath),
        checkpoints: new CheckpointsRepo(plainHome),
        signer: {
          async sign() {
            plainSignCalls += 1
            throw new Error('must not be called')
          },
        },
      })
      fetchSpy.mockClear()
      await expect(
        plainSvc.publish({
          repoName: 'pq-guard-plain-repo',
          nodeUrl: node.url,
          packageBase64: tinyBase64,
        }),
      ).rejects.toMatchObject({ status: 403 })
      expect(plainSignCalls).toBe(0)
      expect(fetchSpy).not.toHaveBeenCalled()

      // 2. Encrypted PQ key file missing pqKeyPassphrase (omitted and empty string) -> 400 BEFORE signer.sign or any fetch!
      let encSignCalls = 0
      const encHome = join(workDir, 'vault-pq-guard-enc')
      const encSvc = new ScapesPublishService({
        homeDir: encHome,
        identity: makeMockIdentity(encPq.publicKey, encPqPath),
        checkpoints: new CheckpointsRepo(encHome),
        signer: {
          async sign() {
            encSignCalls += 1
            throw new Error('must not be called')
          },
        },
      })
      for (const pass of [undefined, ''] as const) {
        fetchSpy.mockClear()
        await expect(
          encSvc.publish({
            repoName: 'pq-guard-enc-repo',
            nodeUrl: node.url,
            packageBase64: tinyBase64,
            ...(pass !== undefined ? { pqKeyPassphrase: pass } : {}),
          }),
        ).rejects.toMatchObject({ status: 400 })
        expect(encSignCalls).toBe(0)
        expect(fetchSpy).not.toHaveBeenCalled()
      }
    } finally {
      fetchSpy.mockRestore()
    }

    // 3. PQ decryption/passphrase error from signer.sign maps cleanly to 403 and NEVER echoes the passphrase!
    const pq = await hybridKey()
    if (!pq) throw new Error('Expected native ML-DSA-44 in Node 24 test runtime')
    const carolHw = testKey('sk-ed25519')
    const carolHwPath = join(workDir, 'carol_sk_handle')
    writeFileSync(`${carolHwPath}.pub`, `${carolHw.publicKey}\n`, { mode: 0o600 })
    const carolPqPath = join(workDir, 'carol_pq_key')
    writeFileSync(`${carolPqPath}.pub`, `${pq.publicKey}\n`, { mode: 0o600 })
    const carolGitPath = join(workDir, 'carol_git_ed25519')
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', carolGitPath])
    const carolGitPub = keyLine(readFileSync(`${carolGitPath}.pub`, 'utf8'))
    const carolBase = await inception(
      [
        { publicKey: carolHw.publicKey, sign: () => '' },
        { publicKey: pq.publicKey, sign: () => '' },
        { publicKey: carolGitPub, sign: () => '' },
      ],
      [testKey('sk-ed25519')],
      [SK_ED25519, MLDSA44_ED25519],
    )
    const carolMsgFile = join(workDir, 'carol-init-msg')
    writeFileSync(carolMsgFile, carolBase.bytes)
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', carolGitPath, '-n', 'xpscapes-keylog@1', carolMsgFile])
    const carolGitSig = readFileSync(`${carolMsgFile}.sig`, 'utf8')
    const carolLog: Signed[] = [
      {
        bytes: carolBase.bytes,
        signatures: [
          carolHw.sign(carolBase.bytes, 'xpscapes-keylog@1'),
          await pq.sign(carolBase.bytes, 'xpscapes-keylog@1'),
          carolGitSig,
        ],
      },
    ]
    const secretWrongPass = 'super-secret-wrong-passphrase-98765'
    let forwardedPassphrase: string | undefined
    const carolDevice = await initVaultDevice({
      homeDir: join(workDir, 'vault-carol-badpass'),
      log: carolLog,
      displayName: 'Carol',
      primaryKeyPath: carolHwPath,
      pqKeyPath: carolPqPath,
      signer: {
        async sign({ keyPath, bytes, namespace, passphrase }) {
          if (keyPath === carolHwPath) {
            return { key: carolHw.publicKey, signature: carolHw.sign(bytes, namespace) }
          }
          forwardedPassphrase = passphrase
          throw new Error(`Failed to decrypt PQ key file with passphrase ${passphrase ?? ''}`)
        },
      },
    })
    let caughtError: unknown
    try {
      await carolDevice.publishService.publish({
        repoName: 'carol-bad-pq-pass',
        nodeUrl: node.url,
        packageBase64: tinyBase64,
        gitSignKeyPath: carolGitPath,
        pqKeyPassphrase: secretWrongPass,
      })
    } catch (error) {
      caughtError = error
    }
    expect(forwardedPassphrase).toBe(secretWrongPass)
    expect(caughtError).toBeInstanceOf(VaultHttpError)
    expect((caughtError as VaultHttpError).status).toBe(403)
    expect((caughtError as Error).message).not.toContain(secretWrongPass)

    // 4. POST /api/scapes/publish rejects non-string pqKeyPassphrase with HTTP 400.
    const appHome = join(workDir, 'vault-app-passphrase-check')
    const app = await startVaultApp({ homeDir: appHome, host: '127.0.0.1', port: 0 })
    try {
      for (const badPass of [12345, { secret: 'x' }, true, ['a']] as const) {
        const res = await fetch(`${app.url}/api/scapes/publish`, {
          method: 'POST',
          headers: {
            Origin: app.url,
            'X-XP-Token': app.csrfToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repoName: 'guardrail',
            nodeUrl: node.url,
            packageBase64: tinyBase64,
            pqKeyPassphrase: badPass,
          }),
        })
        expect(res.status).toBe(400)
      }
    } finally {
      await app.stop()
    }
  })
})
