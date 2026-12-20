/** The cases that the review of the tool found. Each one failed before its fix. */
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RELEASE_NAMESPACE, encodeRelease, policyOrder, readWorkTree } from '../../deps.ts'
import { start } from '../../main.ts'
import { addContact, git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { checkpointFile, deviceKeys, readCheckpoint, writeCheckpoint, type Identity } from '../identity/_repo/home.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { readProjectFile, writeProjectFile } from '../scape/_repo/folder.ts'
import { makePolicy } from '../scape/_schemas/project.ts'
import { jsonText } from '../shared/_services/files.ts'
import { nextRelease } from './_domain/release.ts'
import { proofToJson, trustToJson } from './_schemas/proof.ts'

let t: TestEnv
let other: TestEnv
let me: Identity
let you: Identity
let root: string

beforeEach(async () => {
  t = testEnv()
  other = testEnv()
  me = await makeIdentity(t)
  you = await makeIdentity(other)
  addContact(t.env.home, you)
  addContact(other.env.home, me)
  root = makeScape(t, 'night-walk').root
})
afterEach(() => {
  t.cleanup()
  other.cleanup()
})

type Signed = { release: string; sequence: number; manifest: string; package: string; proof: string; complete: boolean }
const mine = (cwd: string, ...argv: string[]) => start(argv, { ...t.env, cwd })
const theirs = (cwd: string, ...argv: string[]) => start(argv, { ...other.env, cwd })

async function sign(...more: string[]): Promise<Signed> {
  expect(await mine(root, 'sign', '--json', ...more)).toBe(0)
  t.takeErr()
  return JSON.parse(t.takeOut()) as Signed
}
function edit(value: string) {
  writeFileSync(join(root, 'content', 'tempo.pal'), value)
  git(t, root, 'commit', '-q', '-am', 'Change')
}
const accept = async (s: Signed) => {
  expect(await mine(root, 'verify', s.package, '--proof', s.proof, '--accept')).toBe(0)
  t.takeOut()
}
const ONE = 'policy1:' + '1'.repeat(64)
const sample = (n: number, id = 'a') => ({
  id: 'stmt1:' + id.repeat(64),
  sequence: n,
  manifest: 'sha256:' + 'b'.repeat(64),
  updatedAt: '2027-01-02T03:04:05.000Z',
  policy: ONE,
  rotation: null,
  segment: null,
})

describe('the checkpoint of a branch', () => {
  it('moves only forward', () => {
    writeCheckpoint(t.env.home, 'project1:p', 'branch1:main', sample(2))
    expect(() => writeCheckpoint(t.env.home, 'project1:p', 'branch1:main', sample(1))).toThrow('older')
    expect(() => writeCheckpoint(t.env.home, 'project1:p', 'branch1:main', sample(2, 'c'))).toThrow('conflict')
    writeCheckpoint(t.env.home, 'project1:p', 'branch1:main', sample(3))
    expect(readCheckpoint(t.env.home, 'project1:p', 'branch1:main')).toMatchObject({
      sequence: 3,
      project: 'project1:p',
      branch: 'branch1:main',
      policy: ONE,
    })
  })

  it('is read only for its own project, also where a disk mixes up the case of letters or the ID is long', () => {
    writeCheckpoint(t.env.home, 'PROJECT1:ABC', 'BRANCH1:MAIN', sample(3))
    expect(readCheckpoint(t.env.home, 'project1:abc', 'branch1:main')).toBeUndefined()
    expect(readCheckpoint(t.env.home, 'PROJECT1:ABC', 'BRANCH1:MAIN')).toMatchObject({ sequence: 3 })
    const long = 'project1:' + 'я'.repeat(200)
    expect(readCheckpoint(t.env.home, long, '..')).toBeUndefined()
    writeCheckpoint(t.env.home, long, '..', sample(1))
    expect(readCheckpoint(t.env.home, long, '..')).toMatchObject({ sequence: 1 })
    expect(checkpointFile(t.env.home, long, '..').startsWith(join(t.env.home, 'releases') + sep)).toBe(true)
    // A file that someone put in the place of another project is refused.
    const file = checkpointFile(t.env.home, 'project1:p', 'branch1:main')
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...sample(9), project: 'project1:q', branch: 'branch1:main' }))
    expect(() => readCheckpoint(t.env.home, 'project1:p', 'branch1:main')).toThrow('another project')
  })

  it('refuses a file with a field missing or of the wrong form', () => {
    const file = checkpointFile(t.env.home, 'project1:p', 'branch1:main')
    mkdirSync(join(file, '..'), { recursive: true })
    const whole = { ...sample(1), project: 'project1:p', branch: 'branch1:main' }
    for (const field of ['id', 'sequence', 'manifest', 'updatedAt', 'project', 'branch', 'policy', 'rotation']) {
      const { [field]: _gone, ...rest } = whole as Record<string, unknown>
      writeFileSync(file, JSON.stringify(rest))
      expect(() => readCheckpoint(t.env.home, 'project1:p', 'branch1:main'), field).toThrow(
        `The file ${file} has a field that this program does not know, or lacks one.`,
      )
    }
    writeFileSync(file, JSON.stringify({ ...whole, policy: '' }))
    expect(() => readCheckpoint(t.env.home, 'project1:p', 'branch1:main')).toThrow('policy')
    writeFileSync(file, JSON.stringify(whole))
    expect(readCheckpoint(t.env.home, 'project1:p', 'branch1:main')).toEqual(whole)
  })
})

