import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { identityFiles, loadIdentity, type Identity } from './_repo/home.ts'

let t: TestEnv
let me: Identity
/** The key files of the test identity: the hardware stand-in `a`, the recovery key `paper`, and `pq` when there is one. */
let key: (name: string) => string
let pq: string[]

beforeEach(async () => {
  t = testEnv()
  const made = await makeIdentity(t)
  me = made
  key = (name) => join(t.dir, 'keys', name)
  pq = made.hybrid ? ['--pq', made.hybrid.path] : []
})
afterEach(() => t.cleanup())

const run = (cwd: string, ...argv: string[]) => start(argv, { ...t.env, cwd })
const logText = () => readFileSync(identityFiles(t.env.home).keylog, 'utf8')

describe('xpscapes rotate', () => {
  it('replaces a lost device with the recovery key, and keeps the ID of the person', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    expect(await run(t.dir, ...argv, '--keep-nothing', '--json')).toBe(0)
    const printed = JSON.parse(t.takeOut())
    expect(printed).toMatchObject({ person: me.config.person, entries: 2, added: 1, removed: 1, kept: [] })
    const after = await loadIdentity(t.env.home)
    expect(after.state.person).toBe(me.config.person)
    expect(after.state.head).toBe(printed.head)
    expect(after.state.head).not.toBe(me.state.head)
    expect(after.state.entries[1]!.entry).toMatchObject({ kind: 'rotation', seq: 1, previous: me.state.head })
    expect(after.state.entries[1]!.entry.devices[0]).toBe(c.line)
    expect(after.state.entries[1]!.entry.devices).not.toContain(me.state.entries[0]!.entry.devices[0])
    // Only the recovery key signed the change.
    expect(after.log[1]!.signatures).toHaveLength(1)
    expect(after.config.primaryKeyPath).toBe(c.path)
  })

  it('never takes a device key, or a key that the log did not name, as the recovery key', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const rest = ['--key', c.path, ...pq, '--recovery', spare.path + '.pub', '--keep-nothing']
    const before = logText()
    expect(await run(t.dir, 'rotate', '--with', key('a'), ...rest)).toBe(1)
    expect(t.takeErr()).toContain('not a recovery key of your identity')
    expect(await run(t.dir, 'rotate', '--with', spare.path, ...rest)).toBe(1)
    expect(t.takeErr()).toContain('not a recovery key of your identity')
    expect(logText()).toBe(before)
  })

  it('needs the new recovery key for the change after this one', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const third = t.software('third')
    expect(
      await run(
        t.dir,
        'rotate',
        '--with',
        key('paper'),
        '--key',
        c.path,
        ...pq,
        '--recovery',
        spare.path + '.pub',
        '--keep-nothing',
      ),
    ).toBe(0)
    t.takeErr()
    t.takeOut()
    const again = ['--key', key('c'), ...pq, '--recovery', third.path + '.pub']
    // The first recovery key was used. The log names the spare key now.
    expect(await run(t.dir, 'rotate', '--with', key('paper'), ...again)).toBe(1)
    expect(t.takeErr()).toContain('not a recovery key of your identity')
    expect(await run(t.dir, 'rotate', '--with', spare.path, ...again, '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ entries: 3, added: 0, removed: 0 })
  })

  it('makes the person say what they keep when a device is removed', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    const before = logText()
    expect(await run(t.dir, ...argv)).toBe(1)
    expect(t.takeErr()).toContain('--keep-proofs')
    expect(await run(t.dir, ...argv, '--keep-nothing', '--keep', 'stmt1:' + 'a'.repeat(64))).toBe(2)
    expect(await run(t.dir, ...argv, '--keep', 'release 3')).toBe(2)
    expect(await run(t.dir, 'rotate', '--key', c.path, '--recovery', spare.path + '.pub')).toBe(2)
    expect(await run(t.dir, 'rotate', '--with', key('paper'), '--key', c.path)).toBe(2)
    expect(logText()).toBe(before)
  })

  it('adds a device with no word about what to keep', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', key('a'), '--backup', c.path, ...pq]
    expect(await run(t.dir, ...argv, '--recovery', spare.path + '.pub', '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ added: 1, removed: 0, kept: [] })
    expect((await loadIdentity(t.env.home)).config.backupKeyPath).toBe(c.path)
  })

  it('refuses a hardware recovery key that gave no PIN, and writes nothing', async () => {
    // An identity whose recovery key is a hardware key that now reports a touch with no PIN.
    const other = testEnv()
    try {
      const a = other.hardware('a')
      const safe = other.hardware('safe')
      const init = ['init', '--key', a.path, '--recovery', safe.path + '.pub']
      expect(await start(init, other.env)).toBe(0)
      other.takeErr()
      const files = identityFiles(other.env.home)
      const before = readFileSync(files.keylog, 'utf8')
      other.setFlags('safe', 0x01)
      const c = other.hardware('c')
      const spare = other.software('spare')
      const argv = ['rotate', '--with', safe.path, '--key', c.path, '--recovery', spare.path + '.pub', '--keep-nothing']
      expect(await start(argv, other.env)).toBe(1)
      expect(other.takeErr()).toContain('PIN')
      expect(readFileSync(files.keylog, 'utf8')).toBe(before)
    } finally {
      other.cleanup()
    }
  })

  it('shows the change and writes nothing with --dry-run', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const before = logText()
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    // A signer that fails: a dry run must never ask a key to sign.
    const signer = {
      sign: async (): Promise<string> => {
        throw Error('A dry run must not sign.')
      },
    }
    expect(await start([...argv, '--keep-nothing', '--dry-run', '--json'], { ...t.env, cwd: t.dir, signer })).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({
      dryRun: true,
      entries: 2,
      added: 1,
      removed: 1,
      head: me.state.head,
    })
    expect(t.takeErr()).toContain('Remove')
    expect(logText()).toBe(before)
  })

  it('says that a recovery key that signs now and stays is known from now on', async () => {
    const c = t.hardware('c')
    const argv = ['rotate', '--with', key('paper'), '--key', key('a'), '--backup', c.path, ...pq]
    expect(await run(t.dir, ...argv, '--recovery', key('paper') + '.pub')).toBe(0)
    expect(t.takeErr()).toContain('known from now on')
  })
})

