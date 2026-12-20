import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startNode } from '../../node/src/app.ts'
import { ReposRepo } from '../../node/src/modules/repos/_repo/repos-repo.ts'
import { ReleasesRepo } from '../../node/src/modules/releases/_repo/releases-repo.ts'
import { iso, jsonFile } from '../src/lib/testing/statement.mjs'
import { scopedDirectoryFiles } from '../src/lib/testing/scoped-statement.mjs'
import { archive, iris } from '../src/modules/docs/_domain/iris.ts'
import sample from '../src/modules/docs/_domain/sample.json' with { type: 'json' }
import { nodeApi } from '../src/modules/explore/_services/node-api.ts'
import { readCatalog } from '../src/modules/explore/_services/catalog.ts'
import { examine } from '../src/modules/explore/_services/inspect.ts'
import { recover, verifyRegistry, checkServerOwners } from '../src/modules/explore/_services/recovery.ts'

import { testKey } from '../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import {
  Person,
  firstStep,
  change,
  firstPolicy,
  stepOf,
} from '../../../packages/protocol/src/modules/release/_domain/rotation.testing.ts'
import { encodeRelease, RELEASE_NAMESPACE } from '../../../packages/protocol/src/modules/release/_domain/release.ts'
import { recordId } from '../../../packages/protocol/src/modules/release/_domain/record.ts'
import { trustToJson } from '../../../packages/scape-core/src/modules/package/_domain/proof.ts'

const { data, id: manifest } = await archive(iris())
const repo = 'iris.git'

