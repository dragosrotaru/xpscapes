import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { policyId, policyOrder } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import {
  encodeResolve,
  encodeRotation,
  slotOf,
  type PolicyResolve,
  type PolicyRotation,
} from '@xpscapes/protocol/rotation'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeBase64 } from './lib/http.ts'
import { ownerFiles } from './modules/federation/_domain/owner-records.ts'
import { FederationService } from './modules/federation/_services/federation-service.ts'
import { IdentitiesRepo } from './modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from './modules/identities/_services/identities-service.ts'
import type { OwnersService } from './modules/owners/_services/owners-service.ts'
import type { ReleasesService } from './modules/releases/_services/releases-service.ts'
import { REPO_BRANCH_NAMESPACE, REPO_CREATE_NAMESPACE, type StoredRepoMeta } from './modules/repos/_domain/policy.ts'
import { ReposRepo } from './modules/repos/_repo/repos-repo.ts'
import { ReposService } from './modules/repos/_services/repos-service.ts'

const origin = 'https://peer.example'
const repo = 'solstice'
const suites = ['sk-ssh-ed25519@openssh.com']
const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function person() {
  const dev = testKey('sk-ed25519')
  const rot = testKey('sk-ed25519')
  const first = await inception([dev], [rot], suites)
  const id = await recordId('keylog1', first.bytes)
  const log = [first]
  return {
    id,
    dev,
    async approve(records: (PolicyRotation | PolicyResolve)[]) {
      const anchors = await Promise.all(
        records.map(async (r) => ({
          id: await recordId('stmt1', r.kind === 'policy-rotate' ? encodeRotation(r) : encodeResolve(r)),
          slot: await slotOf(r),
        })),
      )
      log.push(
        await rotation(first, 1, rot, [dev], [testKey('sk-ed25519')], {
          suites,
          anchors: anchors.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
        }),
      )
    },
    wire: () => log.map(({ bytes, signatures }) => ({ bytes: encodeBase64(bytes), signatures })),
  }
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'xps-branch-test-'))
  dirs.push(dir)
  const author = await person()
  const reposRepo = new ReposRepo(dir)
  const identities = new IdentitiesService({ repo: new IdentitiesRepo(dir), requireHardware: true })
  await identities.register({ log: author.wire() })
  const repos = new ReposService({ repo: reposRepo, identities, maxClockSkewMs: 60000 })
  const first = { owners: [author.id], threshold: 1 }
  const policy = { ...first, id: await policyId(first) }
  const issued = new Date().toISOString()
  function signed(branch: string, releaseBranch: string, project: string, root = false) {
    const names = { branch, project, releaseBranch, policy }
    const bytes = encodeRecord({
      v: 1,
      node: origin,
      issued,
      owner: author.id,
      ...names,
      ...(root ? { kind: 'repo-create', name: repo } : { kind: 'repo-branch', repo }),
    })
    return {
      ...names,
      addedAt: issued,
      proof: {
        recordBytesBase64: encodeBase64(bytes),
        signer: {
          key: author.dev.publicKey,
          keylog: author.id,
          signature: author.dev.sign(bytes, root ? REPO_CREATE_NAMESPACE : REPO_BRANCH_NAMESPACE),
        },
      },
    }
  }
  const { proof, branch, releaseBranch, project } = signed('main', 'stable', 'original', true)
  const meta: StoredRepoMeta = {
    name: repo,
    repoFile: repo + '.git',
    owner: author.id,
    createdAt: issued,
    creationProof: proof,
    branch,
    project,
    releaseBranch,
    policy,
  }
  reposRepo.save(meta)
  const registerOwnersRecord = vi.fn()
  const mirror = new FederationService({
    identities,
    reposRepo,
    repos,
    releases: { getIndex: () => ({ latest: null }) } as unknown as ReleasesService,
    owners: { registerOwnersRecord, resolveActiveBranchOwners: () => policy.owners } as unknown as OwnersService,
  })
  function serve(peerMeta: unknown, records: unknown) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const { pathname, search } = new URL(String(url))
      if (pathname.endsWith('/meta')) return Response.json(peerMeta)
      if (pathname.includes('/identities/')) return Response.json({ log: author.wire() })
      if (pathname.endsWith('/owners') && search === '?branch=stable') return Response.json(records)
      if (pathname.endsWith('/info/refs')) return new Response(null, { status: 404 })
      if (pathname.endsWith('/releases')) return Response.json({ releases: [] })
      throw Error('Unexpected request ' + String(url))
    })
  }
  return { signed, repos, meta, mirror, serve, registerOwnersRecord, identities }
}

