import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CHECKPOINT_GRANT,
  OFFICIAL_REGISTRY_BRANCH,
  OFFICIAL_REGISTRY_PROJECT,
  ROTATION_NAMESPACE,
  boundsText,
  decodeRelease,
  decodeRotation,
  encodeEntry,
  encodeGrant,
  encodeRotation,
  joinBytes,
  policyOrder,
  recordId,
  scopeSlot,
  slotOf,
  type HeadFile,
  type PolicyRotation,
  type RootRef,
  type ScopeGrant,
} from '../../deps.ts'
import { start } from '../../main.ts'
import { makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { anchorEntry, rotationEntry } from '../identity/_domain/entry.ts'
import { readKeyFile } from '../identity/_domain/keys.ts'
import {
  checkpointFile,
  headsFile,
  readCheckpoint,
  recordsFile,
  rootFile,
  saveKeyLog,
  writeCheckpoint,
  type Identity,
} from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { signEntry } from '../identity/rotate.ts'
import { ownersFileFromJson, ownersFileToJson } from '../owners/_schemas/owners-file.ts'
import { snapshot } from '../owners/testing.ts'
import { readProjectFile, writeProjectFile } from '../scape/_repo/folder.ts'
import { policyId } from '../scape/_schemas/project.ts'
import { jsonText } from '../shared/_services/files.ts'
import { packScopeEvidence } from './_domain/evidence.ts'
import { SCOPE_REFUSE, SCOPE_WARN } from './_domain/refusals.ts'
import {
  readScopeHeads,
  readScopeRecords,
  readStoredRoot,
  writeScopeHeads,
  writeScopeRecords,
  writeStoredRoot,
} from './_repo/store.ts'
import { parseRootJson } from './_schemas/files.ts'

const NOW = new Date('2027-06-01T12:00:00Z')

interface Actor {
  t: TestEnv
  id: Identity
  paper: string
  keylogFile: string
}

const cleanups: (() => void)[] = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

async function makeActor(label: string, now: Date = NOW): Promise<Actor> {
  const t = testEnv()
  t.env.now = () => now
  t.env.bootstrap = null
  cleanups.push(() => t.cleanup())
  const id = await makeIdentity(t, { hybrid: false })
  const paper = join(t.dir, 'keys', 'paper')
  const keylogFile = join(t.dir, `${label}-keylog.json`)
  writeFileSync(keylogFile, jsonText(logToJson(id.log)))
  return { t, id, paper, keylogFile }
}

function runActor(
  actor: Actor,
  cwd: string,
  argv: string[],
  overrides: Partial<TestEnv['env']> = {},
): Promise<{ code: number; out: string; err: string }> {
  return start(argv, { ...actor.t.env, cwd, ...overrides }).then((code) => ({
    code,
    out: actor.t.takeOut(),
    err: actor.t.takeErr(),
  }))
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: 'ignore',
  })
}

function makeGitChannel(baseDir: string, withOrigin = false): { worktree: string; bare?: string } {
  const worktree = join(baseDir, 'root-acts')
  mkdirSync(worktree, { recursive: true })
  git(worktree, ['init', '-b', 'main'])
  git(worktree, ['config', 'user.name', 'Test'])
  git(worktree, ['config', 'user.email', 'test@example.com'])
  if (!withOrigin) return { worktree }
  const bare = join(baseDir, 'root-acts.git')
  mkdirSync(bare, { recursive: true })
  git(bare, ['init', '--bare', '-b', 'main'])
  git(worktree, ['remote', 'add', 'origin', bare])
  return { worktree, bare }
}

function makeRoleScape(actor: Actor, project: string, branch = 'main', folderName = 'role-scape'): { root: string } {
  const created = makeScape(actor.t, folderName)
  const file = readProjectFile(created.root)!
  writeProjectFile(created.root, { v: 1, project, branch, repo: file.repo })
  git(created.root, ['add', '-A'])
  git(created.root, ['commit', '-q', '-m', 'role project'])
  return created
}

/** Lightweight in-memory mock node for /health, /identities, /scope, and /scope/heads. */
function makeMockNode(
  options: {
    clockDate?: Date
    requireNeedTries?: number
    rootRef?: RootRef
  } = {},
) {
  const logs = new Map<string, unknown>()
  const scopeFiles: { record: string; logs: unknown[] }[] = []
  const heads: HeadFile[] = []
  let headPostAttempts = 0
  let customEvidence: Map<string, string> = new Map()
  let clockDate = options.clockDate ?? NOW

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = init?.method ?? 'GET'
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      date: clockDate.toUTCString(),
    }

    if (method === 'GET' && url.pathname === '/api/v1/health') {
      return new Response(
        JSON.stringify({
          protocol: 'xpscapes-node@1',
          origin: url.origin,
          maxPackageBytes: 100 << 20,
          requireHardware: false,
          now: clockDate.toISOString(),
        }),
        { status: 200, headers },
      )
    }

    if (method === 'POST' && url.pathname === '/api/v1/identities') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { log: { bytes: string }[] }
      const raw0 = Buffer.from(body.log[0]!.bytes, 'base64')
      const person = await recordId('keylog1', new Uint8Array(raw0))
      logs.set(person, body.log)
      return new Response(JSON.stringify({ status: 'stored' }), { status: 201, headers })
    }

    if (method === 'GET' && url.pathname.startsWith('/api/v1/identities/')) {
      const person = decodeURIComponent(url.pathname.slice('/api/v1/identities/'.length))
      const stored = logs.get(person) as { bytes: string }[] | undefined
      if (!stored) return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers })
      const last = stored.at(-1)!
      const head = await recordId('keylog1', new Uint8Array(Buffer.from(last.bytes, 'base64')))
      return new Response(JSON.stringify({ person, head, log: stored }), { status: 200, headers })
    }

    if (method === 'POST' && url.pathname === '/api/v1/scope') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { record: string; logs: unknown[] }
      scopeFiles.push(body)
      return new Response(JSON.stringify({ status: 'stored' }), { status: 201, headers })
    }

    if (method === 'POST' && url.pathname === '/api/v1/scope/heads') {
      headPostAttempts++
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        head: { bytes: string; signatures: HeadFile['signatures'] }
        records: string[]
        logs: unknown[]
      }
      if (options.requireNeedTries && headPostAttempts < options.requireNeedTries) {
        return new Response(
          JSON.stringify({
            code: 'D-HEAD-NEED',
            text: 'Need more records for this head.',
            need: [{ kind: 'change', version: 2 }],
          }),
          { status: 422, headers },
        )
      }
      heads.push({
        bytes: new Uint8Array(Buffer.from(body.head.bytes, 'base64')),
        signatures: body.head.signatures,
      })
      return new Response(JSON.stringify({ status: 'stored' }), { status: 200, headers })
    }

    if (method === 'GET' && url.pathname === '/api/v1/scope') {
      const project = url.searchParams.get('project') ?? ''
      const branch = url.searchParams.get('branch') ?? ''
      const key = `${project}\0${branch}`
      const preset = customEvidence.get(key)
      if (preset !== undefined) {
        return new Response(preset, { status: 200, headers })
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers })
    }

    return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers })
  }

  return {
    fetch,
    address: 'http://127.0.0.1:4199',
    logs,
    scopeFiles,
    heads,
    get headPostAttempts() {
      return headPostAttempts
    },
    setClock(d: Date) {
      clockDate = d
    },
    setEvidence(project: string, branch: string, json: string) {
      customEvidence.set(`${project}\0${branch}`, json)
    },
  }
}

describe('private scope files and checkpoint guard', () => {
  let t: TestEnv
  beforeEach(() => {
    t = testEnv()
    t.env.now = () => NOW
    cleanups.push(() => t.cleanup())
  })

  it('stores root.json, heads.json, records.json with 0o600, exact keys, and same-root pinning guard', async () => {
    const owner = await makeActor('owner')
    const headSigner = await makeActor('head')
    const otherOwner = await makeActor('other-owner')
    const rootDir1 = join(owner.t.dir, 'root1')
    const rootDir2 = join(otherOwner.t.dir, 'root2')
    mkdirSync(rootDir1, { recursive: true })
    mkdirSync(rootDir2, { recursive: true })

    const r1 = await runActor(owner, rootDir1, ['scope', 'root', 'xpscapes', 'root', '--heads', headSigner.keylogFile])
    expect(r1.code).toBe(0)
    const r2 = await runActor(otherOwner, rootDir2, [
      'scope',
      'root',
      'other-root',
      'root',
      '--heads',
      headSigner.keylogFile,
    ])
    expect(r2.code).toBe(0)

    const parsed1 = await parseRootJson(readFileSync(join(rootDir1, 'root.json'), 'utf8'), 'root1')
    const parsed2 = await parseRootJson(readFileSync(join(rootDir2, 'root.json'), 'utf8'), 'root2')

    const project = 'software:xp-cli'
    const branch = 'main'
    await writeStoredRoot(t.env.home, project, branch, parsed1.bootstrap)
    const rf = rootFile(t.env.home, project, branch)
    expect(statSync(rf).mode & 0o777).toBe(0o600)
    // Idempotent for identical root.
    expect((await writeStoredRoot(t.env.home, project, branch, parsed1.bootstrap)).hex).toBe(parsed1.hex)
    expect((await readStoredRoot(t.env.home, project, branch))?.hex).toBe(parsed1.hex)

    // Refuses a different root with exact pinning refusal text.
    const expectedPinned: RootRef = {
      project: 'xpscapes',
      branch: 'root',
      chain: parsed1.loaded.pin.first.id,
    }
    await expect(writeStoredRoot(t.env.home, project, branch, parsed2.bootstrap)).rejects.toThrow(
      SCOPE_REFUSE.otherRoot(expectedPinned),
    )

    // Exact key-strictness on root.json, heads.json, records.json, checkpoint.json.
    const rawRoot = JSON.parse(readFileSync(rf, 'utf8')) as Record<string, unknown>
    writeFileSync(rf, jsonText({ ...rawRoot, extra: 1 }))
    await expect(readStoredRoot(t.env.home, project, branch)).rejects.toThrow(SCOPE_REFUSE.fileFields(rf))

    writeScopeRecords(t.env.home, project, branch, [new Uint8Array([1, 2, 3])])
    const recPath = recordsFile(t.env.home, project, branch)
    expect(statSync(recPath).mode & 0o777).toBe(0o600)
    expect(readScopeRecords(t.env.home, project, branch)).toHaveLength(1)
    writeFileSync(recPath, jsonText({ records: [], unknownKey: true }))
    expect(() => readScopeRecords(t.env.home, project, branch)).toThrow(SCOPE_REFUSE.fileFields(recPath))

    writeScopeHeads(t.env.home, project, branch, [])
    const hf = headsFile(t.env.home, project, branch)
    expect(statSync(hf).mode & 0o777).toBe(0o600)
    writeFileSync(hf, jsonText({ heads: [], extra: 2 }))
    expect(() => readScopeHeads(t.env.home, project, branch)).toThrow(SCOPE_REFUSE.fileFields(hf))

    // Checkpoint moves between segments cleanly, refuses plain <-> scoped swap and backward move.
    const pol = 'policy1:' + '1'.repeat(64)
    const seg1 = 'stmt1:' + 'a'.repeat(64)
    const seg2 = 'stmt1:' + 'b'.repeat(64)
    const rot1 = 'stmt1:' + 'c'.repeat(64)
    writeCheckpoint(t.env.home, project, branch, {
      id: 'stmt1:' + '0'.repeat(64),
      sequence: 0,
      manifest: 'sha256:' + 'f'.repeat(64),
      updatedAt: NOW.toISOString(),
      policy: pol,
      rotation: rot1,
      segment: seg1,
    })
    // Moving to a new segment with rotation: null is permitted.
    writeCheckpoint(t.env.home, project, branch, {
      id: 'stmt1:' + '1'.repeat(64),
      sequence: 1,
      manifest: 'sha256:' + 'e'.repeat(64),
      updatedAt: NOW.toISOString(),
      policy: pol,
      rotation: null,
      segment: seg2,
    })
    expect(readCheckpoint(t.env.home, project, branch)?.segment).toBe(seg2)
    // Swapping to segment: null is refused.
    expect(() =>
      writeCheckpoint(t.env.home, project, branch, {
        id: 'stmt1:' + '2'.repeat(64),
        sequence: 2,
        manifest: 'sha256:' + 'd'.repeat(64),
        updatedAt: NOW.toISOString(),
        policy: pol,
        rotation: null,
        segment: null,
      }),
    ).toThrow(CHECKPOINT_GRANT)
    // Extra field in checkpoint.json throws exact key-strictness message.
    const cpf = checkpointFile(t.env.home, project, branch)
    const rawCp = JSON.parse(readFileSync(cpf, 'utf8')) as Record<string, unknown>
    writeFileSync(cpf, jsonText({ ...rawCp, surprise: 42 }))
    expect(() => readCheckpoint(t.env.home, project, branch)).toThrow(SCOPE_REFUSE.fileFields(cpf))
  })
})

