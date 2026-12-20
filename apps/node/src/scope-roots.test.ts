import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, policyOrder, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import {
  encodeResolve,
  encodeRotation,
  joinBytes,
  ROTATION_NAMESPACE,
  type PolicyResolve,
  type PolicyRotation,
} from '@xpscapes/protocol/rotation'
import {
  ROOT_FILE_FORM,
  ROOT_FILE_LOGS,
  ROOT_HEAD_SIGNERS,
  SCOPE_ROLE,
  type RootBootstrap,
} from '@xpscapes/protocol/scope'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { readBareRepository } from '@xpscapes/protocol/tree-git'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { startNode, type RunningNode } from './app.ts'
import { resolveNodeConfig } from './lib/config.ts'
import { encodeBase64 } from './lib/http.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'
import { ReposRepo } from './modules/repos/_repo/repos-repo.ts'
import { loadPinnedRootsFromList, MAX_PINNED_ROOTS, parseRootsFileJson } from './modules/scope/_domain/roots.ts'
import { assertOutsideDataDir, RootsService } from './modules/scope/_services/roots-service.ts'

const HW_SUITE = 'sk-ssh-ed25519@openssh.com'

const toWireLog = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytes: encodeBase64(entry.bytes), signatures: entry.signatures }))

async function makeSeededPerson(seed: string) {
  const device = testKey('ed25519', `scope roots test dev ${seed}`)
  const next = testKey('sk-ed25519', `scope roots test next ${seed}`)
  const entry0 = await inception([device], [next])
  const id = await recordId('keylog1', entry0.bytes)
  return {
    id,
    device,
    entry0,
    wireEntry: {
      bytes: encodeBase64(entry0.bytes),
      signatures: entry0.signatures.toSorted(compareUtf8),
    },
  }
}

async function makeHardwarePerson(seed: string) {
  const dev = testKey('sk-ed25519', `scope roots hw dev ${seed}`)
  const rot = testKey('sk-ed25519', `scope roots hw rot ${seed}`)
  const entry0 = await inception([dev], [rot], [HW_SUITE])
  const checked = await verifyLog([entry0])
  if (checked.status !== 'valid') throw new Error(`Invalid test hardware keylog: ${checked.reason}`)
  return {
    dev,
    rot,
    person: checked.state.person,
    head: checked.state.head,
    log: [entry0] as Signed[],
  }
}

async function makeRootBootstrap(options: {
  seed: string
  project: string
  branch: string
}): Promise<{ bootstrap: RootBootstrap; chain: string; bytes: Uint8Array }> {
  const owner = await makeSeededPerson(`${options.seed}-owner`)
  const headSigner = await makeSeededPerson(`${options.seed}-head`)
  const first: PolicyContent = {
    owners: [owner.id],
    threshold: 1,
    headSigners: { owners: [headSigner.id], threshold: 1 },
  }
  const chain = await policyId(first)
  const logs = [owner, headSigner]
    .toSorted((a, b) => compareUtf8(a.id, b.id))
    .map((p) => ({ bytes: p.wireEntry.bytes, signatures: [...p.wireEntry.signatures] }))
  const bootstrap: RootBootstrap = {
    v: 1,
    project: options.project,
    branch: options.branch,
    first,
    logs,
  }
  const bytes = encodeRecord(bootstrap as never)
  return { bootstrap, chain, bytes }
}

async function signRepoCreate(options: {
  nodeOrigin: string
  name: string
  owner: { person: string; head: string; dev: TestKey }
  branch: string
  project: string
  releaseBranch: string
  policy?: OwnerPolicy
}) {
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'repo-create',
    node: options.nodeOrigin,
    issued: new Date().toISOString(),
    name: options.name,
    owner: options.owner.person,
    branch: options.branch,
    project: options.project,
    releaseBranch: options.releaseBranch,
    ...(options.policy ? { policy: options.policy } : {}),
  })
  return {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: {
      key: options.owner.dev.publicKey,
      keylog: options.owner.head,
      signature: options.owner.dev.sign(recordBytes, REPO_CREATE_NAMESPACE),
    },
  }
}

