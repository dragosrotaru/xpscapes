/**
 * Attacks on `xpscapes rotate`, and the mistakes of a tired person after a theft. Each refusal must cost no
 * signature and leave the key log and the identity file as they were.
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, encodeEntry, recordId, type Signed } from '../../deps.ts'
import { start } from '../../main.ts'
import { git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { startFakeNode } from '../publish/testing.ts'
import type { Env } from '../shared/_domain/env.ts'
import { hasControl } from '../shared/_domain/plain.ts'
import { jsonText } from '../shared/_services/files.ts'
import { rotationEntry } from './_domain/entry.ts'
import { readKeyFile } from './_domain/keys.ts'
import { identityFiles, loadIdentity, type Identity } from './_repo/home.ts'
import { logToJson } from './_schemas/keylog.ts'
import type { Signer } from './_services/signer.ts'

let t: TestEnv
let me: Identity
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
const files = () => identityFiles(t.env.home)
const snapshot = () => [readFileSync(files().keylog, 'utf8'), readFileSync(files().config, 'utf8')]
/** A signer that fails the test when a key signs. */
const noSigner: Signer = {
  sign: async () => {
    throw Error('No key may sign here.')
  },
}
const unsigned = (...argv: string[]) => start(argv, { ...t.env, cwd: t.dir, signer: noSigner })

/** A change from the hardware stand-in `a` to a new one `c`. `more` are options of the command. */
const replace = (...more: string[]) => [
  'rotate',
  '--with',
  key('paper'),
  '--key',
  t.hardware('c').path,
  ...pq,
  '--recovery',
  t.software('spare').path + '.pub',
  ...more,
]

type Release = { release: string; package: string; proof: string; sequence: number }
async function release(cwd: string, who = t): Promise<Release> {
  expect(await start(['sign', '--json'], { ...who.env, cwd }), who.io.stderr.join('\n')).toBe(0)
  who.takeErr()
  return JSON.parse(who.takeOut()) as Release
}
function edit(cwd: string, value: string, who = t): void {
  writeFileSync(join(cwd, 'content', 'tempo.pal'), value)
  git(who, cwd, 'commit', '-q', '-am', 'Change')
}

describe('the next recovery key', () => {
  it('is never a device that this change removes: the thief holds that key', async () => {
    const c = t.hardware('c')
    const before = snapshot()
    // At 2 a.m. the person names the public part of the stolen key as the next recovery key.
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', key('a') + '.pub']
    expect(await unsigned(...argv, '--keep-nothing')).toBe(1)
    expect(t.takeErr()).toContain('recovery key cannot be a device key')
    expect(snapshot()).toEqual(before)
  })

  it('is never a device of an older entry', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const first = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    expect(await run(t.dir, ...first, '--keep-nothing')).toBe(0)
    t.takeErr()
    t.takeOut()
    const before = snapshot()
    const second = ['rotate', '--with', spare.path, '--key', c.path, ...pq, '--recovery', key('a') + '.pub']
    expect(await unsigned(...second)).toBe(1)
    expect(t.takeErr()).toContain('recovery key cannot be a device key')
    expect(snapshot()).toEqual(before)
  })

  it('is refused before the signature when it is the new device or a device that stays', async () => {
    const c = t.hardware('c')
    const before = snapshot()
    const base = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--keep-nothing']
    expect(await unsigned(...base, '--recovery', c.path + '.pub')).toBe(1)
    expect(t.takeErr()).toContain('recovery key cannot be a device key')
    const stays = ['rotate', '--with', key('paper'), '--key', key('a'), '--backup', c.path, ...pq]
    expect(await unsigned(...stays, '--recovery', key('a') + '.pub')).toBe(1)
    expect(t.takeErr()).toContain('recovery key cannot be a device key')
    // The recovery key that signs now cannot also be a device after the change.
    expect(
      await unsigned(
        'rotate',
        '--software',
        '--with',
        key('paper'),
        '--key',
        key('paper'),
        '--recovery',
        c.path + '.pub',
        '--keep-nothing',
      ),
    ).toBe(1)
    expect(t.takeErr()).toContain('recovery key cannot be a device key')
    expect(snapshot()).toEqual(before)
  })

  it('can be given as the .pub path of --with, and a missing file is a refusal', async () => {
    const c = t.hardware('c')
    const spare = t.software('spare')
    const before = snapshot()
    const argv = ['rotate', '--key', c.path, ...pq, '--keep-nothing']
    expect(await unsigned(...argv, '--with', key('paper'), '--recovery', join(t.dir, 'keys', 'nothing.pub'))).toBe(1)
    expect(t.takeErr()).toContain('nothing.pub')
    expect(await unsigned(...argv, '--with', join(t.dir, 'keys', 'nothing'), '--recovery', spare.path)).toBe(1)
    expect(snapshot()).toEqual(before)
    expect(await run(t.dir, ...argv, '--with', key('paper') + '.pub', '--recovery', spare.path)).toBe(0)
  })
})

