import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { cliRelease } from '../../../apps/site/src/modules/downloads/_domain/downloads.ts'
import { cliArtifact } from '../../../packages/protocol/src/modules/release/_domain/software.ts'
import {
  createDeterministicTar,
  deterministicGzip,
  INDEX_FILE,
  normalizeTarGz,
  packReproducibleDirectory,
  readTarGz,
  resolveSourceDateEpoch,
  validateTarPath,
  verifyTwoEnvironmentBuild,
} from './pack-reproducible.mjs'

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url))
const CLI_DIR = dirname(TOOLS_DIR)
const REPO_ROOT = resolve(CLI_DIR, '..', '..')
const PACK_SCRIPT = join(TOOLS_DIR, 'pack-reproducible.mjs')
const BUILD_SCRIPT = join(CLI_DIR, 'build.ts')

const encoder = new TextEncoder()

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeMinimalStaging(dir, { version = '0.3.0', reverse = false, baseEpoch = 1_700_000_000 } = {}) {
  const pkg = {
    name: 'xpscapes-cli',
    version,
    description: 'Make, sign and publish XP Scapes.',
    type: 'module',
    bin: { xpscapes: 'bin/xpscapes.mjs' },
    engines: { node: '>=24.7' },
  }
  const files = [
    { rel: 'package.json', data: `${JSON.stringify(pkg, null, 2)}\n`, mode: 0o644 },
    { rel: 'README.md', data: '# xpscapes\n', mode: 0o644 },
    { rel: 'bin/xpscapes.mjs', data: '#!/usr/bin/env node\nprocess.stdout.write("0.3.0\\n")\n', mode: 0o755 },
    { rel: 'player/index.html', data: '<!doctype html><title>Player</title>\n', mode: 0o644 },
    { rel: 'player/assets/main-abc123.js', data: 'export const ok = true\n', mode: 0o644 },
  ]
  const ordered = reverse ? files.toReversed() : files
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i]
    const target = join(dir, item.rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, item.data)
    chmodSync(target, item.mode)
    const stamp = baseEpoch + i * 113
    utimesSync(target, stamp, stamp)
  }
}

