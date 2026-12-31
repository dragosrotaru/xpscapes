import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BRANCH,
  PROJECT,
  Person,
  change,
  firstPolicy,
  firstStep,
  relId,
  resolve,
  stmt,
  stepOf,
  type Rec,
} from '@xpscapes/protocol/rotation/testing'
import { MAX_CHANGES } from '@xpscapes/protocol/rotation'
import { encodeBase64 } from './lib/http.ts'
import { IdentitiesRepo } from './modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from './modules/identities/_services/identities-service.ts'
import { OperatorService } from './modules/operator/_services/operator-service.ts'
import { MAX_OWNERS_FILE_BYTES } from './modules/owners/_domain/owners.ts'
import { OwnersRepo } from './modules/owners/_repo/owners-repo.ts'
import { OwnersService } from './modules/owners/_services/owners-service.ts'
import { ReleasesRepo } from './modules/releases/_repo/releases-repo.ts'
import { allRepoBranches, type StoredRepoMeta } from './modules/repos/_domain/policy.ts'
import { ReposRepo } from './modules/repos/_repo/repos-repo.ts'
import { ReposService } from './modules/repos/_services/repos-service.ts'

const responseBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value, null, 2) + '\n')
const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const wire = (person: Person) => person.log.map(({ bytes, signatures }) => ({ bytes: encodeBase64(bytes), signatures }))
const record = (item: Rec) => encodeBase64(item.bytes)

async function setup(people: Person[], threshold = 1) {
  const root = mkdtempSync(join(tmpdir(), 'owners-records-'))
  roots.push(root)
  const dataDir = join(root, 'data')
  const repo = new OwnersRepo(dataDir)
  const releasesRepo = new ReleasesRepo(dataDir)
  const identities = new IdentitiesService({ repo: new IdentitiesRepo(dataDir), requireHardware: false })
  const operator = new OperatorService({ dataDir, identities })
  const store = new ReposRepo(dataDir)
  const repos = new ReposService({ repo: store, identities, maxClockSkewMs: 0 })
  vi.spyOn(repos, 'syncRepoAccessFilesAsync').mockResolvedValue(undefined)
  const service = new OwnersService({ repo, repos, releasesRepo, identities, operator })
  const policy = await firstPolicy(people, threshold)
  const meta: StoredRepoMeta = {
    name: 'iris',
    repoFile: 'iris.git',
    branch: 'trunk',
    releaseBranch: BRANCH,
    project: PROJECT,
    policy,
    owner: people[0]!.id,
    createdAt: new Date().toISOString(),
    creationProof: { recordBytesBase64: '', signer: { key: '', keylog: '', signature: '' } },
  }
  store.save(meta)
  const post = (item: Rec, ...logs: Person[]) =>
    service.registerOwnersRecord(meta.name, { record: record(item), logs: logs.map(wire) })
  const get = (branch?: string) => service.getOwners(meta.name, branch)
  const walk = () => service.walkBranch(meta, allRepoBranches(meta)[0]!)
  return { service, operator, store, identities, releasesRepo, repo, meta, before: firstStep(policy), post, get, walk }
}

