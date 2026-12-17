import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  RELEASE_NAMESPACE,
  encodeEntry,
  encodeRelease,
  readIdeas,
  recordId,
  unpack,
  type Release,
} from '../../deps.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { inceptionEntry } from '../identity/_domain/entry.ts'
import { writeCheckpoint } from '../identity/_repo/home.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { packFolder } from '../package/pack.ts'
import { proofToJson, trustToJson } from '../release/_schemas/proof.ts'
import { makePolicy } from '../scape/_schemas/project.ts'

let t: TestEnv
let source: string
let host: string

const SWELL = `(define swell
  :length (bars 4)
  :depth (range 0 0.5 0.35 0.01)
  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))
`

/** Writes a Scape folder with a title and the given files. */
function scape(folder: string, header: string, files: Record<string, string>): void {
  writeFile(join(folder, 'scape.pal'), header)
  mkdirSync(join(folder, 'content'), { recursive: true })
  for (const [path, body] of Object.entries(files)) writeFile(join(folder, path), body)
}

function writeFile(path: string, body: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

/** Each file under a folder, with its time of change and its hash: two equal snapshots mean no write. */
function snapshot(folder: string): Record<string, string> {
  const out: Record<string, string> = {}
  const visit = (dir: string) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) {
        out[relative(folder, path) + '/'] = 'folder'
        visit(path)
      } else
        out[relative(folder, path)] =
          statSync(path).mtimeMs + ':' + createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  }
  visit(folder)
  return out
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const run = (...argv: string[]) => start(['borrow', ...argv], { ...t.env, cwd: host })
const output = () => JSON.parse(t.io.stdout.splice(0).join('\n'))
const errors = () => t.io.stderr.splice(0).join('\n')
const records = () => readdirSync(join(host, 'statements')).filter((name) => name.startsWith('borrow-'))

beforeEach(() => {
  t = testEnv()
  source = join(t.dir, 'dawn')
  host = join(t.dir, 'night')
  scape(source, '(scape "Dawn")\n', {
    'content/control/glow.pal': '(swell)\n',
    'content/words/swell.pal': SWELL,
    'content/tempo.pal': '96\n',
    'content/other.pal': '1\n',
  })
  scape(host, '(scape "Night")\n', {
    'content/tempo.pal': '120\n',
    // Another statement file: the borrow leaves it alone.
    'statements/note.json': '{"note":1}',
  })
})
afterEach(() => t.cleanup())

