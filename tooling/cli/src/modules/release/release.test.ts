import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hasMlDsa } from '../../deps.ts'
import { start } from '../../main.ts'
import { addContact, git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { checkpointFile, type Identity } from '../identity/_repo/home.ts'
import { readProjectFile } from '../scape/_repo/folder.ts'
import { policyId } from '../scape/_schemas/project.ts'
import { jsonText } from '../shared/_services/files.ts'
import { trustToJson } from './_schemas/proof.ts'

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
      ...(me.hybrid ? { requiredSuites: ['ssh-mldsa44-ed25519@openssh.com'] } : {}),
    })
    expect(project.policy!.id).toBe(policyId(project.policy!))
    const proof = JSON.parse(readFileSync(signed.proof, 'utf8'))
    expect(Object.keys(proof)).toEqual(['bytes', 'signatures'])
    expect(proof.signatures.map((s: { key: string }) => s.key.split(' ')[0])).toEqual([
      'sk-ssh-ed25519@openssh.com',
      ...(me.hybrid ? ['ssh-mldsa44-ed25519@openssh.com'] : []),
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
    writeFileSync(trust, jsonText(trustToJson({ ...facts, logs: [me.log] })))
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust, '--json')).toBe(0)
    expect(json()).toMatchObject({ status: 'verified' })
    writeFileSync(trust, jsonText(trustToJson({ ...facts, logs: [] })))
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust)).toBe(3)
    expect(t.takeErr()).toMatch(/^cannot verify: /)
    writeFileSync(trust, jsonText(trustToJson({ ...facts, project: 'project1:other', logs: [me.log] })))
    expect(await run(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust)).toBe(1)
    expect(t.takeErr()).toContain('another project')
  })

  it('never lets a project ID of a trust file name a folder outside the private folder', async () => {
    const signed = await sign()
    const project = readProjectFile(root)!
    const trust = join(t.dir, 'odd-trust.json')
    writeFileSync(
      trust,
      jsonText(trustToJson({ project: '..', branch: '..', policy: project.policy!, logs: [me.log] })),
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
      JSON.stringify({ ...project, policy: { ...project.policy, owners: [me.config.person, stranger] } }),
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
    expect(readProjectFile(root)!.policy).toMatchObject({ owners: [me.config.person, you.config.person], threshold: 2 })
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
      approved: [me.config.person, you.config.person],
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

  it('refuses a co-owner whose key log the author does not hold', async () => {
    rmSync(join(t.env.home, 'contacts'), { recursive: true })
    expect(await run(root, 'sign', '--owner', you.config.person, '--with', you.config.person)).toBe(1)
    expect(t.takeErr()).toContain('do not have the key log')
  })
})