describe('xpscapes verify, after the review', () => {
  it('refuses an older release although an old trust file names an older checkpoint', async () => {
    const r0 = await sign()
    await accept(r0)
    edit('100\n')
    const r1 = await sign()
    await accept(r1)
    edit('101\n')
    const r2 = await sign()
    await accept(r2)
    const project = readProjectFile(root)!
    const trust = join(t.dir, 'old-trust.json')
    writeFileSync(
      trust,
      jsonText(
        trustToJson({
          changes: [],
          follow: [],
          root: null,
          heads: [],
          project: project.project,
          branch: project.branch,
          policy: project.policy!,
          logs: [me.log],
          checkpoint: { id: r0.release, sequence: 0, rotation: null, segment: null },
        }),
      ),
    )
    expect(await mine(t.dir, 'verify', r1.package, '--proof', r1.proof, '--trust', trust, '--accept')).toBe(1)
    expect(t.takeErr()).toContain('rollback')
    expect(readCheckpoint(t.env.home, project.project, project.branch)).toMatchObject({ id: r2.release, sequence: 2 })
  })

  it('needs the trust file of the reader in a folder of a project that the reader does not own', async () => {
    // A stranger prepares a folder: their own policy, their own release.
    const theirRoot = makeScape(other, 'their-work').root
    expect(await theirs(theirRoot, 'sign', '--json')).toBe(0)
    const signed = JSON.parse(other.takeOut()) as Signed
    const copy = join(t.dir, 'their-work')
    cpSync(theirRoot, copy, { recursive: true })
    const pack = join(copy, 'releases', signed.package.split(sep).at(-1)!)
    const proof = join(copy, 'releases', signed.proof.split(sep).at(-1)!)
    expect(await mine(copy, 'verify', pack, '--proof', proof, '--accept')).toBe(2)
    expect(t.takeErr()).toContain('not yours')
  })

  it('never lets a release under other owners follow a release that the reader accepted', async () => {
    const r0 = await sign()
    await accept(r0)
    const project = readProjectFile(root)!
    // The stranger names the project of the reader, makes the reader a co-owner, and builds on release 0.
    const policy = makePolicy({ owners: [you.config.person, me.config.person], threshold: 1 })
    const theirRoot = makeScape(other, 'trap', undefined, {
      project: project.project,
      branch: project.branch,
      policy,
    }).root
    writeCheckpoint(other.env.home, project.project, project.branch, {
      id: r0.release,
      sequence: 0,
      manifest: r0.manifest,
      updatedAt: 'x',
      policy: policy.id,
      rotation: null,
      segment: null,
    })
    // The folder of the other owners holds neither the package nor the proof of release 0, so the command
    // cannot list the changes since it.
    expect(await theirs(theirRoot, 'sign', '--json', '--allow-unlisted')).toBe(0)
    const trap = JSON.parse(other.takeOut()) as Signed
    expect(trap.sequence).toBe(1)
    const copy = join(t.dir, 'trap')
    cpSync(theirRoot, copy, { recursive: true })
    const pack = join(copy, 'releases', trap.package.split(sep).at(-1)!)
    const proof = join(copy, 'releases', trap.proof.split(sep).at(-1)!)
    expect(await mine(copy, 'verify', pack, '--proof', proof, '--accept')).toBe(1)
    expect(t.takeErr()).toContain(
      'does not agree with the changes of owners. Move it away, then run xpscapes verify --accept',
    )
    expect(readCheckpoint(t.env.home, project.project, project.branch)).toMatchObject({ id: r0.release })
    // The next release of the reader still follows their own release 0.
    edit('97\n')
    expect((await sign()).sequence).toBe(1)
  })

  it('answers cannot verify for a gap, and invalid for a second release with the same number', async () => {
    const r0 = await sign()
    await accept(r0)
    edit('100\n')
    const r1a = await sign()
    // The same number again, with other content: move the first proof away and sign once more.
    renameSync(r1a.proof, join(t.dir, 'r1a.proof.json'))
    const r1aProof = join(t.dir, 'r1a.proof.json')
    edit('200\n')
    const r1b = await sign()
    expect(r1b.sequence).toBe(1)
    await accept(r1b)
    edit('300\n')
    const r2 = await sign()

    // A reader with their own trust file accepted release 0 only.
    const trust = join(other.dir, 'trust.json')
    const project = readProjectFile(root)!
    const facts = { project: project.project, branch: project.branch, policy: project.policy! }
    writeFileSync(
      trust,
      jsonText(trustToJson({ changes: [], follow: [], root: null, heads: [], ...facts, logs: [me.log] })),
    )
    const reader = (...argv: string[]) => theirs(other.dir, 'verify', ...argv, '--trust', trust)
    expect(await reader(r0.package, '--proof', r0.proof, '--accept')).toBe(0)
    other.takeOut()
    expect(await reader(r2.package, '--proof', r2.proof, '--json')).toBe(3)
    expect(JSON.parse(other.takeOut())).toMatchObject({ status: 'cannot verify', accepted: false })
    expect(other.takeErr()).toContain('not the next one')
    expect(await reader(r1a.package, '--proof', r1aProof, '--accept')).toBe(0)
    other.takeOut()
    expect(await reader(r1b.package, '--proof', r1b.proof)).toBe(1)
    expect(other.takeErr()).toContain('conflict')
  })

  it('refuses a policy whose owners or threshold were changed by hand under the old ID', async () => {
    const signed = await sign('--owner', you.config.person, '--with', you.config.person)
    expect(signed.complete).toBe(false)
    const file = join(root, 'xpscapes.json')
    const project = JSON.parse(readFileSync(file, 'utf8'))
    // One approval of two: with the threshold set to 1 under the same ID, the release would pass.
    writeFileSync(file, JSON.stringify({ ...project, policy: { ...project.policy, threshold: 1 } }))
    expect(await mine(root, 'verify', signed.package, '--proof', signed.proof)).toBe(1)
    expect(t.takeErr()).toContain('changed by hand')
    const trust = join(t.dir, 'edited-trust.json')
    writeFileSync(
      trust,
      JSON.stringify({
        project: project.project,
        branch: project.branch,
        policy: { ...project.policy, threshold: 1 },
        logs: [],
        changes: [],
        follow: [],
        root: null,
        heads: [],
      }),
    )
    expect(await mine(t.dir, 'verify', signed.package, '--proof', signed.proof, '--trust', trust)).toBe(1)
    expect(t.takeErr()).toContain('Policy ID does not match the hash of its owners')
  })

  it('prints one JSON value for each answer', async () => {
    const r0 = await sign()
    const bytes = readFileSync(r0.package)
    bytes[bytes.length - 1]! ^= 1
    const damaged = join(t.dir, 'damaged.scape')
    writeFileSync(damaged, bytes)
    expect(await mine(t.dir, 'verify', damaged, '--json')).toBe(1)
    expect(JSON.parse(t.takeOut())).toMatchObject({ status: 'invalid', accepted: false })
    expect(await mine(t.dir, 'verify', join(t.dir, 'absent.scape'), '--json')).toBe(1)
    expect(JSON.parse(t.takeOut()).status).toBe('invalid')
    expect(await mine(root, 'verify', r0.package, '--proof', join(t.dir, 'absent.json'), '--json')).toBe(1)
    expect(JSON.parse(t.takeOut()).status).toBe('invalid')
  })
})

