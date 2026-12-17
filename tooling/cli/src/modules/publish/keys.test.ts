/** A change of keys and the node: the node learns of it from `rotate` and from the next `publish`. */
import { cpSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { addContact, git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { identityFiles, loadIdentity, type Identity } from '../identity/_repo/home.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { startFakeNode, type FakeNode } from './testing.ts'

let t: TestEnv
let other: TestEnv
let me: Identity
let you: Identity
let node: FakeNode
let root: string

beforeEach(async () => {
  t = testEnv()
  other = testEnv()
  me = await makeIdentity(t)
  you = await makeIdentity(other)
  addContact(t.env.home, you)
  addContact(other.env.home, me)
  node = await startFakeNode({ now: t.env.now })
  root = makeScape(t, 'night-walk').root
})
afterEach(async () => {
  await node.stop()
  t.cleanup()
  other.cleanup()
})

type Signed = { release: string; package: string; proof: string; sequence: number }
const online = (who: TestEnv, cwd: string, ...argv: string[]) =>
  start(argv, { ...who.env, cwd, fetch: globalThis.fetch })
const mine = (...argv: string[]) => online(t, root, ...argv)
const held = (person: string) => node.identities.get(person)?.state.head

async function sign(who: TestEnv, cwd: string, ...more: string[]): Promise<Signed> {
  expect(await online(who, cwd, 'sign', '--json', ...more), who.io.stderr.join('\n')).toBe(0)
  who.takeErr()
  return JSON.parse(who.takeOut()) as Signed
}
async function publish(who: TestEnv, cwd: string, s: Signed): Promise<number> {
  const code = await online(who, cwd, 'publish', s.package, '--proof', s.proof, '--node', node.url, '--no-git')
  who.takeOut()
  return code
}
function edit(who: TestEnv, cwd: string, value: string): void {
  writeFileSync(join(cwd, 'content', 'tempo.pal'), value)
  git(who, cwd, 'commit', '-q', '-am', 'Change')
}
/** A person replaces their hardware key. `more` are options of the command. */
async function rotate(who: TestEnv, ...more: string[]): Promise<number> {
  const key = (name: string) => join(who.dir, 'keys', name)
  const pq = existsSync(key('pq') + '.pub') ? ['--pq', key('pq')] : []
  const spare = who.software('spare')
  const argv = ['rotate', '--with', key('paper'), '--key', who.hardware('c').path, ...pq]
  const code = await online(who, who.dir, ...argv, '--recovery', spare.path + '.pub', ...more)
  who.takeOut()
  return code
}

describe('xpscapes rotate, with a node', () => {
  it('sends the new key log to the node at once, so that the node drops the removed key', async () => {
    const first = await sign(t, root)
    expect(await publish(t, root, first), t.takeErr()).toBe(0)
    expect(held(me.config.person)).toBe(me.state.head)
    t.takeErr()

    expect(await rotate(t, '--keep-proofs', join(root, 'releases'), '--node', node.url)).toBe(0)
    const after = await loadIdentity(t.env.home)
    expect(t.takeErr()).toContain('holds your key log now')
    expect(held(me.config.person)).toBe(after.state.head)
    expect(after.state.head).not.toBe(me.state.head)

    // A second send changes nothing.
    expect(await online(t, t.dir, 'rotate', '--send', '--node', node.url, '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({
      head: after.state.head,
      sent: [{ node: node.url, state: 'present' }],
    })

    // The next release is signed with the new key, and the node takes it.
    edit(t, root, '100\n')
    const second = await sign(t, root)
    expect(second.sequence).toBe(1)
    expect(await publish(t, root, second), t.takeErr()).toBe(0)
    expect([...node.repos.get('night-walk')!.releases.keys()]).toHaveLength(2)
  })

  it('keeps the change when the node cannot be reached, and says how to send the key log later', async () => {
    const dead = 'http://127.0.0.1:9'
    expect(await rotate(t, '--keep-nothing', '--node', dead, '--json')).toBe(0)
    expect(t.takeErr()).toContain('xpscapes rotate --send')
    expect((await loadIdentity(t.env.home)).state.entries).toHaveLength(2)
    expect(await online(t, t.dir, 'rotate', '--send', '--node', dead)).toBe(1)
    expect(await online(t, t.dir, 'rotate', '--send')).toBe(2)
    expect(await online(t, t.dir, 'rotate', '--send', '--node', node.url, '--keep-nothing')).toBe(2)
    expect(await online(t, t.dir, 'rotate', '--send', '--node', 'http://example.com')).toBe(2)
    t.takeErr()
    expect(await online(t, t.dir, 'rotate', '--send', '--node', node.url)).toBe(0)
    expect(held(me.config.person)).toBe((await loadIdentity(t.env.home)).state.head)
  })

  it('sends nothing with --offline, and says that no node got the key log', async () => {
    expect(await rotate(t, '--keep-nothing', '--offline')).toBe(0)
    expect(t.takeErr()).toContain('No node got the key log')
    expect(node.requests).toEqual([])
    expect(await rotate(other, '--keep-nothing', '--offline', '--node', node.url)).toBe(2)
  })

  it('says so when the node holds another key log of the person', async () => {
    // The node gets a log with one change. This computer then makes another change from the same start.
    const saved = join(t.dir, 'home-before')
    cpSync(t.env.home, saved, { recursive: true })
    expect(await rotate(t, '--keep-nothing', '--node', node.url)).toBe(0)
    t.takeErr()
    cpSync(saved, t.env.home, { recursive: true, force: true })
    const key = (name: string) => join(t.dir, 'keys', name)
    const pq = existsSync(key('pq') + '.pub') ? ['--pq', key('pq')] : []
    const argv = ['rotate', '--with', key('paper'), '--key', t.hardware('d').path, ...pq]
    const more = ['--recovery', key('spare') + '.pub', '--keep-nothing', '--node', node.url, '--json']
    expect(await online(t, t.dir, ...argv, ...more)).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ sent: [{ node: node.url, state: 'refused' }] })
    expect(t.takeErr()).toContain('someone else used a recovery key of you')
  })
})