describe('xpscapes scope root, grant, renew, revoke, head, fetch, status, sign, verify, owners, doctor', () => {
  it('enforces scope root refusals for role project and overlapping head signer', async () => {
    const owner = await makeActor('root-owner')
    const hs = await makeActor('head-signer')
    const dir = join(owner.t.dir, 'r')
    mkdirSync(dir, { recursive: true })

    const roleRes = await runActor(owner, dir, ['scope', 'root', 'software:bad', 'root', '--heads', hs.keylogFile])
    expect(roleRes.code).toBe(1)
    expect(roleRes.err).toContain(SCOPE_REFUSE.rootHasRole('software:bad'))

    const overlapRes = await runActor(owner, dir, ['scope', 'root', 'xpscapes', 'root', '--heads', owner.keylogFile])
    expect(overlapRes.code).toBe(1)
    expect(overlapRes.err).toContain(SCOPE_REFUSE.headSignerIsOwner())
  })

  it('runs the full lifecycle: root -> grant -> approve (Git channel + node) -> head (with 422 retry) -> sign -> fetch -> verify (--fetch, --accept, --evidence, --reset) -> status', async () => {
    const rootOwner = await makeActor('root-owner')
    const headSigner = await makeActor('head-signer')
    const delegate = await makeActor('delegate')
    const reader = await makeActor('reader')

    const rootDir = join(rootOwner.t.dir, 'root-place')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(rootOwner.t.dir, true)
    const node = makeMockNode({ requireNeedTries: 2 })

    // 1. Create root.json.
    const rootCmd = await runActor(rootOwner, rootDir, [
      'scope',
      'root',
      'xpscapes',
      'root',
      '--heads',
      headSigner.keylogFile,
      '--json',
    ])
    expect(rootCmd.code).toBe(0)
    const rootOut = JSON.parse(rootCmd.out) as { chain: string; hex: string; file: string }
    expect(rootOut.chain).toMatch(/^policy1:[0-9a-f]{64}$/)
    const rootJsonPath = join(rootDir, 'root.json')
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)
    const rootRef: RootRef = { project: 'xpscapes', branch: 'root', chain: rootOut.chain }

    // 2. Write delegate policy file & grant software:xp-cli main.
    const delPolicyPath = join(rootDir, 'delegate-policy.json')
    writeFileSync(delPolicyPath, jsonText({ owners: [delegate.id.config.person], threshold: 1 }))

    // Refusals: non-role project, >399 days, clock skew, policy with version/chain.
    const noRole = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'plain-proj',
      'main',
      '--delegate',
      delPolicyPath,
      '--days',
      '180',
      '--offline',
    ])
    expect(noRole.code).toBe(1)
    expect(noRole.err).toContain(SCOPE_REFUSE.projectNoRole('plain-proj'))

    const tooLong = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:xp-cli',
      'main',
      '--delegate',
      delPolicyPath,
      '--days',
      '400',
      '--offline',
    ])
    expect(tooLong.code).toBe(1)
    expect(tooLong.err).toContain(SCOPE_REFUSE.grantTooLong())

    const badDelPath = join(rootDir, 'bad-delegate.json')
    writeFileSync(
      badDelPath,
      jsonText({ owners: [delegate.id.config.person], threshold: 1, version: 2, chain: 'policy1:' + '1'.repeat(64) }),
    )
    const rotatedDel = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:xp-cli',
      'main',
      '--delegate',
      badDelPath,
      '--days',
      '90',
      '--offline',
    ])
    expect(rotatedDel.code).toBe(1)
    expect(rotatedDel.err).toContain(SCOPE_REFUSE.grantCurrentPolicy())

    // Clock skew refusal (> 5 minutes).
    node.setClock(new Date(NOW.getTime() + 6 * 60 * 1000))
    const skewedGrant = await runActor(
      rootOwner,
      rootDir,
      [
        'scope',
        'grant',
        'software:xp-cli',
        'main',
        '--delegate',
        delPolicyPath,
        '--days',
        '180',
        '--node',
        node.address,
      ],
      { fetch: node.fetch },
    )
    expect(skewedGrant.code).toBe(1)
    expect(skewedGrant.err).toContain(SCOPE_REFUSE.clockSkew())
    node.setClock(NOW)

    // Valid grant.
    const grantRes = await runActor(
      rootOwner,
      rootDir,
      [
        'scope',
        'grant',
        'software:xp-cli',
        'main',
        '--delegate',
        delPolicyPath,
        '--days',
        '180',
        '--bounds-min',
        '1',
        '--bounds-owners',
        delegate.id.config.person,
        '--node',
        node.address,
        '--json',
      ],
      { fetch: node.fetch },
    )
    expect(grantRes.code).toBe(0)
    const grantOut = JSON.parse(grantRes.out) as { id: string; file: string; expires: string }
    expect(grantOut.file).toMatch(/^releases\/scope-[0-9a-f]{12}\.json$/)

    // 3. Approve grant via `owners approve` (pushes to root-acts Git channel + origin bare repo + node!).
    const approveRes = await runActor(
      rootOwner,
      rootDir,
      [
        'owners',
        'approve',
        grantOut.file,
        '--with',
        rootOwner.paper,
        '--channel',
        channel.worktree,
        '--node',
        node.address,
        '--json',
      ],
      { fetch: node.fetch },
    )
    expect(approveRes.code, approveRes.err).toBe(0)
    const approveOut = JSON.parse(approveRes.out) as {
      approves: string[]
      channel: { committed: boolean; pushed: boolean }
      scopeSent: { status: string }[]
    }
    expect(approveOut.approves).toEqual([grantOut.id])
    expect(approveOut.channel.committed).toBe(true)
    expect(approveOut.channel.pushed).toBe(true)
    expect(approveOut.scopeSent[0]?.status).toBe('stored')
    expect(node.scopeFiles).toHaveLength(1)

    // Duplicate slot approval refusal (making a rival grant at the same previous=null slot).
    const rivalGrantBytes = encodeGrant({
      v: 1,
      kind: 'scope-grant',
      root: rootRef,
      rootVersion: 1,
      project: 'software:xp-cli',
      branch: 'main',
      previous: null,
      validThrough: null,
      delegate: { owners: [delegate.id.config.person], threshold: 1 },
      rotation: null,
      expires: '2027-10-01T12:00:00Z',
    })
    const rivalPath = join(rootDir, 'releases', 'scope-aaaaaaaaaaaa.json')
    writeFileSync(rivalPath, jsonText(ownersFileToJson({ record: rivalGrantBytes, logs: [] })))
    const dupRes = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      rivalPath,
      '--with',
      rootOwner.paper,
      '--offline',
    ])
    expect(dupRes.code).toBe(1)
    expect(dupRes.err).toContain(SCOPE_REFUSE.duplicateSlot())

    // > 64 records refusal on `owners approve`.
    const manyArgs = Array.from({ length: 65 }, () => grantOut.file)
    const tooManyRes = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      ...manyArgs,
      '--with',
      rootOwner.paper,
      '--offline',
    ])
    expect(tooManyRes.code).toBe(1)
    expect(tooManyRes.err).toContain(SCOPE_REFUSE.tooManyInEntry())

    // 4. Sign scope head from the BARE root-acts channel (tests bare Git reading + 422 D-HEAD-NEED retry!).
    // First test head refusals: >29 days, unreadable channel, non-head-signer, clock skew.
    const headTooLong = await runActor(headSigner, headSigner.t.dir, [
      'scope',
      'head',
      '--days',
      '30',
      '--channel',
      channel.bare!,
      '--offline',
    ])
    expect(headTooLong.code).toBe(1)
    expect(headTooLong.err).toContain(SCOPE_REFUSE.headTooLong())

    const badChannel = await runActor(headSigner, headSigner.t.dir, [
      'scope',
      'head',
      '--channel',
      join(headSigner.t.dir, 'missing-channel'),
      '--offline',
    ])
    expect(badChannel.code).toBe(1)
    expect(badChannel.err).toContain(SCOPE_REFUSE.channelUnreadable())

    const notHeadSigner = await runActor(delegate, delegate.t.dir, [
      'scope',
      'head',
      '--channel',
      channel.bare!,
      '--offline',
    ])
    expect(notHeadSigner.code).toBe(1)
    expect(notHeadSigner.err).toContain(SCOPE_REFUSE.notHeadSigner('xpscapes', 'root'))

    node.setClock(new Date(NOW.getTime() - 6 * 60 * 1000))
    const skewedHead = await runActor(
      headSigner,
      headSigner.t.dir,
      ['scope', 'head', '--channel', channel.bare!, '--node', node.address],
      { fetch: node.fetch },
    )
    expect(skewedHead.code).toBe(1)
    expect(skewedHead.err).toContain(SCOPE_REFUSE.clockSkew())
    node.setClock(NOW)

    // Real head signing + POST /api/v1/scope/heads retry (422 D-HEAD-NEED on try 1 -> 200 on try 2).
    const headRes = await runActor(
      headSigner,
      headSigner.t.dir,
      ['scope', 'head', '--days', '14', '--channel', channel.bare!, '--node', node.address, '--json'],
      { fetch: node.fetch },
    )
    expect(headRes.code).toBe(0)
    const headOut = JSON.parse(headRes.out) as {
      id: string
      scopes: { project: string; branch: string; tip: string }[]
      posted: { tries: number; status: string }[]
    }
    expect(headOut.scopes).toHaveLength(1)
    expect(headOut.scopes[0]!.tip).toBe(grantOut.id)
    expect(headOut.posted[0]!.tries).toBe(2)
    expect(node.heads).toHaveLength(1)

    // Build portable evidence JSON served by mock node for GET /api/v1/scope.
    const grantFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, grantOut.file), 'utf8')))
    const packed = await packScopeEvidence({
      root: rootRef,
      project: 'software:xp-cli',
      branch: 'main',
      records: [grantFile.record],
      heads: node.heads,
      logs: [...grantFile.logs, headSigner.id.log, delegate.id.log],
      later: [],
    })
    node.setEvidence('software:xp-cli', 'main', packed.json)

    // 5. Role-project `xpscapes sign` (NO policy in xpscapes.json!).
    const scape = makeRoleScape(delegate, 'software:xp-cli', 'main', 'xp-cli-scape')
    await writeStoredRoot(delegate.t.env.home, 'software:xp-cli', 'main', parsedRoot.bootstrap)
    writeScopeRecords(delegate.t.env.home, 'software:xp-cli', 'main', [grantFile.record])
    writeFileSync(
      join(delegate.t.env.home, 'releases', 'software%3Axp-cli', 'main', 'logs.json'),
      jsonText({ logs: [logToJson(grantFile.logs[0]!), logToJson(headSigner.id.log), logToJson(delegate.id.log)] }),
    )

    // Refuses --owner on a role project.
    const roleOwnerFlag = await runActor(delegate, scape.root, ['sign', '--owner', rootOwner.id.config.person])
    expect(roleOwnerFlag.code).toBe(1)
    expect(roleOwnerFlag.err).toContain(SCOPE_REFUSE.roleProjectOwnersFromGrant())

    // Refuses non-owner of delegate team.
    await writeStoredRoot(reader.t.env.home, 'software:xp-cli', 'main', parsedRoot.bootstrap)
    writeScopeRecords(reader.t.env.home, 'software:xp-cli', 'main', [grantFile.record])
    writeFileSync(
      join(reader.t.env.home, 'releases', 'software%3Axp-cli', 'main', 'logs.json'),
      jsonText({ logs: [logToJson(grantFile.logs[0]!), logToJson(delegate.id.log)] }),
    )
    const nonDelSign = await runActor(reader, scape.root, ['sign'])
    expect(nonDelSign.code).toBe(1)
    expect(nonDelSign.err).toContain('not an owner')

    // Refuses ended live grant with exact text.
    const afterExpiry = new Date(Date.parse(grantOut.expires) + 1000)
    const endedSign = await runActor(delegate, scape.root, ['sign'], { now: () => afterExpiry })
    expect(endedSign.code).toBe(1)
    expect(endedSign.err).toContain(
      SCOPE_REFUSE.liveGrantEnded(grantOut.id, 'software:xp-cli', 'main', grantOut.expires),
    )

    // Warns under 30 days left on live grant (and signs cleanly without writing `policy` to xpscapes.json!).
    const nearExpiry = new Date(Date.parse(grantOut.expires) - 10 * 86_400_000)
    const signRes = await runActor(delegate, scape.root, ['sign', '--json'], { now: () => nearExpiry })
    expect(signRes.code).toBe(0)
    expect(signRes.err).toContain('fewer than 30 days left')
    const signed = JSON.parse(signRes.out) as { release: string; sequence: number; package: string; proof: string }
    expect(signed.sequence).toBe(0)
    expect(readProjectFile(scape.root)?.policy).toBeUndefined()

    // 6. `scope fetch`: writes ONLY to --out, never touches $XPSCAPES_HOME, and refuses when no newer evidence.
    const freshReader = await makeActor('fresh-reader')
    const outEvidence = join(freshReader.t.dir, 'ev.json')
    const fetchRes = await runActor(
      freshReader,
      freshReader.t.dir,
      ['scope', 'fetch', 'software:xp-cli', 'main', '--node', node.address, '--out', outEvidence, '--json'],
      { fetch: node.fetch, bootstrap: parsedRoot.hex },
    )
    expect(fetchRes.code).toBe(0)
    expect(existsSync(outEvidence)).toBe(true)
    expect(existsSync(recordsFile(freshReader.t.env.home, 'software:xp-cli', 'main'))).toBe(false)
    expect(existsSync(headsFile(freshReader.t.env.home, 'software:xp-cli', 'main'))).toBe(false)

    // Empty node gives no newer evidence -> exact refusal, exit 3.
    const emptyNode = makeMockNode()
    const noNewerRes = await runActor(
      freshReader,
      freshReader.t.dir,
      ['scope', 'fetch', 'software:xp-cli', 'main', '--node', emptyNode.address],
      { fetch: emptyNode.fetch, bootstrap: parsedRoot.hex },
    )
    expect(noNewerRes.code).toBe(3)
    expect(noNewerRes.err).toContain(SCOPE_REFUSE.noNewerEvidence('software:xp-cli', 'main', 'xpscapes root'))

    // 7. `verify`: D-NO-ROOT (exit 3), --evidence (exit 0), --fetch (no disk writes), --fetch --accept (writes private files).
    const noRootVerify = await runActor(
      freshReader,
      freshReader.t.dir,
      ['verify', signed.package, '--proof', signed.proof, '--json'],
      { bootstrap: null },
    )
    expect(noRootVerify.code).toBe(3)
    expect(JSON.parse(noRootVerify.out).code).toBe('D-NO-ROOT')

    const evVerify = await runActor(
      freshReader,
      freshReader.t.dir,
      ['verify', signed.package, '--proof', signed.proof, '--evidence', outEvidence, '--json'],
      { bootstrap: parsedRoot.hex },
    )
    expect(evVerify.code).toBe(0)
    const evOut = JSON.parse(evVerify.out) as {
      status: string
      segment: string
      usableUntil: string
      accepted: boolean
    }
    expect(evOut.status).toBe('verified')
    expect(evOut.segment).toBe(grantOut.id)
    expect(evOut.usableUntil).toBeTruthy()
    expect(evOut.accepted).toBe(false)

    // --fetch without --accept verifies in memory and writes NOTHING to $XPSCAPES_HOME.
    const fetchVerify = await runActor(
      freshReader,
      freshReader.t.dir,
      ['verify', signed.package, '--proof', signed.proof, '--fetch', '--node', node.address, '--json'],
      { fetch: node.fetch, bootstrap: parsedRoot.hex },
    )
    expect(fetchVerify.code).toBe(0)
    expect(existsSync(checkpointFile(freshReader.t.env.home, 'software:xp-cli', 'main'))).toBe(false)
    expect(existsSync(recordsFile(freshReader.t.env.home, 'software:xp-cli', 'main'))).toBe(false)

    // --fetch --accept writes root.json, checkpoint.json, records.json, heads.json, logs.json!
    const acceptVerify = await runActor(
      freshReader,
      freshReader.t.dir,
      ['verify', signed.package, '--proof', signed.proof, '--fetch', '--accept', '--node', node.address, '--json'],
      { fetch: node.fetch, bootstrap: parsedRoot.hex },
    )
    expect(acceptVerify.code).toBe(0)
    expect(JSON.parse(acceptVerify.out).accepted).toBe(true)
    expect(readCheckpoint(freshReader.t.env.home, 'software:xp-cli', 'main')?.segment).toBe(grantOut.id)
    expect(readScopeRecords(freshReader.t.env.home, 'software:xp-cli', 'main').length).toBeGreaterThanOrEqual(1)
    expect(readScopeHeads(freshReader.t.env.home, 'software:xp-cli', 'main')).toHaveLength(1)

    // Subsequent offline verify (no --fetch, no --evidence) succeeds from stored private files under the built-in root!
    const offlineVerify = await runActor(
      freshReader,
      freshReader.t.dir,
      ['verify', signed.package, '--proof', signed.proof, '--json'],
      { bootstrap: parsedRoot.hex },
    )
    expect(offlineVerify.code).toBe(0)

    // 8. `scope status` prints chain, segments, live grant, newest head, usableUntil.
    const statusRes = await runActor(
      freshReader,
      freshReader.t.dir,
      ['scope', 'status', 'software:xp-cli', 'main', '--json'],
      { bootstrap: parsedRoot.hex },
    )
    expect(statusRes.code).toBe(0)
    const statusOut = JSON.parse(statusRes.out) as {
      chain: string[]
      liveGrant: { id: string }
      newestHeadExpires: string
      usableUntil: string
      ended: null
    }
    expect(statusOut.chain).toEqual([grantOut.id])
    expect(statusOut.liveGrant.id).toBe(grantOut.id)
    expect(statusOut.newestHeadExpires).toBeTruthy()
    expect(statusOut.usableUntil).toBeTruthy()
    expect(statusOut.ended).toBeNull()

    // 9. Revoke (--none) -> approve -> verify --reset removes stale checkpoint!
    const revRes = await runActor(rootOwner, rootDir, [
      'scope',
      'revoke',
      'software:xp-cli',
      'main',
      '--none',
      '--json',
    ])
    expect(revRes.code).toBe(0)
    const revOut = JSON.parse(revRes.out) as { id: string; file: string }
    const approveRev = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      revOut.file,
      '--with',
      rootOwner.paper,
      '--offline',
    ])
    expect(approveRev.code).toBe(0)
    // Revoking again refuses as already ended.
    const revAgain = await runActor(rootOwner, rootDir, ['scope', 'revoke', 'software:xp-cli', 'main', '--none'])
    expect(revAgain.code).toBe(1)
    expect(revAgain.err).toContain(SCOPE_REFUSE.alreadyEnded())

    // Build evidence with the revoke record so freshReader's checkpoint (release 0) becomes D-STALE with reset: null.
    const revFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, revOut.file), 'utf8')))
    const revEvidencePath = join(freshReader.t.dir, 'rev-ev.json')
    const revPacked = await packScopeEvidence({
      root: rootRef,
      project: 'software:xp-cli',
      branch: 'main',
      records: [grantFile.record, revFile.record],
      heads: node.heads,
      logs: [...revFile.logs, headSigner.id.log, delegate.id.log],
      later: [],
    })
    writeFileSync(revEvidencePath, revPacked.json)

    const resetRes = await runActor(
      freshReader,
      freshReader.t.dir,
      ['verify', '--reset', 'software:xp-cli', 'main', '--evidence', revEvidencePath, '--json'],
      { bootstrap: parsedRoot.hex },
    )
    expect(resetRes.code).toBe(0)
    expect(JSON.parse(resetRes.out).to).toBeNull()
    expect(readCheckpoint(freshReader.t.env.home, 'software:xp-cli', 'main')).toBeUndefined()
  })

  it('enforces scope grant cut, warning, --revive, renew bounds/56-record warning, and renewal-after-device-removal guard', async () => {
    const rootOwner = await makeActor('r-owner')
    const headSigner = await makeActor('h-signer')
    const delA = await makeActor('del-a')
    const delB = await makeActor('del-b')
    const delExtra = await makeActor('del-extra')

    const rootDir = join(rootOwner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    expect(
      (await runActor(rootOwner, rootDir, ['scope', 'root', 'xpscapes', 'root', '--heads', headSigner.keylogFile]))
        .code,
    ).toBe(0)
    const rootJsonPath = join(rootDir, 'root.json')
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)

    const polAPath = join(rootDir, 'polA.json')
    const polBPath = join(rootDir, 'polB.json')
    writeFileSync(polAPath, jsonText({ owners: [delA.id.config.person], threshold: 1 }))
    writeFileSync(polBPath, jsonText({ owners: [delB.id.config.person], threshold: 1 }))

    // Initial grant to delA.
    const g1 = JSON.parse(
      (
        await runActor(rootOwner, rootDir, [
          'scope',
          'grant',
          'software:tool',
          'main',
          '--delegate',
          polAPath,
          '--days',
          '100',
          '--bounds-min',
          '1',
          '--bounds-owners',
          delA.id.config.person,
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    expect(
      (await runActor(rootOwner, rootDir, ['owners', 'approve', g1.file, '--with', rootOwner.paper, '--offline'])).code,
    ).toBe(0)

    // Renew refuses --delegate, --through, or narrowing bounds.
    const badRenew1 = await runActor(rootOwner, rootDir, [
      'scope',
      'renew',
      'software:tool',
      'main',
      '--days',
      '120',
      '--delegate',
      polBPath,
      '--offline',
    ])
    expect(badRenew1.code).toBe(1)
    expect(badRenew1.err).toContain(SCOPE_REFUSE.renewChangesOnly())

    // Renew with wider bounds succeeds; also test --all.
    const wideOwners = policyOrder([delA.id.config.person, delExtra.id.config.person])
    const r1 = await runActor(rootOwner, rootDir, [
      'scope',
      'renew',
      'software:tool',
      'main',
      '--days',
      '150',
      '--bounds-owners',
      wideOwners.join(','),
      '--offline',
      '--json',
    ])
    expect(r1.code).toBe(0)
    const r1Out = JSON.parse(r1.out) as { file: string }
    expect(
      (await runActor(rootOwner, rootDir, ['owners', 'approve', r1Out.file, '--with', rootOwner.paper, '--offline']))
        .code,
    ).toBe(0)

    // Narrowing bounds back to just delA is refused.
    const narrowRenew = await runActor(rootOwner, rootDir, [
      'scope',
      'renew',
      'software:tool',
      'main',
      '--days',
      '160',
      '--bounds-owners',
      delA.id.config.person,
      '--offline',
    ])
    expect(narrowRenew.code).toBe(1)
    expect(narrowRenew.err).toContain(SCOPE_REFUSE.renewChangesOnly())

    // Renewal after delegate removed a device in latest key log entry is refused by `owners approve`!
    const extraDev = delA.t.software('del-a-extra')
    const paperKey = readKeyFile(delA.paper)
    const head0 = delA.id.state.entries.at(-1)!
    const eAdd = await rotationEntry(
      head0,
      paperKey.line,
      [head0.entry.devices[0]!, extraDev.line],
      [paperKey.line],
      [],
    )
    const signedAdd = await signEntry(delA.t.env, delA.id, paperKey, encodeEntry(eAdd), [extraDev])
    const head1 = signedAdd.state.entries.at(-1)!
    const eRem = await rotationEntry(head1, paperKey.line, [head0.entry.devices[0]!], [paperKey.line], [])
    const signedRem = await signEntry(delA.t.env, { ...delA.id, ...signedAdd }, paperKey, encodeEntry(eRem), [])
    saveKeyLog(delA.t.env.home, signedRem.log)
    // Put delA's updated log (whose latest entry removed extraDev) into rootOwner's branch logs.
    writeFileSync(
      join(rootOwner.t.env.home, 'releases', 'xpscapes', 'root', 'logs.json'),
      jsonText({ logs: [logToJson(signedRem.log)] }),
    )
    const r2 = JSON.parse(
      (await runActor(rootOwner, rootDir, ['scope', 'renew', '--all', '--days', '180', '--offline', '--json'])).out,
    ) as { renewed: { file: string }[] }
    const approveAfterRemoval = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      r2.renewed[0]!.file,
      '--with',
      rootOwner.paper,
      '--offline',
    ])
    expect(approveAfterRemoval.code).toBe(1)
    expect(approveAfterRemoval.err).toContain(SCOPE_REFUSE.renewalAfterDeviceRemoval())

    // New delegate without --through or --none is refused.
    const noCut = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:tool',
      'main',
      '--delegate',
      polBPath,
      '--days',
      '90',
      '--offline',
    ])
    expect(noCut.code).toBe(1)
    expect(noCut.err).toContain(SCOPE_REFUSE.newDelegateNeedsCut())

    // Unheld --through cut is refused.
    const unheldCut = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:tool',
      'main',
      '--delegate',
      polBPath,
      '--days',
      '90',
      '--through',
      'stmt1:' + '7'.repeat(64),
      '--offline',
    ])
    expect(unheldCut.code).toBe(1)
    expect(unheldCut.err).toContain(SCOPE_REFUSE.cutNotHeld())

    // Sign release 0 as delA, put its proof in rootDir/releases/, then switch to delB with --through <id>!
    const scape = makeRoleScape(delA, 'software:tool', 'main', 'tool-scape')
    const g1File = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, g1.file), 'utf8')))
    const r1File = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, r1Out.file), 'utf8')))
    await writeStoredRoot(delA.t.env.home, 'software:tool', 'main', parsedRoot.bootstrap)
    writeScopeRecords(delA.t.env.home, 'software:tool', 'main', [g1File.record, r1File.record])
    writeFileSync(
      join(delA.t.env.home, 'releases', 'software%3Atool', 'main', 'logs.json'),
      jsonText({ logs: [logToJson(r1File.logs[0]!), logToJson(signedRem.log)] }),
    )
    const rel0 = JSON.parse((await runActor(delA, scape.root, ['sign', '--json'])).out) as {
      release: string
      sequence: number
      proof: string
    }
    writeFileSync(join(rootDir, 'releases', 'cut-r0.proof.json'), readFileSync(rel0.proof))

    const switchRes = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:tool',
      'main',
      '--delegate',
      polBPath,
      '--days',
      '90',
      '--through',
      rel0.release,
      '--offline',
      '--json',
    ])
    expect(switchRes.code).toBe(0)
    expect(switchRes.err).toContain(SCOPE_WARN.doNotSignAfterCut(rel0.sequence))
    const switchOut = JSON.parse(switchRes.out) as { file: string }
    expect(
      (
        await runActor(rootOwner, rootDir, [
          'owners',
          'approve',
          switchOut.file,
          '--with',
          rootOwner.paper,
          '--offline',
        ])
      ).code,
    ).toBe(0)

    // Trying to grant delA again without --revive is refused with exact text!
    const reviveRefused = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:tool',
      'main',
      '--delegate',
      polAPath,
      '--days',
      '90',
      '--none',
      '--offline',
    ])
    expect(reviveRefused.code).toBe(1)
    expect(reviveRefused.err).toContain(SCOPE_REFUSE.needsRevive(g1.id))

    // With --revive it succeeds!
    const reviveOk = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      'software:tool',
      'main',
      '--delegate',
      polAPath,
      '--days',
      '90',
      '--none',
      '--revive',
      '--offline',
    ])
    expect(reviveOk.code).toBe(0)
  })

  it('triggers root alarm (refuses head), scope alarm (omits only alarmed scope), and delegate alarm (omits only alarmed scope)', async () => {
    const rootOwner = await makeActor('alarm-root')
    const headSigner = await makeActor('alarm-head')
    const delA = await makeActor('alarm-del-a')
    const delB = await makeActor('alarm-del-b')
    const delC = await makeActor('alarm-del-c')

    const rootDir = join(rootOwner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(rootOwner.t.dir)

    const rootRes = JSON.parse(
      (
        await runActor(rootOwner, rootDir, [
          'scope',
          'root',
          'xpscapes',
          'root',
          '--heads',
          headSigner.keylogFile,
          '--json',
        ])
      ).out,
    ) as { chain: string }
    const rootRef: RootRef = { project: 'xpscapes', branch: 'root', chain: rootRes.chain }

    const polA = join(rootDir, 'polA.json')
    const polB = join(rootDir, 'polB.json')
    writeFileSync(polA, jsonText({ owners: [delA.id.config.person], threshold: 1 }))
    writeFileSync(polB, jsonText({ owners: [delB.id.config.person], threshold: 1 }))

    // Grant TWO scopes (software:alpha and software:beta) and approve both in ONE entry!
    const gA = JSON.parse(
      (
        await runActor(rootOwner, rootDir, [
          'scope',
          'grant',
          'software:alpha',
          'main',
          '--delegate',
          polA,
          '--days',
          '180',
          '--bounds-min',
          '1',
          '--bounds-owners',
          policyOrder([delA.id.config.person, delC.id.config.person]).join(','),
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    const gB = JSON.parse(
      (
        await runActor(rootOwner, rootDir, [
          'scope',
          'grant',
          'software:beta',
          'main',
          '--delegate',
          polB,
          '--days',
          '180',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    expect(
      (
        await runActor(rootOwner, rootDir, [
          'owners',
          'approve',
          gA.file,
          gB.file,
          '--with',
          rootOwner.paper,
          '--channel',
          channel.worktree,
        ])
      ).code,
    ).toBe(0)

    // --- 1. Delegate alarm on software:alpha: delA anchors a delegate rotation v2 on a node, NOT held by headSigner ---
    const delRot: PolicyRotation = {
      v: 1,
      kind: 'policy-rotate',
      project: 'software:alpha',
      branch: 'main',
      effectiveAfter: null,
      from: 0,
      chain: policyId({ owners: [delA.id.config.person], threshold: 1 }),
      version: 2,
      previousRotation: null,
      previousPolicy: policyId({ owners: [delA.id.config.person], threshold: 1 }),
      next: {
        owners: policyOrder([delA.id.config.person, delC.id.config.person]),
        threshold: 1,
        version: 2,
        chain: policyId({ owners: [delA.id.config.person], threshold: 1 }),
      },
      joins: [],
      carryDelegations: [],
    }
    const delRotBytes = encodeRotation(delRot)
    const delRotId = await recordId('stmt1', delRotBytes)
    const delRotSlot = await slotOf(delRot)
    const delHead0 = delA.id.state.entries.at(-1)!
    const delPaperKey = readKeyFile(delA.paper)
    const delAnchor = await anchorEntry(delHead0, delPaperKey.line, [{ id: delRotId, slot: delRotSlot }])
    const delSigned = await signEntry(delA.t.env, delA.id, delPaperKey, encodeEntry(delAnchor), [])

    const node = makeMockNode()
    node.logs.set(delA.id.config.person, logToJson(delSigned.log))
    const headAfterDelAlarm = await runActor(
      headSigner,
      headSigner.t.dir,
      ['scope', 'head', '--channel', channel.worktree, '--node', node.address, '--json'],
      { fetch: node.fetch },
    )
    expect(headAfterDelAlarm.code).toBe(0)
    const outDelAlarm = JSON.parse(headAfterDelAlarm.out) as {
      scopes: { project: string }[]
      omitted: { project: string }[]
    }
    expect(outDelAlarm.scopes.map((s) => s.project)).toEqual(['software:beta'])
    expect(outDelAlarm.omitted.map((s) => s.project)).toEqual(['software:alpha'])

    // --- 2. Scope alarm on software:beta: rootOwner anchors an UNHELD scope record for software:beta ---
    const { loadIdentity } = await import('../identity/_repo/home.ts')
    const roLoaded = await loadIdentity(rootOwner.t.env.home)
    const unheldScopeSlot = await scopeSlot({
      v: 1,
      kind: 'scope-revoke',
      root: rootRef,
      rootVersion: 1,
      project: 'software:beta',
      branch: 'main',
      previous: gB.id,
      validThrough: null,
    })
    const fakeRevId = 'stmt1:' + '5'.repeat(64)
    const roPaperKey = readKeyFile(rootOwner.paper)
    const roEntry1 = await anchorEntry(roLoaded.state.entries.at(-1)!, roPaperKey.line, [
      { id: fakeRevId, slot: unheldScopeSlot },
    ])
    const roSigned1 = await signEntry(rootOwner.t.env, roLoaded, roPaperKey, encodeEntry(roEntry1), [])
    // Put roSigned1 on node ONLY (not channel records!) and clear delA alarm from node so software:alpha stays healthy.
    const nodeScopeAlarm = makeMockNode()
    nodeScopeAlarm.logs.set(rootOwner.id.config.person, logToJson(roSigned1.log))
    const headAfterScopeAlarm = await runActor(
      headSigner,
      headSigner.t.dir,
      ['scope', 'head', '--channel', channel.worktree, '--node', nodeScopeAlarm.address, '--json'],
      { fetch: nodeScopeAlarm.fetch },
    )
    expect(headAfterScopeAlarm.code).toBe(0)
    const outScopeAlarm = JSON.parse(headAfterScopeAlarm.out) as {
      scopes: { project: string }[]
      omitted: { project: string }[]
    }
    expect(outScopeAlarm.scopes.map((s) => s.project)).toEqual(['software:alpha'])
    expect(outScopeAlarm.omitted.map((s) => s.project)).toEqual(['software:beta'])

    // --- 3. Root alarm: rootOwner anchors an UNHELD root change v2 -> refuses to sign ANY head! ---
    const nextRootSlot = await slotOf({
      kind: 'policy-rotate',
      project: 'xpscapes',
      branch: 'root',
      chain: rootRes.chain,
      version: 2,
      previousRotation: null,
    } as PolicyRotation)
    const roEntry2 = await anchorEntry(roSigned1.state.entries.at(-1)!, roPaperKey.line, [
      { id: 'stmt1:' + '6'.repeat(64), slot: nextRootSlot },
    ])
    const roSigned2 = await signEntry(
      rootOwner.t.env,
      { ...roLoaded, ...roSigned1 },
      roPaperKey,
      encodeEntry(roEntry2),
      [],
    )
    const nodeRootAlarm = makeMockNode()
    nodeRootAlarm.logs.set(rootOwner.id.config.person, logToJson(roSigned2.log))
    const headAfterRootAlarm = await runActor(
      headSigner,
      headSigner.t.dir,
      ['scope', 'head', '--channel', channel.worktree, '--node', nodeRootAlarm.address],
      { fetch: nodeRootAlarm.fetch },
    )
    expect(headAfterRootAlarm.code).toBe(1)
    expect(headAfterRootAlarm.err).toContain(SCOPE_REFUSE.rootAlarm())
  })

  it('auto-fills carryDelegations, supports --head-signers and --end, refuses missing headSigners and stale carry tips', async () => {
    const owner = await makeActor('carry-owner')
    const head1 = await makeActor('carry-head-1')
    const head2 = await makeActor('carry-head-2')
    const del = await makeActor('carry-del')
    const rootDir = join(owner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })

    expect(
      (await runActor(owner, rootDir, ['scope', 'root', 'xpscapes', 'root', '--heads', head1.keylogFile])).code,
    ).toBe(0)
    const pol = join(rootDir, 'pol.json')
    writeFileSync(pol, jsonText({ owners: [del.id.config.person], threshold: 1 }))

    const g1 = JSON.parse(
      (
        await runActor(owner, rootDir, [
          'scope',
          'grant',
          'software:a',
          'main',
          '--delegate',
          pol,
          '--days',
          '180',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    const g2 = JSON.parse(
      (
        await runActor(owner, rootDir, [
          'scope',
          'grant',
          'software:b',
          'main',
          '--delegate',
          pol,
          '--days',
          '180',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    expect(
      (await runActor(owner, rootDir, ['owners', 'approve', g1.file, g2.file, '--with', owner.paper, '--offline']))
        .code,
    ).toBe(0)

    // Missing head signers refusal.
    const noHeads = await runActor(owner, rootDir, ['owners', 'propose', '--no-head-signers', '--offline'])
    expect(noHeads.code).toBe(1)
    expect(noHeads.err).toContain(SCOPE_REFUSE.missingHeadSigners())

    // Propose root change replacing head1 with head2 and ending software:b -> auto-carries ONLY software:a!
    const prop = await runActor(owner, rootDir, [
      'owners',
      'propose',
      '--head-signers',
      head2.id.config.person,
      '--head-threshold',
      '1',
      '--end',
      'software:b',
      'main',
      '--offline',
      '--json',
    ])
    expect(prop.code).toBe(0)
    const propOut = JSON.parse(prop.out) as { file: string; carryDelegations: { project: string; tip: string }[] }
    expect(propOut.carryDelegations).toEqual([{ project: 'software:a', branch: 'main', tip: g1.id }])

    // Now renew software:a BEFORE approving the proposed root rotation -> approving stale root rotation refuses!
    const ren = JSON.parse(
      (await runActor(owner, rootDir, ['scope', 'renew', 'software:a', 'main', '--days', '200', '--offline', '--json']))
        .out,
    ) as { id: string; file: string }
    expect(
      (await runActor(owner, rootDir, ['owners', 'approve', ren.file, '--with', owner.paper, '--offline'])).code,
    ).toBe(0)

    const staleApprove = await runActor(owner, rootDir, [
      'owners',
      'approve',
      propOut.file,
      '--with',
      owner.paper,
      '--offline',
    ])
    expect(staleApprove.code).toBe(1)
    expect(staleApprove.err).toContain(SCOPE_REFUSE.staleCarryTip(g1.id, 'software:a', 'main', ren.id))
  })

  it('pins official registry root strictly via officialRegistryTrust and refuses --root override', async () => {
    const owner = await makeActor('reg-owner')
    const head = await makeActor('reg-head')
    const del = await makeActor('reg-del')
    const reader = await makeActor('reg-reader')
    const rootDir = join(owner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })

    const rootOut = JSON.parse(
      (await runActor(owner, rootDir, ['scope', 'root', 'xpscapes', 'root', '--heads', head.keylogFile, '--json'])).out,
    ) as { chain: string; hex: string }
    const rootJsonPath = join(rootDir, 'root.json')

    const scape = makeRoleScape(del, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH, 'official-reg')
    const delPol = join(rootDir, 'del.json')
    writeFileSync(delPol, jsonText({ owners: [del.id.config.person], threshold: 1 }))
    const g = JSON.parse(
      (
        await runActor(owner, rootDir, [
          'scope',
          'grant',
          OFFICIAL_REGISTRY_PROJECT,
          OFFICIAL_REGISTRY_BRANCH,
          '--delegate',
          delPol,
          '--days',
          '180',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    const channel = makeGitChannel(owner.t.dir)
    expect(
      (
        await runActor(owner, rootDir, [
          'owners',
          'approve',
          g.file,
          '--with',
          owner.paper,
          '--channel',
          channel.worktree,
        ])
      ).code,
    ).toBe(0)
    expect((await runActor(head, head.t.dir, ['scope', 'head', '--channel', channel.worktree, '--offline'])).code).toBe(
      0,
    )

    const gFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, g.file), 'utf8')))
    const storedHeads = readScopeHeads(head.t.env.home, 'xpscapes', 'root')
    const ev = await packScopeEvidence({
      root: { project: 'xpscapes', branch: 'root', chain: rootOut.chain },
      project: OFFICIAL_REGISTRY_PROJECT,
      branch: OFFICIAL_REGISTRY_BRANCH,
      records: [gFile.record],
      heads: storedHeads,
      logs: [...gFile.logs, head.id.log, del.id.log],
      later: [],
    })
    const evFile = join(reader.t.dir, 'reg-ev.json')
    writeFileSync(evFile, ev.json)

    writeScopeRecords(del.t.env.home, OFFICIAL_REGISTRY_PROJECT, OFFICIAL_REGISTRY_BRANCH, [gFile.record])
    writeFileSync(
      join(del.t.env.home, 'releases', 'registry%3Axpscapes', 'main', 'logs.json'),
      jsonText({ logs: [logToJson(gFile.logs[0]!), logToJson(del.id.log)] }),
    )
    const rel = JSON.parse((await runActor(del, scape.root, ['sign', '--json'], { bootstrap: rootOut.hex })).out) as {
      package: string
      proof: string
    }

    // --root is refused on verify (unsupported option, exit 2) and on sign for registry:xpscapes main (exit 1)!
    const overrideRes = await runActor(
      reader,
      reader.t.dir,
      ['verify', rel.package, '--proof', rel.proof, '--root', rootJsonPath, '--evidence', evFile],
      { bootstrap: rootOut.hex },
    )
    expect(overrideRes.code).toBe(2)

    const signOverrideRes = await runActor(del, scape.root, ['sign', '--root', rootJsonPath], {
      bootstrap: rootOut.hex,
    })
    expect(signOverrideRes.code).toBe(1)
    expect(signOverrideRes.err).toContain('cannot be overridden with --root')

    // Bad/wrong-root saved trust file is IGNORED by officialRegistryTrust, and verify STILL succeeds with warning!
    const badTrust = join(reader.t.dir, 'bad-trust.json')
    writeFileSync(badTrust, '{not valid json')
    const guardedRes = await runActor(
      reader,
      reader.t.dir,
      ['verify', rel.package, '--proof', rel.proof, '--trust', badTrust, '--evidence', evFile, '--json'],
      { bootstrap: rootOut.hex },
    )
    expect(guardedRes.code).toBe(0)
    expect(guardedRes.err).toContain('was ignored')
  })

  it('emits doctor and owners status warnings for 60d/30d grant end, 7d head end, head signer in delegate team, and head key on root machine', async () => {
    const rootOwner = await makeActor('warn-root')
    const headSigner = await makeActor('warn-head')
    const rootDir = join(rootOwner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(rootOwner.t.dir)

    expect(
      (await runActor(rootOwner, rootDir, ['scope', 'root', 'xpscapes', 'root', '--heads', headSigner.keylogFile]))
        .code,
    ).toBe(0)

    // Deliberately make headSigner part of the delegate team AND grant expires in 20 days (<30d), head expires in 5 days (<7d)!
    const delPol = join(rootDir, 'del.json')
    writeFileSync(delPol, jsonText({ owners: [headSigner.id.config.person], threshold: 1 }))
    const g = JSON.parse(
      (
        await runActor(rootOwner, rootDir, [
          'scope',
          'grant',
          'software:warnapp',
          'main',
          '--delegate',
          delPol,
          '--days',
          '20',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { file: string }
    expect(
      (
        await runActor(rootOwner, rootDir, [
          'owners',
          'approve',
          g.file,
          '--with',
          rootOwner.paper,
          '--channel',
          channel.worktree,
        ])
      ).code,
    ).toBe(0)

    // Sign a 5-day head and copy heads.json into rootOwner's home so owners status & doctor see it too.
    expect(
      (
        await runActor(headSigner, headSigner.t.dir, [
          'scope',
          'head',
          '--days',
          '5',
          '--channel',
          channel.worktree,
          '--offline',
        ])
      ).code,
    ).toBe(0)
    const heads = readScopeHeads(headSigner.t.env.home, 'xpscapes', 'root')
    writeScopeHeads(rootOwner.t.env.home, 'xpscapes', 'root', heads)

    // `owners status` on rootDir emits 30d grant warning AND head-signer-in-delegate warning!
    const statusRes = await runActor(rootOwner, rootDir, ['owners', 'status', '--json'])
    expect(statusRes.code).toBe(0)
    const statusJson = JSON.parse(statusRes.out) as { scopeWarnings: { kind: string }[] }
    const kinds = statusJson.scopeWarnings.map((w) => w.kind)
    expect(kinds).toContain('grant-30d')
    expect(kinds).toContain('head-in-delegate')

    // `doctor` on rootDir emits the same warnings in JSON summary checks!
    const docRes = await runActor(rootOwner, rootDir, ['doctor', '--json'])
    const docJson = JSON.parse(docRes.out) as { checks: { id: string }[] }
    const checkIds = docJson.checks.map((c) => c.id)
    expect(checkIds).toContain('scope-grant-30d')
    expect(checkIds).toContain('scope-head-in-delegate')

    // Now test 60-day grant + 7-day head warnings cleanly with a separate delegate!
    const cleanDel = await makeActor('clean-del')
    const cleanPol = join(rootDir, 'clean.json')
    writeFileSync(cleanPol, jsonText({ owners: [cleanDel.id.config.person], threshold: 1 }))
    const g60 = JSON.parse(
      (
        await runActor(rootOwner, rootDir, [
          'scope',
          'grant',
          'software:clean60',
          'main',
          '--delegate',
          cleanPol,
          '--days',
          '45',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { file: string }
    expect(
      (
        await runActor(rootOwner, rootDir, [
          'owners',
          'approve',
          g60.file,
          '--with',
          rootOwner.paper,
          '--channel',
          channel.worktree,
        ])
      ).code,
    ).toBe(0)
    expect(
      (
        await runActor(headSigner, headSigner.t.dir, [
          'scope',
          'head',
          '--days',
          '5',
          '--channel',
          channel.worktree,
          '--offline',
        ])
      ).code,
    ).toBe(0)
    writeScopeHeads(rootOwner.t.env.home, 'xpscapes', 'root', readScopeHeads(headSigner.t.env.home, 'xpscapes', 'root'))

    const doc2 = JSON.parse((await runActor(rootOwner, rootDir, ['doctor', '--json'])).out) as {
      checks: { id: string }[]
    }
    const ids2 = doc2.checks.map((c) => c.id)
    expect(ids2).toContain('scope-grant-60d')
    expect(ids2).toContain('scope-head-7d')

    // Test head-on-root-machine warning (headSigner computer also holds root approval record).
    mkdirSync(join(headSigner.t.env.home, 'releases', 'xpscapes', 'root'), { recursive: true })
    writeFileSync(
      join(headSigner.t.env.home, 'releases', 'xpscapes', 'root', 'anchored.json'),
      jsonText({ anchored: [] }),
    )
    const docHead = JSON.parse((await runActor(headSigner, rootDir, ['doctor', '--json'])).out) as {
      checks: { id: string }[]
    }
    expect(docHead.checks.map((c) => c.id)).toContain('scope-head-on-root-machine')
  })

  it('refuses 65th live scope under one root and warns at 56 records in one root version', async () => {
    const owner = await makeActor('cap-owner')
    const head = await makeActor('cap-head')
    const del = await makeActor('cap-del')
    const rootDir = join(owner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const rootOut = JSON.parse(
      (await runActor(owner, rootDir, ['scope', 'root', 'xpscapes', 'root', '--heads', head.keylogFile, '--json'])).out,
    ) as { chain: string }
    const rootRef: RootRef = { project: 'xpscapes', branch: 'root', chain: rootOut.chain }
    const delPol = join(rootDir, 'del.json')
    writeFileSync(delPol, jsonText({ owners: [del.id.config.person], threshold: 1 }))

    // Create 64 live scopes and anchor all 64 in ONE key log entry!
    const grants: ScopeGrant[] = []
    const files: string[] = []
    for (let i = 0; i < 64; i++) {
      const rec: ScopeGrant = {
        v: 1,
        kind: 'scope-grant',
        root: rootRef,
        rootVersion: 1,
        project: `software:app-${String(i).padStart(2, '0')}`,
        branch: 'main',
        previous: null,
        validThrough: null,
        delegate: { owners: [del.id.config.person], threshold: 1 },
        rotation: null,
        expires: '2027-12-01T12:00:00Z',
      }
      grants.push(rec)
      const bytes = encodeGrant(rec)
      const id = await recordId('stmt1', bytes)
      const name = `scope-${id.slice(6, 18)}.json`
      mkdirSync(join(rootDir, 'releases'), { recursive: true })
      writeFileSync(join(rootDir, 'releases', name), jsonText(ownersFileToJson({ record: bytes, logs: [] })))
      files.push(`releases/${name}`)
    }
    const batchApprove = await runActor(owner, rootDir, [
      'owners',
      'approve',
      ...files,
      '--with',
      owner.paper,
      '--offline',
    ])
    expect(batchApprove.code).toBe(0)

    // 65th live scope must be refused!
    const capRes = await runActor(owner, rootDir, [
      'scope',
      'grant',
      'software:app-64',
      'main',
      '--delegate',
      delPol,
      '--days',
      '100',
      '--offline',
    ])
    expect(capRes.code).toBe(1)
    expect(capRes.err).toContain(SCOPE_REFUSE.tooManyScopes())

    // Build a 55-record renewal chain for software:app-00 so the 56th triggers the >=56 warning!
    const owner2 = await makeActor('warn56-owner')
    const rootDir2 = join(owner2.t.dir, 'root2')
    mkdirSync(rootDir2, { recursive: true })
    const root2 = JSON.parse(
      (await runActor(owner2, rootDir2, ['scope', 'root', 'xpscapes', 'root', '--heads', head.keylogFile, '--json']))
        .out,
    ) as { chain: string }
    const rootRef2: RootRef = { project: 'xpscapes', branch: 'root', chain: root2.chain }
    const chainFiles: string[] = []
    let prev: string | null = null
    for (let i = 0; i < 55; i++) {
      const rec: ScopeGrant = {
        v: 1,
        kind: 'scope-grant',
        root: rootRef2,
        rootVersion: 1,
        project: 'software:busy',
        branch: 'main',
        previous: prev,
        validThrough: null,
        delegate: { owners: [del.id.config.person], threshold: 1 },
        rotation: null,
        expires: `2027-12-${String(1 + (i % 28)).padStart(2, '0')}T12:00:${String(i).padStart(2, '0')}Z`,
      }
      const bytes = encodeGrant(rec)
      const id = await recordId('stmt1', bytes)
      prev = id
      const name = `scope-${id.slice(6, 18)}.json`
      mkdirSync(join(rootDir2, 'releases'), { recursive: true })
      writeFileSync(join(rootDir2, 'releases', name), jsonText(ownersFileToJson({ record: bytes, logs: [] })))
      chainFiles.push(`releases/${name}`)
    }
    expect(
      (await runActor(owner2, rootDir2, ['owners', 'approve', ...chainFiles, '--with', owner2.paper, '--offline']))
        .code,
    ).toBe(0)

    const warn56 = await runActor(owner2, rootDir2, [
      'scope',
      'renew',
      'software:busy',
      'main',
      '--days',
      '180',
      '--offline',
    ])
    expect(warn56.code).toBe(0)
    expect(warn56.err).toContain('56 of 64 records in root version 1')

    // Also verify broken carry path refusal and ended-chain refusal cleanly.
    const parsedRot = decodeRotation(
      encodeRotation({
        v: 1,
        kind: 'policy-rotate',
        project: 'xpscapes',
        branch: 'root',
        effectiveAfter: null,
        from: 0,
        chain: root2.chain,
        version: 2,
        previousRotation: null,
        previousPolicy: root2.chain,
        next: {
          owners: [owner2.id.config.person],
          threshold: 1,
          version: 2,
          chain: root2.chain,
          requireSourceTree: true,
          headSigners: { owners: [head.id.config.person], threshold: 1 },
        },
        joins: [],
        carryDelegations: [{ project: 'software:busy', branch: 'main', tip: 'stmt1:' + '9'.repeat(64) }],
      }),
    )
    const brokenRotBytes = encodeRotation(parsedRot)
    const brokenId = await recordId('stmt1', brokenRotBytes)
    const brokenFile = join(rootDir2, 'releases', `owners-v2-${brokenId.slice(6, 18)}.json`)
    writeFileSync(brokenFile, jsonText(ownersFileToJson({ record: brokenRotBytes, logs: [] })))
    const brokenApprove = await runActor(owner2, rootDir2, [
      'owners',
      'approve',
      brokenFile,
      '--with',
      owner2.paper,
      '--offline',
    ])
    expect(brokenApprove.code).toBe(1)
    expect(brokenApprove.err).toContain('break the chain rules')
  })

  it('resets a scoped checkpoint back to a kept cut release, refuses grant on an ended chain, and handles oversized evidence gracefully', async () => {
    const owner = await makeActor('cutreset-owner')
    const head = await makeActor('cutreset-head')
    const del = await makeActor('cutreset-del')
    const reader = await makeActor('cutreset-reader')
    const rootDir = join(owner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(owner.t.dir)

    const rootOut = JSON.parse(
      (await runActor(owner, rootDir, ['scope', 'root', 'xpscapes', 'root', '--heads', head.keylogFile, '--json'])).out,
    ) as { chain: string }
    const rootJsonPath = join(rootDir, 'root.json')
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)
    const rootRef: RootRef = { project: 'xpscapes', branch: 'root', chain: rootOut.chain }

    const pol = join(rootDir, 'del.json')
    writeFileSync(pol, jsonText({ owners: [del.id.config.person], threshold: 1 }))
    const g = JSON.parse(
      (
        await runActor(owner, rootDir, [
          'scope',
          'grant',
          'software:resetapp',
          'main',
          '--delegate',
          pol,
          '--days',
          '180',
          '--offline',
          '--json',
        ])
      ).out,
    ) as { id: string; file: string }
    expect(
      (
        await runActor(owner, rootDir, [
          'owners',
          'approve',
          g.file,
          '--with',
          owner.paper,
          '--channel',
          channel.worktree,
        ])
      ).code,
    ).toBe(0)
    expect((await runActor(head, head.t.dir, ['scope', 'head', '--channel', channel.worktree, '--offline'])).code).toBe(
      0,
    )

    const gFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, g.file), 'utf8')))
    const storedHeads = readScopeHeads(head.t.env.home, 'xpscapes', 'root')
    const scape = makeRoleScape(del, 'software:resetapp', 'main', 'reset-scape')
    await writeStoredRoot(del.t.env.home, 'software:resetapp', 'main', parsedRoot.bootstrap)
    writeScopeRecords(del.t.env.home, 'software:resetapp', 'main', [gFile.record])
    writeScopeHeads(del.t.env.home, 'software:resetapp', 'main', storedHeads)
    writeFileSync(
      join(del.t.env.home, 'releases', 'software%3Aresetapp', 'main', 'logs.json'),
      jsonText({ logs: [logToJson(gFile.logs[0]!), logToJson(head.id.log), logToJson(del.id.log)] }),
    )

    // Sign release 0, accept it on del, then make a commit and sign release 1!
    const rel0 = JSON.parse((await runActor(del, scape.root, ['sign', '--json'])).out) as {
      release: string
      sequence: number
      package: string
      proof: string
    }
    expect(
      (
        await runActor(del, scape.root, ['verify', rel0.package, '--proof', rel0.proof, '--accept'], {
          bootstrap: parsedRoot.hex,
        })
      ).code,
    ).toBe(0)
    writeFileSync(join(scape.root, 'content', 'tempo.pal'), '120\n')
    git(scape.root, ['add', '-A'])
    git(scape.root, ['commit', '-q', '-m', 'second release'])
    const rel1 = JSON.parse((await runActor(del, scape.root, ['sign', '--json'])).out) as {
      release: string
      sequence: number
      package: string
      proof: string
    }

    // Reader accepts release 0, then release 1 via evidence file.
    const ev1 = await packScopeEvidence({
      root: rootRef,
      project: 'software:resetapp',
      branch: 'main',
      records: [gFile.record],
      heads: storedHeads,
      logs: [...gFile.logs, head.id.log, del.id.log],
      later: [],
    })
    const ev1Path = join(reader.t.dir, 'ev1.json')
    writeFileSync(ev1Path, ev1.json)
    expect(
      (
        await runActor(
          reader,
          reader.t.dir,
          ['verify', rel0.package, '--proof', rel0.proof, '--evidence', ev1Path, '--accept'],
          { bootstrap: parsedRoot.hex },
        )
      ).code,
    ).toBe(0)
    expect(
      (
        await runActor(
          reader,
          reader.t.dir,
          ['verify', rel1.package, '--proof', rel1.proof, '--evidence', ev1Path, '--accept'],
          { bootstrap: parsedRoot.hex },
        )
      ).code,
    ).toBe(0)
    expect(readCheckpoint(reader.t.env.home, 'software:resetapp', 'main')?.sequence).toBe(1)

    // Oversized (> 2 MiB) evidence file warns and still verifies using held private files!
    const bigEvPath = join(reader.t.dir, 'huge.json')
    writeFileSync(bigEvPath, ' '.repeat(2 * 1024 * 1024 + 16))
    const bigEvRes = await runActor(
      reader,
      reader.t.dir,
      ['verify', rel1.package, '--proof', rel1.proof, '--evidence', bigEvPath],
      { bootstrap: parsedRoot.hex },
    )
    expect(bigEvRes.code).toBe(0)
    expect(bigEvRes.err).toContain('The evidence file is larger than 2 MiB.')

    // Root revokes --through release 0 (keeping release 0, ending release 1).
    writeFileSync(join(rootDir, 'releases', 'keep-r0.proof.json'), readFileSync(rel0.proof))
    const rev0 = JSON.parse(
      (
        await runActor(owner, rootDir, [
          'scope',
          'revoke',
          'software:resetapp',
          'main',
          '--through',
          rel0.release,
          '--json',
        ])
      ).out,
    ) as { file: string }
    expect(
      (await runActor(owner, rootDir, ['owners', 'approve', rev0.file, '--with', owner.paper, '--offline'])).code,
    ).toBe(0)
    const revFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, rev0.file), 'utf8')))

    // Reader runs `verify --reset` with the revoke evidence + held proofs in scape.root -> checkpoint resets back to release 0!
    const revEv = await packScopeEvidence({
      root: rootRef,
      project: 'software:resetapp',
      branch: 'main',
      records: [gFile.record, revFile.record],
      heads: storedHeads,
      logs: [...revFile.logs, head.id.log, del.id.log],
      later: [JSON.parse(readFileSync(rel0.proof, 'utf8')), JSON.parse(readFileSync(rel1.proof, 'utf8'))].map(
        (p: { bytes: string; signatures: HeadFile['signatures'] }) => ({
          bytes: new Uint8Array(Buffer.from(p.bytes, 'base64')),
          signatures: p.signatures,
        }),
      ),
    })
    const revEvPath = join(reader.t.dir, 'rev0-ev.json')
    writeFileSync(revEvPath, revEv.json)
    const resetBack = await runActor(
      reader,
      reader.t.dir,
      ['verify', '--reset', 'software:resetapp', 'main', '--evidence', revEvPath, '--json'],
      { bootstrap: parsedRoot.hex },
    )
    expect(resetBack.code, resetBack.err).toBe(0)
    const resetJson = JSON.parse(resetBack.out) as { to: { id: string; sequence: number; segment: string } }
    expect(resetJson.to.sequence).toBe(0)
    expect(resetJson.to.id).toBe(rel0.release)
    expect(resetJson.to.segment).toBe(g.id)
    expect(readCheckpoint(reader.t.env.home, 'software:resetapp', 'main')?.sequence).toBe(0)

    // Ended-chain refusal on `scope grant`: anchor a root change carrying a HELD record that crosses a root version.
    const wrongVersionGrantBytes = encodeGrant({
      v: 1,
      kind: 'scope-grant',
      root: rootRef,
      rootVersion: 2,
      project: 'software:resetapp',
      branch: 'main',
      previous: g.id,
      validThrough: null,
      delegate: { owners: [del.id.config.person], threshold: 1 },
      rotation: null,
      expires: '2027-12-01T12:00:00Z',
    })
    const wrongVersionGrantId = await recordId('stmt1', wrongVersionGrantBytes)
    writeFileSync(
      join(rootDir, 'releases', `scope-${wrongVersionGrantId.slice(6, 18)}.json`),
      jsonText(ownersFileToJson({ record: wrongVersionGrantBytes, logs: [] })),
    )
    const brokenRotBytes = encodeRotation({
      v: 1,
      kind: 'policy-rotate',
      project: 'xpscapes',
      branch: 'root',
      effectiveAfter: null,
      from: 0,
      chain: rootOut.chain,
      version: 2,
      previousRotation: null,
      previousPolicy: rootOut.chain,
      next: {
        owners: [owner.id.config.person],
        threshold: 1,
        version: 2,
        chain: rootOut.chain,
        requireSourceTree: true,
        headSigners: { owners: [head.id.config.person], threshold: 1 },
      },
      joins: [],
      carryDelegations: [{ project: 'software:resetapp', branch: 'main', tip: wrongVersionGrantId }],
    })
    const brokenRotId = await recordId('stmt1', brokenRotBytes)
    const brokenSlot = await slotOf(decodeRotation(brokenRotBytes))
    const { loadIdentity } = await import('../identity/_repo/home.ts')
    const ownerNow = await loadIdentity(owner.t.env.home)
    const ownerPaper = readKeyFile(owner.paper)
    const endEntry = await anchorEntry(ownerNow.state.entries.at(-1)!, ownerPaper.line, [
      { id: brokenRotId, slot: brokenSlot },
    ])
    const endSigned = await signEntry(owner.t.env, ownerNow, ownerPaper, encodeEntry(endEntry), [])
    saveKeyLog(owner.t.env.home, endSigned.log)
    writeFileSync(
      join(rootDir, 'releases', `owners-v2-${brokenRotId.slice(6, 18)}.json`),
      jsonText(ownersFileToJson({ record: brokenRotBytes, logs: [endSigned.log] })),
    )

    const endedGrant = await runActor(owner, rootDir, [
      'scope',
      'grant',
      'software:resetapp',
      'main',
      '--delegate',
      pol,
      '--days',
      '90',
      '--offline',
    ])
    expect(endedGrant.code).toBe(1)
    expect(endedGrant.err).toContain(SCOPE_REFUSE.chainEnded('software:resetapp', 'main', brokenRotId))
  })
})

/** The JSON answer of `xpscapes sign --json`, in part. */
type SignedRelease = { release: string; sequence: number; package: string; proof: string; complete: boolean }

/** Counts each signature that the signer of `actor` makes from now on. */
function countSignatures(actor: Actor): () => number {
  let count = 0
  const inner = actor.t.env.signer
  actor.t.env.signer = {
    ...inner,
    sign: (key, namespace, bytes) => {
      count++
      return inner.sign(key, namespace, bytes)
    },
  }
  return () => count
}

describe('xpscapes sign and sign --proof in a role project after a change of the delegate owners', () => {
  it('refuses sign and sign --proof from the cut of a change of owners that a grant with no bounds does not allow, and signs and writes nothing', async () => {
    const rootOwner = await makeActor('bounds-root')
    const headSigner = await makeActor('bounds-head')
    const ann = await makeActor('bounds-ann')
    const bea = await makeActor('bounds-bea')
    const project = 'software:bounded'
    const rootDir = join(rootOwner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(rootOwner.t.dir)

    const rootRes = await runActor(rootOwner, rootDir, [
      'scope',
      'root',
      'xpscapes',
      'root',
      '--heads',
      headSigner.keylogFile,
    ])
    expect(rootRes.code, rootRes.err).toBe(0)
    const rootJsonPath = join(rootDir, 'root.json')
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)

    // A grant with no --bounds-min and no --bounds-owners: its bounds are null, so it allows no change of the owners
    // of the delegate, not even a change that only asks for more signatures.
    const team = policyOrder([ann.id.config.person, bea.id.config.person])
    const teamPath = join(rootDir, 'team.json')
    writeFileSync(teamPath, jsonText({ owners: team, threshold: 1 }))
    const grantRes = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      project,
      'main',
      '--delegate',
      teamPath,
      '--days',
      '180',
      '--offline',
      '--json',
    ])
    expect(grantRes.code, grantRes.err).toBe(0)
    const grant = JSON.parse(grantRes.out) as { id: string; file: string }
    const approveRes = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      grant.file,
      '--with',
      rootOwner.paper,
      '--channel',
      channel.worktree,
    ])
    expect(approveRes.code, approveRes.err).toBe(0)
    const headRes = await runActor(headSigner, headSigner.t.dir, [
      'scope',
      'head',
      '--channel',
      channel.worktree,
      '--offline',
    ])
    expect(headRes.code, headRes.err).toBe(0)
    const grantFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, grant.file), 'utf8')))
    const heads = readScopeHeads(headSigner.t.env.home, 'xpscapes', 'root')

    // Ann and Bea own the delegate. Both work in the one Scape folder of the role project.
    const scape = makeRoleScape(ann, project, 'main', 'bounded-scape')
    for (const actor of [ann, bea]) {
      await writeStoredRoot(actor.t.env.home, project, 'main', parsedRoot.bootstrap)
      writeScopeRecords(actor.t.env.home, project, 'main', [grantFile.record])
      writeScopeHeads(actor.t.env.home, project, 'main', heads)
      writeFileSync(
        join(actor.t.env.home, 'releases', encodeURIComponent(project), 'main', 'logs.json'),
        jsonText({
          logs: [
            logToJson(grantFile.logs[0]!),
            logToJson(headSigner.id.log),
            logToJson(ann.id.log),
            logToJson(bea.id.log),
          ],
        }),
      )
    }

    // Ann signs release 0 and accepts it. Then she signs release 1 and names Bea, who approves it later.
    const rel0Res = await runActor(ann, scape.root, ['sign', '--json'])
    expect(rel0Res.code, rel0Res.err).toBe(0)
    const rel0 = JSON.parse(rel0Res.out) as { release: string; sequence: number; package: string; proof: string }
    expect(rel0.sequence).toBe(0)
    const acceptRes = await runActor(ann, scape.root, ['verify', rel0.package, '--proof', rel0.proof, '--accept'], {
      bootstrap: parsedRoot.hex,
    })
    expect(acceptRes.code, acceptRes.err).toBe(0)
    writeFileSync(join(scape.root, 'content', 'tempo.pal'), '120\n')
    git(scape.root, ['add', '-A'])
    git(scape.root, ['commit', '-q', '-m', 'second release'])
    const rel1Res = await runActor(ann, scape.root, ['sign', '--with', bea.id.config.person, '--json'])
    expect(rel1Res.code, rel1Res.err).toBe(0)
    const rel1 = JSON.parse(rel1Res.out) as { release: string; sequence: number; package: string; proof: string }
    expect(rel1.sequence).toBe(1)

    // Bea approves a change of the owners of the delegate: from release 1 on, both owners must sign. The owners
    // commands need the policy in xpscapes.json, which a role project does not have, so the test writes the change
    // and Bea's approval in her key log as `owners propose` and `owners approve` write them.
    const first = policyId({ owners: team, threshold: 1 })
    const change: PolicyRotation = {
      v: 1,
      kind: 'policy-rotate',
      project,
      branch: 'main',
      effectiveAfter: rel0.release,
      from: 1,
      chain: first,
      version: 2,
      previousRotation: null,
      previousPolicy: first,
      next: { owners: team, threshold: 2, version: 2, chain: first },
      joins: [],
      carryDelegations: [],
    }
    const changeBytes = encodeRotation(change)
    const changeId = await recordId('stmt1', changeBytes)
    const beaPaper = readKeyFile(bea.paper)
    const beaAnchor = await anchorEntry(bea.id.state.entries.at(-1)!, beaPaper.line, [
      { id: changeId, slot: await slotOf(change) },
    ])
    const beaApproved = await signEntry(bea.t.env, bea.id, beaPaper, encodeEntry(beaAnchor), [])
    saveKeyLog(bea.t.env.home, beaApproved.log)
    writeFileSync(
      join(scape.root, 'releases', `owners-v2-${changeId.slice(6, 18)}.json`),
      jsonText(ownersFileToJson({ record: changeBytes, logs: [beaApproved.log] })),
    )
    const refusal = `${boundsText(changeId, grant.id)} Nothing was signed.`

    // `sign`: the next release is release 1, at the cut of the change. Nothing signs, and no package or proof is
    // written.
    writeFileSync(join(scape.root, 'content', 'tempo.pal'), '132\n')
    git(scape.root, ['add', '-A'])
    git(scape.root, ['commit', '-q', '-m', 'third edit'])
    const annSignatures = countSignatures(ann)
    const annBefore = snapshot(scape.root, ann.t.env.home)
    const signRes = await runActor(ann, scape.root, ['sign', '--json'])
    expect(signRes.code).toBe(1)
    expect(signRes.err).toContain(refusal)
    expect(signRes.out).toBe('')
    expect(annSignatures()).toBe(0)
    expect(snapshot(scape.root, ann.t.env.home)).toEqual(annBefore)

    // `sign --proof`: Bea gets release 1 of Ann. The owners that Bea knows approved it under the first policy, but its
    // number is at the cut of the change. Nothing signs, and the proof stays as it was.
    const beaSignatures = countSignatures(bea)
    const beaBefore = snapshot(scape.root, bea.t.env.home)
    const proofRes = await runActor(bea, scape.root, [
      'sign',
      '--proof',
      rel1.proof,
      '--package',
      rel1.package,
      '--json',
    ])
    expect(proofRes.code).toBe(1)
    expect(proofRes.err).toContain(refusal)
    expect(proofRes.out).toBe('')
    expect(beaSignatures()).toBe(0)
    expect(snapshot(scape.root, bea.t.env.home)).toEqual(beaBefore)
  })

  it('refuses sign --proof while the last accepted release of another grant is at or past the start of the live grant, and signs and writes nothing', async () => {
    const rootOwner = await makeActor('handover-root')
    const headSigner = await makeActor('handover-head')
    const ann = await makeActor('handover-ann')
    const bea = await makeActor('handover-bea')
    const project = 'software:handover'
    const rootDir = join(rootOwner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(rootOwner.t.dir)

    const rootRes = await runActor(rootOwner, rootDir, [
      'scope',
      'root',
      'xpscapes',
      'root',
      '--heads',
      headSigner.keylogFile,
      '--json',
    ])
    expect(rootRes.code, rootRes.err).toBe(0)
    const rootRef: RootRef = {
      project: 'xpscapes',
      branch: 'root',
      chain: (JSON.parse(rootRes.out) as { chain: string }).chain,
    }
    const rootJsonPath = join(rootDir, 'root.json')
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)

    // The first grant names Ann alone.
    const annPath = join(rootDir, 'ann.json')
    writeFileSync(annPath, jsonText({ owners: [ann.id.config.person], threshold: 1 }))
    const firstRes = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      project,
      'main',
      '--delegate',
      annPath,
      '--days',
      '180',
      '--offline',
      '--json',
    ])
    expect(firstRes.code, firstRes.err).toBe(0)
    const firstGrant = JSON.parse(firstRes.out) as { id: string; file: string }
    const approveFirst = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      firstGrant.file,
      '--with',
      rootOwner.paper,
      '--channel',
      channel.worktree,
    ])
    expect(approveFirst.code, approveFirst.err).toBe(0)
    const headRes = await runActor(headSigner, headSigner.t.dir, [
      'scope',
      'head',
      '--channel',
      channel.worktree,
      '--offline',
    ])
    expect(headRes.code, headRes.err).toBe(0)
    const firstFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, firstGrant.file), 'utf8')))
    const heads = readScopeHeads(headSigner.t.env.home, 'xpscapes', 'root')

    // Ann signs release 0, accepts it, and signs release 1 under the first grant.
    const scape = makeRoleScape(ann, project, 'main', 'handover-scape')
    await writeStoredRoot(ann.t.env.home, project, 'main', parsedRoot.bootstrap)
    writeScopeRecords(ann.t.env.home, project, 'main', [firstFile.record])
    writeScopeHeads(ann.t.env.home, project, 'main', heads)
    writeFileSync(
      join(ann.t.env.home, 'releases', encodeURIComponent(project), 'main', 'logs.json'),
      jsonText({
        logs: [
          logToJson(firstFile.logs[0]!),
          logToJson(headSigner.id.log),
          logToJson(ann.id.log),
          logToJson(bea.id.log),
        ],
      }),
    )
    const rel0Res = await runActor(ann, scape.root, ['sign', '--json'])
    expect(rel0Res.code, rel0Res.err).toBe(0)
    const rel0 = JSON.parse(rel0Res.out) as SignedRelease
    const annAccept = await runActor(ann, scape.root, ['verify', rel0.package, '--proof', rel0.proof, '--accept'], {
      bootstrap: parsedRoot.hex,
    })
    expect(annAccept.code, annAccept.err).toBe(0)
    writeFileSync(join(scape.root, 'content', 'tempo.pal'), '120\n')
    git(scape.root, ['add', '-A'])
    git(scape.root, ['commit', '-q', '-m', 'second release'])
    const rel1Res = await runActor(ann, scape.root, ['sign', '--json'])
    expect(rel1Res.code, rel1Res.err).toBe(0)
    const rel1 = JSON.parse(rel1Res.out) as SignedRelease
    expect(rel1.sequence).toBe(1)

    // Bea reads the releases of Ann and accepts releases 0 and 1.
    const evidence = await packScopeEvidence({
      root: rootRef,
      project,
      branch: 'main',
      records: [firstFile.record],
      heads,
      logs: [...firstFile.logs, headSigner.id.log, ann.id.log],
      later: [],
    })
    const evidencePath = join(bea.t.dir, 'evidence.json')
    writeFileSync(evidencePath, evidence.json)
    for (const rel of [rel0, rel1]) {
      const accepted = await runActor(
        bea,
        bea.t.dir,
        ['verify', rel.package, '--proof', rel.proof, '--evidence', evidencePath, '--accept'],
        { bootstrap: parsedRoot.hex },
      )
      expect(accepted.code, accepted.err).toBe(0)
    }
    expect(readCheckpoint(bea.t.env.home, project, 'main')).toMatchObject({ sequence: 1, segment: firstGrant.id })

    // The root keeps release 0 and names Ann and Bea from release 1 on. The new grant goes to the Scape folder with
    // the key log of the root owner who approved it.
    writeFileSync(join(rootDir, 'releases', 'kept-r0.proof.json'), readFileSync(rel0.proof))
    const teamPath = join(rootDir, 'team.json')
    writeFileSync(
      teamPath,
      jsonText({ owners: policyOrder([ann.id.config.person, bea.id.config.person]), threshold: 1 }),
    )
    const secondRes = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      project,
      'main',
      '--delegate',
      teamPath,
      '--days',
      '90',
      '--through',
      rel0.release,
      '--offline',
      '--json',
    ])
    expect(secondRes.code, secondRes.err).toBe(0)
    const secondGrant = JSON.parse(secondRes.out) as { id: string; file: string }
    const approveSecond = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      secondGrant.file,
      '--with',
      rootOwner.paper,
      '--offline',
    ])
    expect(approveSecond.code, approveSecond.err).toBe(0)
    writeFileSync(join(scape.root, secondGrant.file), readFileSync(join(rootDir, secondGrant.file)))

    // Ann signs the first release of the new grant, release 1, and names Bea.
    writeFileSync(join(scape.root, 'content', 'tempo.pal'), '132\n')
    git(scape.root, ['add', '-A'])
    git(scape.root, ['commit', '-q', '-m', 'first release of the team'])
    const nextRes = await runActor(ann, scape.root, ['sign', '--with', bea.id.config.person, '--json'])
    expect(nextRes.code, nextRes.err).toBe(0)
    const next = JSON.parse(nextRes.out) as SignedRelease
    expect(next.sequence).toBe(1)

    // Bea's last accepted release is release 1 of the first grant: she resets first. Nothing signs, and the proof
    // stays as it was.
    const beaSignatures = countSignatures(bea)
    const beaBefore = snapshot(scape.root, bea.t.env.home)
    const proofRes = await runActor(bea, scape.root, [
      'sign',
      '--proof',
      next.proof,
      '--package',
      next.package,
      '--json',
    ])
    expect(proofRes.code).toBe(1)
    expect(proofRes.err).toContain(
      `Your last accepted release (1) is at or past the start (1) of the live grant ${secondGrant.id}. ` +
        'Run xpscapes verify --reset first.',
    )
    expect(proofRes.out).toBe('')
    expect(beaSignatures()).toBe(0)
    expect(snapshot(scape.root, bea.t.env.home)).toEqual(beaBefore)
  })

  it('signs the first release of a new grant under a change of owners that starts with the grant, after the person accepted the last kept release', async () => {
    const rootOwner = await makeActor('start-root')
    const headSigner = await makeActor('start-head')
    const ann = await makeActor('start-ann')
    const bea = await makeActor('start-bea')
    const cy = await makeActor('start-cy')
    const project = 'software:fresh-start'
    const rootDir = join(rootOwner.t.dir, 'root')
    mkdirSync(rootDir, { recursive: true })
    const channel = makeGitChannel(rootOwner.t.dir)

    const rootRes = await runActor(rootOwner, rootDir, [
      'scope',
      'root',
      'xpscapes',
      'root',
      '--heads',
      headSigner.keylogFile,
    ])
    expect(rootRes.code, rootRes.err).toBe(0)
    const rootJsonPath = join(rootDir, 'root.json')
    const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)

    // The first grant names Ann alone.
    const annPath = join(rootDir, 'ann.json')
    writeFileSync(annPath, jsonText({ owners: [ann.id.config.person], threshold: 1 }))
    const firstRes = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      project,
      'main',
      '--delegate',
      annPath,
      '--days',
      '180',
      '--offline',
      '--json',
    ])
    expect(firstRes.code, firstRes.err).toBe(0)
    const firstGrant = JSON.parse(firstRes.out) as { id: string; file: string }
    const approveFirst = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      firstGrant.file,
      '--with',
      rootOwner.paper,
      '--channel',
      channel.worktree,
    ])
    expect(approveFirst.code, approveFirst.err).toBe(0)
    const headRes = await runActor(headSigner, headSigner.t.dir, [
      'scope',
      'head',
      '--channel',
      channel.worktree,
      '--offline',
    ])
    expect(headRes.code, headRes.err).toBe(0)
    const firstFile = ownersFileFromJson(JSON.parse(readFileSync(join(rootDir, firstGrant.file), 'utf8')))

    // Ann signs release 0 and accepts it: her last accepted release is release 0 of the first grant.
    const scape = makeRoleScape(ann, project, 'main', 'fresh-start-scape')
    await writeStoredRoot(ann.t.env.home, project, 'main', parsedRoot.bootstrap)
    writeScopeRecords(ann.t.env.home, project, 'main', [firstFile.record])
    writeScopeHeads(ann.t.env.home, project, 'main', readScopeHeads(headSigner.t.env.home, 'xpscapes', 'root'))
    writeFileSync(
      join(ann.t.env.home, 'releases', encodeURIComponent(project), 'main', 'logs.json'),
      jsonText({ logs: [logToJson(firstFile.logs[0]!), logToJson(headSigner.id.log), logToJson(ann.id.log)] }),
    )
    const rel0Res = await runActor(ann, scape.root, ['sign', '--json'])
    expect(rel0Res.code, rel0Res.err).toBe(0)
    const rel0 = JSON.parse(rel0Res.out) as SignedRelease
    const annAccept = await runActor(ann, scape.root, ['verify', rel0.package, '--proof', rel0.proof, '--accept'], {
      bootstrap: parsedRoot.hex,
    })
    expect(annAccept.code, annAccept.err).toBe(0)
    expect(readCheckpoint(ann.t.env.home, project, 'main')).toMatchObject({ sequence: 0, segment: firstGrant.id })

    // The root keeps release 0 and names Ann and Bea from release 1 on. The bounds allow Ann, Bea and Cy. The new
    // grant goes to the Scape folder with the key log of the root owner who approved it.
    writeFileSync(join(rootDir, 'releases', 'kept-r0.proof.json'), readFileSync(rel0.proof))
    const team = policyOrder([ann.id.config.person, bea.id.config.person])
    const teamPath = join(rootDir, 'team.json')
    writeFileSync(teamPath, jsonText({ owners: team, threshold: 1 }))
    const secondRes = await runActor(rootOwner, rootDir, [
      'scope',
      'grant',
      project,
      'main',
      '--delegate',
      teamPath,
      '--days',
      '90',
      '--through',
      rel0.release,
      '--bounds-min',
      '1',
      '--bounds-owners',
      policyOrder([ann.id.config.person, bea.id.config.person, cy.id.config.person]).join(','),
      '--offline',
      '--json',
    ])
    expect(secondRes.code, secondRes.err).toBe(0)
    const secondGrant = JSON.parse(secondRes.out) as { id: string; file: string }
    const approveSecond = await runActor(rootOwner, rootDir, [
      'owners',
      'approve',
      secondGrant.file,
      '--with',
      rootOwner.paper,
      '--offline',
    ])
    expect(approveSecond.code, approveSecond.err).toBe(0)
    writeFileSync(join(scape.root, secondGrant.file), readFileSync(join(rootDir, secondGrant.file)))

    // Before the first release of the new grant, the team adds Cy from release 1 on: the cut is the start of the new
    // grant, inside its bounds. Cy joins with his device key and Bea approves the change in her key log, as
    // `owners join` and `owners approve` do. Those commands need the policy in xpscapes.json, which a role project
    // does not have.
    const first = policyId({ owners: team, threshold: 1 })
    const unjoined: PolicyRotation = {
      v: 1,
      kind: 'policy-rotate',
      project,
      branch: 'main',
      effectiveAfter: rel0.release,
      from: 1,
      chain: first,
      version: 2,
      previousRotation: null,
      previousPolicy: first,
      next: {
        owners: policyOrder([ann.id.config.person, bea.id.config.person, cy.id.config.person]),
        threshold: 1,
        version: 2,
        chain: first,
      },
      joins: [],
      carryDelegations: [],
    }
    const cyKey = readKeyFile(join(cy.t.dir, 'keys', 'a'))
    const cyJoin = {
      person: cy.id.config.person,
      keylog: cy.id.state.head,
      key: cyKey.line,
      signature: await cy.t.env.signer.sign(cyKey, ROTATION_NAMESPACE, joinBytes(unjoined)),
    }
    const change: PolicyRotation = { ...unjoined, joins: [cyJoin] }
    const changeBytes = encodeRotation(change)
    const changeId = await recordId('stmt1', changeBytes)
    const beaPaper = readKeyFile(bea.paper)
    const beaAnchor = await anchorEntry(bea.id.state.entries.at(-1)!, beaPaper.line, [
      { id: changeId, slot: await slotOf(change) },
    ])
    const beaApproved = await signEntry(bea.t.env, bea.id, beaPaper, encodeEntry(beaAnchor), [])
    saveKeyLog(bea.t.env.home, beaApproved.log)
    writeFileSync(
      join(scape.root, 'releases', `owners-v2-${changeId.slice(6, 18)}.json`),
      jsonText(ownersFileToJson({ record: changeBytes, logs: [beaApproved.log, cy.id.log] })),
    )

    // Ann signs the first release of the new grant: release 1, the first release under the change, after release 0.
    writeFileSync(join(scape.root, 'content', 'tempo.pal'), '132\n')
    git(scape.root, ['add', '-A'])
    git(scape.root, ['commit', '-q', '-m', 'first release of the team'])
    const nextRes = await runActor(ann, scape.root, ['sign', '--json'])
    expect(nextRes.code, nextRes.err).toBe(0)
    const next = JSON.parse(nextRes.out) as SignedRelease
    expect(next.sequence).toBe(1)
    expect(next.complete).toBe(true)
    const proof = JSON.parse(readFileSync(next.proof, 'utf8')) as { bytes: string }
    expect(decodeRelease(new Uint8Array(Buffer.from(proof.bytes, 'base64')))).toMatchObject({
      sequence: 1,
      previous: rel0.release,
      policyVersion: 2,
      policyRotation: changeId,
    })

    // The reader check of the release verifies it in the new grant, under the change.
    const verifyRes = await runActor(ann, scape.root, ['verify', next.package, '--proof', next.proof, '--json'], {
      bootstrap: parsedRoot.hex,
    })
    expect(verifyRes.code, verifyRes.err).toBe(0)
    expect(JSON.parse(verifyRes.out)).toMatchObject({
      status: 'verified',
      sequence: 1,
      version: 2,
      rotation: changeId,
      segment: secondGrant.id,
    })
  })
})

