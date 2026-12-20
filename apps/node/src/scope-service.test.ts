import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Signed } from '@xpscapes/protocol/keylog'
import { parseCatalog } from '@xpscapes/protocol/node/catalog'
import { policyId } from '@xpscapes/protocol/policy'
import { decodeRecord, encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { encodeResolve, slotOf, type PolicyResolve, type Step } from '@xpscapes/protocol/rotation'
import {
  effectiveRegistryDeadline,
  SCOPE_LIMITS,
  type HeadFile,
  type RootBootstrap,
  type RootRef,
} from '@xpscapes/protocol/scope'
import {
  anchorAll,
  B,
  bootstrap,
  bounds,
  carry,
  DAY,
  day,
  DAY0,
  delegateChange,
  firstStep,
  grant,
  head,
  headScope,
  Person,
  person,
  policy,
  REG,
  renewal,
  revoke,
  ROOT,
  rootChange,
  rootPolicy,
  rootRef,
  SW,
  time,
} from '@xpscapes/protocol/scope/testing'
import { testKey } from '@xpscapes/protocol/testing'
import { readBareRepository } from '@xpscapes/protocol/tree-git'
import { pack } from '@xpscapes/scape-core/package'
import { openScoped, readEvidence } from '@xpscapes/scape-core/proof'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { mirror } from '../service.mjs'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { planScopedRewind } from './modules/owners/_domain/rewind.ts'
import { checkScopedRegistryAtUse, verifyScopedNodeRegistryRelease } from './modules/registry/_domain/registry.ts'
import { ReleasesRepo } from './modules/releases/_repo/releases-repo.ts'
import {
  allRepoBranches,
  REPO_BRANCH_NAMESPACE,
  REPO_CREATE_NAMESPACE,
  ROLE_REPO_OWNER_ERROR,
} from './modules/repos/_domain/policy.ts'
import { ReposRepo } from './modules/repos/_repo/repos-repo.ts'

vi.setConfig({ testTimeout: 30_000 })

const toWireLog = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytes: encodeBase64(entry.bytes), signatures: [...entry.signatures] }))

const toWireHead = (file: HeadFile) => ({
  bytes: encodeBase64(file.bytes),
  signatures: file.signatures.map((s) => ({ person: s.person, key: s.key, signature: s.signature })),
})

const bootRecord = (bytes: Uint8Array): RootBootstrap => decodeRecord(bytes) as unknown as RootBootstrap

async function registerPerson(nodeUrl: string, actor: Person) {
  const res = await fetch(`${nodeUrl}/api/v1/identities`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ log: toWireLog(actor.log) }),
  })
  expect([200, 201]).toContain(res.status)
}

async function signRepoCreate(options: {
  nodeOrigin: string
  name: string
  owner: Person
  branch: string
  project: string
  releaseBranch: string
  policy?: OwnerPolicy
}) {
  const headId = await options.owner.head()
  const dev = options.owner.devices[0]!
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'repo-create',
    node: options.nodeOrigin,
    issued: new Date().toISOString(),
    name: options.name,
    owner: options.owner.id,
    branch: options.branch,
    project: options.project,
    releaseBranch: options.releaseBranch,
    ...(options.policy ? { policy: options.policy } : {}),
  })
  return {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: {
      key: dev.publicKey,
      keylog: headId,
      signature: await dev.sign(recordBytes, REPO_CREATE_NAMESPACE),
    },
  }
}

async function signRepoBranch(options: {
  nodeOrigin: string
  repo: string
  owner: Person
  branch: string
  project: string
  releaseBranch: string
  policy?: OwnerPolicy
}) {
  const headId = await options.owner.head()
  const dev = options.owner.devices[0]!
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'repo-branch',
    node: options.nodeOrigin,
    issued: new Date().toISOString(),
    repo: options.repo,
    owner: options.owner.id,
    branch: options.branch,
    project: options.project,
    releaseBranch: options.releaseBranch,
    ...(options.policy ? { policy: options.policy } : {}),
  })
  return {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: {
      key: dev.publicKey,
      keylog: headId,
      signature: await dev.sign(recordBytes, REPO_BRANCH_NAMESPACE),
    },
  }
}

function seedBareCommit(bareDir: string, branch: string, label: string, parent?: string, mirrorDir?: string): string {
  const env = {
    ...process.env,
    GIT_DIR: bareDir,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'author@example.invalid',
  }
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    env,
    input: `(scape "${label}" :language 2)\n`,
    encoding: 'utf8',
  }).trim()
  const tree = execFileSync('git', ['mktree'], {
    env,
    input: `100644 blob ${blob}\tscape.pal\n`,
    encoding: 'utf8',
  }).trim()
  const args = parent ? ['commit-tree', tree, '-p', parent, '-m', label] : ['commit-tree', tree, '-m', label]
  const commit = execFileSync('git', args, { env, encoding: 'utf8' }).trim()
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, commit], { env })
  if (mirrorDir) {
    mirror(bareDir, mirrorDir)
  }
  return commit
}

async function buildSignedRelease(options: {
  bareDir: string
  commitId: string
  project: string
  branch: string
  sequence: number
  previous: string | null
  step: Step
  signers: readonly Person[]
  extraFiles?: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
  label?: string
}) {
  const files = new Map<string, Uint8Array<ArrayBuffer>>([
    [
      'scape.pal',
      new TextEncoder().encode(
        `(scape "${options.label ?? `Rel ${options.sequence}`}" :language 2)\n`,
      ) as Uint8Array<ArrayBuffer>,
    ],
  ])
  if (options.extraFiles) {
    for (const [path, data] of options.extraFiles) files.set(path, data)
  }
  const pkg = await pack(files)
  const sourceTree = (await readBareRepository(options.bareDir, options.commitId, { algorithm: 'sha1' })).tree
  const record: Release = {
    v: 1,
    kind: 'release',
    project: options.project,
    branch: options.branch,
    commit: { algorithm: 'sha1', id: options.commitId },
    sourceTree,
    manifest: pkg.id,
    previous: options.previous,
    sequence: options.sequence,
    policy: options.step.policy.id,
    signers: await Promise.all(options.signers.map(async (p) => ({ person: p.id, keylog: await p.head() }))),
  }
  if (options.step.version >= 2) record.policyVersion = options.step.version
  if (options.step.rotation !== null && options.step.cut?.from === options.sequence) {
    record.policyRotation = options.step.rotation
  }
  const bytes = encodeRelease(record)
  const id = await recordId('stmt1', bytes)
  const signatures = await Promise.all(
    options.signers.map(async (p) => {
      const dev = p.devices[0]!
      return {
        person: p.id,
        key: dev.publicKey,
        signature: await dev.sign(bytes, RELEASE_NAMESPACE),
      }
    }),
  )
  return {
    id,
    bytes,
    record,
    pkg,
    signatures,
    payload: {
      proof: {
        bytes: encodeBase64(bytes),
        signatures,
      },
      packageBase64: encodeBase64(pkg.data),
    },
  }
}

async function postScopeRecord(nodeUrl: string, recordBytes: Uint8Array, logs: readonly Person[]) {
  return fetch(`${nodeUrl}/api/v1/scope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      record: encodeBase64(recordBytes),
      logs: logs.map((p) => toWireLog(p.log)),
    }),
  })
}

async function postScopeHead(nodeUrl: string, file: HeadFile, records: readonly Uint8Array[], logs: readonly Person[]) {
  return fetch(`${nodeUrl}/api/v1/scope/heads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      head: toWireHead(file),
      records: records.map(encodeBase64),
      logs: logs.map((p) => toWireLog(p.log)),
    }),
  })
}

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

