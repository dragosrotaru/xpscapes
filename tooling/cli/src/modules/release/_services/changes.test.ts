import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LIVE_FOLDER, encodeRelease, openLive, recordId } from '../../../deps.ts'
import { git, makeScape, testEnv, type TestEnv } from '../../../testing.ts'
import { packFolder, packagePath, writePackage } from '../../package/pack.ts'
import { makePolicy } from '../../scape/_schemas/project.ts'
import { jsonText } from '../../shared/_services/files.ts'
import { nextRelease } from '../_domain/release.ts'
import { proofToJson } from '../_schemas/proof.ts'
import { acceptedFiles, listChanges, markRelease, packageFiles, readHistory, sha256 } from './changes.ts'

const PERSON = 'keylog1:' + 'ab'.repeat(32)

let t: TestEnv
let root: string

beforeEach(() => {
  t = testEnv()
  root = makeScape(t, 'night-walk').root
})
afterEach(() => t.cleanup())

/** Packs the folder as a release: the package in releases/ and a proof that names the last commit. No key signs. */
async function release(options: { keepPackage?: boolean; keepProof?: boolean } = {}) {
  const packed = await packFolder(root)
  const file = packagePath(root, packed.title, packed.id)
  if (options.keepPackage !== false) writePackage(file, packed.data)
  const project = { project: 'project1:' + '0'.repeat(32), branch: 'branch1:main' }
  const record = nextRelease({
    ...project,
    commit: { algorithm: 'sha1', id: git(t, root, 'rev-parse', 'HEAD') },
    manifest: packed.id,
    fields: { policy: makePolicy({ owners: [PERSON], threshold: 1 }).id },
    signers: [{ person: PERSON, keylog: 'sha256:' + '0'.repeat(64) }],
  })
  const bytes = encodeRelease(record)
  const id = await recordId('stmt1', bytes)
  if (options.keepProof !== false) {
    mkdirSync(join(root, 'releases'), { recursive: true })
    writeFileSync(join(root, 'releases', 'night-walk-r0.proof.json'), jsonText(proofToJson({ bytes, signatures: [] })))
  }
  return { accepted: { id, sequence: 0, manifest: packed.id }, packed, file }
}

function commit(files: Record<string, string | null>) {
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path)
    if (text === null) rmSync(full)
    else {
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, text)
    }
  }
  git(t, root, 'add', '-A', 'content', 'scape.pal')
  git(t, root, 'commit', '-q', '-m', 'Change')
}

const live = () => openLive({ live: join(root, LIVE_FOLDER), content: join(root, 'content') })

describe('the files of the accepted release', () => {
  it('reads them from the package of that manifest, also under another name', async () => {
    const { accepted, packed, file } = await release()
    const found = await acceptedFiles(root, t.env.vars, accepted)
    expect(found?.from).toBe('package')
    expect(found?.files).toEqual((await packageFiles(packed.data, packed.id)).hashes)
    expect(found?.files.get('content/tempo.pal')).toBe(sha256('96\n'))
    renameSync(file, join(root, 'releases', 'renamed.scape'))
    expect((await acceptedFiles(root, t.env.vars, accepted))?.where).toBe('releases/renamed.scape')
  })

  it('takes no package whose digest is another one, and then reads the commit of the proof with Git', async () => {
    const { accepted, file } = await release()
    const bytes = readFileSync(file)
    bytes[bytes.length - 1]! ^= 1
    writeFileSync(file, bytes)
    commit({ 'content/tempo.pal': '100\n', 'content/band/keys.pal': null })
    const found = await acceptedFiles(root, t.env.vars, accepted)
    expect(found?.from).toBe('git')
    expect(found?.files.get('content/tempo.pal')).toBe(sha256('96\n'))
    expect([...found!.files.keys()].toSorted()).toEqual(['content/band/keys.pal', 'content/tempo.pal', 'scape.pal'])
  })

  it('reads binary files from Git byte for byte', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x0a, 0x0a])
    mkdirSync(join(root, 'content'), { recursive: true })
    writeFileSync(join(root, 'content', 'sky.png'), png)
    git(t, root, 'add', '-A', 'content')
    git(t, root, 'commit', '-q', '-m', 'Sky')
    const { accepted } = await release({ keepPackage: false })
    const found = await acceptedFiles(root, t.env.vars, accepted)
    expect(found?.from).toBe('git')
    expect(found?.files.get('content/sky.png')).toBe(sha256(png))
  })

  it('finds nothing with no package and no proof, with a proof of another release, or with a link at releases', async () => {
    const { accepted } = await release({ keepPackage: false, keepProof: false })
    expect(await acceptedFiles(root, t.env.vars, accepted)).toBeUndefined()
    await release({ keepPackage: false })
    expect(await acceptedFiles(root, t.env.vars, { ...accepted, id: 'stmt1:' + '1'.repeat(64) })).toBeUndefined()
    const elsewhere = join(t.dir, 'elsewhere')
    renameSync(join(root, 'releases'), elsewhere)
    symlinkSync(elsewhere, join(root, 'releases'))
    expect(await acceptedFiles(root, t.env.vars, accepted)).toBeUndefined()
  })

  it('takes no old files from a replace ref that points the old commit at the new tree', async () => {
    const { accepted } = await release({ keepPackage: false })
    const old = git(t, root, 'rev-parse', 'HEAD')
    commit({ 'content/tempo.pal': '100\n' })
    // A hostile program can write .git: the old commit now shows the new files.
    git(t, root, 'replace', old, 'HEAD')
    const found = await acceptedFiles(root, t.env.vars, accepted)
    expect(found?.from).toBe('git')
    expect(found?.files.get('content/tempo.pal')).toBe(sha256('96\n'))
  })

  it('takes no old files from a Git object that another program wrote again with other bytes', async () => {
    const { accepted } = await release({ keepPackage: false })
    const blob = git(t, root, 'rev-parse', 'HEAD:content/tempo.pal')
    const file = join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2))
    rmSync(file, { force: true })
    writeFileSync(file, deflateSync(Buffer.from('blob 4\x00100\n')))
    commit({ 'content/tempo.pal': '100\n' })
    expect(await acceptedFiles(root, t.env.vars, accepted)).toBeUndefined()
  })

  it('takes no old files from a commit that does not hold the bytes of the package (a release with --allow-dirty)', async () => {
    // The package holds 200, the commit 96. A new release with 96 must not look unchanged.
    writeFileSync(join(root, 'content', 'tempo.pal'), '200\n')
    const { accepted } = await release({ keepPackage: false })
    git(t, root, 'checkout', '--', 'content/tempo.pal')
    expect(await acceptedFiles(root, t.env.vars, accepted)).toBeUndefined()
  })

  it('finds nothing when Git does not hold the commit', async () => {
    const { accepted } = await release({ keepPackage: false })
    rmSync(join(root, '.git'), { recursive: true })
    git(t, root, 'init', '-q', '-b', 'main')
    expect(await acceptedFiles(root, t.env.vars, accepted)).toBeUndefined()
  })
})