describe('xpscapes publish, after a co-owner changed their keys', () => {
  it('sends the newer key log of the co-owner to a node that holds the repository', async () => {
    // Two owners, and one approval is enough. The node gets both key logs with the repository.
    const first = await sign(t, root, '--owner', you.config.person, '--threshold', '1')
    expect(await publish(t, root, first), t.takeErr()).toBe(0)
    expect(held(you.config.person)).toBe(you.state.head)
    t.takeErr()
    git(t, root, 'commit', '-q', '-am', 'Name the second owner')

    // The second owner changes their keys with no node, and makes the next release.
    const copy = join(other.dir, 'night-walk')
    cpSync(root, copy, { recursive: true })
    const local = (file: string) => join(copy, 'releases', file.split(sep).at(-1)!)
    expect(await online(other, copy, 'verify', local(first.package), '--proof', local(first.proof), '--accept')).toBe(0)
    other.takeOut()
    expect(await rotate(other, '--keep-nothing', '--offline')).toBe(0)
    other.takeErr()
    const after = await loadIdentity(other.env.home)
    edit(other, copy, '100\n')
    const second = await sign(other, copy)

    // The first owner takes the new key log, checks the release and publishes it.
    const pack = join(root, 'releases', second.package.split(sep).at(-1)!)
    const proof = join(root, 'releases', second.proof.split(sep).at(-1)!)
    cpSync(second.package, pack)
    cpSync(second.proof, proof)
    git(t, root, 'pull', '-q', copy, 'main')
    expect(await mine('contact', 'add', identityFiles(other.env.home).keylog)).toBe(0)
    t.takeOut()
    expect(await mine('verify', pack, '--proof', proof, '--accept'), t.takeErr()).toBe(0)
    t.takeOut()
    expect(await publish(t, root, { ...second, package: pack, proof })).toBe(0)
    expect(held(you.config.person)).toBe(after.state.head)
    expect(t.takeErr()).toContain(`The node now holds the key log of ${you.config.person}.`)
  })
})

describe('xpscapes publish, and the key logs of co-owners on the node', () => {
  it('never sends an older key log of a co-owner over the newer one that the node holds', async () => {
    const first = await sign(t, root, '--owner', you.config.person, '--threshold', '1')
    expect(await publish(t, root, first), t.takeErr()).toBe(0)
    t.takeErr()
    git(t, root, 'commit', '-q', '-am', 'Name the second owner')
    // The second owner changes their keys and tells the node. The first owner still holds the old log.
    expect(await rotate(other, '--keep-nothing', '--node', node.url)).toBe(0)
    other.takeErr()
    const after = await loadIdentity(other.env.home)
    expect(held(you.config.person)).toBe(after.state.head)

    edit(t, root, '100\n')
    const second = await sign(t, root)
    node.requests.length = 0
    expect(await publish(t, root, second)).toBe(0)
    const told = t.takeErr()
    expect(told).not.toContain(`now holds the key log of ${you.config.person}`)
    expect(held(you.config.person)).toBe(after.state.head)
    // The old log never leaves this computer.
    const inception = logToJson(you.log)[0]!.bytes
    const sent = node.requests.filter(
      (r) =>
        r.method === 'POST' &&
        r.path === '/api/v1/identities' &&
        (r.body as { log: { bytes: string }[] }).log[0]!.bytes === inception,
    )
    expect(sent).toEqual([])
    expect(told).toContain('xpscapes contact add')
  })

  it('publishes to a repository that exists when you hold no key log of a co-owner', async () => {
    const first = await sign(t, root, '--owner', you.config.person, '--threshold', '1')
    expect(await publish(t, root, first), t.takeErr()).toBe(0)
    t.takeErr()
    git(t, root, 'commit', '-q', '-am', 'Name the second owner')
    rmSync(join(t.env.home, 'contacts'), { recursive: true })
    edit(t, root, '100\n')
    const second = await sign(t, root)
    expect(await publish(t, root, second), t.takeErr()).toBe(0)
    expect([...node.repos.get('night-walk')!.releases.keys()]).toHaveLength(2)
  })
})
