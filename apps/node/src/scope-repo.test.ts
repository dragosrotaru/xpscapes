import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReleaseSignature } from '@xpscapes/protocol/release'
import {
  encodeGrant,
  encodeHead,
  encodeRevoke,
  folderName,
  HEAD_NAMESPACE,
  SCOPE_LIMITS,
  type RootRef,
  type ScopeGrant,
  type ScopeHead,
  type ScopeRevoke,
} from '@xpscapes/protocol/scope'
import { testKey } from '@xpscapes/protocol/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBase64, HttpError } from './lib/http.ts'
import { createNodeBackup, verifyNodeBackup } from './modules/backup/_services/backup-service.ts'
import { delegateBucketKey, scopeBucketKey, ScopeRepo, type WireHeadFile } from './modules/scope/_repo/scope-repo.ts'

const CORRUPT_MESSAGE = 'Cannot read the saved scope records for this root.'

const tempDirs: string[] = []
function makeTempDir(prefix = 'xp-node-scope-repo-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const sha = (word: string) => createHash('sha256').update(word).digest('hex')
const policy = (word: string) => `policy1:${sha(word)}`
const stmt = (word: string) => `stmt1:${sha(word)}`
const person = (word: string) => `keylog1:${sha(word)}`

const ROOT_A: RootRef = { project: 'xpscapes', branch: 'root', chain: policy('root-a') }
const ROOT_B: RootRef = { project: 'xpscapes', branch: 'root-b', chain: policy('root-b') }
const OWNER = person('owner-1')
const SIGNER_ID = person('head-signer-1')
const SIGNER_KEY = testKey('ed25519', 'node-scope-repo-head-signer')

function makeGrantB64(
  index: number,
  options: {
    root?: RootRef
    rootVersion?: number
    project?: string
    branch?: string
  } = {},
): string {
  const grant: ScopeGrant = {
    v: 1,
    kind: 'scope-grant',
    root: options.root ?? ROOT_A,
    rootVersion: options.rootVersion ?? 1,
    project: options.project ?? 'software:xpscapes-cli',
    branch: options.branch ?? 'main',
    previous: index === 0 ? null : stmt(`prev-grant-${index}`),
    validThrough: null,
    delegate: { owners: [OWNER], threshold: 1 },
    rotation: null,
    expires: '2027-12-01T00:00:00Z',
  }
  return encodeBase64(encodeGrant(grant))
}

function makeRevokeB64(
  index: number,
  options: {
    root?: RootRef
    rootVersion?: number
    project?: string
    branch?: string
  } = {},
): string {
  const revoke: ScopeRevoke = {
    v: 1,
    kind: 'scope-revoke',
    root: options.root ?? ROOT_A,
    rootVersion: options.rootVersion ?? 1,
    project: options.project ?? 'software:xpscapes-cli',
    branch: options.branch ?? 'main',
    previous: stmt(`revoke-prev-${index}`),
    validThrough: null,
  }
  return encodeBase64(encodeRevoke(revoke))
}

function makeOpaqueRecordB64(label: string): string {
  return encodeBase64(Buffer.from(`record:${label}`, 'utf8'))
}

function makeWireHead(
  index: number,
  options: {
    root?: RootRef
    project?: string
    branch?: string
  } = {},
): WireHeadFile {
  const head: ScopeHead = {
    v: 1,
    kind: 'scope-head',
    root: options.root ?? ROOT_A,
    rootTop: index === 0 ? null : stmt(`root-top-${index}`),
    scopes: [
      {
        project: options.project ?? 'software:xpscapes-cli',
        branch: options.branch ?? 'main',
        tip: stmt(`scope-tip-${index}`),
        delegateTop: null,
      },
    ],
    expires: `2027-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
    signers: [SIGNER_ID],
  }
  const bytes = encodeHead(head)
  const signature: ReleaseSignature = {
    person: SIGNER_ID,
    key: SIGNER_KEY.publicKey,
    signature: SIGNER_KEY.sign(bytes, HEAD_NAMESPACE),
  }
  return {
    bytes: encodeBase64(bytes),
    signatures: [signature],
  }
}

function expectHttpError(fn: () => unknown, status: number, messageMatch?: string | RegExp): HttpError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError)
    const httpErr = error as HttpError
    expect(httpErr.status).toBe(status)
    if (typeof messageMatch === 'string') {
      expect(httpErr.message).toBe(messageMatch)
    } else if (messageMatch instanceof RegExp) {
      expect(httpErr.message).toMatch(messageMatch)
    }
    return httpErr
  }
  throw new Error(`Expected HttpError(${status}) to be thrown.`)
}

describe('ScopeRepo', () => {
  it('stores per-root files under dataDir/meta/scope/<folderName(rootChain)>.json and participates in node backups', () => {
    const dataDir = makeTempDir()
    const backupDir = makeTempDir('xp-node-scope-backup-')
    const repo = new ScopeRepo(dataDir)

    expect(repo.dir).toBe(join(dataDir, 'meta', 'scope'))
    expect(repo.readRootStore(ROOT_A.chain)).toEqual({
      v: 1,
      rootChain: ROOT_A.chain,
      rootRecords: [],
      scopeRecords: {},
      delegateRecords: {},
      heads: [],
    })
    // Reading an absent root does not create a file.
    expect(readdirSync(repo.dir)).toEqual([])

    const rec = makeOpaqueRecordB64('root-rot-1')
    const head = makeWireHead(1)
    repo.addRootRecord(ROOT_A.chain, rec)
    repo.replaceHeads(ROOT_A.chain, [head])

    const expectedFile = `${folderName(ROOT_A.chain)}.json`
    expect(readdirSync(repo.dir)).toEqual([expectedFile])

    // Fresh instance reads the persisted atomic store cleanly.
    const reloaded = new ScopeRepo(dataDir).readRootStore(ROOT_A.chain)
    expect(reloaded.v).toBe(1)
    expect(reloaded.rootChain).toBe(ROOT_A.chain)
    expect(reloaded.rootRecords).toEqual([rec])
    expect(reloaded.heads).toEqual([head])

    // Node backup snapshots & SHA-256 verifies meta/scope automatically.
    const manifest = createNodeBackup(dataDir, backupDir)
    expect(manifest.files.map((f) => f.path)).toContain(`meta/scope/${expectedFile}`)
    expect(verifyNodeBackup(backupDir).ok).toBe(true)
  })

  it('produces exact deterministic bucket keys for scopeRecords and delegateRecords', () => {
    expect(scopeBucketKey('xpscapes', 'root', ROOT_A.chain, 2, 'software:xpscapes-cli', 'main')).toBe(
      JSON.stringify(['xpscapes', 'root', ROOT_A.chain, 2, 'software:xpscapes-cli', 'main']),
    )
    expect(delegateBucketKey('software:xpscapes-cli', 'main', policy('del-1'))).toBe(
      JSON.stringify(['software:xpscapes-cli', 'main', policy('del-1')]),
    )
  })

  it('enforces the 64-record limit and idempotent deduplication on rootRecords', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)

    const records = Array.from({ length: SCOPE_LIMITS.records }, (_, i) => makeOpaqueRecordB64(`root-${i}`))
    for (let i = 0; i < records.length; i++) {
      const res = repo.addRootRecord(ROOT_A.chain, records[i]!)
      expect(res.added).toBe(true)
      expect(res.records).toHaveLength(i + 1)
    }

    // Re-adding an already stored record when full is idempotent and does not throw.
    const dup = repo.addRootRecord(ROOT_A.chain, records[0]!)
    expect(dup.added).toBe(false)
    expect(dup.records).toEqual(records)

    // 65th distinct record fails with 422 and does not modify disk.
    const extra = makeOpaqueRecordB64('root-overflow')
    expectHttpError(() => repo.addRootRecord(ROOT_A.chain, extra), 422)
    expect(repo.readRootStore(ROOT_A.chain).rootRecords).toEqual(records)
  })

  it('isolates scopeRecords buckets by (rootProject, rootBranch, rootChain, rootVersion, project, branch) and enforces 64 per bucket', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)

    const keyV1 = {
      rootProject: ROOT_A.project,
      rootBranch: ROOT_A.branch,
      rootChain: ROOT_A.chain,
      rootVersion: 1,
      project: 'software:xpscapes-cli',
      branch: 'main',
    }
    const keyV2 = { ...keyV1, rootVersion: 2 }
    const keyOtherScope = { ...keyV1, project: 'registry:xpscapes' }
    const keyOtherBranch = { ...keyV1, branch: 'beta' }

    const v1Records: string[] = []
    for (let i = 0; i < SCOPE_LIMITS.records; i++) {
      const rec = i % 2 === 0 ? makeGrantB64(i) : makeRevokeB64(i)
      v1Records.push(rec)
      const res = repo.addScopeRecord(keyV1, rec)
      expect(res.added).toBe(true)
      expect(res.records).toHaveLength(i + 1)
    }

    // Idempotent duplicate at 64 succeeds without error.
    expect(repo.addScopeRecord(keyV1, v1Records[10]!).added).toBe(false)

    // 65th record in the same bucket fails with 422.
    expectHttpError(() => repo.addScopeRecord(keyV1, makeGrantB64(999)), 422)

    // Distinct buckets (rootVersion 2, another project, another branch) remain completely independent.
    const v2Rec = makeGrantB64(0, { rootVersion: 2 })
    const regRec = makeGrantB64(0, { project: 'registry:xpscapes' })
    const betaRec = makeGrantB64(0, { branch: 'beta' })
    expect(repo.addScopeRecord(keyV2, v2Rec)).toEqual({ added: true, records: [v2Rec] })
    expect(repo.addScopeRecord(keyOtherScope, regRec)).toEqual({ added: true, records: [regRec] })
    expect(repo.addScopeRecord(keyOtherBranch, betaRec)).toEqual({ added: true, records: [betaRec] })

    const store = repo.readRootStore(ROOT_A.chain)
    expect(
      store.scopeRecords[
        scopeBucketKey(
          keyV1.rootProject,
          keyV1.rootBranch,
          keyV1.rootChain,
          keyV1.rootVersion,
          keyV1.project,
          keyV1.branch,
        )
      ],
    ).toEqual(v1Records)
    expect(
      store.scopeRecords[
        scopeBucketKey(
          keyV2.rootProject,
          keyV2.rootBranch,
          keyV2.rootChain,
          keyV2.rootVersion,
          keyV2.project,
          keyV2.branch,
        )
      ],
    ).toEqual([v2Rec])
  })

  it('isolates delegateRecords buckets by (project, branch, delegateChain) and enforces 64 per delegate chain', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)

    const delKeyA = { project: 'software:xpscapes-cli', branch: 'main', delegateChain: policy('delegate-a') }
    const delKeyB = { project: 'software:xpscapes-cli', branch: 'main', delegateChain: policy('delegate-b') }
    const delKeyOtherScope = { project: 'registry:xpscapes', branch: 'main', delegateChain: policy('delegate-a') }

    const recordsA = Array.from({ length: SCOPE_LIMITS.records }, (_, i) => makeOpaqueRecordB64(`del-a-${i}`))
    for (const rec of recordsA) {
      expect(repo.addDelegateRecord(ROOT_A.chain, delKeyA, rec).added).toBe(true)
    }

    // Idempotent duplicate at 64.
    expect(repo.addDelegateRecord(ROOT_A.chain, delKeyA, recordsA[0]!).added).toBe(false)

    // 65th distinct record fails with 422.
    expectHttpError(() => repo.addDelegateRecord(ROOT_A.chain, delKeyA, makeOpaqueRecordB64('del-a-overflow')), 422)

    // Other delegate chain and other scope are unaffected.
    const recB = makeOpaqueRecordB64('del-b-0')
    const recOther = makeOpaqueRecordB64('del-other-0')
    expect(repo.addDelegateRecord(ROOT_A.chain, delKeyB, recB)).toEqual({ added: true, records: [recB] })
    expect(repo.addDelegateRecord(ROOT_A.chain, delKeyOtherScope, recOther)).toEqual({
      added: true,
      records: [recOther],
    })
  })

  it('enforces 16-head limit, exact caller-supplied keepHeads order, and decodeHead validation in replaceHeads', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)

    // Create 16 heads in deliberately non-sorted caller order.
    const orderedHeads = Array.from({ length: SCOPE_LIMITS.headsPerRoot }, (_, i) => makeWireHead(15 - i))
    const saved = repo.replaceHeads(ROOT_A.chain, orderedHeads)
    expect(saved).toEqual(orderedHeads)
    expect(new ScopeRepo(dataDir).readRootStore(ROOT_A.chain).heads).toEqual(orderedHeads)

    // 17th head fails with 422 and leaves existing 16 heads intact.
    expectHttpError(() => repo.replaceHeads(ROOT_A.chain, [...orderedHeads, makeWireHead(16)]), 422)
    expect(repo.readRootStore(ROOT_A.chain).heads).toEqual(orderedHeads)

    // Invalid head (bad record bytes failing decodeHead) fails with 400 and leaves existing heads intact.
    const badBytesHead: WireHeadFile = {
      bytes: encodeBase64(new Uint8Array([0xff, 0x00])),
      signatures: orderedHeads[0]!.signatures,
    }
    expectHttpError(() => repo.replaceHeads(ROOT_A.chain, [badBytesHead]), 400)
    expect(repo.readRootStore(ROOT_A.chain).heads).toEqual(orderedHeads)

    // Valid head belonging to a different root chain fails with 400.
    const otherRootHead = makeWireHead(0, { root: ROOT_B })
    expectHttpError(() => repo.replaceHeads(ROOT_A.chain, [otherRootHead]), 400)
    expect(repo.readRootStore(ROOT_A.chain).heads).toEqual(orderedHeads)

    // Extra property on head object fails with 400.
    const extraKeyHead = { ...orderedHeads[0]!, extra: true } as unknown as WireHeadFile
    expectHttpError(() => repo.replaceHeads(ROOT_A.chain, [extraKeyHead]), 400)

    // Replacing with [] clears heads while preserving records.
    const rec = makeOpaqueRecordB64('keep-me')
    repo.addRootRecord(ROOT_A.chain, rec)
    expect(repo.replaceHeads(ROOT_A.chain, [])).toEqual([])
    expect(repo.readRootStore(ROOT_A.chain).rootRecords).toEqual([rec])
    expect(repo.readRootStore(ROOT_A.chain).heads).toEqual([])
  })

  it('aggregates evidence for one scope across root versions and delegate chains without leaking other scopes', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)

    const rootRec = makeOpaqueRecordB64('root-r1')
    repo.addRootRecord(ROOT_A.chain, rootRec)

    // Insert rootVersion 3 before rootVersion 1 to verify deterministic sorting by rootVersion.
    const grantV3 = makeGrantB64(3, { rootVersion: 3, project: 'software:xpscapes-cli', branch: 'main' })
    const grantV1 = makeGrantB64(1, { rootVersion: 1, project: 'software:xpscapes-cli', branch: 'main' })
    const otherProjectGrant = makeGrantB64(2, { rootVersion: 1, project: 'registry:xpscapes', branch: 'main' })
    const otherBranchGrant = makeGrantB64(4, { rootVersion: 1, project: 'software:xpscapes-cli', branch: 'beta' })

    repo.addScopeRecord(
      {
        rootProject: ROOT_A.project,
        rootBranch: ROOT_A.branch,
        rootChain: ROOT_A.chain,
        rootVersion: 3,
        project: 'software:xpscapes-cli',
        branch: 'main',
      },
      grantV3,
    )
    repo.addScopeRecord(
      {
        rootProject: ROOT_A.project,
        rootBranch: ROOT_A.branch,
        rootChain: ROOT_A.chain,
        rootVersion: 1,
        project: 'software:xpscapes-cli',
        branch: 'main',
      },
      grantV1,
    )
    repo.addScopeRecord(
      {
        rootProject: ROOT_A.project,
        rootBranch: ROOT_A.branch,
        rootChain: ROOT_A.chain,
        rootVersion: 1,
        project: 'registry:xpscapes',
        branch: 'main',
      },
      otherProjectGrant,
    )
    repo.addScopeRecord(
      {
        rootProject: ROOT_A.project,
        rootBranch: ROOT_A.branch,
        rootChain: ROOT_A.chain,
        rootVersion: 1,
        project: 'software:xpscapes-cli',
        branch: 'beta',
      },
      otherBranchGrant,
    )

    const [chainLow, chainHigh] = [policy('del-1'), policy('del-2')].toSorted()
    const delRecHigh = makeOpaqueRecordB64('del-high')
    const delRecLow = makeOpaqueRecordB64('del-low')
    const delRecOther = makeOpaqueRecordB64('del-other-scope')

    repo.addDelegateRecord(
      ROOT_A.chain,
      { project: 'software:xpscapes-cli', branch: 'main', delegateChain: chainHigh! },
      delRecHigh,
    )
    repo.addDelegateRecord(
      ROOT_A.chain,
      { project: 'software:xpscapes-cli', branch: 'main', delegateChain: chainLow! },
      delRecLow,
    )
    repo.addDelegateRecord(
      ROOT_A.chain,
      { project: 'registry:xpscapes', branch: 'main', delegateChain: chainLow! },
      delRecOther,
    )

    // Another root chain store must stay completely isolated.
    repo.addRootRecord(ROOT_B.chain, makeOpaqueRecordB64('root-b-only'))

    const head1 = makeWireHead(1)
    const head2 = makeWireHead(2)
    repo.replaceHeads(ROOT_A.chain, [head2, head1])

    const listing = repo.listAllRecordsForScope(ROOT_A.chain, 'software:xpscapes-cli', 'main')
    expect(listing).toEqual({
      rootRecords: [rootRec],
      scopeRecords: [grantV1, grantV3],
      delegateRecords: [delRecLow, delRecHigh],
      heads: [head2, head1],
    })
  })

  it('rejects non-canonical base64, oversized records, and invalid bucket keys on write', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)

    expectHttpError(() => repo.addRootRecord('not-a-policy', 'AA=='), 400)
    expectHttpError(() => repo.addRootRecord(ROOT_A.chain, ''), 400)
    expectHttpError(() => repo.addRootRecord(ROOT_A.chain, 'AA==\n'), 400)
    expectHttpError(() => repo.addRootRecord(ROOT_A.chain, 'AB=='), 400) // non-zero padding bits
    expectHttpError(() => repo.addRootRecord(ROOT_A.chain, '===='), 400)
    expectHttpError(
      () => repo.addRootRecord(ROOT_A.chain, encodeBase64(new Uint8Array(SCOPE_LIMITS.recordBytes + 1))),
      413,
    )

    // Exactly 65,536 bytes passes.
    const exactMax = encodeBase64(new Uint8Array(SCOPE_LIMITS.recordBytes))
    expect(repo.addRootRecord(ROOT_A.chain, exactMax).added).toBe(true)

    // Invalid scope key checks.
    expectHttpError(
      () =>
        repo.addScopeRecord(
          {
            rootProject: 'software:bad-root',
            rootBranch: 'root',
            rootChain: ROOT_A.chain,
            rootVersion: 1,
            project: 'software:cli',
            branch: 'main',
          },
          'AA==',
        ),
      400,
    )
    expectHttpError(
      () =>
        repo.addScopeRecord(
          {
            rootProject: 'xpscapes',
            rootBranch: 'root',
            rootChain: ROOT_A.chain,
            rootVersion: 1,
            project: 'plain-project',
            branch: 'main',
          },
          'AA==',
        ),
      400,
    )
    expectHttpError(
      () =>
        repo.addScopeRecord(
          {
            rootProject: 'xpscapes',
            rootBranch: 'root',
            rootChain: ROOT_A.chain,
            rootVersion: 0,
            project: 'software:cli',
            branch: 'main',
          },
          'AA==',
        ),
      400,
    )
  })

  it('detects on-disk corruption and symlinks with HttpError(500) without leaking disk paths', () => {
    const dataDir = makeTempDir()
    const repo = new ScopeRepo(dataDir)
    const storePath = join(repo.dir, `${folderName(ROOT_A.chain)}.json`)

    const validBase = () => ({
      v: 1,
      rootChain: ROOT_A.chain,
      rootRecords: [] as string[],
      scopeRecords: {} as Record<string, string[]>,
      delegateRecords: {} as Record<string, string[]>,
      heads: [] as WireHeadFile[],
    })

    const cases: { name: string; content: string }[] = [
      { name: 'invalid JSON', content: '{not-json' },
      { name: 'wrong schema version', content: JSON.stringify({ ...validBase(), v: 2 }) },
      { name: 'mismatched rootChain', content: JSON.stringify({ ...validBase(), rootChain: ROOT_B.chain }) },
      { name: 'extra top-level key', content: JSON.stringify({ ...validBase(), extra: true }) },
      {
        name: 'missing top-level key',
        content: JSON.stringify({ v: 1, rootChain: ROOT_A.chain, rootRecords: [], scopeRecords: {}, heads: [] }),
      },
      {
        name: 'non-canonical base64 in rootRecords',
        content: JSON.stringify({ ...validBase(), rootRecords: ['AB=='] }),
      },
      {
        name: 'duplicate entry in rootRecords',
        content: JSON.stringify({ ...validBase(), rootRecords: ['AA==', 'AA=='] }),
      },
      {
        name: 'over-limit rootRecords (65)',
        content: JSON.stringify({
          ...validBase(),
          rootRecords: Array.from({ length: 65 }, (_, i) => makeOpaqueRecordB64(`c-${i}`)),
        }),
      },
      {
        name: 'scope bucket naming different rootChain',
        content: JSON.stringify({
          ...validBase(),
          scopeRecords: {
            [scopeBucketKey('xpscapes', 'root', ROOT_B.chain, 1, 'software:cli', 'main')]: ['AA=='],
          },
        }),
      },
      {
        name: 'malformed delegate bucket key',
        content: JSON.stringify({
          ...validBase(),
          delegateRecords: { 'not-a-bucket-key': ['AA=='] },
        }),
      },
      {
        name: 'over-limit heads (17)',
        content: JSON.stringify({
          ...validBase(),
          heads: Array.from({ length: 17 }, (_, i) => makeWireHead(i)),
        }),
      },
      {
        name: 'corrupt head failing decodeHead',
        content: JSON.stringify({
          ...validBase(),
          heads: [{ bytes: encodeBase64(new Uint8Array([0xff])), signatures: makeWireHead(0).signatures }],
        }),
      },
      {
        name: 'head for another root chain',
        content: JSON.stringify({
          ...validBase(),
          heads: [makeWireHead(0, { root: ROOT_B })],
        }),
      },
    ]

    for (const testCase of cases) {
      writeFileSync(storePath, testCase.content, 'utf8')
      const err = expectHttpError(() => repo.readRootStore(ROOT_A.chain), 500, CORRUPT_MESSAGE)
      expect(err.message, testCase.name).not.toContain(dataDir)
      expect(err.message, testCase.name).not.toContain(storePath)
    }

    // Symlink to another valid file is refused.
    const decoyPath = join(dataDir, 'decoy.json')
    writeFileSync(decoyPath, JSON.stringify(validBase()), 'utf8')
    rmSync(storePath, { force: true })
    symlinkSync(decoyPath, storePath)
    expectHttpError(() => repo.readRootStore(ROOT_A.chain), 500, CORRUPT_MESSAGE)

    // Dangling symlink is refused.
    unlinkSync(storePath)
    symlinkSync(join(dataDir, 'missing.json'), storePath)
    expectHttpError(() => repo.readRootStore(ROOT_A.chain), 500, CORRUPT_MESSAGE)

    // Directory at store path is refused.
    unlinkSync(storePath)
    mkdirSync(storePath)
    expectHttpError(() => repo.readRootStore(ROOT_A.chain), 500, CORRUPT_MESSAGE)

    // No temp files left behind after valid write.
    rmSync(storePath, { recursive: true, force: true })
    repo.addRootRecord(ROOT_A.chain, makeOpaqueRecordB64('clean'))
    const rawOnDisk = JSON.parse(readFileSync(storePath, 'utf8')) as { v: number }
    expect(rawOnDisk.v).toBe(1)
    expect(readdirSync(repo.dir).filter((name) => name.includes('.tmp.'))).toEqual([])
  })
})
