import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { policyId, type PolicyContent } from '@xpscapes/protocol/policy'
import { decodeRecord, encodeRecord, recordId } from '@xpscapes/protocol/record'
import { ROOT_FILE_LOGS, ROOT_HEAD_SIGNERS, SCOPE_ROLE, type RootBootstrap } from '@xpscapes/protocol/scope'
import { readSoftwareFile } from '@xpscapes/protocol/software'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  buildNodeRegistryStatement,
  buildRootsFile,
  buildSoftwareStatement,
  probeLiveNode,
  runCli as runPrepareCli,
} from '../deploy/prepare-statements.mjs'
import {
  buildMirrorManifest,
  cacheControlForPath,
  IMMUTABLE_CACHE_CONTROL,
  MIRROR_MANIFEST_PROTOCOL,
  SHORT_CACHE_CONTROL,
  syncMirrorToR2,
  TRUST_CACHE_CONTROL,
} from '../deploy/sync-r2-mirror.mjs'
import { mirror } from '../service.mjs'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { NODE_OPERATOR_NAMESPACE } from './modules/operator/_domain/node-identity.ts'
import { MAX_PINNED_ROOTS, parseRootsFileJson } from './modules/scope/_domain/roots.ts'

vi.setConfig({ testTimeout: 30_000 })

const HW_SUITE = 'sk-ssh-ed25519@openssh.com'

const toWireLog = (log: readonly Signed[]) =>
  log.map((entry) => ({ bytes: encodeBase64(entry.bytes), signatures: [...entry.signatures] }))

async function makeSeededPerson(seed: string) {
  const device = testKey('ed25519', `deploy-tools-dev-${seed}`)
  const next = testKey('sk-ed25519', `deploy-tools-next-${seed}`)
  const entry0 = await inception([device], [next])
  const id = await recordId('keylog1', entry0.bytes)
  return {
    id,
    wireEntry: {
      bytes: encodeBase64(entry0.bytes),
      signatures: entry0.signatures.toSorted(compareUtf8),
    },
  }
}

async function makeBootstrap(options: { seed: string; project: string; branch: string }) {
  const owner = await makeSeededPerson(`${options.seed}-owner`)
  const head = await makeSeededPerson(`${options.seed}-head`)
  const first: PolicyContent = {
    owners: [owner.id],
    threshold: 1,
    headSigners: { owners: [head.id], threshold: 1 },
  }
  const chain = await policyId(first)
  const logs = [owner, head]
    .toSorted((a, b) => compareUtf8(a.id, b.id))
    .map((actor) => ({ bytes: actor.wireEntry.bytes, signatures: [...actor.wireEntry.signatures] }))
  const boot: RootBootstrap = {
    v: 1,
    project: options.project,
    branch: options.branch,
    first,
    logs,
  }
  return { boot, chain }
}

async function registerHardwareOperator(node: RunningNode, region: string) {
  const opSk = testKey('sk-ed25519', `deploy-op-${region}`)
  const opLog = [await inception([opSk], [testKey('sk-ed25519', `deploy-op-rot-${region}`)], [HW_SUITE])]
  const checked = await verifyLog(opLog)
  if (checked.status !== 'valid') throw new Error('Invalid operator keylog')
  const personId = checked.state.person
  const headId = checked.state.head

  const idRes = await fetch(`${node.url}/api/v1/identities`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ log: toWireLog(opLog) }),
  })
  expect([200, 201]).toContain(idRes.status)

  const now = new Date()
  const recBytes = encodeRecord({
    v: 1,
    kind: 'node-operator',
    sequence: 0,
    previous: null,
    nodeKey: node.nodeKey,
    originHint: node.origin,
    operator: personId,
    roles: ['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'],
    region,
    since: now.toISOString(),
    expires: new Date(now.getTime() + 150 * 86_400_000).toISOString(),
  })
  const opRes = await fetch(`${node.url}/api/v1/operator`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recordBytesBase64: encodeBase64(recBytes),
      signer: {
        key: opSk.publicKey,
        keylog: headId,
        signature: opSk.sign(recBytes, NODE_OPERATOR_NAMESPACE),
      },
    }),
  })
  expect(opRes.status).toBe(201)
  const stored = (await opRes.json()) as { id: string }
  return { personId, headId, opSk, statementId: stored.id }
}

