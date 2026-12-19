/**
 * Attacks on `xpscapes rotate`, and the mistakes of a tired person after a theft. Each refusal must cost no
 * signature and leave the key log and the identity file as they were.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KEYLOG_NAMESPACE,
  MAX_LATER_PROOFS,
  RELEASE_NAMESPACE,
  decodeRecord,
  encodeEntry,
  encodeRelease,
  recordId,
  type Release as ReleaseRecord,
  type Signed,
} from '../../deps.ts'
import { start } from '../../main.ts'
import { git, makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { startFakeNode } from '../publish/testing.ts'
import { proofFromJson, proofToJson, trustToJson } from '../release/_schemas/proof.ts'
import { readProjectFile } from '../scape/_repo/folder.ts'
import type { Env } from '../shared/_domain/env.ts'
import { hasControl } from '../shared/_domain/plain.ts'
import { jsonText } from '../shared/_services/files.ts'
import { rotationEntry } from './_domain/entry.ts'
import { readKeyFile } from './_domain/keys.ts'
import { checkpointFile, identityFiles, loadIdentity, writeCheckpoint, type Identity } from './_repo/home.ts'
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
  holds: (k) => t.env.signer.holds(k),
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
    const signs: Signer['sign'][] = [
      async () => Promise.reject(Error('The token was pulled out.')),
      async () => 'not a signature',
      async (_key, namespace, bytes) => t.env.signer.sign({ path: key('a') } as never, namespace, bytes),
      async (k, _namespace, bytes) => t.env.signer.sign(k, 'xpscapes-release@1', bytes),
    ]
    const signers: Signer[] = signs.map((sign) => ({ sign, holds: (k) => t.env.signer.holds(k) }))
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

  it('refuses two kept releases with one number before the key signs, and names both', async () => {
    // A thief with the stolen key signs a release and puts its proof into the folder of the person.
    const copy = join(t.dir, 'thief-copy')
    cpSync(root, copy, { recursive: true })
    edit(copy, '66\n')
    const forged = await release(copy)
    const r0 = await release(root)
    const planted = join(root, 'releases', 'zz-forged.proof.json')
    cpSync(forged.proof, planted)
    const before = snapshot()
    expect(await unsigned(...replace('--keep-proofs', join(root, 'releases')))).toBe(1)
    const said = t.takeErr()
    expect(said).toContain('Two kept releases have the same number')
    expect(said).toMatch(/release 0 of project1:/)
    expect(said).toContain(r0.release)
    expect(said).toContain(forged.release)
    expect(said).toContain('zz-forged.proof.json')
    expect(said).toContain('--keep <id>')
    expect(said).not.toContain('No key may sign here')
    expect(snapshot()).toEqual(before)
    // A dry run is refused the same way.
    expect(await unsigned(...replace('--keep-proofs', join(root, 'releases'), '--dry-run'))).toBe(1)
    t.takeErr()
    // The person names the release that they keep.
    expect(await run(t.dir, ...replace('--keep', r0.release, '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut()).kept).toEqual([r0.release])
  })

  it('does not keep a release after the accepted one when the thief left the slot of the person free', async () => {
    const r0 = await release(root)
    // This computer accepted r0. The thief signs the release after r0 and puts its proof into the folder: it has
    // a number of its own.
    const copy = join(t.dir, 'thief-copy')
    cpSync(root, copy, { recursive: true })
    expect(await start(['verify', r0.package, '--proof', r0.proof, '--accept'], { ...t.env, cwd: copy })).toBe(0)
    t.takeOut()
    edit(copy, '66\n')
    const forged = await release(copy)
    expect(forged.sequence).toBe(1)
    cpSync(forged.proof, join(root, 'releases', 'zz-forged.proof.json'))
    expect(await run(t.dir, ...replace('--keep-proofs', join(root, 'releases'), '--json'))).toBe(0)
    const result = JSON.parse(t.takeOut()) as { kept: string[]; notKept: { id: string }[] }
    expect(result.kept).toEqual([r0.release])
    expect(result.notKept.map((item) => item.id)).toEqual([forged.release])
    const said = t.takeErr()
    expect(said).toContain(r0.release)
    expect(said).toMatch(new RegExp(`Do not keep  release 1 of project1:\\S+ branch1:\\S+  ${forged.release}`))
    expect(said.indexOf(forged.release)).toBeLessThan(said.indexOf('signs the change.'))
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

/** The lines for the person after the line that holds `id`. */
const after = (said: string, id: string, count: number) => {
  const lines = said.split('\n')
  const at = lines.findIndex((line) => line.includes(id))
  expect(at, id).toBeGreaterThanOrEqual(0)
  return lines.slice(at, at + 1 + count)
}