describe('a refusal at the signature', () => {
  it('writes nothing when the signer fails, gives garbage, or signs with another key or purpose', async () => {
    const before = snapshot()
    const signers: Signer[] = [
      { sign: async () => Promise.reject(Error('The token was pulled out.')) },
      { sign: async () => 'not a signature' },
      { sign: async (_key, namespace, bytes) => t.env.signer.sign({ path: key('a') } as never, namespace, bytes) },
      { sign: async (k, _namespace, bytes) => t.env.signer.sign(k, 'xpscapes-release@1', bytes) },
    ]
    const args = replace('--keep-nothing')
    for (const signer of signers) {
      const code = await start(args, { ...t.env, cwd: t.dir, signer })
      expect(code).toBeGreaterThan(0)
      expect(t.takeErr()).not.toMatch(/\n\s+at /)
      expect(snapshot()).toEqual(before)
    }
  })
})

describe('the length of the key log', () => {
  it('refuses a change that the readers of the key log cannot take, before the key signs', async () => {
    // A key log of 128 entries: the most that this tool and a node read.
    const log: Signed[] = [...me.log]
    let state = me.state.entries.at(-1)!
    let signer = readKeyFile(key('paper'))
    for (let seq = 1; seq < 128; seq++) {
      const next = t.software('r' + seq)
      const entry = await rotationEntry(state, signer.line, state.entry.devices, [next.line], [])
      const bytes = encodeEntry(entry)
      log.push({ bytes, signatures: [await t.env.signer.sign(signer, KEYLOG_NAMESPACE, bytes)] })
      state = { id: await recordId('keylog1', bytes), entry }
      signer = next
    }
    const recovery = signer.path
    writeFileSync(files().keylog, jsonText(logToJson(log)))
    const full = await loadIdentity(t.env.home)
    expect(full.state.entries).toHaveLength(128)
    const before = snapshot()
    const spare = t.software('spare')
    const argv = ['rotate', '--with', recovery, '--key', key('a'), ...pq, '--recovery', spare.path + '.pub']
    expect(await unsigned(...argv)).toBe(1)
    const said = t.takeErr()
    expect(said).toContain('128 entries')
    expect(said).not.toContain('No key may sign here')
    expect(snapshot()).toEqual(before)
    // With a key that signs, the result is the same refusal.
    expect(await run(t.dir, ...argv)).toBe(1)
    expect(t.takeErr()).toContain('128 entries')
    expect(snapshot()).toEqual(before)
    // The identity stays readable.
    expect((await loadIdentity(t.env.home)).state.entries).toHaveLength(128)
  }, 60_000)
})

