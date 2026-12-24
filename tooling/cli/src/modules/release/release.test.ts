import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  LIVE_FOLDER,
  decodeRecord,
  encodeRelease,
  hasMlDsa,
  openLive,
  policyOrder,
  recordId,
  type Release,
} from '../../deps.ts'
import { start } from '../../main.ts'
import { addContact, git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { checkpointFile, loadIdentity, type Identity } from '../identity/_repo/home.ts'
import { readProjectFile } from '../scape/_repo/folder.ts'
import { policyId } from '../scape/_schemas/project.ts'
import { hasControl } from '../shared/_domain/plain.ts'
import { jsonText } from '../shared/_services/files.ts'
import { proofFromJson, proofToJson, trustToJson } from './_schemas/proof.ts'

/** Without ML-DSA in this Node the identity of the tests has no hybrid key. */
const mlDsa = await hasMlDsa()

let t: TestEnv
let me: Identity & { hybrid: unknown }
let root: string

beforeEach(async () => {
  t = testEnv()
  me = await makeIdentity(t)
  root = makeScape(t, 'night-walk').root
})
afterEach(() => t.cleanup())

const run = (cwd: string, ...argv: string[]) => start(argv, { ...t.env, cwd })
const json = () => JSON.parse(t.takeOut())

/** Signs the Scape and gives the printed result. */
async function sign(...more: string[]) {
  expect(await run(root, 'sign', '--json', ...more)).toBe(0)
  t.takeErr()
  return json() as {
    release: string
    sequence: number
    manifest: string
    package: string
    proof: string
    complete: boolean
  }
}

function edit(text: string) {
  writeFileSync(join(root, 'content', 'tempo.pal'), text)
  git(t, root, 'commit', '-q', '-am', 'Change')
}

describe('xpscapes sign and verify', () => {
  it('signs the first release with each key that it needs, and the reader verifies it', async () => {
    const signed = await sign()
    expect(signed).toMatchObject({ sequence: 0, complete: true })
    const project = readProjectFile(root)!
    expect(project.policy).toMatchObject({
      owners: [me.config.person],
      threshold: 1,
      ...(me.hybrid ? { requiredSuites: ['ssh-mldsa44-ed25519'] } : {}),
    })
    expect(project.policy!.id).toBe(policyId(project.policy!))
    const proof = JSON.parse(readFileSync(signed.proof, 'utf8'))
    expect(Object.keys(proof)).toEqual(['bytes', 'signatures'])
    expect(proof.signatures.map((s: { key: string }) => s.key.split(' ')[0])).toEqual([
      'sk-ssh-ed25519@openssh.com',
      ...(me.hybrid ? ['ssh-mldsa44-ed25519'] : []),
    ])
    expect(await run(root, 'verify', signed.package, '--proof', signed.proof, '--json')).toBe(0)
    expect(json()).toMatchObject({
      status: 'verified',
      release: signed.release,
      sequence: 0,
      manifest: signed.manifest,
      project: project.project,
      freshness: 'unknown',
      accepted: false,
    })
    // Nothing is remembered without --accept.
    expect(existsSync(checkpointFile(t.env.home, project.project, project.branch))).toBe(false)
  })

  it('names the last commit, and refuses files that are not in it', async () => {
    const signed = await sign()
    const record = Buffer.from(JSON.parse(readFileSync(signed.proof, 'utf8')).bytes, 'base64').toString('latin1')
    expect(record).toContain(git(t, root, 'rev-parse', 'HEAD'))
    writeFileSync(join(root, 'content', 'tempo.pal'), '120\n')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('content/tempo.pal')
    writeFileSync(join(root, 'content', 'new.pal'), '1\n')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('content/new.pal')
    expect(await run(root, 'sign', '--allow-dirty')).toBe(0)
  })

  it('refuses a folder with no commit and a Scape with a faulty entry', async () => {
    rmSync(join(root, '.git'), { recursive: true })
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('not in a Git repository')
    git(t, root, 'init', '-q', '-b', 'main')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('no commit yet')
    writeFileSync(join(root, 'content', 'picture.pal'), '(rings :count nothing-here)\n')
    git(t, root, 'add', '-A')
    git(t, root, 'commit', '-q', '-m', 'Fault')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('picture')
    expect(readdirSync(root)).not.toContain('releases')
    expect(await run(root, 'sign', '--allow-faults')).toBe(0)
  })

  it('writes nothing when the hardware key gives no PIN', async () => {
    t.setFlags('a', 0x01)
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('PIN')
    expect(existsSync(join(root, 'releases'))).toBe(false)
  })

  it('follows the chain of releases and refuses an older one after a newer one was accepted', async () => {
    const first = await sign()
    expect(await run(root, 'verify', first.package, '--proof', first.proof, '--accept', '--json')).toBe(0)
    expect(json()).toMatchObject({ freshness: 'unknown', accepted: true })
    edit('100\n')
    const second = await sign()
    expect(second.sequence).toBe(1)
    expect(await run(root, 'verify', second.package, '--proof', second.proof, '--json')).toBe(0)
    expect(json()).toMatchObject({ freshness: 'next', accepted: false })
    // Without --accept the author signs release 1 again, not release 2.
    rmSync(second.proof)
    expect((await sign()).sequence).toBe(1)
    expect(await run(root, 'verify', second.package, '--proof', second.proof, '--accept', '--json')).toBe(0)
    json()
    expect(await run(root, 'verify', second.package, '--proof', second.proof, '--json')).toBe(0)
    expect(json()).toMatchObject({ freshness: 'same' })
    expect(await run(root, 'verify', first.package, '--proof', first.proof)).toBe(1)
    expect(t.takeErr()).toContain('rollback')
    edit('101\n')
    const third = await sign()
    edit('102\n')
    expect(third.sequence).toBe(2)
    expect(await run(root, 'verify', third.package, '--proof', third.proof, '--accept')).toBe(0)
    t.takeOut()
    expect(await run(root, 'verify', second.package, '--proof', second.proof)).toBe(1)
  })

  it('never signs a proof file twice for one release', async () => {
    const first = await sign()
    git(t, root, 'commit', '-q', '-am', 'Policy')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain(first.proof)
  })

  it('says invalid for a changed package and a changed proof', async () => {
    const signed = await sign()
    const bytes = readFileSync(signed.package)
    bytes[bytes.length - 1]! ^= 1
    const damaged = join(t.dir, 'damaged.scape')
    writeFileSync(damaged, bytes)
    expect(await run(root, 'verify', damaged, '--proof', signed.proof)).toBe(1)
    expect(t.takeErr()).toMatch(/^invalid: /)
    expect(await run(root, 'verify', damaged)).toBe(1)
    t.takeErr()

    const proof = JSON.parse(readFileSync(signed.proof, 'utf8'))
    const forged = join(t.dir, 'forged.proof.json')
    const record = Buffer.from(proof.bytes, 'base64')
    record[record.length - 2]! ^= 1
    writeFileSync(forged, JSON.stringify({ ...proof, bytes: record.toString('base64') }))
    expect(await run(root, 'verify', signed.package, '--proof', forged)).toBe(1)
    expect(t.takeErr()).toMatch(/^invalid: /)
  })

  it.runIf(mlDsa)('says invalid when the post-quantum signature that the policy asks for is missing', async () => {
    const signed = await sign()
    const proof = JSON.parse(readFileSync(signed.proof, 'utf8'))
    expect(proof.signatures).toHaveLength(2)
    const stripped = join(t.dir, 'stripped.proof.json')
    writeFileSync(stripped, JSON.stringify({ ...proof, signatures: proof.signatures.slice(0, 1) }))
    expect(await run(root, 'verify', signed.package, '--proof', stripped)).toBe(1)
    expect(t.takeErr()).toContain('0 of 1 owners approved it')
  })

  it('checks a package alone, with and without a pin', async () => {
    const signed = await sign()
    expect(await run(t.dir, 'verify', signed.package, '--json')).toBe(0)
    expect(json()).toMatchObject({ status: 'whole', manifest: signed.manifest, pinMatched: false })
    expect(await run(t.dir, 'verify', signed.package, '--pin', signed.manifest, '--json')).toBe(0)
    expect(json()).toMatchObject({ pinMatched: true })
    expect(await run(t.dir, 'verify', signed.package, '--pin', 'sha256:' + '0'.repeat(64))).toBe(1)
    expect(await run(t.dir, 'verify', signed.package, '--pin', 'abc')).toBe(2)
    expect(await run(t.dir, 'verify', signed.package, '--accept')).toBe(2)
  })

  it('uses the trust file of the reader outside the project, and cannot verify without the key log', async () => {
    const signed = await sign()
    const project = readProjectFile(root)!
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof)).toBe(2)
    expect(t.takeErr()).toContain('--trust')
    const trust = join(t.dir, 'my-trust.json')
    const facts = { project: project.project, branch: project.branch, policy: project.policy! }
    writeFileSync(
      trust,
      jsonText(trustToJson({ changes: [], follow: [], root: null, heads: [], ...facts, logs: [me.log] })),
    )
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust, '--json')).toBe(0)
    expect(json()).toMatchObject({ status: 'verified' })
    // The private key logs are trusted before those of a trust file (policy-change.md, 'What a reader stores, and what
    // it never does'): a reader with no identity and no contact holds no key log of the owner.
    writeFileSync(trust, jsonText(trustToJson({ changes: [], follow: [], root: null, heads: [], ...facts, logs: [] })))
    const stranger = { ...t.env, cwd: t.dir, home: join(t.dir, 'stranger-home') }
    expect(await start(['verify', signed.package, '--proof', signed.proof, '--trust', trust], stranger)).toBe(3)
    expect(t.takeErr()).toMatch(/^cannot verify: /)
    writeFileSync(
      trust,
      jsonText(
        trustToJson({
          changes: [],
          follow: [],
          root: null,
          heads: [],
          ...facts,
          project: 'project1:other',
          logs: [me.log],
        }),
      ),
    )
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust)).toBe(1)
    expect(t.takeErr()).toContain('another project')
  })

  it('never lets a project ID of a trust file name a folder outside the private folder', async () => {
    const signed = await sign()
    const project = readProjectFile(root)!
    const trust = join(t.dir, 'odd-trust.json')
    writeFileSync(
      trust,
      jsonText(
        trustToJson({
          changes: [],
          follow: [],
          root: null,
          heads: [],
          project: '..',
          branch: '..',
          policy: project.policy!,
          logs: [me.log],
        }),
      ),
    )
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust, '--accept')).toBe(1)
    expect(t.takeErr()).toContain('another project')
    expect(existsSync(join(t.dir, 'checkpoint.json'))).toBe(false)
    expect(existsSync(join(t.env.home, 'checkpoint.json'))).toBe(false)
    expect(checkpointFile(t.env.home, '..', '..').startsWith(join(t.env.home, 'releases', 'sha256-'))).toBe(true)
  })

  it('refuses a policy that was changed by hand, and a key that is no device', async () => {
    await sign()
    const file = join(root, 'xpscapes.json')
    const project = JSON.parse(readFileSync(file, 'utf8'))
    const stranger = 'keylog1:' + 'ab'.repeat(32)
    writeFileSync(
      file,
      JSON.stringify({ ...project, policy: { ...project.policy, owners: policyOrder([me.config.person, stranger]) } }),
    )
    edit('99\n')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('changed by hand')
    writeFileSync(file, JSON.stringify(project))
    expect(await run(root, 'sign', '--key', t.software('agent').path)).toBe(1)
    expect(t.takeErr()).toContain('not a device key')
    expect(await run(root, 'sign', '--owner', stranger)).toBe(2)
  })
})