function runSystemTar(args) {
  try {
    return execFileSync('tar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

test('two-environment real CLI build produces byte-identical .tgz, .sha256, and manifest across divergent paths and mtimes', () => {
  const scratch = makeTempDir('xpscapes-repro-real-')
  try {
    const builtOut = join(scratch, 'checkout-build')
    execFileSync(process.execPath, [BUILD_SCRIPT, '--out', builtOut], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const builtMeta = JSON.parse(readFileSync(join(builtOut, INDEX_FILE), 'utf8'))
    const builtTgz = readFileSync(join(builtOut, builtMeta.file))
    const builtEntries = readTarGz(builtTgz).entries

    // Copy the real CLI staging tree into TWO separate temp directories with different names,
    // opposite creation order, different umasks, and mtimes separated by 27 hours.
    const envOne = join(scratch, 'computer-alpha-stage')
    const envTwo = join(scratch, 'computer-beta-different-root', 'nested', 'workspace')
    const populate = (rootDir, { reverse, epochStart, fileMode, execMode }) => {
      const list = reverse ? builtEntries.toReversed() : builtEntries
      for (let i = 0; i < list.length; i++) {
        const item = list[i]
        assert.ok(item.path.startsWith('package/'))
        const dest = join(rootDir, item.path.slice('package/'.length))
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, item.data)
        chmodSync(dest, item.mode === 0o755 ? execMode : fileMode)
        const ts = epochStart + i * 97
        utimesSync(dest, ts, ts)
      }
    }
    populate(envOne, { reverse: false, epochStart: 1_710_000_000, fileMode: 0o664, execMode: 0o775 })
    populate(envTwo, { reverse: true, epochStart: 1_710_097_200, fileMode: 0o600, execMode: 0o700 })

    const fixedEpoch = '1735689600'
    const outOne = join(scratch, 'out-one')
    const outTwo = join(scratch, 'out-two')
    const sharedEnv = { ...process.env, SOURCE_DATE_EPOCH: fixedEpoch }

    execFileSync(process.execPath, [PACK_SCRIPT, '--source', envOne, '--out', outOne], {
      cwd: REPO_ROOT,
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    execFileSync(process.execPath, [PACK_SCRIPT, '--source', envTwo, '--out', outTwo], {
      cwd: REPO_ROOT,
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const file = builtMeta.file
    const tgzOne = readFileSync(join(outOne, file))
    const tgzTwo = readFileSync(join(outTwo, file))
    const sumOne = readFileSync(join(outOne, `${file}.sha256`), 'utf8')
    const sumTwo = readFileSync(join(outTwo, `${file}.sha256`), 'utf8')
    const metaOne = readFileSync(join(outOne, INDEX_FILE), 'utf8')
    const metaTwo = readFileSync(join(outTwo, INDEX_FILE), 'utf8')

    // Byte-for-byte identical archive, checksum, and manifest.
    assert.equal(Buffer.compare(tgzOne, tgzTwo), 0)
    assert.equal(sumOne, sumTwo)
    assert.equal(metaOne, metaTwo)

    // Compatible with both apps/site downloads validator and protocol software artifact validator.
    const parsedMeta = JSON.parse(metaOne)
    const checkedSite = cliRelease(parsedMeta, tgzOne, sumOne)
    assert.equal(checkedSite.file, file)
    assert.equal(checkedSite.sha256, sha256(tgzOne))
    const checkedArtifact = cliArtifact(parsedMeta)
    assert.equal(checkedArtifact.sha256, `sha256:${sha256(tgzOne)}`)
    assert.equal(checkedArtifact.bytes, tgzOne.byteLength)

    // Verify deterministic gzip header (zeroed mtime bytes [4..7] and UNIX OS byte [9] = 3).
    assert.deepEqual([...tgzOne.subarray(0, 8)], [0x1f, 0x8b, 8, 0, 0, 0, 0, 0])
    assert.equal(tgzOne[9], 3)

    // Built-in tar reader verifies normalized uid/gid/uname/gname/mtime/modes and UTF-8 path order.
    const unpacked = readTarGz(tgzOne)
    assert.equal(unpacked.gzip.mtime, 0)
    assert.equal(unpacked.gzip.os, 3)
    const paths = unpacked.entries.map((entry) => entry.path)
    const sorted = paths.toSorted((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')))
    assert.deepEqual(paths, sorted)
    for (const entry of unpacked.entries) {
      assert.equal(entry.uid, 0)
      assert.equal(entry.gid, 0)
      assert.equal(entry.uname, '')
      assert.equal(entry.gname, '')
      assert.equal(entry.mtime, Number(fixedEpoch))
    }
    const pkgEntry = unpacked.entries.find((entry) => entry.path === 'package/package.json')
    const binEntry = unpacked.entries.find((entry) => entry.path === 'package/bin/xpscapes.mjs')
    const playerEntry = unpacked.entries.find((entry) => entry.path === 'package/player/index.html')
    assert.ok(pkgEntry)
    assert.equal(pkgEntry.mode, 0o644)
    assert.ok(binEntry)
    assert.equal(binEntry.mode, 0o755)
    assert.ok(playerEntry)

    // System tar extraction check (lists entries and executable mode cleanly).
    const tarList = runSystemTar(['-tzf', join(outOne, file)])
    if (tarList !== null) {
      assert.deepEqual(tarList.trim().split('\n'), paths)
      const tarLong = runSystemTar(['-tvzf', join(outOne, file)])
      assert.match(tarLong, /-rwxr-xr-x .*package\/bin\/xpscapes\.mjs/)
      assert.match(tarLong, /-rw-r--r-- .*package\/package\.json/)
      const extractDir = join(scratch, 'extracted')
      mkdirSync(extractDir)
      runSystemTar(['-xzf', join(outOne, file), '-C', extractDir])
      const cliVersion = execFileSync(process.execPath, [join(extractDir, 'package/bin/xpscapes.mjs'), '--version'], {
        encoding: 'utf8',
      }).trim()
      assert.equal(cliVersion, builtMeta.version)
    }

    // Stored format with epoch 0 matches tooling/cli/build.ts byte-for-byte across both environments.
    const storedA = join(scratch, 'stored-a')
    const storedB = join(scratch, 'stored-b')
    packReproducibleDirectory({ sourceDir: envOne, outDir: storedA, epoch: 0, format: 'stored' })
    packReproducibleDirectory({ sourceDir: envTwo, outDir: storedB, epoch: 0, format: 'stored' })
    const storedBytesA = readFileSync(join(storedA, file))
    const storedBytesB = readFileSync(join(storedB, file))
    assert.equal(Buffer.compare(storedBytesA, storedBytesB), 0)
    assert.equal(Buffer.compare(storedBytesA, builtTgz), 0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('verifyTwoEnvironmentBuild helper and --verify CLI flag confirm deterministic builds', () => {
  const scratch = makeTempDir('xpscapes-repro-verify-')
  try {
    const stage = join(scratch, 'stage')
    writeMinimalStaging(stage)
    const report = verifyTwoEnvironmentBuild({ sourceDir: stage, epoch: 1_700_000_000 })
    assert.equal(report.identical, true)
    assert.match(report.sha256, /^[0-9a-f]{64}$/)
    assert.equal(report.epoch, 1_700_000_000)

    const cliOut = execFileSync(
      process.execPath,
      [PACK_SCRIPT, '--source', stage, '--epoch', '1700000000', '--verify', '--json'],
      { encoding: 'utf8' },
    )
    const cliReport = JSON.parse(cliOut)
    assert.equal(cliReport.identical, true)
    assert.equal(cliReport.sha256, report.sha256)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('sorts paths strictly by UTF-8 byte order, handles ustar prefix splitting, and normalizes dir modes', () => {
  // U+E000 (UTF-8: EE 80 80) sorts BEFORE U+1F600 (UTF-8: F0 9F 98 80) in UTF-8,
  // whereas in UTF-16 code units U+1F600 (D83D DE00) would sort before U+E000!
  const longPath = `package/player/${'a'.repeat(90)}/${'b'.repeat(60)}/chunk.js`
  const entries = [
    { path: 'package/z.txt', data: encoder.encode('z'), mode: 0o600 },
    { path: 'package/\u{1F600}.txt', data: encoder.encode('smile'), mode: 0o664 },
    { path: 'package/\uE000.txt', data: encoder.encode('pua'), mode: 0o640 },
    { path: 'package/B.txt', data: encoder.encode('B'), mode: 0o775 },
    { path: 'package/a.txt', data: encoder.encode('a'), mode: 0o700 },
    { path: 'package/dir', type: 'directory', mode: 0o700 },
    { path: longPath, data: encoder.encode('long-path-content'), mode: 0o644 },
  ]
  const tar1 = createDeterministicTar(entries, { epoch: 123456 })
  const tar2 = createDeterministicTar(entries.toReversed(), { epoch: 123456 })
  assert.equal(Buffer.compare(tar1, tar2), 0)

  const parsed = readTarGz(deterministicGzip(tar1))
  assert.deepEqual(
    parsed.entries.map((entry) => entry.path),
    [
      'package/B.txt',
      'package/a.txt',
      'package/dir/',
      longPath,
      'package/z.txt',
      'package/\uE000.txt',
      'package/\u{1F600}.txt',
    ],
  )
  assert.equal(parsed.entries.find((e) => e.path === 'package/B.txt').mode, 0o755)
  assert.equal(parsed.entries.find((e) => e.path === 'package/a.txt').mode, 0o755)
  assert.equal(parsed.entries.find((e) => e.path === 'package/z.txt').mode, 0o644)
  assert.equal(parsed.entries.find((e) => e.path === 'package/dir/').mode, 0o755)
  assert.equal(parsed.entries.find((e) => e.path === 'package/dir/').type, 'directory')
  assert.equal(parsed.entries.find((e) => e.path === longPath).size, 17)
})

test('resolveSourceDateEpoch follows explicit > SOURCE_DATE_EPOCH > git HEAD > 0 and never uses wall clock', () => {
  const nonGitDir = makeTempDir('xpscapes-no-git-')
  try {
    assert.equal(resolveSourceDateEpoch({ epoch: 0, env: { SOURCE_DATE_EPOCH: '999' }, cwd: REPO_ROOT }), 0)
    assert.equal(resolveSourceDateEpoch({ epoch: '42', env: { SOURCE_DATE_EPOCH: '999' }, cwd: REPO_ROOT }), 42)
    assert.equal(resolveSourceDateEpoch({ env: { SOURCE_DATE_EPOCH: '1735689600' }, cwd: nonGitDir }), 1_735_689_600)
    // Outside Git with no env or explicit epoch -> fixed 0, never Date.now().
    assert.equal(resolveSourceDateEpoch({ env: { PATH: process.env.PATH }, cwd: nonGitDir }), 0)
    // Inside Git repo with no env or explicit epoch -> positive Git HEAD commit timestamp matching git log.
    const expectedGitTs = Number(
      execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(),
    )
    assert.equal(resolveSourceDateEpoch({ env: { PATH: process.env.PATH }, cwd: REPO_ROOT }), expectedGitTs)
    // Invalid values throw loudly.
    for (const bad of ['-1', 'abc', '12.5', '0123', '99999999999']) {
      assert.throws(() => resolveSourceDateEpoch({ env: { SOURCE_DATE_EPOCH: bad }, cwd: nonGitDir }))
    }
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true })
  }
})

test('normalizeTarGz turns two archives with differing mtimes, order, and gzip OS headers into identical bytes', () => {
  const pkgJson = JSON.stringify({
    name: 'xpscapes-cli',
    version: '0.3.0',
    bin: { xpscapes: 'bin/xpscapes.mjs' },
  })
  const entries = [
    { path: 'package/package.json', data: encoder.encode(pkgJson), mode: 0o664 },
    // Deliberately strip execute bit on declared bin to verify normalizer restores 0o755.
    { path: 'package/bin/xpscapes.mjs', data: encoder.encode('#!/usr/bin/env node\n'), mode: 0o644 },
    { path: 'package/README.md', data: encoder.encode('readme\n'), mode: 0o600 },
  ]
  const rawTarA = createDeterministicTar(entries, { epoch: 1_600_000_000 })
  const rawTarB = createDeterministicTar(entries.toReversed(), { epoch: 1_750_000_000 })
  const dirtyGzipA = new Uint8Array(gzipSync(rawTarA, { level: 1 }))
  dirtyGzipA[4] = 0x78
  dirtyGzipA[5] = 0x56
  dirtyGzipA[6] = 0x34
  dirtyGzipA[7] = 0x12
  dirtyGzipA[9] = 19 // macOS OS byte

  const dirtyGzipB = new Uint8Array(gzipSync(rawTarB, { level: 6 }))
  dirtyGzipB[4] = 0x11
  dirtyGzipB[9] = 0 // FAT OS byte

  assert.notEqual(Buffer.compare(dirtyGzipA, dirtyGzipB), 0)

  const normA = normalizeTarGz(dirtyGzipA, { epoch: 1_700_000_000 })
  const normB = normalizeTarGz(dirtyGzipB, { epoch: 1_700_000_000 })
  assert.equal(Buffer.compare(normA.archive, normB.archive), 0)
  assert.equal(normA.sha256, normB.sha256)

  const parsed = readTarGz(normA.archive)
  assert.equal(parsed.gzip.mtime, 0)
  assert.equal(parsed.gzip.os, 3)
  assert.equal(parsed.entries.find((e) => e.path === 'package/bin/xpscapes.mjs').mode, 0o755)

  // Also test --normalize CLI path end-to-end.
  const scratch = makeTempDir('xpscapes-repro-norm-cli-')
  try {
    const inFile = join(scratch, 'dirty.tgz')
    const outDir = join(scratch, 'normalized')
    writeFileSync(inFile, dirtyGzipA)
    const stdout = execFileSync(
      process.execPath,
      [PACK_SCRIPT, '--normalize', inFile, '--out', outDir, '--epoch', '1700000000', '--json'],
      { encoding: 'utf8' },
    )
    const cliResult = JSON.parse(stdout)
    assert.equal(cliResult.sha256, normA.sha256)
    assert.equal(Buffer.compare(readFileSync(join(outDir, cliResult.file)), normA.archive), 0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('rejects symlinks, path traversal, special bits, missing bins, and tampered archives', () => {
  const scratch = makeTempDir('xpscapes-repro-reject-')
  try {
    // 1. File symlink and nested directory symlink inside staging directory are refused.
    const symStage = join(scratch, 'sym-stage')
    writeMinimalStaging(symStage)
    symlinkSync(join(symStage, 'README.md'), join(symStage, 'escape-link.md'))
    assert.throws(
      () => packReproducibleDirectory({ sourceDir: symStage, outDir: join(scratch, 'out-sym'), epoch: 0 }),
      /symlink/i,
    )
    const dirSymStage = join(scratch, 'dir-sym-stage')
    writeMinimalStaging(dirSymStage)
    symlinkSync(scratch, join(dirSymStage, 'player/escape-dir'))
    assert.throws(
      () => packReproducibleDirectory({ sourceDir: dirSymStage, outDir: join(scratch, 'out-dir-sym'), epoch: 0 }),
      /symlink/i,
    )

    // 2. Symlink as source root is refused.
    const goodStage = join(scratch, 'good-stage')
    writeMinimalStaging(goodStage)
    const rootLink = join(scratch, 'root-link')
    symlinkSync(goodStage, rootLink)
    assert.throws(
      () => packReproducibleDirectory({ sourceDir: rootLink, outDir: join(scratch, 'out-root-link'), epoch: 0 }),
      /plain directory|symlink/i,
    )

    // 3. Missing declared bin target is refused.
    const badBinStage = join(scratch, 'bad-bin-stage')
    writeMinimalStaging(badBinStage)
    rmSync(join(badBinStage, 'bin/xpscapes.mjs'))
    assert.throws(
      () => packReproducibleDirectory({ sourceDir: badBinStage, outDir: join(scratch, 'out-bin'), epoch: 0 }),
      /Declared bin target/i,
    )

    // 4. Path traversal and unsafe path patterns are refused.
    for (const badPath of [
      '',
      '/etc/passwd',
      'package/../escape.txt',
      '..',
      'package\\backslash.txt',
      'package/nul\0byte.txt',
      'package//empty.txt',
      'package/./dot.txt',
    ]) {
      assert.throws(() => validateTarPath(badPath))
    }

    // 5. Duplicate paths and setuid/special permission bits are refused.
    const dup = { path: 'package/a.txt', data: new Uint8Array(0), mode: 0o644 }
    assert.throws(() => createDeterministicTar([dup, dup], { epoch: 0 }), /Duplicate/i)
    assert.throws(
      () => createDeterministicTar([{ path: 'package/suid', data: new Uint8Array(0), mode: 0o4755 }], { epoch: 0 }),
      /special permission/i,
    )

    // 6. Symlink entry inside a tar archive is refused by readTarGz / normalizeTarGz.
    const validTar = createDeterministicTar([dup], { epoch: 0 })
    const symlinkTar = new Uint8Array(validTar)
    symlinkTar[156] = 0x32 // '2' = symlink
    // Recompute header checksum so only typeflag fails.
    symlinkTar.fill(0x20, 148, 156)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += symlinkTar[i]
    symlinkTar.set(encoder.encode(sum.toString(8).padStart(6, '0')), 148)
    symlinkTar[154] = 0
    symlinkTar[155] = 0x20
    assert.throws(() => normalizeTarGz(deterministicGzip(symlinkTar), { epoch: 0 }), /unsafe tar entry type/i)

    // 7. Corrupted header checksum and trailing non-zero bytes are refused.
    const badChecksumTar = new Uint8Array(validTar)
    badChecksumTar[108] = 0x31 // corrupt uid byte without updating checksum
    assert.throws(() => readTarGz(deterministicGzip(badChecksumTar)), /checksum/i)

    const trailingTar = new Uint8Array(validTar.byteLength + 512)
    trailingTar.set(validTar, 0)
    trailingTar[validTar.byteLength] = 0x42
    assert.throws(() => readTarGz(deterministicGzip(trailingTar)), /trailing bytes/i)

    // 8. Empty staging directory with no package.json fails cleanly without leaving files.
    const emptyStage = join(scratch, 'empty')
    const emptyOut = join(scratch, 'out-empty')
    mkdirSync(emptyStage)
    assert.throws(
      () => packReproducibleDirectory({ sourceDir: emptyStage, outDir: emptyOut, epoch: 0 }),
      /package\.json/,
    )
    assert.equal(readdirSync(scratch).includes('out-empty'), false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