describe('what the change keeps', () => {
  let root: string
  beforeEach(() => {
    root = makeScape(t, 'night-walk').root
  })
  it('refuses a folder with no proof in it: the person named the wrong folder', async () => {
    await release(root)
    const before = snapshot()
    // The folder of the Scape, not its releases folder.
    expect(await unsigned(...replace('--keep-proofs', root))).toBe(1)
    expect(t.takeErr()).toContain('no proof')
    expect(snapshot()).toEqual(before)
  })

  it('refuses --keep and --keep-nothing when the change removes no device: the person meant to remove one', async () => {
    const before = snapshot()
    // The person names the stolen key again by mistake.
    const argv = [
      'rotate',
      '--with',
      key('paper'),
      '--key',
      key('a'),
      ...pq,
      '--recovery',
      t.software('spare').path + '.pub',
    ]
    expect(await unsigned(...argv, '--keep-nothing')).toBe(2)
    expect(t.takeErr()).toContain('removes no device')
    expect(await unsigned(...argv, '--keep', 'stmt1:' + 'a'.repeat(64))).toBe(2)
    t.takeErr()
    expect(snapshot()).toEqual(before)
  })

  it('never prints a control character from the name of a proof file', async () => {
    const folder = join(t.dir, 'proofs')
    mkdirSync(folder)
    writeFileSync(join(folder, '\u001b]0;owned\u0007.proof.json'), 'not json')
    const before = snapshot()
    expect(await unsigned(...replace('--keep-proofs', folder))).toBe(1)
    const said = t.takeErr()
    expect(said).toContain('.proof.json')
    expect(hasControl(said.replace(/\n/g, ' '))).toBe(false)
    expect(snapshot()).toEqual(before)
  })

  it('takes a folder that the person names through a symbolic link, and refuses a linked proof file', async () => {
    const r0 = await release(root)
    const link = join(t.dir, 'my-releases')
    symlinkSync(join(root, 'releases'), link)
    const before = snapshot()
    const linkedFile = join(t.dir, 'linked.proof.json')
    symlinkSync(r0.proof, linkedFile)
    expect(await unsigned(...replace('--keep-proofs', linkedFile))).toBe(1)
    expect(t.takeErr()).toContain('not a plain file')
    expect(snapshot()).toEqual(before)
    expect(await run(t.dir, ...replace('--keep-proofs', link, '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut()).kept).toEqual([r0.release])
  })

  it('shows each release that it keeps before the key signs', async () => {
    // A thief with the stolen key signs a release and puts its proof into the folder of the person.
    const copy = join(t.dir, 'thief-copy')
    cpSync(root, copy, { recursive: true })
    edit(copy, '66\n')
    const forged = await release(copy)
    const r0 = await release(root)
    cpSync(forged.proof, join(root, 'releases', 'zz-forged.proof.json'))
    expect(await run(t.dir, ...replace('--keep-proofs', join(root, 'releases'), '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut()).kept.toSorted()).toEqual([r0.release, forged.release].toSorted())
    const said = t.takeErr()
    // The person sees both releases, and a warning, before the key signs.
    expect(said).toContain(r0.release)
    expect(said).toContain(forged.release)
    expect(said).toMatch(/release 0 of project1:/)
    expect(said).toContain('Two kept releases have the same number')
    expect(said.indexOf(forged.release)).toBeLessThan(said.indexOf('now signs the change'))
  })

  it('keeps only the releases of this person that a removed device signed', async () => {
    const r0 = await release(root)
    // A release of another person in the same folder.
    const other = testEnv()
    try {
      await makeIdentity(other)
      const theirs = makeScape(other, 'their-walk').root
      const foreign = await release(theirs, other)
      cpSync(foreign.proof, join(root, 'releases', 'other.proof.json'))
      // A nested folder is not read.
      mkdirSync(join(root, 'releases', 'old'))
      cpSync(r0.proof, join(root, 'releases', 'old', 'copy.proof.json'))
      expect(
        await run(t.dir, ...replace('--keep-proofs', join(root, 'releases'), '--keep', r0.release, '--json')),
      ).toBe(0)
      expect(JSON.parse(t.takeOut()).kept).toEqual([r0.release])
    } finally {
      other.cleanup()
    }
  })

  it('keeps nothing from a proof that a device that stays signed', async () => {
    const other = testEnv()
    try {
      await makeIdentity(other, { backup: true, hybrid: false })
      const scape = makeScape(other, 'two-keys').root
      const r0 = await release(scape, other)
      const k = (name: string) => join(other.dir, 'keys', name)
      const spare = other.software('spare')
      // Remove the backup key b. The release was signed with a, which stays.
      const argv = ['rotate', '--with', k('paper'), '--key', k('a'), '--recovery', spare.path + '.pub']
      expect(
        await start([...argv, '--keep-proofs', join(scape, 'releases'), '--json'], { ...other.env, cwd: other.dir }),
      ).toBe(0)
      expect(JSON.parse(other.takeOut())).toMatchObject({ removed: 1, kept: [] })
      other.takeErr()
      expect(await start(['verify', r0.package, '--proof', r0.proof], { ...other.env, cwd: scape })).toBe(0)
    } finally {
      other.cleanup()
    }
  })

  it('refuses an entry over 64 KiB before the key signs, and keeps an ID given twice once', async () => {
    const before = snapshot()
    const ids = Array.from({ length: 1000 }, (_, i) => 'stmt1:' + i.toString(16).padStart(64, '0'))
    expect(await unsigned(...replace(...ids.flatMap((id) => ['--keep', id])))).toBe(1)
    expect(t.takeErr()).toContain('Keep fewer')
    expect(snapshot()).toEqual(before)
    const id = 'stmt1:' + 'b'.repeat(64)
    expect(await run(t.dir, ...replace('--keep', id, '--keep', id, '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut()).kept).toEqual([id])
  })

  it('reads a folder of 5000 files', async () => {
    const r0 = await release(root)
    const folder = join(root, 'releases')
    for (let i = 0; i < 5000; i++) writeFileSync(join(folder, `note-${i}.txt`), 'x')
    for (let i = 0; i < 50; i++) cpSync(r0.proof, join(folder, `copy-${i}.proof.json`))
    expect(readdirSync(folder).length).toBeGreaterThan(5000)
    expect(await run(t.dir, ...replace('--keep-proofs', folder, '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut()).kept).toEqual([r0.release])
  }, 30_000)
})

describe('the suites after a change', () => {
  let root: string
  beforeEach(() => {
    root = makeScape(t, 'night-walk').root
  })
  const verify = (r: Release) => run(root, 'verify', r.package, '--proof', r.proof)

  it('removes the hybrid key only: kept releases verify, and the person learns that a project may need it', async () => {
    if (!pq.length) return
    const r0 = await release(root)
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', key('a'), '--recovery', spare.path + '.pub']
    expect(await run(t.dir, ...argv, '--keep-proofs', join(root, 'releases'), '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ removed: 1, kept: [r0.release] })
    const said = t.takeErr()
    expect(said).not.toContain('your releases will have no post-quantum signature')
    expect(said).toContain('post-quantum')
    expect(await verify(r0)).toBe(0)
    t.takeOut()
    // The policy of this project asks for a hybrid signature, so a new release needs a hybrid key again.
    edit(root, '100\n')
    expect(await run(root, 'sign')).toBe(1)
    expect(t.takeErr()).toContain('ssh-mldsa44-ed25519')
  })

  it('removes the hybrid key with --keep-nothing: each old release is refused', async () => {
    if (!pq.length) return
    const r0 = await release(root)
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', key('a'), '--recovery', spare.path + '.pub']
    expect(await run(t.dir, ...argv, '--keep-nothing')).toBe(0)
    t.takeErr()
    expect(await verify(r0)).toBe(1)
  })

  it('adds a hybrid key: old releases verify, and a new release carries both signatures', async () => {
    const plainT = testEnv()
    try {
      await makeIdentity(plainT, { hybrid: false })
      const hybrid = await plainT.hybrid('pq2')
      if (!hybrid) return
      const scape = makeScape(plainT, 'one-key').root
      const r0 = await release(scape, plainT)
      const k = (name: string) => join(plainT.dir, 'keys', name)
      const spare = plainT.software('spare')
      const env: Env = { ...plainT.env, cwd: plainT.dir }
      const argv = [
        'rotate',
        '--with',
        k('paper'),
        '--key',
        k('a'),
        '--pq',
        hybrid.path,
        '--recovery',
        spare.path + '.pub',
      ]
      expect(await start([...argv, '--json'], env)).toBe(0)
      expect(JSON.parse(plainT.takeOut())).toMatchObject({ added: 1, removed: 0 })
      plainT.takeErr()
      expect(await start(['verify', r0.package, '--proof', r0.proof], { ...env, cwd: scape })).toBe(0)
      plainT.takeOut()
      edit(scape, '100\n', plainT)
      const r1 = await release(scape, plainT)
      const proof = JSON.parse(readFileSync(r1.proof, 'utf8')) as { signatures: unknown[] }
      expect(proof.signatures).toHaveLength(2)
      expect(await start(['verify', r1.package, '--proof', r1.proof], { ...env, cwd: scape })).toBe(0)
    } finally {
      plainT.cleanup()
    }
  })

  it('removes the hardware key and keeps nothing: the old release is refused, a new one verifies', async () => {
    const r0 = await release(root)
    const c = t.hardware('c')
    const argv = [
      'rotate',
      '--with',
      key('paper'),
      '--key',
      c.path,
      ...pq,
      '--recovery',
      t.software('spare').path + '.pub',
    ]
    expect(await run(t.dir, ...argv, '--keep-nothing')).toBe(0)
    t.takeErr()
    t.takeOut()
    expect(await verify(r0)).toBe(1)
    t.takeErr()
    edit(root, '100\n')
    const r1 = await release(root)
    expect(await verify(r1)).toBe(0)
  })
})

describe('the nodes', () => {
  it('keeps the change when a node answers with 500 or with garbage; a later --send then fails', async () => {
    for (const reply of [
      { status: 500, body: { error: 'down' } },
      { status: 200, body: null, raw: new Uint8Array([0xff, 0xfe, 0x1b, 0x5b]) },
    ]) {
      const local = testEnv()
      try {
        await makeIdentity(local)
        const node = await startFakeNode({ answer: () => reply })
        try {
          const k = (name: string) => join(local.dir, 'keys', name)
          const pqArgs = readdirSync(join(local.dir, 'keys')).includes('pq.pub') ? ['--pq', k('pq')] : []
          const env = { ...local.env, cwd: local.dir, fetch: globalThis.fetch }
          const rot = ['rotate', '--with', k('paper'), '--key', local.hardware('c').path, ...pqArgs]
          const code = await start(
            [
              ...rot,
              '--recovery',
              local.software('spare').path + '.pub',
              '--keep-nothing',
              '--node',
              node.url,
              '--json',
            ],
            env,
          )
          expect(code).toBe(0)
          expect(JSON.parse(local.takeOut())).toMatchObject({ sent: [{ state: 'failed' }] })
          const said = local.takeErr()
          expect(said).toContain('rotate --send')
          expect(hasControl(said.replace(/\n/g, ' '))).toBe(false)
          expect((await loadIdentity(local.env.home)).state.entries).toHaveLength(2)
          expect(await start(['rotate', '--send', '--node', node.url], env)).toBe(1)
        } finally {
          await node.stop()
        }
      } finally {
        local.cleanup()
      }
    }
  })

  it('sends nothing and signs nothing with --dry-run, and refuses wrong combinations before a key signs', async () => {
    const requests: string[] = []
    const env = {
      ...t.env,
      cwd: t.dir,
      signer: noSigner,
      fetch: (async (input: string | URL | Request) => {
        requests.push(String(input))
        throw Error('No request may leave here.')
      }) as typeof fetch,
    }
    const args = replace('--keep-nothing')
    expect(await start([...args, '--dry-run', '--node', 'http://127.0.0.1:9'], env)).toBe(0)
    for (const wrong of [
      ['--offline', '--node', 'http://127.0.0.1:9'],
      ['--send'],
      ['--node', 'http://example.com'],
      ['--node', 'ftp://127.0.0.1'],
      ['--node', 'https://user:pw@example.com'],
    ])
      expect(await start([...args, ...wrong], env), wrong.join(' ')).toBe(2)
    expect(await start(['rotate', '--send', '--offline'], env)).toBe(2)
    expect(requests).toEqual([])
  })
})