// Use the production challenge, catalog, owner and release handlers on temporary loopback servers.
function hosts(t) {
  const folder = mkdtempSync(join(tmpdir(), 'xp-recovery-'))
  const running = new Set()
  async function host(id, fixture = sample) {
    const { project, branch, policy } = fixture.trust
    const dataDir = join(folder, id)
    const node = await startNode({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      origin: '',
      nodeKeyPath: join(folder, id + '.pem'),
      tlsCertPath: '',
      tlsKeyPath: '',
      pinnedOperator: policy.owners[0],
      rateLimitPerMinute: 60,
    })
    running.add(node)
    const name = 'iris'
    const createdAt = iso(-2000)
    new ReposRepo(dataDir).save({
      name,
      repoFile: repo,
      branch: 'scape/iris',
      project,
      releaseBranch: branch,
      policy,
      owner: policy.owners[0],
      createdAt,
    })
    const releases = new ReleasesRepo(dataDir)
    const releaseHex = fixture.id.slice(6)
    const entry = {
      id: fixture.id,
      releaseHex,
      branch: 'scape/iris',
      project,
      releaseBranch: branch,
      manifest,
      manifestHex: manifest.slice(7),
      sequence: 0,
      policy: policy.id,
      rotation: null,
      previous: null,
      expressions: [],
      title: 'Iris',
      publishedAt: createdAt,
      scapeBytes: data.length,
    }
    releases.saveReleaseArtifacts({
      repo: name,
      releaseHex,
      packageBytes: data,
      proof: fixture.proof,
      trust: fixture.trust,
    })
    releases.saveIndex({ repo: name, latest: entry, releases: [entry] })
    return node
  }

  t.after(async () => {
    await Promise.all([...running].map((node) => node.stop()))
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  return { host, running }
}

test('recover Iris over HTTP after stopping the first of two actual nodes', async (t) => {
  const { host, running } = hosts(t)
  const { policy } = sample.trust
  const a = await host('first')
  const b = await host('second')
  const signal = AbortSignal.timeout(10000)
  const listing = (await readCatalog(b.url, signal)).repos[0]
  const { report, offered } = await nodeApi(b.url, signal).ownership(listing.name, listing.branches[0])
  assert.deepEqual(report, { status: 'current', version: 1, policy: policy.id, rotation: null, operatorChoices: [] })
  assert.deepEqual(offered, { changes: [], logs: [] })
  const scoped = await scopedDirectoryFiles([a, b].map((node) => ({ nodeKey: node.nodeKey, originHint: node.origin })))
  const opts = { bootstrap: scoped.bootstrapHex }
  const files = { file: scoped.file, proof: scoped.proof, evidence: scoped.evidence }
  const directory = await verifyRegistry(files, opts)
  const input = {
    files,
    registryId: directory.id,
    releaseId: sample.id,
    keys: directory.nodes.map((n) => n.nodeKey),
    trust: jsonFile(sample.trust),
  }
  const updates = []
  const before = await recover(input, (step) => updates.push(step), opts)
  assert.equal(before.origin, a.origin)
  assert.ok(updates.every((step) => step.nodeKey === a.nodeKey))
  await a.stop()
  running.delete(a)
  updates.length = 0
  const after = await recover(input, (step) => updates.push(step), opts)
  assert.equal(updates[0].nodeKey, a.nodeKey)
  assert.equal(after.origin, b.origin)
  assert.equal(after.original.approval.id, sample.id)
  assert.equal(after.original.id, before.original.id)
  assert.deepEqual(await after.source.file.arrayBuffer(), await before.source.file.arrayBuffer())
})

test('real node ownership changes apply to later releases while a saved release still shows its original signer', async (t) => {
  const { host } = hosts(t)
  const project = 'project1:iris',
    branch = 'main'
  const jane = await Person.make('Jane', [testKey('sk-ed25519')])
  const ben = await Person.make('Ben', [testKey('sk-ed25519')])
  const first = await firstPolicy([jane], 1)
  const claim = encodeRelease({
    v: 1,
    kind: 'release',
    project,
    branch,
    manifest,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    previous: null,
    sequence: 0,
    policy: first.id,
    signers: [{ person: jane.id, keylog: await jane.head() }],
  })
  const id = await recordId('stmt1', claim)
  const device = jane.devices[0]
  const proof = {
    bytes: Buffer.from(claim).toString('base64'),
    signatures: [{ person: jane.id, key: device.publicKey, signature: await device.sign(claim, RELEASE_NAMESPACE) }],
  }
  const initial = {
    project,
    branch,
    policy: first,
    logs: [jane.snap()],
    changes: [],
    follow: [],
    root: null,
    heads: [],
  }
  const trust = JSON.parse(trustToJson(initial))
  const node = await host('transfer', { id, trust, proof })
  const move = await change({
    project,
    branch,
    before: firstStep(first),
    owners: [ben],
    threshold: 1,
    from: 1,
    effectiveAfter: id,
  })
  await jane.anchor(move)
  const offered = JSON.parse(trustToJson({ ...initial, logs: [jane.snap(), ben.snap()], changes: [move.bytes] }))
  const posted = await fetch(node.url + '/api/v1/repos/iris/owners', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ record: offered.changes[0], logs: offered.logs }),
  })
  assert.equal(posted.status, 201, await posted.text())
  const scoped = await scopedDirectoryFiles([{ nodeKey: node.nodeKey, originHint: node.origin }])
  const opts = { bootstrap: scoped.bootstrapHex }
  const files = { file: scoped.file, proof: scoped.proof, evidence: scoped.evidence }
  const input = {
    files,
    registryId: (await verifyRegistry(files, opts)).id,
    keys: [node.nodeKey],
    releaseId: id,
    trust: jsonFile(trust),
  }
  const listing = (await readCatalog(node.url, AbortSignal.timeout(10000))).repos[0]
  const report = await nodeApi(node.url, AbortSignal.timeout(10000)).ownership(listing.name, listing.branches[0])
  assert.equal(report.report.version, 2)
  assert.equal(report.report.rotation, move.id)
  assert.equal(report.offered.changes.length, 1)
  assert.equal(report.offered.logs.length, 2)
  const review = await checkServerOwners(input, () => {}, opts)
  assert.equal(review.walk.status, 'valid')
  assert.equal(review.changes[0].id, move.id)
  const result = await recover({ ...input, trust: review.file }, () => {}, opts)
  const approval = result.original.approval
  assert.equal(approval.owners.version, 1)
  assert.equal(approval.owners.applied, first.id)
  const saved = JSON.parse(await approval.next.text())
  assert.deepEqual(saved.checkpoint, { id, sequence: 0, rotation: null, segment: null })
  assert.deepEqual(saved.changes, offered.changes)
  assert.deepEqual(saved.follow, [])

  // Now check the very next release locally. The same files have a different signer.
  const nextPolicy = (await stepOf(move)).policy.id
  const nextClaim = encodeRelease({
    v: 1,
    kind: 'release',
    project,
    branch,
    manifest,
    commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
    previous: id,
    sequence: 1,
    policy: nextPolicy,
    policyRotation: move.id,
    policyVersion: 2,
    signers: [{ person: ben.id, keylog: await ben.head() }],
  })
  const nextDevice = ben.devices[0]
  const nextProof = jsonFile({
    bytes: Buffer.from(nextClaim).toString('base64'),
    signatures: [
      { person: ben.id, key: nextDevice.publicKey, signature: await nextDevice.sign(nextClaim, RELEASE_NAMESPACE) },
    ],
  })
  const source = { file: result.source.file, pin: manifest }
  await assert.rejects(examine(source, { proof: nextProof, trust: input.trust }))
  const copied = await examine(source, { proof: nextProof, trust: approval.next })
  assert.equal(copied.approval.owners.version, 2)
  assert.equal(copied.approval.owners.first, first.id)
  assert.equal(copied.approval.owners.applied, nextPolicy)
  assert.equal(copied.approval.owners.rotation, move.id)
  assert.equal(copied.approval.freshness, 'next')
  const nextFile = JSON.parse(await copied.approval.next.text())
  assert.deepEqual(nextFile.checkpoint, { id: copied.approval.id, sequence: 1, rotation: move.id, segment: null })
  await assert.rejects(
    examine(source, { proof: result.source.proof, trust: copied.approval.next }),
    /rolls back the ownership policy version/i,
  )
})