async function buildAttackerBundle(project: string, branch: string) {
  const attackerOwner = await makeActor('atk-owner')
  const attackerHead = await makeActor('atk-head')
  const attackerDel = await makeActor('atk-del')
  const attackerDir = join(attackerOwner.t.dir, 'atk-root')
  mkdirSync(attackerDir, { recursive: true })
  const channel = makeGitChannel(attackerOwner.t.dir)

  const rootOut = JSON.parse(
    (
      await runActor(attackerOwner, attackerDir, [
        'scope',
        'root',
        'evil',
        'root',
        '--heads',
        attackerHead.keylogFile,
        '--json',
      ])
    ).out,
  ) as { chain: string; hex: string }
  const rootJsonPath = join(attackerDir, 'root.json')
  const parsedRoot = await parseRootJson(readFileSync(rootJsonPath, 'utf8'), rootJsonPath)
  const rootRef: RootRef = { project: 'evil', branch: 'root', chain: rootOut.chain }

  const delPol = join(attackerDir, 'del.json')
  writeFileSync(delPol, jsonText({ owners: [attackerDel.id.config.person], threshold: 1 }))
  const g = JSON.parse(
    (
      await runActor(attackerOwner, attackerDir, [
        'scope',
        'grant',
        project,
        branch,
        '--delegate',
        delPol,
        '--days',
        '180',
        '--offline',
        '--json',
      ])
    ).out,
  ) as { id: string; file: string }
  expect(
    (
      await runActor(attackerOwner, attackerDir, [
        'owners',
        'approve',
        g.file,
        '--with',
        attackerOwner.paper,
        '--channel',
        channel.worktree,
      ])
    ).code,
  ).toBe(0)
  expect(
    (await runActor(attackerHead, attackerHead.t.dir, ['scope', 'head', '--channel', channel.worktree, '--offline']))
      .code,
  ).toBe(0)

  const gFile = ownersFileFromJson(JSON.parse(readFileSync(join(attackerDir, g.file), 'utf8')))
  const heads = readScopeHeads(attackerHead.t.env.home, 'evil', 'root')

  const scape = makeRoleScape(attackerDel, project, branch, 'atk-scape')
  await writeStoredRoot(attackerDel.t.env.home, project, branch, parsedRoot.bootstrap)
  writeScopeRecords(attackerDel.t.env.home, project, branch, [gFile.record])
  writeFileSync(
    join(attackerDel.t.env.home, 'releases', encodeURIComponent(project), encodeURIComponent(branch), 'logs.json'),
    jsonText({ logs: [logToJson(gFile.logs[0]!), logToJson(attackerHead.id.log), logToJson(attackerDel.id.log)] }),
  )
  const signed = JSON.parse((await runActor(attackerDel, scape.root, ['sign', '--json'])).out) as {
    package: string
    proof: string
  }

  const packed = await packScopeEvidence({
    root: rootRef,
    project,
    branch,
    records: [gFile.record],
    heads,
    logs: [...gFile.logs, attackerHead.id.log, attackerDel.id.log],
    later: [],
  })

  // Stage everything an attacker could place inside a downloaded folder (including root.json!).
  const downloadDir = join(attackerOwner.t.dir, 'downloaded-pkg')
  mkdirSync(downloadDir, { recursive: true })
  const dlRoot = join(downloadDir, 'root.json')
  const dlPkg = join(downloadDir, 'pkg.scape')
  const dlProof = join(downloadDir, 'pkg.proof.json')
  const dlEvidence = join(downloadDir, 'evidence.json')
  writeFileSync(dlRoot, readFileSync(rootJsonPath))
  writeFileSync(dlPkg, readFileSync(signed.package))
  writeFileSync(dlProof, readFileSync(signed.proof))
  writeFileSync(dlEvidence, packed.json)

  return { downloadDir, dlRoot, dlPkg, dlProof, dlEvidence, parsedRoot, rootRef, evidenceJson: packed.json }
}

