import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyLine, verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId } from '@xpscapes/protocol/policy'
import { encodeRecord } from '@xpscapes/protocol/record'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { inception, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000 })

import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { HOST_GRANT_DEFAULTS, HOST_GRANT_NAMESPACE } from './modules/grants/_domain/grant.ts'
import { NODE_OPERATOR_NAMESPACE } from './modules/operator/_domain/node-identity.ts'
import { NODE_TOMBSTONE_NAMESPACE } from './modules/operator/_domain/tombstone.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'
import { VAULT_PUT_NAMESPACE } from './modules/vault/_domain/vault-auth.ts'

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

async function makePerson(dir: string, label: string) {
  const sk = testKey('sk-ed25519')
  const rot = testKey('sk-ed25519')
  const gitKey = makeGitKey(dir, `${label}-git`)
  const gitTestKey: TestKey = { publicKey: gitKey.pubLine, sign: (m, ns) => gitKey.sign(m, ns) }
  const log = [await inception([sk, gitTestKey], [rot], ['sk-ssh-ed25519@openssh.com'])]
  const checked = await verifyLog(log)
  if (checked.status !== 'valid') throw new Error(checked.reason)
  return { sk, rot, gitKey, log, person: checked.state.person, head: checked.state.head }
}

async function createRepoPayload(
  origin: string,
  user: Awaited<ReturnType<typeof makePerson>>,
  name: string,
): Promise<Record<string, unknown>> {
  const policyBase = { owners: [user.person], threshold: 1 }
  const policy: OwnerPolicy = { id: await policyId(policyBase), ...policyBase }
  const recordBytes = encodeRecord({
    v: 1,
    kind: 'repo-create',
    node: origin,
    issued: new Date().toISOString(),
    name,
    owner: user.person,
    branch: 'main',
    project: `proj-${name}`,
    releaseBranch: 'main',
    policy,
  })
  return {
    recordBytesBase64: encodeBase64(recordBytes),
    signer: {
      key: user.sk.publicKey,
      keylog: user.head,
      signature: user.sk.sign(recordBytes, REPO_CREATE_NAMESPACE),
    },
  }
}

