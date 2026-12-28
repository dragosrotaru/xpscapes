import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { decodeRecord, encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { type Step } from '@xpscapes/protocol/rotation'
import { loadBootstrapHex, type HeadFile, type RootBootstrap, type RootRef } from '@xpscapes/protocol/scope'
import {
  anchorAll,
  bootstrap,
  DAY,
  day,
  DAY0,
  firstStep,
  grant,
  head,
  headScope,
  Person,
  person,
  policy,
  rootPolicy,
  rootRef,
} from '@xpscapes/protocol/scope/testing'
import { readSoftwareFile } from '@xpscapes/protocol/software'
import { readBareRepository } from '@xpscapes/protocol/tree-git'
import { pack } from '@xpscapes/scape-core/package'
import { openRelease, openScoped, readEvidence, trustFromRoot } from '@xpscapes/scape-core/proof'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  buildNodeRegistryStatement,
  buildRootsFile,
  buildSoftwareStatement,
  probeLiveNode,
} from '../deploy/prepare-statements.mjs'
import { mirror } from '../service.mjs'
import { startNode, type RunningNode } from './app.ts'
import { decodeBase64Strict, encodeBase64 } from './lib/http.ts'
import { NODE_OPERATOR_NAMESPACE } from './modules/operator/_domain/node-identity.ts'
import { checkScopedRegistryAtUse, verifyScopedNodeRegistryRelease } from './modules/registry/_domain/registry.ts'
import { candidatesFromRegistry, LayeredCasResolver } from './modules/registry/_services/resolver.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'

vi.setConfig({ testTimeout: 30_000 })

const SOFTWARE_PROJECT = 'software:xpscapes-cli'
const REGISTRY_PROJECT = 'registry:xpscapes'
const SCAPE_PROJECT = 'project1:first-light'
const MAIN = 'main'

const toWireLog = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytes: encodeBase64(entry.bytes), signatures: [...entry.signatures] }))

const toWireHead = (file: HeadFile) => ({
  bytes: encodeBase64(file.bytes),
  signatures: file.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
})

const bootRecord = (bytes: Uint8Array): RootBootstrap => decodeRecord(bytes) as unknown as RootBootstrap

function scopeUrl(nodeUrl: string, root: RootRef, project: string, branch: string): string {
  const qs = new URLSearchParams({
    rootProject: root.project,
    rootBranch: root.branch,
    chain: root.chain,
    project,
    branch,
  })
  return `${nodeUrl}/api/v1/scope?${qs.toString()}`
}

async function registerPerson(nodeUrl: string, actor: Person) {
  const res = await fetch(`${nodeUrl}/api/v1/identities`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ log: toWireLog(actor.log) }),
  })
  expect([200, 201]).toContain(res.status)
}

async function postOperatorStatement(node: RunningNode, owner: Person, region: string, now: Date) {
  const dev = owner.devices[0]!
  const headId = await owner.head()
  const recBytes = encodeRecord({
    v: 1,
    kind: 'node-operator',
    sequence: 0,
    previous: null,
    nodeKey: node.nodeKey,
    originHint: node.origin,
    operator: owner.id,
    roles: ['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'],
    region,
    since: now.toISOString(),
    expires: new Date(now.getTime() + 150 * DAY).toISOString(),
  })
  const res = await fetch(`${node.url}/api/v1/operator`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recordBytesBase64: encodeBase64(recBytes),
      signer: {
        key: dev.publicKey,
        keylog: headId,
        signature: await dev.sign(recBytes, NODE_OPERATOR_NAMESPACE),
      },
    }),
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string }
}