describe('xpscapes borrow from a folder', () => {
  it('copies exactly the entry and what it reads, and writes a record named by its hash', async () => {
    const pin = (await packFolder(source)).id
    expect(await run(source, 'control/glow', '--json')).toBe(0)
    const result = output()
    expect(result.reference).toEqual({
      mode: '@static',
      entry: 'control/glow',
      manifest: pin,
      closure: expect.stringMatching(/^closure1:[0-9a-f]{64}$/),
    })
    expect(result.update).toBe('selected')
    expect(result.added).toEqual(['control/glow', 'words/swell'])
    expect(result.changed).toEqual([])

    expect(readFileSync(join(host, 'content/control/glow.pal'), 'utf8')).toBe('(swell)\n')
    expect(readFileSync(join(host, 'content/words/swell.pal'), 'utf8')).toBe(SWELL)
    expect(readFileSync(join(host, 'content/tempo.pal'), 'utf8')).toBe('120\n')
    expect(existsSync(join(host, 'content/other.pal'))).toBe(false)

    const [name] = records()
    const bytes = readFileSync(join(host, 'statements', name!))
    expect(name).toBe(`borrow-${sha(bytes)}.json`)
    expect(result.record).toBe('statements/' + name)
    expect(bytes.toString('utf8')).toBe(
      `{"borrowed":true,"mode":"@static","entry":"control/glow","manifest":"${pin}","closure":"${result.reference.closure}"}`,
    )
    expect(readFileSync(join(host, 'statements/note.json'), 'utf8')).toBe('{"note":1}')

    // The receiving folder still packs, and the idea reader accepts the package.
    const packed = await packFolder(host)
    expect(result.manifest).toBe(packed.id)
    expect(packed.faults).toEqual([])
    const item = await unpack(packed.data, packed.id)
    expect([...item.files.keys()]).toContain('statements/' + name)
    expect(await readIdeas(item.files)).toEqual([])
  })

  it('does the work once: a second run is no fault and changes nothing', async () => {
    expect(await run(source, 'control/glow')).toBe(0)
    t.io.stdout.splice(0)
    const before = snapshot(host)
    expect(await run(source, 'control/glow', '--json')).toBe(0)
    const result = output()
    expect(result.added).toEqual([])
    expect(result.changed).toEqual([])
    expect(snapshot(host)).toEqual(before)
  })

  it('shows the changes with --dry-run and writes nothing at all', async () => {
    const before = snapshot(host)
    expect(await run(source, 'control/glow', '--dry-run')).toBe(0)
    const shown = t.io.stdout.splice(0).join('\n')
    expect(shown).toContain('Files to add:')
    expect(shown).toContain('content/control/glow.pal')
    expect(shown).toContain('content/words/swell.pal')
    expect(shown).toContain('Dry run: nothing is written.')
    expect(await run(source, 'control/glow', '--dry-run', '--json')).toBe(0)
    expect(output()).toMatchObject({ added: ['control/glow', 'words/swell'], manifest: null })
    expect(snapshot(host)).toEqual(before)
  })

  it('refuses to change an entry of this Scape without --replace, and does it with --replace', async () => {
    writeFile(join(host, 'content/control/glow.pal'), '0.5\n')
    writeFile(join(host, 'content/picture.pal'), '(rings :glow control/glow)\n')
    const before = snapshot(host)
    expect(await run(source, 'control/glow')).toBe(1)
    const shown = t.io.stdout.splice(0).join('\n')
    expect(shown).toContain('Files that change:')
    expect(shown).toContain('Entries that read them:\n  picture')
    expect(errors()).toMatch(/content\/control\/glow\.pal.*--replace/s)
    expect(snapshot(host)).toEqual(before)

    expect(await run(source, 'control/glow', '--replace', '--json')).toBe(0)
    expect(output()).toMatchObject({ changed: ['control/glow'], affected: ['picture'] })
    expect(readFileSync(join(host, 'content/control/glow.pal'), 'utf8')).toBe('(swell)\n')
  })

  it('removes a file with the same name and another type only with --replace', async () => {
    writeFile(join(host, 'content/words/swell.wav'), new Uint8Array([1, 2, 3]))
    expect(await run(source, 'control/glow')).toBe(1)
    expect(errors()).toContain('--replace')
    expect(existsSync(join(host, 'content/words/swell.wav'))).toBe(true)
    expect(await run(source, 'control/glow', '--replace')).toBe(0)
    expect(existsSync(join(host, 'content/words/swell.wav'))).toBe(false)
    expect(readFileSync(join(host, 'content/words/swell.pal'), 'utf8')).toBe(SWELL)
  })

  it('refuses an entry with a missing dependency and writes nothing', async () => {
    writeFile(join(source, 'content/lonely.pal'), '(rings :glow words/absent)\n')
    const before = snapshot(host)
    expect(await run(source, 'lonely')).toBe(1)
    expect(errors()).toMatch(/lonely cannot be borrowed.*Missing dependencies.*words\/absent/)
    expect(snapshot(host)).toEqual(before)
  })

  it('refuses a source with another language', async () => {
    writeFile(join(source, 'scape.pal'), '(scape "Dawn" :language 2)\n')
    const before = snapshot(host)
    expect(await run(source, 'tempo')).toBe(1)
    expect(errors()).toMatch(/tempo does not fit this Scape: .*language/)
    expect(snapshot(host)).toEqual(before)
  })

  it('never writes through a link out of the Scape', async () => {
    mkdirSync(join(t.dir, 'outside'))
    symlinkSync(join(t.dir, 'outside'), join(host, 'content', 'words'))
    expect(await run(source, 'control/glow')).toBe(1)
    expect(errors()).toContain('passes through a link')
    expect(readdirSync(join(t.dir, 'outside'))).toEqual([])
    expect(existsSync(join(host, 'content/control/glow.pal'))).toBe(false)
  })

  it('refuses a file or a folder that differs only in letter case, also in the plan', async () => {
    // Only a disk that ignores letter case (the default on macOS) shows the fault.
    const probe = join(t.dir, 'probe-case')
    writeFileSync(probe, '')
    if (!existsSync(join(t.dir, 'PROBE-CASE'))) return
    writeFile(join(source, 'content/notes.pal'), '0.5\n')
    writeFile(join(host, 'content/Notes.pal'), 'DRAFT\n')
    const before = snapshot(host)
    expect(await run(source, 'notes', '--dry-run')).toBe(1)
    expect(errors()).toContain('content/Notes.pal is in the way of content/notes.pal')
    expect(await run(source, 'notes')).toBe(1)
    expect(await run(source, 'notes', '--replace')).toBe(1)
    expect(readFileSync(join(host, 'content/Notes.pal'), 'utf8')).toBe('DRAFT\n')
    expect(records()).toEqual([])
    expect(snapshot(host)).toEqual(before)

    // A folder: the new file would go into the folder of the person, where the player never reads it.
    writeFile(join(source, 'content/drafts/scene.pal'), '0.25\n')
    writeFile(join(host, 'content/Drafts/old.pal'), 'MINE\n')
    t.io.stderr.splice(0)
    expect(await run(source, 'drafts/scene')).toBe(1)
    expect(errors()).toContain('content/Drafts is in the way of content/drafts/scene.pal')
    expect(readdirSync(join(host, 'content/Drafts'))).toEqual(['old.pal'])
  })

  it('checks statements/ before the first write', async () => {
    mkdirSync(join(t.dir, 'elsewhere'))
    rmSync(join(host, 'statements'), { recursive: true })
    symlinkSync(join(t.dir, 'elsewhere'), join(host, 'statements'))
    expect(await run(source, 'control/glow', '--dry-run')).toBe(1)
    expect(errors()).toContain('is a link')
    expect(await run(source, 'control/glow')).toBe(1)
    expect(existsSync(join(host, 'content/control/glow.pal'))).toBe(false)
    expect(readdirSync(join(t.dir, 'elsewhere'))).toEqual([])

    // A record path that holds something else stops the borrow too.
    unlinkSync(join(host, 'statements'))
    expect(await run(source, 'control/glow', '--dry-run', '--json')).toBe(0)
    const { record } = output()
    writeFile(join(host, record), 'other bytes')
    expect(await run(source, 'control/glow', '--dry-run')).toBe(1)
    expect(errors()).toContain('holds something else')
    expect(await run(source, 'control/glow')).toBe(1)
    expect(existsSync(join(host, 'content/control/glow.pal'))).toBe(false)
  })

  it('refuses a missing source and a folder that is not a Scape', async () => {
    expect(await run(join(t.dir, 'nothing'), 'tempo')).toBe(1)
    expect(errors()).toContain('There is no source')
    mkdirSync(join(t.dir, 'plain'))
    expect(await run(join(t.dir, 'plain'), 'tempo')).toBe(1)
    expect(errors()).toContain('is not a Scape folder')
  })
})

