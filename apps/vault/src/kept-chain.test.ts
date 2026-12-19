import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { change, firstPolicy, firstStep, Person } from '@xpscapes/protocol/rotation/testing'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import { ScapesService } from './modules/scapes/_services/scapes-service.ts'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: b64(e.bytes), signatures: e.signatures }))

async function makePackage(title: string) {
  const enc = new TextEncoder()
  return pack(
    new Map([
      ['scape.pal', enc.encode(`(scape "${title}" :language 2)\n`)],
      ['content/scene.pal', enc.encode('(scene (rings (radius 0.5)))\n')],
    ]),
  )
}

describe('Vault ScapesService kept-chain verification and verified claim fields', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-kept-chain-'))
  const fixtures = new Map<string, { contentType: string; body: Uint8Array | string }>()
  let fixtureServer: Server
  let fixtureUrl = ''
  let vaultApp: RunningVaultApp

  beforeAll(async () => {
    fixtureServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const hit = fixtures.get(path)
      if (!hit) {
        res.statusCode = 404
        res.end('Not found')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', hit.contentType)
      res.end(hit.body)
    })
    await new Promise<void>((resolve, reject) => {
      fixtureServer.once('error', reject)
      fixtureServer.listen(0, '127.0.0.1', () => {
        fixtureServer.off('error', reject)
        resolve()
      })
    })
    const addr = fixtureServer.address() as AddressInfo
    fixtureUrl = `http://127.0.0.1:${addr.port}`
    vaultApp = await startVaultApp({ homeDir: join(workDir, 'vault-http'), host: '127.0.0.1', port: 0 })
  })

  afterAll(async () => {
    await Promise.allSettled([
      vaultApp?.stop(),
      new Promise<void>((resolve, reject) => fixtureServer?.close((err) => (err ? reject(err) : resolve()))),
    ])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('verifies seq 0 of a removed device when laterProofUrls or laterProofs provides retained seq 1, refuses without it, and returns verified commit, sourceTree, and resolves', async () => {
    const laptop = testKey('sk-ed25519')
    const device1 = testKey('sk-ed25519')
    const rot1 = testKey('sk-ed25519')
    const rot2 = testKey('sk-ed25519')

    const entry0 = await inception([laptop, device1], [rot1], ['sk-ssh-ed25519@openssh.com'])
    const v0 = await verifyLog([entry0])
    if (v0.status !== 'valid') throw new Error('Invalid log')
    const person = v0.state.person

    const genesisPolicyBody = { owners: [person], threshold: 1 }
    const genesisPolicy = { id: await policyId(genesisPolicyBody), ...genesisPolicyBody }

    const project = 'project1:11111111111111111111111111111111'
    const branch = 'branch1:main'

    const pkg0 = await makePackage('Kept Release v0')
    const pkg1 = await makePackage('Kept Release v1')
    const commit0 = { algorithm: 'sha1' as const, id: 'a'.repeat(40) }
    const commit1 = { algorithm: 'sha1' as const, id: 'b'.repeat(40) }
    const sourceTree0 = 'tree1:' + 'c'.repeat(64)
    const competingId = 'stmt1:' + 'd'.repeat(64)

    const rel0: Release = {
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: commit0,
      manifest: pkg0.id,
      previous: null,
      sequence: 0,
      policy: genesisPolicy.id,
      sourceTree: sourceTree0,
      signers: [{ person, keylog: v0.state.head }],
    }
    const rel0Bytes = encodeRelease(rel0)
    const rel0Id = await recordId('stmt1', rel0Bytes)

    const rel1: Release = {
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: commit1,
      manifest: pkg1.id,
      previous: rel0Id,
      sequence: 1,
      policy: genesisPolicy.id,
      resolves: [rel0Id, competingId],
      signers: [{ person, keylog: v0.state.head }],
    }
    const rel1Bytes = encodeRelease(rel1)
    const rel1Id = await recordId('stmt1', rel1Bytes)

    const proof0Text = JSON.stringify({
      bytes: b64(rel0Bytes),
      signatures: [{ person, key: device1.publicKey, signature: device1.sign(rel0Bytes, RELEASE_NAMESPACE) }],
    })
    const proof1Text = JSON.stringify({
      bytes: b64(rel1Bytes),
      signatures: [{ person, key: device1.publicKey, signature: device1.sign(rel1Bytes, RELEASE_NAMESPACE) }],
    })

    // Rotate Device 1 OFF retaining ONLY [seq 1] (NOT seq 0!).
    const entry1 = await rotation(entry0, 1, rot1, [laptop], [rot2], {
      retain: [rel1Id],
      suites: ['sk-ssh-ed25519@openssh.com'],
    })
    const trustText = JSON.stringify({
      project,
      branch,
      policy: genesisPolicy,
      logs: [toWire([entry0, entry1])],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })

    fixtures.set('/seq0.scape', { contentType: 'application/octet-stream', body: pkg0.data })
    fixtures.set('/seq0.proof.json', { contentType: 'application/json', body: proof0Text })
    fixtures.set('/seq1.scape', { contentType: 'application/octet-stream', body: pkg1.data })
    fixtures.set('/seq1.proof.json', { contentType: 'application/json', body: proof1Text })
    fixtures.set('/trust.json', { contentType: 'application/json', body: trustText })

    const service = new ScapesService(new CheckpointsRepo(join(workDir, 'vault-direct')))

    // 1. Without laterProofUrls / laterProofs, seq 0 of removed Device 1 is REFUSED (409).
    await expect(
      service.verifyRemoteRelease({
        scapeUrl: `${fixtureUrl}/seq0.scape`,
        proofUrl: `${fixtureUrl}/seq0.proof.json`,
        trustUrl: `${fixtureUrl}/trust.json`,
      }),
    ).rejects.toMatchObject({ status: 409 })

    // 2. With laterProofUrls providing seq 1's proof, seq 0 VERIFIES and exposes verified commit + sourceTree!
    const verifiedSeq0 = await service.verifyRemoteRelease({
      scapeUrl: `${fixtureUrl}/seq0.scape`,
      proofUrl: `${fixtureUrl}/seq0.proof.json`,
      trustUrl: `${fixtureUrl}/trust.json`,
      laterProofUrls: [`${fixtureUrl}/seq1.proof.json`],
    })
    expect(verifiedSeq0).toMatchObject({
      verified: true,
      accepted: false,
      title: 'Kept Release v0',
      project,
      branch,
      policy: genesisPolicy.id,
      releaseId: rel0Id,
      sequence: 0,
      manifest: pkg0.id,
      commit: commit0,
      sourceTree: sourceTree0,
    })
    expect(verifiedSeq0).not.toHaveProperty('resolves')
    expect(verifiedSeq0).not.toHaveProperty('policyVersion')
    expect(verifiedSeq0).not.toHaveProperty('policyRotation')

    // 3. Inline laterProofs also verifies seq 0.
    const verifiedInline = await service.verifyRemoteRelease({
      scapeUrl: `${fixtureUrl}/seq0.scape`,
      proofUrl: `${fixtureUrl}/seq0.proof.json`,
      trustUrl: `${fixtureUrl}/trust.json`,
      laterProofs: [proof1Text],
    })
    expect(verifiedInline.verified).toBe(true)
    expect(verifiedInline.releaseId).toBe(rel0Id)
    expect(verifiedInline.commit).toEqual(commit0)

    // 4. Directly retained seq 1 verifies without laterProofUrls and returns verified commit + resolves!
    const verifiedSeq1 = await service.verifyRemoteRelease({
      scapeUrl: `${fixtureUrl}/seq1.scape`,
      proofUrl: `${fixtureUrl}/seq1.proof.json`,
      trustUrl: `${fixtureUrl}/trust.json`,
    })
    expect(verifiedSeq1).toMatchObject({
      verified: true,
      releaseId: rel1Id,
      sequence: 1,
      commit: commit1,
      resolves: [rel0Id, competingId],
    })

    // 5. HTTP route POST /api/scapes/verify-remote forwards laterProofUrls and returns verified commit + sourceTree.
    const httpRes = await fetch(`${vaultApp.url}/api/scapes/verify-remote`, {
      method: 'POST',
      headers: {
        Origin: vaultApp.url,
        'X-XP-Token': vaultApp.csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scapeUrl: `${fixtureUrl}/seq0.scape`,
        proofUrl: `${fixtureUrl}/seq0.proof.json`,
        trustUrl: `${fixtureUrl}/trust.json`,
        laterProofUrls: [`${fixtureUrl}/seq1.proof.json`],
      }),
    })
    expect(httpRes.status).toBe(200)
    const httpJson = (await httpRes.json()) as Record<string, unknown>
    expect(httpJson).toMatchObject({
      verified: true,
      releaseId: rel0Id,
      commit: commit0,
      sourceTree: sourceTree0,
    })

    // Even a complete, correctly signed second release cannot replace the one selected by the reader.
    const saved = new CheckpointsRepo(join(workDir, 'vault-http'))
    const selected = { id: rel1Id, sequence: 1, project, branch, manifest: pkg1.id }
    const request = (expected: unknown, accept: unknown = true) =>
      fetch(vaultApp.url + '/api/scapes/verify-remote', {
        method: 'POST',
        headers: { Origin: vaultApp.url, 'X-XP-Token': vaultApp.csrfToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scapeUrl: fixtureUrl + '/seq1.scape',
          proofUrl: fixtureUrl + '/seq1.proof.json',
          trustUrl: fixtureUrl + '/trust.json',
          expected,
          accept,
        }),
      })
    for (const patch of [
      { id: rel0Id },
      { sequence: 0 },
      { project: 'other' },
      { branch: 'other' },
      { manifest: pkg0.id },
    ]) {
      expect((await request({ ...selected, ...patch })).status).toBe(409)
      expect(saved.get(project, branch)).toBeNull()
    }
    for (const malformed of [
      null,
      [],
      { id: rel1Id },
      { ...selected, id: 'unknown' },
      { ...selected, sequence: -1 },
      { ...selected, other: 'x' },
    ]) {
      expect((await request(malformed)).status).toBe(400)
    }
    expect((await request(selected, 'false')).status).toBe(400)
    expect(saved.get(project, branch)).toBeNull()
    expect((await request(selected)).status).toBe(200)
    const checkpoint = saved.get(project, branch)
    expect(checkpoint?.id).toBe(rel1Id)
    expect((await request({ ...selected, id: rel0Id })).status).toBe(409)
    expect(saved.get(project, branch)).toEqual(checkpoint)

    // 6. Strict input validation: unsafe non-loopback http URL, both options together, and >1024 cap are refused (400).
    await expect(
      service.verifyRemoteRelease({
        scapeUrl: `${fixtureUrl}/seq0.scape`,
        proofUrl: `${fixtureUrl}/seq0.proof.json`,
        trustUrl: `${fixtureUrl}/trust.json`,
        laterProofUrls: ['http://evil.example/seq1.proof.json'],
      }),
    ).rejects.toMatchObject({ status: 400 })

    await expect(
      service.verifyRemoteRelease({
        scapeUrl: `${fixtureUrl}/seq0.scape`,
        proofUrl: `${fixtureUrl}/seq0.proof.json`,
        trustUrl: `${fixtureUrl}/trust.json`,
        laterProofUrls: [`${fixtureUrl}/seq1.proof.json`],
        laterProofs: [proof1Text],
      }),
    ).rejects.toMatchObject({ status: 400 })

    await expect(
      service.verifyRemoteRelease({
        scapeUrl: `${fixtureUrl}/seq0.scape`,
        proofUrl: `${fixtureUrl}/seq0.proof.json`,
        trustUrl: `${fixtureUrl}/trust.json`,
        laterProofUrls: Array.from({ length: 1025 }, () => `${fixtureUrl}/seq1.proof.json`),
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('verifies a first release under new owners, saves the applied policy and exports the first policy', async () => {
    const A = await Person.make('A')
    const C = await Person.make('C')
    const project = 'project1:22222222222222222222222222222222'
    const branch = 'branch1:rotated'
    const first = await firstPolicy([A], 1)
    const X = await change({ before: firstStep(first), owners: [A, C], threshold: 1, from: 0, project, branch })
    await A.anchor(X)
    const pkg = await makePackage('Policy v2 Release')

    const relBytes = encodeRelease({
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: { algorithm: 'sha256', id: 'f'.repeat(64) },
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: await policyId(X.record.next),
      policyVersion: 2,
      policyRotation: X.id,
      signers: [{ person: A.id, keylog: await A.head() }],
    })
    const device = A.devices[0]!
    const proofText = JSON.stringify({
      bytes: b64(relBytes),
      signatures: [{ person: A.id, key: device.publicKey, signature: await device.sign(relBytes, RELEASE_NAMESPACE) }],
    })
    const trustText = JSON.stringify({
      project,
      branch,
      policy: first,
      logs: [toWire(A.snap()), toWire(C.snap())],
      changes: [b64(X.bytes)],
      follow: [],
      root: null,
      heads: [],
    })

    fixtures.set('/v2.scape', { contentType: 'application/octet-stream', body: pkg.data })
    fixtures.set('/v2.proof.json', { contentType: 'application/json', body: proofText })
    fixtures.set('/v2.trust.json', { contentType: 'application/json', body: trustText })

    const checkpoints = new CheckpointsRepo(join(workDir, 'vault-v2'))
    const service = new ScapesService(checkpoints)
    const input = {
      scapeUrl: `${fixtureUrl}/v2.scape`,
      proofUrl: `${fixtureUrl}/v2.proof.json`,
      trustUrl: `${fixtureUrl}/v2.trust.json`,
    }
    const reviewed = await service.verifyRemoteRelease(input)
    expect(reviewed.first).toBe(first.id)
    expect(reviewed.changes[0]?.id).toBe(X.id)
    expect(reviewed.policyVersion).toBe(2)
    expect(reviewed.accepted).toBe(false)
    await expect(service.verifyRemoteRelease({ ...input, first: reviewed.policy, accept: true })).rejects.toMatchObject(
      { status: 409 },
    )
    expect(checkpoints.get(project, branch)).toBeNull()
    const accepted = await service.verifyRemoteRelease({ ...input, first: reviewed.first, accept: true })
    expect(accepted.portableTrust).toMatchObject({
      policy: first,
      follow: [],
      changes: [b64(X.bytes)],
      root: null,
      heads: [],
      checkpoint: { rotation: X.id, segment: null, sequence: 0, id: accepted.releaseId },
    })
    expect(checkpoints.get(project, branch)).toMatchObject({ rotation: X.id, policy: await policyId(X.record.next) })
    expect((await service.verifyRemoteRelease(input)).freshness).toBe('same')
  })
})