/** A signature that does not verify, as from someone who can write files and holds no key. */
const badSignature = () => [{ person: me.config.person, key: readKeyFile(key('a')).line, signature: 'not a signature' }]
/** How many lines of `said` hold `text`. */
const linesWith = (said: string, text: string) => said.split('\n').filter((line) => line.includes(text)).length

/**
 * A kept release keeps each release before it in its chain. These attacks use releases that the test makes with
 * the device key `a` directly, so that a chain of thousands costs no packing.
 */
describe('a kept chain', () => {
  let root: string
  let r0: Release
  type Made = { id: string; bytes: Uint8Array; record: ReleaseRecord; file: string }
  let chain: Made[]
  const folder = () => join(root, 'releases')

  /** The proof of a release after `before`, signed by the device keys of the person (or with `signatures`). */
  async function follow(
    before: { id: string; record: ReleaseRecord },
    name: string,
    fields: Partial<ReleaseRecord> = {},
    signatures?: { person: string; key: string; signature: string }[],
    dir = folder(),
  ): Promise<Made> {
    const record: ReleaseRecord = {
      ...before.record,
      previous: before.id,
      sequence: before.record.sequence + 1,
      ...fields,
    }
    const bytes = encodeRelease(record)
    const keys = [readKeyFile(key('a')), ...(pq.length ? [readKeyFile(pq[1]!)] : [])]
    const signed =
      signatures ??
      (await Promise.all(
        keys.map(async (k) => ({
          person: me.config.person,
          key: k.line,
          signature: await t.env.signer.sign(k, RELEASE_NAMESPACE, bytes),
        })),
      ))
    const file = join(dir, name)
    writeFileSync(file, jsonText(proofToJson({ bytes, signatures: signed })))
    return { id: await recordId('stmt1', bytes), bytes, record, file }
  }
  async function grow(count: number): Promise<void> {
    for (let i = 0; i < count; i++)
      chain.push(await follow(chain.at(-1)!, `r${String(chain.length).padStart(5, '0')}.proof.json`))
  }

  beforeEach(async () => {
    root = makeScape(t, 'night-walk').root
    r0 = await release(root)
    const bytes = proofFromJson(JSON.parse(readFileSync(r0.proof, 'utf8'))).bytes
    chain = [{ id: r0.release, bytes, record: decodeRecord(bytes) as unknown as ReleaseRecord, file: r0.proof }]
  })

  /** A reader with the new key log, a trust file of their own and no accepted release. */
  async function reader(): Promise<{
    check: (proof: string, ...more: string[]) => Promise<{ code: number; out: Record<string, unknown> }>
    accepted: () => boolean
    done: () => void
  }> {
    const other = testEnv()
    const project = readProjectFile(root)!
    const trustFile = join(other.dir, 'trust.json')
    const log = (await loadIdentity(t.env.home)).log
    writeFileSync(
      trustFile,
      jsonText(
        trustToJson({
          changes: [],
          follow: [],
          root: null,
          heads: [],
          project: project.project,
          branch: project.branch,
          policy: project.policy!,
          logs: [log],
        }),
      ),
    )
    return {
      check: async (proof, ...more) => {
        const code = await start(['verify', r0.package, '--proof', proof, '--trust', trustFile, '--json', ...more], {
          ...other.env,
          cwd: other.dir,
        })
        other.takeErr()
        return { code, out: JSON.parse(other.takeOut()) as Record<string, unknown> }
      },
      accepted: () => existsSync(checkpointFile(other.env.home, project.project, project.branch)),
      done: () => other.cleanup(),
    }
  }

  it('never makes a proof with no good signature the last release of a chain', async () => {
    await grow(3)
    // Someone who can write into the folder, with no key, adds a release after the last one of the person.
    const junk = await follow(chain.at(-1)!, 'zz-junk.proof.json', {}, [
      { person: me.config.person, key: readKeyFile(key('a')).line, signature: 'not a signature' },
    ])
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
    const result = JSON.parse(t.takeOut()) as { kept: string[]; chained: number }
    t.takeErr()
    // The last release of the person keeps the chain, not the junk.
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 3 })
    // A reader without the junk verifies each release.
    rmSync(junk.file)
    const r = await reader()
    try {
      for (const made of chain) expect((await r.check(made.file)).out).toMatchObject({ status: 'verified' })
    } finally {
      r.done()
    }
  }, 120_000)

  /** This computer accepts `chain[at]`, as `publish` and `verify --accept` do. */
  const accept = (at: number) =>
    writeCheckpoint(t.env.home, chain[0]!.record.project, chain[0]!.record.branch, {
      id: chain[at]!.id,
      sequence: at,
      manifest: chain[at]!.record.manifest,
      updatedAt: '2027-01-01T00:00:00Z',
      policy: chain[at]!.record.policy,
      rotation: null,
      segment: null,
    })
  type Result = {
    kept: string[]
    chained: number
    notKept: { id: string; release: string; reason: string }[]
    acceptedWithNoProof: { id: string; release: string }[]
  }
  const NO_RECORD =
    'This computer has no record of a release of this branch that you accepted. Check that this is the last ' +
    'release that YOU made.'

  it('keeps the accepted release, and not a release of the removed device after it', async () => {
    await grow(3)
    accept(3)
    // The thief signs release 4 with the stolen key and plants it.
    const forged = await follow(chain.at(-1)!, 'zz-forged.proof.json')
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
    const result = JSON.parse(t.takeOut()) as Result
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 3 })
    expect(result.notKept).toEqual([
      {
        id: forged.id,
        release: expect.stringMatching(/^release 4 of project1:/),
        reason: 'This release comes after release 3, the last release of this branch that this computer accepted.',
      },
    ])
    const said = t.takeErr()
    expect(said).toContain('Statements of removed devices that you keep: 4')
    expect(said).toMatch(
      new RegExp(`Keep  release 3 of \\S+ \\S+, and the 3 releases before it in its chain  ${chain[3]!.id}`),
    )
    expect(said).not.toContain(NO_RECORD)
    expect(said).toContain('Releases of removed devices that you do not keep: 1')
    const [line, file, reason, how] = after(said, forged.id, 3)
    expect(line).toMatch(/Do not keep  release 4 of /)
    expect(file).toContain('zz-forged.proof.json')
    expect(reason).toContain('comes after release 3')
    expect(how).toContain('xpscapes verify <package> --proof ')
    expect(how).toContain('zz-forged.proof.json --accept')
    expect(how).toContain(`--keep ${forged.id}`)
    expect(said.indexOf(forged.id)).toBeLessThan(said.indexOf('signs the change.'))
  }, 60_000)

  it('keeps a release after the accepted one that the person names with --keep', async () => {
    await grow(3)
    accept(3)
    const own = await follow(chain.at(-1)!, 'r00004.proof.json')
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--keep', own.id, '--json'))).toBe(0)
    const result = JSON.parse(t.takeOut()) as Result
    expect(result.kept).toEqual([chain[3]!.id, own.id].toSorted())
    expect(result).toMatchObject({ chained: 3, notKept: [] })
    const said = t.takeErr()
    expect(said).toContain('Statements of removed devices that you keep: 5')
    expect(said).not.toContain('do not keep')
  }, 60_000)

  it('does not keep a release on a side chain below the accepted release', async () => {
    await grow(3)
    accept(3)
    // The proof of release 1 of the person is not in the folder. A release 1 on a side chain is.
    rmSync(chain[1]!.file)
    const side = await follow(chain[0]!, 'zz-side.proof.json', { commit: { algorithm: 'sha1', id: '5'.repeat(40) } })
    expect(await unsigned(...replace('--keep-proofs', folder(), '--dry-run', '--json'))).toBe(0)
    const result = JSON.parse(t.takeOut()) as Result
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 1 })
    expect(result.notKept.map((item) => item.id).toSorted()).toEqual([chain[0]!.id, side.id].toSorted())
    for (const item of result.notKept) expect(item.reason).toContain('it is on a side chain')
    const said = t.takeErr()
    expect(after(said, side.id, 3)[0]).toMatch(/Do not keep  release 1 of /)
    expect(after(said, side.id, 3)[3]).toContain(`--keep ${side.id}`)
  }, 60_000)

  it('does not keep a release below the accepted one when the proofs between are missing', async () => {
    await grow(3)
    accept(3)
    rmSync(chain[1]!.file)
    rmSync(chain[2]!.file)
    expect(await unsigned(...replace('--keep-proofs', folder(), '--dry-run', '--json'))).toBe(0)
    const result = JSON.parse(t.takeOut()) as Result
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 0 })
    expect(result.notKept).toEqual([
      {
        id: chain[0]!.id,
        release: expect.stringMatching(/^release 0 of /),
        reason: expect.stringContaining('a proof between them is missing'),
      },
    ])
    const [, file, , how] = after(t.takeErr(), chain[0]!.id, 3)
    expect(file).toContain(chain[0]!.file.split('/').at(-1))
    expect(how).toContain('Add the missing proofs')
  }, 60_000)

  it('keeps the last release of a branch with no accepted release, and asks the person to check it', async () => {
    await grow(2)
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ kept: [chain[2]!.id], chained: 2, notKept: [] })
    const [line, warning] = after(t.takeErr(), chain[2]!.id, 1)
    expect(line).toContain('and the 2 releases before it in its chain')
    expect(warning!.trim()).toBe(NO_RECORD)
  }, 60_000)

  it('keeps three accepted releases with one ID', async () => {
    await grow(2)
    accept(2)
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ kept: [chain[2]!.id], chained: 2, notKept: [] })
    const said = t.takeErr()
    expect(said).toContain('Statements of removed devices that you keep: 3')
    expect(said).not.toContain(NO_RECORD)
  }, 60_000)

  it('shows the same lines in a dry run, and signs nothing', async () => {
    await grow(3)
    accept(3)
    const forged = await follow(chain.at(-1)!, 'zz-forged.proof.json')
    const argv = replace('--keep-proofs', folder(), '--json')
    const before = snapshot()
    expect(await unsigned(...argv, '--dry-run')).toBe(0)
    const dry = JSON.parse(t.takeOut()) as Result & { dryRun: boolean }
    const dryLines = t.takeErr()
    expect(snapshot()).toEqual(before)
    expect(dry).toMatchObject({ dryRun: true, kept: [chain[3]!.id], chained: 3 })
    expect(dry.notKept.map((item) => item.id)).toEqual([forged.id])
    expect(await run(t.dir, ...argv)).toBe(0)
    const real = JSON.parse(t.takeOut()) as Result
    const realLines = t.takeErr()
    expect(realLines.startsWith(dryLines + '\n')).toBe(true)
    expect(realLines).toContain('signs the change.')
    expect({ kept: real.kept, chained: real.chained, notKept: real.notKept }).toEqual({
      kept: dry.kept,
      chained: dry.chained,
      notKept: dry.notKept,
    })
  }, 60_000)

  it('refuses a kept release when another proof of the folder has its number, also one kept with --keep', async () => {
    await grow(2)
    // Release 3 of the person, signed by the new device c that stays. The thief signs another release 3 with a.
    const c = t.hardware('c')
    const own = await follow(chain.at(-1)!, 'r00003.proof.json', {}, [
      { person: me.config.person, key: c.line, signature: 'from the device c' },
    ])
    const forged = await follow(chain.at(-1)!, 'zz-forged.proof.json', {
      commit: { algorithm: 'sha1', id: '6'.repeat(40) },
    })
    const before = snapshot()
    for (const more of [[], ['--keep', own.id], ['--dry-run']]) {
      expect(await unsigned(...replace(...more, '--keep-proofs', folder()))).toBe(1)
      const said = t.takeErr()
      expect(said).toMatch(
        /^(Two kept releases have the same number|A kept release has the number of another release) on one branch: release 3 of /m,
      )
      expect(said).toContain(own.id)
      expect(said).toContain(forged.id)
      expect(snapshot()).toEqual(before)
    }
  }, 60_000)

  for (const count of [900, 3000])
    it(`keeps ${count} releases of one device with one ID, and a reader with the folder verifies them`, async () => {
      await grow(count - 1)
      expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
      const result = JSON.parse(t.takeOut()) as { kept: string[]; chained: number }
      const said = t.takeErr()
      expect(result.kept).toEqual([chain.at(-1)!.id])
      expect(result.chained).toBe(count - 1)
      expect(said).toContain(`Statements of removed devices that you keep: ${count}`)
      expect(said).toContain(`and the ${count - 1} releases before it in its chain`)
      expect(said).toContain(NO_RECORD)
      expect(said).not.toContain('or a later one')
      const r = await reader()
      // The lowest release whose kept chain fits the list of later proofs of `openRelease` (at most 1024 proofs,
      // docs/packages/protocol/policy-change.md). A release before it cannot be kept by the folder: a limit.
      const reach = count - 1 - MAX_LATER_PROOFS
      try {
        for (const at of [0, 1, reach - 1, reach, Math.floor(count / 2), count - 2, count - 1].filter((i) => i >= 0))
          expect((await r.check(chain[at]!.file)).out).toMatchObject(
            at >= reach ? { status: 'verified', sequence: at } : { status: 'invalid' },
          )
        // A proof from the middle is gone: each release before it is refused, each one after it still verifies.
        rmSync(chain[Math.floor(count / 2)]!.file)
        expect((await r.check(chain[1]!.file)).out).toMatchObject({ status: 'invalid' })
        expect((await r.check(chain[count - 2]!.file)).out).toMatchObject({ status: 'verified' })
      } finally {
        r.done()
      }
    }, 600_000)

  it('refuses with a plain sentence when 900 releases on 900 branches do not fit', async () => {
    for (let i = 1; i < 900; i++)
      chain.push(
        await follow(chain[0]!, `b${String(i).padStart(4, '0')}.proof.json`, {
          branch: 'branch1:b' + String(i),
          previous: null,
          sequence: 0,
        }),
      )
    const before = snapshot()
    expect(await unsigned(...replace('--keep-proofs', folder()))).toBe(1)
    const said = t.takeErr()
    expect(said).toContain('larger than 64 KiB')
    expect(said).toContain('Keep fewer')
    expect(said).not.toContain('No key may sign here')
    expect(snapshot()).toEqual(before)
  }, 300_000)

  it('verifies an old release only with the real chain: a gap or other bytes do not help', async () => {
    await grow(3)
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ chained: 3 })
    t.takeErr()
    const r = await reader()
    try {
      expect((await r.check(chain[0]!.file)).out).toMatchObject({ status: 'verified' })
      // Release 2 is replaced by a proof with other bytes that claims the same place.
      rmSync(chain[2]!.file)
      await follow(chain[1]!, 'r00002.proof.json', { commit: { algorithm: 'sha1', id: '7'.repeat(40) } })
      expect((await r.check(chain[0]!.file)).out).toMatchObject({ status: 'invalid' })
      expect((await r.check(chain[1]!.file)).out).toMatchObject({ status: 'invalid' })
      // --accept stores nothing for a release that is not verified.
      expect(await r.check(chain[1]!.file, '--accept')).toMatchObject({ code: 1, out: { accepted: false } })
      expect(r.accepted()).toBe(false)
      expect((await r.check(chain[3]!.file)).out).toMatchObject({ status: 'verified' })
    } finally {
      r.done()
    }
  }, 120_000)

  it('verifies an old release when someone added many longer side chains to the folder', async () => {
    await grow(3)
    expect(await run(t.dir, ...replace('--keep-proofs', folder(), '--json'))).toBe(0)
    t.takeOut()
    t.takeErr()
    // With no key: 20 side chains after release 0, each one longer than the chain of the person.
    for (let side = 0; side < 20; side++) {
      let before: { id: string; record: ReleaseRecord } = chain[0]!
      for (let step = 0; step < 5; step++)
        before = await follow(
          before,
          `s${side}-${step}.proof.json`,
          { commit: { algorithm: 'sha1', id: (side.toString(16) + step).padStart(40, 'e') } },
          [],
        )
    }
    const r = await reader()
    try {
      expect((await r.check(chain[0]!.file)).out).toMatchObject({ status: 'verified' })
    } finally {
      r.done()
    }
  }, 120_000)

  /** A proof of the same release record with `signatures`: the same ID. */
  const copyOf = (made: Made, name: string, signatures: { person: string; key: string; signature: string }[]) =>
    writeFileSync(join(folder(), name), jsonText(proofToJson({ bytes: made.bytes, signatures })))
  const dry = async (...more: string[]) => {
    const code = await unsigned(...replace('--keep-proofs', folder(), '--dry-run', '--json', ...more))
    const said = t.takeErr()
    expect(code, said).toBe(0)
    return { result: JSON.parse(t.takeOut()) as Result, said }
  }

  it('keeps the accepted release when a copy of it with no good signature comes first in the folder', async () => {
    await grow(3)
    // The copy has the bytes of release 3, so the same ID, and sorts before the proof of the person.
    copyOf(chain[3]!, '0000-copy.proof.json', badSignature())
    // With no accepted release the last release of the chain is release 3, not release 2.
    let { result } = await dry()
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 3, notKept: [] })
    accept(3)
    ;({ result } = await dry())
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 3, notKept: [] })
  }, 60_000)

  it('counts and shows each release that a release named with --keep keeps through its chain', async () => {
    await grow(3)
    accept(3)
    // Two releases after the accepted one. The person names the later one: it keeps the one before it.
    const four = await follow(chain[3]!, 'zz-4.proof.json')
    const five = await follow(four, 'zz-5.proof.json')
    const { result, said } = await dry('--keep', five.id)
    expect(result.kept).toEqual([chain[3]!.id, five.id].toSorted())
    // Release 4 is kept through release 5: it is not a release that the change does not keep.
    expect(result.notKept).toEqual([])
    expect(said).not.toContain('Do not keep')
    // Releases 0, 1, 2 and 4 are kept only through a later kept ID.
    expect(result.chained).toBe(4)
    expect(said).toContain('Statements of removed devices that you keep: 6')
    expect(linesWith(said, five.id)).toBe(1)
    expect(linesWith(said, chain[3]!.id)).toBe(1)
  }, 60_000)

  it('does not refuse two releases with one number after the accepted one: it keeps neither and shows both', async () => {
    await grow(3)
    accept(3)
    const a = await follow(chain[3]!, 'zz-a.proof.json', { commit: { algorithm: 'sha1', id: 'a'.repeat(40) } })
    const b = await follow(chain[3]!, 'zz-b.proof.json', { commit: { algorithm: 'sha1', id: 'b'.repeat(40) } })
    const { result, said } = await dry()
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 3 })
    expect(result.notKept.map((item) => item.id).toSorted()).toEqual([a.id, b.id].toSorted())
    for (const item of result.notKept) expect(item.reason).toContain('comes after release 3')
    expect(said).not.toContain('Two kept releases')
    expect(linesWith(said, `Do not keep  release 4 of `)).toBe(2)
  }, 60_000)

  it('does not keep a forged chain after the accepted release, and names each release of it once', async () => {
    await grow(3)
    accept(3)
    const four = await follow(chain[3]!, 'zz-4.proof.json')
    const five = await follow(four, 'zz-5.proof.json')
    // The project and branch of the accepted release, with a `previous` that is no release of the folder.
    const loose = await follow(chain[3]!, 'zz-loose.proof.json', { previous: 'stmt1:' + '9'.repeat(64), sequence: 7 })
    const { result, said } = await dry()
    expect(result).toMatchObject({ kept: [chain[3]!.id], chained: 3 })
    expect(result.notKept.map((item) => item.id).toSorted()).toEqual([four.id, five.id, loose.id].toSorted())
    for (const item of result.notKept) expect(item.reason).toContain('comes after release 3')
    for (const made of [four, five, loose]) {
      expect(said.split('\n').filter((line) => line.includes('Do not keep') && line.includes(made.id))).toHaveLength(1)
      expect(said.split('\n').filter((line) => line.includes('    Keep  ') && line.includes(made.id))).toHaveLength(0)
      expect(after(said, made.id, 3)[3]).toContain(`--keep ${made.id}`)
    }
  }, 60_000)

  it('refuses a forged release below the accepted one that has the number of a release that the chain keeps', async () => {
    await grow(3)
    accept(3)
    const before = snapshot()
    // A side chain that joins the chain of the person at its start, and one with a `previous` of no release.
    const forgeries = [
      () => follow(chain[0]!, 'zz-joins.proof.json', { commit: { algorithm: 'sha1', id: '1'.repeat(40) } }),
      () => follow(chain[1]!, 'zz-loose.proof.json', { previous: 'stmt1:' + '8'.repeat(64) }),
    ]
    for (const forge of forgeries) {
      const forged = await forge()
      const code = await unsigned(...replace('--keep-proofs', folder()))
      const said = t.takeErr()
      expect(code).toBe(1)
      expect(said).toContain('A kept release has the number of another release on one branch')
      expect(said).toContain(forged.id)
      // The line of the forged release has no mark. The line of the release on the accepted chain has one.
      const lines = said.split('\n')
      expect(lines.find((line) => line.includes(forged.id))).not.toContain('the rules of this command keep this one')
      expect(lines.filter((line) => line.includes('(the rules of this command keep this one)'))).toHaveLength(1)
      expect(said).not.toContain('No key may sign here')
      rmSync(forged.file)
    }
    expect(snapshot()).toEqual(before)
  }, 60_000)

  it('walks back 10,000 proofs from the accepted release, and stops at a wrong number or another branch', async () => {
    // 10,000 releases after release 0 with no good signature: only release 0 is of the removed device.
    let top: Made = chain[0]!
    for (let i = 1; i <= 10_000; i++) top = await follow(top, `j${String(i).padStart(5, '0')}.proof.json`, {}, [])
    const project = chain[0]!.record.project
    const branch = chain[0]!.record.branch
    const acceptTop = (made: Made) =>
      writeFileSync(
        checkpointFile(t.env.home, project, branch),
        jsonText({
          id: made.id,
          sequence: made.record.sequence,
          manifest: made.record.manifest,
          updatedAt: 'x',
          project,
          branch,
          policy: made.record.policy,
          rotation: null,
          segment: null,
        }),
      )
    mkdirSync(join(checkpointFile(t.env.home, project, branch), '..'), { recursive: true })
    acceptTop(top)
    const started = Date.now()
    let { result } = await dry()
    expect(Date.now() - started).toBeLessThan(120_000)
    expect(result).toMatchObject({ kept: [chain[0]!.id], chained: 0, notKept: [] })
    // A release on the walk with another branch, or a number that does not go down by one, ends the walk.
    for (const fields of [{ branch: branch + 'x' }, { sequence: 5 }]) {
      const odd = await follow(chain[0]!, 'k-odd.proof.json', fields, [])
      const accepted = await follow(odd, 'k-top.proof.json', { sequence: odd.record.sequence + 1, branch }, [])
      acceptTop(accepted)
      ;({ result } = await dry())
      expect(result.kept).toEqual([])
      expect(result.notKept).toEqual([
        {
          id: chain[0]!.id,
          release: expect.stringMatching(/^release 0 of /),
          reason: expect.stringContaining('side chain'),
        },
      ])
    }
  }, 600_000)

  it('keeps nothing when the accepted release is not in the folder, and says why for each release', async () => {
    await grow(2)
    const project = chain[0]!.record.project
    const branch = chain[0]!.record.branch
    writeCheckpoint(t.env.home, project, branch, {
      id: 'stmt1:' + '5'.repeat(64),
      sequence: 1,
      manifest: chain[1]!.record.manifest,
      updatedAt: '2027-01-01T00:00:00Z',
      policy: chain[1]!.record.policy,
      rotation: null,
      segment: null,
    })
    const { result, said } = await dry()
    expect(result).toMatchObject({ kept: [], chained: 0 })
    const reasons = new Map(result.notKept.map((item) => [item.id, item.reason]))
    expect(reasons.get(chain[0]!.id)).toContain('side chain')
    expect(reasons.get(chain[1]!.id)).toContain('accepted another release 1')
    expect(reasons.get(chain[2]!.id)).toContain('comes after release 1')
    for (const made of chain) expect(after(said, made.id, 0)[0]).toContain('Do not keep')
    // The accepted release itself has no proof in the paths: the person gets a line for it, with its ID.
    const absent = 'stmt1:' + '5'.repeat(64)
    expect(result.acceptedWithNoProof).toEqual([{ id: absent, release: expect.stringContaining('release 1 of ') }])
    expect(said).toContain('The paths hold no proof of release 1 of ')
    expect(said).toContain(`name it with --keep ${absent}.`)
  }, 60_000)

  it('stops and signs nothing when the checkpoint cannot be read', async () => {
    const path = checkpointFile(t.env.home, chain[0]!.record.project, chain[0]!.record.branch)
    mkdirSync(join(path, '..'), { recursive: true })
    const before = snapshot()
    for (const make of [() => writeFileSync(path, 'not json'), () => (rmSync(path), mkdirSync(path))]) {
      make()
      for (const more of [[], ['--dry-run']]) {
        expect(await unsigned(...replace('--keep-proofs', folder(), ...more))).toBe(1)
        const said = t.takeErr()
        expect(said).toContain('Nothing was signed')
        expect(said).not.toContain('No key may sign here')
        expect(snapshot()).toEqual(before)
      }
    }
  }, 60_000)

  it('chooses for each project of one folder: the accepted release of one, the last release of the other', async () => {
    await grow(1)
    accept(1)
    const project = chain[0]!.record.project
    const other = await follow(chain[0]!, 'zz-other.proof.json', {
      project: project.slice(0, -1) + (project.endsWith('0') ? '1' : '0'),
      previous: null,
      sequence: 0,
    })
    const { result, said } = await dry()
    expect(result).toMatchObject({ kept: [chain[1]!.id, other.id].toSorted(), chained: 1, notKept: [] })
    expect(after(said, other.id, 1)[1]!.trim()).toBe(NO_RECORD)
    expect(after(said, chain[1]!.id, 1)[1]).not.toContain(NO_RECORD)
  }, 60_000)

  it('refuses --keep of a twin of the accepted release, and keeps a named forged release as kept', async () => {
    await grow(3)
    accept(3)
    // Release 3 with other bytes, with no good signature: only --keep could keep it.
    const twin = await follow(
      chain[2]!,
      'zz-twin.proof.json',
      { commit: { algorithm: 'sha1', id: '2'.repeat(40) } },
      badSignature(),
    )
    expect(await unsigned(...replace('--keep-proofs', folder(), '--keep', twin.id, '--dry-run'))).toBe(1)
    expect(t.takeErr()).toContain(twin.id)
    rmSync(twin.file)
    const forged = await follow(chain[3]!, 'zz-forged.proof.json')
    const { result, said } = await dry('--keep', forged.id, '--keep', forged.id)
    expect(result).toMatchObject({ kept: [chain[3]!.id, forged.id].toSorted(), notKept: [] })
    expect(linesWith(said, forged.id)).toBe(1)
    expect(after(said, forged.id, 0)[0]).toMatch(/^ {4}Keep {2}release 4 of /)
  }, 60_000)

  it('keeps a statement that is not a release only with a good signature of the removed device, and says what it is', async () => {
    const bytes = new TextEncoder().encode('not a record')
    const a = readKeyFile(key('a'))
    const signature = await t.env.signer.sign(a, RELEASE_NAMESPACE, bytes)
    const id = await recordId('stmt1', bytes)
    const write = (signatures: { person: string; key: string; signature: string }[]) =>
      writeFileSync(join(folder(), 'note.proof.json'), jsonText(proofToJson({ bytes, signatures })))
    // With a signature that does not verify, or of another person, it is no candidate.
    for (const signatures of [badSignature(), [{ person: 'keylog1:' + '3'.repeat(64), key: a.line, signature }]]) {
      write(signatures)
      expect((await dry()).result).toMatchObject({ kept: [r0.release], notKept: [] })
    }
    write([{ person: me.config.person, key: a.line, signature }])
    const { result, said } = await dry()
    expect(result.kept).toEqual([r0.release, id].toSorted())
    expect(after(said, id, 0)[0]).toContain('Keep  a statement that is not a release')
  }, 60_000)

  it('never prints a control character from a record or a file name in the lines before the signature', async () => {
    await grow(1)
    accept(1)
    // A release on another branch with a control character, and a release after the accepted one in a file
    // with one.
    const odd = await follow(chain[0]!, 'zz-odd.proof.json', {
      branch: 'branch1:\u001b[2Jx‮',
      previous: null,
      sequence: 0,
    })
    const late = await follow(chain[1]!, '\u001b]0;owned\u0007.proof.json')
    const { result, said } = await dry()
    expect(result.kept).toEqual([chain[1]!.id, odd.id].toSorted())
    expect(result.notKept.map((item) => item.id)).toEqual([late.id])
    expect(hasControl(said.replace(/\n/g, ' '))).toBe(false)
    expect(hasControl(JSON.stringify(result))).toBe(false)
  }, 60_000)
})