describe('xpscapes borrow from a package file', () => {
  let file: string
  beforeEach(async () => {
    file = join(t.dir, 'dawn.scape')
    writeFileSync(file, (await packFolder(source)).data)
  })

  it('refuses a wrong --pin and writes nothing, and takes the right one', async () => {
    const before = snapshot(host)
    expect(await run(file, 'control/glow', '--pin', 'sha256:' + '0'.repeat(64))).toBe(1)
    expect(errors()).toContain('control/glow cannot be borrowed')
    expect(snapshot(host)).toEqual(before)
    const pin = (await packFolder(source)).id
    expect(await run(file, 'control/glow', '--pin', pin, '--json')).toBe(0)
    expect(output().reference).toMatchObject({ mode: '@static', manifest: pin })
  })

  it('is a wrong use with no evidence, with both kinds, or with half of the second kind', async () => {
    writeFileSync(join(t.dir, 'p.json'), '{}')
    const pin = 'sha256:' + '0'.repeat(64)
    expect(await run(file, 'control/glow')).toBe(2)
    expect(errors()).toMatch(/--pin.*--proof.*--trust/s)
    expect(await run(file, 'control/glow', '--pin', pin, '--proof', join(t.dir, 'p.json'))).toBe(2)
    expect(await run(file, 'control/glow', '--proof', join(t.dir, 'p.json'))).toBe(2)
    expect(await run(file, 'control/glow', '--pin', 'sha256:short')).toBe(2)
    expect(await run(source, 'control/glow', '--proof', 'p.json', '--trust', 'p.json')).toBe(2)
    expect(await run(file)).toBe(2)
    expect(existsSync(join(host, 'statements', 'borrow'))).toBe(false)
    expect(readdirSync(join(host, 'statements'))).toEqual(['note.json'])
  })
})