describe('Wave 3B-2 deploy tools: prepare-statements.mjs & sync-r2-mirror.mjs', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-deploy-tools-'))
  const cleanup: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanup.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('builds and validates canonical roots.json sorted by strictly ascending first.id (1..16 roots)', async () => {
    const rA = await makeBootstrap({ seed: 'roots-a', project: 'xpscapes', branch: 'root' })
    const rB = await makeBootstrap({ seed: 'roots-b', project: 'community', branch: 'root' })
    const [low, high] = rA.chain < rB.chain ? [rA, rB] : [rB, rA]

    // Single root
    const single = await buildRootsFile(rA.boot)
    expect(single.v).toBe(1)
    expect(single.roots).toHaveLength(1)
    expect((await parseRootsFileJson(single))[0]!.chain).toBe(rA.chain)

    // Out-of-order multiple roots -> sorted strictly ascending by first.id
    const multi = await buildRootsFile([high.boot, low.boot])
    const parsedMulti = await parseRootsFileJson(multi)
    expect(parsedMulti.map((r) => r.chain)).toEqual([low.chain, high.chain])

    // Negative cases: empty, >16, duplicate chain, duplicate place, role project, missing headSigners, unsorted logs
    await expect(buildRootsFile([])).rejects.toThrow(/At least 1 RootBootstrap/)
    await expect(buildRootsFile(Array.from({ length: MAX_PINNED_ROOTS + 1 }, () => rA.boot))).rejects.toThrow(
      /at most 16/,
    )
    await expect(buildRootsFile([rA.boot, rA.boot])).rejects.toThrow(/Duplicate pinned root chain/)
    const dupPlace = await makeBootstrap({ seed: 'roots-dup-place', project: 'xpscapes', branch: 'root' })
    await expect(buildRootsFile([rA.boot, dupPlace.boot])).rejects.toThrow(/Duplicate pinned root place/)
    await expect(buildRootsFile({ ...rA.boot, project: 'software:xpscapes-cli' })).rejects.toThrow(SCOPE_ROLE)
    const { headSigners: _omitted, ...noHead } = rA.boot.first
    await expect(buildRootsFile({ ...rA.boot, first: noHead })).rejects.toThrow(ROOT_HEAD_SIGNERS)
    await expect(buildRootsFile({ ...rA.boot, logs: [...rA.boot.logs].toReversed() })).rejects.toThrow(ROOT_FILE_LOGS)
  })

  it('hashes CLI tarballs and validates statements/software.json against protocol readSoftwareFile', () => {
    const tgzPath = join(workDir, 'xpscapes-cli-0.3.0.tgz')
    const payload = Buffer.from('deterministic-cli-archive-bytes-0.3.0', 'utf8')
    writeFileSync(tgzPath, payload)
    const expectedSha = `sha256:${createHash('sha256').update(payload).digest('hex')}`

    const now = new Date('2026-12-20T00:00:00.000Z')
    const stmt = buildSoftwareStatement({
      artifactPath: tgzPath,
      version: '0.3.0',
      sequence: 0,
      issued: '2026-12-20T00:00:00.000Z',
      now,
    })
    expect(stmt.v).toBe(1)
    expect(stmt.kind).toBe('software-release')
    expect(stmt.product).toBe('xpscapes-cli')
    expect(stmt.version).toBe('0.3.0')
    expect(stmt.sequence).toBe(0)
    expect(stmt.artifacts).toEqual([
      {
        id: 'cli',
        platform: 'node',
        filename: 'xpscapes-cli-0.3.0.tgz',
        sha256: expectedSha,
        bytes: payload.byteLength,
      },
    ])

    // Protocol round-trip verification
    const parsed = readSoftwareFile(
      new TextEncoder().encode(JSON.stringify(stmt)),
      { project: 'software:xpscapes-cli', sequence: 0 },
      now,
    )
    expect(parsed).toEqual(stmt)

    // Negative cases: mismatched filename for CLI version, future timestamp, symlink tarball, negative sequence
    expect(() =>
      buildSoftwareStatement({
        artifactPath: tgzPath,
        filename: 'xpscapes-cli-0.9.9.tgz',
        version: '0.3.0',
        sequence: 0,
        issued: '2026-12-20T00:00:00.000Z',
        now,
      }),
    ).toThrow(/does not match the software version/)

    expect(() =>
      buildSoftwareStatement({
        artifactPath: tgzPath,
        version: '0.3.0',
        sequence: 0,
        issued: '2026-12-21T00:00:00.000Z',
        now,
      }),
    ).toThrow(/Invalid software issue date/)

    expect(() =>
      buildSoftwareStatement({
        artifactPath: tgzPath,
        version: '0.3.0',
        sequence: -1,
        issued: '2026-12-20T00:00:00.000Z',
        now,
      }),
    ).toThrow(/non-negative integer/)

    const linkTgz = join(workDir, 'link-cli.tgz')
    symlinkSync(tgzPath, linkTgz)
    expect(() =>
      buildSoftwareStatement({
        artifactPath: linkTgz,
        filename: 'xpscapes-cli-0.3.0.tgz',
        version: '0.3.0',
        sequence: 0,
        issued: '2026-12-20T00:00:00.000Z',
        now,
      }),
    ).toThrow(/symlinks are refused/)
  })

  it('probes live seed nodes over health/challenge/operator and builds validated statements/nodes.json', async () => {
    const node1 = await startNode({
      dataDir: join(workDir, 'probe-node-1-data'),
      nodeKeyPath: join(workDir, 'probe-node-1.pem'),
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
    })
    const node2 = await startNode({
      dataDir: join(workDir, 'probe-node-2-data'),
      nodeKeyPath: join(workDir, 'probe-node-2.pem'),
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
    })
    cleanup.push(node1, node2)

    const op1 = await registerHardwareOperator(node1, 'eu-homelab')
    const op2 = await registerHardwareOperator(node2, 'europe-west4')

    const probed1 = await probeLiveNode(node1.url)
    const probed2 = await probeLiveNode(node2.url)
    expect(probed1.nodeKey).toBe(node1.nodeKey)
    expect(probed1.operator).toBe(op1.personId)
    expect(probed1.operatorStatement).toBe(op1.statementId)
    expect(probed2.nodeKey).toBe(node2.nodeKey)
    expect(probed2.operatorStatement).toBe(op2.statementId)

    const reg = buildNodeRegistryStatement({
      nodes: [probed2, probed1],
      sequence: 0,
      ttlDays: 120,
      allowPlainHttp: true,
      clampEntryExpires: true,
    })
    expect(reg.v).toBe(1)
    expect(reg.kind).toBe('node-registry')
    expect(reg.nodes).toHaveLength(2)
    // Deterministic sort by nodeKey
    expect(reg.nodes.map((n) => n.nodeKey)).toEqual([node1.nodeKey, node2.nodeKey].toSorted(compareUtf8))

    // Rejects ttlDays > 180, fewer than 2 nodes, duplicate nodeKey, missing operatorStatement
    expect(() =>
      buildNodeRegistryStatement({
        nodes: [probed1, probed2],
        sequence: 0,
        ttlDays: 181,
        allowPlainHttp: true,
      }),
    ).toThrow(/must not exceed 180/)

    expect(() =>
      buildNodeRegistryStatement({
        nodes: [probed1],
        sequence: 0,
        ttlDays: 90,
        allowPlainHttp: true,
      }),
    ).toThrow(/at least 2/)

    expect(() =>
      buildNodeRegistryStatement({
        nodes: [probed1, probed1],
        sequence: 0,
        ttlDays: 90,
        allowPlainHttp: true,
      }),
    ).toThrow(/Duplicate nodeKey/)

    expect(() =>
      buildNodeRegistryStatement({
        nodes: [{ ...probed1, operatorStatement: '' }, probed2],
        sequence: 0,
        ttlDays: 90,
        allowPlainHttp: true,
      }),
    ).toThrow(/operatorStatement/)

    // CLI round-trip for --roots, --software, and --registry --node ...
    const bootA = await makeBootstrap({ seed: 'cli-rt', project: 'xpscapes', branch: 'root' })
    const bootIn = join(workDir, 'cli-boot.json')
    const rootsOut = join(workDir, 'cli-roots.json')
    writeFileSync(bootIn, JSON.stringify(bootA.boot))
    expect(await runPrepareCli(['--roots', bootIn, '--out', rootsOut])).toBe(0)
    expect((await parseRootsFileJson(JSON.parse(readFileSync(rootsOut, 'utf8'))))[0]!.chain).toBe(bootA.chain)

    const swOut = join(workDir, 'cli-software.json')
    const tgzPath = join(workDir, 'xpscapes-cli-0.3.0.tgz')
    expect(
      await runPrepareCli([
        '--software',
        '--tarball',
        tgzPath,
        '--version',
        '0.3.0',
        '--sequence',
        '0',
        '--out',
        swOut,
      ]),
    ).toBe(0)
    expect(JSON.parse(readFileSync(swOut, 'utf8')).kind).toBe('software-release')

    const regOut = join(workDir, 'cli-nodes.json')
    expect(
      await runPrepareCli([
        '--registry',
        '--node',
        node1.url,
        '--node',
        node2.url,
        '--sequence',
        '0',
        '--ttl-days',
        '90',
        '--allow-http',
        '--out',
        regOut,
      ]),
    ).toBe(0)
    const regFile = JSON.parse(readFileSync(regOut, 'utf8')) as { kind: string; nodes: unknown[] }
    expect(regFile.kind).toBe('node-registry')
    expect(regFile.nodes).toHaveLength(2)
  })

  it('scans ONLY public static subtrees for R2 mirror, strips private files/Git internals, enforces Cache-Control, and refuses symlinks/secrets', () => {
    const dataDir = join(workDir, 'r2-data')
    mkdirSync(dataDir, { recursive: true })

    // Create a real bare repo and dumb-HTTP static mirror (which includes Git config + hooks that MUST NOT leak!)
    const bareGitDir = join(dataDir, 'git', 'first-light.git')
    const mirrorGitDir = join(dataDir, 'mirrors', 'first-light.git')
    mkdirSync(join(dataDir, 'git'), { recursive: true })
    mkdirSync(join(dataDir, 'mirrors'), { recursive: true })
    execFileSync('git', ['init', '--bare', '--quiet', '--initial-branch=main', bareGitDir])
    const env = {
      ...process.env,
      GIT_DIR: bareGitDir,
      GIT_AUTHOR_NAME: 'Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Author',
      GIT_COMMITTER_EMAIL: 'author@example.invalid',
    }
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      env,
      input: '(scape "First Light" :language 2)\n',
      encoding: 'utf8',
    }).trim()
    const tree = execFileSync('git', ['mktree'], {
      env,
      input: `100644 blob ${blob}\tscape.pal\n`,
      encoding: 'utf8',
    }).trim()
    const commit = execFileSync('git', ['commit-tree', tree, '-m', 'init'], { env, encoding: 'utf8' }).trim()
    execFileSync('git', ['update-ref', 'refs/heads/main', commit], { env })
    mirror(bareGitDir, mirrorGitDir)

    // Populate releases/, expressions/, vault/
    const relHex = 'a'.repeat(64)
    const exprHex = 'b'.repeat(64)
    const vaultHex = 'c'.repeat(64)
    mkdirSync(join(dataDir, 'releases', 'first-light'), { recursive: true })
    mkdirSync(join(dataDir, 'expressions'), { recursive: true })
    mkdirSync(join(dataDir, 'vault', 'cipher1'), { recursive: true })
    writeFileSync(join(dataDir, 'releases', 'first-light', `${relHex}.scape`), Buffer.from('scape-bytes'))
    writeFileSync(join(dataDir, 'releases', 'first-light', `${relHex}.proof.json`), '{"bytes":"AA==","signatures":[]}')
    writeFileSync(join(dataDir, 'releases', 'first-light', `${relHex}.trust.json`), '{"project":"first-light"}')
    writeFileSync(join(dataDir, 'expressions', `${exprHex}.json`), '{"id":"closure2:bbb"}')
    writeFileSync(join(dataDir, 'vault', 'cipher1', `${vaultHex}.bin`), Buffer.from('ciphertext-blob'))

    // Populate sensitive / non-public top-level files that MUST NEVER be exported
    mkdirSync(join(dataDir, 'keys'), { recursive: true })
    mkdirSync(join(dataDir, 'meta'), { recursive: true })
    mkdirSync(join(dataDir, 'operator'), { recursive: true })
    writeFileSync(join(dataDir, 'keys', 'node-key.pem'), 'PRIVATE')
    writeFileSync(join(dataDir, 'node-key.pem'), 'PRIVATE')
    writeFileSync(join(dataDir, 'roots.json'), '{"v":1,"roots":[]}')
    writeFileSync(join(dataDir, '.env'), 'SECRET=1')
    writeFileSync(join(dataDir, 'meta', 'repos.json'), '{}')
    writeFileSync(join(dataDir, 'operator', 'statement.json'), '{}')

    // Build manifest twice -> byte-identical deterministic SHA-256!
    const m1 = buildMirrorManifest(dataDir)
    const m2 = buildMirrorManifest(dataDir)
    expect(m1.protocol).toBe(MIRROR_MANIFEST_PROTOCOL)
    expect(m1.manifestSha256).toBe(m2.manifestSha256)
    expect(JSON.stringify(m1)).toBe(JSON.stringify(m2))

    const paths = m1.files.map((f) => f.path)
    // Public assets ARE present
    expect(paths).toContain(`releases/first-light/${relHex}.scape`)
    expect(paths).toContain(`releases/first-light/${relHex}.proof.json`)
    expect(paths).toContain(`releases/first-light/${relHex}.trust.json`)
    expect(paths).toContain(`expressions/${exprHex}.json`)
    expect(paths).toContain(`vault/cipher1/${vaultHex}.bin`)
    expect(paths).toContain('mirrors/first-light.git/HEAD')
    expect(paths).toContain('mirrors/first-light.git/info/refs')
    expect(paths.some((p) => p.startsWith('mirrors/first-light.git/objects/'))).toBe(true)

    // Private / sensitive paths and Git internals are STRICTLY ABSENT
    expect(paths.some((p) => p.includes('node-key') || p.includes('roots.json') || p.includes('.env'))).toBe(false)
    expect(paths.some((p) => p.startsWith('git/') || p.startsWith('keys/') || p.startsWith('meta/'))).toBe(false)
    expect(paths.some((p) => p.includes('/config') || p.includes('/hooks/') || p.includes('/description'))).toBe(false)

    // Cache-Control verification
    const byPath = new Map(m1.files.map((f) => [f.path, f]))
    expect(byPath.get(`releases/first-light/${relHex}.scape`)?.cacheControl).toBe(IMMUTABLE_CACHE_CONTROL)
    expect(byPath.get(`releases/first-light/${relHex}.proof.json`)?.cacheControl).toBe(IMMUTABLE_CACHE_CONTROL)
    expect(byPath.get(`releases/first-light/${relHex}.trust.json`)?.cacheControl).toBe(TRUST_CACHE_CONTROL)
    expect(byPath.get(`vault/cipher1/${vaultHex}.bin`)?.cacheControl).toBe(IMMUTABLE_CACHE_CONTROL)
    expect(byPath.get(`expressions/${exprHex}.json`)?.cacheControl).toBe(SHORT_CACHE_CONTROL)
    expect(cacheControlForPath('catalog')).toBe(SHORT_CACHE_CONTROL)
    const objEntry = m1.files.find(
      (f) => f.path.startsWith('mirrors/first-light.git/objects/') && !f.path.endsWith('/info/packs'),
    )
    expect(objEntry?.cacheControl).toBe(IMMUTABLE_CACHE_CONTROL)

    // Dry-run writes manifest & returns plan without invoking execRunner
    const calls: Array<{ bin: string; args: readonly string[] }> = []
    const manifestOut = join(workDir, 'mirror-manifest.json')
    const dryRes = syncMirrorToR2({
      dataDir,
      bucket: 'xpscapes-mirror',
      manifestOut,
      execRunner: (bin, args) => calls.push({ bin, args }),
    })
    expect(dryRes.mode).toBe('dry-run')
    expect(dryRes.uploaded).toBe(0)
    expect(calls).toHaveLength(0)
    expect(existsSync(manifestOut)).toBe(true)

    // Execute with wrangler & rclone
    const execWrangler = syncMirrorToR2({
      dataDir,
      bucket: 'xpscapes-mirror',
      prefix: 'seed-edge',
      execute: true,
      tool: 'wrangler',
      execRunner: (bin, args) => calls.push({ bin, args }),
    })
    expect(execWrangler.mode).toBe('execute')
    expect(execWrangler.uploaded).toBe(m1.fileCount)
    expect(calls[0]!.bin).toBe('wrangler')
    expect(calls[0]!.args).toContain('r2')
    expect(calls[0]!.args).toContain('--cache-control')

    const rcloneCalls: Array<{ bin: string; args: readonly string[] }> = []
    const execRclone = syncMirrorToR2({
      dataDir,
      bucket: 'xpscapes-mirror',
      execute: true,
      tool: 'rclone',
      remote: 'cf-r2',
      execRunner: (bin, args) => rcloneCalls.push({ bin, args }),
    })
    expect(execRclone.uploaded).toBe(m1.fileCount)
    expect(rcloneCalls[0]!.bin).toBe('rclone')
    expect(rcloneCalls[0]!.args[0]).toBe('copyto')
    expect(rcloneCalls[0]!.args[2]).toMatch(/^cf-r2:xpscapes-mirror\//)

    // Strictly refuses path traversal in prefix
    expect(() => syncMirrorToR2({ dataDir, bucket: 'xpscapes-mirror', prefix: '../escape', execute: false })).toThrow(
      /traversal/,
    )

    // Strictly refuses symlink inside public subtree
    const symData = join(workDir, 'r2-symlink-data')
    mkdirSync(join(symData, 'expressions'), { recursive: true })
    const outsideSecret = join(workDir, 'outside-secret.txt')
    writeFileSync(outsideSecret, 'top-secret')
    symlinkSync(outsideSecret, join(symData, 'expressions', `${exprHex}.json`))
    expect(() => buildMirrorManifest(symData)).toThrow(/Refused symlink/)

    // Strictly refuses forbidden sensitive files placed inside public subtrees (.env, node-key.pem, roots.json, keys/)
    for (const badName of ['.env', 'node-key.pem', 'roots.json']) {
      const badData = join(workDir, `r2-bad-${badName.replace(/\W/g, '_')}`)
      mkdirSync(join(badData, 'releases'), { recursive: true })
      writeFileSync(join(badData, 'releases', badName), 'oops')
      expect(() => buildMirrorManifest(badData), badName).toThrow(/Refused forbidden sensitive path/)
    }
    const badKeysDir = join(workDir, 'r2-bad-keys-dir')
    mkdirSync(join(badKeysDir, 'vault', 'keys'), { recursive: true })
    expect(() => buildMirrorManifest(badKeysDir)).toThrow(/Refused forbidden sensitive path/)

    // Minor #4: dangling symlink at public mirror root MUST be refused (not skipped by existsSync)
    const danglingRootData = join(workDir, 'r2-dangling-root')
    mkdirSync(danglingRootData, { recursive: true })
    symlinkSync(join(workDir, 'nonexistent-target'), join(danglingRootData, 'mirrors'))
    expect(() => buildMirrorManifest(danglingRootData)).toThrow(/Refused symlink at public mirror root/)

    // Minor #5: prefix segment character allowlist
    for (const badPrefix of ['-leading-dash', 'bad$segment', 'a/bad space', '.hidden']) {
      expect(
        () => syncMirrorToR2({ dataDir, bucket: 'xpscapes-mirror', prefix: badPrefix, execute: false }),
        badPrefix,
      ).toThrow(/Invalid prefix segment/)
    }

    // Minor #6: cacheControlForPath refuses non-allowed mirror paths (no overbroad mirrors/ fallback)
    expect(() => cacheControlForPath('mirrors/first-light.git/config')).toThrow(/No public cache policy/)
    expect(() => cacheControlForPath('mirrors/first-light.git/hooks/pre-receive')).toThrow(/No public cache policy/)

    // Minor #7: refuse writing --manifest to an existing symlink target
    const realTarget = join(workDir, 'real-manifest-target.json')
    writeFileSync(realTarget, 'preserve-me')
    const symlinkManifest = join(workDir, 'symlink-manifest.json')
    symlinkSync(realTarget, symlinkManifest)
    expect(() =>
      syncMirrorToR2({ dataDir, bucket: 'xpscapes-mirror', manifestOut: symlinkManifest, execute: false }),
    ).toThrow(/Refused to write --manifest to symlink target/)
    expect(readFileSync(realTarget, 'utf8')).toBe('preserve-me')
  })

  it('enforces cryptographic operator verification, strict nodeOrigin checks, all-active registry entries, and symlink-safe --out', async () => {
    // Blocking #2: probeLiveNode validates/canonicalizes origin with nodeOrigin BEFORE any network fetch!
    let fetchCalled = 0
    const countingFetch = (async () => {
      fetchCalled += 1
      throw new Error('should not be called')
    }) as unknown as typeof fetch

    for (const badOrigin of [
      'http://remote.example.com',
      'https://user:pass@node.example.com',
      'https://node.example.com/subpath',
      'https://node.example.com?q=1',
      'https://node.example.com.',
    ]) {
      await expect(probeLiveNode(badOrigin, { fetchImpl: countingFetch }), badOrigin).rejects.toThrow()
    }
    expect(fetchCalled).toBe(0)

    // Blocking #1: probeLiveNode cryptographically verifies op.statement via /api/v1/identities/:operator
    // and ignores spoofed op.record fields, rejecting forged signatures, mismatched op.id, or wrong originHint.
    const node = await startNode({
      dataDir: join(workDir, 'sec-probe-node-data'),
      nodeKeyPath: join(workDir, 'sec-probe-node.pem'),
      host: '127.0.0.1',
      port: 0,
      rateLimitPerMinute: 0,
    })
    cleanup.push(node)
    const seq0Op = await registerHardwareOperator(node, 'eu-homelab')

    // Fetch real payloads from the honest node so we can tamper with /api/v1/operator in isolation
    const realOpPayload = (await (await fetch(`${node.url}/api/v1/operator`)).json()) as {
      id: string
      record: Record<string, unknown>
      statement: { recordBytesBase64: string; signer: { key: string; keylog: string; signature: string } }
    }

    // 1a. Spoofed unverified op.record wrapper (lying about region & originHint) while op.statement is genuine
    //     MUST still return the cryptographically verified fields from op.statement, NEVER op.record!
    const spoofedWrapperFetch: typeof fetch = async (input, init) => {
      const u = String(input)
      if (u.endsWith('/api/v1/operator')) {
        return new Response(
          JSON.stringify({
            ...realOpPayload,
            record: { ...realOpPayload.record, region: 'EVIL-SPOOFED', originHint: 'https://evil.invalid' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return fetch(input, init)
    }
    const verifiedDespiteWrapper = await probeLiveNode(node.url, { fetchImpl: spoofedWrapperFetch })
    expect(verifiedDespiteWrapper.region).toBe('eu-homelab')
    expect(verifiedDespiteWrapper.originHint).toBe(node.origin)

    // 1b. Forged SSHSIG signature inside op.statement MUST fail closed!
    const forgedSigFetch: typeof fetch = async (input, init) => {
      const u = String(input)
      if (u.endsWith('/api/v1/operator')) {
        return new Response(
          JSON.stringify({
            ...realOpPayload,
            statement: {
              ...realOpPayload.statement,
              signer: {
                ...realOpPayload.statement.signer,
                signature: '-----BEGIN SSH SIGNATURE-----\nZm9yZ2Vk\n-----END SSH SIGNATURE-----',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return fetch(input, init)
    }
    await expect(probeLiveNode(node.url, { fetchImpl: forgedSigFetch })).rejects.toThrow(/signature invalid/)

    // 1c. Mismatched op.id (does not match hash of signed recordBytes) MUST fail closed!
    const badIdFetch: typeof fetch = async (input, init) => {
      const u = String(input)
      if (u.endsWith('/api/v1/operator')) {
        return new Response(JSON.stringify({ ...realOpPayload, id: `stmt1:${'f'.repeat(64)}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return fetch(input, init)
    }
    await expect(probeLiveNode(node.url, { fetchImpl: badIdFetch })).rejects.toThrow(/ID mismatch/)

    // 1d. Signed operator statement whose verified originHint differs from probed target MUST fail closed!
    const mismatchStmtOpSk = testKey('sk-ed25519', 'sec-mismatch-op')
    const mismatchLog = [await inception([mismatchStmtOpSk], [testKey('sk-ed25519', 'sec-mismatch-rot')], [HW_SUITE])]
    const mismatchChecked = await verifyLog(mismatchLog)
    if (mismatchChecked.status !== 'valid') throw new Error('Invalid log')
    const mismatchNow = new Date()
    const mismatchRecBytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 0,
      previous: null,
      nodeKey: node.nodeKey,
      originHint: 'https://different.node.example.com',
      operator: mismatchChecked.state.person,
      roles: ['seed', 'mirror'],
      region: 'eu-homelab',
      since: mismatchNow.toISOString(),
      expires: new Date(mismatchNow.getTime() + 90 * 86_400_000).toISOString(),
    })
    const mismatchStmtId = await recordId('stmt1', mismatchRecBytes)
    const mismatchOriginFetch: typeof fetch = async (input, init) => {
      const u = String(input)
      if (u.endsWith('/api/v1/operator')) {
        return new Response(
          JSON.stringify({
            id: mismatchStmtId,
            record: decodeRecord(mismatchRecBytes),
            statement: {
              recordBytesBase64: encodeBase64(mismatchRecBytes),
              signer: {
                key: mismatchStmtOpSk.publicKey,
                keylog: mismatchChecked.state.head,
                signature: mismatchStmtOpSk.sign(mismatchRecBytes, NODE_OPERATOR_NAMESPACE),
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (u.includes('/api/v1/identities/')) {
        return new Response(JSON.stringify({ person: mismatchChecked.state.person, log: toWireLog(mismatchLog) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return fetch(input, init)
    }
    await expect(probeLiveNode(node.url, { fetchImpl: mismatchOriginFetch })).rejects.toThrow(/originHint mismatch/)

    // 1e. Renewed operator statement (sequence: 1 chained onto sequence: 0) MUST succeed in probeLiveNode!
    const renewNow = new Date()
    const seq1Bytes = encodeRecord({
      v: 1,
      kind: 'node-operator',
      sequence: 1,
      previous: seq0Op.statementId,
      nodeKey: node.nodeKey,
      originHint: node.origin,
      operator: seq0Op.personId,
      roles: ['seed', 'git', 'releases', 'expressions', 'vault', 'mirror'],
      region: 'eu-homelab-renewed',
      since: renewNow.toISOString(),
      expires: new Date(renewNow.getTime() + 160 * 86_400_000).toISOString(),
    })
    const seq1Res = await fetch(`${node.url}/api/v1/operator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(seq1Bytes),
        signer: {
          key: seq0Op.opSk.publicKey,
          keylog: seq0Op.headId,
          signature: seq0Op.opSk.sign(seq1Bytes, NODE_OPERATOR_NAMESPACE),
        },
      }),
    })
    expect(seq1Res.status).toBe(201)
    const seq1Stored = (await seq1Res.json()) as { id: string }
    const probedRenewed = await probeLiveNode(node.url)
    expect(probedRenewed.operatorStatement).toBe(seq1Stored.id)
    expect(probedRenewed.region).toBe('eu-homelab-renewed')
    expect(probedRenewed.nodeKey).toBe(node.nodeKey)

    // Blocking #3: buildNodeRegistryStatement rejects if ANY entry is already expired or not yet active!
    const now = new Date('2026-12-20T00:00:00.000Z')
    const activeEntry = {
      nodeKey: `nodekey1:${'1'.repeat(64)}`,
      originHint: 'https://seed1.example.com',
      operator: verifiedDespiteWrapper.operator,
      operatorStatement: `stmt1:${'a'.repeat(64)}`,
      roles: ['seed', 'mirror'],
      region: 'eu-homelab',
      since: '2026-12-20T00:00:00.000Z',
      expires: '2027-04-01T00:00:00.000Z',
    }
    const expiredEntry = {
      nodeKey: `nodekey1:${'2'.repeat(64)}`,
      originHint: 'https://seed2.example.com',
      operator: verifiedDespiteWrapper.operator,
      operatorStatement: `stmt1:${'b'.repeat(64)}`,
      roles: ['seed', 'mirror'],
      region: 'europe-west4',
      since: '2026-12-01T00:00:00.000Z',
      expires: '2026-12-19T00:00:00.000Z',
    }
    expect(() =>
      buildNodeRegistryStatement({
        nodes: [activeEntry, expiredEntry],
        sequence: 0,
        issued: '2026-12-20T00:00:00.000Z',
        ttlDays: 120,
        now,
      }),
    ).toThrow(/All node registry entries must be active/)

    const futureSinceEntry = {
      ...expiredEntry,
      since: '2026-12-25T00:00:00.000Z',
      expires: '2027-04-01T00:00:00.000Z',
    }
    expect(() =>
      buildNodeRegistryStatement({
        nodes: [activeEntry, futureSinceEntry],
        sequence: 0,
        issued: '2026-12-20T00:00:00.000Z',
        ttlDays: 120,
        now,
      }),
    ).toThrow(/All node registry entries must be active/)

    // Minor #7: prepare-statements.mjs refuses writing --out to an existing symlink target
    const protectedTarget = join(workDir, 'protected-out.json')
    writeFileSync(protectedTarget, 'do-not-overwrite')
    const symlinkOut = join(workDir, 'symlink-out.json')
    symlinkSync(protectedTarget, symlinkOut)
    const bootIn = join(workDir, 'cli-boot.json')
    await expect(runPrepareCli(['--roots', bootIn, '--out', symlinkOut])).rejects.toThrow(
      /Refused to write --out to symlink target/,
    )
    expect(readFileSync(protectedTarget, 'utf8')).toBe('do-not-overwrite')
  })
})