describe('the releases of a removed device', () => {
  let root: string
  type Signed = { release: string; package: string; proof: string }

  async function release(): Promise<Signed> {
    expect(await run(root, 'sign', '--json')).toBe(0)
    t.takeErr()
    return JSON.parse(t.takeOut()) as Signed
  }
  const verify = (s: Signed) => run(root, 'verify', s.package, '--proof', s.proof)

  beforeEach(() => {
    root = makeScape(t, 'night-walk').root
  })

  it('stay valid when the change keeps them, and a new release needs the new device', async () => {
    const r0 = await release()
    expect(await verify(r0)).toBe(0)
    t.takeOut()
    const c = t.hardware('c')
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    expect(await run(t.dir, ...argv, '--keep-proofs', join(root, 'releases'), '--json')).toBe(0)
    expect(JSON.parse(t.takeOut()).kept).toEqual([r0.release])
    t.takeErr()
    // The old release still verifies under the new key log.
    expect(await verify(r0)).toBe(0)
    t.takeOut()
    expect(await run(root, 'verify', r0.package, '--proof', r0.proof, '--accept')).toBe(0)
    t.takeOut()
    writeFileSync(join(root, 'content', 'tempo.pal'), '100\n')
    git(t, root, 'commit', '-q', '-am', 'Change')
    const r1 = await release()
    const proof = JSON.parse(readFileSync(r1.proof, 'utf8')) as { signatures: { key: string }[] }
    expect(proof.signatures[0]!.key).toBe(c.line)
    expect(await verify(r1)).toBe(0)
  })

  it('stop being valid when the change keeps nothing', async () => {
    const r0 = await release()
    const c = t.hardware('c')
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    expect(await run(t.dir, ...argv, '--keep-nothing')).toBe(0)
    t.takeErr()
    expect(await verify(r0)).toBe(1)
    expect(t.takeErr()).toMatch(/^invalid: /)
  })
})
