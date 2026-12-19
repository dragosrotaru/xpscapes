import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareUtf8 } from '@xpscapes/protocol/canonical'
import { policyId, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { MAX_RELEASE_BYTES, MAX_RELEASE_SIGNATURES, type ReleaseSignature } from '@xpscapes/protocol/release'
import {
  encodeHead,
  folderName,
  HEAD_FORM,
  HEAD_NAMESPACE,
  HEAD_SCOPES,
  ROOT_FILE_FORM,
  ROOT_FILE_LOGS,
  ROOT_HEAD_SIGNERS,
  SCOPE_LIMITS,
  SCOPE_ROLE,
  type RootBootstrap,
  type RootRef,
  type ScopeHead,
} from '@xpscapes/protocol/scope'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { MAX_PROOF, MAX_TRUST_CHANGES } from '@xpscapes/scape-core/proof'
import { afterEach, describe, expect, it } from 'vitest'
import { VaultHttpError } from './lib/security.ts'
import { encodeB64 } from './lib/store.ts'
import { CheckpointsRepo } from './modules/scapes/_repo/checkpoints-repo.ts'
import {
  BAD_FILE_FIELDS_MESSAGE,
  ROOT_MISMATCH_MESSAGE,
  ScopeFilesRepo,
  type StoredRegistryArtifact,
  type WireHeadFile,
} from './modules/scapes/_repo/scope-files-repo.ts'

const tempDirs: string[] = []
function makeTempHome(prefix = 'xp-vault-scope-files-'): string {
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

const SIGNER_ID = person('vault-head-signer')
const SIGNER_KEY = testKey('ed25519', 'vault-scope-files-head-signer')

async function makeSeededPerson(seed: string) {
  const device = testKey('ed25519', `vault scope files dev ${seed}`)
  const next = testKey('sk-ed25519', `vault scope files next ${seed}`)
  const entry0 = await inception([device], [next])
  const id = await recordId('keylog1', entry0.bytes)
  return {
    id,
    wireEntry: {
      bytes: encodeB64(entry0.bytes),
      signatures: entry0.signatures.toSorted(compareUtf8),
    },
  }
}

async function makeBootstrap(options: {
  seed: string
  project?: string
  branch?: string
}): Promise<{ bootstrap: RootBootstrap; chain: string; bytes: Uint8Array }> {
  const owner = await makeSeededPerson(`${options.seed}-owner`)
  const headSigner = await makeSeededPerson(`${options.seed}-head`)
  const first: PolicyContent = {
    owners: [owner.id],
    threshold: 1,
    headSigners: { owners: [headSigner.id], threshold: 1 },
  }
  const chain = await policyId(first)
  const logs = [owner, headSigner]
    .toSorted((a, b) => compareUtf8(a.id, b.id))
    .map((p) => ({ bytes: p.wireEntry.bytes, signatures: [...p.wireEntry.signatures] }))
  const bootstrap: RootBootstrap = {
    v: 1,
    project: options.project ?? 'xpscapes',
    branch: options.branch ?? 'root',
    first,
    logs,
  }
  return { bootstrap, chain, bytes: encodeRecord(bootstrap as never) }
}

function makeWireHead(index: number, root?: RootRef): WireHeadFile {
  const head: ScopeHead = {
    v: 1,
    kind: 'scope-head',
    root: root ?? { project: 'xpscapes', branch: 'root', chain: policy('root-chain') },
    rootTop: index === 0 ? null : stmt(`vault-root-top-${index}`),
    scopes: [
      {
        project: 'registry:xpscapes',
        branch: 'main',
        tip: stmt(`vault-tip-${index}`),
        delegateTop: null,
      },
    ],
    expires: `2027-02-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
    signers: [SIGNER_ID],
  }
  const bytes = encodeHead(head)
  const sig: ReleaseSignature = {
    person: SIGNER_ID,
    key: SIGNER_KEY.publicKey,
    signature: SIGNER_KEY.sign(bytes, HEAD_NAMESPACE),
  }
  return { bytes: encodeB64(bytes), signatures: [sig] }
}

function makeRegistryArtifact(payloadBytes = new Uint8Array([1, 2, 3, 4])): StoredRegistryArtifact {
  const releaseRecord = encodeRecord({ v: 1, kind: 'release', seq: 1 })
  return {
    v: 1,
    releaseBytesBase64: encodeB64(payloadBytes),
    proof: {
      bytes: encodeB64(releaseRecord),
      signatures: [
        {
          person: SIGNER_ID,
          key: SIGNER_KEY.publicKey,
          signature: SIGNER_KEY.sign(releaseRecord, 'xpscapes-release@1'),
        },
      ],
    },
  }
}

function expectVaultError(fn: () => unknown, status: number, messageMatch?: string | RegExp): VaultHttpError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(VaultHttpError)
    const err = error as VaultHttpError
    expect(err.status).toBe(status)
    if (typeof messageMatch === 'string') {
      expect(err.message).toBe(messageMatch)
    } else if (messageMatch instanceof RegExp) {
      expect(err.message).toMatch(messageMatch)
    }
    return err
  }
  throw new Error(`Expected VaultHttpError(${status}) to be thrown.`)
}

async function expectVaultErrorAsync(
  fn: () => Promise<unknown>,
  status: number,
  messageMatch?: string | RegExp,
): Promise<VaultHttpError> {
  try {
    await fn()
  } catch (error) {
    expect(error).toBeInstanceOf(VaultHttpError)
    const err = error as VaultHttpError
    expect(err.status).toBe(status)
    if (typeof messageMatch === 'string') {
      expect(err.message).toBe(messageMatch)
    } else if (messageMatch instanceof RegExp) {
      expect(err.message).toMatch(messageMatch)
    }
    return err
  }
  throw new Error(`Expected async VaultHttpError(${status}) to be thrown.`)
}

describe('ScopeFilesRepo', () => {
  it('uses shared releases/<folderName(project)>/<folderName(branch)>/ layout and atomic prepare thunks', async () => {
    const home = makeTempHome()
    const checkpoints = new CheckpointsRepo(home)
    const project = 'registry:xpscapes'
    const branch = 'main'
    const repo = new ScopeFilesRepo(checkpoints, project, branch)
    const branchDir = join(checkpoints.dir, folderName(project), folderName(branch))

    expect(await repo.readAll()).toEqual({
      checkpoint: null,
      root: null,
      records: [],
      heads: [],
      registryArtifact: null,
    })
    expect(existsSync(branchDir)).toBe(false)

    const { bootstrap, chain, bytes } = await makeBootstrap({ seed: 'layout' })
    const records = [encodeB64(Buffer.from('rec-1')), encodeB64(Buffer.from('rec-2'))]
    const heads = [makeWireHead(1, { project: bootstrap.project, branch: bootstrap.branch, chain })]
    const artifact = makeRegistryArtifact()

    // Prepare all four files first: zero bytes written before thunks execute!
    const commitRoot = await repo.prepareRoot(bootstrap)
    const commitRecords = repo.prepareRecords(records)
    const commitHeads = repo.prepareHeads(heads)
    const commitArtifact = repo.prepareRegistryArtifact(artifact)
    expect(existsSync(branchDir)).toBe(false)

    commitRoot()
    commitRecords()
    commitHeads()
    commitArtifact()

    // Verify private 0600 file permissions and 0700 folder permissions, and no leftover temp files.
    expect(lstatSync(branchDir).mode & 0o777).toBe(0o700)
    const files = readdirSync(branchDir).toSorted()
    expect(files).toEqual(['heads.json', 'records.json', 'registry-artifact.json', 'root.json'])
    for (const file of files) {
      expect(lstatSync(join(branchDir, file)).mode & 0o777).toBe(0o600)
    }

    checkpoints.save(project, branch, {
      project,
      branch,
      policy: policy('delegate-policy'),
      id: stmt('rel-1'),
      sequence: 1,
      rotation: null,
      segment: stmt('grant-1'),
      manifest: `sha256:${sha('manifest-1')}`,
      updatedAt: '2027-01-01T00:00:00.000Z',
    })

    const all = await repo.readAll()
    expect(all.checkpoint?.segment).toBe(stmt('grant-1'))
    expect(all.root?.bytes).toEqual(bytes)
    expect(all.root?.loaded.pin.first.id).toBe(chain)
    expect(all.records).toEqual(records)
    expect(all.heads).toEqual(heads)
    expect(all.registryArtifact).toEqual(artifact)
  })

  it('verifies root.json via encodeRecord + loadBootstrap and enforces exact T1 root-mismatch text', async () => {
    const home = makeTempHome()
    const checkpoints = new CheckpointsRepo(home)
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const repo = new ScopeFilesRepo(checkpoints, project, branch)

    const rootA = await makeBootstrap({ seed: 'root-a', project: 'xpscapes', branch: 'root' })
    const rootB = await makeBootstrap({ seed: 'root-b', project: 'xpscapes', branch: 'root' })
    const rootOtherPlace = await makeBootstrap({ seed: 'root-c', project: 'other-org', branch: 'prod' })

    const commitA = await repo.prepareRoot(rootA.bootstrap)
    commitA()

    // Same root (even when formatted as compact JSON on disk) succeeds idempotently.
    const rootPath = join(checkpoints.dir, folderName(project), folderName(branch), 'root.json')
    writeFileSync(rootPath, JSON.stringify(rootA.bootstrap) + '\n', 'utf8')
    const commitAgain = await repo.prepareRoot(rootA.bootstrap)
    commitAgain()
    expect((await repo.readRoot())?.bytes).toEqual(rootA.bytes)

    // Different root chain throws exact T1 refusal naming the existing pinned root!
    const expectedT1 = `This place already has a checkpoint under the root xpscapes root ${rootA.chain}. Remove its folder to start again.`
    expect(ROOT_MISMATCH_MESSAGE('xpscapes', 'root', rootA.chain)).toBe(expectedT1)
    await expectVaultErrorAsync(() => repo.prepareRoot(rootB.bootstrap), 409, expectedT1)
    await expectVaultErrorAsync(() => repo.prepareRoot(rootOtherPlace.bootstrap), 409, expectedT1)

    // Existing root.json remains untouched after refusal.
    expect((await repo.readRoot())?.loaded.pin.first.id).toBe(rootA.chain)

    // Protocol validation errors on invalid RootBootstrap propagate exact protocol refusal messages.
    await expectVaultErrorAsync(() => repo.prepareRoot({ ...rootA.bootstrap, extra: 1 } as never), 409, ROOT_FILE_FORM)
    await expectVaultErrorAsync(
      () => repo.prepareRoot({ ...rootA.bootstrap, project: 'software:bad' }),
      409,
      SCOPE_ROLE,
    )
    await expectVaultErrorAsync(
      () =>
        repo.prepareRoot({
          ...rootA.bootstrap,
          first: { owners: rootA.bootstrap.first.owners, threshold: 1 },
        }),
      409,
      ROOT_HEAD_SIGNERS,
    )
    await expectVaultErrorAsync(() => repo.prepareRoot({ ...rootA.bootstrap, logs: [] }), 409, ROOT_FILE_LOGS)

    // Corrupted root.json on disk is refused on readRoot() and never silently overwritten by prepareRoot().
    writeFileSync(rootPath, JSON.stringify({ ...rootA.bootstrap, logs: [] }), 'utf8')
    await expectVaultErrorAsync(() => repo.readRoot(), 409, ROOT_FILE_LOGS)
    await expectVaultErrorAsync(() => repo.prepareRoot(rootA.bootstrap), 409, ROOT_FILE_LOGS)
  })

  it('enforces exact T2 unknown/missing-field text, 192-record limit, canonical base64, and 2 MiB limit on records.json', () => {
    const home = makeTempHome()
    const checkpoints = new CheckpointsRepo(home)
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const repo = new ScopeFilesRepo(checkpoints, project, branch)
    const branchDir = join(checkpoints.dir, folderName(project), folderName(branch))
    const recordsPath = join(branchDir, 'records.json')

    const expectedT2 = 'The file records.json has a field that this program does not know, or lacks one.'
    expect(BAD_FILE_FIELDS_MESSAGE('records.json')).toBe(expectedT2)

    // Exactly 192 (MAX_TRUST_CHANGES) canonical base64 records succeed.
    const maxRecords = Array.from({ length: MAX_TRUST_CHANGES }, (_, i) => encodeB64(Buffer.from(`record-${i}`)))
    expect(maxRecords).toHaveLength(192)
    repo.prepareRecords(maxRecords)()
    expect(repo.readRecords()).toEqual(maxRecords)

    // 193 records fail on prepareRecords and on readRecords.
    const tooMany = [...maxRecords, encodeB64(Buffer.from('record-192'))]
    expectVaultError(() => repo.prepareRecords(tooMany), 409)
    expect(repo.readRecords()).toEqual(maxRecords) // disk unchanged
    writeFileSync(recordsPath, JSON.stringify({ records: tooMany }) + '\n', 'utf8')
    expectVaultError(() => repo.readRecords(), 409)

    // Unknown or missing top-level fields on disk throw exact T2 text.
    for (const badDoc of [{ records: [], extra: 1 }, {}, { changes: [] }, []]) {
      writeFileSync(recordsPath, JSON.stringify(badDoc) + '\n', 'utf8')
      expectVaultError(() => repo.readRecords(), 409, expectedT2)
    }

    // Non-canonical base64 entries rejected on both prepareRecords and readRecords.
    for (const badItem of ['', 'AA==\n', ' AB==', 'AB==', '====', 'AA=', 'not!base64']) {
      expectVaultError(() => repo.prepareRecords([badItem]), 409)
      writeFileSync(recordsPath, JSON.stringify({ records: [badItem] }) + '\n', 'utf8')
      expectVaultError(() => repo.readRecords(), 409)
    }

    // Per-record > 65,536 decoded bytes rejected.
    const overRecord = encodeB64(new Uint8Array(SCOPE_LIMITS.recordBytes + 1))
    expectVaultError(() => repo.prepareRecords([overRecord]), 409)

    // 2 MiB (MAX_PROOF) total file limit on prepareRecords: 30 * 65,536 bytes -> ~2.62 MiB JSON.
    const maxSingle = encodeB64(new Uint8Array(SCOPE_LIMITS.recordBytes))
    const over2MiB = Array.from({ length: 30 }, () => maxSingle)
    expectVaultError(() => repo.prepareRecords(over2MiB), 409)

    // Exact 2 MiB boundary on disk: MAX_PROOF passes, MAX_PROOF + 1 fails.
    const prefix = '{"records":["'
    const suffix = '"]}'
    const validPadBase64 = encodeB64(new Uint8Array(30))
    const body = `${prefix}${validPadBase64}${suffix}`
    const exact2MiB = body + ' '.repeat(MAX_PROOF - Buffer.byteLength(body, 'utf8'))
    expect(Buffer.byteLength(exact2MiB, 'utf8')).toBe(MAX_PROOF)
    writeFileSync(recordsPath, exact2MiB, 'utf8')
    expect(repo.readRecords()).toEqual([validPadBase64])

    writeFileSync(recordsPath, exact2MiB + ' ', 'utf8')
    expectVaultError(() => repo.readRecords(), 409)
  })

  it('enforces exact T2 unknown/missing-field text, 16-head limit, decodeHead validation, and 2 MiB limit on heads.json', () => {
    const home = makeTempHome()
    const checkpoints = new CheckpointsRepo(home)
    const project = 'registry:xpscapes'
    const branch = 'main'
    const repo = new ScopeFilesRepo(checkpoints, project, branch)
    const branchDir = join(checkpoints.dir, folderName(project), folderName(branch))
    const headsPath = join(branchDir, 'heads.json')

    const expectedT2 = 'The file heads.json has a field that this program does not know, or lacks one.'
    expect(BAD_FILE_FIELDS_MESSAGE('heads.json')).toBe(expectedT2)

    // Exactly 16 heads succeed and preserve order.
    const heads16 = Array.from({ length: SCOPE_LIMITS.headsPerRoot }, (_, i) => makeWireHead(15 - i))
    expect(heads16).toHaveLength(16)
    repo.prepareHeads(heads16)()
    expect(repo.readHeads()).toEqual(heads16)

    // 17 heads fail on prepareHeads and on readHeads.
    const heads17 = [...heads16, makeWireHead(16)]
    expectVaultError(() => repo.prepareHeads(heads17), 409)
    expect(repo.readHeads()).toEqual(heads16)
    writeFileSync(headsPath, JSON.stringify({ heads: heads17 }) + '\n', 'utf8')
    expectVaultError(() => repo.readHeads(), 409)

    // Unknown or missing top-level fields throw exact T2 text.
    for (const badDoc of [{ heads: [], extra: true }, {}, { rootHeads: [] }, []]) {
      writeFileSync(headsPath, JSON.stringify(badDoc) + '\n', 'utf8')
      expectVaultError(() => repo.readHeads(), 409, expectedT2)
    }

    // Entry with extra key is refused.
    const extraEntryKey = { ...heads16[0]!, extra: 1 } as unknown as WireHeadFile
    expectVaultError(() => repo.prepareHeads([extraEntryKey]), 409)
    writeFileSync(headsPath, JSON.stringify({ heads: [extraEntryKey] }) + '\n', 'utf8')
    expectVaultError(() => repo.readHeads(), 409)

    // Bad head record bytes fail decodeHead with HEAD_FORM.
    const badFormHead: WireHeadFile = { bytes: encodeB64(new Uint8Array([0xff])), signatures: heads16[0]!.signatures }
    expectVaultError(() => repo.prepareHeads([badFormHead]), 409, HEAD_FORM)
    writeFileSync(headsPath, JSON.stringify({ heads: [badFormHead] }) + '\n', 'utf8')
    expectVaultError(() => repo.readHeads(), 409, HEAD_FORM)

    // Head with empty scopes fails decodeHead with HEAD_SCOPES.
    const emptyScopesHeadBytes = encodeRecord({
      v: 1,
      kind: 'scope-head',
      root: { project: 'xpscapes', branch: 'root', chain: policy('root-chain') },
      rootTop: null,
      scopes: [],
      expires: '2027-02-01T00:00:00Z',
      signers: [SIGNER_ID],
    })
    const emptyScopesHead: WireHeadFile = {
      bytes: encodeB64(emptyScopesHeadBytes),
      signatures: heads16[0]!.signatures,
    }
    expectVaultError(() => repo.prepareHeads([emptyScopesHead]), 409, HEAD_SCOPES)

    // Oversized heads.json (> 2 MiB) refused on readHeads.
    const smallValid = JSON.stringify({ heads: [heads16[0]!] })
    writeFileSync(headsPath, smallValid + ' '.repeat(MAX_PROOF - Buffer.byteLength(smallValid, 'utf8') + 1), 'utf8')
    expectVaultError(() => repo.readHeads(), 409)
  })

  it('round-trips and strictly validates registry-artifact.json within 2 MiB', () => {
    const home = makeTempHome()
    const checkpoints = new CheckpointsRepo(home)
    const project = 'registry:xpscapes'
    const branch = 'main'
    const repo = new ScopeFilesRepo(checkpoints, project, branch)
    const artifactPath = join(checkpoints.dir, folderName(project), folderName(branch), 'registry-artifact.json')

    const artifact = makeRegistryArtifact(new Uint8Array([10, 20, 30, 40, 50]))
    const commit = repo.prepareRegistryArtifact(artifact)
    expect(repo.readRegistryArtifact()).toBeNull()
    commit()
    expect(repo.readRegistryArtifact()).toEqual(artifact)

    // Extra or missing top-level keys throw exact BAD_FILE_FIELDS_MESSAGE('registry-artifact.json').
    const expectedT2 = BAD_FILE_FIELDS_MESSAGE('registry-artifact.json')
    expectVaultError(() => repo.prepareRegistryArtifact({ ...artifact, extra: 1 } as never), 409, expectedT2)
    writeFileSync(artifactPath, JSON.stringify({ v: 1, releaseBytesBase64: artifact.releaseBytesBase64 }), 'utf8')
    expectVaultError(() => repo.readRegistryArtifact(), 409, expectedT2)

    // Wrong version, non-canonical base64, empty signatures, too many signatures, oversized proof.bytes, or > 2 MiB total.
    expectVaultError(() => repo.prepareRegistryArtifact({ ...artifact, v: 2 as 1 }), 409)
    expectVaultError(() => repo.prepareRegistryArtifact({ ...artifact, releaseBytesBase64: 'AB==' }), 409)
    expectVaultError(
      () => repo.prepareRegistryArtifact({ ...artifact, proof: { ...artifact.proof, signatures: [] } }),
      409,
    )
    expectVaultError(
      () =>
        repo.prepareRegistryArtifact({
          ...artifact,
          proof: {
            ...artifact.proof,
            signatures: Array.from({ length: MAX_RELEASE_SIGNATURES + 1 }, () => artifact.proof.signatures[0]!),
          },
        }),
      409,
    )
    expectVaultError(
      () =>
        repo.prepareRegistryArtifact({
          ...artifact,
          proof: {
            ...artifact.proof,
            bytes: encodeB64(new Uint8Array(MAX_RELEASE_BYTES + 1)),
          },
        }),
      409,
    )
    expectVaultError(() => repo.prepareRegistryArtifact(makeRegistryArtifact(new Uint8Array(1_600_000))), 409)
  })

  it('refuses file symlinks, dangling symlinks, and symlinked directories without leaking local paths', async () => {
    const home = makeTempHome()
    const checkpoints = new CheckpointsRepo(home)
    const project = 'software:xpscapes-cli'
    const branch = 'main'
    const repo = new ScopeFilesRepo(checkpoints, project, branch)
    const branchDir = join(checkpoints.dir, folderName(project), folderName(branch))
    mkdirSync(branchDir, { recursive: true })

    const { bootstrap } = await makeBootstrap({ seed: 'symlink' })
    const head = makeWireHead(0)
    const artifact = makeRegistryArtifact()

    // Decoy target files outside branchDir.
    const decoyRoot = join(home, 'decoy-root.json')
    const decoyRecords = join(home, 'decoy-records.json')
    const decoyHeads = join(home, 'decoy-heads.json')
    const decoyArtifact = join(home, 'decoy-artifact.json')
    writeFileSync(decoyRoot, JSON.stringify(bootstrap), 'utf8')
    writeFileSync(decoyRecords, JSON.stringify({ records: ['AA=='] }), 'utf8')
    writeFileSync(decoyHeads, JSON.stringify({ heads: [head] }), 'utf8')
    writeFileSync(decoyArtifact, JSON.stringify(artifact), 'utf8')

    // Symlinked files refused on both read and prepare.
    symlinkSync(decoyRoot, join(branchDir, 'root.json'))
    symlinkSync(decoyRecords, join(branchDir, 'records.json'))
    symlinkSync(decoyHeads, join(branchDir, 'heads.json'))
    symlinkSync(decoyArtifact, join(branchDir, 'registry-artifact.json'))

    const errRoot = await expectVaultErrorAsync(() => repo.readRoot(), 409)
    expect(errRoot.message).not.toContain(home)
    const errRec = expectVaultError(() => repo.readRecords(), 409)
    expect(errRec.message).not.toContain(home)
    const errHeads = expectVaultError(() => repo.readHeads(), 409)
    expect(errHeads.message).not.toContain(home)
    const errArt = expectVaultError(() => repo.readRegistryArtifact(), 409)
    expect(errArt.message).not.toContain(home)

    await expectVaultErrorAsync(() => repo.prepareRoot(bootstrap), 409)
    expectVaultError(() => repo.prepareRecords(['AA==']), 409)
    expectVaultError(() => repo.prepareHeads([head]), 409)
    expectVaultError(() => repo.prepareRegistryArtifact(artifact), 409)

    // Dangling symlink is also refused (never treated as missing file!).
    rmSync(join(branchDir, 'records.json'), { force: true })
    symlinkSync(join(home, 'does-not-exist.json'), join(branchDir, 'records.json'))
    expectVaultError(() => repo.readRecords(), 409)
    expectVaultError(() => repo.prepareRecords(['AA==']), 409)

    // Symlinked branch directory is refused on read and prepare.
    const realOutside = join(home, 'outside-branch')
    mkdirSync(realOutside, { recursive: true })
    writeFileSync(join(realOutside, 'records.json'), JSON.stringify({ records: ['AA=='] }), 'utf8')
    rmSync(branchDir, { recursive: true, force: true })
    symlinkSync(realOutside, branchDir)

    expectVaultError(() => repo.readRecords(), 409)
    expectVaultError(() => repo.prepareRecords(['AA==']), 409)
  })
})