it('refuses conflicting release names and Git aliases across projects on local and mirrored additions', async () => {
  const { repos, meta, signed } = await fixture()
  for (const [ref, stream] of [
    ['other', 'stable'],
    ['stable', 'new'],
    ['new', 'main'],
    ['main', 'other'],
  ] as const) {
    const spec = signed(ref, stream, 'other-project')
    await expect(repos.addBranch(repo, spec.proof, origin)).rejects.toMatchObject({ status: 409 })
    await expect(repos.applyMirroredBranch(meta, spec)).rejects.toMatchObject({ status: 409 })
    expect(repos.get(repo)).toEqual(meta)
  }
  const local = signed('draft', 'draft', 'first')
  await repos.addBranch(repo, local.proof, origin)
  await expect(repos.applyMirroredBranch(meta, signed('new', 'draft', 'another'))).rejects.toMatchObject({
    status: 409,
  })
  const extra = signed('extra', 'preview', 'second')
  await repos.applyMirroredBranch(meta, extra)
  await repos.applyMirroredBranch(meta, extra)
  expect(repos.get(repo)?.branches?.map((b) => b.project)).toEqual(['first', 'second'])
})

it('refuses ambiguous peer metadata before accepting evidence for any branch', async () => {
  const { repos, meta, mirror, signed, serve, registerOwnersRecord } = await fixture()
  serve({ ...meta, branches: [signed('stable', 'other', 'second')] }, {})
  await expect(mirror.syncRepoFromPeer(origin, repo)).rejects.toMatchObject({ status: 409 })
  expect(registerOwnersRecord).not.toHaveBeenCalled()
  expect(repos.get(repo)).toEqual(meta)
})

it('keeps the existing project even if an owner signed a different project under the same repo name', async () => {
  const { repos, meta, mirror, signed, serve, registerOwnersRecord } = await fixture()
  const replaced = signed(meta.branch, meta.releaseBranch, 'later', true)
  serve({ ...meta, project: replaced.project, creationProof: replaced.proof }, {})
  await expect(mirror.syncRepoFromPeer(origin, repo)).rejects.toMatchObject({ status: 409 })
  expect(registerOwnersRecord).not.toHaveBeenCalled()
  expect(repos.get(repo)).toEqual(meta)
})

it('limits an owners reply to two MiB before processing the records', async () => {
  const { meta, mirror, serve, registerOwnersRecord } = await fixture()
  serve(meta, { repo, branch: meta.releaseBranch, changes: [], logs: [], padding: 'x'.repeat(2 * 1024 * 1024) })
  await expect(mirror.syncRepoFromPeer(origin, repo)).rejects.toThrow(/large|exceed|bytes/i)
  expect(registerOwnersRecord).not.toHaveBeenCalled()
})

it('checks the entire peer reply for a wrong project before forwarding even one record', async () => {
  const { meta, mirror, serve, registerOwnersRecord } = await fixture()
  const change = (project: string) =>
    encodeBase64(
      encodeResolve({
        kind: 'policy-resolve',
        v: 1,
        version: 2,
        chain: meta.policy!.id,
        project,
        branch: meta.releaseBranch,
        previousPolicy: meta.policy!.id,
        drop: ['stmt1:' + '0'.repeat(64)],
        keep: null,
      }),
    )
  serve(meta, { repo, branch: meta.releaseBranch, changes: [change(meta.project), change('another')], logs: [] })
  await expect(mirror.syncRepoFromPeer(origin, repo)).rejects.toMatchObject({ status: 502 })
  expect(registerOwnersRecord).not.toHaveBeenCalled()
})