describe('Scoped root delegation routes, role repos, catalog, releases, mirror sync, and scoped registry', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-scope-service-'))
  const cleanup: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanup.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('validates POST /api/v1/scope wire limits, accepts grants/delegates/rotations/rivals/revokes, and enforces 64-record caps', async () => {
    const O1 = await person('s1-o1')
    const O2 = await person('s1-o2')
    const H1 = await person('s1-h1', 'ed25519')
    const Ann = await person('s1-ann')
    const Bea = await person('s1-bea')
    const Cy = await person('s1-cy')

    const rootFirst = await rootPolicy([O1, O2], 1, [H1])
    const RR = rootRef(rootFirst)
    const boot = await bootstrap(rootFirst, [O1, O2, H1])
    const otherFirst = await rootPolicy([Cy], 1, [H1])
    const otherRR = rootRef(otherFirst)

    let currentNow = new Date(DAY0 + 10 * DAY)
    const node = await startNode({
      dataDir: join(workDir, 'node-scope-records'),
      nodeKeyPath: join(workDir, 'node-scope-records.pem'),
      pinnedRoots: [bootRecord(boot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    cleanup.push(node)

    // Health reports scope-delegation capability.
    const health = (await (await fetch(`${node.url}/api/v1/health`)).json()) as { capabilities: string[] }
    expect(health.capabilities).toContain('scope-delegation')

    // Strict key & wire form checks -> 400.
    const badExtraKey = await fetch(`${node.url}/api/v1/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: 'AA==', logs: [], extra: 1 }),
    })
    expect(badExtraKey.status).toBe(400)

    const badB64Len = await fetch(`${node.url}/api/v1/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: 'A'.repeat(87_388), logs: [] }),
    })
    expect(badB64Len.status).toBe(400)

    const tooManyLogs = await fetch(`${node.url}/api/v1/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: 'AA==', logs: Array.from({ length: 33 }, () => []) }),
    })
    expect(tooManyLogs.status).toBe(400)

    // UTF-8 BOM rejected before JSON parse -> 400.
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"record":"AA==","logs":[]}', 'utf8'),
    ])
    const bomRes = await fetch(`${node.url}/api/v1/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bomBytes,
    })
    expect(bomRes.status).toBe(400)

    // Pre-parse body cap > 2 MiB -> 413.
    const oversized = Buffer.alloc(SCOPE_LIMITS.evidenceBytes + 16, 0x20)
    const oversizedRes = await fetch(`${node.url}/api/v1/scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversized,
    })
    expect(oversizedRes.status).toBe(413)

    // Unpinned root -> 422.
    const D = await policy([Ann, Bea], 1)
    const unpinnedGrant = await grant({
      root: otherRR,
      previous: null,
      delegate: D,
      expires: day(200),
    })
    const unpinnedRes = await postScopeRecord(node.url, unpinnedGrant.bytes, [Cy])
    expect(unpinnedRes.status).toBe(422)

    // Unapproved grant with missing owner log update -> 422 cannot-verify.
    const grantOne = await grant({
      root: RR,
      previous: null,
      delegate: D,
      rotation: bounds([Ann, Bea, Cy], 1),
      expires: day(300),
    })
    const unapprovedRes = await postScopeRecord(node.url, grantOne.bytes, [O1, O2])
    expect(unapprovedRes.status).toBe(422)

    // Approve grantOne via O1 -> 201, replay -> 200.
    await anchorAll(O1, [grantOne])
    const grantOneRes = await postScopeRecord(node.url, grantOne.bytes, [O1, O2, Ann, Bea])
    expect(grantOneRes.status).toBe(201)
    const grantOneReplay = await postScopeRecord(node.url, grantOne.bytes, [O1])
    expect(grantOneReplay.status).toBe(200)

    // Delegate policy-rotate whose chain is NOT a segment delegate on this node's chain -> 422 (D-NONE).
    const roguePolicy = await policy([Cy], 1)
    const rogueRot = await delegateChange({
      before: firstStep(roguePolicy),
      owners: [Ann],
      threshold: 1,
      from: 0,
      afterId: null,
      project: SW,
      branch: B,
    })
    await anchorAll(Cy, [rogueRot])
    const rogueRes = await postScopeRecord(node.url, rogueRot.bytes, [Cy, Ann])
    expect(rogueRes.status).toBe(422)

    // Scope grant with invalid chain rule: tested after rev below.

    // Delegate policy-rotate under active segment delegate D -> 201.
    const dStep1 = firstStep(D)
    const delRot = await delegateChange({
      before: dStep1,
      owners: [Ann, Cy],
      threshold: 1,
      from: 0,
      afterId: null,
      project: SW,
      branch: B,
    })
    await anchorAll(Ann, [delRot])
    const delRotRes = await postScopeRecord(node.url, delRot.bytes, [Ann, Bea, Cy])
    expect(delRotRes.status).toBe(201)

    // Valid rival grant (O2 approves a competing grant in the same slot as grantOne) -> 409 and stored with rival evidence.
    const Dc = await policy([Cy], 1)
    const grantRival = await grant({
      root: RR,
      previous: null,
      delegate: Dc,
      expires: day(310),
    })
    await anchorAll(O2, [grantRival])
    const rivalRes = await postScopeRecord(node.url, grantRival.bytes, [O1, O2, Cy])
    expect(rivalRes.status).toBe(409)
    const rivalBody = (await rivalRes.json()) as { status: string; ids: string[]; code: string }
    expect(rivalBody.status).toBe('conflict')
    expect(rivalBody.code).toBe('D-CONFLICT')
    expect(rivalBody.ids).toContain(grantOne.id)
    expect(rivalBody.ids).toContain(grantRival.id)

    // Root rotation carrying grantOne (resolving the conflict by advancing to version 2) + root resolve on a separate root node.
    const rStep1 = firstStep(rootFirst)
    const R2 = await rootChange({
      before: rStep1,
      owners: [O1],
      threshold: 1,
      heads: [H1],
      carry: [carry(grantOne)],
      project: ROOT,
      branch: B,
    })
    await anchorAll(O1, [R2])
    const r2Res = await postScopeRecord(node.url, R2.bytes, [O1, H1])
    expect(r2Res.status).toBe(201)

    // Scope revoke at root version 2 -> 201.
    const rev = await revoke({
      root: RR,
      rootVersion: 2,
      previous: grantOne,
      through: null,
      project: SW,
      branch: B,
    })
    await anchorAll(O1, [rev])
    const revRes = await postScopeRecord(node.url, rev.bytes, [O1])
    expect(revRes.status).toBe(201)

    // Scope revoke after an already-revoked tip violates chainAllows -> 403 invalid!
    const badAfterRev = await revoke({
      root: RR,
      rootVersion: 2,
      previous: rev,
      through: null,
      project: SW,
      branch: B,
    })
    const badAfterRevRes = await postScopeRecord(node.url, badAfterRev.bytes, [O1])
    expect(badAfterRevRes.status).toBe(403)

    // Root policy-resolve on a 2-of-2 root resolving a competing rotation -> 201.
    const resO1 = await person('res-o1')
    const resO2 = await person('res-o2')
    const resH = await person('res-h', 'ed25519')
    const resFirst = await rootPolicy([resO1, resO2], 1, [resH])
    const resBoot = await bootstrap(resFirst, [resO1, resO2, resH])
    const resNode = await startNode({
      dataDir: join(workDir, 'node-scope-resolve'),
      nodeKeyPath: join(workDir, 'node-scope-resolve.pem'),
      pinnedRoots: [bootRecord(resBoot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    cleanup.push(resNode)
    const rA = await rootChange({
      before: firstStep(resFirst),
      owners: [resO1],
      threshold: 1,
      heads: [resH],
      carry: [],
      project: ROOT,
      branch: B,
    })
    const rB = await rootChange({
      before: firstStep(resFirst),
      owners: [resO2],
      threshold: 1,
      heads: [resH],
      carry: [],
      project: ROOT,
      branch: B,
    })
    await anchorAll(resO1, [rA])
    await anchorAll(resO2, [rB])
    expect((await postScopeRecord(resNode.url, rA.bytes, [resO1, resO2])).status).toBe(201)
    expect((await postScopeRecord(resNode.url, rB.bytes, [resO1, resO2])).status).toBe(409)
    const resolveRec: PolicyResolve = {
      v: 1,
      kind: 'policy-resolve',
      project: ROOT,
      branch: B,
      chain: resFirst.id,
      version: 2,
      previousPolicy: resFirst.id,
      keep: rA.id,
      drop: [rB.id],
    }
    const resolveBytes = encodeResolve(resolveRec)
    const resolveId = await recordId('stmt1', resolveBytes)
    const resolveSlot = await slotOf(resolveRec)
    await anchorAll(resO1, [{ id: resolveId, slot: resolveSlot }])
    await anchorAll(resO2, [{ id: resolveId, slot: resolveSlot }])
    const resolveRes = await postScopeRecord(resNode.url, resolveBytes, [resO1, resO2])
    expect(resolveRes.status).toBe(201)

    // Verify 64-record cap per scope bucket and per delegate chain on a clean node.
    const capO = await person('cap-o')
    const capH = await person('cap-h', 'ed25519')
    const capAnn = await person('cap-ann')
    const capBea = await person('cap-bea')
    const capRootFirst = await rootPolicy([capO], 1, [capH])
    const capRR = rootRef(capRootFirst)
    const capBoot = await bootstrap(capRootFirst, [capO, capH])
    const capNode = await startNode({
      dataDir: join(workDir, 'node-scope-caps'),
      nodeKeyPath: join(workDir, 'node-scope-caps.pem'),
      pinnedRoots: [bootRecord(capBoot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    cleanup.push(capNode)

    const capD = await policy([capAnn, capBea], 1)
    const capG0 = await grant({
      root: capRR,
      previous: null,
      delegate: capD,
      rotation: bounds([capAnn, capBea], 1),
      expires: day(350),
    })
    await anchorAll(capO, [capG0])
    expect((await postScopeRecord(capNode.url, capG0.bytes, [capO, capAnn, capBea])).status).toBe(201)

    // Push 63 renewals to reach 64 scope records in [root, v1, SW, main], then verify the 65th fails with 422.
    const renewals = []
    let prevScope = capG0
    for (let i = 1; i < 64; i += 1) {
      const nextRen = await renewal({
        live: capG0,
        previous: prevScope,
        expires: day(350 + (i % 10) + 1),
      })
      renewals.push(nextRen)
      prevScope = nextRen
    }
    const overScope = await renewal({ live: capG0, previous: prevScope, expires: day(365) })
    await anchorAll(capO, [...renewals, overScope])
    for (let i = 0; i < renewals.length; i += 1) {
      const res = await postScopeRecord(capNode.url, renewals[i]!.bytes, i === 0 ? [capO] : [])
      expect(res.status, `renewal #${i + 1}`).toBe(201)
    }
    const overScopeRes = await postScopeRecord(capNode.url, overScope.bytes, [])
    expect(overScopeRes.status).toBe(422)

    // Push 64 delegate policy-rotate records on capD, then verify the 65th fails with 422.
    const delRots = []
    let curStep = firstStep(capD)
    for (let i = 0; i < 64; i += 1) {
      const nextOwners = i % 2 === 0 ? [capAnn] : [capAnn, capBea]
      const rot = await delegateChange({
        before: curStep,
        owners: nextOwners,
        threshold: 1,
        from: 0,
        afterId: null,
        project: SW,
        branch: B,
      })
      delRots.push(rot)
      curStep = {
        version: rot.record.version,
        policy: { id: await policyId(rot.record.next), ...rot.record.next },
        rotation: rot.id,
        cut: { effectiveAfter: null, from: 0 },
        warnings: [],
      }
    }
    const overDel = await delegateChange({
      before: curStep,
      owners: [capAnn],
      threshold: 1,
      from: 0,
      afterId: null,
      project: SW,
      branch: B,
    })
    await anchorAll(capAnn, delRots)
    await anchorAll(capAnn, [overDel])
    for (let i = 0; i < delRots.length; i += 1) {
      const res = await postScopeRecord(capNode.url, delRots[i]!.bytes, i === 0 ? [capAnn, capBea] : [])
      expect(res.status, `delegate rot #${i + 1}`).toBe(201)
    }
    const overDelRes = await postScopeRecord(capNode.url, overDel.bytes, [capAnn])
    expect(overDelRes.status).toBe(422)
  })

  it('enforces POST /api/v1/scope/heads threshold, clock bounds, D-HEAD-NEED union, signature pooling, keepHeads recount, and GET /api/v1/scope', async () => {
    const O = await person('h-o')
    const H1 = await person('h-h1', 'ed25519')
    const H2 = await person('h-h2', 'ed25519')
    const H3 = await person('h-h3', 'ed25519')
    const Ann = await person('h-ann')
    const Bea = await person('h-bea')

    const rootFirst = await rootPolicy([O], 1, [H1, H2, H3], 2)
    const RR = rootRef(rootFirst)
    const boot = await bootstrap(rootFirst, [O, H1, H2, H3])

    let currentNow = new Date(DAY0 + 10 * DAY)
    const node = await startNode({
      dataDir: join(workDir, 'node-scope-heads'),
      nodeKeyPath: join(workDir, 'node-scope-heads.pem'),
      pinnedRoots: [bootRecord(boot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    cleanup.push(node)

    const D = await policy([Ann], 1)
    const D2 = await policy([Bea], 1)
    const Gsw1 = await grant({ root: RR, previous: null, delegate: D, expires: day(300), project: SW, branch: B })
    const Greg1 = await grant({ root: RR, previous: null, delegate: D, expires: day(300), project: REG, branch: B })
    await anchorAll(O, [Gsw1, Greg1])
    expect((await postScopeRecord(node.url, Gsw1.bytes, [O, Ann])).status).toBe(201)
    expect((await postScopeRecord(node.url, Greg1.bytes, [O, Ann])).status).toBe(201)

    // Pre-parse 2 MiB cap on /api/v1/scope/heads -> 413.
    const bigHeadRes = await fetch(`${node.url}/api/v1/scope/heads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.alloc(SCOPE_LIMITS.evidenceBytes + 32, 0x20),
    })
    expect(bigHeadRes.status).toBe(413)

    // Strict key check -> 400.
    const badHeadForm = await fetch(`${node.url}/api/v1/scope/heads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ head: { bytes: 'AA==', signatures: [] }, records: [], logs: [] }),
    })
    expect(badHeadForm.status).toBe(400)

    // Below threshold (1 of 2 head signers with no stored copy) -> 403 and NEVER stored!
    const hBelow = await head({
      root: RR,
      scopes: [headScope(Gsw1), headScope(Greg1)],
      expires: day(25),
      by: [H1],
      signers: [H1, H2, H3],
    })
    const belowRes = await postScopeHead(node.url, hBelow.file, [], [H1, H2, H3])
    expect(belowRes.status).toBe(403)
    const evBefore = readEvidence(await (await fetch(scopeUrl(node.url, RR, SW, B))).text(), RR)
    expect(evBefore.heads).toHaveLength(0)

    // Expired head (now = day 10, expires = day 9) -> 422.
    const hExpired = await head({
      root: RR,
      scopes: [headScope(Gsw1), headScope(Greg1)],
      expires: day(9),
      by: [H1, H2],
      signers: [H1, H2, H3],
    })
    expect((await postScopeHead(node.url, hExpired.file, [], [H1, H2])).status).toBe(422)

    // Head ending > 30 days + 15 min after node clock (day 10 + 31 days = day 41) -> 422.
    const hTooFar = await head({
      root: RR,
      scopes: [headScope(Gsw1), headScope(Greg1)],
      expires: day(41),
      by: [H1, H2],
      signers: [H1, H2, H3],
    })
    expect((await postScopeHead(node.url, hTooFar.file, [], [H1, H2])).status).toBe(422)

    // Signature pooling across two POSTs of the exact same head bytes:
    // POST #1 has [H1, H2] (meets 2-of-3 threshold) + duplicate H1 item -> 200, stores 2 kept items (<= 1 per person).
    const hPooledFull = await head({
      root: RR,
      scopes: [headScope(Gsw1), headScope(Greg1)],
      expires: day(30),
      by: [H1, H2, H3],
      signers: [H1, H2, H3],
    })
    const sigH1 = hPooledFull.file.signatures.find((s) => s.person === H1.id)!
    const sigH2 = hPooledFull.file.signatures.find((s) => s.person === H2.id)!
    const sigH3 = hPooledFull.file.signatures.find((s) => s.person === H3.id)!

    const poolPost1 = await postScopeHead(
      node.url,
      { bytes: hPooledFull.file.bytes, signatures: [sigH1, sigH1, sigH2] },
      [],
      [H1, H2],
    )
    expect(poolPost1.status).toBe(200)
    const evPool1 = readEvidence(await (await fetch(scopeUrl(node.url, RR, SW, B))).text(), RR)
    expect(evPool1.heads).toHaveLength(1)
    expect(evPool1.heads[0]!.signatures.map((s) => s.person)).toEqual([H1.id, H2.id].toSorted())

    // POST #2 sends ONLY [H3] (1 < threshold 2 by itself!), pooling with stored [H1, H2] -> 200, stores all 3 kept items!
    const poolPost2 = await postScopeHead(node.url, { bytes: hPooledFull.file.bytes, signatures: [sigH3] }, [], [H3])
    expect(poolPost2.status).toBe(200)
    const evPool2Res = await fetch(scopeUrl(node.url, RR, SW, B))
    expect(evPool2Res.status).toBe(200)
    expect(evPool2Res.headers.get('cache-control')).toBe('no-store')
    const evPool2Text = await evPool2Res.text()
    expect(Buffer.byteLength(evPool2Text, 'utf8')).toBeLessThanOrEqual(SCOPE_LIMITS.evidenceBytes)
    const evPool2 = readEvidence(evPool2Text, RR)
    expect(evPool2.heads).toHaveLength(1)
    expect(evPool2.heads[0]!.signatures.map((s) => s.person)).toEqual([H1.id, H2.id, H3.id].toSorted())

    // D-HEAD-NEED union test across root + BOTH followed scopes (SW and REG):
    // Advance root to v2 (adding O2 to root owners) carrying Gsw1 + Greg1, and add Gsw2 + Greg2 at v2 without sending them to node yet.
    const O2 = await person('h-o2')
    const R2 = await rootChange({
      before: firstStep(rootFirst),
      owners: [O, O2],
      threshold: 1,
      heads: [H1, H2, H3],
      headThreshold: 2,
      carry: [carry(Gsw1), carry(Greg1)],
      project: ROOT,
      branch: B,
    })
    const Gsw2 = await grant({
      root: RR,
      rootVersion: 2,
      previous: Gsw1,
      delegate: D2,
      expires: day(320),
      project: SW,
      branch: B,
    })
    const Greg2 = await grant({
      root: RR,
      rootVersion: 2,
      previous: Greg1,
      delegate: D2,
      expires: day(320),
      project: REG,
      branch: B,
    })
    await anchorAll(O, [R2, Gsw2, Greg2])

    const hAhead = await head({
      root: RR,
      rootTop: R2.id,
      scopes: [headScope(Gsw2), headScope(Greg2)],
      expires: day(32),
      by: [H1, H2],
      signers: [H1, H2, H3],
    })
    const unmetRes = await postScopeHead(node.url, hAhead.file, [], [O, H1, H2])
    expect(unmetRes.status).toBe(422)
    const unmetBody = (await unmetRes.json()) as {
      code: string
      need: Array<{ kind: string; version?: number; id?: string }>
    }
    expect(unmetBody.code).toBe('D-HEAD-NEED')
    // Must union the missing rootTop record (R2) AND the missing scope records for BOTH SW and REG!
    expect(unmetBody.need).toEqual(
      expect.arrayContaining([
        { kind: 'record', id: R2.id },
        { kind: 'record', id: Gsw2.id },
        { kind: 'record', id: Greg2.id },
      ]),
    )
    expect(unmetBody.need).toHaveLength(3)

    // Re-POST the head WITH accompanying records [R2, Gsw2, Greg2] -> 200!
    const metRes = await postScopeHead(node.url, hAhead.file, [R2.bytes, Gsw2.bytes, Greg2.bytes], [O, O2, H1, H2, Bea])
    expect(metRes.status, await metRes.clone().text()).toBe(200)

    // Revoke SW at v2 and post a head with revoke tip (delegateTop: null) -> 200!
    const revSw = await revoke({
      root: RR,
      rootVersion: 2,
      previous: Gsw2,
      through: null,
      project: SW,
      branch: B,
    })
    await anchorAll(O, [revSw])
    const hRevoked = await head({
      root: RR,
      rootTop: R2.id,
      scopes: [headScope(revSw, null), headScope(Greg2, null)],
      expires: day(33),
      by: [H1, H2],
      signers: [H1, H2, H3],
    })
    expect((await postScopeHead(node.url, hRevoked.file, [revSw.bytes], [O, H1, H2])).status).toBe(200)

    // keepHeads recount on head-signer key rotation:
    // Rotate H1's device (removing old key) and post a fresh head signed by H2+H3 with H1's new log.
    // Old heads that relied on H1's removed key (hAhead, hRevoked signed by H1+H2) must drop below threshold 2!
    await H1.setDevices([testKey('ed25519', 'h-h1-rotated-device')])
    const hAfterRotate = await head({
      root: RR,
      rootTop: R2.id,
      scopes: [headScope(revSw, null), headScope(Greg2, null)],
      expires: day(34),
      by: [H2, H3],
      signers: [H1, H2, H3],
    })
    expect((await postScopeHead(node.url, hAfterRotate.file, [], [H1, H2, H3])).status).toBe(200)
    const evAfterRotate = readEvidence(await (await fetch(scopeUrl(node.url, RR, SW, B))).text(), RR)
    // Every kept head signed by old H1 must no longer carry old H1's signature (only H2+H3 remain!).
    for (const h of evAfterRotate.heads) {
      expect(h.signatures.some((s) => s.person === H1.id && s.key === sigH1.key)).toBe(false)
    }

    // GET /api/v1/scope validation: bad query -> 400, unknown root -> 404.
    expect((await fetch(`${node.url}/api/v1/scope?rootProject=xpscapes`)).status).toBe(400)
    const otherRoot = rootRef(await rootPolicy([Ann], 1, [H1]))
    expect((await fetch(scopeUrl(node.url, otherRoot, SW, B))).status).toBe(404)
  })

  it('supports role repo-create/repo-branch, catalog & /meta policyId + scope, scoped release publish/rewind, openScoped, and mirror sync', async () => {
    const O = await person('e2e-o')
    const H = await person('e2e-h', 'ed25519')
    const Ann = await person('e2e-ann')
    const Bea = await person('e2e-bea')
    const Cy = await person('e2e-cy')

    const rootFirst = await rootPolicy([O], 1, [H])
    const RR = rootRef(rootFirst)
    const boot = await bootstrap(rootFirst, [O, H])

    let currentNow = new Date(DAY0 + 10 * DAY)
    const node1 = await startNode({
      dataDir: join(workDir, 'node-e2e-1'),
      nodeKeyPath: join(workDir, 'node-e2e-1.pem'),
      pinnedRoots: [bootRecord(boot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    const node2 = await startNode({
      dataDir: join(workDir, 'node-e2e-2'),
      nodeKeyPath: join(workDir, 'node-e2e-2.pem'),
      pinnedRoots: [bootRecord(boot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    const unpinnedMirror = await startNode({
      dataDir: join(workDir, 'node-e2e-unpinned'),
      nodeKeyPath: join(workDir, 'node-e2e-unpinned.pem'),
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    cleanup.push(node1, node2, unpinnedMirror)

    for (const actor of [Ann, Bea, Cy]) {
      await registerPerson(node1.url, actor)
    }

    const D = await policy([Ann, Bea], 1)
    const Dc = await policy([Cy], 1)
    const Gsw = await grant({
      root: RR,
      previous: null,
      delegate: D,
      rotation: bounds([Ann, Bea], 1),
      expires: day(200),
      project: SW,
      branch: B,
    })
    const GswBeta = await grant({
      root: RR,
      previous: null,
      delegate: D,
      rotation: bounds([Ann, Bea], 1),
      expires: day(200),
      project: SW,
      branch: 'beta',
    })
    const Greg = await grant({
      root: RR,
      previous: null,
      delegate: D,
      rotation: bounds([Ann, Bea], 1),
      expires: day(200),
      project: REG,
      branch: B,
    })
    await anchorAll(O, [Gsw, GswBeta, Greg])
    expect((await postScopeRecord(node1.url, Gsw.bytes, [O, Ann, Bea])).status).toBe(201)
    expect((await postScopeRecord(node1.url, GswBeta.bytes, [O, Ann, Bea])).status).toBe(201)
    expect((await postScopeRecord(node1.url, Greg.bytes, [O, Ann, Bea])).status).toBe(201)

    // Non-owner (Cy) cannot create role repo -> 403 exact text!
    const nonOwnerRes = await fetch(`${node1.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: node1.origin,
          name: 'xp-cli',
          owner: Cy,
          branch: 'main',
          project: SW,
          releaseBranch: B,
        }),
      ),
    })
    expect(nonOwnerRes.status).toBe(403)
    expect(((await nonOwnerRes.json()) as { error: string }).error).toBe(ROLE_REPO_OWNER_ERROR)

    // Supplying policy on role repo-create -> 400.
    const withPolicyRes = await fetch(`${node1.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: node1.origin,
          name: 'xp-cli',
          owner: Ann,
          branch: 'main',
          project: SW,
          releaseBranch: B,
          policy: D,
        }),
      ),
    })
    expect(withPolicyRes.status).toBe(400)

    // Delegate owner (Ann) creates role repo WITHOUT policy -> 201!
    const createRoleRes = await fetch(`${node1.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: node1.origin,
          name: 'xp-cli',
          owner: Ann,
          branch: 'main',
          project: SW,
          releaseBranch: B,
        }),
      ),
    })
    expect(createRoleRes.status).toBe(201)

    // Add a second role branch (software:xp-cli / beta) WITHOUT policy -> 201!
    const addRoleBranchRes = await fetch(`${node1.url}/api/v1/repos/xp-cli/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoBranch({
          nodeOrigin: node1.origin,
          repo: 'xp-cli',
          owner: Ann,
          branch: 'beta',
          project: SW,
          releaseBranch: 'beta',
        }),
      ),
    })
    expect(addRoleBranchRes.status).toBe(201)

    // Create a dedicated role repo for registry:xp / main WITHOUT policy -> 201!
    const createRegRes = await fetch(`${node1.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: node1.origin,
          name: 'xp-reg',
          owner: Ann,
          branch: 'main',
          project: REG,
          releaseBranch: B,
        }),
      ),
    })
    expect(createRegRes.status).toBe(201)

    // Also create a plain repo on the same node to verify plain repos stay unaffected.
    const plainCreateRes = await fetch(`${node1.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: node1.origin,
          name: 'plain-one',
          owner: Ann,
          branch: 'main',
          project: 'project1:plain-one',
          releaseBranch: 'main',
          policy: D,
        }),
      ),
    })
    expect(plainCreateRes.status).toBe(201)

    // Seed commits on xp-cli/main and plain-one/main (and refresh dumb-HTTP mirrors as post-receive does).
    const bareRole = join(node1.dataDir, 'git', 'xp-cli.git')
    const mirrorRole = join(node1.dataDir, 'mirrors', 'xp-cli.git')
    const c0 = seedBareCommit(bareRole, 'main', 'XP CLI 0', undefined, mirrorRole)
    const c1 = seedBareCommit(bareRole, 'main', 'XP CLI 1', c0, mirrorRole)
    const barePlain = join(node1.dataDir, 'git', 'plain-one.git')
    const mirrorPlain = join(node1.dataDir, 'mirrors', 'plain-one.git')
    const cp0 = seedBareCommit(barePlain, 'main', 'Plain 0', undefined, mirrorPlain)

    // Publishing a scoped release BEFORE any live head -> 422 { code: 'D-NO-HEAD', text }.
    const step1 = firstStep(D)
    const rel0 = await buildSignedRelease({
      bareDir: bareRole,
      commitId: c0,
      project: SW,
      branch: B,
      sequence: 0,
      previous: null,
      step: step1,
      signers: [Ann],
      label: 'XP CLI 0',
    })
    const noHeadRes = await fetch(`${node1.url}/api/v1/repos/xp-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rel0.payload),
    })
    expect(noHeadRes.status).toBe(422)
    const noHeadBody = (await noHeadRes.json()) as { code: string; text: string }
    expect(noHeadBody.code).toBe('D-NO-HEAD')
    expect(noHeadBody.text.length).toBeGreaterThan(0)

    // Post live head -> release 0 publishes with 201 and stores segment = Gsw.id!
    const hLive = await head({
      root: RR,
      scopes: [headScope(Gsw), headScope(GswBeta), headScope(Greg)],
      expires: day(35),
      by: [H],
    })
    expect((await postScopeHead(node1.url, hLive.file, [], [H])).status).toBe(200)

    const pub0Res = await fetch(`${node1.url}/api/v1/repos/xp-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rel0.payload),
    })
    expect(pub0Res.status).toBe(201)
    const pub0Json = (await pub0Res.json()) as {
      id: string
      policy: string
      segment: string | null
      releaseHex: string
    }
    expect(pub0Json.id).toBe(rel0.id)
    expect(pub0Json.policy).toBe(D.id)
    expect(pub0Json.segment).toBe(Gsw.id)

    // Idempotent replay -> 200.
    const pub0Replay = await fetch(`${node1.url}/api/v1/repos/xp-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rel0.payload),
    })
    expect(pub0Replay.status).toBe(200)

    // Verify scoped preview trust file via openScoped from @xpscapes/scape-core/proof!
    const trustText = await (
      await fetch(`${node1.url}/api/v1/repos/xp-cli/trust/${pub0Json.releaseHex}.trust.json`)
    ).text()
    const proofText = await (
      await fetch(`${node1.url}/api/v1/repos/xp-cli/proofs/${pub0Json.releaseHex}.proof.json`)
    ).text()
    const scapeBytes = new Uint8Array(
      await (await fetch(`${node1.url}/api/v1/repos/xp-cli/scapes/${pub0Json.releaseHex}.scape`)).arrayBuffer(),
    )
    const opened = await openScoped(scapeBytes, proofText, trustText, {
      now: currentNow,
      bootstrap: Buffer.from(boot.bytes).toString('hex'),
    })
    expect(opened.check.status).toBe('verified')

    // Release 1 signed by non-delegate Cy -> 403 { code: 'D-RELEASE', text }.
    const badRel1 = await buildSignedRelease({
      bareDir: bareRole,
      commitId: c1,
      project: SW,
      branch: B,
      sequence: 1,
      previous: rel0.id,
      step: step1,
      signers: [Cy],
      label: 'Bad Rel 1',
    })
    const badRel1Res = await fetch(`${node1.url}/api/v1/repos/xp-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(badRel1.payload),
    })
    expect(badRel1Res.status).toBe(403)
    const badRel1Body = (await badRel1Res.json()) as { code: string; text: string }
    expect(badRel1Body.code).toBe('D-RELEASE')

    // Valid release 1 signed by Bea -> 201!
    const rel1 = await buildSignedRelease({
      bareDir: bareRole,
      commitId: c1,
      project: SW,
      branch: B,
      sequence: 1,
      previous: rel0.id,
      step: step1,
      signers: [Bea],
      label: 'XP CLI 1',
    })
    expect(
      (
        await fetch(`${node1.url}/api/v1/repos/xp-cli/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(rel1.payload),
        })
      ).status,
    ).toBe(201)

    // Plain release 0 on plain-one -> 201 with segment === null!
    const plainRel0 = await buildSignedRelease({
      bareDir: barePlain,
      commitId: cp0,
      project: 'project1:plain-one',
      branch: 'main',
      sequence: 0,
      previous: null,
      step: step1,
      signers: [Ann],
      label: 'Plain 0',
    })
    const plainPubRes = await fetch(`${node1.url}/api/v1/repos/plain-one/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(plainRel0.payload),
    })
    expect(plainPubRes.status).toBe(201)
    expect(((await plainPubRes.json()) as { segment: string | null }).segment).toBeNull()

    // Check /meta & /catalog (including parseCatalog compatibility!).
    const metaJson = (await (await fetch(`${node1.url}/api/v1/repos/xp-cli/meta`)).json()) as {
      policyId: string
      scope: { root: RootRef; delegate: OwnerPolicy | null }
      branches: Array<{ policyId: string; scope: { root: RootRef; delegate: OwnerPolicy | null } }>
    }
    expect(metaJson.policyId).toBe(RR.chain)
    expect(metaJson.scope.root).toEqual(RR)
    expect(metaJson.scope.delegate?.id).toBe(D.id)
    expect(metaJson.branches[0]!.policyId).toBe(RR.chain)
    expect(metaJson.branches[0]!.scope.delegate?.id).toBe(D.id)

    const catalogRaw = (await (await fetch(`${node1.url}/api/v1/catalog`)).json()) as {
      repos: Array<{
        name: string
        policyId: string
        scope?: { root: RootRef; delegate: OwnerPolicy | null }
        branches: Array<{ policyId: string; scope?: { root: RootRef; delegate: OwnerPolicy | null } }>
      }>
      releases: Array<{ repo: string; id: string; policy: string }>
    }
    // Official catalog parser must accept role repos + branches seamlessly.
    const parsedCatalog = parseCatalog(node1.origin, catalogRaw)
    expect(parsedCatalog.repos.find((r) => r.name === 'xp-cli.git')?.branches[0]?.policyId).toBe(RR.chain)
    const roleCatRepo = catalogRaw.repos.find((r) => r.name === 'xp-cli.git')!
    expect(roleCatRepo.scope?.root).toEqual(RR)
    expect(roleCatRepo.scope?.delegate?.id).toBe(D.id)
    expect(roleCatRepo.branches.every((b) => b.policyId === RR.chain)).toBe(true)
    const roleReleaseRow = catalogRaw.releases.find((r) => r.repo === 'xp-cli.git' && r.id === rel1.id)!
    expect(roleReleaseRow.policy).toBe(D.id)

    // Mirror federation sync: Node 2 (pinned same root) mirrors BOTH role repos and plain-one!
    const syncAll = await node2.syncAllFromPeer(node1.url)
    expect(syncAll.errors).toEqual([])
    expect(syncAll.results.map((r) => r.repo).toSorted()).toEqual(['plain-one', 'xp-cli', 'xp-reg'])
    const mirroredIdx = (await (await fetch(`${node2.url}/api/v1/repos/xp-cli/releases`)).json()) as {
      releases: Array<{ id: string; segment: string | null }>
    }
    expect(mirroredIdx.releases.map((r) => r.id)).toEqual([rel0.id, rel1.id])
    expect(mirroredIdx.releases.every((r) => r.segment === Gsw.id)).toBe(true)

    const mirroredEv = readEvidence(await (await fetch(scopeUrl(node2.url, RR, SW, B))).text(), RR)
    expect(mirroredEv.heads).toHaveLength(1)
    expect(mirroredEv.later.length).toBeGreaterThanOrEqual(2)

    // Unpinned mirror node refuses to sync role repo with 422 (never pins a root from a peer!).
    await expect(unpinnedMirror.syncFromPeer(node1.url, 'xp-cli')).rejects.toMatchObject({
      status: 422,
      message: `This node pins no root for ${SW}.`,
    })

    // Supersede SW grant to Dc (Cy) keeping through rel0, verify /meta + xpscapes-owners update, then revoke -> delegate: null!
    const GswSuper = await grant({
      root: RR,
      previous: Gsw,
      through: { sequence: 0, id: rel0.id },
      delegate: Dc,
      expires: day(220),
      project: SW,
      branch: B,
    })
    await anchorAll(O, [GswSuper])
    expect((await postScopeRecord(node1.url, GswSuper.bytes, [O, Cy])).status).toBe(201)

    const metaAfterSuper = (await (await fetch(`${node1.url}/api/v1/repos/xp-cli/meta`)).json()) as {
      scope: { delegate: OwnerPolicy | null }
    }
    expect(metaAfterSuper.scope.delegate?.id).toBe(Dc.id)
    const gitOwnersAfterSuper = readFileSync(join(bareRole, 'xpscapes-owners'), 'utf8')
    expect(gitOwnersAfterSuper).toContain(`refs/heads/main ${Cy.id}\n`)
    expect(gitOwnersAfterSuper).not.toContain(`refs/heads/main ${Ann.id}\n`)

    // Verify GET /api/v1/scope includes later release proofs from the cut down.
    const evAfterSuper = readEvidence(await (await fetch(scopeUrl(node1.url, RR, SW, B))).text(), RR)
    expect(evAfterSuper.later.length).toBeGreaterThanOrEqual(1)

    // Test 4-key scoped rewind back to rel0 (cut of supersede).
    const relRepo = new ReleasesRepo(node1.dataDir)
    const reposRepo = new ReposRepo(node1.dataDir)
    const storedMeta = reposRepo.get('xp-cli')!
    const primaryTarget = allRepoBranches(storedMeta)[0]!
    const currentIndex = relRepo.getIndex('xp-cli')
    const rewound = planScopedRewind(
      currentIndex,
      primaryTarget,
      { id: rel0.id, sequence: 0, rotation: null, segment: Gsw.id },
      'Grant superseded through release 0.',
    )
    expect(rewound.from).toBe(rel1.id)
    expect(rewound.to).toBe(rel0.id)
    expect(rewound.rewound).toEqual([rel1.id])
    expect(rewound.next.latest?.id).toBe(rel0.id)

    // Revoke SW keeping no releases of GswSuper (through: null since GswSuper starts at sequence 1) -> delegate: null!
    const revFinal = await revoke({
      root: RR,
      previous: GswSuper,
      through: null,
      project: SW,
      branch: B,
    })
    await anchorAll(O, [revFinal])
    expect((await postScopeRecord(node1.url, revFinal.bytes, [O])).status).toBe(201)
    const metaRevoked = (await (await fetch(`${node1.url}/api/v1/repos/xp-cli/meta`)).json()) as {
      scope: { delegate: OwnerPolicy | null }
    }
    expect(metaRevoked.scope.delegate).toBeNull()
    const gitOwnersRevoked = readFileSync(join(bareRole, 'xpscapes-owners'), 'utf8')
    expect(gitOwnersRevoked).not.toContain('refs/heads/main ')

    // Expired grant check on REG: advance clock past Greg.expires (day 200) -> 422 D-EXPIRED!
    currentNow = new Date(DAY0 + 205 * DAY)
    const bareReg = join(node1.dataDir, 'git', 'xp-reg.git')
    const bareRegCommit = seedBareCommit(bareReg, 'main', 'Reg 0')
    const regRel = await buildSignedRelease({
      bareDir: bareReg,
      commitId: bareRegCommit,
      project: REG,
      branch: B,
      sequence: 0,
      previous: null,
      step: step1,
      signers: [Ann],
      label: 'Reg 0',
    })
    const expiredPubRes = await fetch(`${node1.url}/api/v1/repos/xp-reg/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(regRel.payload),
    })
    expect(expiredPubRes.status).toBe(422)
    expect(((await expiredPubRes.json()) as { code: string }).code).toBe('D-EXPIRED')
  })

  it('verifies scoped registry:<name>/main releases requiring expectedProject, expectedBranch, operatorStatement, 180d/15m rules, and effectiveRegistryDeadline at each use', async () => {
    const O = await person('reg-o')
    const H = await person('reg-h', 'ed25519')
    const Ann = await person('reg-ann')
    const rootFirst = await rootPolicy([O], 1, [H])
    const RR = rootRef(rootFirst)
    const boot = await bootstrap(rootFirst, [O, H])
    const D = await policy([Ann], 1)

    const G = await grant({
      root: RR,
      previous: null,
      delegate: D,
      expires: day(200),
      project: REG,
      branch: 'main',
    })
    await anchorAll(O, [G])

    // Head expires at day 30, while registry expires at day 100 and entry2 expires at day 20.
    const Hlive = await head({
      root: RR,
      scopes: [headScope(G)],
      expires: day(30),
      by: [H],
    })

    const logs = new Map([
      [O.id, await import('@xpscapes/protocol/keylog').then((m) => m.verifyLog(O.log))],
      [H.id, await import('@xpscapes/protocol/keylog').then((m) => m.verifyLog(H.log))],
      [Ann.id, await import('@xpscapes/protocol/keylog').then((m) => m.verifyLog(Ann.log))],
    ])
    const stateMap = new Map(
      [...logs.entries()].map(([id, res]) => {
        if (res.status !== 'valid') throw new Error('invalid log')
        return [id, res.state] as const
      }),
    )

    const now = new Date(DAY0 + 10 * DAY)
    const makeRegRelease = async (doc: Record<string, unknown>, project = REG, branch = 'main') => {
      const enc = new TextEncoder()
      const pkg = await pack(
        new Map([
          ['scape.pal', enc.encode('(scape "Scoped Node Registry" :language 2)\n')],
          ['statements/nodes.json', enc.encode(JSON.stringify(doc))],
        ]),
      )
      const relBytes = encodeRelease({
        v: 1,
        kind: 'release',
        project,
        branch,
        commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
        manifest: pkg.id,
        previous: null,
        sequence: 0,
        policy: D.id,
        signers: [{ person: Ann.id, keylog: await Ann.head() }],
      })
      const dev = Ann.devices[0]!
      const signatures = [
        { person: Ann.id, key: dev.publicKey, signature: await dev.sign(relBytes, RELEASE_NAMESPACE) },
      ]
      return { pkg, relBytes, signatures }
    }

    const baseDoc = {
      v: 1,
      kind: 'node-registry',
      sequence: 0,
      issued: time(DAY0 + 10 * DAY),
      expires: time(DAY0 + 100 * DAY),
      nodes: [
        {
          nodeKey: 'nodekey1:' + '1'.repeat(64),
          originHint: 'https://seed1.example.com',
          operator: Ann.id,
          operatorStatement: 'stmt1:' + 'a'.repeat(64),
          roles: ['seed', 'mirror'],
          region: 'us-east',
          since: time(DAY0 + 5 * DAY),
          expires: time(DAY0 + 90 * DAY),
        },
        {
          nodeKey: 'nodekey1:' + '2'.repeat(64),
          originHint: 'https://seed2.example.com',
          operator: Ann.id,
          operatorStatement: 'stmt1:' + 'b'.repeat(64),
          roles: ['mirror'],
          region: 'eu-central',
          since: time(DAY0 + 5 * DAY),
          expires: time(DAY0 + 20 * DAY),
        },
      ],
    }

    const good = await makeRegRelease(baseDoc)
    const verified = await verifyScopedNodeRegistryRelease({
      packageBytes: good.pkg.data,
      releaseRecordBytes: good.relBytes,
      signatures: good.signatures,
      pin: boot.pin,
      records: [G.bytes],
      heads: [Hlive.file],
      logs: stateMap,
      expectedProject: REG,
      expectedBranch: 'main',
      now,
    })
    expect(verified.status).toBe('active')
    if (verified.status === 'active') {
      expect(verified.activeNodes).toHaveLength(2)
    }
    // UsableUntil is day 30 (from head), earlier than registry expires (day 100).
    expect(verified.deadlineMs).toBe(effectiveRegistryDeadline(verified.usableUntil, verified.registry))
    expect(verified.deadlineMs).toBe(DAY0 + 30 * DAY)

    // Re-check at day 25: entry #2 (expires day 20) drops out while entry #1 stays active!
    const atDay25 = checkScopedRegistryAtUse(verified, new Date(DAY0 + 25 * DAY))
    expect(atDay25.status).toBe('active')
    if (atDay25.status === 'active') {
      expect(atDay25.activeNodes).toHaveLength(1)
      expect(atDay25.activeNodes[0]!.nodeKey).toBe('nodekey1:' + '1'.repeat(64))
    }

    // Re-check at day 30 (usableUntil reached): flips to expired even though registry.expires is day 100!
    const atDay30 = checkScopedRegistryAtUse(verified, new Date(DAY0 + 30 * DAY))
    expect(atDay30.status).toBe('expired')

    // Missing operatorStatement MUST be rejected.
    const noOpStmtDoc = {
      ...baseDoc,
      nodes: [{ ...baseDoc.nodes[0]!, operatorStatement: undefined }],
    }
    const noOpStmt = await makeRegRelease(noOpStmtDoc)
    await expect(
      verifyScopedNodeRegistryRelease({
        packageBytes: noOpStmt.pkg.data,
        releaseRecordBytes: noOpStmt.relBytes,
        signatures: noOpStmt.signatures,
        pin: boot.pin,
        records: [G.bytes],
        heads: [Hlive.file],
        logs: stateMap,
        expectedProject: REG,
        expectedBranch: 'main',
        now,
      }),
    ).rejects.toThrow(/operatorStatement/)

    // Non-registry expectedProject and non-main expectedBranch MUST be rejected.
    await expect(
      verifyScopedNodeRegistryRelease({
        packageBytes: good.pkg.data,
        releaseRecordBytes: good.relBytes,
        signatures: good.signatures,
        pin: boot.pin,
        records: [G.bytes],
        heads: [Hlive.file],
        logs: stateMap,
        expectedProject: SW,
        expectedBranch: 'main',
        now,
      }),
    ).rejects.toThrow(/registry:<name>/)

    await expect(
      verifyScopedNodeRegistryRelease({
        packageBytes: good.pkg.data,
        releaseRecordBytes: good.relBytes,
        signatures: good.signatures,
        pin: boot.pin,
        records: [G.bytes],
        heads: [Hlive.file],
        logs: stateMap,
        expectedProject: REG,
        expectedBranch: 'beta',
        now,
      }),
    ).rejects.toThrow(/main/)

    // Inner 15-minute future issued skew and 180-day window still enforced.
    const futureDoc = {
      ...baseDoc,
      issued: time(DAY0 + 10 * DAY + 20 * 60 * 1000),
    }
    const futureReg = await makeRegRelease(futureDoc)
    await expect(
      verifyScopedNodeRegistryRelease({
        packageBytes: futureReg.pkg.data,
        releaseRecordBytes: futureReg.relBytes,
        signatures: futureReg.signatures,
        pin: boot.pin,
        records: [G.bytes],
        heads: [Hlive.file],
        logs: stateMap,
        expectedProject: REG,
        expectedBranch: 'main',
        now,
      }),
    ).rejects.toThrow(/in the future/)

    const over180Doc = {
      ...baseDoc,
      expires: time(DAY0 + 200 * DAY),
    }
    const over180Reg = await makeRegRelease(over180Doc)
    await expect(
      verifyScopedNodeRegistryRelease({
        packageBytes: over180Reg.pkg.data,
        releaseRecordBytes: over180Reg.relBytes,
        signatures: over180Reg.signatures,
        pin: boot.pin,
        records: [G.bytes],
        heads: [Hlive.file],
        logs: stateMap,
        expectedProject: REG,
        expectedBranch: 'main',
        now,
      }),
    ).rejects.toThrow(/180 days/)
  })

  it('maps scoped release publish conflicts to 409 { code, text } and out-of-bounds delegate rotations to 403 { code: D-BOUNDS }', async () => {
    const O1 = await person('c409-o1')
    const O2 = await person('c409-o2')
    const H = await person('c409-h', 'ed25519')
    const Ann = await person('c409-ann')
    const Bea = await person('c409-bea')
    const Cy = await person('c409-cy')

    const rootFirst = await rootPolicy([O1, O2], 1, [H])
    const RR = rootRef(rootFirst)
    const boot = await bootstrap(rootFirst, [O1, O2, H])

    const currentNow = new Date(DAY0 + 10 * DAY)
    const node = await startNode({
      dataDir: join(workDir, 'node-409-bounds'),
      nodeKeyPath: join(workDir, 'node-409-bounds.pem'),
      pinnedRoots: [bootRecord(boot.bytes)],
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
      now: () => currentNow,
    })
    cleanup.push(node)
    await registerPerson(node.url, Ann)
    await registerPerson(node.url, Bea)
    await registerPerson(node.url, Cy)

    const D = await policy([Ann], 1)
    const G = await grant({
      root: RR,
      previous: null,
      delegate: D,
      rotation: bounds([Ann, Bea], 1),
      expires: day(200),
      project: SW,
      branch: B,
    })
    await anchorAll(O1, [G])
    expect((await postScopeRecord(node.url, G.bytes, [O1, O2, Ann])).status).toBe(201)

    // Create role repo while G is unambiguous.
    expect(
      (
        await fetch(`${node.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            await signRepoCreate({
              nodeOrigin: node.origin,
              name: 'bounds-cli',
              owner: Ann,
              branch: 'main',
              project: SW,
              releaseBranch: B,
            }),
          ),
        })
      ).status,
    ).toBe(201)

    const bareDir = join(node.dataDir, 'git', 'bounds-cli.git')
    const c0 = seedBareCommit(bareDir, 'main', 'Bounds 0')

    // Delegate rotates out of bounds (adding Cy who is outside allowedOwners [Ann, Bea]).
    const oobRot = await delegateChange({
      before: firstStep(D),
      owners: [Ann, Cy],
      threshold: 1,
      from: 0,
      afterId: null,
      project: SW,
      branch: B,
    })
    await anchorAll(Ann, [oobRot])
    expect((await postScopeRecord(node.url, oobRot.bytes, [Ann, Cy])).status).toBe(201)

    const hOob = await head({
      root: RR,
      scopes: [headScope(G, oobRot.id)],
      expires: day(30),
      by: [H],
    })
    expect((await postScopeHead(node.url, hOob.file, [], [H])).status).toBe(200)

    const oobStep: Step = {
      version: 2,
      policy: { id: await policyId(oobRot.record.next), ...oobRot.record.next },
      rotation: oobRot.id,
      cut: { effectiveAfter: null, from: 0 },
      warnings: [],
    }
    const oobRel = await buildSignedRelease({
      bareDir,
      commitId: c0,
      project: SW,
      branch: B,
      sequence: 0,
      previous: null,
      step: oobStep,
      signers: [Cy],
      label: 'OOB 0',
    })
    const oobRes = await fetch(`${node.url}/api/v1/repos/bounds-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(oobRel.payload),
    })
    expect(oobRes.status).toBe(403)
    const oobBody = (await oobRes.json()) as { code: string; text: string }
    expect(oobBody.code).toBe('D-BOUNDS')
    expect(oobBody.text.length).toBeGreaterThan(0)

    // Now O2 posts a valid rival grant in the same slot -> scope walk enters conflict -> release publish returns 409 { code: 'D-CONFLICT', text }!
    const Dother = await policy([Bea], 1)
    const Grival = await grant({
      root: RR,
      previous: null,
      delegate: Dother,
      expires: day(210),
      project: SW,
      branch: B,
    })
    await anchorAll(O2, [Grival])
    expect((await postScopeRecord(node.url, Grival.bytes, [O2, Bea])).status).toBe(409)

    const conflictRel = await buildSignedRelease({
      bareDir,
      commitId: c0,
      project: SW,
      branch: B,
      sequence: 0,
      previous: null,
      step: firstStep(D),
      signers: [Ann],
      label: 'Conflict 0',
    })
    const conflictRes = await fetch(`${node.url}/api/v1/repos/bounds-cli/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(conflictRel.payload),
    })
    expect(conflictRes.status).toBe(409)
    const conflictBody = (await conflictRes.json()) as { code: string; text: string }
    expect(conflictBody.code).toBe('D-CONFLICT')
    expect(conflictBody.text.length).toBeGreaterThan(0)
  })
})
