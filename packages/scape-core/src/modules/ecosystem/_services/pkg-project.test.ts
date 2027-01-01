import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LOCK_FORMAT, MAX_LOCK_BYTES, readLockfile } from '@xpscapes/protocol/lock'
import { MAX_PKG_MANIFEST_BYTES, PKG_FORMAT, readPackageManifest, type PackageManifest } from '@xpscapes/protocol/pkg'
import {
  LOCKFILE_FILENAME,
  PKG_MANIFEST_FILENAME,
  readLockfileFromDir,
  readPackageManifestFile,
  validatePackageDirectory,
  writeLockfileToDir,
  writePackageManifestFile,
} from './pkg-project.ts'

const AUTHOR = 'keylog1:' + 'a'.repeat(64)
const VENUE = 'venue1:' + '1'.repeat(64)
const REL = 'stmt1:' + '2'.repeat(64)
const TREE = 'tree1:' + '3'.repeat(64)
const MANIFEST_DIGEST = 'sha256:' + '4'.repeat(64)

const tempDirs: string[] = []

async function makeTempDir(prefix = 'xpscapes-pkg-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function sampleManifest(patch: Record<string, unknown> = {}): PackageManifest {
  return readPackageManifest({
    format: PKG_FORMAT,
    name: 'acid-bassline',
    kind: 'expression',
    version: '1.0.0',
    title: 'Acid Bassline',
    description: 'Resonant Pal synth voice.',
    runtime: 'pal',
    license: 'MIT',
    attribution: { author: 'Ada Lovelace', person: AUTHOR },
    entrypoints: { main: 'content/acid-bassline.pal' },
    ...patch,
  })
}

describe('Local package manifest and lockfile I/O', () => {
  it('writes atomically with 0600 permissions and reads back deterministically', async () => {
    const dir = await makeTempDir()
    const manifest = sampleManifest()
    await writePackageManifestFile(dir, manifest)

    const mStat = await stat(join(dir, PKG_MANIFEST_FILENAME))
    expect(mStat.mode & 0o777).toBe(0o600)
    expect(await readPackageManifestFile(dir)).toEqual(manifest)

    const lock = readLockfile({
      format: LOCK_FORMAT,
      channels: { xpscapes: { venue: VENUE } },
      packages: [
        {
          ref: '@xpscapes/acid-bassline',
          name: 'acid-bassline',
          kind: 'expression',
          version: '1.0.0',
          author: AUTHOR,
          release: REL,
          tree: TREE,
          manifest: MANIFEST_DIGEST,
          license: 'MIT',
          attribution: { author: 'Ada Lovelace', person: AUTHOR },
          venue: VENUE,
          channel: 'xpscapes',
        },
      ],
    })
    await writeLockfileToDir(dir, lock)
    const lStat = await stat(join(dir, LOCKFILE_FILENAME))
    expect(lStat.mode & 0o777).toBe(0o600)
    expect(await readLockfileFromDir(dir)).toEqual(lock)
  })

  it('refuses symlinked manifests, symlinked lockfiles, symlinked dirs, and oversized files', async () => {
    const dir = await makeTempDir()
    const outside = await makeTempDir('xpscapes-outside-')
    const realManifest = join(outside, 'secret.json')
    await writeFile(realManifest, JSON.stringify(sampleManifest()), 'utf8')
    await symlink(realManifest, join(dir, PKG_MANIFEST_FILENAME))

    await expect(readPackageManifestFile(dir)).rejects.toThrow(/symlink/i)
    await expect(writePackageManifestFile(dir, sampleManifest())).rejects.toThrow(/symlink/i)

    const realLock = join(outside, 'lock.json')
    await writeFile(realLock, JSON.stringify({ format: LOCK_FORMAT, channels: {}, packages: [] }), 'utf8')
    await symlink(realLock, join(dir, LOCKFILE_FILENAME))
    await expect(readLockfileFromDir(dir)).rejects.toThrow(/symlink/i)
    await expect(
      writeLockfileToDir(dir, readLockfile({ format: LOCK_FORMAT, channels: {}, packages: [] })),
    ).rejects.toThrow(/symlink/i)

    // Symlinked directory itself refused (including trailing slash bypass!)
    const linkDir = join(outside, 'linked-pkg')
    await symlink(dir, linkDir)
    await expect(readPackageManifestFile(linkDir)).rejects.toThrow(/symlink/i)
    await expect(readPackageManifestFile(linkDir + '/')).rejects.toThrow(/symlink/i)
    expect((await validatePackageDirectory(linkDir + '/')).ok).toBe(false)

    // Oversized manifest and lockfile refused
    const bigDir = await makeTempDir()
    await writeFile(join(bigDir, PKG_MANIFEST_FILENAME), ' '.repeat(MAX_PKG_MANIFEST_BYTES + 1), 'utf8')
    await expect(readPackageManifestFile(bigDir)).rejects.toThrow(/exceeds/i)

    await writeFile(join(bigDir, LOCKFILE_FILENAME), ' '.repeat(MAX_LOCK_BYTES + 1), 'utf8')
    await expect(readLockfileFromDir(bigDir)).rejects.toThrow(/exceeds/i)
  })
})

