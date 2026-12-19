import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { keyLine, verifyLog } from '@xpscapes/protocol/keylog'
import { policyId, policyOrder } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { readWorkTree } from '@xpscapes/protocol/tree-git'
import { encodeRotation, joinBytes, ROTATION_NAMESPACE, slotOf, type PolicyRotation } from '@xpscapes/protocol/rotation'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { generateVaultKeyPair, sealVaultObject } from '@xpscapes/protocol/vault'
import { pack } from '@xpscapes/scape-core/package'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })
import { startNode, type RunningNode } from './app.ts'
import { createNodeBackup, restoreNodeBackup, verifyNodeBackup } from './modules/backup/_services/backup-service.ts'
import { HOST_GRANT_NAMESPACE } from './modules/grants/_domain/grant.ts'
import { NODE_OPERATOR_NAMESPACE } from './modules/operator/_domain/node-identity.ts'
import { NODE_TOMBSTONE_NAMESPACE } from './modules/operator/_domain/tombstone.ts'
import { REPO_CREATE_NAMESPACE } from './modules/repos/_domain/policy.ts'
import { deriveVenueIdFromGenesis, VENUE_NAMESPACE } from './modules/venues/_domain/venue.ts'

const execFileAsync = promisify(execFile)
const encodeB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