/** The name of a file, without its folder. */
const name = (file: string) => file.split('/').at(-1)!

describe('a release that two owners must approve', () => {
  let other: TestEnv
  let you: Identity
  let copy: string

  beforeEach(async () => {
    other = testEnv()
    you = await makeIdentity(other)
    addContact(t.env.home, you)
    addContact(other.env.home, me)
    copy = join(other.dir, 'night-walk')
  })
  afterEach(() => other.cleanup())

  const theirs = (...argv: string[]) => start(argv, { ...other.env, cwd: copy })

  it('is complete only after both approved the same bytes', async () => {
    const signed = await sign('--owner', you.config.person, '--with', you.config.person)
    expect(signed.complete).toBe(false)
    expect(readProjectFile(root)!.policy).toMatchObject({
      owners: policyOrder([me.config.person, you.config.person]),
      threshold: 2,
    })
    expect(await run(root, 'verify', signed.package, '--proof', signed.proof)).toBe(1)
    expect(t.takeErr()).toContain('1 of 2 owners approved it')

    // The second owner works in a copy of the project and approves the package that they checked.
    cpSync(root, copy, { recursive: true })
    const proof = join(copy, 'releases', signed.proof.split('/').at(-1)!)
    const pack = join(copy, 'releases', signed.package.split('/').at(-1)!)
    const before = JSON.parse(readFileSync(proof, 'utf8'))
    expect(await theirs('sign', '--proof', proof, '--package', pack, '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({
      complete: true,
      approved: policyOrder([me.config.person, you.config.person]),
    })
    const after = JSON.parse(readFileSync(proof, 'utf8'))
    expect(after.bytes).toBe(before.bytes)
    expect(after.signatures.slice(0, before.signatures.length)).toEqual(before.signatures)
    expect(await theirs('verify', pack, '--proof', proof, '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({ status: 'verified', release: signed.release })
    // A second run changes nothing.
    expect(await theirs('sign', '--proof', proof, '--package', pack)).toBe(0)
    expect(readFileSync(proof, 'utf8')).toBe(jsonText(after))
  })

  it('refuses before the key signs when the proof with the approval would hold more than 64 signatures', async () => {
    const signed = await sign('--owner', you.config.person, '--with', you.config.person)
    cpSync(root, copy, { recursive: true })
    const proof = join(copy, 'releases', signed.proof.split('/').at(-1)!)
    const pack = join(copy, 'releases', signed.package.split('/').at(-1)!)
    // The items of the author and copies of its first item, 64 in all: a proof holds at most 64 signatures, so a
    // reader still reads this one.
    const full = JSON.parse(readFileSync(proof, 'utf8')) as { signatures: unknown[] }
    const padded = [
      ...full.signatures,
      ...Array.from({ length: 64 - full.signatures.length }, () => full.signatures[0]),
    ]
    writeFileSync(proof, jsonText({ ...full, signatures: padded }))
    const text = readFileSync(proof, 'utf8')
    let touched = 0
    const signer = other.env.signer
    other.env.signer = {
      ...signer,
      sign: (...args) => {
        touched++
        return signer.sign(...args)
      },
    }
    expect(await theirs('sign', '--proof', proof, '--package', pack)).toBe(1)
    expect(other.takeErr()).toMatch(
      /The proof holds 64 signatures of other persons, and your approval adds \d\. A proof holds at most 64\. Nothing was signed\./,
    )
    expect(touched).toBe(0)
    expect(readFileSync(proof, 'utf8')).toBe(text)
  })

  it('never changes the approval of another owner: a text that is not in the one form counts for none', async () => {
    const signed = await sign('--owner', you.config.person, '--with', you.config.person)
    cpSync(root, copy, { recursive: true })
    const proof = join(copy, 'releases', name(signed.proof))
    const pack = join(copy, 'releases', name(signed.package))
    // A mail program wrote the approval of the first owner again with CR LF.
    const given = JSON.parse(readFileSync(proof, 'utf8'))
    const crlf = given.signatures[0].signature.replaceAll('\n', '\r\n')
    writeFileSync(proof, jsonText({ ...given, signatures: [{ ...given.signatures[0], signature: crlf }] }))
    const before = readFileSync(proof)
    expect(await theirs('sign', '--proof', proof, '--package', pack)).toBe(1)
    expect(other.takeErr()).toContain('No signature of a device of a known person is good.')
    expect(readFileSync(proof).equals(before)).toBe(true)
  })

  it('refuses an approval of another package, and of a release that does not name the second owner', async () => {
    const signed = await sign('--owner', you.config.person)
    cpSync(root, copy, { recursive: true })
    const proof = join(copy, 'releases', signed.proof.split('/').at(-1)!)
    const pack = join(copy, 'releases', signed.package.split('/').at(-1)!)
    expect(await theirs('sign', '--proof', proof, '--package', pack)).toBe(1)
    expect(other.takeErr()).toContain('does not name you')
    const bytes = readFileSync(pack)
    writeFileSync(join(copy, 'content', 'tempo.pal'), '55\n')
    expect(await start(['pack', '--out', 'other.scape'], { ...other.env, cwd: copy })).toBe(0)
    expect(await theirs('sign', '--proof', proof, '--package', join(copy, 'other.scape'))).toBe(1)
    expect(other.takeErr()).toContain('another package')
    expect(readFileSync(pack).equals(bytes)).toBe(true)
  })

  it('asks for a post-quantum signature only when each owner can give one', async () => {
    const third = testEnv()
    try {
      const plain = await makeIdentity(third, { hybrid: false })
      addContact(t.env.home, plain)
      expect(await run(root, 'sign', '--owner', plain.config.person, '--json')).toBe(0)
      expect(t.takeErr()).toContain('no post-quantum signature')
      expect(readProjectFile(root)!.policy!.requiredSuites).toBeUndefined()
    } finally {
      third.cleanup()
    }
  })

  it('approves an old release of a removed device of the author when the folder holds the releases up to a kept one', async () => {
    const r0 = await sign('--owner', you.config.person, '--threshold', '1', '--with', you.config.person)
    await accept(r0)
    edit('100\n')
    const r1 = await sign('--with', you.config.person)
    expect(r1.sequence).toBe(1)
    // The author removes the device a and keeps only release 1 by its ID. Release 1 names release 0.
    const hybrid = me.hybrid as { path: string } | undefined
    const rotate = [
      'rotate',
      '--with',
      join(t.dir, 'keys', 'paper'),
      '--key',
      t.hardware('c').path,
      ...(hybrid ? ['--pq', hybrid.path] : []),
      '--recovery',
      t.software('spare').path + '.pub',
      '--keep',
      r1.release,
    ]
    expect(await run(t.dir, ...rotate)).toBe(0)
    t.takeErr()
    t.takeOut()
    addContact(other.env.home, await loadIdentity(t.env.home))
    cpSync(root, copy, { recursive: true })
    const proof = join(copy, 'releases', name(r0.proof))
    const pack = join(copy, 'releases', name(r0.package))
    // The proof of release 0 alone: nothing proves that release 1 follows it.
    const alone = join(other.dir, 'alone')
    mkdirSync(alone)
    cpSync(proof, join(alone, name(r0.proof)))
    expect(await theirs('sign', '--proof', join(alone, name(r0.proof)), '--package', pack)).toBe(1)
    expect(other.takeErr()).toContain('No owner that you know approved this release')
    // Someone with no key adds 20 side chains after release 0 to the folder, each one longer than the real one.
    const first = proofFromJson(JSON.parse(readFileSync(proof, 'utf8'))).bytes
    for (let side = 0; side < 20; side++) {
      let before = { id: r0.release, record: decodeRecord(first) as unknown as Release }
      for (let step = 0; step < 3; step++) {
        const record: Release = {
          ...before.record,
          previous: before.id,
          sequence: before.record.sequence + 1,
          commit: { algorithm: 'sha1', id: (side.toString(16) + step).padStart(40, 'e') },
        }
        const bytes = encodeRelease(record)
        writeFileSync(
          join(copy, 'releases', `s${side}-${step}.proof.json`),
          jsonText(proofToJson({ bytes, signatures: [] })),
        )
        before = { id: await recordId('stmt1', bytes), record }
      }
    }
    // In the releases folder the proof of release 1 follows it.
    expect(await theirs('sign', '--proof', proof, '--package', pack, '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({
      release: r0.release,
      changed: true,
      complete: true,
      approved: policyOrder([me.config.person, you.config.person]),
    })
    other.takeErr()
    expect(await theirs('verify', pack, '--proof', proof, '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({ status: 'verified', release: r0.release })
  })

  it('refuses a co-owner whose key log the author does not hold', async () => {
    rmSync(join(t.env.home, 'contacts'), { recursive: true })
    expect(await run(root, 'sign', '--owner', you.config.person, '--with', you.config.person)).toBe(1)
    expect(t.takeErr()).toContain('do not have the key log')
  })
})

/** Remembers a release as the last one that the person accepted. */
async function accept(release: { package: string; proof: string }) {
  expect(await run(root, 'verify', release.package, '--proof', release.proof, '--accept')).toBe(0)
  t.takeOut()
}

/** Writes (or, for null, removes) files of the Scape and commits them. */
function commit(files: Record<string, string | Buffer | null>) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(root, path))
    else writeFileSync(join(root, path), text)
  }
  // The first release writes the ownership policy into xpscapes.json: the commit holds it too.
  git(t, root, 'add', '-A', 'content', 'scape.pal', 'xpscapes.json')
  git(t, root, 'commit', '-q', '-m', 'Change')
}

const live = () => openLive({ live: join(root, LIVE_FOLDER), content: join(root, 'content') })

describe('the list of changes before a key signs', () => {
  type Listed = { changes: Array<{ path: string; change: string; marks: string[] }> | null; manifest: string }

  /** Signs, and gives the result with the lines for the person. */
  async function signed(...more: string[]) {
    expect(await run(root, 'sign', '--json', ...more)).toBe(0)
    const err = t.takeErr()
    return { ...(json() as Listed & { package: string; proof: string; release: string }), err }
  }

  it('says that each file of the first release is new, lists them, and marks the release in the history', async () => {
    const first = await signed()
    expect(first.changes).toEqual([
      { path: 'content/band/keys.pal', change: 'added', marks: ['no record'] },
      { path: 'content/tempo.pal', change: 'added', marks: ['no record'] },
      { path: 'scape.pal', change: 'added', marks: [] },
    ])
    expect(first.err).toContain('each file is new: 3 files')
    expect(first.err).toContain('    added    content/tempo.pal  (no record)')
    expect(live().records()).toMatchObject([{ kind: 'release', name: first.release, manifest: first.manifest }])
  })

  it('lists a changed, an added and a removed entry and a media file since the accepted release', async () => {
    await accept(await signed())
    commit({
      'content/tempo.pal': '100\n',
      'content/new.pal': '1\n',
      'content/band/keys.pal': null,
      'content/sky.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    })
    const second = await signed()
    expect(second.changes!.map(({ path, change }) => [path, change])).toEqual([
      ['content/band/keys.pal', 'removed'],
      ['content/new.pal', 'added'],
      ['content/sky.png', 'added'],
      ['content/tempo.pal', 'changed'],
    ])
    expect(second.changes!.find((item) => item.path === 'content/sky.png')!.marks).toEqual([])
    expect(second.err).toContain('4 files since release 0 that you accepted')
    expect(second.err).toContain('old files from the package releases/')
    expect(second.err).toContain('    removed  content/band/keys.pal  (no record)')
  })

  it('reads the old files from the commit of the proof when the package is gone', async () => {
    const first = await signed()
    await accept(first)
    rmSync(first.package)
    commit({ 'content/tempo.pal': '100\n' })
    const second = await signed()
    expect(second.changes).toEqual([{ path: 'content/tempo.pal', change: 'changed', marks: ['no record'] }])
    expect(second.err).toContain('old files from Git commit sha1:')
  })

  it('refuses when the old files are not on this computer, unless --allow-unlisted', async () => {
    const first = await signed()
    await accept(first)
    rmSync(join(root, 'releases'), { recursive: true })
    commit({ 'content/tempo.pal': '100\n' })
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('are not on this computer')
    expect(existsSync(join(root, 'releases'))).toBe(false)
    const second = await signed('--allow-unlisted')
    expect(second.changes).toBeNull()
    expect(second.err).toContain('    file     content/tempo.pal')
    expect(await run(root, 'sign', '--proof', second.proof, '--package', second.package, '--allow-unlisted')).toBe(2)
  })

  it('refuses before any key signs and writes nothing, with planted packages and proofs that do not hold the old files', async () => {
    const first = await signed()
    await accept(first)
    rmSync(first.package)
    rmSync(first.proof)
    // A package with the usual name and other bytes, a package of another manifest, and a proof of another release.
    commit({ 'content/tempo.pal': '50\n' })
    const other = await signed('--allow-unlisted')
    writeFileSync(first.package, readFileSync(other.package))
    writeFileSync(first.proof, readFileSync(other.proof))
    commit({ 'content/tempo.pal': '100\n' })
    const before = readdirSync(join(root, 'releases')).toSorted()
    const history = readFileSync(join(root, LIVE_FOLDER, 'history.ndjson'), 'utf8')
    const project = readFileSync(join(root, 'xpscapes.json'), 'utf8')
    let calls = 0
    const signer = t.env.signer
    t.env.signer = { sign: (...argv) => (calls++, signer.sign(...argv)), holds: (key) => signer.holds(key) }
    expect(await run(root, 'sign', '--json')).toBe(1)
    expect(t.takeErr()).toContain('are not on this computer')
    expect(t.takeOut()).toBe('')
    expect(calls).toBe(0)
    expect(readdirSync(join(root, 'releases')).toSorted()).toEqual(before)
    expect(readFileSync(join(root, LIVE_FOLDER, 'history.ndjson'), 'utf8')).toBe(history)
    expect(readFileSync(join(root, 'xpscapes.json'), 'utf8')).toBe(project)
  })

  it('warns when the live folder takes no mark, and the release files are complete', async () => {
    mkdirSync(join(root, LIVE_FOLDER))
    chmodSync(join(root, LIVE_FOLDER), 0o555)
    try {
      const first = await signed()
      expect(first.err).toContain('Warning: the history in .scape-live/ has no mark of this release')
      expect(await run(root, 'verify', first.package, '--proof', first.proof)).toBe(0)
      t.takeOut()
    } finally {
      chmodSync(join(root, LIVE_FOLDER), 0o755)
    }
    rmSync(join(root, LIVE_FOLDER), { recursive: true })
    symlinkSync(t.dir, join(root, LIVE_FOLDER))
    commit({ 'content/tempo.pal': '100\n' })
    const second = await signed()
    expect(second.err).toContain('the live folder is not a plain folder')
    expect(existsSync(second.package) && existsSync(second.proof)).toBe(true)
    expect(existsSync(join(t.dir, 'history.ndjson'))).toBe(false)
  })

  it('lists each of 300 changed files', async () => {
    for (let i = 0; i < 300; i++) writeFileSync(join(root, 'content', `e${i}.pal`), `${i}\n`)
    commit({})
    await accept(await signed())
    for (let i = 0; i < 300; i++) writeFileSync(join(root, 'content', `e${i}.pal`), `${i + 1000}\n`)
    commit({})
    const second = await signed()
    expect(second.changes).toHaveLength(300)
    for (let i = 0; i < 300; i++) expect(second.err).toContain(`    changed  content/e${i}.pal`)
  })

  it('marks each entry from the history since the mark of the accepted release, as hints', async () => {
    live().writeEntry('tempo', '50', { via: 'tool', by: 'before' })
    commit({})
    await accept(await signed())
    live().writeEntry('tempo', '100', { via: 'tool', by: 'claude' })
    live().writeEntry('tempo', '101', { via: 'live', by: 'player' })
    live().writeEntry('tempo', '102', { via: 'tool', by: null })
    writeFileSync(join(root, 'content', 'new.pal'), '7\n')
    live().observeEntry('new')
    live().writeEntry('band/keys', '1', { via: 'live', by: 'codex' })
    writeFileSync(join(root, 'content', 'band', 'keys.pal'), '2\n')
    commit({})
    const second = await signed()
    expect(second.changes).toEqual([
      { path: 'content/band/keys.pal', change: 'changed', marks: ['label codex', 'no record'] },
      { path: 'content/new.pal', change: 'added', marks: ['file change'] },
      { path: 'content/tempo.pal', change: 'changed', marks: ['label claude', 'the player', 'no label'] },
    ])
    expect(second.err).toContain('    changed  content/tempo.pal  (label claude, the player, no label)')
    expect(second.err).not.toContain('label before')
  })

  it('gives the same list with a damaged history, and keeps a hostile line off the terminal', async () => {
    await accept(await signed())
    commit({ 'content/tempo.pal': '100\n' })
    const hash = 'sha256:' + createHash('sha256').update('100').digest('hex')
    const line = (by: string, text: string) =>
      JSON.stringify({
        v: 1,
        n: 50,
        time: '2026-12-17T00:00:00.000Z',
        kind: 'entry',
        name: 'tempo',
        before: null,
        after: hash,
        via: 'tool',
        by,
        text,
      })
    writeFileSync(
      join(root, LIVE_FOLDER, 'history.ndjson'),
      '\u0000\u001b[2J not json\n' + line('\u001b]0;evil\u0007\u001b[31m', '100') + '\n{"v":1',
      { flag: 'a' },
    )
    const second = await signed()
    expect(second.changes).toEqual([{ path: 'content/tempo.pal', change: 'changed', marks: ['no record'] }])
    for (const shown of second.err.split('\n')) expect(hasControl(shown)).toBe(false)
    expect(second.err).not.toContain('evil')
  })

  it('finds the record of an entry file that holds no text', async () => {
    await accept(await signed())
    // The control window writes an entry with no text when a person clears the code box.
    live().writeEntry('tempo', '', { via: 'live', by: 'player' })
    expect(readFileSync(join(root, 'content', 'tempo.pal'), 'utf8')).toBe('\n')
    commit({})
    const second = await signed('--allow-faults')
    expect(second.changes).toEqual([{ path: 'content/tempo.pal', change: 'changed', marks: ['the player'] }])
  })

  it('says no record for a history that lies about the text of the file', async () => {
    await accept(await signed())
    commit({ 'content/tempo.pal': '100\n' })
    const hash = 'sha256:' + createHash('sha256').update('100').digest('hex')
    // The mark of the first release is record 1. The lie is the next line, so its number is 2.
    const lie = {
      v: 1,
      n: 2,
      time: '2026-12-17T00:00:00.000Z',
      kind: 'entry',
      name: 'tempo',
      before: null,
      after: hash,
      via: 'tool',
      by: 'claude',
      text: '999',
    }
    writeFileSync(join(root, LIVE_FOLDER, 'history.ndjson'), JSON.stringify(lie) + '\n', { flag: 'a' })
    const second = await signed()
    expect(second.changes).toEqual([
      { path: 'content/tempo.pal', change: 'changed', marks: ['label claude', 'no record'] },
    ])
  })

  it('shows the list to the second owner, and warns when the old files are not there', async () => {
    const other = testEnv()
    try {
      const you = await makeIdentity(other)
      addContact(t.env.home, you)
      addContact(other.env.home, me)
      const copy = join(other.dir, 'night-walk')
      const theirs = (...argv: string[]) => start(argv, { ...other.env, cwd: copy })
      const r0 = await signed('--owner', you.config.person, '--with', you.config.person)
      cpSync(root, copy, { recursive: true })
      const inCopy = (file: string) => join(copy, 'releases', file.split('/').at(-1)!)
      expect(await theirs('sign', '--proof', inCopy(r0.proof), '--package', inCopy(r0.package), '--json')).toBe(0)
      expect(JSON.parse(other.takeOut()).changes).toHaveLength(3)
      expect(other.takeErr()).toContain('each file is new')
      expect(await theirs('verify', inCopy(r0.package), '--proof', inCopy(r0.proof), '--accept')).toBe(0)
      other.takeOut()
      await accept({ package: inCopy(r0.package), proof: inCopy(r0.proof) })

      commit({ 'content/tempo.pal': '100\n' })
      const r1 = await signed('--with', you.config.person)
      expect(r1.changes).toEqual([{ path: 'content/tempo.pal', change: 'changed', marks: ['no record'] }])
      cpSync(r1.package, inCopy(r1.package))
      cpSync(r1.proof, inCopy(r1.proof))
      // The second owner fetches the commit: the command computes its source tree again.
      git(other, copy, 'fetch', '-q', root, 'HEAD')
      expect(await theirs('sign', '--proof', inCopy(r1.proof), '--package', inCopy(r1.package), '--json')).toBe(0)
      expect(JSON.parse(other.takeOut()).changes).toEqual(r1.changes)
      expect(other.takeErr()).toContain('    changed  content/tempo.pal')

      // Without the old files the second owner gets a warning, not a refusal.
      rmSync(inCopy(r0.package))
      rmSync(inCopy(r0.proof))
      writeFileSync(inCopy(r1.proof), readFileSync(r1.proof))
      expect(await theirs('sign', '--proof', inCopy(r1.proof), '--package', inCopy(r1.package), '--json')).toBe(0)
      expect(JSON.parse(other.takeOut()).changes).toBeNull()
      expect(other.takeErr()).toContain('Warning: the files of release 0')
    } finally {
      other.cleanup()
    }
  })
})