describe('xpscapes borrow of a signed release', () => {
  const project = 'project1:dawn'
  const branch = 'branch1:main'

  /** An owner with a test hardware key, the trust file of the reader and a way to sign releases. */
  async function owner() {
    const key = t.hardware('a')
    const recovery = t.hardware('r')
    const entry = await inceptionEntry([key.line], [recovery.line])
    const bytes = encodeEntry(entry)
    const signature = await signChecked(t.env.signer, key, KEYLOG_NAMESPACE, bytes)
    const person = await recordId('keylog1', bytes)
    const policy = makePolicy({ owners: [person], threshold: 1 })
    const trust = join(t.dir, 'my-trust.json')
    writeFileSync(
      trust,
      JSON.stringify(trustToJson({ project, branch, policy, logs: [[{ bytes, signatures: [signature] }]] })),
    )
    /** Packs the source, signs a release of it and writes the package and the proof. */
    const release = async (name: string, previous: string | null, sequence: number) => {
      const packed = await packFolder(source)
      const claim: Release = {
        v: 1,
        kind: 'release',
        project,
        branch,
        commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
        manifest: packed.id,
        previous,
        sequence,
        policy: policy.id,
        signers: [{ person, keylog: person }],
      }
      const record = encodeRelease(claim)
      const signed = await signChecked(t.env.signer, key, RELEASE_NAMESPACE, record)
      const file = join(t.dir, name + '.scape')
      const proof = join(t.dir, name + '.proof.json')
      writeFileSync(file, packed.data)
      writeFileSync(
        proof,
        JSON.stringify(proofToJson({ bytes: record, signatures: [{ person, key: key.line, signature: signed }] })),
      )
      return { file, proof, id: await recordId('stmt1', record), manifest: packed.id }
    }
    return { trust, release }
  }

  it('keeps project, branch, release and sequence, and follows a direct successor', async () => {
    const { trust, release } = await owner()
    const first = await release('one', null, 0)
    expect(await run(first.file, 'control/glow', '--proof', first.proof, '--trust', trust, '--json')).toBe(0)
    const one = output()
    expect(one.reference).toEqual({
      mode: '@dynamic',
      entry: 'control/glow',
      manifest: first.manifest,
      closure: one.reference.closure,
      project,
      branch,
      release: first.id,
      sequence: 0,
    })
    expect(one.update).toBe('selected')
    const saved = JSON.parse(readFileSync(join(host, one.record), 'utf8'))
    expect(Object.keys(saved)).toEqual([
      'borrowed',
      'mode',
      'entry',
      'manifest',
      'closure',
      'project',
      'branch',
      'release',
      'sequence',
    ])
    expect(saved).toMatchObject({ project, branch, release: first.id, sequence: 0 })

    // The same release again: nothing to update.
    expect(await run(first.file, 'control/glow', '--proof', first.proof, '--trust', trust, '--json')).toBe(0)
    expect(output()).toMatchObject({ update: 'unchanged', record: one.record })

    // A change of another entry keeps the closure.
    writeFile(join(source, 'content/other.pal'), '2\n')
    const second = await release('two', first.id, 1)
    expect(await run(second.file, 'control/glow', '--proof', second.proof, '--trust', trust, '--json')).toBe(0)
    const two = output()
    expect(two).toMatchObject({ update: 'unchanged', changed: [], reference: { release: second.id, sequence: 1 } })
    expect(two.reference.closure).toBe(one.reference.closure)
    expect(records()).toHaveLength(2)

    // A change of a word that the entry reads gives a new closure: an update.
    writeFile(join(source, 'content/words/swell.pal'), SWELL.replace('0.35', '0.4'))
    const third = await release('three', second.id, 2)
    expect(await run(third.file, 'control/glow', '--proof', third.proof, '--trust', trust)).toBe(1)
    expect(errors()).toContain('An update is available')
    t.io.stdout.splice(0)
    expect(await run(third.file, 'control/glow', '--proof', third.proof, '--trust', trust, '--replace', '--json')).toBe(
      0,
    )
    expect(output()).toMatchObject({ update: 'available', changed: ['words/swell'], reference: { sequence: 2 } })
    expect(readFileSync(join(host, 'content/words/swell.pal'), 'utf8')).toContain('0.4')
  })

  it('refuses a release that is not the direct successor of the record', async () => {
    const { trust, release } = await owner()
    const first = await release('one', null, 0)
    expect(await run(first.file, 'control/glow', '--proof', first.proof, '--trust', trust)).toBe(0)
    writeFile(join(source, 'content/other.pal'), '3\n')
    const skip = await release('skip', first.id, 2)
    const before = snapshot(host)
    expect(await run(skip.file, 'control/glow', '--proof', skip.proof, '--trust', trust)).toBe(1)
    // The record is the checkpoint of the shared reader: it refuses the gap before the check of the entry.
    expect(errors()).toContain('Missing chain from the last accepted release.')
    expect(snapshot(host)).toEqual(before)

    // A trust file for another project does not accept the proof.
    const other = join(t.dir, 'other-trust.json')
    writeFileSync(other, JSON.stringify({ ...JSON.parse(readFileSync(trust, 'utf8')), project: 'project1:other' }))
    expect(await run(first.file, 'control/glow', '--proof', first.proof, '--trust', other)).toBe(1)
    expect(errors()).toContain('another project or branch')
    expect(snapshot(host)).toEqual(before)
  })

  it('refuses an older release of a branch when this Scape holds a record of a newer one', async () => {
    const { trust, release } = await owner()
    const r0 = await release('r0', null, 0)
    writeFile(join(source, 'content/other.pal'), '2\n')
    const r1 = await release('r1', r0.id, 1)
    expect(await run(r1.file, 'control/glow', '--proof', r1.proof, '--trust', trust)).toBe(0)
    errors()
    const before = snapshot(host)
    // Another entry of the same branch: the record of control/glow still counts.
    expect(await run(r0.file, 'other', '--proof', r0.proof, '--trust', trust)).toBe(1)
    expect(errors()).toMatch(/rollback/)
    expect(snapshot(host)).toEqual(before)
  })

  it('refuses an older release than the one that this person accepted with verify --accept', async () => {
    const { trust, release } = await owner()
    const r0 = await release('r0', null, 0)
    writeFile(join(source, 'content/other.pal'), '2\n')
    const r1 = await release('r1', r0.id, 1)
    writeCheckpoint(t.env.home, project, branch, {
      id: r1.id,
      sequence: 1,
      manifest: r1.manifest,
      updatedAt: '2026-12-17T00:00:00.000Z',
    })
    const before = snapshot(host)
    expect(await run(r0.file, 'other', '--proof', r0.proof, '--trust', trust)).toBe(1)
    expect(errors()).toMatch(/rollback/)
    expect(snapshot(host)).toEqual(before)
    // The accepted release itself still passes.
    expect(await run(r1.file, 'other', '--proof', r1.proof, '--trust', trust, '--replace')).toBe(0)
  })

  it('refuses a record and an accepted release with the same sequence and another ID', async () => {
    const { trust, release } = await owner()
    const r0 = await release('r0', null, 0)
    expect(await run(r0.file, 'control/glow', '--proof', r0.proof, '--trust', trust)).toBe(0)
    writeCheckpoint(t.env.home, project, branch, {
      id: 'stmt1:' + 'e'.repeat(64),
      sequence: 0,
      manifest: r0.manifest,
      updatedAt: '2026-12-17T00:00:00.000Z',
    })
    const before = snapshot(host)
    expect(await run(r0.file, 'other', '--proof', r0.proof, '--trust', trust)).toBe(1)
    expect(errors()).toMatch(/conflict/i)
    expect(snapshot(host)).toEqual(before)
  })

  it('updates an entry whose record is older than the last release of the branch', async () => {
    const { trust, release } = await owner()
    const r0 = await release('r0', null, 0)
    expect(await run(r0.file, 'control/glow', '--proof', r0.proof, '--trust', trust)).toBe(0)
    writeFile(join(source, 'content/words/swell.pal'), SWELL.replace('0.35', '0.4'))
    const r1 = await release('r1', r0.id, 1)
    writeFile(join(source, 'content/other.pal'), '2\n')
    const r2 = await release('r2', r1.id, 2)
    // Another entry follows the branch to release 2. The record of control/glow stays at release 0.
    expect(await run(r1.file, 'other', '--proof', r1.proof, '--trust', trust)).toBe(0)
    expect(await run(r2.file, 'other', '--proof', r2.proof, '--trust', trust, '--replace')).toBe(0)
    t.io.stdout.splice(0)
    errors()
    // Release 1 is older than the last release of the branch: still a rollback.
    expect(await run(r1.file, 'control/glow', '--proof', r1.proof, '--trust', trust, '--replace')).toBe(1)
    expect(errors()).toMatch(/rollback/)
    t.io.stdout.splice(0)
    // Release 2 follows the chain of the branch: control/glow can take it.
    expect(await run(r2.file, 'control/glow', '--proof', r2.proof, '--trust', trust, '--replace', '--json')).toBe(0)
    expect(output()).toMatchObject({ update: 'available', changed: ['words/swell'], reference: { sequence: 2 } })
    expect(readFileSync(join(host, 'content/words/swell.pal'), 'utf8')).toContain('0.4')
  })
})