function seedBareCommit(bareDir: string, branch: string): string {
  const env = {
    ...process.env,
    GIT_DIR: bareDir,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'author@example.com',
  }
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    env,
    input: '(scape "Scoped Test" :language 2)\n',
    encoding: 'utf8',
  }).trim()
  const tree = execFileSync('git', ['mktree'], {
    env,
    input: `100644 blob ${blob}\tscape.pal\n`,
    encoding: 'utf8',
  }).trim()
  const commit = execFileSync('git', ['commit-tree', tree, '-m', 'seed'], { env, encoding: 'utf8' }).trim()
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, commit], { env })
  return commit
}

async function buildSignedRelease(options: {
  bareDir: string
  commitId: string
  project: string
  branch: string
  policy: OwnerPolicy
  signer: { person: string; head: string; dev: TestKey }
}) {
  const pkg = await pack(new Map([['scape.pal', new TextEncoder().encode('(scape "Scoped Test" :language 2)\n')]]))
  const sourceTree = (await readBareRepository(options.bareDir, options.commitId, { algorithm: 'sha1' })).tree
  const record: Release = {
    v: 1,
    kind: 'release',
    project: options.project,
    branch: options.branch,
    commit: { algorithm: 'sha1', id: options.commitId },
    sourceTree,
    manifest: pkg.id,
    previous: null,
    sequence: 0,
    policy: options.policy.id,
    signers: [{ person: options.signer.person, keylog: options.signer.head }],
  }
  const bytes = encodeRelease(record)
  const signature = options.signer.dev.sign(bytes, RELEASE_NAMESPACE)
  return {
    proof: {
      bytes: encodeBase64(bytes),
      signatures: [{ person: options.signer.person, key: options.signer.dev.publicKey, signature }],
    },
    packageBase64: encodeBase64(pkg.data),
  }
}

