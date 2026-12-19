/** Attacks on `xpscapes contact` and on the key logs of co-owners: each test is a way to fool or hurt a person. */
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeRecord, encodeRecord, fingerprint, readPublicKey, type Value } from '../../deps.ts'
import { start } from '../../main.ts'
import { addContact, git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { contactFile } from '../identity/_repo/contacts.ts'
import { identityFiles, loadIdentity, type Identity } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'
import { hasControl } from '../shared/_domain/plain.ts'

let t: TestEnv
let other: TestEnv
let me: Identity
let you: Identity
let servers: Server[]

beforeEach(async () => {
  t = testEnv()
  other = testEnv()
  me = await makeIdentity(t)
  you = await makeIdentity(other)
  servers = []
})
afterEach(async () => {
  for (const server of servers) await new Promise((done) => server.close(done))
  t.cleanup()
  other.cleanup()
})

const mine = (...argv: string[]) => start(argv, t.env)
const online = (...argv: string[]) => start(argv, { ...t.env, fetch: globalThis.fetch })
const theirLog = () => identityFiles(other.env.home).keylog
const file = () => contactFile(t.env.home, you.config.person)
const stored = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>
/** Everything that the tool printed, as one text. A test reads it for control characters. */
const printed = () => t.takeOut() + '\n' + t.takeErr()
const ESC = '\u001b[2J\u001b[31m'

/** The other person replaces their hardware key `a` with `device`. */
async function theyRotate(device = 'c', keep: string[] = ['--keep-nothing']): Promise<Identity> {
  const key = (name: string) => join(other.dir, 'keys', name)
  const pq = existsSync(key('pq') + '.pub') ? ['--pq', key('pq')] : []
  const spare = other.software('spare-' + device)
  const argv = ['rotate', '--with', key('paper'), '--key', other.hardware(device).path, ...pq]
  const code = await start([...argv, '--recovery', spare.path + '.pub', ...keep], { ...other.env, cwd: other.dir })
  expect(code, other.io.stderr.join('\n')).toBe(0)
  other.takeErr()
  other.takeOut()
  return loadIdentity(other.env.home)
}

/** A stand-in for a node that answers each request with raw bytes. */
async function rawNode(answer: () => { status: number; body: string | Buffer; headers?: Record<string, string> }) {
  const server = createServer((_request, response) => {
    const { status, body, headers } = answer()
    response.writeHead(status, { 'content-type': 'application/json', ...headers })
    response.end(body)
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** The key log of the other person with a bad first entry: its suite holds escape characters. No key signs it. */
function poisonedLog() {
  const log = logToJson(you.log)
  const entry = decodeRecord(Buffer.from(log[0]!.bytes, 'base64')) as Record<string, Value>
  const bytes = encodeRecord({ ...entry, suites: [ESC + 'x'] })
  return [{ ...log[0]!, bytes: toBase64(bytes) }]
}

/** A contact in the form of the app, with the name that the person gave there. */
function fromApp(displayName: string) {
  mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
  const head = you.state.entries.at(-1)!
  writeFileSync(
    file(),
    JSON.stringify({
      person: you.config.person,
      personHex: you.config.person.slice('keylog1:'.length),
      displayName,
      head: you.state.head,
      seq: 0,
      devices: head.entry.devices,
      suites: head.entry.suites,
      log: logToJson(you.log),
      addedAt: '2026-12-01T00:00:00.000Z',
    }),
  )
}

const hex = () => you.config.person.slice('keylog1:'.length)

/** Two owners, threshold 1. The second owner makes release 1 with the old keys. */
async function setup() {
  addContact(t.env.home, you)
  addContact(other.env.home, me)
  const root = makeScape(t, 'night-walk').root
  const inRoot = (...argv: string[]) => start(argv, { ...t.env, cwd: root })
  expect(await inRoot('sign', '--owner', you.config.person, '--threshold', '1', '--json')).toBe(0)
  const first = JSON.parse(t.takeOut()) as { package: string; proof: string }
  t.takeErr()
  expect(await inRoot('verify', first.package, '--proof', first.proof, '--accept')).toBe(0)
  t.takeOut()
  git(t, root, 'commit', '-q', '-am', 'Name the second owner')
  const copy = join(other.dir, 'night-walk')
  cpSync(root, copy, { recursive: true })
  const inCopy = (...argv: string[]) => start(argv, { ...other.env, cwd: copy })
  const local = (path: string) => join(copy, 'releases', path.split(sep).at(-1)!)
  expect(await inCopy('verify', local(first.package), '--proof', local(first.proof), '--accept')).toBe(0)
  other.takeOut()
  writeFileSync(join(copy, 'content', 'tempo.pal'), '100\n')
  git(other, copy, 'commit', '-q', '-am', 'Change')
  expect(await inCopy('sign', '--json')).toBe(0)
  const second = JSON.parse(other.takeOut()) as { package: string; proof: string }
  other.takeErr()
  const pack = join(root, 'releases', second.package.split(sep).at(-1)!)
  const proof = join(root, 'releases', second.proof.split(sep).at(-1)!)
  cpSync(second.package, pack)
  cpSync(second.proof, proof)
  return { root, copy, inRoot, inCopy, pack, proof, second }
}

describe('a key log or a node that writes on the terminal', () => {
  it('prints no control character from a node that answers with text that is not JSON', async () => {
    const address = await rawNode(() => ({ status: 200, body: `${ESC}not json` }))
    expect(await online('contact', 'add', you.config.person, '--node', address, '--name', 'You')).toBe(1)
    const text = printed()
    expect(text).toContain('did not send a key log')
    expect(hasControl(text.replace(/\n/g, ' '))).toBe(false)
    expect(existsSync(file())).toBe(false)
  })

  it('prints no control character from a key log entry, from a file or from a node', async () => {
    const bad = join(t.dir, 'bad.json')
    writeFileSync(bad, JSON.stringify(poisonedLog()))
    expect(await mine('contact', 'add', bad, '--person', you.config.person, '--name', 'You')).toBe(1)
    let text = printed()
    expect(text).toContain('not valid at entry 0')
    expect(hasControl(text.replace(/\n/g, ' '))).toBe(false)

    const address = await rawNode(() => ({ status: 200, body: JSON.stringify({ log: poisonedLog() }) }))
    expect(await online('contact', 'add', you.config.person, '--node', address, '--name', 'You')).toBe(1)
    text = printed()
    expect(text).toContain('not valid at entry 0')
    expect(hasControl(text.replace(/\n/g, ' '))).toBe(false)
    expect(existsSync(file())).toBe(false)
  })

  it('refuses a redirect and an answer that is too large, and writes nothing', async () => {
    const away = await rawNode(() => ({ status: 302, body: '', headers: { location: 'http://127.0.0.1:9/x' } }))
    expect(await online('contact', 'add', you.config.person, '--node', away, '--name', 'You')).toBe(1)
    const large = await rawNode(() => ({ status: 200, body: Buffer.alloc(5 * 1024 * 1024, 0x20) }))
    expect(await online('contact', 'add', you.config.person, '--node', large, '--name', 'You')).toBe(1)
    expect(t.takeErr()).toContain('too large')
    expect(existsSync(file())).toBe(false)
  })
})

describe('a contact file that the companion app wrote', () => {
  it('keeps a long name of the app when the key log changes', async () => {
    const long = 'Ana '.repeat(2500)
    fromApp(long)
    expect(await mine('contact', 'list')).toBe(0)
    expect(t.takeOut().length).toBeLessThan(400)
    await theyRotate()
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    t.takeOut()
    expect(stored()).toMatchObject({ displayName: long, seq: 1 })
  })

  it('keeps a name of the app with escape characters as it is, and never prints them', async () => {
    const name = `Ana${ESC}`
    fromApp(name)
    expect(await mine('contact', 'show', you.config.person)).toBe(0)
    expect(hasControl(t.takeOut().replace(/\n/g, ' '))).toBe(false)
    await theyRotate()
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    expect(hasControl(printed().replace(/\n/g, ' '))).toBe(false)
    expect(stored()).toMatchObject({ displayName: name, seq: 1 })
  })

  it('makes the contacts folder private when it is there already', async () => {
    if (process.platform === 'win32') return
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    chmodSync(join(t.env.home, 'contacts'), 0o755)
    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You')).toBe(0)
    expect(statSync(join(t.env.home, 'contacts')).mode & 0o777).toBe(0o700)
    expect(statSync(file()).mode & 0o777).toBe(0o600)
    // The write leaves no part file.
    expect(readdirSync(join(t.env.home, 'contacts'))).toEqual([file().split(sep).at(-1)])
  })

  it('writes nothing when the key log is the same and the name is the same', async () => {
    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You')).toBe(0)
    const before = statSync(file())
    const text = readFileSync(file(), 'utf8')
    expect(await mine('contact', 'add', theirLog(), '--name', 'You')).toBe(0)
    expect(statSync(file()).ino).toBe(before.ino)
    expect(readFileSync(file(), 'utf8')).toBe(text)
  })
})

describe('a contact file that someone changed by hand', () => {
  it('trusts no contact that xpscapes contact list does not show', async () => {
    // A file name in upper case. On a file system that ignores case, the tool finds it under the ID.
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    writeFileSync(
      join(t.env.home, 'contacts', hex().toUpperCase() + '.json'),
      JSON.stringify({ displayName: 'Hidden', log: logToJson(you.log) }),
    )
    const listed = (await mine('contact', 'list', '--json')) === 0
    const shownInList = (JSON.parse(t.takeOut()) as { person: string }[]).some((c) => c.person === you.config.person)
    const shown = (await mine('contact', 'show', you.config.person)) === 0
    t.takeOut()
    t.takeErr()
    // The list and the trust agree: a contact is in both or in neither.
    expect(shown).toBe(shownInList && listed)
  })

  it('refuses the log of another person in a file, and a link in place of a file', async () => {
    const stranger = testEnv()
    try {
      const them = await makeIdentity(stranger)
      mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
      writeFileSync(file(), JSON.stringify({ person: you.config.person, displayName: 'You', log: logToJson(them.log) }))
      expect(await mine('contact', 'show', you.config.person)).toBe(1)
      expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You')).toBe(1)
      t.takeErr()
      // A link in place of the file.
      const elsewhere = join(t.dir, 'elsewhere.json')
      writeFileSync(elsewhere, JSON.stringify({ displayName: 'You', log: logToJson(you.log) }))
      const linked = contactFile(t.env.home, them.config.person)
      symlinkSync(elsewhere, linked)
      expect(await mine('contact', 'show', them.config.person)).toBe(1)
      expect(t.takeErr()).toContain('not a plain file')
      expect(await mine('contact', 'list')).toBe(1)
      t.takeOut()
    } finally {
      stranger.cleanup()
    }
  })

  it('refuses a file of 100 MB and a log of 10 000 entries without reading it all', async () => {
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    writeFileSync(file(), Buffer.alloc(100 * 1024 * 1024, 0x20))
    expect(await mine('contact', 'show', you.config.person)).toBe(1)
    expect(t.takeErr()).toContain('too large')
    const entry = logToJson(you.log)[0]!
    writeFileSync(file(), JSON.stringify({ displayName: 'You', log: Array.from({ length: 10_000 }, () => entry) }))
    expect(await mine('contact', 'show', you.config.person)).toBe(1)
    expect(t.takeErr()).toContain('too large')
    writeFileSync(file(), JSON.stringify({ displayName: 'You', log: Array.from({ length: 200 }, () => entry) }))
    expect(await mine('contact', 'show', you.config.person)).toBe(1)
    expect(t.takeErr()).toContain('at most 128')
  })
})

describe('xpscapes contact list', () => {
  it('skips a file that is no contact, shows a folder and a name in upper case as problems, and gives one JSON value', async () => {
    addContact(t.env.home, you)
    const folder = join(t.env.home, 'contacts')
    writeFileSync(join(folder, 'notes.txt'), 'hello')
    mkdirSync(join(folder, 'cd'.repeat(32) + '.json'))
    writeFileSync(join(folder, 'EF'.repeat(32) + '.json'), '{}')
    expect(await mine('contact', 'list', '--json')).toBe(1)
    const all = JSON.parse(t.takeOut()) as { person: string; problem?: string }[]
    const found = all.map((item) => `${item.person} ${item.problem === undefined}`)
    expect(found.toSorted()).toEqual(
      [`keylog1:${'cd'.repeat(32)} false`, `keylog1:${'ef'.repeat(32)} false`, `${you.config.person} true`].toSorted(),
    )
    expect(all.find((item) => item.person.endsWith('ef'.repeat(32)))?.problem).toContain('lower case')
  })
})

describe('the lines for a changed contact', () => {
  it('names each kept, new and removed key with its fingerprint', async () => {
    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You')).toBe(0)
    t.takeOut()
    await theyRotate('c')
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    const lines = t.takeOut().split('\n')
    const print = async (name: string) => {
      const line = readFileSync(join(other.dir, 'keys', name + '.pub'), 'utf8')
      return fingerprint(readPublicKey(line).blob)
    }
    expect(lines.find((line) => line.includes(' Remove '))).toContain(await print('a'))
    expect(lines.find((line) => line.includes(' New '))).toContain(await print('c'))
    if (existsSync(join(other.dir, 'keys', 'pq.pub')))
      expect(lines.find((line) => line.includes(' Keep '))).toContain(await print('pq'))
    expect(lines.join('\n')).toContain('removed key')
  })
})

describe('a co-owner who changed their keys: the old releases', () => {
  it('accepts an old release that the owner kept, and refuses one that the owner did not keep', async () => {
    const { copy, inRoot, inCopy, pack, proof, second } = await setup()
    // The change of keys keeps what this computer accepted. So the owner accepts their own release first.
    expect(await inCopy('verify', second.package, '--proof', second.proof, '--accept')).toBe(0)
    other.takeOut()
    await theyRotate('c', ['--keep-proofs', join(copy, 'releases')])
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    t.takeOut()
    expect(await inRoot('verify', pack, '--proof', proof), t.takeErr()).toBe(0)
    t.takeOut()
  })

  it('does not keep a release that the owner signed and did not accept, and says so before the key signs', async () => {
    const { copy, inRoot, pack, proof } = await setup()
    const key = (name: string) => join(other.dir, 'keys', name)
    const pq = existsSync(key('pq') + '.pub') ? ['--pq', key('pq')] : []
    const spare = other.software('spare-c')
    const argv = ['rotate', '--with', key('paper'), '--key', other.hardware('c').path, ...pq]
    const keep = ['--recovery', spare.path + '.pub', '--keep-proofs', join(copy, 'releases'), '--json']
    expect(await start([...argv, ...keep], { ...other.env, cwd: other.dir }), other.io.stderr.join('\n')).toBe(0)
    const said = other.takeErr()
    const summary = JSON.parse(other.takeOut()) as { kept: string[]; notKept: { reason: string }[] }
    // This computer accepted release 0 only. Release 1 is after it: the owner must accept it or name it.
    expect(summary.kept).toEqual([])
    expect(summary.notKept).toHaveLength(1)
    expect(said).toContain('Releases of removed devices that you do not keep: 1')
    expect(said).toContain('--accept')
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    t.takeOut()
    expect(await inRoot('verify', pack, '--proof', proof)).toBe(1)
    const refusal = t.takeErr()
    expect(refusal).toContain('invalid')
    // The reader gets a hint, with no claim that it is so.
    expect(refusal).toContain('The proof names a key that its owner removed from their key log later.')
  })

  it('refuses an old release of a removed key that the owner did not keep', async () => {
    const { inRoot, pack, proof } = await setup()
    await theyRotate('c', ['--keep-nothing'])
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    t.takeOut()
    expect(await inRoot('verify', pack, '--proof', proof)).toBe(1)
    expect(t.takeErr()).toContain('invalid')
  })

  it('lets the first owner sign --with the second owner after the change, and the second owner approve', async () => {
    const { root, copy, inRoot, inCopy, pack, proof, second } = await setup()
    expect(await inRoot('verify', pack, '--proof', proof, '--accept')).toBe(0)
    t.takeOut()
    expect(await inCopy('verify', second.package, '--proof', second.proof, '--accept')).toBe(0)
    other.takeOut()
    await theyRotate('c', ['--keep-nothing'])
    git(t, root, 'pull', '-q', copy, 'main')
    writeFileSync(join(root, 'content', 'tempo.pal'), '110\n')
    git(t, root, 'commit', '-q', '-am', 'Again')

    // With the old key log of the second owner, the release names a head that the owner left.
    expect(await inRoot('sign', '--with', you.config.person, '--json')).toBe(0)
    const stale = JSON.parse(t.takeOut()) as { package: string; proof: string }
    t.takeErr()
    const there = (path: string) => join(copy, 'releases', path.split(sep).at(-1)! + '.x')
    cpSync(stale.package, there(stale.package))
    cpSync(stale.proof, there(stale.proof))
    git(other, copy, 'pull', '-q', root, 'main')
    expect(await inCopy('sign', '--proof', there(stale.proof), '--package', there(stale.package))).toBe(1)
    expect(other.takeErr()).toContain('another head of your key log')

    // With the new key log, the second owner approves.
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    t.takeOut()
    rmRelease(stale)
    expect(await inRoot('sign', '--with', you.config.person, '--json')).toBe(0)
    const fresh = JSON.parse(t.takeOut()) as { package: string; proof: string }
    t.takeErr()
    cpSync(fresh.package, there(fresh.package))
    cpSync(fresh.proof, there(fresh.proof))
    expect(
      await inCopy('sign', '--proof', there(fresh.proof), '--package', there(fresh.package)),
      other.io.stderr.join('\n'),
    ).toBe(0)
    other.takeOut()
    other.takeErr()
    cpSync(there(fresh.proof), fresh.proof)
    expect(await inRoot('verify', fresh.package, '--proof', fresh.proof), t.takeErr()).toBe(0)
  })
})

describe('verify, after a co-owner changed their keys', () => {
  it('names the change of keys only when the release names a head that you do not hold, in both modes', async () => {
    addContact(t.env.home, you)
    addContact(other.env.home, me)
    const root = makeScape(t, 'night-walk').root
    const inRoot = (...argv: string[]) => start(argv, { ...t.env, cwd: root })
    expect(await inRoot('sign', '--owner', you.config.person, '--threshold', '1', '--json')).toBe(0)
    const first = JSON.parse(t.takeOut()) as { package: string; proof: string }
    t.takeErr()
    git(t, root, 'commit', '-q', '-am', 'Name the second owner')
    const copy = join(other.dir, 'night-walk')
    cpSync(root, copy, { recursive: true })
    const inCopy = (...argv: string[]) => start(argv, { ...other.env, cwd: copy })
    await theyRotate('c')
    writeFileSync(join(copy, 'content', 'tempo.pal'), '100\n')
    git(other, copy, 'commit', '-q', '-am', 'Change')
    expect(await inCopy('sign', '--json')).toBe(0)
    const second = JSON.parse(other.takeOut()) as { package: string; proof: string }
    other.takeErr()

    // The trust file of the reader: the project, the owners and the key logs that the reader accepts.
    const project = JSON.parse(readFileSync(join(root, 'xpscapes.json'), 'utf8')) as Record<string, unknown>
    const trust = join(t.dir, 'trust.json')
    const writeTrust = (logs: unknown[]) =>
      writeFileSync(
        trust,
        JSON.stringify({
          project: project.project,
          branch: project.branch,
          policy: project.policy,
          logs,
          changes: [],
          follow: [],
          root: null,
          heads: [],
        }),
      )
    const check = (pack: string, proof: string, ...more: string[]) =>
      start(['verify', pack, '--proof', proof, ...more], { ...t.env, cwd: t.dir })

    writeTrust([logToJson(me.log), logToJson(you.log)])
    expect(await check(second.package, second.proof, '--trust', trust)).toBe(3)
    expect(t.takeErr()).toContain('put it into your trust file')
    expect(await check(second.package, second.proof, '--trust', trust, '--json')).toBe(3)
    const answer = JSON.parse(t.takeOut()) as { status: string; reason: string }
    t.takeErr()
    expect(answer).toMatchObject({ status: 'cannot verify' })
    expect(answer.reason).toContain('changed their keys')

    // No key log of the second owner: the hint about a change does not apply. The private key logs are trusted
    // before those of a trust file (policy-change.md, 'What a reader stores, and what it never does'), so this reader
    // has no contact and no identity.
    const bare = (pack: string, proof: string, ...more: string[]) =>
      start(['verify', pack, '--proof', proof, ...more], { ...t.env, cwd: t.dir, home: join(t.dir, 'bare-home') })
    writeTrust([logToJson(me.log)])
    expect(await bare(second.package, second.proof, '--trust', trust)).toBe(3)
    expect(t.takeErr()).not.toContain('changed their keys')
    // A release that the reader can check: no hint.
    expect(await bare(first.package, first.proof, '--trust', trust)).toBe(0)
    expect(t.takeOut() + t.takeErr()).not.toContain('changed their keys')

    writeTrust([logToJson(me.log), logToJson((await loadIdentity(other.env.home)).log)])
    expect(await check(second.package, second.proof, '--trust', trust), t.takeErr()).toBe(0)
    t.takeOut()
    // In the folder of the project: the hint names xpscapes contact add.
    const pack = join(root, 'releases', second.package.split(sep).at(-1)!)
    const proof = join(root, 'releases', second.proof.split(sep).at(-1)!)
    cpSync(second.package, pack)
    cpSync(second.proof, proof)
    expect(await inRoot('verify', pack, '--proof', proof)).toBe(3)
    expect(t.takeErr()).toContain('add it with xpscapes contact add')
  })
})

function rmRelease(files: { package: string; proof: string }) {
  for (const path of [files.package, files.proof]) rmSync(path, { force: true })
}
