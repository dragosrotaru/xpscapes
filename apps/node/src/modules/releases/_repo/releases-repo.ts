import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, readJsonOrNull, safeJoin, writeBytesAtomic, writeJsonAtomic } from '../../../lib/atomic-fs.ts'
import { validateRepoName } from '../../repos/_domain/policy.ts'
import { validateHex64, type StoredRepoReleases, type WireProof } from '../_domain/release-record.ts'

export class ReleasesRepo {
  readonly metaDir: string
  readonly packagesDir: string
  readonly releasesDir: string

  constructor(dataDir: string) {
    this.metaDir = join(dataDir, 'meta', 'releases')
    this.packagesDir = join(dataDir, 'packages')
    this.releasesDir = join(dataDir, 'releases')
    ensureDir(this.metaDir)
    ensureDir(this.packagesDir)
    ensureDir(this.releasesDir)
  }

  private metaPath(repo: string): string {
    return safeJoin(this.metaDir, `${validateRepoName(repo)}.json`)
  }

  stagedPackagePath(repo: string, manifestHex: string): string {
    const cleanRepo = validateRepoName(repo)
    const cleanHex = validateHex64(manifestHex, 'manifestHex')
    ensureDir(safeJoin(this.packagesDir, cleanRepo))
    return safeJoin(this.packagesDir, cleanRepo, `${cleanHex}.scape`)
  }

  releaseScapePath(repo: string, releaseHex: string): string {
    const cleanRepo = validateRepoName(repo)
    const cleanHex = validateHex64(releaseHex, 'releaseHex')
    return safeJoin(this.releasesDir, cleanRepo, `${cleanHex}.scape`)
  }

  releaseProofPath(repo: string, releaseHex: string): string {
    const cleanRepo = validateRepoName(repo)
    const cleanHex = validateHex64(releaseHex, 'releaseHex')
    return safeJoin(this.releasesDir, cleanRepo, `${cleanHex}.proof.json`)
  }

  releaseTrustPath(repo: string, releaseHex: string): string {
    const cleanRepo = validateRepoName(repo)
    const cleanHex = validateHex64(releaseHex, 'releaseHex')
    return safeJoin(this.releasesDir, cleanRepo, `${cleanHex}.trust.json`)
  }

  getIndex(repo: string): StoredRepoReleases {
    const clean = validateRepoName(repo)
    return readJsonOrNull<StoredRepoReleases>(this.metaPath(clean)) ?? { repo: clean, latest: null, releases: [] }
  }

  saveIndex(index: StoredRepoReleases): void {
    writeJsonAtomic(this.metaPath(index.repo), index)
  }

  readStagedPackage(repo: string, manifestHex: string): Uint8Array<ArrayBuffer> | null {
    const file = this.stagedPackagePath(repo, manifestHex)
    if (!existsSync(file)) return null
    const buf = readFileSync(file)
    const ab = new ArrayBuffer(buf.byteLength)
    const out = new Uint8Array(ab)
    out.set(buf)
    return out
  }

  saveReleaseArtifacts(options: {
    repo: string
    releaseHex: string
    packageBytes: Uint8Array
    proof: WireProof
    trust: Record<string, unknown>
  }): void {
    const cleanRepo = validateRepoName(options.repo)
    ensureDir(safeJoin(this.releasesDir, cleanRepo))
    writeBytesAtomic(this.releaseScapePath(cleanRepo, options.releaseHex), options.packageBytes)
    writeJsonAtomic(this.releaseProofPath(cleanRepo, options.releaseHex), options.proof)
    writeJsonAtomic(this.releaseTrustPath(cleanRepo, options.releaseHex), options.trust)
  }

  readArtifact(filePath: string): Uint8Array | null {
    if (!existsSync(filePath)) return null
    return new Uint8Array(readFileSync(filePath))
  }
}