describe('listChanges', () => {
  it('lists each change from the bytes, with the marks of the history since the mark of the release', async () => {
    const { accepted } = await release()
    // A record before the mark of the release does not count.
    live().writeEntry('tempo', '90', { via: 'tool', by: 'early' })
    expect(markRelease(root, accepted.id, accepted.manifest)).toBeUndefined()
    live().writeEntry('tempo', '100', { via: 'tool', by: 'claude' })
    live().writeEntry('fresh', '1', { via: 'live', by: 'player' })
    live().removeEntry('band/keys', { via: 'live', by: null })
    git(t, root, 'add', '-A', 'content')
    git(t, root, 'commit', '-q', '-m', 'Edits')
    const packed = await packFolder(root)
    const listed = await listChanges({ root, vars: t.env.vars, accepted, data: packed.data, manifest: packed.id })
    expect(listed.changes).toEqual([
      { path: 'content/band/keys.pal', change: 'removed', marks: ['no label'] },
      { path: 'content/fresh.pal', change: 'added', marks: ['the player'] },
      { path: 'content/tempo.pal', change: 'changed', marks: ['label claude'] },
    ])
    expect(listed.lines.slice(1)).toEqual([
      '    removed  content/band/keys.pal  (no label)',
      '    added    content/fresh.pal  (the player)',
      '    changed  content/tempo.pal  (label claude)',
    ])
  })

  it('gives the same list with a damaged or missing history, and null when the old files are not here', async () => {
    const { accepted, file } = await release()
    commit({ 'content/tempo.pal': '100\n' })
    mkdirSync(join(root, LIVE_FOLDER))
    writeFileSync(join(root, LIVE_FOLDER, 'history.ndjson'), '{"v":1,"n":1,\n\u0000garbage\n')
    const packed = await packFolder(root)
    const input = { root, vars: t.env.vars, accepted, data: packed.data, manifest: packed.id }
    const expected = [{ path: 'content/tempo.pal', change: 'changed', marks: ['no record'] }]
    expect((await listChanges(input)).changes).toEqual(expected)
    rmSync(join(root, LIVE_FOLDER), { recursive: true })
    symlinkSync(t.dir, join(root, LIVE_FOLDER))
    expect(readHistory(root)).toEqual([])
    expect((await listChanges(input)).changes).toEqual(expected)
    rmSync(file)
    rmSync(join(root, 'releases'), { recursive: true })
    const unlisted = await listChanges(input)
    expect(unlisted.changes).toBeNull()
    expect(unlisted.lines[0]).toContain('not on this computer')
    expect(unlisted.lines).toContain('    file     content/tempo.pal')
  })

  it('says that the mark of a release failed and does not throw', () => {
    mkdirSync(join(root, LIVE_FOLDER))
    rmSync(join(root, LIVE_FOLDER), { recursive: true })
    symlinkSync(t.dir, join(root, LIVE_FOLDER))
    expect(markRelease(root, 'stmt1:' + '0'.repeat(64), 'sha256:' + '0'.repeat(64))).toBe(
      'the live folder is not a plain folder',
    )
  })
})