async function runGit(cwd: string, args: string[]) {
  try {
    const res = await execFileAsync('git', args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
    return { status: 0, stdout: res.stdout, stderr: res.stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return { status: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
  }
}

function makeOpenSshKey(dir: string, name: string) {
  const keyPath = join(dir, name)
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath])
  const pubLine = keyLine(readFileSync(`${keyPath}.pub`, 'utf8'))
  const sign = (msg: Uint8Array, ns: string): string => {
    const f = join(dir, `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    writeFileSync(f, msg)
    execFileSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', ns, f])
    const sig = readFileSync(`${f}.sig`, 'utf8')
    rmSync(f, { force: true })
    rmSync(`${f}.sig`, { force: true })
    return sig
  }
  return { keyPath, pubLine, sign }
}

describe('node expressions ?summary=1 and SHA-256 verified backup/restore', () => {
  let workDir: string
  let nodeA: RunningNode
  let nodeRestored: RunningNode | undefined

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'xps-node-backup-'))
    nodeA = await startNode({
      dataDir: join(workDir, 'node-a'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
  })

  afterAll(async () => {
    await nodeRestored?.stop()
    await nodeA.stop()
    rmSync(workDir, { recursive: true, force: true })
  })

  it('serves ?summary=1 with short cache headers, backs up all persistent data, catches tampering, and restores cleanly', async () => {
    const aliceSk = testKey('sk-ed25519')
    const aliceGit = makeOpenSshKey(workDir, 'alice_git')
    const aliceRec = testKey('ed25519')

    const entry0 = await inception(
      [aliceSk, { publicKey: aliceGit.pubLine, sign: aliceGit.sign }],
      [aliceRec],
      ['sk-ssh-ed25519@openssh.com'],
    )
    const regRes = await fetch(`${nodeA.url}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        log: [{ bytes: encodeB64(entry0.bytes), signatures: entry0.signatures }],
      }),
    })
    expect(regRes.status).toBe(201)
    const { person, head } = (await regRes.json()) as { person: string; head: string }

    const project = 'project1:' + 'a'.repeat(64)
    const releaseBranch = 'branch1:' + 'b'.repeat(64)
    const policy = {
      id: await policyId({ owners: [person], threshold: 1 }),
      owners: [person],
      threshold: 1,
    }
    const createBytes = encodeRecord({
      v: 1,
      kind: 'repo-create',
      node: nodeA.origin,
      issued: new Date().toISOString(),
      name: 'aurora',
      owner: person,
      branch: 'main',
      project,
      releaseBranch,
      policy,
    })
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeB64(createBytes),
            signer: {
              key: aliceSk.publicKey,
              keylog: head,
              signature: aliceSk.sign(createBytes, REPO_CREATE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    const src = join(workDir, 'src')
    expect((await runGit(workDir, ['init', '--initial-branch=main', src])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.name', 'Alice'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.email', 'alice@example.invalid'])).status).toBe(0)
    expect((await runGit(src, ['config', 'gpg.format', 'ssh'])).status).toBe(0)
    expect((await runGit(src, ['config', 'user.signingkey', aliceGit.keyPath])).status).toBe(0)
    writeFileSync(join(src, 'scape.pal'), '(scape "Aurora" :language 2)\n')
    expect((await runGit(src, ['add', 'scape.pal'])).status).toBe(0)
    expect((await runGit(src, ['commit', '-m', 'Aurora'])).status).toBe(0)
    const commitId = (await runGit(src, ['rev-parse', 'HEAD'])).stdout.trim()
    const sourceTree = (await readWorkTree(src, commitId)).tree
    expect((await runGit(src, ['push', '--signed', `${nodeA.url}/git/aurora.git`, 'main'])).status).toBe(0)

    const enc = new TextEncoder()
    const pkg = await pack(
      new Map([
        ['scape.pal', enc.encode('(scape "Aurora" :language 2)\n')],
        ['content/words/glow.pal', enc.encode('(define glow :amount (range 0 1 0.5 0.01) amount)\n')],
      ]),
    )
    const rel0: Release = {
      v: 1,
      kind: 'release',
      project,
      branch: releaseBranch,
      commit: { algorithm: 'sha1', id: commitId },
      sourceTree,
      manifest: pkg.id,
      previous: null,
      sequence: 0,
      policy: policy.id,
      signers: [{ person, keylog: head }],
    }
    const relBytes = encodeRelease(rel0)
    const proof = {
      bytes: encodeB64(relBytes),
      signatures: [{ person, key: aliceSk.publicKey, signature: aliceSk.sign(relBytes, RELEASE_NAMESPACE) }],
    }
    const ticketRes = await fetch(`${nodeA.url}/api/v1/repos/aurora/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proof }),
    })
    const { upload, manifestHex } = (await ticketRes.json()) as { upload: string; manifestHex: string }
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos/aurora/packages/${manifestHex}.scape?upload=${upload}`, {
          method: 'PUT',
          body: Buffer.from(pkg.data),
        })
      ).status,
    ).toBe(201)
    const rel0Id = await recordId('stmt1', relBytes)
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos/aurora/releases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ proof }),
        })
      ).status,
    ).toBe(201)

    // Rotate aurora ownership to Bob (v2 starting at seq 1) BEFORE backup so meta/owners/ is exercised by backup/restore + peer federation!
    const bobSk = testKey('sk-ed25519')
    const bobEntry0 = await inception([bobSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])
    const bobChecked = await verifyLog([bobEntry0])
    if (bobChecked.status !== 'valid') throw new Error('bad bob log')
    const bobWire = [{ bytes: encodeB64(bobEntry0.bytes), signatures: bobEntry0.signatures }]
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: bobWire }),
        })
      ).status,
    ).toBe(201)

    const rotBase: PolicyRotation = {
      v: 1,
      kind: 'policy-rotate',
      project,
      branch: releaseBranch,
      effectiveAfter: rel0Id,
      from: 1,
      chain: policy.id,
      version: 2,
      previousRotation: null,
      previousPolicy: policy.id,
      next: { owners: policyOrder([bobChecked.state.person]), threshold: 1, version: 2, chain: policy.id },
      joins: [],
      carryDelegations: [],
    }
    const rotToBob: PolicyRotation = {
      ...rotBase,
      joins: [
        {
          person: bobChecked.state.person,
          keylog: bobChecked.state.head,
          key: bobSk.publicKey,
          signature: bobSk.sign(joinBytes(rotBase), ROTATION_NAMESPACE),
        },
      ],
    }
    const rotBytes = encodeRotation(rotToBob)
    const rotId = await recordId('stmt1', rotBytes)
    const rotSlot = await slotOf(rotToBob)
    const aliceEntry1 = await rotation(
      entry0,
      1,
      aliceRec,
      [aliceSk, { publicKey: aliceGit.pubLine, sign: aliceGit.sign }],
      [testKey('ed25519')],
      { suites: ['sk-ssh-ed25519@openssh.com'], anchors: [{ id: rotId, slot: rotSlot }] },
    )
    const aliceWire2 = [
      { bytes: encodeB64(entry0.bytes), signatures: entry0.signatures },
      { bytes: encodeB64(aliceEntry1.bytes), signatures: aliceEntry1.signatures },
    ]
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/repos/aurora/owners`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ record: encodeB64(rotBytes), logs: [aliceWire2, bobWire] }),
        })
      ).status,
    ).toBe(201)

    // Verify ?summary=1 omits `files` and uses short Cache-Control instead of immutable 1-year cache.
    const summaryRes = await fetch(`${nodeA.url}/api/v1/expressions?summary=1`)
    expect(summaryRes.status).toBe(200)
    expect(summaryRes.headers.get('cache-control')).toBe('public, max-age=30')
    const summaryBody = (await summaryRes.json()) as {
      expressions: Array<{ id: string; sources: Array<{ entry: string; repo: string }> }>
    }
    expect(summaryBody.expressions.length).toBe(1)
    expect(summaryBody.expressions[0]?.sources[0]?.entry).toBe('words/glow')
    expect('files' in summaryBody.expressions[0]!).toBe(false)

    const exprId = String(summaryBody.expressions[0]!.id)
    const singleRes = await fetch(`${nodeA.url}/api/v1/expressions/${encodeURIComponent(exprId)}`)
    expect(singleRes.status).toBe(200)
    expect(singleRes.headers.get('cache-control')).toBe('public, max-age=30')
    const singleBody = (await singleRes.json()) as { files?: Record<string, string> }
    expect(Object.keys(singleBody.files ?? {}).length).toBeGreaterThan(0)

    // Store an opaque PQ vault blob on nodeA so backup covers vault CAS too.
    const kp = generateVaultKeyPair()
    const sealed = sealVaultObject(enc.encode('backup-secret'), [kp.publicKey])
    const putRecord = encodeRecord({
      v: 1,
      kind: 'vault-put',
      node: nodeA.origin,
      owner: person,
      ids: [sealed.ciphertextId],
      issued: new Date().toISOString(),
      expires: new Date(Date.now() + 60_000).toISOString(),
    })
    const authHeader = encodeB64(
      enc.encode(
        JSON.stringify({
          recordBytesBase64: encodeB64(putRecord),
          signer: { key: aliceSk.publicKey, keylog: head, signature: aliceSk.sign(putRecord, 'xpscapes-vault-put@1') },
        }),
      ),
    )
    expect(
      (
        await fetch(`${nodeA.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`, {
          method: 'PUT',
          headers: { 'X-XP-Auth': authHeader },
          body: Buffer.from(sealed.ciphertextBlob),
        })
      ).status,
    ).toBe(201)

    // Create backup + verify
    const backupDir = join(workDir, 'backup-snap')
    const manifest = createNodeBackup(nodeA.dataDir, backupDir)
    expect(manifest.fileCount).toBeGreaterThan(5)
    expect(verifyNodeBackup(backupDir).ok).toBe(true)

    // Tamper 1 byte in a backed-up file -> verify & restore MUST fail!
    const tamperedPath = join(backupDir, 'data', manifest.files[0]!.path)
    const origBytes = readFileSync(tamperedPath)
    const badBytes = Buffer.from(origBytes)
    badBytes[0] = (badBytes[0]! ^ 0xff) & 0xff
    writeFileSync(tamperedPath, badBytes)
    const failedVerify = verifyNodeBackup(backupDir)
    expect(failedVerify.ok).toBe(false)
    expect(failedVerify.errors.some((e) => e.includes('SHA-256 mismatch'))).toBe(true)
    expect(() => restoreNodeBackup(backupDir, join(workDir, 'bad-restore'))).toThrow(/Backup verification failed/)

    // Restore clean bytes -> verify passes -> restore to new node dataDir -> boot fresh node & verify all endpoints + git clone!
    writeFileSync(tamperedPath, origBytes)
    const restoredDir = join(workDir, 'node-restored')
    const restoreRes = restoreNodeBackup(backupDir, restoredDir)
    expect(restoreRes.ok).toBe(true)

    nodeRestored = await startNode({
      dataDir: restoredDir,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    const cat = (await (await fetch(`${nodeRestored.url}/api/v1/catalog`)).json()) as {
      repos: Array<{ name: string; latest?: { title: string; id: string } }>
    }
    expect(cat.repos.map((r) => r.name)).toEqual(['aurora.git'])
    expect(cat.repos[0]?.latest?.title).toBe('Aurora')

    // Verify lightweight repo meta route + single release lookup + expressions pagination + ?summary=1 on single expression
    const metaRes = await fetch(`${nodeRestored.url}/api/v1/repos/aurora/meta`)
    expect(metaRes.status).toBe(200)
    const metaBody = (await metaRes.json()) as {
      name: string
      latest?: { id: string }
      releaseCount: number
      current?: { version: number; rotation: string | null } | null
    }
    expect(metaBody.name).toBe('aurora')
    expect(metaBody.releaseCount).toBe(1)
    expect(metaBody.current?.version).toBe(2)
    expect(metaBody.current?.rotation).toBe(rotId)
    expect('releases' in metaBody).toBe(false)

    // Restored node serves Step 3 ownership rotation record & both logs from restored meta/owners/
    const restoredOwners = (await (
      await fetch(`${nodeRestored.url}/api/v1/repos/aurora/owners?branch=${encodeURIComponent(releaseBranch)}`)
    ).json()) as { changes: string[]; logs: unknown[] }
    expect(restoredOwners.changes).toEqual([encodeB64(rotBytes)])
    expect(restoredOwners.logs.length).toBe(2)

    const singleRelRes = await fetch(
      `${nodeRestored.url}/api/v1/repos/aurora/releases/${encodeURIComponent(metaBody.latest!.id)}`,
    )
    expect(singleRelRes.status).toBe(200)
    expect(((await singleRelRes.json()) as { id: string }).id).toBe(metaBody.latest!.id)

    const exprSummarySingle = await fetch(
      `${nodeRestored.url}/api/v1/expressions/${encodeURIComponent(exprId)}?summary=1`,
    )
    expect(exprSummarySingle.status).toBe(200)
    expect('files' in ((await exprSummarySingle.json()) as Record<string, unknown>)).toBe(false)

    const exprPaged = (await (await fetch(`${nodeRestored.url}/api/v1/expressions?summary=1&limit=1`)).json()) as {
      expressions: unknown[]
      total: number
      nextCursor: string | null
    }
    expect(exprPaged.total).toBe(1)
    expect(exprPaged.expressions.length).toBe(1)
    expect(exprPaged.nextCursor).toBeNull()

    const vaultFetch = await fetch(`${nodeRestored.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`)
    expect(vaultFetch.status).toBe(200)
    expect(Buffer.from(await vaultFetch.arrayBuffer()).equals(Buffer.from(sealed.ciphertextBlob))).toBe(true)

    const cloneDir = join(workDir, 'clone-from-restored')
    expect((await runGit(workDir, ['clone', `${nodeRestored.url}/mirrors/aurora.git`, cloneDir])).status).toBe(0)
    expect(readFileSync(join(cloneDir, 'scape.pal'), 'utf8')).toContain('Aurora')

    // Multi-repo peer sync (`syncAllFromPeer`) mirrors every repo from nodeRestored via /meta + paginated /releases
    const peerMirror = await startNode({
      dataDir: join(workDir, 'node-peer-all'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    try {
      const syncedAll = await peerMirror.syncAllFromPeer(nodeRestored.url)
      expect(syncedAll.errors).toEqual([])
      expect(syncedAll.results.length).toBe(1)
      expect(syncedAll.results[0]?.repo).toBe('aurora')
      expect(syncedAll.results[0]?.syncedReleases).toBe(1)
    } finally {
      await peerMirror.stop()
    }
  })

  it('enforces HG-10 tombstone survival across pre-tombstone /data backup restore, DR-11 missing-key startup refusal, and backup.ts CLI', async () => {
    const drillDir = mkdtempSync(join(tmpdir(), 'xps-node-dr-'))
    const keysDir = join(drillDir, 'keys')
    const dataDir = join(drillDir, 'data')
    const keyPath = join(keysDir, 'node-key.pem')
    let live: RunningNode | null = null
    let rebooted: RunningNode | null = null

    try {
      const opSk = testKey('sk-ed25519')
      const opEntry0 = await inception([opSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])
      const enc = new TextEncoder()

      live = await startNode({
        dataDir,
        nodeKeyPath: keyPath,
        host: '127.0.0.1',
        port: 0,
        requireHardware: true,
      })

      const regRes = await fetch(`${live.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: [{ bytes: encodeB64(opEntry0.bytes), signatures: opEntry0.signatures }] }),
      })
      expect(regRes.status).toBe(201)
      const { person: opPerson, head: opHead } = (await regRes.json()) as { person: string; head: string }

      // Bind operator statement (creates /data/operator/statement.json + external /keys pins)
      const opStmtBytes = encodeRecord({
        v: 1,
        kind: 'node-operator',
        sequence: 0,
        previous: null,
        nodeKey: live.nodeKey,
        originHint: live.origin,
        operator: opPerson,
        roles: ['mirror', 'releases'],
        region: 'test',
        since: new Date(Date.now() - 60_000).toISOString(),
        expires: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      })
      const opRes0 = await fetch(`${live.url}/api/v1/operator`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeB64(opStmtBytes),
          signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(opStmtBytes, NODE_OPERATOR_NAMESPACE) },
        }),
      })
      expect(opRes0.status).toBe(201)
      const opStmt0Id = ((await opRes0.json()) as { id: string }).id

      // Create repo, vault ciphertext blob, and curated venue BEFORE taking backup
      const policy = { id: await policyId({ owners: [opPerson], threshold: 1 }), owners: [opPerson], threshold: 1 }
      const repoBytes = encodeRecord({
        v: 1,
        kind: 'repo-create',
        node: live.origin,
        issued: new Date().toISOString(),
        name: 'doomed',
        owner: opPerson,
        branch: 'main',
        project: 'project1:' + 'c'.repeat(64),
        releaseBranch: 'branch1:' + 'd'.repeat(64),
        policy,
      })
      expect(
        (
          await fetch(`${live.url}/api/v1/repos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recordBytesBase64: encodeB64(repoBytes),
              signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(repoBytes, REPO_CREATE_NAMESPACE) },
            }),
          })
        ).status,
      ).toBe(201)

      const kp = generateVaultKeyPair()
      const sealed = sealVaultObject(enc.encode('tombstone-test'), [kp.publicKey])
      const putRec = encodeRecord({
        v: 1,
        kind: 'vault-put',
        node: live.origin,
        owner: opPerson,
        ids: [sealed.ciphertextId],
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + 60_000).toISOString(),
      })
      const auth = encodeB64(
        enc.encode(
          JSON.stringify({
            recordBytesBase64: encodeB64(putRec),
            signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(putRec, 'xpscapes-vault-put@1') },
          }),
        ),
      )
      expect(
        (
          await fetch(`${live.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`, {
            method: 'PUT',
            headers: { 'X-XP-Auth': auth },
            body: Buffer.from(sealed.ciphertextBlob),
          })
        ).status,
      ).toBe(201)

      const venueBytes = encodeRecord({
        v: 1,
        kind: 'venue',
        venue: null,
        sequence: 0,
        previous: null,
        curator: opPerson,
        title: 'Doomed Venue',
        description: 'Will be tombstoned.',
        maxPerAuthor: 1,
        items: [],
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      })
      const venueId = deriveVenueIdFromGenesis(venueBytes)
      expect(
        (
          await fetch(`${live.url}/api/v1/venues`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recordBytesBase64: encodeB64(venueBytes),
              signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(venueBytes, VENUE_NAMESPACE) },
            }),
          })
        ).status,
      ).toBe(201)

      // Register a guest with an active Friend Hosting Grant (seq 0) BEFORE taking the backup
      const guestSk = testKey('sk-ed25519')
      const guestEntry0 = await inception([guestSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])
      const guestReg = await fetch(`${live.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: [{ bytes: encodeB64(guestEntry0.bytes), signatures: guestEntry0.signatures }] }),
      })
      expect(guestReg.status).toBe(201)
      const { person: guestPerson, head: guestHead } = (await guestReg.json()) as { person: string; head: string }

      const grant0Bytes = encodeRecord({
        v: 1,
        kind: 'host-grant',
        sequence: 0,
        previous: null,
        hostOperator: opPerson,
        hostNodeKey: live.nodeKey,
        guestPerson,
        maxBytes: 10 * 1024 * 1024,
        maxRepos: 4,
        allowPublic: true,
        allowVault: true,
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      })
      const grant0Res = await fetch(`${live.url}/api/v1/grants`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeB64(grant0Bytes),
          signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(grant0Bytes, HOST_GRANT_NAMESPACE) },
        }),
      })
      expect(grant0Res.status).toBe(201)
      const grant0Id = ((await grant0Res.json()) as { id: string }).id

      // Snapshot /data via the documented backup.ts CLI tool BEFORE tombstones and grant revocation exist
      const cliBackupDir = join(drillDir, 'cli-backup')
      const createOut = execFileSync(
        process.execPath,
        [join(import.meta.dirname, 'tools', 'backup.ts'), 'create', dataDir, cliBackupDir],
        { encoding: 'utf8' },
      )
      const createdManifest = JSON.parse(createOut) as { fileCount: number; files: Array<{ path: string }> }
      expect(createdManifest.fileCount).toBeGreaterThan(3)
      // /keys private key and external pins MUST NEVER enter a /data backup!
      expect(createdManifest.files.some((f) => f.path.includes('node-key.pem') || f.path.includes('pins.json'))).toBe(
        false,
      )
      const verifyOut = execFileSync(
        process.execPath,
        [join(import.meta.dirname, 'tools', 'backup.ts'), 'verify', cliBackupDir],
        { encoding: 'utf8' },
      )
      expect((JSON.parse(verifyOut) as { ok: boolean }).ok).toBe(true)

      // Issue 3 chained operator tombstones (repo, vault, venue) stored in external /keys pins
      let prevTomb: string | null = null
      const targets: Array<{ kind: 'repo' | 'vault' | 'venue'; id: string }> = [
        { kind: 'repo', id: 'doomed' },
        { kind: 'vault', id: sealed.ciphertextId },
        { kind: 'venue', id: venueId },
      ]
      for (const [seq, target] of targets.entries()) {
        const tombBytes = encodeRecord({
          v: 1,
          kind: 'node-tombstone',
          sequence: seq,
          previous: prevTomb,
          nodeKey: live.nodeKey,
          operator: opPerson,
          targetKind: target.kind,
          targetId: target.id,
          reason: 'dr-test',
          issued: new Date().toISOString(),
        })
        const tRes = await fetch(`${live.url}/api/v1/tombstones`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeB64(tombBytes),
            signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(tombBytes, NODE_TOMBSTONE_NAMESPACE) },
          }),
        })
        expect(tRes.status).toBe(201)
        prevTomb = ((await tRes.json()) as { id: string }).id
      }

      // Revoke the guest's hosting grant (seq 1) AFTER taking the backup -> external /keys pins record seq 1!
      const grant1Bytes = encodeRecord({
        v: 1,
        kind: 'host-grant',
        sequence: 1,
        previous: grant0Id,
        hostOperator: opPerson,
        hostNodeKey: live.nodeKey,
        guestPerson,
        maxBytes: 0,
        maxRepos: 0,
        allowPublic: false,
        allowVault: false,
        issued: new Date().toISOString(),
        expires: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      })
      expect(
        (
          await fetch(`${live.url}/api/v1/grants`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recordBytesBase64: encodeB64(grant1Bytes),
              signer: { key: opSk.publicKey, keylog: opHead, signature: opSk.sign(grant1Bytes, HOST_GRANT_NAMESPACE) },
            }),
          })
        ).status,
      ).toBe(201)

      // Advance operator statement (seq 1) AFTER taking the backup -> external /keys pins record operatorHighWater seq 1!
      const opStmt1Bytes = encodeRecord({
        v: 1,
        kind: 'node-operator',
        sequence: 1,
        previous: opStmt0Id,
        nodeKey: live.nodeKey,
        originHint: live.origin,
        operator: opPerson,
        roles: ['mirror', 'releases'],
        region: 'test-updated',
        since: new Date(Date.now() - 30_000).toISOString(),
        expires: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      })
      expect(
        (
          await fetch(`${live.url}/api/v1/operator`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recordBytesBase64: encodeB64(opStmt1Bytes),
              signer: {
                key: opSk.publicKey,
                keylog: opHead,
                signature: opSk.sign(opStmt1Bytes, NODE_OPERATOR_NAMESPACE),
              },
            }),
          })
        ).status,
      ).toBe(201)

      await live.stop()
      live = null

      // Wipe /data and restore the OLDER pre-tombstone backup via backup.ts CLI!
      rmSync(dataDir, { recursive: true, force: true })
      const restoreOut = execFileSync(
        process.execPath,
        [join(import.meta.dirname, 'tools', 'backup.ts'), 'restore', cliBackupDir, dataDir],
        { encoding: 'utf8' },
      )
      expect((JSON.parse(restoreOut) as { ok: boolean }).ok).toBe(true)

      // DR-11: Booting with restored /data (which holds operator/statement.json) when /keys/node-key.pem is missing MUST refuse!
      await expect(
        startNode({
          dataDir,
          nodeKeyPath: join(drillDir, 'missing-keys', 'node-key.pem'),
          host: '127.0.0.1',
          port: 0,
          requireHardware: true,
        }),
      ).rejects.toThrow(/missing.*already binds this node/i)

      // HG-10: Booting with the intact /keys dir keeps ALL THREE tombstoned resources dead (410) & absent from listings!
      rebooted = await startNode({
        dataDir,
        nodeKeyPath: keyPath,
        host: '127.0.0.1',
        port: 0,
        requireHardware: true,
      })
      expect((await fetch(`${rebooted.url}/api/v1/repos/doomed/meta`)).status).toBe(410)
      expect((await fetch(`${rebooted.url}/api/v1/vault/${encodeURIComponent(sealed.ciphertextId)}`)).status).toBe(410)
      expect((await fetch(`${rebooted.url}/api/v1/venues/${encodeURIComponent(venueId)}`)).status).toBe(410)
      const cat = (await (await fetch(`${rebooted.url}/api/v1/catalog`)).json()) as { repos: unknown[] }
      expect(cat.repos).toEqual([])
      const venuesList = (await (await fetch(`${rebooted.url}/api/v1/venues`)).json()) as { venues: unknown[] }
      expect(venuesList.venues).toEqual([])

      // HG-2: Even though restored /data/grants holds pre-revocation seq 0, external /keys high-water (seq 1) MUST block guest writes!
      const guestPolicy = {
        id: await policyId({ owners: [guestPerson], threshold: 1 }),
        owners: [guestPerson],
        threshold: 1,
      }
      const resurrectedRepoBytes = encodeRecord({
        v: 1,
        kind: 'repo-create',
        node: rebooted.origin,
        issued: new Date().toISOString(),
        name: 'guest-resurrected',
        owner: guestPerson,
        branch: 'main',
        project: 'project1:' + 'e'.repeat(64),
        releaseBranch: 'branch1:' + 'f'.repeat(64),
        policy: guestPolicy,
      })
      const blockedWrite = await fetch(`${rebooted.url}/api/v1/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeB64(resurrectedRepoBytes),
          signer: {
            key: guestSk.publicKey,
            keylog: guestHead,
            signature: guestSk.sign(resurrectedRepoBytes, REPO_CREATE_NAMESPACE),
          },
        }),
      })
      expect(blockedWrite.status).toBe(403)

      // Anti-rollback on operator statement: restored /data holds stale seq 0 while /keys pins seq 1 -> GET /operator refuses stale seq 0 (404)!
      expect((await fetch(`${rebooted.url}/api/v1/operator`)).status).toBe(404)
    } finally {
      await rebooted?.stop()
      await live?.stop()
      rmSync(drillDir, { recursive: true, force: true })
    }
  })
})