describe('xpscapes sign, after the review', () => {
  it('refuses a Scape inside a larger repository', async () => {
    const parent = join(t.dir, 'everything')
    const inner = join(parent, 'art', 'night')
    mkdirSync(join(inner, 'content'), { recursive: true })
    mkdirSync(join(parent, 'private'))
    writeFileSync(join(parent, 'private', 'tax.txt'), 'secret')
    writeFileSync(join(inner, 'scape.pal'), '(scape "Night")\n')
    writeFileSync(join(inner, 'content', 'tempo.pal'), '96\n')
    writeProjectFile(inner, { v: 1, project: 'project1:n', branch: 'branch1:main', repo: 'night.git' })
    git(t, parent, 'init', '-q', '-b', 'main')
    git(t, parent, 'add', '-A')
    git(t, parent, 'commit', '-q', '-m', 'All')
    expect(await mine(inner, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('inside a larger Git repository')
    expect(readProjectFile(inner)!.policy).toBeUndefined()
  })

  it('finds a packed file that Git ignores, and a file of the commit that is gone', async () => {
    writeFileSync(join(root, '.gitignore'), 'content/draft.pal\n')
    writeFileSync(join(root, 'content', 'draft.pal'), '1\n')
    git(t, root, 'add', '-A')
    git(t, root, 'commit', '-q', '-m', 'Ignore the draft')
    expect(await mine(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('\n  new content/draft.pal\n')
    rmSync(join(root, 'content', 'draft.pal'))
    rmSync(join(root, 'content', 'band', 'keys.pal'))
    expect(await mine(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('\n  missing content/band/keys.pal\n')
    expect(await mine(root, 'sign', '--allow-dirty')).toBe(0)
  })

  it('takes the owners before the first release, also when the project file has a policy, and never after', async () => {
    const project = readProjectFile(root)!
    writeProjectFile(root, { ...project, policy: makePolicy({ owners: [me.config.person], threshold: 1 }) })
    git(t, root, 'commit', '-q', '-am', 'Policy')
    const signed = await sign('--owner', you.config.person, '--with', you.config.person)
    expect(signed.complete).toBe(false)
    expect(readProjectFile(root)!.policy).toMatchObject({
      owners: policyOrder([me.config.person, you.config.person]),
      threshold: 2,
    })
    expect(await mine(root, 'sign', '--owner', 'keylog1:' + 'ab'.repeat(32))).toBe(2)
    expect(t.takeErr()).toContain('has a release already')
  })

  it('writes no policy when the first sign is refused', async () => {
    writeFileSync(join(root, 'content', 'tempo.pal'), '1\n')
    expect(await mine(root, 'sign', '--owner', you.config.person)).toBe(1)
    expect(readProjectFile(root)!.policy).toBeUndefined()
  })

  it('refuses a release folder that is a link', async () => {
    const away = join(t.dir, 'away')
    mkdirSync(away)
    const { symlinkSync } = await import('node:fs')
    symlinkSync(away, join(root, 'releases'))
    expect(await mine(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('link')
  })
})

describe('the second owner, after the review', () => {
  let copy: string
  const inCopy = (...argv: string[]) => theirs(copy, ...argv)
  const local = (file: string) => join(copy, 'releases', file.split(sep).at(-1)!)
  /** The second owner approves the proof `<name>.proof.json` of the package `tree.scape`. */
  const approve = (name: string) =>
    inCopy('sign', '--proof', local(name + '.proof.json'), '--package', local('tree.scape'))

  /** The second owner gets a fresh copy of the project folder. */
  function share(): void {
    copy = join(other.dir, 'night-walk')
    rmSync(copy, { recursive: true, force: true })
    cpSync(root, copy, { recursive: true })
  }
  /** The author makes the first release with the second owner named. */
  async function shared(): Promise<Signed> {
    const signed = await sign('--owner', you.config.person, '--with', you.config.person)
    share()
    return signed
  }

  it('refuses options of a new release, and answers a second run with JSON', async () => {
    const signed = await shared()
    const pair = ['--proof', local(signed.proof), '--package', local(signed.package)]
    for (const option of [['--threshold', '1'], ['--allow-dirty'], ['--allow-faults']])
      expect(await inCopy('sign', ...pair, ...option)).toBe(2)
    other.takeErr()
    expect(await inCopy('sign', ...pair, '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({ complete: true, changed: true })
    expect(await inCopy('sign', ...pair, '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({ complete: true, changed: false })
  })

  it('tells an author with one approval of two to send the proof on, not to sign again', async () => {
    const signed = await shared()
    const argv = ['publish', signed.package, '--proof', signed.proof, '--node', 'http://127.0.0.1:9']
    expect(await mine(root, ...argv)).toBe(1)
    const said = t.takeErr()
    expect(said).toContain('1 of 2 owners approved it')
    expect(said).toContain('sign --proof')
    expect(said).not.toContain('Sign the release again')
  })

  it('is told to accept the releases between, not to refuse a good release', async () => {
    const r0 = await shared()
    const pair0 = ['--proof', local(r0.proof), '--package', local(r0.package)]
    expect(await inCopy('sign', ...pair0)).toBe(0)
    expect(other.takeOut()).toContain('--accept')
    expect(await inCopy('verify', local(r0.package), '--proof', local(r0.proof), '--accept')).toBe(0)
    // The author takes the complete proof back, accepts release 0, and makes two more releases.
    cpSync(local(r0.proof), r0.proof)
    await accept(r0)
    edit('100\n')
    const r1 = await sign('--with', you.config.person)
    share()
    expect(await inCopy('sign', '--proof', local(r1.proof), '--package', local(r1.package))).toBe(0)
    cpSync(local(r1.proof), r1.proof)
    await accept(r1)
    edit('101\n')
    const r2 = await sign('--with', you.config.person)
    share()
    other.takeErr()
    // The second owner approved release 1 and did not accept it: release 2 is a gap for them.
    expect(await inCopy('sign', '--proof', local(r2.proof), '--package', local(r2.package))).toBe(1)
    const said = other.takeErr()
    expect(said).toContain('verify')
    expect(said).toContain('--accept')
    expect(said).not.toContain('Do not approve')
    expect(await inCopy('verify', local(r1.package), '--proof', local(r1.proof), '--accept')).toBe(0)
    expect(await inCopy('sign', '--proof', local(r2.proof), '--package', local(r2.package))).toBe(0)
  })

  it('refuses a release under a new policy after a release that it accepted', async () => {
    const r0 = await shared()
    expect(await inCopy('sign', '--proof', local(r0.proof), '--package', local(r0.package))).toBe(0)
    expect(await inCopy('verify', local(r0.package), '--proof', local(r0.proof), '--accept')).toBe(0)
    const project = readProjectFile(root)!
    // The author turns 2 of 2 into "one is enough", with a correct new ID, and signs release 1 alone.
    // The tool refuses that for the author too, so the author writes the new policy into their own checkpoint.
    cpSync(local(r0.proof), r0.proof)
    await accept(r0)
    const policy = makePolicy({ ...project.policy!, owners: [...project.policy!.owners], threshold: 1 })
    writeProjectFile(root, { ...project, policy })
    git(t, root, 'commit', '-q', '-am', 'One is enough')
    expect(await mine(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain(
      'does not agree with the changes of owners. Move it away, then run xpscapes verify --accept',
    )
    const file = checkpointFile(t.env.home, project.project, project.branch)
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), policy: policy.id }))
    const r1 = await sign()
    expect(r1.complete).toBe(true)
    share()
    expect(await inCopy('verify', local(r1.package), '--proof', local(r1.proof), '--accept')).toBe(1)
    expect(other.takeErr()).toContain(
      'does not agree with the changes of owners. Move it away, then run xpscapes verify --accept',
    )
    expect(readCheckpoint(other.env.home, project.project, project.branch)).toMatchObject({ id: r0.release })
  })

  it('moves a reader on the other side of a split to the release that ends it, and refuses a fork', async () => {
    const r0 = await sign()
    await accept(r0)
    edit('100\n')
    const r1a = await sign()
    const r1aProof = join(t.dir, 'r1a.proof.json')
    renameSync(r1a.proof, r1aProof)
    edit('200\n')
    const r1b = await sign()
    expect(r1b.sequence).toBe(1)
    const project = readProjectFile(root)!
    const policy = project.policy!
    // A release 2 that the author makes by hand: after r1a, and with `resolves` when it ends the split.
    async function byHand(name: string, extra: { resolves?: [string, string] }) {
      const release = {
        ...nextRelease({
          project: project.project,
          branch: project.branch,
          commit: { algorithm: 'sha1' as const, id: git(t, root, 'rev-parse', 'HEAD') },
          sourceTree: (await readWorkTree(root, 'HEAD')).tree,
          manifest: r1b.manifest,
          checkpoint: { id: r1a.release, sequence: 1 },
          fields: { policy: policy.id },
          signers: [{ person: me.config.person, keylog: me.state.head }],
        }),
        ...extra,
      }
      const bytes = encodeRelease(release)
      const signatures = []
      for (const key of deviceKeys(me))
        signatures.push({
          person: me.config.person,
          key: key.line,
          signature: await signChecked(t.env.signer, key, RELEASE_NAMESPACE, bytes),
        })
      const file = join(t.dir, name + '.proof.json')
      writeFileSync(file, jsonText(proofToJson({ bytes, signatures })))
      return file
    }
    const fork = await byHand('fork', {})
    const end = await byHand('end', { resolves: [r1a.release, r1b.release] })

    // A reader on the side of r1b.
    const trust = join(other.dir, 'trust.json')
    writeFileSync(
      trust,
      jsonText(
        trustToJson({
          changes: [],
          follow: [],
          root: null,
          heads: [],
          project: project.project,
          branch: project.branch,
          policy,
          logs: [me.log],
        }),
      ),
    )
    const reader = (...argv: string[]) => theirs(other.dir, 'verify', ...argv, '--trust', trust)
    expect(await reader(r0.package, '--proof', r0.proof, '--accept')).toBe(0)
    expect(await reader(r1b.package, '--proof', r1b.proof, '--accept')).toBe(0)
    other.takeOut()
    other.takeErr()
    expect(await reader(r1b.package, '--proof', fork, '--accept', '--json')).toBe(1)
    expect(JSON.parse(other.takeOut())).toMatchObject({ status: 'invalid', accepted: false })
    expect(other.takeErr()).toContain('it follows another release')
    expect(readCheckpoint(other.env.home, project.project, project.branch)).toMatchObject({ id: r1b.release })
    expect(await reader(r1b.package, '--proof', end, '--accept', '--json')).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({ status: 'verified', freshness: 'resolved', accepted: true })
    expect(readCheckpoint(other.env.home, project.project, project.branch)).toMatchObject({ sequence: 2 })
  }, 120_000)

  it('approves the release that ends a split in the second form, and refuses a fork and a jump', async () => {
    await shared()
    const project = readProjectFile(root)!
    const policy = project.policy!
    const pack = join(root, 'releases')
    expect(await mine(root, 'pack', '--out', join(pack, 'split.scape'), '--json')).toBe(0)
    const manifest = JSON.parse(t.takeOut()).manifest as string
    const theirs1 = 'stmt1:' + 'a'.repeat(64)
    const mine1 = 'stmt1:' + 'b'.repeat(64)
    // The second owner accepted release 1 `mine1`. The author made release 2 after the other release 1.
    writeCheckpoint(other.env.home, project.project, project.branch, {
      ...sample(1, 'b'),
      policy: policy.id,
      rotation: null,
      segment: null,
    })
    async function byHand(name: string, sequence: number, extra: { resolves?: [string, string] }) {
      const release = {
        ...nextRelease({
          project: project.project,
          branch: project.branch,
          commit: { algorithm: 'sha1' as const, id: git(t, root, 'rev-parse', 'HEAD') },
          sourceTree: (await readWorkTree(root, 'HEAD')).tree,
          manifest,
          checkpoint: { id: theirs1, sequence: sequence - 1 },
          fields: { policy: policy.id },
          signers: [
            { person: me.config.person, keylog: me.state.head },
            { person: you.config.person, keylog: you.state.head },
          ],
        }),
        ...extra,
      }
      const bytes = encodeRelease(release)
      const signatures = []
      for (const key of deviceKeys(me))
        signatures.push({
          person: me.config.person,
          key: key.line,
          signature: await signChecked(t.env.signer, key, RELEASE_NAMESPACE, bytes),
        })
      writeFileSync(join(pack, name + '.proof.json'), jsonText(proofToJson({ bytes, signatures })))
    }
    await byHand('fork', 2, {})
    await byHand('jump', 3, {})
    await byHand('end', 2, { resolves: [theirs1, mine1] })
    share()
    const scape = local('split.scape')
    expect(await inCopy('sign', '--proof', local('fork.proof.json'), '--package', scape, '--json')).toBe(1)
    expect(other.takeErr()).toContain('it follows another release. Do not approve it.')
    expect(await inCopy('sign', '--proof', local('jump.proof.json'), '--package', scape, '--json')).toBe(1)
    expect(other.takeErr()).toContain('it skips releases.')
    expect(
      await inCopy('sign', '--proof', local('end.proof.json'), '--package', scape, '--json'),
      other.takeErr(),
    ).toBe(0)
    expect(JSON.parse(other.takeOut())).toMatchObject({ complete: true, changed: true })
  }, 120_000)

  it('answers cannot verify for a release under a newer policy version, and refuses version 1', async () => {
    await shared()
    const project = readProjectFile(root)!
    const policy = project.policy!
    const source = { algorithm: 'sha1' as const, id: git(t, root, 'rev-parse', 'HEAD') }
    const pack = join(root, 'releases')
    expect(await mine(root, 'pack', '--out', join(pack, 'odd.scape'), '--json')).toBe(0)
    const manifest = JSON.parse(t.takeOut()).manifest as string
    const release = {
      ...nextRelease({
        project: project.project,
        branch: project.branch,
        commit: source,
        sourceTree: (await readWorkTree(root, 'HEAD')).tree,
        manifest,
        fields: { policy: policy.id },
        signers: [
          { person: me.config.person, keylog: me.state.head },
          { person: you.config.person, keylog: you.state.head },
        ],
      }),
      policyVersion: 2,
    }
    const bytes = encodeRelease(release)
    const signatures = []
    for (const key of deviceKeys(me))
      signatures.push({
        person: me.config.person,
        key: key.line,
        signature: await signChecked(t.env.signer, key, RELEASE_NAMESPACE, bytes),
      })
    writeFileSync(join(pack, 'odd.proof.json'), jsonText(proofToJson({ bytes, signatures })))
    share()
    // No approval: the reader must get the change of the policy first. Exit code 3 is cannot verify.
    expect(await inCopy('sign', '--proof', local('odd.proof.json'), '--package', local('odd.scape'))).toBe(3)
    expect(other.takeErr()).toContain(
      'This computer cannot check this release: The release is under version 2 of the ownership policy. This ' +
        'reader knows the owners only up to version 1.',
    )

    // Version 1 has one form, the absent field: a release that names it is not a release.
    const one = encodeRelease({ ...release, policyVersion: 1 })
    const oneSignatures = []
    for (const key of deviceKeys(me))
      oneSignatures.push({
        person: me.config.person,
        key: key.line,
        signature: await signChecked(t.env.signer, key, RELEASE_NAMESPACE, one),
      })
    writeFileSync(join(pack, 'one.proof.json'), jsonText(proofToJson({ bytes: one, signatures: oneSignatures })))
    share()
    expect(await inCopy('sign', '--proof', local('one.proof.json'), '--package', local('odd.scape'))).toBe(1)
    expect(other.takeErr()).toContain('The record does not have the fields of a release.')
  })

  it('approves only a release whose source tree it computes again from the commit, and writes nothing else', async () => {
    await shared()
    const project = readProjectFile(root)!
    const policy = project.policy!
    const pack = join(root, 'releases')
    expect(await mine(root, 'pack', '--out', join(pack, 'tree.scape'), '--json')).toBe(0)
    const manifest = JSON.parse(t.takeOut()).manifest as string
    const head = git(t, root, 'rev-parse', 'HEAD')
    const right = (await readWorkTree(root, 'HEAD')).tree
    /** A release of the author with this source tree, or with none. */
    async function byHand(name: string, sourceTree: string | undefined) {
      const { sourceTree: _made, ...base } = nextRelease({
        project: project.project,
        branch: project.branch,
        commit: { algorithm: 'sha1' as const, id: head },
        sourceTree: right,
        manifest,
        fields: { policy: policy.id },
        signers: [
          { person: me.config.person, keylog: me.state.head },
          { person: you.config.person, keylog: you.state.head },
        ],
      })
      const bytes = encodeRelease(sourceTree === undefined ? base : { ...base, sourceTree })
      const signatures = []
      for (const key of deviceKeys(me))
        signatures.push({
          person: me.config.person,
          key: key.line,
          signature: await signChecked(t.env.signer, key, RELEASE_NAMESPACE, bytes),
        })
      writeFileSync(join(pack, name + '.proof.json'), jsonText(proofToJson({ bytes, signatures })))
    }
    const wrong = 'tree1:' + '3'.repeat(64)
    await byHand('wrong', wrong)
    await byHand('none', undefined)
    await byHand('right', right)
    share()
    for (const [name, said] of [
      ['wrong', `The release names the source tree ${wrong}, and commit ${head} gives ${right}. Do not approve it.`],
      [
        'none',
        'The release names no digest of its source tree. This tool writes one in each release. Ask its author to ' +
          'sign it again. Do not approve it.',
      ],
    ] as const) {
      const before = readFileSync(local(name + '.proof.json'), 'utf8')
      expect(await approve(name)).toBe(1)
      expect(other.takeErr()).toContain(said)
      expect(readFileSync(local(name + '.proof.json'), 'utf8')).toBe(before)
    }
    // A clone with no commit of the release: exit 3, nothing written.
    rmSync(join(copy, '.git'), { recursive: true })
    git(other, copy, 'init', '-q', '-b', 'main')
    git(other, copy, 'commit', '-q', '--allow-empty', '-m', 'Other')
    expect(await approve('right')).toBe(3)
    expect(other.takeErr()).toContain(
      `This computer does not have commit ${head}. Fetch the branch of the release, then approve it.`,
    )
    share()
    expect(await approve('right'), other.takeErr()).toBe(0)
  })

  it('signs nothing under a policy that needs attested keys', async () => {
    await shared()
    const project = readProjectFile(root)!
    const { id: _, ...content } = project.policy!
    writeFileSync(
      join(copy, 'xpscapes.json'),
      jsonText({ ...project, policy: makePolicy({ ...content, requireAttested: true }) }),
    )
    expect(await inCopy('sign', '--allow-dirty')).toBe(1)
    expect(other.takeErr()).toContain('needs attested keys')
  })
})
