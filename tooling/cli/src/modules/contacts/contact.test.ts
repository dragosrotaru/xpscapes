import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { recordId } from '../../deps.ts'
import { Person, junk, stmt } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { addContact, git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { contactFile, contactRecord } from '../identity/_repo/contacts.ts'
import { identityFiles, loadIdentity, readBranchLogs, writeBranchLogs, type Identity } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'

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
const theirs = (...argv: string[]) => start(argv, other.env)
const theirLog = () => identityFiles(other.env.home).keylog
const stored = () =>
  JSON.parse(readFileSync(contactFile(t.env.home, you.config.person), 'utf8')) as Record<string, unknown>

/** The other person replaces their hardware key. The result is their identity after the change. */
async function theyRotate(device = 'c'): Promise<Identity> {
  const key = (name: string) => join(other.dir, 'keys', name)
  const pq = existsSync(key('pq') + '.pub') ? ['--pq', key('pq')] : []
  const spare = other.software('spare-' + device)
  const argv = ['rotate', '--with', key('paper'), '--key', other.hardware(device).path, ...pq]
  expect(await theirs(...argv, '--recovery', spare.path + '.pub', '--keep-nothing')).toBe(0)
  other.takeErr()
  other.takeOut()
  return loadIdentity(other.env.home)
}

describe('xpscapes contact add', () => {
  it('adds a new person only with the ID that the person gave, and with a name', async () => {
    expect(await mine('contact', 'add', theirLog(), '--name', 'You')).toBe(1)
    const refusal = t.takeErr()
    expect(refusal).toContain(you.config.person)
    expect(refusal).toContain('--person')
    expect(await mine('contact', 'add', theirLog(), '--person', me.config.person, '--name', 'You')).toBe(1)
    expect(t.takeErr()).toContain('not of ' + me.config.person)
    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person)).toBe(2)
    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', ' ')).toBe(2)
    expect(await mine('contact', 'add', theirLog(), '--person', 'you', '--name', 'You')).toBe(2)
    t.takeErr()
    expect(existsSync(contactFile(t.env.home, you.config.person))).toBe(false)

    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You', '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({
      person: you.config.person,
      name: 'You',
      state: 'added',
      entries: 1,
    })
    // The file has the form of the companion app, and only the person can read it.
    expect(stored()).toMatchObject({
      person: you.config.person,
      personHex: you.config.person.slice('keylog1:'.length),
      displayName: 'You',
      head: you.state.head,
      seq: 0,
      log: logToJson(you.log),
      addedAt: '2027-01-02T03:04:05.000Z',
    })
    if (process.platform !== 'win32')
      expect(statSync(contactFile(t.env.home, you.config.person)).mode & 0o777).toBe(0o600)
    expect((await contactRecord(t.env.home, you.config.person))?.state.head).toBe(you.state.head)
  })

  it('refuses your own key log, a file that is no key log and a key log with a changed signature', async () => {
    expect(await mine('contact', 'add', identityFiles(t.env.home).keylog, '--name', 'Me')).toBe(1)
    expect(t.takeErr()).toContain('your own key log')
    const bad = join(t.dir, 'bad.json')
    writeFileSync(bad, '{"hello":1}')
    expect(await mine('contact', 'add', bad, '--person', you.config.person, '--name', 'You')).toBe(1)
    expect(t.takeErr()).toContain('is not a key log file')
    // A contact file holds a key log, but it is not a key log file.
    writeFileSync(bad, JSON.stringify({ person: you.config.person, displayName: 'You', log: logToJson(you.log) }))
    expect(await mine('contact', 'add', bad, '--person', you.config.person, '--name', 'You')).toBe(1)
    expect(t.takeErr()).toContain('is not a key log file: It is not a list of key log entries.')
    const log = logToJson(you.log)
    const forged = [{ ...log[0]!, signatures: logToJson(me.log)[0]!.signatures }]
    writeFileSync(bad, JSON.stringify(forged))
    expect(await mine('contact', 'add', bad, '--person', you.config.person, '--name', 'You')).toBe(1)
    expect(t.takeErr()).toContain('not valid at entry 0')
    expect(await mine('contact', 'add', join(t.dir, 'none.json'), '--name', 'You')).toBe(1)
    expect(t.takeErr()).not.toContain('    at ')
  })

  it('takes a newer key log of a person that you have, and never an older one', async () => {
    expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You')).toBe(0)
    const old = join(t.dir, 'old.json')
    cpSync(theirLog(), old)
    const after = await theyRotate()
    t.takeOut()
    // No --person and no --name: the log itself proves that it continues the one that you hold.
    expect(await mine('contact', 'add', theirLog(), '--json')).toBe(0)
    const printed = JSON.parse(t.takeOut()) as { state: string; entries: number; removed: unknown[]; head: string }
    expect(printed).toMatchObject({ state: 'updated', entries: 2, name: 'You', head: after.state.head })
    expect(printed.removed).toHaveLength(1)
    expect(stored()).toMatchObject({ head: after.state.head, seq: 1, displayName: 'You' })
    expect(await mine('contact', 'add', theirLog(), '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ state: 'same' })

    const before = readFileSync(contactFile(t.env.home, you.config.person), 'utf8')
    expect(await mine('contact', 'add', old)).toBe(1)
    expect(t.takeErr()).toContain('older than the one that you hold')
    expect(readFileSync(contactFile(t.env.home, you.config.person), 'utf8')).toBe(before)
  })

  it('refuses a second key log that does not agree with the first one', async () => {
    const home = other.env.home
    const saved = join(other.dir, 'home-before')
    cpSync(home, saved, { recursive: true })
    await theyRotate('c')
    const first = join(t.dir, 'first.json')
    cpSync(theirLog(), first)
    // The person goes back to the old folder and changes the keys in another way: a second log from one start.
    rmSync(home, { recursive: true })
    cpSync(saved, home, { recursive: true })
    await theyRotate('d')
    expect(await mine('contact', 'add', first, '--person', you.config.person, '--name', 'You')).toBe(0)
    const before = readFileSync(contactFile(t.env.home, you.config.person), 'utf8')
    expect(await mine('contact', 'add', theirLog())).toBe(1)
    expect(t.takeErr()).toContain('does not agree with the one that you hold')
    expect(readFileSync(contactFile(t.env.home, you.config.person), 'utf8')).toBe(before)
  })

  it('reads a contact that the companion app wrote, and keeps what the app holds in the file', async () => {
    const file = contactFile(t.env.home, you.config.person)
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    const head = you.state.entries.at(-1)!
    writeFileSync(
      file,
      JSON.stringify({
        person: you.config.person,
        personHex: you.config.person.slice('keylog1:'.length),
        displayName: 'From the app',
        trustNote: 'We met at the fair.',
        head: you.state.head,
        seq: 0,
        devices: head.entry.devices,
        suites: head.entry.suites,
        log: logToJson(you.log),
        addedAt: '2026-12-01T00:00:00.000Z',
      }),
    )
    expect(await mine('contact', 'show', you.config.person, '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ name: 'From the app', head: you.state.head, entries: 1 })
    await theyRotate()
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    expect(stored()).toMatchObject({
      displayName: 'From the app',
      trustNote: 'We met at the fair.',
      addedAt: '2026-12-01T00:00:00.000Z',
      seq: 1,
    })
  })

  it('reads the key log only in log and the name only in displayName, and refuses a file with no log', async () => {
    const file = contactFile(t.env.home, you.config.person)
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    const log = logToJson(you.log)
    writeFileSync(file, JSON.stringify({ person: you.config.person, label: 'Label', log }))
    expect(await mine('contact', 'show', you.config.person, '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ name: '', entries: 1 })
    for (const contact of [{ person: you.config.person, displayName: 'You', keylog: log }, log]) {
      writeFileSync(file, JSON.stringify(contact))
      expect(await mine('contact', 'show', you.config.person)).toBe(1)
      expect(t.takeErr()).toMatch(/It has no key log in the field log\.|It is not an object\./)
    }
  })

  it('refuses to add over a contact file with keylog or label and no log, and writes nothing', async () => {
    const file = contactFile(t.env.home, you.config.person)
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    const log = logToJson(you.log)
    for (const contact of [
      { person: you.config.person, label: 'Old\u001b[2J', keylog: log },
      { person: you.config.person, displayName: 'You', keylog: log },
    ]) {
      const text = JSON.stringify(contact)
      writeFileSync(file, text)
      expect(await mine('contact', 'add', theirLog(), '--person', you.config.person, '--name', 'You')).toBe(1)
      const refusal = t.takeErr()
      expect(refusal).toContain('It has no key log in the field log.')
      expect(refusal).not.toContain('\u001b')
      expect(readFileSync(file, 'utf8')).toBe(text)
    }
  })
})

/** A stand-in for a node: it answers each key log request with `answer`. */
async function node(answer: (person: string) => { status: number; body: unknown }): Promise<string> {
  const server = createServer((request, response) => {
    const match = /^\/api\/v1\/identities\/(.+)$/.exec(request.url ?? '')
    const { status, body } = match ? answer(decodeURIComponent(match[1]!)) : { status: 404, body: { error: 'none' } }
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const online = (...argv: string[]) => start(argv, { ...t.env, fetch: globalThis.fetch })

describe('xpscapes contact add, from a node', () => {
  it('takes the key log of the ID that you give', async () => {
    const address = await node((person) => ({
      status: 200,
      body: { person, head: you.state.head, log: logToJson(you.log) },
    }))
    expect(await online('contact', 'add', you.config.person, '--node', address, '--name', 'You', '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ person: you.config.person, state: 'added' })
    expect(stored()).toMatchObject({ head: you.state.head })
  })

  it('reports an unverified pending recovery separately from the accepted active update', async () => {
    addContact(t.env.home, you)
    const next = await theyRotate()
    const requests: string[] = []
    const address = await node((person) => {
      requests.push(person)
      return {
        status: 200,
        body: {
          log: logToJson(next.log),
          guardianHold: {
            pendingHead: me.state.head,
            finalAt: 'untrusted time',
            url: 'https://invalid.invalid',
            conflictAt: null,
          },
        },
      }
    })
    expect(await online('contact', 'add', you.config.person, '--node', address, '--json')).toBe(0)
    expect(requests).toEqual([you.config.person])
    expect(JSON.parse(t.takeOut())).toMatchObject({ state: 'updated', head: next.state.head })
    const warning = t.takeErr()
    expect(warning).toContain('Unverified notice')
    expect(warning).toContain('pending guardian recovery')
    expect(warning).not.toContain('untrusted time')
    expect(stored().head).toBe(next.state.head)
  })

  it.each(['bad signature', 'wrong person', 'missing evidence', 'no split'])(
    'keeps an unproven conflict advisory only: %s',
    async (kind) => {
      addContact(t.env.home, you)
      const next = await theyRotate()
      const right = logToJson(kind === 'wrong person' ? me.log : next.log)
      if (kind === 'bad signature') right.at(-1)!.signatures = []
      const requests: string[] = []
      const target = you.config.person
      const address = await node((person) => {
        requests.push(person)
        if (person === target)
          return { status: 200, body: { log: logToJson(next.log), guardianHold: { conflictAt: 1, url: '/untrusted' } } }
        if (kind === 'missing evidence') return { status: 404, body: { error: 'untrusted message' } }
        return { status: 200, body: { person: target, conflict: { left: logToJson(you.log), right } } }
      })
      expect(await online('contact', 'add', target, '--node', address)).toBe(0)
      expect(requests).toEqual([target, target + '/guardian-hold'])
      expect(t.takeErr()).toContain('could not confirm the conflict')
      expect(stored().head).toBe(next.state.head)
    },
  )

  it.each([true, false])(
    'uses any two valid copies and reports the actual split, complete evidence = %s',
    async (complete) => {
      const person = await Person.make('Jane')
      const initial = person.snap()
      const original = join(t.dir, 'initial.json')
      writeFileSync(original, JSON.stringify(logToJson(initial)))
      expect(await mine('contact', 'add', original, '--person', person.id, '--name', 'Jane')).toBe(0)
      const fork = await person.fork(1, { anchors: [junk(stmt('another change'))] })
      await person.append()
      const active = logToJson(person.snap())
      const file = contactFile(t.env.home, person.id)
      const before = readFileSync(file)
      const address = await node((target) => ({
        status: 200,
        body:
          target === person.id
            ? { log: active, guardianHold: { conflictAt: 77, url: 'https://invalid.invalid' } }
            : { person: person.id, conflict: { at: 77, left: complete ? active : [], right: logToJson(fork) } },
      }))
      expect(
        await online(
          'contact',
          'add',
          person.id,
          '--node',
          address,
          '--replace',
          '--person',
          person.id,
          '--head',
          await person.head(),
        ),
      ).toBe(1)
      expect(t.takeErr()).toContain('disagree at entry 1.')
      expect(readFileSync(file).equals(before)).toBe(true)
    },
  )

  it('refuses a node that sends the key log of another person, and a node with no log', async () => {
    const stranger = testEnv()
    try {
      const them = await makeIdentity(stranger)
      const liar = await node((person) => ({ status: 200, body: { person, log: logToJson(them.log) } }))
      expect(await online('contact', 'add', you.config.person, '--node', liar, '--name', 'You')).toBe(1)
      expect(t.takeErr()).toContain('not of ' + you.config.person)
    } finally {
      stranger.cleanup()
    }
    const empty = await node(() => ({ status: 404, body: { error: 'Identity not found.' } }))
    expect(await online('contact', 'add', you.config.person, '--node', empty, '--name', 'You')).toBe(1)
    expect(t.takeErr()).toContain('does not serve the key log')
    expect(await online('contact', 'add', you.config.person, '--node', 'http://example.com', '--name', 'You')).toBe(2)
    expect(await online('contact', 'add', theirLog(), '--node', empty, '--name', 'You')).toBe(2)
    t.takeErr()
    expect(existsSync(contactFile(t.env.home, you.config.person))).toBe(false)
  })
})

describe('xpscapes contact list and show', () => {
  it('says so when there is no contact, and shows a file that cannot be read as a problem', async () => {
    expect(await mine('contact', 'list')).toBe(0)
    expect(t.takeOut()).toContain('no contacts yet')
    expect(await mine('contact', 'show', you.config.person)).toBe(1)
    expect(await mine('contact', 'show', 'you')).toBe(2)
    expect(await mine('contact')).toBe(2)
    expect(await mine('contact', 'remove', you.config.person)).toBe(2)
    t.takeErr()
    addContact(t.env.home, you)
    mkdirSync(join(t.env.home, 'contacts'), { recursive: true })
    writeFileSync(join(t.env.home, 'contacts', 'ab'.repeat(32) + '.json'), '{"log":[]}')
    expect(await mine('contact', 'list')).toBe(1)
    const lines = t.takeOut().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines.join('\n')).toContain('cannot be read')
    expect(await mine('contact', 'show', you.config.person)).toBe(0)
    expect(t.takeOut()).toContain('Device')
  })
})

describe('a co-owner who changed their keys', () => {
  it('cannot be checked with the old key log, and can with the new one', async () => {
    addContact(t.env.home, you)
    addContact(other.env.home, me)
    const root = makeScape(t, 'night-walk').root
    const inRoot = (...argv: string[]) => start(argv, { ...t.env, cwd: root })
    // Two owners, and one approval is enough.
    expect(await inRoot('sign', '--owner', you.config.person, '--threshold', '1', '--json')).toBe(0)
    const first = JSON.parse(t.takeOut()) as { package: string; proof: string }
    t.takeErr()
    expect(await inRoot('verify', first.package, '--proof', first.proof, '--accept')).toBe(0)
    t.takeOut()

    // The second owner gets the project, accepts the first release, changes their keys and makes the next release.
    const copy = join(other.dir, 'night-walk')
    cpSync(root, copy, { recursive: true })
    const inCopy = (...argv: string[]) => start(argv, { ...other.env, cwd: copy })
    const local = (file: string) => join(copy, 'releases', file.split(sep).at(-1)!)
    expect(await inCopy('verify', local(first.package), '--proof', local(first.proof), '--accept')).toBe(0)
    other.takeOut()
    await theyRotate()
    writeFileSync(join(copy, 'content', 'tempo.pal'), '100\n')
    git(other, copy, 'commit', '-q', '-am', 'Change')
    expect(await inCopy('sign', '--json')).toBe(0)
    const second = JSON.parse(other.takeOut()) as { package: string; proof: string }
    other.takeErr()

    // The first owner holds the old key log of the second owner: no answer yet.
    const pack = join(root, 'releases', second.package.split(sep).at(-1)!)
    const proof = join(root, 'releases', second.proof.split(sep).at(-1)!)
    cpSync(second.package, pack)
    cpSync(second.proof, proof)
    expect(await inRoot('verify', pack, '--proof', proof)).toBe(3)
    expect(t.takeErr()).toContain('xpscapes contact add')
    expect(await mine('contact', 'add', theirLog())).toBe(0)
    t.takeOut()
    expect(await inRoot('verify', pack, '--proof', proof)).toBe(0)
  })
})

describe('a co-owner with one key who changed it', () => {
  it('gets the answer cannot verify, not invalid, from a reader with the old key log', async () => {
    const first = testEnv()
    const second = testEnv()
    try {
      const one = await makeIdentity(first, { hybrid: false })
      const two = await makeIdentity(second, { hybrid: false })
      addContact(first.env.home, two)
      addContact(second.env.home, one)
      const root = makeScape(first, 'night-walk').root
      const inRoot = (...argv: string[]) => start(argv, { ...first.env, cwd: root })
      expect(await inRoot('sign', '--owner', two.config.person, '--threshold', '1', '--json')).toBe(0)
      const release = JSON.parse(first.takeOut()) as { package: string; proof: string }
      expect(await inRoot('verify', release.package, '--proof', release.proof, '--accept')).toBe(0)
      first.takeOut()
      first.takeErr()

      const copy = join(second.dir, 'night-walk')
      cpSync(root, copy, { recursive: true })
      const inCopy = (...argv: string[]) => start(argv, { ...second.env, cwd: copy })
      const local = (file: string) => join(copy, 'releases', file.split(sep).at(-1)!)
      expect(await inCopy('verify', local(release.package), '--proof', local(release.proof), '--accept')).toBe(0)
      second.takeOut()
      const key = (name: string) => join(second.dir, 'keys', name)
      const rotate = ['rotate', '--with', key('paper'), '--key', second.hardware('c').path]
      const more = ['--recovery', second.software('spare').path + '.pub', '--keep-nothing', '--offline']
      expect(await start([...rotate, ...more], second.env)).toBe(0)
      second.takeOut()
      writeFileSync(join(copy, 'content', 'tempo.pal'), '100\n')
      git(second, copy, 'commit', '-q', '-am', 'Change')
      expect(await inCopy('sign', '--json')).toBe(0)
      const next = JSON.parse(second.takeOut()) as { package: string; proof: string }

      const pack = join(root, 'releases', next.package.split(sep).at(-1)!)
      const proof = join(root, 'releases', next.proof.split(sep).at(-1)!)
      cpSync(next.package, pack)
      cpSync(next.proof, proof)
      first.takeErr()
      // No key of the release is in the old key log. The reader cannot tell a new key of the owner from a stranger.
      expect(await inRoot('verify', pack, '--proof', proof)).toBe(3)
      const answer = first.takeErr()
      expect(answer).toMatch(/^cannot verify: /)
      expect(answer).toContain('xpscapes contact add')
      expect(await start(['contact', 'add', identityFiles(second.env.home).keylog], first.env)).toBe(0)
      first.takeOut()
      expect(await inRoot('verify', pack, '--proof', proof)).toBe(0)
    } finally {
      first.cleanup()
      second.cleanup()
    }
  })
})

describe('xpscapes contact add --replace --head', () => {
  it('replaces a copy that does not agree only with the head of the new copy, also in each logs.json', async () => {
    // P made two logs: entry 1 differs. This reader holds the first one.
    const p = await Person.make('P')
    const fork = await p.fork(1, { anchors: [junk(stmt('another change'))] })
    await p.append()
    const held = p.snap()
    const file = (name: string, log: typeof held) => {
      const path = join(t.dir, name)
      writeFileSync(path, JSON.stringify(logToJson(log)))
      return path
    }
    const ours = file('ours.json', held)
    const theirsFile = file('theirs.json', fork)
    expect(await mine('contact', 'add', ours, '--person', p.id, '--name', 'Pat')).toBe(0)
    const headOurs = await p.head()
    expect(t.takeOut()).toContain(
      `Head ${headOurs} (2 entries). Compare the head with the person on a channel that you trust.`,
    )
    writeBranchLogs(t.env.home, 'project1:aurora', 'branch1:main', [held])
    const theirHead = await recordId('keylog1', fork.at(-1)!.bytes)

    // Without --replace: refused. With a head that is not the head of the new copy: refused.
    expect(await mine('contact', 'add', theirsFile, '--person', p.id)).toBe(1)
    expect(t.takeErr()).toContain('does not agree with the one that you hold')
    expect(await mine('contact', 'add', theirsFile, '--person', p.id, '--replace', '--head', headOurs)).toBe(1)
    expect(t.takeErr()).toContain(`The head of this key log is ${theirHead}, not ${headOurs}.`)
    expect(await mine('contact', 'add', theirsFile, '--replace', '--head', theirHead)).toBe(2)
    t.takeErr()
    expect((await contactRecord(t.env.home, p.id))!.state.head).toBe(headOurs)

    expect(await mine('contact', 'add', theirsFile, '--person', p.id, '--replace', '--head', theirHead)).toBe(0)
    const out = t.takeOut()
    expect(out).toContain('The copies differ from entry 1:')
    expect(out).toContain(`  yours  entry 1  ${headOurs}`)
    expect(out).toContain(`  new    entry 1  ${theirHead}`)
    expect(out).toContain('You replaced the key log of Pat. You trust the new copy from now on.')
    expect(out).toContain('The new copy is also in 1 file logs.json.')
    expect((await contactRecord(t.env.home, p.id))!.state.head).toBe(theirHead)
    const logs = await readBranchLogs(t.env.home, 'project1:aurora', 'branch1:main')
    expect(logs.map((item) => item.state.head)).toEqual([theirHead])
  })
})
