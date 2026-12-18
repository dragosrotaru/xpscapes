import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord } from '@xpscapes/protocol/record'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })

import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { createNodeBackup } from './modules/backup/_services/backup-service.ts'
import { parsePeerList, PeerMirrorScheduler } from './modules/federation/_services/scheduler.ts'
import {
  NODE_OPERATOR_NAMESPACE,
  verifyNodeChallengeResponse,
  type NodeChallengeResponse,
} from './modules/operator/_domain/node-identity.ts'

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

describe('Wave 3B-2 node cryptographic identity (nodeKey), liveness challenge, operator statement, and mirror scheduler', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-operator-'))
  const cleanupNodes: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanupNodes.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('refuses storing nodeKey inside dataDir, keeps default key outside backups with 0600, and persists nodeKey across restarts', async () => {
    const dataDir = join(workDir, 'node-keys-test')
    await expect(
      startNode({
        dataDir,
        nodeKeyPath: join(dataDir, 'inside.pem'),
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/OUTSIDE dataDir/)

    const keyPath = join(workDir, 'external-node-key.pem')
    const first = await startNode({ dataDir, nodeKeyPath: keyPath, host: '127.0.0.1', port: 0 })
    const keyId1 = first.nodeKey
    expect(keyId1).toMatch(/^nodekey1:[0-9a-f]{64}$/)
    expect(statSync(keyPath).mode & 0o777).toBe(0o600)
    await first.stop()

    // Backup snapshot of dataDir NEVER contains the external node private key!
    const backup = createNodeBackup(dataDir, join(workDir, 'backup-out'))
    expect(backup.files.some((f) => f.path.includes('node-key') || f.path.endsWith('.pem'))).toBe(false)

    // Restart loads the exact same cryptographic nodeKey
    const second = await startNode({ dataDir, nodeKeyPath: keyPath, host: '127.0.0.1', port: 0 })
    cleanupNodes.push(second)
    expect(second.nodeKey).toBe(keyId1)
  })

  it('signs fresh client nonces on POST /api/v1/challenge and rejects replay, wrong origin, or bad nonces', async () => {
    const node = await startNode({ dataDir: join(workDir, 'challenge-node'), host: '127.0.0.1', port: 0 })
    cleanupNodes.push(node)

    const health = (await (await fetch(`${node.url}/api/v1/health`)).json()) as {
      nodeKey: string
      publicKeySpkiBase64: string
      capabilities: string[]
    }
    expect(health.nodeKey).toBe(node.nodeKey)
    expect(health.publicKeySpkiBase64).toBe(node.publicKeySpkiBase64)
    expect(health.capabilities).toEqual(expect.arrayContaining(['node-identity-challenge', 'node-operator-statement']))

    // Short / invalid nonces rejected (400)
    expect(
      (
        await fetch(`${node.url}/api/v1/challenge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nonce: 'too-short' }),
        })
      ).status,
    ).toBe(400)

    const nonce = 'nonce_2026_fresh_challenge_0123456789abcdef'
    const res = await fetch(`${node.url}/api/v1/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    })
    expect(res.status).toBe(200)
    const challenge = (await res.json()) as NodeChallengeResponse

    const verified = verifyNodeChallengeResponse(challenge, {
      expectedNodeKey: node.nodeKey,
      expectedNonce: nonce,
      expectedOrigin: node.origin,
    })
    expect(verified.nodeKey).toBe(node.nodeKey)
    expect(verified.origin).toBe(node.origin)

    // Replay against a different nonce MUST fail!
    expect(() =>
      verifyNodeChallengeResponse(challenge, {
        expectedNodeKey: node.nodeKey,
        expectedNonce: 'different_nonce_9999999999999999',
        expectedOrigin: node.origin,
      }),
    ).toThrow(/nonce mismatch/)

    // Wrong expectedNodeKey MUST fail!
    expect(() =>
      verifyNodeChallengeResponse(challenge, {
        expectedNodeKey: 'nodekey1:' + '0'.repeat(64),
        expectedNonce: nonce,
        expectedOrigin: node.origin,
      }),
    ).toThrow(/does not match/)
  })

  it('verifies and serves hardware-signed xpscapes-node-operator@1 statements and refuses forged/expired ones', async () => {
    const node = await startNode({ dataDir: join(workDir, 'operator-node'), host: '127.0.0.1', port: 0 })
    cleanupNodes.push(node)

    expect((await fetch(`${node.url}/api/v1/operator`)).status).toBe(404)

    const opSk = testKey('sk-ed25519')
    const opLog = [await inception([opSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const checked = await verifyLog(opLog)
    if (checked.status !== 'valid') throw new Error('Invalid test log')
    const opPerson = checked.state.person
    const opHead = checked.state.head

    expect(
      (
        await fetch(`${node.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWire(opLog) }),
        })
      ).status,
    ).toBe(201)

    const now = new Date()
    const validBytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 0,
      previous: null,
      nodeKey: node.nodeKey,
      originHint: node.origin,
      operator: opPerson,
      roles: ['seed', 'git', 'releases', 'expressions', 'vault'],
      region: 'us-east',
      since: now.toISOString(),
      expires: new Date(now.getTime() + 90 * 86_400_000).toISOString(),
    })

    // Strict verify-before-parse: unparseable garbage with forged signature MUST fail with 403 (not 400 parse error)!
    const garbageBytes = new Uint8Array([0xff, 0x00, 0x01, 0xfe])
    expect(
      (
        await fetch(`${node.url}/api/v1/operator`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(garbageBytes),
            signer: {
              key: opSk.publicKey,
              keylog: opHead,
              signature: '-----BEGIN SSH SIGNATURE-----\nnot-valid\n-----END SSH SIGNATURE-----',
            },
          }),
        })
      ).status,
    ).toBe(403)

    // Forged signer key -> 403
    const imposter = testKey('sk-ed25519')
    expect(
      (
        await fetch(`${node.url}/api/v1/operator`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(validBytes),
            signer: {
              key: imposter.publicKey,
              keylog: opHead,
              signature: imposter.sign(validBytes, NODE_OPERATOR_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(403)

    // Expired statement -> 400
    const expiredBytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 0,
      previous: null,
      nodeKey: node.nodeKey,
      originHint: node.origin,
      operator: opPerson,
      roles: ['git'],
      region: 'us-east',
      since: '2025-01-01T00:00:00.000Z',
      expires: '2025-02-01T00:00:00.000Z',
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/operator`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(expiredBytes),
            signer: {
              key: opSk.publicKey,
              keylog: opHead,
              signature: opSk.sign(expiredBytes, NODE_OPERATOR_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(400)

    // Valid hardware-signed statement -> 201 and surfaced in /api/v1/operator + /api/v1/health
    const postRes = await fetch(`${node.url}/api/v1/operator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(validBytes),
        signer: {
          key: opSk.publicKey,
          keylog: opHead,
          signature: opSk.sign(validBytes, NODE_OPERATOR_NAMESPACE),
        },
      }),
    })
    expect(postRes.status).toBe(201)

    const getRes = await fetch(`${node.url}/api/v1/operator`)
    expect(getRes.status).toBe(200)
    const stored = (await getRes.json()) as {
      id: string
      record: { sequence: number; operator: string; nodeKey: string; region: string }
    }
    expect(stored.record.sequence).toBe(0)
    expect(stored.record.operator).toBe(opPerson)
    expect(stored.record.nodeKey).toBe(node.nodeKey)
    expect(stored.record.region).toBe('us-east')

    // Monotonic sequence enforcement (FACT-10): replaying seq 0 MUST fail (409), while seq 1 chained onto seq 0 succeeds (201)!
    expect(
      (
        await fetch(`${node.url}/api/v1/operator`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(validBytes),
            signer: {
              key: opSk.publicKey,
              keylog: opHead,
              signature: opSk.sign(validBytes, NODE_OPERATOR_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(409)

    const seq1Bytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 1,
      previous: stored.id,
      nodeKey: node.nodeKey,
      originHint: node.origin,
      operator: opPerson,
      roles: ['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'],
      region: 'us-east',
      since: now.toISOString(),
      expires: new Date(now.getTime() + 120 * 86_400_000).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/operator`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(seq1Bytes),
            signer: {
              key: opSk.publicKey,
              keylog: opHead,
              signature: opSk.sign(seq1Bytes, NODE_OPERATOR_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    // DR-11: Missing /keys file when an operator statement already exists MUST refuse silent regeneration!
    const lostKeyData = join(workDir, 'operator-node')
    await node.stop()
    await expect(
      startNode({
        dataDir: lostKeyData,
        nodeKeyPath: join(workDir, 'missing-key-never-created.pem'),
        host: '127.0.0.1',
        port: 0,
      }),
    ).rejects.toThrow(/missing.*already binds/)
  })

  it('parses peer lists cleanly and isolates failing peers during scheduled mirror cycles', async () => {
    expect(parsePeerList('https://a.example, https://b.example\n# comment\nhttps://a.example')).toEqual([
      'https://a.example',
      'https://b.example',
    ])
    expect(parsePeerList('["https://c.example", "https://d.example"]')).toEqual([
      'https://c.example',
      'https://d.example',
    ])

    const scheduler = new PeerMirrorScheduler({
      peers: ['https://good.example', 'https://down.example'],
      intervalMs: 60_000,
      syncPeer: async (peer) => {
        if (peer.includes('down')) throw new Error('connection refused')
        return { peer, results: [], errors: [] }
      },
    })
    const report = await scheduler.runOnce()
    expect(report.peers.map((p) => p.peer)).toEqual(['https://good.example'])
    expect(report.peerErrors).toEqual([{ peer: 'https://down.example', error: 'connection refused' }])
  })
})