async function buildRealRoot() {
  const owner = await makeActor('real-owner')
  const head = await makeActor('real-head')
  const dir = join(owner.t.dir, 'real-root')
  mkdirSync(dir, { recursive: true })
  const out = JSON.parse(
    (await runActor(owner, dir, ['scope', 'root', 'xpscapes', 'root', '--heads', head.keylogFile, '--json'])).out,
  ) as { chain: string; hex: string }
  const rootPath = join(dir, 'root.json')
  const parsed = await parseRootJson(readFileSync(rootPath, 'utf8'), rootPath)
  return { parsed, ref: { project: 'xpscapes', branch: 'root', chain: out.chain } satisfies RootRef }
}

describe('security: one-source built-in root rule for all reader paths', () => {
  it('refuses attacker cwd/root.json when built-in root is null and writes nothing to XPSCAPES_HOME', async () => {
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const atk = await buildAttackerBundle(project, branch)
    const victim = await makeActor('victim-null')
    victim.t.env = { ...victim.t.env, bootstrap: null }

    // Even inside downloadDir containing attacker root.json + release + evidence, bootstrap: null
    // MUST return D-NO-ROOT (exit 3) and never write root.json or checkpoint.json!
    const res = await runActor(victim, atk.downloadDir, [
      'verify',
      atk.dlPkg,
      '--proof',
      atk.dlProof,
      '--evidence',
      atk.dlEvidence,
      '--accept',
      '--json',
    ])
    expect(res.code).toBe(3)
    const parsed = JSON.parse(res.out) as { status: string; code: string; accepted: boolean }
    expect(parsed.status).toBe('cannot verify')
    expect(parsed.code).toBe('D-NO-ROOT')
    expect(parsed.accepted).toBe(false)
    expect(existsSync(rootFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(checkpointFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(recordsFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(headsFile(victim.t.env.home, project, branch))).toBe(false)

    // Pre-existing stored root.json ALSO never substitutes for a built-in root when ROOT_BOOTSTRAP is null.
    await writeStoredRoot(victim.t.env.home, project, branch, atk.parsedRoot.bootstrap)
    const resWithStored = await runActor(victim, atk.downloadDir, [
      'verify',
      atk.dlPkg,
      '--proof',
      atk.dlProof,
      '--evidence',
      atk.dlEvidence,
      '--json',
    ])
    expect(resWithStored.code).toBe(3)
    expect(JSON.parse(resWithStored.out).code).toBe('D-NO-ROOT')
  })

  it('ignores attacker cwd/root.json and verifies only under the real built-in root', async () => {
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const atk = await buildAttackerBundle(project, branch)
    const real = await buildRealRoot()
    const victim = await makeActor('victim-real')

    const res = await runActor(
      victim,
      atk.downloadDir,
      ['verify', atk.dlPkg, '--proof', atk.dlProof, '--evidence', atk.dlEvidence, '--accept', '--json'],
      { bootstrap: real.parsed.hex },
    )
    expect(res.code).not.toBe(0)
    const out = JSON.parse(res.out) as { status: string; accepted: boolean }
    expect(out.status).not.toBe('verified')
    expect(out.accepted).toBe(false)
    expect(existsSync(rootFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(checkpointFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(recordsFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(headsFile(victim.t.env.home, project, branch))).toBe(false)
  })

  it('refuses --root on verify, verify --reset, scope fetch, and scope status', async () => {
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const atk = await buildAttackerBundle(project, branch)
    const real = await buildRealRoot()
    const victim = await makeActor('victim-flag')

    const v1 = await runActor(
      victim,
      victim.t.dir,
      ['verify', atk.dlPkg, '--proof', atk.dlProof, '--root', atk.dlRoot, '--evidence', atk.dlEvidence],
      { bootstrap: real.parsed.hex },
    )
    expect(v1.code).toBe(2)

    const vReset = await runActor(victim, victim.t.dir, ['verify', '--reset', project, branch, '--root', atk.dlRoot], {
      bootstrap: real.parsed.hex,
    })
    expect(vReset.code).toBe(2)

    const sFetch = await runActor(victim, victim.t.dir, ['scope', 'fetch', project, branch, '--root', atk.dlRoot], {
      bootstrap: real.parsed.hex,
    })
    expect(sFetch.code).toBe(2)

    const sStatus = await runActor(victim, victim.t.dir, ['scope', 'status', project, branch, '--root', atk.dlRoot], {
      bootstrap: real.parsed.hex,
    })
    expect(sStatus.code).toBe(2)

    expect(existsSync(rootFile(victim.t.env.home, project, branch))).toBe(false)
    expect(existsSync(checkpointFile(victim.t.env.home, project, branch))).toBe(false)
  })

  it('uses stored root.json strictly as a mismatch guard and refuses without writing when roots differ', async () => {
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const atk = await buildAttackerBundle(project, branch)
    const real = await buildRealRoot()
    const victim = await makeActor('victim-guard')

    // Pre-populate private root.json with attacker root, while built-in bootstrap is real root.
    await writeStoredRoot(victim.t.env.home, project, branch, atk.parsedRoot.bootstrap)
    const expectedMsg = SCOPE_REFUSE.otherRoot(atk.rootRef)

    const vRes = await runActor(
      victim,
      victim.t.dir,
      ['verify', atk.dlPkg, '--proof', atk.dlProof, '--evidence', atk.dlEvidence, '--accept'],
      { bootstrap: real.parsed.hex },
    )
    expect(vRes.code).toBe(1)
    expect(vRes.err).toContain(expectedMsg)

    const node = makeMockNode()
    const fRes = await runActor(victim, victim.t.dir, ['scope', 'fetch', project, branch, '--node', node.address], {
      fetch: node.fetch,
      bootstrap: real.parsed.hex,
    })
    expect(fRes.code).toBe(1)
    expect(fRes.err).toContain(expectedMsg)

    const stRes = await runActor(victim, victim.t.dir, ['scope', 'status', project, branch], {
      bootstrap: real.parsed.hex,
    })
    expect(stRes.code).toBe(1)
    expect(stRes.err).toContain(expectedMsg)

    // Stored root.json remained untouched and no checkpoint was written!
    expect((await readStoredRoot(victim.t.env.home, project, branch))?.hex).toBe(atk.parsedRoot.hex)
    expect(existsSync(checkpointFile(victim.t.env.home, project, branch))).toBe(false)
  })

  it('scope fetch and scope status ignore cwd/root.json and follow only the built-in root', async () => {
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const atk = await buildAttackerBundle(project, branch)
    const real = await buildRealRoot()
    const victim = await makeActor('victim-status-fetch')

    const node = makeMockNode()
    node.setEvidence(project, branch, atk.evidenceJson)

    // With default null built-in root inside downloadDir (holding attacker root.json): both exit 3!
    const nullFetch = await runActor(
      victim,
      atk.downloadDir,
      ['scope', 'fetch', project, branch, '--node', node.address],
      { fetch: node.fetch },
    )
    expect(nullFetch.code).toBe(3)

    const nullStatus = await runActor(victim, atk.downloadDir, ['scope', 'status', project, branch])
    expect(nullStatus.code).toBe(3)

    const nullStatusAll = await runActor(victim, atk.downloadDir, ['scope', 'status'])
    expect(nullStatusAll.code).toBe(3)

    // With real built-in root inside downloadDir:
    // `scope status` reports the built-in root chain (NEVER the attacker cwd root.json chain).
    const stRes = await runActor(victim, atk.downloadDir, ['scope', 'status', project, branch, '--json'], {
      bootstrap: real.parsed.hex,
    })
    expect(stRes.code).toBe(0)
    const stJson = JSON.parse(stRes.out) as { root: { project: string; branch: string; chain: string } }
    expect(stJson.root).toEqual(real.ref)
    expect(stJson.root.chain).not.toBe(atk.rootRef.chain)

    // `scope fetch` validates strictly against the built-in root and refuses attacker-root evidence from the node.
    const outFile = join(victim.t.dir, 'should-not-exist.json')
    const fetchRes = await runActor(
      victim,
      atk.downloadDir,
      ['scope', 'fetch', project, branch, '--node', node.address, '--out', outFile],
      { fetch: node.fetch, bootstrap: real.parsed.hex },
    )
    expect(fetchRes.code).toBe(3)
    expect(fetchRes.err).toContain(SCOPE_REFUSE.noNewerEvidence(project, branch, 'xpscapes root'))
    expect(existsSync(outFile)).toBe(false)
    expect(existsSync(rootFile(victim.t.env.home, project, branch))).toBe(false)
  })
})