describe('validatePackageDirectory', () => {
  it('validates a clean expression package with declared entrypoints', async () => {
    const dir = await makeTempDir()
    await writePackageManifestFile(dir, sampleManifest())
    await mkdir(join(dir, 'content'), { recursive: true })
    await writeFile(join(dir, 'content', 'acid-bassline.pal'), '(voice :name "acid")\n', 'utf8')

    const res = await validatePackageDirectory(dir)
    expect(res.ok).toBe(true)
    expect(res.errors).toEqual([])
    expect(res.manifest?.name).toBe('acid-bassline')
    expect(res.files).toEqual(['content/acid-bassline.pal', 'xpscapes.pkg.json'])
    expect(res.totalBytes).toBeGreaterThan(0)
  })

  it('requires SKILL.md (or declared skill entrypoint) for skill packages', async () => {
    const dir = await makeTempDir()
    await writePackageManifestFile(
      dir,
      sampleManifest({
        name: 'tx6-rig',
        kind: 'skill',
        runtime: 'markdown',
        entrypoints: undefined,
      }),
    )

    const missing = await validatePackageDirectory(dir)
    expect(missing.ok).toBe(false)
    expect(missing.errors.some((e) => e.includes('SKILL.md'))).toBe(true)

    await writeFile(join(dir, 'SKILL.md'), '   \n', 'utf8')
    const empty = await validatePackageDirectory(dir)
    expect(empty.ok).toBe(false)
    expect(empty.errors.some((e) => e.includes('must not be empty'))).toBe(true)

    await writeFile(join(dir, 'SKILL.md'), '# TX-6 Hardware Skill\nUse CC 74 for cutoff.\n', 'utf8')
    const valid = await validatePackageDirectory(dir)
    expect(valid.ok).toBe(true)
    expect(valid.errors).toEqual([])
  })

  it('rejects missing entrypoints, escaping symlinks, symlinked entrypoints, and file/byte budget breaches', async () => {
    const dir = await makeTempDir()
    const outside = await makeTempDir('xpscapes-escape-')
    await writeFile(join(outside, 'secret.txt'), 'secret', 'utf8')
    await writePackageManifestFile(dir, sampleManifest())

    // Missing entrypoint
    const missingEp = await validatePackageDirectory(dir)
    expect(missingEp.ok).toBe(false)
    expect(missingEp.errors.some((e) => e.includes('Entrypoint "main"'))).toBe(true)

    // Symlinked entrypoint escaping directory
    await mkdir(join(dir, 'content'), { recursive: true })
    await symlink(join(outside, 'secret.txt'), join(dir, 'content', 'acid-bassline.pal'))
    const escaped = await validatePackageDirectory(dir)
    expect(escaped.ok).toBe(false)
    expect(escaped.errors.some((e) => e.includes('escapes package directory'))).toBe(true)
    expect(escaped.errors.some((e) => e.includes('Entrypoint "main"'))).toBe(true)

    // Replace with real file, then test file count and byte budgets
    await rm(join(dir, 'content', 'acid-bassline.pal'))
    await writeFile(join(dir, 'content', 'acid-bassline.pal'), '(voice :name "acid")\n', 'utf8')

    const tooManyFiles = await validatePackageDirectory(dir, { maxFiles: 1 })
    expect(tooManyFiles.ok).toBe(false)
    expect(tooManyFiles.errors.some((e) => e.includes('maximum file count'))).toBe(true)

    const tooBig = await validatePackageDirectory(dir, { maxBytes: 10 })
    expect(tooBig.ok).toBe(false)
    expect(tooBig.errors.some((e) => e.includes('maximum total size'))).toBe(true)

    // Depth cap (P0-1)
    const deep = join(dir, 'a', 'b', 'c')
    await mkdir(deep, { recursive: true })
    const tooDeep = await validatePackageDirectory(dir, { maxDepth: 2 })
    expect(tooDeep.ok).toBe(false)
    expect(tooDeep.errors.some((e) => e.includes('maximum nesting depth'))).toBe(true)

    // Entry count cap including empty directories (P0-1)
    const tooManyEntries = await validatePackageDirectory(dir, { maxEntries: 2 })
    expect(tooManyEntries.ok).toBe(false)
    expect(tooManyEntries.errors.some((e) => e.includes('maximum entry count'))).toBe(true)

    // Invalid budget options throw (P2)
    await expect(validatePackageDirectory(dir, { maxFiles: 0 })).rejects.toThrow(/positive safe integer/)
    await expect(validatePackageDirectory(dir, { maxBytes: -5 })).rejects.toThrow(/positive safe integer/)
  })
})