async function createRepo(options: {
  node: RunningNode
  owner: Person
  name: string
  project: string
  releaseBranch: string
  policy?: OwnerPolicy
}) {
  const dev = options.owner.devices[0]!
  const headId = await options.owner.head()
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'repo-create',
    node: options.node.origin,
    issued: new Date().toISOString(),
    name: options.name,
    owner: options.owner.id,
    branch: MAIN,
    project: options.project,
    releaseBranch: options.releaseBranch,
    ...(options.policy ? { policy: options.policy } : {}),
  })
  const res = await fetch(`${options.node.url}/api/v1/repos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recordBytesBase64: encodeBase64(recordBytes),
      signer: {
        key: dev.publicKey,
        keylog: headId,
        signature: await dev.sign(recordBytes, REPO_CREATE_NAMESPACE),
      },
    }),
  })
  expect(res.status).toBe(201)
}

function seedBareCommit(
  bareDir: string,
  mirrorDir: string,
  files: ReadonlyMap<string, string>,
  message: string,
): string {
  const env = {
    ...process.env,
    GIT_DIR: bareDir,
    GIT_AUTHOR_NAME: 'Ceremony Owner',
    GIT_AUTHOR_EMAIL: 'owner@example.invalid',
    GIT_COMMITTER_NAME: 'Ceremony Owner',
    GIT_COMMITTER_EMAIL: 'owner@example.invalid',
  }
  const treeLines: string[] = []
  const topFiles: Array<[string, string]> = []
  const subDirs = new Map<string, Array<[string, string]>>()

  for (const [path, content] of files) {
    const slash = path.indexOf('/')
    if (slash < 0) {
      topFiles.push([path, content])
    } else {
      const dir = path.slice(0, slash)
      const rest = path.slice(slash + 1)
      const list = subDirs.get(dir) ?? []
      list.push([rest, content])
      subDirs.set(dir, list)
    }
  }

  for (const [name, content] of topFiles) {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { env, input: content, encoding: 'utf8' }).trim()
    treeLines.push(`100644 blob ${blob}\t${name}`)
  }
  for (const [dir, entries] of subDirs) {
    const subLines = entries.map(([name, content]) => {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        env,
        input: content,
        encoding: 'utf8',
      }).trim()
      return `100644 blob ${blob}\t${name}`
    })
    const subTree = execFileSync('git', ['mktree'], {
      env,
      input: `${subLines.join('\n')}\n`,
      encoding: 'utf8',
    }).trim()
    treeLines.push(`040000 tree ${subTree}\t${dir}`)
  }

  const rootTree = execFileSync('git', ['mktree'], {
    env,
    input: `${treeLines.join('\n')}\n`,
    encoding: 'utf8',
  }).trim()
  const commit = execFileSync('git', ['commit-tree', rootTree, '-m', message], { env, encoding: 'utf8' }).trim()
  execFileSync('git', ['update-ref', `refs/heads/${MAIN}`, commit], { env })
  mirror(bareDir, mirrorDir)
  return commit
}

async function buildSignedRelease(options: {
  bareDir: string
  commitId: string
  project: string
  branch: string
  sequence: number
  step: Step
  signer: Person
  files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
}) {
  const pkg = await pack(options.files)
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
    sequence: options.sequence,
    policy: options.step.policy.id,
    signers: [{ person: options.signer.id, keylog: await options.signer.head() }],
  }
  const bytes = encodeRelease(record)
  const id = await recordId('stmt1', bytes)
  const dev = options.signer.devices[0]!
  const signatures = [
    {
      person: options.signer.id,
      key: dev.publicKey,
      signature: await dev.sign(bytes, RELEASE_NAMESPACE),
    },
  ]
  return {
    id,
    bytes,
    pkg,
    signatures,
    payload: {
      proof: { bytes: encodeBase64(bytes), signatures },
      packageBase64: encodeBase64(pkg.data),
    },
  }
}

/** Deterministic CLI archive bytes (zeroed gzip mtime + UNIX OS byte) for the reproducible tarball drill. */
function makeDeterministicCliTarball(version: string): Uint8Array {
  const payload = Buffer.from(JSON.stringify({ name: 'xpscapes-cli', version, bin: { xpscapes: './bin.mjs' } }), 'utf8')
  const zipped = new Uint8Array(gzipSync(payload, { level: 9 }))
  zipped[4] = 0
  zipped[5] = 0
  zipped[6] = 0
  zipped[7] = 0
  zipped[9] = 3
  return zipped
}

describe('TASK-1059 Wave 3B-2 End-to-End 2-Node Live Failover & Offline CLI Verification Drill', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-seed-failover-'))
  const cleanup: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanup.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('proves full Root Ceremony -> 2-node replication -> Node 1 shutdown -> clean offline verification from Node 2 alone, plus negative security cases', async () => {
    // 1. Create Owner identity (FIDO2 hardware key) + separate Head Signer identity (keylog1:)
    const owner = await person('ceremony-owner', 'sk-ed25519')
    const headSigner = await person('ceremony-head-signer', 'ed25519')
    expect(owner.id).not.toBe(headSigner.id)

    // 2. Full xpscapes / root Root Ceremony -> canonical roots.json written strictly outside /data
    const rootFirst = await rootPolicy([owner], 1, [headSigner], 1)
    const rootAnchor = rootRef(rootFirst, 'xpscapes', 'root')
    const boot = await bootstrap(rootFirst, [owner, headSigner], 'xpscapes', 'root')
    const bootHex = Buffer.from(boot.bytes).toString('hex')
    const rootsDoc = await buildRootsFile(bootRecord(boot.bytes))

    const node1RootsPath = join(workDir, 'etc-node1-roots.json')
    const node2RootsPath = join(workDir, 'etc-node2-roots.json')
    writeFileSync(node1RootsPath, `${JSON.stringify(rootsDoc, null, 2)}\n`, { mode: 0o444 })
    writeFileSync(node2RootsPath, `${JSON.stringify(rootsDoc, null, 2)}\n`, { mode: 0o444 })

    // Negative security case: Node MUST refuse to boot if roots.json lives inside /data or symlinks into /data!
    const badDataDir = join(workDir, 'bad-roots-inside-data')
    mkdirSync(badDataDir, { recursive: true })
    const badInsideRoots = join(badDataDir, 'roots.json')
    writeFileSync(badInsideRoots, JSON.stringify(rootsDoc))
    await expect(
      startNode({
        dataDir: badDataDir,
        nodeKeyPath: join(workDir, 'bad-roots-node.pem'),
        rootsPath: badInsideRoots,
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/must reside OUTSIDE dataDir/)

    const badSymlinkRoots = join(workDir, 'symlink-to-inside-roots.json')
    symlinkSync(badInsideRoots, badSymlinkRoots)
    await expect(
      startNode({
        dataDir: badDataDir,
        nodeKeyPath: join(workDir, 'bad-roots-node2.pem'),
        rootsPath: badSymlinkRoots,
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/must reside OUTSIDE dataDir/)

    // 3. Issue & owner-anchor scope-grant records for software:xpscapes-cli & registry:xpscapes + fresh scope-head
    const delegatePolicy = await policy([owner], 1)
    const delegateStep = firstStep(delegatePolicy)
    const grantCli = await grant({
      root: rootAnchor,
      previous: null,
      delegate: delegatePolicy,
      expires: day(350),
      project: SOFTWARE_PROJECT,
      branch: MAIN,
    })
    const grantRegistry = await grant({
      root: rootAnchor,
      previous: null,
      delegate: delegatePolicy,
      expires: day(350),
      project: REGISTRY_PROJECT,
      branch: MAIN,
    })
    await anchorAll(owner, [grantCli, grantRegistry])

    const headExpiresDay = 30
    const liveHead = await head({
      root: rootAnchor,
      scopes: [headScope(grantCli), headScope(grantRegistry)],
      expires: day(headExpiresDay),
      by: [headSigner],
    })

    // 4. Spin up Node 1 (Homelab role) and Node 2 (GCP role) with external roots.json, separate /data & /keys
    const drillNow = new Date(DAY0 + 10 * DAY)
    const node1 = await startNode({
      dataDir: join(workDir, 'homelab-data'),
      nodeKeyPath: join(workDir, 'homelab-keys', 'node-key.pem'),
      rootsPath: node1RootsPath,
      pinnedOperator: owner.id,
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => drillNow,
    })
    const node2 = await startNode({
      dataDir: join(workDir, 'gcp-data'),
      nodeKeyPath: join(workDir, 'gcp-keys', 'node-key.pem'),
      rootsPath: node2RootsPath,
      pinnedOperator: owner.id,
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => drillNow,
    })
    cleanup.push(node1, node2)

    // Register owner identity & publish hardware-signed xpscapes-node-operator@1 statements on BOTH seed nodes
    const realNow = new Date()
    await registerPerson(node1.url, owner)
    await registerPerson(node2.url, owner)
    await postOperatorStatement(node1, owner, 'eu-homelab', realNow)
    await postOperatorStatement(node2, owner, 'europe-west4', realNow)

    // Live-probe both nodes (health + Ed25519 challenge + operator statement)
    const probedNode1 = await probeLiveNode(node1.url)
    const probedNode2 = await probeLiveNode(node2.url)
    expect(probedNode1.nodeKey).toBe(node1.nodeKey)
    expect(probedNode2.nodeKey).toBe(node2.nodeKey)

    // 5. Publish scope grants + fresh head to Node 1
    for (const rec of [grantCli, grantRegistry]) {
      const res = await fetch(`${node1.url}/api/v1/scope`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ record: encodeBase64(rec.bytes), logs: [toWireLog(owner.log)] }),
      })
      expect(res.status).toBe(201)
    }
    const headRes = await fetch(`${node1.url}/api/v1/scope/heads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        head: toWireHead(liveHead.file),
        records: [],
        logs: [toWireLog(headSigner.log)],
      }),
    })
    expect(headRes.status).toBe(200)

    // Create the 3 repositories on Node 1: software:xpscapes-cli, registry:xpscapes, and plain first-light Scape
    await createRepo({
      node: node1,
      owner,
      name: 'xpscapes-cli',
      project: SOFTWARE_PROJECT,
      releaseBranch: MAIN,
    })
    await createRepo({
      node: node1,
      owner,
      name: 'xpscapes-registry',
      project: REGISTRY_PROJECT,
      releaseBranch: MAIN,
    })
    await createRepo({
      node: node1,
      owner,
      name: 'first-light',
      project: SCAPE_PROJECT,
      releaseBranch: MAIN,
      policy: delegatePolicy,
    })

    const enc = new TextEncoder()

    // 5a. Reproducible CLI tarball + statements/software.json + signed software:xpscapes-cli release
    const cliTarballPath = join(workDir, 'xpscapes-cli-0.3.0.tgz')
    const cliTarballBytes = makeDeterministicCliTarball('0.3.0')
    writeFileSync(cliTarballPath, cliTarballBytes)
    const softwareDoc = buildSoftwareStatement({
      artifactPath: cliTarballPath,
      version: '0.3.0',
      sequence: 0,
      issued: drillNow.toISOString(),
      now: drillNow,
    })
    const softwareJson = `${JSON.stringify(softwareDoc, null, 2)}\n`
    const cliBare = join(node1.dataDir, 'git', 'xpscapes-cli.git')
    const cliMirror = join(node1.dataDir, 'mirrors', 'xpscapes-cli.git')
    const cliPal = '(scape "XP Scapes CLI 0.3.0" :language 2)\n'
    const cliCommit = seedBareCommit(
      cliBare,
      cliMirror,
      new Map([
        ['scape.pal', cliPal],
        ['statements/software.json', softwareJson],
      ]),
      'Release xpscapes-cli 0.3.0',
    )
    const cliRelease = await buildSignedRelease({
      bareDir: cliBare,
      commitId: cliCommit,
      project: SOFTWARE_PROJECT,
      branch: MAIN,
      sequence: 0,
      step: delegateStep,
      signer: owner,
      files: new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode(cliPal) as Uint8Array<ArrayBuffer>],
        ['statements/software.json', enc.encode(softwareJson) as Uint8Array<ArrayBuffer>],
      ]),
    })
    const cliPubRes = await fetch(`${node1.url}/api/v1/repos/xpscapes-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cliRelease.payload),
    })
    expect(cliPubRes.status).toBe(201)
    const cliPub = (await cliPubRes.json()) as { releaseHex: string }

    // 5b. Signed Node Registry (statements/nodes.json) naming BOTH Node 1 (Homelab) and Node 2 (GCP)
    const registryDoc = buildNodeRegistryStatement({
      nodes: [
        {
          ...probedNode1,
          since: drillNow.toISOString(),
          expires: new Date(drillNow.getTime() + 120 * DAY).toISOString(),
        },
        {
          ...probedNode2,
          since: drillNow.toISOString(),
          expires: new Date(drillNow.getTime() + 120 * DAY).toISOString(),
        },
      ],
      sequence: 0,
      issued: drillNow.toISOString(),
      ttlDays: 120,
      now: drillNow,
      allowPlainHttp: true,
    })
    const registryJson = `${JSON.stringify(registryDoc, null, 2)}\n`
    const regBare = join(node1.dataDir, 'git', 'xpscapes-registry.git')
    const regMirror = join(node1.dataDir, 'mirrors', 'xpscapes-registry.git')
    const regPal = '(scape "XP Scapes Node Registry" :language 2)\n'
    const regCommit = seedBareCommit(
      regBare,
      regMirror,
      new Map([
        ['scape.pal', regPal],
        ['statements/nodes.json', registryJson],
      ]),
      'Publish initial two-node registry',
    )
    const regRelease = await buildSignedRelease({
      bareDir: regBare,
      commitId: regCommit,
      project: REGISTRY_PROJECT,
      branch: MAIN,
      sequence: 0,
      step: delegateStep,
      signer: owner,
      files: new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode(regPal) as Uint8Array<ArrayBuffer>],
        ['statements/nodes.json', enc.encode(registryJson) as Uint8Array<ArrayBuffer>],
      ]),
    })
    const regPubRes = await fetch(`${node1.url}/api/v1/repos/xpscapes-registry/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(regRelease.payload),
    })
    expect(regPubRes.status).toBe(201)
    const regPub = (await regPubRes.json()) as { releaseHex: string }

    // 5c. Signed Scape release (first-light style with expression closure)
    const scapeBare = join(node1.dataDir, 'git', 'first-light.git')
    const scapeMirror = join(node1.dataDir, 'mirrors', 'first-light.git')
    const scapePal = '(scape "First Light" :language 2)\n'
    const glowPal = '0.88\n'
    const scapeCommit = seedBareCommit(
      scapeBare,
      scapeMirror,
      new Map([
        ['scape.pal', scapePal],
        ['content/glow.pal', glowPal],
      ]),
      'Publish First Light',
    )
    const scapeRelease = await buildSignedRelease({
      bareDir: scapeBare,
      commitId: scapeCommit,
      project: SCAPE_PROJECT,
      branch: MAIN,
      sequence: 0,
      step: delegateStep,
      signer: owner,
      files: new Map<string, Uint8Array<ArrayBuffer>>([
        ['scape.pal', enc.encode(scapePal) as Uint8Array<ArrayBuffer>],
        ['content/glow.pal', enc.encode(glowPal) as Uint8Array<ArrayBuffer>],
      ]),
    })
    const scapePubRes = await fetch(`${node1.url}/api/v1/repos/first-light/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(scapeRelease.payload),
    })
    expect(scapePubRes.status).toBe(201)
    const scapePub = (await scapePubRes.json()) as { releaseHex: string }

    const node1Exprs = (await (await fetch(`${node1.url}/api/v1/expressions?summary=1`)).json()) as {
      expressions: Array<{ id: string; sources: Array<{ entry: string; repo: string }> }>
    }
    const glowExprId = node1Exprs.expressions.find((e) =>
      e.sources.some((s) => s.repo === 'first-light' && s.entry === 'glow'),
    )!.id
    expect(glowExprId).toMatch(/^closure2:[0-9a-f]{64}$/)

    // 6. Replicate/mirror ALL repos, scope records, heads, and releases from Node 1 -> Node 2
    const syncReport = await node2.syncAllFromPeer(node1.url)
    expect(syncReport.errors).toEqual([])
    expect(syncReport.results.map((r) => r.repo).toSorted()).toEqual([
      'first-light',
      'xpscapes-cli',
      'xpscapes-registry',
    ])

    // 7. Take Node 1 COMPLETELY OFFLINE and confirm it is unreachable!
    await node1.stop()
    await expect(fetch(`${node1.url}/api/v1/health`)).rejects.toThrow()

    // 8. CLEAN OFFLINE READER knowing ONLY pinned RootBootstrap (`bootHex`) recovers everything from Node 2 alone!
    const loadedPin = await loadBootstrapHex(bootHex)
    const pinRef: RootRef = {
      project: loadedPin.pin.project,
      branch: loadedPin.pin.branch,
      chain: loadedPin.pin.first.id,
    }

    // 8a. Verify signed `software:xpscapes-cli` release + exact tarball SHA-256 against pinned root + fresh scope-head
    const node2CliEvText = await (await fetch(scopeUrl(node2.url, pinRef, SOFTWARE_PROJECT, MAIN))).text()
    const node2CliProofText = await (
      await fetch(`${node2.url}/api/v1/repos/xpscapes-cli/proofs/${cliPub.releaseHex}.proof.json`)
    ).text()
    const node2CliScape = new Uint8Array(
      await (await fetch(`${node2.url}/api/v1/repos/xpscapes-cli/scapes/${cliPub.releaseHex}.scape`)).arrayBuffer(),
    )
    const cleanCliTrust = await trustFromRoot(bootHex, SOFTWARE_PROJECT, MAIN)
    const verifiedCli = await openScoped(node2CliScape, node2CliProofText, cleanCliTrust, {
      now: drillNow,
      bootstrap: bootHex,
      evidence: node2CliEvText,
    })
    expect(verifiedCli.check.status).toBe('verified')
    expect(verifiedCli.opened?.release.manifest).toBe(cliRelease.pkg.id)

    const verifiedSoftware = readSoftwareFile(
      verifiedCli.opened!.item.files.get('statements/software.json'),
      { project: SOFTWARE_PROJECT, sequence: 0 },
      drillNow,
    )
    const cliArtifact = verifiedSoftware.artifacts.find((a) => a.id === 'cli')!
    const actualTarballSha = `sha256:${createHash('sha256').update(cliTarballBytes).digest('hex')}`
    expect(actualTarballSha).toBe(cliArtifact.sha256)
    expect(cliTarballBytes.byteLength).toBe(cliArtifact.bytes)

    // 8b. Verify signed `registry:xpscapes` Node Registry (`statements/nodes.json`) from Node 2 alone
    const node2RegEvText = await (await fetch(scopeUrl(node2.url, pinRef, REGISTRY_PROJECT, MAIN))).text()
    const node2RegProofText = await (
      await fetch(`${node2.url}/api/v1/repos/xpscapes-registry/proofs/${regPub.releaseHex}.proof.json`)
    ).text()
    const node2RegScape = new Uint8Array(
      await (
        await fetch(`${node2.url}/api/v1/repos/xpscapes-registry/scapes/${regPub.releaseHex}.scape`)
      ).arrayBuffer(),
    )
    const cleanRegTrust = await trustFromRoot(bootHex, REGISTRY_PROJECT, MAIN)
    const verifiedRegOpen = await openScoped(node2RegScape, node2RegProofText, cleanRegTrust, {
      now: drillNow,
      bootstrap: bootHex,
      evidence: node2RegEvText,
    })
    expect(verifiedRegOpen.check.status).toBe('verified')

    const parsedRegEvidence = readEvidence(node2RegEvText, pinRef)
    const parsedRegProof = JSON.parse(node2RegProofText) as {
      bytes: string
      signatures: Array<{ person: string; key: string; signature: string }>
    }
    const verifiedLogMap = new Map<
      string,
      Extract<Awaited<ReturnType<typeof verifyLog>>, { status: 'valid' }>['state']
    >()
    for (const log of parsedRegEvidence.logs) {
      const checked = await verifyLog(log)
      if (checked.status !== 'valid') throw new Error(`Invalid evidence log: ${checked.reason}`)
      verifiedLogMap.set(checked.state.person, checked.state)
    }

    const verifiedRegistry = await verifyScopedNodeRegistryRelease({
      packageBytes: node2RegScape,
      releaseRecordBytes: decodeBase64Strict(parsedRegProof.bytes, 128 * 1024),
      signatures: parsedRegProof.signatures,
      pin: loadedPin.pin,
      records: parsedRegEvidence.records,
      heads: parsedRegEvidence.heads,
      logs: verifiedLogMap,
      expectedProject: REGISTRY_PROJECT,
      expectedBranch: MAIN,
      now: drillNow,
    })
    expect(verifiedRegistry.status).toBe('active')
    if (verifiedRegistry.status !== 'active') throw new Error('Expected active verified registry')
    expect(verifiedRegistry.activeNodes.map((n) => n.nodeKey).toSorted()).toEqual(
      [node1.nodeKey, node2.nodeKey].toSorted(),
    )

    // 8c. Verify signed `first-light` Scape release (manifest, .scape, .proof.json, owner trust) + CAS failover past dead Node 1!
    const node2ScapeBytes = new Uint8Array(
      await (await fetch(`${node2.url}/api/v1/repos/first-light/scapes/${scapePub.releaseHex}.scape`)).arrayBuffer(),
    )
    const node2ScapeProofText = await (
      await fetch(`${node2.url}/api/v1/repos/first-light/proofs/${scapePub.releaseHex}.proof.json`)
    ).text()
    const node2ScapeTrustText = await (
      await fetch(`${node2.url}/api/v1/repos/first-light/trust/${scapePub.releaseHex}.trust.json`)
    ).text()
    const openedScape = await openRelease(
      node2ScapeBytes,
      node2ScapeProofText,
      node2ScapeTrustText,
      scapeRelease.pkg.id,
    )
    expect(openedScape.release.status).toBe('verified')
    expect(openedScape.release.manifest).toBe(scapeRelease.pkg.id)
    expect(openedScape.first).toBe(delegatePolicy.id)

    const casResolver = new LayeredCasResolver({ cacheDir: join(workDir, 'offline-cas-cache'), fanoutK: 1 })
    const failoverHit = await casResolver.resolvePublicExpression(
      glowExprId,
      candidatesFromRegistry(verifiedRegistry.activeNodes),
    )
    expect(failoverHit.source).toBe('remote-node')
    expect(failoverHit.nodeOrigin).toBe(node2.origin)
    expect(failoverHit.nodeKeyVerified).toBe(true)
    expect(failoverHit.manifest).toBe(scapeRelease.pkg.id)

    // 9. NEGATIVE SECURITY CASES:
    // 9a. Tampered CLI tarball (1 flipped byte) MUST fail SHA-256 verification against signed statements/software.json!
    const tamperedTarball = new Uint8Array(cliTarballBytes)
    tamperedTarball[tamperedTarball.length - 1] = tamperedTarball[tamperedTarball.length - 1]! ^ 0x01
    const tamperedSha = `sha256:${createHash('sha256').update(tamperedTarball).digest('hex')}`
    expect(tamperedSha).not.toBe(cliArtifact.sha256)

    // 9b. Expired scope-head (past day 30) MUST fail closed for BOTH software release and Node Registry!
    const afterHeadExpiry = new Date(DAY0 + (headExpiresDay + 1) * DAY)
    const expiredCli = await openScoped(node2CliScape, node2CliProofText, cleanCliTrust, {
      now: afterHeadExpiry,
      bootstrap: bootHex,
      evidence: node2CliEvText,
    })
    expect(expiredCli.check.status).not.toBe('verified')
    expect(checkScopedRegistryAtUse(verifiedRegistry, afterHeadExpiry).status).toBe('expired')

    // 9c. Missing scope-head (evidence stripped of heads) MUST fail closed with D-NO-HEAD!
    const evNoHeads = JSON.stringify({ ...JSON.parse(node2CliEvText), heads: [] })
    const missingHeadCli = await openScoped(node2CliScape, node2CliProofText, cleanCliTrust, {
      now: drillNow,
      bootstrap: bootHex,
      evidence: evNoHeads,
    })
    expect(missingHeadCli.check.status).not.toBe('verified')
    if (missingHeadCli.check.status !== 'verified') {
      expect(missingHeadCli.check.code).toBe('D-NO-HEAD')
    }
  })
})
