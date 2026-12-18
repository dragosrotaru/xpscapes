import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
import { encodeBase64 } from './lib/http.ts'
import { IdentitiesRepo } from './modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from './modules/identities/_services/identities-service.ts'
import { OwnersRepo } from './modules/owners/_repo/owners-repo.ts'
import type { StoredReleaseEntry } from './modules/releases/_domain/release-record.ts'
import { ReleasesRepo } from './modules/releases/_repo/releases-repo.ts'
import type { StoredRepoMeta } from './modules/repos/_domain/policy.ts'
import { ReposRepo } from './modules/repos/_repo/repos-repo.ts'
import { runNodeAdminCommand } from './tools/admin.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'admin-owners-'))
  roots.push(root)
  const dataDir = join(root, 'data')
  const owners = new OwnersRepo(dataDir)
  const releases = new ReleasesRepo(dataDir)
  const store = new ReposRepo(dataDir)
  const identities = new IdentitiesService({ repo: new IdentitiesRepo(dataDir), requireHardware: false })
  const a = await Person.make('A')
  const b = await Person.make('B')
  const policy = await firstPolicy([a, b], 1)
  const before = firstStep(policy)
  const proof = { recordBytesBase64: '', signer: { key: '', keylog: '', signature: '' } }
  const createdAt = new Date().toISOString()
  const meta: StoredRepoMeta = {
    name: 'iris',
    repoFile: 'iris.git',
    branch: 'trunk',
    releaseBranch: BRANCH,
    project: PROJECT,
    policy,
    owner: a.id,
    createdAt,
    creationProof: proof,
    branches: [{ branch: 'side', releaseBranch: 'other', project: PROJECT, policy, addedAt: createdAt, proof }],
  }
  store.save(meta)
  const storeRecords = async (...records: Rec[]) => {
    for (const person of [a, b])
      await identities.register({
        log: person.log.map(({ bytes, signatures }) => ({ bytes: encodeBase64(bytes), signatures })),
      })
    for (const item of records) owners.addBranchRecord('iris', BRANCH, encodeBase64(item.bytes))
  }
  const run = (...args: string[]) => runNodeAdminCommand(args, { dataDir })
  const preview = () => run('rewind', 'iris', BRANCH)
  const confirm = (from: string, to: string) => run('rewind', 'iris', 'trunk', '--confirm', from, to)
  const read = () => releases.getIndex('iris')
  const row = (sequence: number, rotation: string | null = null): StoredReleaseEntry => {
    const id = relId(sequence)!
    return {
      id,
      releaseHex: id.slice(6),
      sequence,
      previous: sequence ? relId(sequence - 1) : null,
      rotation,
      policy: policy.id,
      branch: 'trunk',
      releaseBranch: BRANCH,
      project: PROJECT,
      manifest: '',
      manifestHex: '',
      commit: { algorithm: 'sha1', id: '0'.repeat(40) },
      title: 'Iris',
      scapeBytes: 1,
      scapeUrl: '',
      proofUrl: '',
      trustUrl: '',
      expressions: [],
      publishedAt: createdAt,
    }
  }
  const side = { ...row(0), id: stmt('side'), branch: 'side', releaseBranch: 'other' }
  return { a, b, before, storeRecords, run, preview, confirm, read, row, side, releases, meta, store }
}