describe('Ownership evidence on one release branch', () => {
  it('holds a candidate awaiting a newer log, and never updates an identity on replay', async () => {
    const a = await Person.make('A')
    const b = await Person.make('B')
    const { before, post, get, walk, identities } = await setup([a, b], 2)
    const move = await change({ before, owners: [b], threshold: 1, from: 0 })
    await b.anchor(move)
    // A missing log is different from a newer head of an already verified log.
    await expect(post(move, b)).rejects.toMatchObject({ status: 422 })
    expect(identities.get(b.id)).toBeNull()
    expect(await post(move, a, b)).toMatchObject({
      status: 201,
      body: { status: 'cannot-verify', need: [{ kind: 'keylog', person: a.id }] },
    })
    await a.anchor(move)
    expect(await post(move, a)).toMatchObject({ status: 200, body: { status: 'stored' } })
    expect((await walk()).walk).toMatchObject({ status: 'valid', candidates: [{ id: move.id }] })
    await identities.register({ log: wire(a) })
    const applied = await walk()
    expect(applied.walk).toMatchObject({ status: 'valid', steps: [{ rotation: null }, { rotation: move.id }] })
    expect(applied.records.map(encodeBase64)).toEqual([record(move)])
    expect(applied.logs.get(a.id)?.head).toBe(await a.head())
    expect(await get('trunk')).toEqual(await get(BRANCH))
    expect((await get()).changes).toEqual([record(move)])
  })

  it('refuses 100 unapproved candidates, an unrelated signer and an owner approval in the wrong slot', async () => {
    const a = await Person.make('A')
    const b = await Person.make('B')
    const { before, post, get, identities } = await setup([a])
    await identities.register({ log: wire(a) })
    for (let from = 0; from < 100; from++) {
      const move = await change({ before, owners: [a], threshold: 1, from, extra: { requireSourceTree: true } })
      await expect(post(move)).rejects.toMatchObject({ status: 422, message: expect.stringContaining('current owner') })
    }
    const move = await change({ before, owners: [b], threshold: 1, from: 0 })
    await b.anchor(move)
    await expect(post(move, b)).rejects.toMatchObject({ status: 422 })
    await a.anchor({ id: move.id, slot: 'slot1:' + '2'.repeat(64) })
    await expect(post(move, a, b)).rejects.toMatchObject({ status: 422 })
    const resolution = await resolve({ before, keep: null, drop: [move.id] })
    await a.anchor({ id: resolution.id, slot: 'slot1:' + '3'.repeat(64) })
    await expect(post(resolution, a)).rejects.toMatchObject({ status: 422 })
    expect((await get()).changes).toEqual([])
    expect(identities.get(b.id)).toBeNull()
  })

  it('stores only the verified prefix of two newer logs that disagree after an approval', async () => {
    const a = await Person.make('A')
    const { before, service, identities, get, walk } = await setup([a])
    await identities.register({ log: wire(a) })
    const move = await change({ before, owners: [a], threshold: 1, from: 0, extra: { requireSourceTree: true } })
    await a.anchor(move)
    const shared = await a.head()
    await a.append()
    const fork = await a.fork(2, { anchors: [{ id: stmt('different'), slot: 'slot1:' + '1'.repeat(64) }] })
    const logs = [wire(a), fork.map(({ bytes, signatures }) => ({ bytes: encodeBase64(bytes), signatures }))]
    expect((await service.registerOwnersRecord('iris', { record: record(move), logs })).status).toBe(201)
    expect(identities.get(a.id)?.head).toBe(shared)
    expect((await get()).logs[0]).toHaveLength(2)
    expect((await walk()).walk).toMatchObject({ steps: [{ rotation: null }, { rotation: move.id }] })
    const mirror = await setup([a])
    expect(
      await mirror.service.registerOwnersRecord('iris', { record: record(move), logs: (await get()).logs }),
    ).toMatchObject({ status: 201, body: { status: 'valid' } })
  })

  it('serves another valid rival after the operator has chosen a side', async () => {
    const people = await Promise.all(['A', 'B', 'C'].map((name) => Person.make(name)))
    const { before, post, operator, get, walk } = await setup(people)
    const moves = await Promise.all(people.map((owner) => change({ before, owners: [owner], threshold: 1, from: 0 })))
    for (const [index, owner] of people.entries()) await owner.anchor(moves[index]!)
    await post(moves[0]!, ...people)
    expect(await post(moves[1]!)).toMatchObject({ status: 201, body: { status: 'conflict' } })
    operator.setBranchFollow('iris', BRANCH, [moves[0]!.id])
    expect((await post(moves[2]!)).status).toBe(201)
    expect((await get()).changes).toEqual(moves.map(record))
    expect((await walk()).walk).toMatchObject({ steps: [{ rotation: null }, { rotation: moves[0]!.id }] })
  })

  it('takes a decision at an unresolved conflict from the owners just before the split', async () => {
    const a = await Person.make('A')
    const b = await Person.make('B')
    const { before, post, walk, identities } = await setup([a, b])
    const one = await change({ before, owners: [a], threshold: 1, from: 0 })
    const two = await change({ before, owners: [b], threshold: 1, from: 0 })
    await a.anchor(one)
    await b.anchor(two)
    await post(one, a, b)
    expect(await post(two)).toMatchObject({ status: 201, body: { status: 'conflict' } })
    const decision = await resolve({ before, keep: one.id, drop: [two.id] })
    await a.anchor(decision)
    expect((await post(decision, a)).status).toBe(201)
    expect((await walk()).walk.status).toBe('conflict')
    await b.anchor(decision)
    await identities.register({ log: wire(b) })
    expect((await walk()).walk).toMatchObject({ status: 'valid', steps: [{ rotation: null }, { rotation: one.id }] })
  })

  it('rejects decisions anchored only by a former owner even for an earlier policy', async () => {
    const a = await Person.make('A')
    const b = await Person.make('B')
    const { before, post, get, identities } = await setup([a])
    const handover = await change({ before, owners: [b], threshold: 1, from: 0 })
    await a.anchor(handover)
    await post(handover, a, b)
    const stored = await get()
    const formerHead = await a.head()
    const old = await resolve({ before, keep: null, drop: [stmt('never stored')] })
    await a.anchor(old)
    await expect(post(old, a)).rejects.toMatchObject({ status: 422 })
    expect(identities.get(a.id)?.head).toBe(formerHead)
    expect(await get()).toEqual(stored)
    const decision = await resolve({ before: await stepOf(handover), keep: null, drop: [stmt('now')] })
    await b.anchor(decision)
    expect((await post(decision, b)).status).toBe(201)
  })

  it('keeps a partial resolve and the dropped evidence needed to count a second approval on a fresh mirror', async () => {
    const a = await Person.make('A')
    const b = await Person.make('B')
    const c = await Person.make('C')
    const { before, post, get, walk, identities } = await setup([a, b, c], 2)
    const old = await change({ before, owners: [a, b], threshold: 1, from: 5 })
    const drop = await resolve({ before, keep: null, drop: [old.id] })
    const next = await change({ before, owners: [b, c], threshold: 1, from: 5 })
    await expect(post(drop, a, b, c)).rejects.toMatchObject({ status: 422 })
    await b.anchor(old)
    await b.anchor(drop, next)
    expect(await post(drop, a, b, c)).toMatchObject({ status: 201, body: { status: 'stored' } })
    await c.anchor(drop, next)
    await identities.register({ log: wire(c) })
    expect(await post(old)).toMatchObject({ status: 201, body: { status: 'stored' } })
    expect(await post(next)).toMatchObject({ status: 201, body: { status: 'valid' } })
    expect((await walk()).walk).toMatchObject({ steps: [{ rotation: null }, { rotation: next.id }] })
    const advertised = await get()
    expect(advertised.changes).toEqual([drop, old, next].map(record))
    const legacy = await setup([a, b, c], 2)
    for (const item of [next, old, drop]) legacy.repo.addBranchRecord('iris', BRANCH, record(item))
    expect((await legacy.get()).changes).toEqual(advertised.changes)
    const mirror = await setup([a, b, c], 2)
    for (const entry of advertised.changes)
      await mirror.service.registerOwnersRecord('iris', { record: entry, logs: advertised.logs })
    expect(await mirror.get()).toEqual(advertised)
    expect((await mirror.walk()).walk).toMatchObject({ steps: [{ rotation: null }, { rotation: next.id }] })
  })

  it('retains even an invalid dropped change, while refusing arbitrary invalid changes', async () => {
    const a = await Person.make('A')
    const { before, post, get } = await setup([a])
    const invalid = await change({ before, owners: [a], threshold: 1, from: 0 })
    await expect(post(invalid, a)).rejects.toMatchObject({ status: 422 })
    const drop = await resolve({ before, keep: null, drop: [invalid.id] })
    await a.anchor(drop)
    await post(drop, a)
    expect(await post(invalid)).toMatchObject({ status: 201, body: { status: 'stored' } })
    expect((await get()).changes).toEqual([drop, invalid].map(record))
  })

  it('refuses ambiguous signed branches and Git aliases in old repository metadata', async () => {
    const a = await Person.make('A')
    const { store, meta, before, post, get } = await setup([a])
    const move = await change({ before, owners: [a], threshold: 1, from: 0, extra: { requireSourceTree: true } })
    await a.anchor(move)
    for (const extra of [
      { branch: 'side', releaseBranch: BRANCH },
      { branch: BRANCH, releaseBranch: 'other' },
    ]) {
      store.save({
        ...meta,
        branches: [
          {
            ...extra,
            project: 'elsewhere',
            policy: meta.policy,
            proof: meta.creationProof as never,
            addedAt: meta.createdAt,
          },
        ],
      })
      await expect(get()).rejects.toMatchObject({ status: 409 })
      await expect(get(BRANCH)).rejects.toMatchObject({ status: 409 })
      await expect(post(move, a)).rejects.toMatchObject({ status: 409 })
    }
  })

  it.each([0, 4])('checks both sides of the release cut at %d and returns 200 on a retry', async (from) => {
    const a = await Person.make('A')
    const { before, post, releasesRepo } = await setup([a])
    const move = await change({ before, owners: [a], threshold: 1, from, extra: { requireSourceTree: true } })
    await a.anchor(move)
    const index = vi.spyOn(releasesRepo, 'getIndex')
    function setIndex(rotation: string | null, previous = relId(from - 1)) {
      const row = { project: PROJECT, releaseBranch: BRANCH, sequence: from, id: relId(from), rotation }
      const releases = from ? [{ ...row, sequence: from - 1, id: previous, rotation: null }, row] : [row]
      index.mockReturnValue({ repo: 'iris', latest: null, releases } as unknown as ReturnType<ReleasesRepo['getIndex']>)
    }
    setIndex(null)
    await expect(post(move, a)).rejects.toMatchObject({ status: 409 })
    if (from) {
      setIndex(move.id, stmt('wrong'))
      await expect(post(move, a)).rejects.toMatchObject({ status: 409 })
    }
    setIndex(move.id)
    expect(await post(move, a)).toMatchObject({ status: 201, body: { status: 'valid' } })
    setIndex(null)
    expect(await post(move)).toMatchObject({ status: 200 })
  })

  it('separates projects with the same release branch and checks both fields on restored records', async () => {
    const jane = await Person.make('Jane')
    const { repo, before, get } = await setup([jane])
    const options = { before, owners: [jane], threshold: 1, from: 0 }
    const original = await change({ ...options, project: PROJECT })
    const other = await change({ ...options, project: 'other-project' })
    const file = join(repo.dir, 'iris.json')
    const snapshot = JSON.stringify({ repo: 'iris', branches: { [BRANCH]: [record(other), record(original)] } })
    writeFileSync(file, snapshot)
    expect((await get()).changes).toEqual([record(original)])
    expect(repo.getBranchRecords('iris', 'other-project', BRANCH)).toEqual([record(other)])
    expect(readFileSync(file, 'utf8')).toBe(snapshot)
    const added = await change({ ...options, project: PROJECT, from: 2 })
    repo.addBranchRecord('iris', BRANCH, record(added))
    const updated = JSON.parse(readFileSync(file, 'utf8'))
    expect(updated.branches).toBeUndefined()
    expect(repo.getBranchRecords('iris', PROJECT, BRANCH)).toEqual([record(original), record(added)])
    expect(repo.getBranchRecords('iris', 'other-project', BRANCH)).toEqual([record(other)])
    expect(repo.getBranchRecords('iris', PROJECT, 'another')).toEqual([])
    updated.histories[JSON.stringify([PROJECT, BRANCH])] = [record(other)]
    writeFileSync(file, JSON.stringify(updated))
    await expect(get()).rejects.toMatchObject({ status: 500 })
    writeFileSync(file, JSON.stringify({ repo: 'iris', branches: { other: [record(original)] } }))
    await expect(get()).rejects.toMatchObject({ status: 500 })
    writeFileSync(file, 'null')
    await expect(get()).rejects.toMatchObject({ status: 500 })
  })

  it('rejects growth at 64 records but still allows retries', async () => {
    const a = await Person.make('A')
    const { before, repo, post, get } = await setup([a])
    const list = await Promise.all(
      Array.from({ length: MAX_CHANGES + 1 }, (_, n) => resolve({ before, keep: null, drop: [stmt(String(n))] })),
    )
    for (const entry of list.slice(0, MAX_CHANGES)) repo.addBranchRecord('iris', BRANCH, record(entry))
    expect((await get()).changes).toHaveLength(MAX_CHANGES)
    expect((await post(list[0]!)).status).toBe(200)
    await expect(post(list.at(-1)!)).rejects.toMatchObject({ status: 422 })
  })

  it('accepts 64 verified logs and refuses a change requiring a 65th before saving either the change or its logs', async () => {
    const people = await Promise.all(Array.from({ length: 65 }, (_, i) => Person.make(String(i))))
    const { before, post, get, identities, repo } = await setup(people.slice(0, 16))
    let step = before
    for (const i of [16, 32, 48]) {
      const owners = people.slice(i, i + 16)
      const move = await change({ before: step, owners, threshold: 1, from: 0 })
      await people[i - 16]!.anchor(move)
      await post(move, ...people.slice(i - 16, i + 16))
      step = await stepOf(move)
    }
    const accepted = await get()
    expect(accepted.logs).toHaveLength(64)
    const last = people[64]!
    const excess = await change({ before: step, owners: [last], threshold: 1, from: 0 })
    await people[48]!.anchor(excess)
    await expect(post(excess, people[48]!, last)).rejects.toMatchObject({ status: 422 })
    expect(identities.get(last.id)).toBeNull()
    expect(await get()).toEqual(accepted)
    // A stored proposal can name someone whose log only arrives later through the identity service.
    repo.addBranchRecord('iris', BRANCH, record(excess))
    await identities.register({ log: wire(last) })
    const partial = await get()
    expect(partial.logs).toHaveLength(64)
    expect(partial.changes).toContain(record(excess))
    expect(partial).toMatchObject({
      logsLeftOut: [
        people
          .map((owner) => owner.id)
          .toSorted()
          .at(-1),
      ],
    })
    expect(responseBytes(partial)).toBeLessThanOrEqual(MAX_OWNERS_FILE_BYTES)
  })

  it('counts indentation and the final newline of the UTF-8 response before writing', async () => {
    const a = await Person.make('A')
    const { before, post, get, identities } = await setup([a])
    const move = await change({ before, owners: [a], threshold: 1, from: 0, extra: { requireSourceTree: true } })
    await a.anchor(move)
    const { identity } = await identities.register({ log: wire(a) })
    // Model a large existing wire log without generating two MiB of signing keys.
    const log = [{ bytes: 'YQ==', signatures: [''] }]
    const envelope = { ...(await get()), changes: [record(move)], logs: [log] }
    const padding = MAX_OWNERS_FILE_BYTES - responseBytes(envelope)
    log[0]!.signatures[0] = 'x'.repeat(padding + 1)
    vi.spyOn(identities, 'get').mockReturnValue({ ...identity, log })
    await expect(post(move)).rejects.toMatchObject({
      status: 422,
      message: 'The changes of owners of this branch do not fit a trust file.',
    })
    expect((await get()).changes).toEqual([])
    log[0]!.signatures[0] = 'x'.repeat(padding)
    expect((await post(move)).status).toBe(201)
    expect(responseBytes(await get())).toBe(MAX_OWNERS_FILE_BYTES)
    // A key update elsewhere can make a previously accepted reply exceed the wire limit.
    log[0]!.signatures[0] += 'x'
    const grown = await get()
    expect(grown).toMatchObject({ changes: [record(move)], logs: [], logsLeftOut: [a.id] })
    expect(responseBytes(grown)).toBeLessThanOrEqual(MAX_OWNERS_FILE_BYTES)
    expect((await post(move)).status).toBe(200)
  })
})