function putVaultObject(
  nodeUrl: string,
  origin: string,
  user: Awaited<ReturnType<typeof makePerson>>,
  payload: Uint8Array,
) {
  const hex = createHash('sha256').update(payload).digest('hex')
  const id = `cipher1:${hex}`
  const issuedMs = Date.now()
  const authBytes = encodeRecord({
    v: 1,
    kind: 'vault-put',
    node: origin,
    owner: user.person,
    ids: [id],
    issued: new Date(issuedMs).toISOString(),
    expires: new Date(issuedMs + 60_000).toISOString(),
  })
  const authHeader = encodeBase64(
    new TextEncoder().encode(
      JSON.stringify({
        recordBytesBase64: encodeBase64(authBytes),
        signer: {
          key: user.sk.publicKey,
          keylog: user.head,
          signature: user.sk.sign(authBytes, VAULT_PUT_NAMESPACE),
        },
      }),
    ),
  )
  return {
    id,
    response: fetch(`${nodeUrl}/api/v1/vault/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'X-XP-Auth': authHeader },
      body: Buffer.from(payload),
    }),
  }
}

describe('Wave 3C-3 Friend Hosting Grants (xpscapes-host-grant@1) & serialized per-guest quotas', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-grants-'))
  const cleanupNodes: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanupNodes.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('enforces operator-signed grants, repo/byte/object quotas, parallel race serialization, revocation, and read-only grace', async () => {
    expect(HOST_GRANT_DEFAULTS.maxBytes).toBe(512 * 1024 * 1024)
    expect(HOST_GRANT_DEFAULTS.maxRepos).toBe(16)
    expect(HOST_GRANT_DEFAULTS.ttlDays).toBe(90)
    expect(HOST_GRANT_DEFAULTS.readOnlyGraceDays).toBe(14)

    const homelabKeyPath = join(workDir, 'homelab-node-key.pem')
    const node = await startNode({
      dataDir: join(workDir, 'homelab'),
      nodeKeyPath: homelabKeyPath,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
      requireGrants: true,
    })
    cleanupNodes.push(node)

    const health = (await (await fetch(`${node.url}/api/v1/health`)).json()) as {
      requireGrants: boolean
      capabilities: string[]
    }
    expect(health.requireGrants).toBe(true)
    expect(health.capabilities).toContain('host-grants')

    const operator = await makePerson(workDir, 'operator')
    const friend = await makePerson(workDir, 'friend')
    const stranger = await makePerson(workDir, 'stranger')

    for (const u of [operator, friend, stranger]) {
      const reg = await fetch(`${node.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWire(u.log) }),
      })
      expect(reg.status).toBe(201)
    }

    // 1. Grant issuance before operator statement is refused (409).
    const now = Date.now()
    const mkGrant = (
      signer: Awaited<ReturnType<typeof makePerson>>,
      fields: {
        sequence: number
        previous: string | null
        guestPerson: string
        maxBytes: number
        maxRepos: number
        allowPublic: boolean
        allowVault: boolean
        maxObjectBytes?: number
        issued?: string
        expires?: string
        hostNodeKey?: string
        hostOperator?: string
      },
    ) => {
      const recordBytes = encodeRecord({
        v: 1,
        kind: 'host-grant',
        sequence: fields.sequence,
        previous: fields.previous,
        hostOperator: fields.hostOperator ?? operator.person,
        hostNodeKey: fields.hostNodeKey ?? node.nodeKey,
        guestPerson: fields.guestPerson,
        maxBytes: fields.maxBytes,
        maxRepos: fields.maxRepos,
        allowPublic: fields.allowPublic,
        allowVault: fields.allowVault,
        ...(fields.maxObjectBytes !== undefined ? { maxObjectBytes: fields.maxObjectBytes } : {}),
        issued: fields.issued ?? new Date(now).toISOString(),
        expires: fields.expires ?? new Date(now + 90 * 86_400_000).toISOString(),
      })
      return {
        recordBytesBase64: encodeBase64(recordBytes),
        signer: {
          key: signer.sk.publicKey,
          keylog: signer.head,
          signature: signer.sk.sign(recordBytes, HOST_GRANT_NAMESPACE),
        },
      }
    }

    const preOpRes = await fetch(`${node.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        mkGrant(operator, {
          sequence: 0,
          previous: null,
          guestPerson: friend.person,
          maxBytes: 250_000,
          maxRepos: 1,
          allowPublic: true,
          allowVault: true,
        }),
      ),
    })
    expect(preOpRes.status).toBe(409)

    // Register operator statement
    const opRecordBytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 0,
      previous: null,
      nodeKey: node.nodeKey,
      originHint: node.origin,
      operator: operator.person,
      roles: ['git', 'releases', 'expressions', 'vault'],
      region: 'homelab',
      since: new Date(now).toISOString(),
      expires: new Date(now + 180 * 86_400_000).toISOString(),
    })
    const opRes = await fetch(`${node.url}/api/v1/operator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(opRecordBytes),
        signer: {
          key: operator.sk.publicKey,
          keylog: operator.head,
          signature: operator.sk.sign(opRecordBytes, NODE_OPERATOR_NAMESPACE),
        },
      }),
    })
    expect(opRes.status).toBe(201)

    // 2. Stranger is refused on both public repo create & private vault PUT; operator is exempt!
    const strangerRepo = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(await createRepoPayload(node.origin, stranger, 'stranger-repo')),
    })
    expect(strangerRepo.status).toBe(403)

    const strangerVault = await putVaultObject(node.url, node.origin, stranger, new Uint8Array([1, 2, 3])).response
    expect(strangerVault.status).toBe(403)

    const opRepo = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(await createRepoPayload(node.origin, operator, 'op-home')),
    })
    expect(opRepo.status).toBe(201)

    // 3. Forged grant signed by stranger (or bound to wrong nodeKey) MUST fail (403)!
    const forgedRes = await fetch(`${node.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        mkGrant(stranger, {
          sequence: 0,
          previous: null,
          guestPerson: stranger.person,
          maxBytes: 100_000,
          maxRepos: 1,
          allowPublic: true,
          allowVault: true,
          hostOperator: stranger.person,
        }),
      ),
    })
    expect(forgedRes.status).toBe(403)

    // 4. Issue real Friend Hosting Grant to friend: maxRepos=1, maxBytes=150_000, maxObjectBytes=2048
    const grant0Payload = mkGrant(operator, {
      sequence: 0,
      previous: null,
      guestPerson: friend.person,
      maxBytes: 150_000,
      maxRepos: 1,
      allowPublic: true,
      allowVault: true,
      maxObjectBytes: 2048,
    })
    const grant0Res = await fetch(`${node.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(grant0Payload),
    })
    expect(grant0Res.status).toBe(201)
    const grant0 = (await grant0Res.json()) as { id: string; status: string; usage: { usedRepos: number } }
    expect(grant0.status).toBe('active')
    expect(grant0.usage.usedRepos).toBe(0)

    // Friend creates repo #1 -> 201; repo #2 -> 403!
    const friendRepo1 = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(await createRepoPayload(node.origin, friend, 'peyton-world')),
    })
    expect(friendRepo1.status).toBe(201)

    const friendRepo2 = await fetch(`${node.url}/api/v1/repos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(await createRepoPayload(node.origin, friend, 'peyton-world-2')),
    })
    expect(friendRepo2.status).toBe(403)

    // Friend vault PUT exceeding maxObjectBytes (2048) -> 413!
    const tooBigObj = new Uint8Array(3000).fill(0xab)
    const tooBigRes = await putVaultObject(node.url, node.origin, friend, tooBigObj).response
    expect(tooBigRes.status).toBe(413)

    // Friend small vault PUT (1024 bytes) -> 201, and GET returns exact bytes!
    const smallObj = new Uint8Array(1024).fill(0x42)
    const smallPut = putVaultObject(node.url, node.origin, friend, smallObj)
    expect((await smallPut.response).status).toBe(201)

    // Tight byte cap + concurrent parallel PUTs MUST NOT race past maxBytes!
    const tightGrant = (await (
      await fetch(`${node.url}/api/v1/grants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          mkGrant(operator, {
            sequence: 1,
            previous: grant0.id,
            guestPerson: friend.person,
            // Leave room for ONLY ONE more 1500-byte vault object above current usage!
            maxBytes:
              (
                (await (await fetch(`${node.url}/api/v1/grants/${encodeURIComponent(friend.person)}`)).json()) as {
                  usage: { usedBytes: number }
                }
              ).usage.usedBytes + 2000,
            maxRepos: 1,
            allowPublic: true,
            allowVault: true,
            maxObjectBytes: 2048,
          }),
        ),
      })
    ).json()) as { id: string }

    const raceA = putVaultObject(node.url, node.origin, friend, new Uint8Array(1500).fill(0x11))
    const raceB = putVaultObject(node.url, node.origin, friend, new Uint8Array(1500).fill(0x22))
    const [resA, resB] = await Promise.all([raceA.response, raceB.response])
    const statuses = [resA.status, resB.status].toSorted((a, b) => a - b)
    expect(statuses).toEqual([201, 413])

    // 5. Monotonic revocation (seq 2: maxBytes=0, maxRepos=0) immediately blocks writes including Git push,
    //    while existing GET reads remain available!
    const revokeRes = await fetch(`${node.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        mkGrant(operator, {
          sequence: 2,
          previous: tightGrant.id,
          guestPerson: friend.person,
          maxBytes: 0,
          maxRepos: 0,
          allowPublic: false,
          allowVault: false,
        }),
      ),
    })
    expect(revokeRes.status).toBe(201)
    const revokedView = (await revokeRes.json()) as { status: string }
    expect(revokedView.status).toBe('revoked')

    // Replaying earlier generous seq=0 grant MUST fail with 409!
    const replayRes = await fetch(`${node.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(grant0Payload),
    })
    expect(replayRes.status).toBe(409)

    // Revoked guest cannot PUT vault or Git push!
    const blockedVault = await putVaultObject(node.url, node.origin, friend, new Uint8Array([9, 9, 9])).response
    expect(blockedVault.status).toBe(403)

    const gitDir = join(workDir, 'friend-git-work')
    execFileSync('mkdir', ['-p', gitDir])
    await runGit(gitDir, ['init', '--initial-branch=main'])
    await runGit(gitDir, ['config', 'user.name', 'Friend'])
    await runGit(gitDir, ['config', 'user.email', 'friend@example.test'])
    await runGit(gitDir, ['config', 'gpg.format', 'ssh'])
    await runGit(gitDir, ['config', 'user.signingkey', friend.gitKey.path])
    writeFileSync(join(gitDir, 'scape.pal'), '(scape "Blocked" :language 2)\n')
    await runGit(gitDir, ['add', '.'])
    await runGit(gitDir, ['commit', '-m', 'blocked push'])
    const blockedPush = await runGit(gitDir, [
      'push',
      '--signed',
      `${node.url}/git/peyton-world.git`,
      'HEAD:refs/heads/main',
    ])
    expect(blockedPush.status).not.toBe(0)

    // Existing GET reads STILL succeed!
    const getVault = await fetch(`${node.url}/api/v1/vault/${encodeURIComponent(smallPut.id)}`)
    expect(getVault.status).toBe(200)
    expect((await getVault.arrayBuffer()).byteLength).toBe(1024)

    // 6. Expired grant enters read-only grace (`expired-grace`): writes blocked (403), GET reads still allowed!
    const expiredRes = await fetch(`${node.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        mkGrant(operator, {
          sequence: 0,
          previous: null,
          guestPerson: stranger.person,
          maxBytes: 100_000,
          maxRepos: 1,
          allowPublic: true,
          allowVault: true,
          issued: new Date(now - 92 * 86_400_000).toISOString(),
          expires: new Date(now - 2 * 86_400_000).toISOString(),
        }),
      ),
    })
    expect(expiredRes.status).toBe(201)
    expect(((await expiredRes.json()) as { status: string }).status).toBe('expired-grace')

    const expiredWrite = await putVaultObject(node.url, node.origin, stranger, new Uint8Array([7, 7])).response
    expect(expiredWrite.status).toBe(403)

    // 7. HG-2 anti-rollback: even if /data/grants is wiped (simulating stale backup restore), the
    //    external key-dir pins file STILL refuses replaying friend's revoked seq=0 grant (409)!
    const dataDir = join(workDir, 'homelab')
    await node.stop()
    rmSync(join(dataDir, 'grants'), { recursive: true, force: true })
    const restarted = await startNode({
      dataDir,
      nodeKeyPath: homelabKeyPath,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
      requireGrants: true,
      pinnedOperator: operator.person,
    })
    cleanupNodes.push(restarted)

    const postRestoreReplay = await fetch(`${restarted.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(grant0Payload),
    })
    expect(postRestoreReplay.status).toBe(409)

    // 8. HG-1 pinnedOperator: on a fresh node with XPS_NODE_OPERATOR pinned, a stranger cannot
    //    hijack POST /api/v1/operator (403), while the pinned operator succeeds (201).
    const pinnedNode = await startNode({
      dataDir: join(workDir, 'pinned-homelab'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
      requireGrants: true,
      pinnedOperator: operator.person,
    })
    cleanupNodes.push(pinnedNode)

    for (const u of [operator, stranger]) {
      const reg = await fetch(`${pinnedNode.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWire(u.log) }),
      })
      expect(reg.status).toBe(201)
    }

    const hijackOpBytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 0,
      previous: null,
      nodeKey: pinnedNode.nodeKey,
      originHint: pinnedNode.origin,
      operator: stranger.person,
      roles: ['git', 'releases', 'expressions', 'vault'],
      region: 'homelab',
      since: new Date(now).toISOString(),
      expires: new Date(now + 180 * 86_400_000).toISOString(),
    })
    const hijackOpRes = await fetch(`${pinnedNode.url}/api/v1/operator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(hijackOpBytes),
        signer: {
          key: stranger.sk.publicKey,
          keylog: stranger.head,
          signature: stranger.sk.sign(hijackOpBytes, NODE_OPERATOR_NAMESPACE),
        },
      }),
    })
    expect(hijackOpRes.status).toBe(403)

    const validOpBytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 0,
      previous: null,
      nodeKey: pinnedNode.nodeKey,
      originHint: pinnedNode.origin,
      operator: operator.person,
      roles: ['git', 'releases', 'expressions', 'vault'],
      region: 'homelab',
      since: new Date(now).toISOString(),
      expires: new Date(now + 180 * 86_400_000).toISOString(),
    })
    const validOpRes = await fetch(`${pinnedNode.url}/api/v1/operator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(validOpBytes),
        signer: {
          key: operator.sk.publicKey,
          keylog: operator.head,
          signature: operator.sk.sign(validOpBytes, NODE_OPERATOR_NAMESPACE),
        },
      }),
    })
    expect(validOpRes.status).toBe(201)

    // 9. HG-5: Bare repositories enforce transfer.unpackLimit=1 (anti-pack-explosion).
    const unpackLimit = execFileSync(
      'git',
      ['-C', join(dataDir, 'git', 'peyton-world.git'), 'config', '--get', 'transfer.unpackLimit'],
      { encoding: 'utf8' },
    ).trim()
    expect(unpackLimit).toBe('1')

    // 10. HG-8: Second guest uploading the exact same cipher1: blob is STILL charged quota and tracked in refcount ledger.
    const guestBGrant = await fetch(`${pinnedNode.url}/api/v1/grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        mkGrant(operator, {
          sequence: 0,
          previous: null,
          hostNodeKey: pinnedNode.nodeKey,
          guestPerson: stranger.person,
          maxBytes: 2500,
          maxRepos: 1,
          allowPublic: true,
          allowVault: true,
          maxObjectBytes: 2048,
        }),
      ),
    })
    expect(guestBGrant.status).toBe(201)

    // Operator uploads sharedBlob (1500B), then stranger uploads the EXACT same digest -> stranger's vaultBytes becomes 1500!
    const sharedBlob = new Uint8Array(1500).fill(0x5a)
    const opShared = putVaultObject(pinnedNode.url, pinnedNode.origin, operator, sharedBlob)
    expect((await opShared.response).status).toBe(201)
    const strangerShared = putVaultObject(pinnedNode.url, pinnedNode.origin, stranger, sharedBlob)
    expect((await strangerShared.response).status).toBe(200)
    const strangerView = (await (
      await fetch(`${pinnedNode.url}/api/v1/grants/${encodeURIComponent(stranger.person)}`)
    ).json()) as { usage: { vaultBytes: number } }
    expect(strangerView.usage.vaultBytes).toBe(1500)
    const ownersLedger = JSON.parse(
      readFileSync(join(workDir, 'pinned-homelab', 'grants', '_vault-owners.json'), 'utf8'),
    ) as Record<string, { owners: string[] }>
    expect(ownersLedger[opShared.id]?.owners).toEqual([operator.person, stranger.person].toSorted())

    // 11. HG-10: Operator-signed tombstone deletes vault blob immediately, returns 410 Gone, blocks re-upload,
    //     and STILL returns 410 Gone even if the deleted file is restored into /data/vault!
    const tombBytes = encodeRecord({
      v: 1,
      kind: 'node-tombstone',
      sequence: 0,
      previous: null,
      nodeKey: pinnedNode.nodeKey,
      operator: operator.person,
      targetKind: 'vault',
      targetId: opShared.id,
      reason: 'Operator takedown test',
      issued: new Date(now).toISOString(),
    })
    const tombRes = await fetch(`${pinnedNode.url}/api/v1/tombstones`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(tombBytes),
        signer: {
          key: operator.sk.publicKey,
          keylog: operator.head,
          signature: operator.sk.sign(tombBytes, NODE_TOMBSTONE_NAMESPACE),
        },
      }),
    })
    expect(tombRes.status).toBe(201)
    expect(((await tombRes.json()) as { deleted: boolean }).deleted).toBe(true)

    expect((await fetch(`${pinnedNode.url}/api/v1/vault/${encodeURIComponent(opShared.id)}`)).status).toBe(410)
    expect((await putVaultObject(pinnedNode.url, pinnedNode.origin, operator, sharedBlob).response).status).toBe(410)

    // Simulate restoring a stale /data backup containing the deleted vault file -> external /keys tombstone STILL returns 410!
    const blobHex = opShared.id.slice('cipher1:'.length)
    writeFileSync(join(workDir, 'pinned-homelab', 'vault', 'cipher1', `${blobHex}.bin`), sharedBlob)
    expect((await fetch(`${pinnedNode.url}/api/v1/vault/${encodeURIComponent(opShared.id)}`)).status).toBe(410)
    const tombList = (await (await fetch(`${pinnedNode.url}/api/v1/tombstones`)).json()) as {
      tombstones: { record: { targetId: string } }[]
    }
    expect(tombList.tombstones.some((t) => t.record.targetId === opShared.id)).toBe(true)
  })
})