it('routes only relevant logs per record in version, resolve, dropped change, remaining change order', async () => {
  const people = await Promise.all(Array.from({ length: 33 }, person))
  const first = { owners: policyOrder(people.slice(0, 16).map((p) => p.id)), threshold: 1 }
  const chain = await policyId(first)
  const target = {
    project: 'one',
    branch: 'main',
    releaseBranch: 'stable',
    isPrimary: true,
    policy: { ...first, id: chain },
  }
  const common = {
    v: 1 as const,
    version: 2,
    project: target.project,
    branch: target.releaseBranch,
    previousPolicy: chain,
    chain,
  }
  const current: PolicyRotation = {
    ...common,
    kind: 'policy-rotate',
    previousRotation: null,
    effectiveAfter: null,
    from: 0,
    joins: [],
    carryDelegations: [],
    next: { version: 2, chain, threshold: 1, owners: policyOrder(people.slice(16, 32).map((p) => p.id)) },
  }
  const dropped: PolicyRotation = { ...current, next: { ...current.next, owners: [people[32]!.id] } }
  const keep = await recordId('stmt1', encodeRotation(current))
  const drop = await recordId('stmt1', encodeRotation(dropped))
  const resolve: PolicyResolve = { ...common, kind: 'policy-resolve', keep, drop: [drop] }
  const next: PolicyRotation = {
    ...current,
    version: 3,
    previousRotation: keep,
    previousPolicy: await policyId(current.next),
    next: { ...dropped.next, version: 3 },
  }
  await Promise.all(people.slice(0, 16).map((p, i) => p.approve(i === 0 ? [current, resolve] : [current])))
  await people[16]!.approve([next])
  const logs = people.map((p) => p.wire())
  const changes = [encodeRotation(next), encodeRotation(current), encodeRotation(dropped), encodeResolve(resolve)].map(
    encodeBase64,
  )
  const answer = { repo, branch: target.releaseBranch, logs, changes, follow: [drop], current: { rotation: drop } }
  const { files } = await ownerFiles(repo, target, answer)
  expect(files.map((f) => f.record)).toEqual(changes.toReversed())
  expect(files.map((f) => f.logs.length)).toEqual([1, 1, 32, 2])
  expect(files[0]).toEqual({ record: changes[3], logs: [logs[0]] })
  expect(files[1]!.logs).toEqual([logs[32]])
  expect(files[3]!.logs).toEqual([logs[16], logs[32]])
  for (const invalid of [{ repo: 'other' }, { branch: 'other' }, { logs: Array(65) }, { changes: Array(65) }]) {
    await expect(ownerFiles(repo, target, { ...answer, ...invalid })).rejects.toMatchObject({ status: 502 })
  }
  const foreignChain = 'policy1:' + 'f'.repeat(64)
  const foreignRecord = encodeBase64(
    encodeRotation({
      ...current,
      chain: foreignChain,
      previousPolicy: foreignChain,
      next: { ...current.next, chain: foreignChain },
    }),
  )
  await expect(ownerFiles(repo, target, { ...answer, changes: [foreignRecord] })).rejects.toMatchObject({
    status: 502,
  })
})

it('refreshes a known new owner after an idempotent reply without adopting peer choices', async () => {
  const { meta, mirror, serve, identities, registerOwnersRecord } = await fixture()
  const member = await person()
  await identities.register({ log: member.wire() })
  const chain = meta.policy!.id
  const change: PolicyRotation = {
    v: 1,
    kind: 'policy-rotate',
    project: meta.project,
    branch: meta.releaseBranch,
    previousPolicy: chain,
    previousRotation: null,
    version: 2,
    chain,
    effectiveAfter: null,
    from: 0,
    joins: [],
    carryDelegations: [],
    next: { owners: [member.id], threshold: 1, version: 2, chain },
  }
  const record = encodeBase64(encodeRotation(change))
  const id = await recordId('stmt1', encodeRotation(change))
  await member.approve([{ ...change, project: 'other' }])
  const logs = [member.wire()]
  registerOwnersRecord.mockResolvedValue({ status: 200, body: { status: 'stored' } })
  serve(
    { ...meta, current: { follow: [id] } },
    { repo, branch: meta.releaseBranch, logs, changes: [record], follow: [id] },
  )
  await mirror.syncRepoFromPeer(origin, repo)
  expect(registerOwnersRecord).toHaveBeenCalledExactlyOnceWith(repo, { record, logs })
  expect(identities.get(member.id)?.seq).toBe(1)
})
