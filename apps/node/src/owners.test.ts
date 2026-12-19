import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, policyOrder, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy, type Release } from '@xpscapes/protocol/release'
import { encodeRotation, joinBytes, ROTATION_NAMESPACE, slotOf, type PolicyRotation } from '@xpscapes/protocol/rotation'
import { readBareRepository } from '@xpscapes/protocol/tree-git'
import { inception, rotation, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, describe, expect, it } from 'vitest'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { fetchPeerJson } from './lib/peer-fetch.ts'
import { createNodeBackup, restoreNodeBackup } from './modules/backup/_services/backup-service.ts'
import { REPO_BRANCH_NAMESPACE, REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'
import { runNodeAdminCommand } from './tools/admin.ts'

const HW_SUITE = 'sk-ssh-ed25519@openssh.com'

const toWireLog = (log: readonly Signed[]) =>
  log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

async function makePerson() {
  const dev = testKey('sk-ed25519')
  const rot = testKey('sk-ed25519')
  const entry0 = await inception([dev], [rot], [HW_SUITE])
  const checked = await verifyLog([entry0])
  if (checked.status !== 'valid') throw new Error('bad test keylog')
  return {
    dev,
    rot,
    person: checked.state.person,
    head: checked.state.head,
    log: [entry0] as Signed[],
  }
}

async function anchorInLog(
  actor: { dev: TestKey; rot: TestKey; log: Signed[]; head: string },
  anchors: { id: string; slot: string }[],
): Promise<Signed[]> {
  const nextRot = testKey('sk-ed25519')
  const prev = actor.log.at(-1)!
  const nextEntry = await rotation(prev, actor.log.length, actor.rot, [actor.dev], [nextRot], {
    suites: [HW_SUITE],
    anchors: anchors.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  })
  actor.rot = nextRot
  actor.log = [...actor.log, nextEntry]
  const verified = await verifyLog(actor.log)
  if (verified.status !== 'valid') throw new Error(`bad anchor rotation: ${verified.reason}`)
  actor.head = verified.state.head
  return actor.log
}

async function buildSignedRotation(options: {
  project: string
  branch: string
  effectiveAfter: string | null
  from: number
  chain: string
  version: number
  previousRotation: string | null
  previousPolicy: string
  next: PolicyContent
  newOwnerSigners: { person: string; head: string; dev: TestKey }[]
}): Promise<{ record: PolicyRotation; bytes: Uint8Array<ArrayBuffer>; id: string; slot: string }> {
  const base: PolicyRotation = {
    v: 1,
    kind: 'policy-rotate',
    project: options.project,
    branch: options.branch,
    effectiveAfter: options.effectiveAfter,
    from: options.from,
    chain: options.chain,
    version: options.version,
    previousRotation: options.previousRotation,
    previousPolicy: options.previousPolicy,
    next: options.next,
    joins: [],
    carryDelegations: [],
  }
  const jBytes = joinBytes(base)
  const joins = options.newOwnerSigners
    .map((s) => ({
      person: s.person,
      keylog: s.head,
      key: s.dev.publicKey,
      signature: s.dev.sign(jBytes, ROTATION_NAMESPACE),
    }))
    .toSorted((a, b) =>
      a.person !== b.person ? (a.person < b.person ? -1 : 1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    )
  const full: PolicyRotation = { ...base, joins }
  const raw = encodeRotation(full)
  const owned = new Uint8Array(new ArrayBuffer(raw.byteLength))
  owned.set(raw)
  return {
    record: full,
    bytes: owned,
    id: await recordId('stmt1', owned),
    slot: await slotOf(full),
  }
}

async function signRepoCreate(options: {
  nodeOrigin: string
  name: string
  owner: { person: string; head: string; dev: TestKey }
  branch: string
  project: string
  releaseBranch: string
  policy: OwnerPolicy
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
    policy: options.policy,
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

async function signRepoBranch(options: {
  nodeOrigin: string
  repo: string
  owner: { person: string; head: string; dev: TestKey }
  branch: string
  project: string
  releaseBranch: string
  policy: OwnerPolicy
}) {
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'repo-branch',
    node: options.nodeOrigin,
    issued: new Date().toISOString(),
    repo: options.repo,
    owner: options.owner.person,
    branch: options.branch,
    project: options.project,
    releaseBranch: options.releaseBranch,
    policy: options.policy,
  })
  return {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: {
      key: options.owner.dev.publicKey,
      keylog: options.owner.head,
      signature: options.owner.dev.sign(recordBytes, REPO_BRANCH_NAMESPACE),
    },
  }
}

function seedBareCommit(bareDir: string, branch: string): string {
  const env = {
    ...process.env,
    GIT_DIR: bareDir,
    GIT_AUTHOR_NAME: 'Carol',
    GIT_AUTHOR_EMAIL: 'carol@example.com',
    GIT_COMMITTER_NAME: 'Carol',
    GIT_COMMITTER_EMAIL: 'carol@example.com',
  }
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { env, input: 'hello', encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['mktree'], {
    env,
    input: `100644 blob ${blob}\tbook.txt\n`,
    encoding: 'utf8',
  }).trim()
  const commit = execFileSync('git', ['commit-tree', tree, '-m', 'seed'], { env, encoding: 'utf8' }).trim()
  execFileSync('git', ['update-ref', `refs/heads/${branch}`, commit], { env })
  return commit
}

describe('Step 3 Section 5: node /owners, L1 evidence, /keys branchFollows, TOP-step Git auth, federation & peer-fetch hardening', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-owners-'))
  let nodeA: RunningNode | null = null
  let nodeB: RunningNode | null = null
  let nodeConflict: RunningNode | null = null
  let redirectServer: ReturnType<typeof createServer> | null = null

  afterAll(async () => {
    await nodeA?.stop().catch(() => {})
    await nodeB?.stop().catch(() => {})
    await nodeConflict?.stop().catch(() => {})
    await new Promise<void>((resolve) => (redirectServer ? redirectServer.close(() => resolve()) : resolve()))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('refuses versioned policies on repo/branch creation, applies rotated ownership to /meta, Git xpscapes-owners, branch-add, and multi-node federation', async () => {
    const dataA = join(workDir, 'node-a-data')
    const keyA = join(workDir, 'node-a-keys', 'node-key.pem')
    nodeA = await startNode({ dataDir: dataA, nodeKeyPath: keyA, host: '127.0.0.1', port: 0, requireHardware: true })

    const alice = await makePerson()
    const bob = await makePerson()
    const carol = await makePerson()

    for (const actor of [alice, bob, carol]) {
      const res = await fetch(`${nodeA.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWireLog(actor.log) }),
      })
      expect(res.status).toBe(201)
    }

    const firstContent: PolicyContent = { owners: policyOrder([alice.person]), threshold: 1 }
    const firstPolicy: OwnerPolicy = { id: await policyId(firstContent), ...firstContent }

    // 1. Refuse versioned policy (version: 2) on repo creation!
    const v2BadContent: PolicyContent = {
      owners: policyOrder([alice.person]),
      threshold: 1,
      version: 2,
      chain: firstPolicy.id,
    }
    const v2BadPolicy: OwnerPolicy = { id: await policyId(v2BadContent), ...v2BadContent }
    const badCreateRes = await fetch(`${nodeA.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: nodeA.origin,
          name: 'bad-v2',
          owner: alice,
          branch: 'main',
          project: 'project1:bad-v2',
          releaseBranch: 'main',
          policy: v2BadPolicy,
        }),
      ),
    })
    expect(badCreateRes.status).toBe(400)
    expect(((await badCreateRes.json()) as { error: string }).error).toContain(
      'A new repository starts with the first policy of a project.',
    )

    // 2. Create repo with first policy (Alice only)
    const project = 'project1:solstice'
    const createRes = await fetch(`${nodeA.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoCreate({
          nodeOrigin: nodeA.origin,
          name: 'solstice',
          owner: alice,
          branch: 'main',
          project,
          releaseBranch: 'main',
          policy: firstPolicy,
        }),
      ),
    })
    expect(createRes.status).toBe(201)

    // 3. Build Alice -> Bob rotation at version 2 (effectiveAfter: null, from: 0)
    const nextContent: PolicyContent = {
      owners: policyOrder([bob.person]),
      threshold: 1,
      version: 2,
      chain: firstPolicy.id,
    }
    const rot1 = await buildSignedRotation({
      project,
      branch: 'main',
      effectiveAfter: null,
      from: 0,
      chain: firstPolicy.id,
      version: 2,
      previousRotation: null,
      previousPolicy: firstPolicy.id,
      next: nextContent,
      newOwnerSigners: [bob],
    })

    // Before Alice anchors it, POST /owners returns 422 cannot-verify with need!
    const unanchoredRes = await fetch(`${nodeA.url}/api/v1/repos/solstice/owners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: encodeBase64(rot1.bytes), logs: [toWireLog(alice.log), toWireLog(bob.log)] }),
    })
    expect(unanchoredRes.status).toBe(422)
    const unanchoredBody = (await unanchoredRes.json()) as {
      status: string
      need: Array<{ kind: string; person?: string }>
    }
    expect(unanchoredBody.status).toBe('cannot-verify')
    expect(unanchoredBody.need.some((n) => n.kind === 'keylog' && n.person === alice.person)).toBe(true)

    // Alice anchors rot1 in her key log -> POST /owners succeeds (201)
    await anchorInLog(alice, [{ id: rot1.id, slot: rot1.slot }])
    const acceptedRes = await fetch(`${nodeA.url}/api/v1/repos/solstice/owners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: encodeBase64(rot1.bytes), logs: [toWireLog(alice.log), toWireLog(bob.log)] }),
    })
    expect(acceptedRes.status).toBe(201)
    const accepted = (await acceptedRes.json()) as {
      status: string
      step: { version: number; policy: string; rotation: string }
    }
    expect(accepted.status).toBe('valid')
    expect(accepted.step.version).toBe(2)
    expect(accepted.step.policy).toBe(await policyId(nextContent))
    expect(accepted.step.rotation).toBe(rot1.id)

    // Idempotent repeat returns 200
    const repeatRes = await fetch(`${nodeA.url}/api/v1/repos/solstice/owners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: encodeBase64(rot1.bytes), logs: [toWireLog(alice.log)] }),
    })
    expect(repeatRes.status).toBe(200)

    // GET /meta reflects TOP-step current policy v2!
    const meta = (await (await fetch(`${nodeA.url}/api/v1/repos/solstice/meta`)).json()) as {
      current: { policy: string; version: number; rotation: string; follow: string[] }
    }
    expect(meta.current.version).toBe(2)
    expect(meta.current.rotation).toBe(rot1.id)
    expect(meta.current.follow).toEqual([])

    // Bare repo xpscapes-owners updated to TOP-step owner Bob (Alice removed!)
    const ownersFile = readFileSync(join(dataA, 'git', 'solstice.git', 'xpscapes-owners'), 'utf8')
    expect(ownersFile).toContain(`refs/heads/main ${bob.person}`)
    expect(ownersFile).not.toContain(alice.person)

    // Removed root owner Alice can NO LONGER add branches (403)!
    const carolContent: PolicyContent = { owners: policyOrder([carol.person]), threshold: 1 }
    const carolPolicy: OwnerPolicy = { id: await policyId(carolContent), ...carolContent }
    const aliceAddBranch = await fetch(`${nodeA.url}/api/v1/repos/solstice/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoBranch({
          nodeOrigin: nodeA.origin,
          repo: 'solstice',
          owner: alice,
          branch: 'feature',
          project: 'project1:solstice-feature',
          releaseBranch: 'feature',
          policy: carolPolicy,
        }),
      ),
    })
    expect(aliceAddBranch.status).toBe(403)

    // New TOP-step root owner Bob CAN add branch `feature` (201)!
    const bobAddBranch = await fetch(`${nodeA.url}/api/v1/repos/solstice/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoBranch({
          nodeOrigin: nodeA.origin,
          repo: 'solstice',
          owner: bob,
          branch: 'feature',
          project: 'project1:solstice-feature',
          releaseBranch: 'feature',
          policy: carolPolicy,
        }),
      ),
    })
    expect(bobAddBranch.status).toBe(201)

    // 4. Multi-node federation: Node B mirrors `solstice` from Node A.
    // Node B MUST pull root `/owners` FIRST so Bob (not Alice!) is recognized as root owner when verifying branch `feature`!
    const dataB = join(workDir, 'node-b-data')
    const keyB = join(workDir, 'node-b-keys', 'node-key.pem')
    nodeB = await startNode({ dataDir: dataB, nodeKeyPath: keyB, host: '127.0.0.1', port: 0, requireHardware: true })
    const synced = await nodeB.syncFromPeer(nodeA.url, 'solstice')
    expect(synced.repo).toBe('solstice')
    const metaB = (await (await fetch(`${nodeB.url}/api/v1/repos/solstice/meta`)).json()) as {
      current: { version: number; rotation: string }
      branches: Array<{ branch: string }>
    }
    expect(metaB.current.version).toBe(2)
    expect(metaB.current.rotation).toBe(rot1.id)
    expect(metaB.branches.map((b) => b.branch)).toEqual(['feature'])

    // Mirror Node B xpscapes-owners MUST preserve rotated TOP-step owner Bob on main (never revert to genesis Alice when mirroring branch `feature`!)
    const mirrorOwnersFile = readFileSync(join(dataB, 'git', 'solstice.git', 'xpscapes-owners'), 'utf8')
    expect(mirrorOwnersFile).toContain(`refs/heads/main ${bob.person}`)
    expect(mirrorOwnersFile).toContain(`refs/heads/feature ${carol.person}`)
    expect(mirrorOwnersFile).not.toContain(alice.person)

    // 5. Cut conflict (409): on `feature` branch (Carol owns it), publish seq 0 release, then try rotation with effectiveAfter: null (from: 0) -> 409!
    const featureCommit = seedBareCommit(join(dataA, 'git', 'solstice.git'), 'feature')
    const featureTree = (await readBareRepository(join(dataA, 'git', 'solstice.git'), featureCommit)).tree
    const pkg = await pack(new Map([['book.txt', new TextEncoder().encode('hello')]]))
    const relRec: Release = {
      v: 1,
      kind: 'release',
      project: 'project1:solstice-feature',
      branch: 'feature',
      commit: { algorithm: 'sha1', id: featureCommit },
      sourceTree: featureTree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: carolPolicy.id,
      signers: [{ person: carol.person, keylog: carol.head }],
    }
    const relBytes = encodeRelease(relRec)
    const relRes = await fetch(`${nodeA.url}/api/v1/repos/solstice/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proof: {
          bytes: encodeBase64(relBytes),
          signatures: [
            {
              person: carol.person,
              key: carol.dev.publicKey,
              signature: carol.dev.sign(relBytes, RELEASE_NAMESPACE),
            },
          ],
        },
        packageBase64: encodeBase64(pkg.data),
      }),
    })
    expect(relRes.status).toBe(201)

    const staleNext: PolicyContent = {
      owners: policyOrder([bob.person]),
      threshold: 1,
      version: 2,
      chain: carolPolicy.id,
    }
    const staleRot = await buildSignedRotation({
      project: 'project1:solstice-feature',
      branch: 'feature',
      effectiveAfter: null,
      from: 0,
      chain: carolPolicy.id,
      version: 2,
      previousRotation: null,
      previousPolicy: carolPolicy.id,
      next: staleNext,
      newOwnerSigners: [bob],
    })
    await anchorInLog(carol, [{ id: staleRot.id, slot: staleRot.slot }])
    const cutConflictRes = await fetch(`${nodeA.url}/api/v1/repos/solstice/owners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record: encodeBase64(staleRot.bytes),
        logs: [toWireLog(carol.log), toWireLog(bob.log)],
      }),
    })
    expect(cutConflictRes.status).toBe(409)
  })

  it('stores conflicting rivals, resolves via local-only admin follow in external /keys pins (surviving /data restore), and isolates L1 key-log forks until local replace-log', async () => {
    const dataDir = join(workDir, 'conflict-data')
    const keyPath = join(workDir, 'conflict-keys', 'node-key.pem')
    nodeConflict = await startNode({
      dataDir,
      nodeKeyPath: keyPath,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })

    // 1-of-2 policy { Alice, Bob } so Alice can approve rival X and Bob can approve rival Y!
    const alice = await makePerson()
    const bob = await makePerson()
    const carol = await makePerson()
    const dave = await makePerson()
    for (const actor of [alice, bob, carol, dave]) {
      expect(
        (
          await fetch(`${nodeConflict.url}/api/v1/identities`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ log: toWireLog(actor.log) }),
          })
        ).status,
      ).toBe(201)
    }

    const p1Content: PolicyContent = { owners: policyOrder([alice.person, bob.person]), threshold: 1 }
    const p1: OwnerPolicy = { id: await policyId(p1Content), ...p1Content }
    const project = 'project1:split'
    expect(
      (
        await fetch(`${nodeConflict.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            await signRepoCreate({
              nodeOrigin: nodeConflict.origin,
              name: 'split',
              owner: alice,
              branch: 'main',
              project,
              releaseBranch: 'main',
              policy: p1,
            }),
          ),
        })
      ).status,
    ).toBe(201)

    // Save Alice's original rotation key BEFORE advancing so we can craft a genuine L1 fork!
    const aliceOrigEntry0 = alice.log[0]!
    const aliceOrigRotKey = alice.rot

    const rivalX = await buildSignedRotation({
      project,
      branch: 'main',
      effectiveAfter: null,
      from: 0,
      chain: p1.id,
      version: 2,
      previousRotation: null,
      previousPolicy: p1.id,
      next: { owners: policyOrder([carol.person]), threshold: 1, version: 2, chain: p1.id },
      newOwnerSigners: [carol],
    })
    const rivalY = await buildSignedRotation({
      project,
      branch: 'main',
      effectiveAfter: null,
      from: 0,
      chain: p1.id,
      version: 2,
      previousRotation: null,
      previousPolicy: p1.id,
      next: { owners: policyOrder([dave.person]), threshold: 1, version: 2, chain: p1.id },
      newOwnerSigners: [dave],
    })

    await anchorInLog(alice, [{ id: rivalX.id, slot: rivalX.slot }])
    await anchorInLog(bob, [{ id: rivalY.id, slot: rivalY.slot }])

    // Submit rival X (valid) then rival Y (creates conflict -> stored & served!)
    expect(
      (
        await fetch(`${nodeConflict.url}/api/v1/repos/split/owners`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            record: encodeBase64(rivalX.bytes),
            logs: [toWireLog(alice.log), toWireLog(carol.log)],
          }),
        })
      ).status,
    ).toBe(201)

    const conflictPost = await fetch(`${nodeConflict.url}/api/v1/repos/split/owners`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ record: encodeBase64(rivalY.bytes), logs: [toWireLog(bob.log), toWireLog(dave.log)] }),
    })
    expect(conflictPost.status).toBe(201)
    const conflictBody = (await conflictPost.json()) as { status: string; version: number; ids: string[] }
    expect(conflictBody.status).toBe('conflict')
    expect(conflictBody.version).toBe(2)
    expect(conflictBody.ids).toEqual([rivalX.id, rivalY.id].toSorted())

    // /meta reports conflict AND access files + branch-add FAIL CLOSED (even genesis owner Alice is denied during conflict!)
    const metaBeforeFollow = (await (await fetch(`${nodeConflict.url}/api/v1/repos/split/meta`)).json()) as {
      current: null
      conflict?: { version: number; ids: string[] }
    }
    expect(metaBeforeFollow.current).toBeNull()
    expect(metaBeforeFollow.conflict).toMatchObject({ version: 2, previousPolicy: p1.id })
    expect(metaBeforeFollow.conflict?.ids).toEqual([rivalX.id, rivalY.id].toSorted())

    const conflictOwnersFile = readFileSync(join(dataDir, 'git', 'split.git', 'xpscapes-owners'), 'utf8')
    expect(conflictOwnersFile.trim()).toBe('')

    // Incoming owner Carol rotating her key log during conflict must keep xpscapes-owners fail-closed (never resurrect genesis).
    const carolDev2 = testKey('sk-ed25519')
    const carolNextRot = testKey('sk-ed25519')
    const carolEntry1 = await rotation(
      carol.log.at(-1)!,
      carol.log.length,
      carol.rot,
      [carol.dev, carolDev2],
      [carolNextRot],
      {
        suites: [HW_SUITE],
      },
    )
    carol.rot = carolNextRot
    carol.log = [...carol.log, carolEntry1]
    expect(
      (
        await fetch(`${nodeConflict.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWireLog(carol.log) }),
        })
      ).status,
    ).toBe(200)
    expect(readFileSync(join(dataDir, 'git', 'split.git', 'xpscapes-owners'), 'utf8').trim()).toBe('')

    const genesisBranchWhileConflicted = await fetch(`${nodeConflict.url}/api/v1/repos/split/branches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        await signRepoBranch({
          nodeOrigin: nodeConflict.origin,
          repo: 'split',
          owner: alice,
          branch: 'blocked',
          project: 'project1:split-blocked',
          releaseBranch: 'blocked',
          policy: p1,
        }),
      ),
    })
    expect(genesisBranchWhileConflicted.status).toBe(403)

    // Take a /data backup BEFORE operator picks rivalY so we verify external /keys `branchFollows` survives `/data` restore!
    const preFollowBackup = join(workDir, 'pre-follow-backup')
    createNodeBackup(dataDir, preFollowBackup)

    // Local operator runs admin.ts `follow split main <rivalY.id>` -> writes external `/keys` pins!
    const followOut = (await runNodeAdminCommand(['follow', 'split', 'main', rivalY.id], { dataDir, keyPath })) as {
      ok: boolean
      follow: string[]
      current: { rotation: string; version: number }
    }
    expect(followOut.ok).toBe(true)
    expect(followOut.follow).toEqual([rivalY.id])
    expect(followOut.current.rotation).toBe(rivalY.id)

    const metaAfterFollow = (await (await fetch(`${nodeConflict.url}/api/v1/repos/split/meta`)).json()) as {
      current: { rotation: string; version: number; follow: string[] }
    }
    expect(metaAfterFollow.current.rotation).toBe(rivalY.id)
    expect(metaAfterFollow.current.follow).toEqual([rivalY.id])

    // Incoming active owner Dave (not in genesis p1) rotates his key log -> xpscapes-signers refreshes immediately before HTTP returns.
    const daveDev2 = testKey('sk-ed25519')
    const daveNextRot = testKey('sk-ed25519')
    const daveEntry1 = await rotation(
      dave.log.at(-1)!,
      dave.log.length,
      dave.rot,
      [dave.dev, daveDev2],
      [daveNextRot],
      {
        suites: [HW_SUITE],
      },
    )
    dave.rot = daveNextRot
    dave.log = [...dave.log, daveEntry1]
    expect(
      (
        await fetch(`${nodeConflict.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWireLog(dave.log) }),
        })
      ).status,
    ).toBe(200)
    const signersAfterDaveRot = readFileSync(join(dataDir, 'git', 'split.git', 'xpscapes-signers'), 'utf8')
    expect(signersAfterDaveRot).toContain(daveDev2.publicKey)
    expect(readFileSync(join(dataDir, 'git', 'split.git', 'xpscapes-owners'), 'utf8').trim()).toBe(
      `refs/heads/main ${dave.person}`,
    )

    // Restore older `/data` backup while keeping `/keys` intact -> operator follow choice SURVIVES!
    restoreNodeBackup(preFollowBackup, dataDir, { force: true })
    const metaAfterRestore = (await (await fetch(`${nodeConflict.url}/api/v1/repos/split/meta`)).json()) as {
      current: { rotation: string; follow: string[] }
    }
    expect(metaAfterRestore.current.rotation).toBe(rivalY.id)
    expect(metaAfterRestore.current.follow).toEqual([rivalY.id])

    // L1 key-log fork test: craft a diverging entry 1 for Alice using `aliceOrigRotKey`!
    const altDev = testKey('sk-ed25519')
    const altNextRot = testKey('sk-ed25519')
    const forkedEntry1 = await rotation(aliceOrigEntry0, 1, aliceOrigRotKey, [altDev], [altNextRot], {
      suites: [HW_SUITE],
    })
    const forkedLog: Signed[] = [aliceOrigEntry0, forkedEntry1]
    const forkedVerified = await verifyLog(forkedLog)
    expect(forkedVerified.status).toBe('valid')
    const forkedHead = forkedVerified.status === 'valid' ? forkedVerified.state.head : ''

    const forkRes = await fetch(`${nodeConflict.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: toWireLog(forkedLog) }),
    })
    expect(forkRes.status).toBe(409)

    // Stored identity STILL has Alice's first-seen head; GET /owners reports `forked: [{ person, at: 1 }]` without serving ignored copy!
    const storedAlice = (await (
      await fetch(`${nodeConflict.url}/api/v1/identities/${encodeURIComponent(alice.person)}`)
    ).json()) as { head: string }
    expect(storedAlice.head).toBe(alice.head)

    const ownersGet = (await (await fetch(`${nodeConflict.url}/api/v1/repos/split/owners?branch=main`)).json()) as {
      forked: Array<{ person: string; at: number }>
      logs: Array<Array<{ bytes: string }>>
    }
    expect(ownersGet.forked).toEqual([{ person: alice.person, at: 1 }])

    // Local operator runs admin.ts `replace-log <alice> --head <forkedHead>` -> replaces stored log cleanly!
    const replaceOut = (await runNodeAdminCommand(['replace-log', alice.person, '--head', forkedHead], {
      dataDir,
      keyPath,
    })) as { ok: boolean; previousHead: string; newHead: string; firstDifferingEntry: number }
    expect(replaceOut.ok).toBe(true)
    expect(replaceOut.previousHead).toBe(alice.head)
    expect(replaceOut.newHead).toBe(forkedHead)
    expect(replaceOut.firstDifferingEntry).toBe(1)

    const storedAliceAfter = (await (
      await fetch(`${nodeConflict.url}/api/v1/identities/${encodeURIComponent(alice.person)}`)
    ).json()) as { head: string }
    expect(storedAliceAfter.head).toBe(forkedHead)
  })

  it('blocks HTTP 302 SSRF redirects and oversized streams in peer-fetch / federation', async () => {
    redirectServer = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302
        res.setHeader('Location', 'http://127.0.0.1/internal')
        res.end()
        return
      }
      if (req.url === '/huge') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ pad: 'x'.repeat(128 * 1024) }))
        return
      }
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((resolve) => redirectServer!.listen(0, '127.0.0.1', () => resolve()))
    const addr = redirectServer.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${addr.port}`

    await expect(fetchPeerJson(`${baseUrl}/redirect`)).rejects.toThrow()
    await expect(fetchPeerJson(`${baseUrl}/huge`, { maxBytes: 1024 })).rejects.toThrow()
  })
})