describe('Local operator ownership decisions', () => {
  it('only picks actual rivals, replaces a previous choice and keeps the clearing commands', async () => {
    const { a, b, before, storeRecords, run, preview, releases, row } = await fixture()
    const one = await change({ before, owners: [a], threshold: 1, from: 1 })
    const two = await change({ before, owners: [b], threshold: 1, from: 1 })
    await a.anchor(one)
    await storeRecords(one)
    const follow = (id: string) => run('follow', 'iris', 'trunk', id)
    await expect(follow(one.id)).rejects.toThrow(/rival/)
    await b.anchor(two)
    await storeRecords(two)
    const latest = row(1, one.id)
    releases.saveIndex({ repo: 'iris', latest, releases: [row(0), latest] })
    await expect(preview()).rejects.toThrow(/Cannot rewind/)
    await expect(follow(stmt('unknown'))).rejects.toThrow(/rival/)
    expect(await follow(one.id)).toMatchObject({ follow: [one.id], current: { rotation: one.id } })
    await expect(preview()).rejects.toThrow(/does not require/)
    expect(await follow(two.id)).toMatchObject({ follow: [two.id], current: { rotation: two.id } })
    expect(await preview()).toMatchObject({ from: latest.id, to: relId(0) })
    expect(await run('follow', '--none', 'iris', BRANCH, two.id)).toMatchObject({ follow: [], current: null })
    await follow(one.id)
    expect(await run('follow', '--clear', 'iris', BRANCH)).toMatchObject({ follow: [], current: null })
  })

  it('previews the exact cut, rejects stale confirmations and preserves side branches, evidence and files', async () => {
    const { a, before, storeRecords, preview, confirm, read, row, side, releases } = await fixture()
    const move = await change({ before, owners: [a], threshold: 1, from: 1 })
    await a.anchor(move)
    await storeRecords(move)
    const kept = row(0),
      old = row(1),
      latest = row(2),
      prior = { ...row(1), id: stmt('prior') }
    const initial = { repo: 'iris', latest: old, releases: [kept, side, old], rewound: [prior] }
    releases.saveIndex(initial)
    releases.saveReleaseArtifacts({
      repo: 'iris',
      releaseHex: old.releaseHex,
      packageBytes: Uint8Array.of(42),
      proof: { bytes: 'AA==', signatures: [] },
      trust: { branch: BRANCH },
    })
    const paths = [
      releases.releaseScapePath('iris', old.releaseHex),
      releases.releaseProofPath('iris', old.releaseHex),
      releases.releaseTrustPath('iris', old.releaseHex),
    ]
    const files = () => paths.map((path) => readFileSync(path))
    const original = files()
    expect(await preview()).toMatchObject({
      status: 'preview',
      from: old.id,
      to: kept.id,
      rewound: [old.id],
      confirm: ['rewind', 'iris', BRANCH, '--confirm', old.id, kept.id],
    })
    expect(read()).toEqual(initial)
    await expect(confirm(old.id, 'none')).rejects.toThrow(/confirmation/)
    const extended = { ...initial, latest, releases: [kept, side, old, latest] }
    releases.saveIndex(extended)
    await expect(confirm(old.id, kept.id)).rejects.toThrow(/confirmation/)
    expect(read()).toEqual(extended)
    expect(await confirm(latest.id, kept.id)).toMatchObject({ status: 'rewound', rewound: [old.id, latest.id] })
    expect(read()).toEqual({ repo: 'iris', latest: kept, releases: [kept, side], rewound: [prior, old, latest] })
    expect(files()).toEqual(original)
    await expect(confirm(latest.id, kept.id)).rejects.toThrow(/does not require/)
  })

  it('rewinds to no release only for an explicit null reset after a dropped change', async () => {
    const { a, before, storeRecords, preview, confirm, read, row, side, releases } = await fixture()
    const move = await change({ before, owners: [a], threshold: 1, from: 0 })
    const drop = await resolve({ before, keep: null, drop: [move.id] })
    await a.anchor(move)
    await a.anchor(drop)
    await storeRecords(move, drop)
    const latest = { ...row(0, move.id), policy: (await stepOf(move)).policy.id }
    releases.saveIndex({ repo: 'iris', latest: side, releases: [side, latest] })
    expect(await preview()).toMatchObject({ status: 'preview', from: latest.id, to: null })
    expect(await confirm(latest.id, 'none')).toMatchObject({ status: 'rewound', to: null })
    expect(read()).toEqual({ repo: 'iris', latest: side, releases: [side], rewound: [latest] })
    await expect(preview()).rejects.toThrow(/no release/)
  })

  it('refuses missing records, malformed confirmations, ambiguous branches and a mismatched effectiveAfter', async () => {
    const { a, before, storeRecords, run, preview, confirm, read, row, releases, meta, store } = await fixture()
    const unknown = row(0, stmt('absent'))
    releases.saveIndex({ repo: 'iris', latest: unknown, releases: [unknown] })
    await expect(preview()).rejects.toThrow(/Cannot rewind/)
    await expect(run('rewind', 'iris', BRANCH, '--confirm', unknown.id)).rejects.toThrow(/Usage/)
    const move = await change({ before, owners: [a], threshold: 1, from: 1, effectiveAfter: stmt('not-held') })
    await a.anchor(move)
    await storeRecords(move)
    const latest = row(1)
    const initial = { repo: 'iris', latest, releases: [row(0), latest] }
    releases.saveIndex(initial)
    await expect(confirm(latest.id, stmt('not-held'))).rejects.toThrow(/does not match/)
    store.save({ ...meta, branches: [{ ...meta.branches![0]!, releaseBranch: BRANCH }] })
    await expect(preview()).rejects.toThrow(/one branch/)
    await expect(run('follow', '--clear', 'iris', BRANCH)).rejects.toThrow(/one branch/)
    expect(read()).toEqual(initial)
  })
})
