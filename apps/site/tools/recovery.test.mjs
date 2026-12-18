import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startNode } from '../../node/src/app.ts'
import { ReposRepo } from '../../node/src/modules/repos/_repo/repos-repo.ts'
import { ReleasesRepo } from '../../node/src/modules/releases/_repo/releases-repo.ts'
import { directoryFiles, iso, jsonFile } from '../src/lib/testing/statement.mjs'
import { archive, iris } from '../src/modules/docs/_domain/iris.ts'
import sample from '../src/modules/docs/_domain/sample.json' with { type: 'json' }
import { nodeApi } from '../src/modules/explore/_services/node-api.ts'
import { readCatalog } from '../src/modules/explore/_services/catalog.ts'
import { recover, verifyRegistry } from '../src/modules/explore/_services/recovery.ts'

const { data, id: manifest } = await archive(iris())
const { project, branch, policy } = sample.trust
const repo = 'iris.git'

// Use the production challenge, catalog and release handlers. No network service or identity outside this test.
test('recover Iris over HTTP after stopping the first of two actual nodes', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'xp-recovery-'))
  const running = new Set()
  async function host(id) {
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
    const releaseHex = sample.id.slice(6)
    const entry = {
      id: sample.id,
      releaseHex,
      branch: 'scape/iris',
      project,
      releaseBranch: branch,
      manifest,
      manifestHex: manifest.slice(7),
      sequence: 0,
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
      proof: sample.proof,
      trust: sample.trust,
    })
    releases.saveIndex({ repo: name, latest: entry, releases: [entry] })
    return node
  }

  try {
    const a = await host('first')
    const b = await host('second')
    const signal = AbortSignal.timeout(10000)
    const listing = (await readCatalog(b.url, signal)).repos[0]
    const { report, offered } = await nodeApi(b.url, signal).ownership(listing.name, listing.branches[0])
    assert.deepEqual(report, { status: 'current', version: 1, policy: policy.id, rotation: null, operatorChoices: [] })
    assert.deepEqual(offered, { changes: [], logs: [] })
    const files = await directoryFiles([a, b].map((node) => ({ nodeKey: node.nodeKey, originHint: node.origin })))
    const directory = await verifyRegistry(files)
    const input = {
      files,
      registryId: directory.id,
      releaseId: sample.id,
      keys: directory.nodes.map((n) => n.nodeKey),
      trust: jsonFile(sample.trust),
    }
    const updates = []
    const before = await recover(input, (step) => updates.push(step))
    assert.equal(before.origin, a.origin)
    assert.ok(updates.every((step) => step.nodeKey === a.nodeKey))
    await a.stop()
    running.delete(a)
    updates.length = 0
    const after = await recover(input, (step) => updates.push(step))
    assert.equal(updates[0].nodeKey, a.nodeKey)
    assert.equal(after.origin, b.origin)
    assert.equal(after.original.approval.id, sample.id)
    assert.equal(after.original.id, before.original.id)
    assert.deepEqual(await after.source.file.arrayBuffer(), await before.source.file.arrayBuffer())
  } finally {
    await Promise.all([...running].map((node) => node.stop()))
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  }
})