describe('Scoped node roots: pinned roots config, roots.json validation, and role-project guards', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-scope-roots-'))
  const cleanupNodes: RunningNode[] = []
  const savedRootsEnv = process.env.XPS_NODE_ROOTS

  afterEach(() => {
    if (savedRootsEnv === undefined) {
      delete process.env.XPS_NODE_ROOTS
    } else {
      process.env.XPS_NODE_ROOTS = savedRootsEnv
    }
  })

  afterAll(async () => {
    await Promise.all(cleanupNodes.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('loads valid roots.json with 1 and 2 roots, resolves XPS_NODE_ROOTS, and exposes read-only lookups', async () => {
    const rootA = await makeRootBootstrap({ seed: 'alpha', project: 'xpscapes', branch: 'root' })
    const rootB = await makeRootBootstrap({ seed: 'beta', project: 'community', branch: 'root' })
    const ordered = [rootA, rootB].toSorted((a, b) => (a.chain < b.chain ? -1 : 1))

    // 1 root via rootsPath
    const singleFile = join(workDir, 'roots-single.json')
    writeFileSync(singleFile, JSON.stringify({ v: 1, roots: [rootA.bootstrap] }, null, 2))
    const singleNode = await startNode({
      dataDir: join(workDir, 'node-single-data'),
      nodeKeyPath: join(workDir, 'node-single.pem'),
      rootsPath: singleFile,
      host: '127.0.0.1',
      port: 0,
    })
    cleanupNodes.push(singleNode)

    expect(singleNode.roots.hasAnyRoots()).toBe(true)
    expect(singleNode.roots.listRoots()).toHaveLength(1)
    expect(singleNode.roots.getByChain(rootA.chain)?.project).toBe('xpscapes')
    expect(singleNode.roots.getByChain(rootA.chain)?.branch).toBe('root')
    expect(singleNode.roots.getByChain(rootA.chain)?.first.id).toBe(rootA.chain)
    expect(singleNode.roots.getByChain(rootA.chain)?.logs).toHaveLength(2)
    expect(singleNode.roots.getByPlace('xpscapes', 'root')?.chain).toBe(rootA.chain)
    expect(singleNode.roots.getByPlace('xpscapes', 'other')).toBeNull()
    expect(singleNode.roots.getByChain(rootB.chain)).toBeNull()
    expect(singleNode.roots.getByBootstrapBytes(rootA.bytes)?.chain).toBe(rootA.chain)
    expect(singleNode.roots.getByBootstrapBytes(rootB.bytes)).toBeNull()

    // 2 roots via XPS_NODE_ROOTS env var
    const dualFile = join(workDir, 'roots-dual.json')
    writeFileSync(dualFile, JSON.stringify({ v: 1, roots: ordered.map((r) => r.bootstrap) }, null, 2))
    process.env.XPS_NODE_ROOTS = dualFile
    const dualNode = await startNode({
      dataDir: join(workDir, 'node-dual-data'),
      nodeKeyPath: join(workDir, 'node-dual.pem'),
      host: '127.0.0.1',
      port: 0,
    })
    cleanupNodes.push(dualNode)

    expect(dualNode.roots.hasAnyRoots()).toBe(true)
    expect(dualNode.roots.listRoots().map((r) => r.chain)).toEqual(ordered.map((r) => r.chain))
    expect(dualNode.roots.getByChain(rootA.chain)?.project).toBe('xpscapes')
    expect(dualNode.roots.getByChain(rootB.chain)?.project).toBe('community')
    expect(dualNode.roots.getByPlace('xpscapes', 'root')?.chain).toBe(rootA.chain)
    expect(dualNode.roots.getByPlace('community', 'root')?.chain).toBe(rootB.chain)
    expect(dualNode.roots.getByBootstrapBytes(rootB.bytes)?.chain).toBe(rootB.chain)

    // Same project with DIFFERENT branches is allowed (distinct root places).
    const sameProjB = await makeRootBootstrap({ seed: 'alpha-b2', project: 'xpscapes', branch: 'root-v2' })
    const sameProjOrdered = [rootA, sameProjB].toSorted((a, b) => (a.chain < b.chain ? -1 : 1))
    const loadedSameProj = await loadPinnedRootsFromList(sameProjOrdered.map((r) => r.bootstrap))
    expect(loadedSameProj).toHaveLength(2)

    // In-memory pinnedRoots works when XPS_NODE_ROOTS is unset, and empty node defaults to 0 roots.
    delete process.env.XPS_NODE_ROOTS
    const memNode = await startNode({
      dataDir: join(workDir, 'node-mem-data'),
      nodeKeyPath: join(workDir, 'node-mem.pem'),
      pinnedRoots: [rootA.bootstrap],
      host: '127.0.0.1',
      port: 0,
    })
    cleanupNodes.push(memNode)
    expect(memNode.roots.hasAnyRoots()).toBe(true)
    expect(memNode.roots.getByChain(rootA.chain)?.chain).toBe(rootA.chain)

    const emptyNode = await startNode({
      dataDir: join(workDir, 'node-empty-data'),
      nodeKeyPath: join(workDir, 'node-empty.pem'),
      host: '127.0.0.1',
      port: 0,
    })
    cleanupNodes.push(emptyNode)
    expect(emptyNode.roots.hasAnyRoots()).toBe(false)
    expect(emptyNode.roots.listRoots()).toEqual([])
  })

  it('refuses rootsPath inside dataDir, symlinked into dataDir, dangling symlinks into dataDir, or both rootsPath and pinnedRoots', async () => {
    const rootA = await makeRootBootstrap({ seed: 'guard', project: 'xpscapes', branch: 'root' })
    const dataDir = join(workDir, 'guard-data')
    mkdirSync(dataDir, { recursive: true })

    // 1. Direct file inside dataDir (and equal to dataDir)
    expect(() => assertOutsideDataDir(dataDir, dataDir, 'XPS_NODE_ROOTS')).toThrow(/must reside OUTSIDE dataDir/)
    const insidePath = join(dataDir, 'roots.json')
    writeFileSync(insidePath, JSON.stringify({ v: 1, roots: [rootA.bootstrap] }))
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-1.pem'),
        rootsPath: insidePath,
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/must reside OUTSIDE dataDir/)

    // Empty explicit pinnedRoots refuses startup (must be 1..16 or omitted).
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-empty-pinned.pem'),
        pinnedRoots: [],
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/at least 1 root/)

    // 2. Sibling path with shared prefix (`guard-data-roots.json`) IS outside `guard-data` and MUST succeed.
    const siblingPath = `${dataDir}-roots.json`
    writeFileSync(siblingPath, JSON.stringify({ v: 1, roots: [rootA.bootstrap] }))
    expect(assertOutsideDataDir(siblingPath, dataDir, 'XPS_NODE_ROOTS')).toBe(resolve(siblingPath))

    // 3. Symlink outside dataDir pointing to file inside dataDir
    const fileSymlink = join(workDir, 'outside-link-to-inside.json')
    symlinkSync(insidePath, fileSymlink)
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-2.pem'),
        rootsPath: fileSymlink,
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/must reside OUTSIDE dataDir/)

    // 4. Directory symlink outside dataDir pointing to directory inside dataDir
    const nestedDir = join(dataDir, 'nested')
    mkdirSync(nestedDir, { recursive: true })
    writeFileSync(join(nestedDir, 'roots.json'), JSON.stringify({ v: 1, roots: [rootA.bootstrap] }))
    const dirSymlink = join(workDir, 'outside-dir-link')
    symlinkSync(nestedDir, dirSymlink)
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-3.pem'),
        rootsPath: join(dirSymlink, 'roots.json'),
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/must reside OUTSIDE dataDir/)

    // 5. Dangling symlink outside dataDir pointing to non-existent file inside dataDir
    const danglingLink = join(workDir, 'outside-dangling-link.json')
    symlinkSync(join(dataDir, 'not-yet-created.json'), danglingLink)
    expect(() => assertOutsideDataDir(danglingLink, dataDir, 'XPS_NODE_ROOTS')).toThrow(/must reside OUTSIDE dataDir/)

    // 6. Symlinked dataDir pointing to real directory containing rootsPath
    const realDataDir = join(workDir, 'real-data-dir')
    mkdirSync(realDataDir, { recursive: true })
    const realInsideRoots = join(realDataDir, 'roots.json')
    writeFileSync(realInsideRoots, JSON.stringify({ v: 1, roots: [rootA.bootstrap] }))
    const symlinkedDataDir = join(workDir, 'symlinked-data-dir')
    symlinkSync(realDataDir, symlinkedDataDir)
    expect(() => assertOutsideDataDir(realInsideRoots, symlinkedDataDir, 'XPS_NODE_ROOTS')).toThrow(
      /must reside OUTSIDE dataDir/,
    )

    // 7. Both rootsPath and pinnedRoots provided (explicitly and via env)
    const exactBothMsg = 'Provide either rootsPath (XPS_NODE_ROOTS) or pinnedRoots, not both.'
    expect(() => resolveNodeConfig({ dataDir, rootsPath: siblingPath, pinnedRoots: [rootA.bootstrap] })).toThrow(
      exactBothMsg,
    )
    await expect(
      RootsService.load({ dataDir, rootsPath: siblingPath, pinnedRoots: [rootA.bootstrap] }),
    ).rejects.toThrow(exactBothMsg)
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-4.pem'),
        rootsPath: siblingPath,
        pinnedRoots: [rootA.bootstrap],
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(exactBothMsg)

    process.env.XPS_NODE_ROOTS = siblingPath
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-5.pem'),
        pinnedRoots: [rootA.bootstrap],
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(exactBothMsg)
    delete process.env.XPS_NODE_ROOTS

    // 8. Missing file & malformed JSON refuse startup
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-6.pem'),
        rootsPath: join(workDir, 'missing-roots.json'),
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/Failed to read XPS_NODE_ROOTS/)

    const badJsonPath = join(workDir, 'bad-json-roots.json')
    writeFileSync(badJsonPath, '{not valid json')
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(workDir, 'guard-7.pem'),
        rootsPath: badJsonPath,
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/Invalid JSON in XPS_NODE_ROOTS/)
  })

  it('refuses invalid roots.json envelopes, count limits, unsorted/duplicate chains, duplicate places, and propagates exact F2/F10/F11/F12 messages', async () => {
    const rootA = await makeRootBootstrap({ seed: 'val-a', project: 'xpscapes', branch: 'root' })
    const rootB = await makeRootBootstrap({ seed: 'val-b', project: 'other', branch: 'root' })
    const [firstRoot, secondRoot] = rootA.chain < rootB.chain ? [rootA, rootB] : [rootB, rootA]

    // Envelope errors: non-object, missing keys, extra keys, wrong v, non-array roots
    await expect(parseRootsFileJson(null)).rejects.toThrow(/exact fields "v" and "roots"/)
    await expect(parseRootsFileJson([])).rejects.toThrow(/exact fields "v" and "roots"/)
    await expect(parseRootsFileJson({ v: 1 })).rejects.toThrow(/exact fields "v" and "roots"/)
    await expect(parseRootsFileJson({ roots: [rootA.bootstrap] })).rejects.toThrow(/exact fields "v" and "roots"/)
    await expect(parseRootsFileJson({ v: 1, roots: [rootA.bootstrap], extra: true })).rejects.toThrow(
      /exact fields "v" and "roots"/,
    )
    await expect(parseRootsFileJson({ v: 2, roots: [rootA.bootstrap] })).rejects.toThrow(/field "v" must be 1/)
    await expect(parseRootsFileJson({ v: '1', roots: [rootA.bootstrap] })).rejects.toThrow(/field "v" must be 1/)
    await expect(parseRootsFileJson({ v: 1, roots: {} })).rejects.toThrow(/field "roots" must be an array/)

    // Count bounds: 0 roots and 17 roots
    await expect(parseRootsFileJson({ v: 1, roots: [] })).rejects.toThrow(/at least 1 root/)
    await expect(loadPinnedRootsFromList([])).rejects.toThrow(/at least 1 root/)
    const seventeen = Array.from({ length: MAX_PINNED_ROOTS + 1 }, () => rootA.bootstrap)
    await expect(parseRootsFileJson({ v: 1, roots: seventeen })).rejects.toThrow(/at most 16 roots/)
    await expect(loadPinnedRootsFromList(seventeen)).rejects.toThrow(/at most 16 roots/)

    // Unsorted chain order & duplicate chain
    await expect(parseRootsFileJson({ v: 1, roots: [secondRoot.bootstrap, firstRoot.bootstrap] })).rejects.toThrow(
      /strictly ascending chain order/,
    )
    await expect(parseRootsFileJson({ v: 1, roots: [firstRoot.bootstrap, firstRoot.bootstrap] })).rejects.toThrow(
      /Duplicate pinned root chain/,
    )

    // Duplicate (project, branch) root place even with strictly ascending distinct chains
    const dupPlace = await makeRootBootstrap({ seed: 'val-dup-place', project: 'xpscapes', branch: 'root' })
    const dupOrdered = [rootA, dupPlace].toSorted((a, b) => (a.chain < b.chain ? -1 : 1))
    await expect(parseRootsFileJson({ v: 1, roots: dupOrdered.map((r) => r.bootstrap) })).rejects.toThrow(
      /Duplicate pinned root place \(xpscapes, root\)/,
    )

    // Exact F10 (ROOT_FILE_FORM): extra key on bootstrap, non-object item, or versioned first policy
    await expect(parseRootsFileJson({ v: 1, roots: ['not-an-object'] })).rejects.toThrow(ROOT_FILE_FORM)
    await expect(parseRootsFileJson({ v: 1, roots: [{ ...rootA.bootstrap, chain: rootA.chain }] })).rejects.toThrow(
      ROOT_FILE_FORM,
    )
    await expect(
      parseRootsFileJson({
        v: 1,
        roots: [{ ...rootA.bootstrap, first: { ...rootA.bootstrap.first, version: 2, chain: rootA.chain } }],
      }),
    ).rejects.toThrow(ROOT_FILE_FORM)

    // Exact F2 (SCOPE_ROLE): root project has a role prefix
    await expect(
      parseRootsFileJson({ v: 1, roots: [{ ...rootA.bootstrap, project: 'software:xpscapes-cli' }] }),
    ).rejects.toThrow(SCOPE_ROLE)
    await expect(
      parseRootsFileJson({ v: 1, roots: [{ ...rootA.bootstrap, project: 'registry:xpscapes' }] }),
    ).rejects.toThrow(SCOPE_ROLE)

    // Exact F11 (ROOT_HEAD_SIGNERS): first policy omits headSigners
    const { headSigners: _omitted, ...firstNoHead } = rootA.bootstrap.first
    await expect(parseRootsFileJson({ v: 1, roots: [{ ...rootA.bootstrap, first: firstNoHead }] })).rejects.toThrow(
      ROOT_HEAD_SIGNERS,
    )

    // Exact F12 (ROOT_FILE_LOGS): missing log, swapped logs, and unsorted signatures on a 2-device inception entry
    await expect(
      parseRootsFileJson({ v: 1, roots: [{ ...rootA.bootstrap, logs: [rootA.bootstrap.logs[0]!] }] }),
    ).rejects.toThrow(ROOT_FILE_LOGS)
    await expect(
      parseRootsFileJson({ v: 1, roots: [{ ...rootA.bootstrap, logs: [...rootA.bootstrap.logs].toReversed() }] }),
    ).rejects.toThrow(ROOT_FILE_LOGS)

    // Multi-device inception with reversed signatures proves canonical encodeRecord (not sorting encodeBootstrap) is used.
    const dev1 = testKey('ed25519', 'roots-2dev-1')
    const dev2 = testKey('ed25519', 'roots-2dev-2')
    const twoDevEntry = await inception([dev1, dev2], [testKey('sk-ed25519', 'roots-2dev-next')])
    const twoDevId = await recordId('keylog1', twoDevEntry.bytes)
    const headP = await makeSeededPerson('roots-2dev-head')
    const sigsAsc = twoDevEntry.signatures.toSorted(compareUtf8)
    const sigsDesc = sigsAsc.toReversed()
    const twoDevFirst: PolicyContent = {
      owners: [twoDevId],
      threshold: 1,
      headSigners: { owners: [headP.id], threshold: 1 },
    }
    const buildTwoDevLogs = (sigs: string[]) =>
      [
        { id: twoDevId, bytes: encodeBase64(twoDevEntry.bytes), signatures: sigs },
        { id: headP.id, bytes: headP.wireEntry.bytes, signatures: [...headP.wireEntry.signatures] },
      ]
        .toSorted((a, b) => compareUtf8(a.id, b.id))
        .map(({ bytes, signatures }) => ({ bytes, signatures }))

    const validTwoDev: RootBootstrap = {
      v: 1,
      project: 'xpscapes',
      branch: 'root',
      first: twoDevFirst,
      logs: buildTwoDevLogs(sigsAsc),
    }
    expect(await parseRootsFileJson({ v: 1, roots: [validTwoDev] })).toHaveLength(1)

    const reversedTwoDev: RootBootstrap = {
      ...validTwoDev,
      logs: buildTwoDevLogs(sigsDesc),
    }
    await expect(parseRootsFileJson({ v: 1, roots: [reversedTwoDev] })).rejects.toThrow(ROOT_FILE_LOGS)

    // Startup also refuses a bad roots.json file with the exact protocol message.
    const badBootPath = join(workDir, 'bad-bootstrap-roots.json')
    writeFileSync(badBootPath, JSON.stringify({ v: 1, roots: [{ ...rootA.bootstrap, first: firstNoHead }] }))
    await expect(
      startNode({
        dataDir: join(workDir, 'bad-boot-data'),
        nodeKeyPath: join(workDir, 'bad-boot.pem'),
        rootsPath: badBootPath,
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(ROOT_HEAD_SIGNERS)
  })

  it('refuses role projects on POST /api/v1/repos/:name/owners (409 Use /api/v1/scope.) and unpinned role releases on POST /api/v1/repos/:name/releases (422)', async () => {
    const dataDir = join(workDir, 'guards-node-data')
    const keyPath = join(workDir, 'guards-node.pem')
    const node = await startNode({
      dataDir,
      nodeKeyPath: keyPath,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    cleanupNodes.push(node)

    const alice = await makeHardwarePerson('alice')
    const bob = await makeHardwarePerson('bob')
    for (const actor of [alice, bob]) {
      const res = await fetch(`${node.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWireLog(actor.log) }),
      })
      expect(res.status).toBe(201)
    }

    const firstContent: PolicyContent = { owners: policyOrder([alice.person]), threshold: 1 }
    const firstPolicy: OwnerPolicy = { id: await policyId(firstContent), ...firstContent }

    // Create one plain repo normally.
    const plainCreate = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: node.origin,
          name: 'plain-scape',
          owner: alice,
          branch: 'main',
          project: 'project1:plain-scape',
          releaseBranch: 'main',
          policy: firstPolicy,
        }),
      ),
    })
    expect(plainCreate.status).toBe(201)

    // Role projects must omit policy on repo-create (400 if supplied) and fail with 422 when no root is pinned.
    const reposRepo = new ReposRepo(dataDir)
    for (const spec of [
      { name: 'xpscapes-cli', project: 'software:xpscapes-cli' },
      { name: 'xpscapes-reg', project: 'registry:xpscapes' },
    ]) {
      const withPolicyRes = await fetch(`${node.url}/api/v1/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          await signRepoCreate({
            nodeOrigin: node.origin,
            name: spec.name,
            owner: alice,
            branch: 'main',
            project: spec.project,
            releaseBranch: 'main',
            policy: firstPolicy,
          }),
        ),
      })
      expect(withPolicyRes.status, `with policy ${spec.project}`).toBe(400)

      const unpinnedProof = await signRepoCreate({
        nodeOrigin: node.origin,
        name: spec.name,
        owner: alice,
        branch: 'main',
        project: spec.project,
        releaseBranch: 'main',
      })
      const unpinnedRes = await fetch(`${node.url}/api/v1/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(unpinnedProof),
      })
      expect(unpinnedRes.status, `unpinned create ${spec.project}`).toBe(422)
      const unpinnedJson = (await unpinnedRes.json()) as { error: string }
      expect(unpinnedJson.error).toBe(`This node pins no root for ${spec.project}.`)

      // Seed an existing role repo on disk (simulating a node restarted without roots.json)
      // to verify /owners (409), /releases (422), and /uploads (422) refusal behavior.
      const bareDir = join(dataDir, 'git', `${spec.name}.git`)
      mkdirSync(bareDir, { recursive: true })
      execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' })
      reposRepo.save({
        name: spec.name,
        repoFile: `${spec.name}.git`,
        owner: alice.person,
        branch: 'main',
        project: spec.project,
        releaseBranch: 'main',
        root: { project: 'xpscapes', branch: 'root', chain: firstPolicy.id },
        createdAt: new Date().toISOString(),
        creationProof: unpinnedProof,
      })
    }

    // Helper to build a structurally valid policy-rotate and policy-resolve for any project
    async function makeRoleOwnersPayloads(project: string) {
      const nextContent: PolicyContent = {
        owners: policyOrder([alice.person, bob.person]),
        threshold: 1,
        version: 2,
        chain: firstPolicy.id,
      }
      const rotBase: PolicyRotation = {
        v: 1,
        kind: 'policy-rotate',
        project,
        branch: 'main',
        effectiveAfter: null,
        from: 0,
        chain: firstPolicy.id,
        version: 2,
        previousRotation: null,
        previousPolicy: firstPolicy.id,
        next: nextContent,
        joins: [],
        carryDelegations: [],
      }
      const jBytes = joinBytes(rotBase)
      const rotFull: PolicyRotation = {
        ...rotBase,
        joins: [
          {
            person: bob.person,
            keylog: bob.head,
            key: bob.dev.publicKey,
            signature: bob.dev.sign(jBytes, ROTATION_NAMESPACE),
          },
        ],
      }
      const rotBytes = encodeRotation(rotFull)
      const resolveRecord: PolicyResolve = {
        v: 1,
        kind: 'policy-resolve',
        project,
        branch: 'main',
        chain: firstPolicy.id,
        version: 2,
        previousPolicy: firstPolicy.id,
        keep: null,
        drop: ['stmt1:' + 'a'.repeat(64)],
      }
      const resolveBytes = encodeResolve(resolveRecord)
      return { rotBytes, resolveBytes }
    }

    // POST /api/v1/repos/:name/owners must refuse both policy-rotate and policy-resolve
    // for software:xpscapes-cli and registry:xpscapes with HTTP 409 and exact message 'Use /api/v1/scope.'.
    for (const [repoName, project] of [
      ['xpscapes-cli', 'software:xpscapes-cli'],
      ['xpscapes-reg', 'registry:xpscapes'],
      ['plain-scape', 'software:xpscapes-cli'],
      ['plain-scape', 'registry:xpscapes'],
    ] as const) {
      const { rotBytes, resolveBytes } = await makeRoleOwnersPayloads(project)
      for (const recBytes of [rotBytes, resolveBytes]) {
        const res = await fetch(`${node.url}/api/v1/repos/${repoName}/owners`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ record: encodeBase64(recBytes), logs: [] }),
        })
        expect(res.status, `${repoName} / ${project}`).toBe(409)
        const json = (await res.json()) as { error: string }
        expect(json.error).toBe('Use /api/v1/scope.')
      }
    }

    // Invalid role-prefix name (`readerOf === 'bad'`, e.g. software:Cli) must never pass to the plain owners reader.
    const badPrefixPayloads = await makeRoleOwnersPayloads('software:Cli')
    const badPrefixRes = await fetch(`${node.url}/api/v1/repos/plain-scape/owners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: encodeBase64(badPrefixPayloads.rotBytes), logs: [] }),
    })
    expect(badPrefixRes.status).toBe(400)

    // POST /api/v1/repos/:name/releases for a role project on a node with no pinned roots
    // must refuse with HTTP 422 and exact message `This node pins no root for ${project}.`
    for (const [repoName, project] of [
      ['xpscapes-cli', 'software:xpscapes-cli'],
      ['xpscapes-reg', 'registry:xpscapes'],
    ] as const) {
      const bareDir = join(dataDir, 'git', `${repoName}.git`)
      const commitId = seedBareCommit(bareDir, 'main')
      const payload = await buildSignedRelease({
        bareDir,
        commitId,
        project,
        branch: 'main',
        policy: firstPolicy,
        signer: alice,
      })

      const pubRes = await fetch(`${node.url}/api/v1/repos/${repoName}/releases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      expect(pubRes.status, `releases ${project}`).toBe(422)
      const pubJson = (await pubRes.json()) as { error: string }
      expect(pubJson.error).toBe(`This node pins no root for ${project}.`)

      // Upload ticket endpoint also refuses unpinned role projects with the same 422 message.
      const uploadRes = await fetch(`${node.url}/api/v1/repos/${repoName}/uploads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proof: payload.proof }),
      })
      expect(uploadRes.status, `uploads ${project}`).toBe(422)
      const uploadJson = (await uploadRes.json()) as { error: string }
      expect(uploadJson.error).toBe(`This node pins no root for ${project}.`)
    }

    // Plain project release on the same unpinned node still succeeds cleanly (201).
    const plainBare = join(dataDir, 'git', 'plain-scape.git')
    const plainCommit = seedBareCommit(plainBare, 'main')
    const plainPayload = await buildSignedRelease({
      bareDir: plainBare,
      commitId: plainCommit,
      project: 'project1:plain-scape',
      branch: 'main',
      policy: firstPolicy,
      signer: alice,
    })
    const plainRes = await fetch(`${node.url}/api/v1/repos/plain-scape/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(plainPayload),
    })
    expect(plainRes.status).toBe(201)
  })
})