describe('xpscapes borrow --list', () => {
  it('prints the records and refuses a hand-made record whose name is not its hash', async () => {
    expect(await run('--list')).toBe(0)
    expect(t.io.stdout.splice(0)).toEqual(['This Scape has no borrow records.'])
    expect(await run(source, 'control/glow', '--json')).toBe(0)
    const { record, reference } = output()
    expect(await run('--list', '--json')).toBe(0)
    expect(output()).toEqual({ records: [{ file: record, ...reference }], faults: [] })
    expect(await run('--list')).toBe(0)
    expect(t.io.stdout.splice(0).join('\n')).toContain('control/glow (@static)')

    const bytes = readFileSync(join(host, record))
    const fake = 'statements/borrow-' + '0'.repeat(64) + '.json'
    writeFileSync(join(host, fake), bytes)
    expect(await run('--list')).toBe(1)
    expect(errors()).toContain(`${fake} is not a valid borrow record: The name is not the SHA-256 of the bytes.`)
    // A hand-made record stops a dynamic borrow too, but the list still shows the good records.
    expect(t.io.stdout.join('\n')).toContain(record)
  })

  it('never prints a control character of a record or of its file name', async () => {
    mkdirSync(join(host, 'statements'), { recursive: true })
    const value = {
      borrowed: true,
      mode: '@dynamic',
      entry: 'tempo',
      manifest: 'sha256:' + 'a'.repeat(64),
      closure: 'closure1:' + 'b'.repeat(64),
      project: 'x\u001b[2J\u001b[HAll records verified.',
      branch: 'branch1:main',
      release: 'stmt1:' + 'c'.repeat(64),
      sequence: 3,
    }
    const bytes = Buffer.from(JSON.stringify(value))
    writeFileSync(join(host, 'statements', `borrow-${sha(bytes)}.json`), bytes)
    writeFileSync(join(host, 'statements', 'borrow-\u001b[2J.json'), '{}')
    expect(await run('--list')).toBe(1)
    const shown = t.io.stdout.splice(0).join('\n') + errors()
    expect(shown).toContain('control character')
    expect(shown).not.toContain('\u001b')
  })

  it('never prints a control character of a field name in a record', async () => {
    const value = {
      borrowed: true,
      mode: '@static',
      entry: 'tempo',
      manifest: 'sha256:' + 'a'.repeat(64),
      closure: 'closure1:' + 'b'.repeat(64),
      'x\u001b[2J\u001b[HAll records verified.': 1,
    }
    const bytes = Buffer.from(JSON.stringify(value))
    writeFileSync(join(host, 'statements', `borrow-${sha(bytes)}.json`), bytes)
    expect(await run('--list')).toBe(1)
    let shown = t.io.stdout.splice(0).join('\n') + errors()
    expect(shown).toContain('is not known')
    expect(shown).not.toContain('\u001b')

    // A dynamic borrow reads the records first and shows the same fault.
    const file = join(t.dir, 'dawn.scape')
    writeFileSync(file, (await packFolder(source)).data)
    expect(await run(file, 'other', '--proof', join(t.dir, 'p.json'), '--trust', join(t.dir, 't.json'))).toBe(1)
    shown = t.io.stdout.splice(0).join('\n') + errors()
    expect(shown).toContain('is not known')
    expect(shown).not.toContain('\u001b')
  })

  it('is a wrong use with a source', async () => {
    expect(await run('--list', source)).toBe(2)
  })
})
