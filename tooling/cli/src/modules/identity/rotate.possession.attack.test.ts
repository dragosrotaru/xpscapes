/**
 * Attacks on the proof of each added device in `xpscapes rotate`: the touches that a change costs, the refusals that
 * must cost no signature and write nothing in the private folder, the nodes that must get nothing after a refusal,
 * and a node or a copy of a key log that holds a rotation with no proof of an added device.
 */
import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyLog, type Signed } from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { startFakeNode } from '../publish/testing.ts'
import type { Env } from '../shared/_domain/env.ts'
import { hasControl } from '../shared/_domain/plain.ts'
import { loadIdentity, saveKeyLog, type Identity } from './_repo/home.ts'
import { logToJson } from './_schemas/keylog.ts'
import { sshKeygenSigner, type Signer } from './_services/signer.ts'

const exec = promisify(execFile)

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

/** Each file of a folder, with its bytes: the proof that a refusal writes nothing there. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name)
    if (statSync(path).isFile()) out[name] = readFileSync(path, 'base64')
  }
  return out
}

/** A signer around `inner` that counts each call to sign, by the name of the key file. */
function counting(inner: Signer): { signer: Signer; calls: () => Record<string, number> } {
  const counts = new Map<string, number>()
  return {
    signer: {
      async sign(k, namespace, bytes) {
        counts.set(basename(k.path), (counts.get(basename(k.path)) ?? 0) + 1)
        return inner.sign(k, namespace, bytes)
      },
      holds: (k) => inner.holds(k),
      refusal: (k) => inner.refusal?.(k),
    },
    calls: () => Object.fromEntries(counts),
  }
}

describe('a refusal of an added device', () => {
  it('writes nothing in the private folder and sends nothing when the touch of an added device fails', async () => {
    const node = await startFakeNode()
    try {
      const c = t.hardware('c')
      const spare = t.software('spare')
      const { signer, calls } = counting({
        sign: async (k, namespace, bytes) => {
          if (k.path === c.path) throw Error('The time for the touch ran out.')
          return t.env.signer.sign(k, namespace, bytes)
        },
        holds: (k) => t.env.signer.holds(k),
      })
      const env: Env = { ...t.env, cwd: t.dir, signer, fetch: globalThis.fetch }
      const before = tree(t.env.home)
      const argv = ['rotate', '--with', key('paper'), '--key', key('a'), '--backup', c.path, ...pq]
      expect(await start([...argv, '--recovery', spare.path + '.pub', '--node', node.url], env)).toBe(1)
      expect(t.takeErr()).toContain('The time for the touch ran out.')
      // The device signs first and refuses: the recovery key is never asked. Nothing left this computer.
      expect(calls()).toEqual({ c: 1 })
      expect(tree(t.env.home)).toEqual(before)
      expect(node.requests).toEqual([])
    } finally {
      await node.stop()
    }
  })

  it('costs no signature and writes nothing when an added device is only a public key', async () => {
    const lone = t.publicOnly('lone')
    const spare = t.software('spare')
    const { signer, calls } = counting(t.env.signer)
    const before = tree(t.env.home)
    const argv = ['rotate', '--with', key('paper'), '--key', lone.path, ...pq, '--recovery', spare.path + '.pub']
    expect(await start([...argv, '--keep-nothing'], { ...t.env, cwd: t.dir, signer })).toBe(1)
    expect(t.takeErr()).toContain('Nothing was signed.')
    expect(calls()).toEqual({})
    expect(tree(t.env.home)).toEqual(before)
  })

  it('costs no signature when an added hardware key cannot sign because no person is at a terminal', async () => {
    // Real key files and the real ssh-keygen. The recovery key and the device that stays are key files.
    const local = testEnv()
    try {
      const keys = join(local.dir, 'keys')
      for (const name of ['device', 'paper', 'paper2'])
        await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', join(keys, name)])
      const real = sshKeygenSigner({ vars: local.env.vars, terminal: false, io: local.io })
      const env: Env = { ...local.env, cwd: local.dir, signer: real }
      const init = ['init', '--software', '--key', join(keys, 'device'), '--recovery', join(keys, 'paper.pub')]
      expect(await start(init, env), local.io.stderr.join('\n')).toBe(0)
      local.takeErr()
      local.takeOut()
      // The public part of a hardware key and its handle file: the signer holds it, but a hardware key signs only
      // for a person at a terminal.
      writeFileSync(join(keys, 'hw.pub'), testKey('sk-ed25519').publicKey + ' test\n')
      writeFileSync(join(keys, 'hw'), 'handle\n')
      const { signer, calls } = counting(real)
      const before = tree(local.env.home)
      const argv = ['rotate', '--with', join(keys, 'paper'), '--key', join(keys, 'device'), '--backup']
      const code = await start(
        [...argv, join(keys, 'hw'), '--software', '--recovery', join(keys, 'paper2.pub'), '--offline'],
        { ...env, signer },
      )
      expect(code).toBe(1)
      expect(local.takeErr()).toContain('A hardware key signs only for a person at a terminal.')
      expect(calls()).toEqual({})
      expect(tree(local.env.home)).toEqual(before)
    } finally {
      local.cleanup()
    }
  }, 60_000)
})

describe('the texts of an added device', () => {
  it('shows the path of a device with control characters only through plain()', async () => {
    const c = t.hardware('c\u001b[2Jx', 0x01)
    const spare = t.software('spare')
    const argv = ['rotate', '--with', key('paper'), '--key', key('a'), '--backup', c.path, ...pq]
    expect(await start([...argv, '--recovery', spare.path + '.pub'], { ...t.env, cwd: t.dir })).toBe(1)
    const said = t.takeErr()
    expect(said).toContain('PIN')
    expect(hasControl(said.replace(/\n/g, ' '))).toBe(false)
    // And on a change that works.
    t.setFlags('c\u001b[2Jx', 0x05)
    expect(await start([...argv, '--recovery', spare.path + '.pub'], { ...t.env, cwd: t.dir })).toBe(0)
    expect(hasControl(t.takeErr().replace(/\n/g, ' '))).toBe(false)
  })
})

/** A change from `a` to `c` with the rotate command, kept on this computer. */
async function rotated(...more: string[]): Promise<Signed[]> {
  const c = t.hardware('c')
  const spare = t.software('spare')
  const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
  expect(await start([...argv, ...more, '--offline'], { ...t.env, cwd: t.dir }), t.io.stderr.join('\n')).toBe(0)
  t.takeErr()
  t.takeOut()
  return (await loadIdentity(t.env.home)).log
}

describe('a node and a copy of a key log', () => {
  it('the stand-in node refuses a rotation with no proof of the added device, and takes the one of rotate', async () => {
    const log = await rotated('--keep-nothing')
    expect(log.at(-1)!.signatures).toHaveLength(2)
    const node = await startFakeNode()
    try {
      const post = async (sent: readonly Signed[]) => {
        const answer = await fetch(node.url + '/api/v1/identities', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ log: logToJson(sent) }),
        })
        return { status: answer.status, text: await answer.text() }
      }
      const last = log.at(-1)!
      const without = [...log.slice(0, -1), { bytes: last.bytes, signatures: [last.signatures[0]!] }]
      const refused = await post(without)
      expect(refused.status).toBe(400)
      expect(refused.text).toContain('The entry has the wrong number of signatures.')
      const twice = [...log.slice(0, -1), { bytes: last.bytes, signatures: [last.signatures[0]!, last.signatures[0]!] }]
      const bad = await post(twice)
      expect(bad.status).toBe(400)
      expect(bad.text).toContain('A signature of the entry is missing or bad.')
      expect((await post(log)).status).toBe(201)
    } finally {
      await node.stop()
    }
  })

  it('rotate --fetch refuses a copy whose rotation lists a device with no proof, and changes nothing', async () => {
    const log = await rotated('--keep-nothing')
    // The local copy goes back to the first entry.
    saveKeyLog(t.env.home, me.log)
    const last = log.at(-1)!
    const without = [...log.slice(0, -1), { bytes: last.bytes, signatures: [last.signatures[0]!] }]
    t.env.fetch = async () =>
      new Response(JSON.stringify({ person: me.config.person, head: 'x', log: logToJson(without) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    const before = tree(t.env.home)
    expect(await start(['rotate', '--fetch', 'https://node.example.org'], { ...t.env, cwd: t.dir })).toBe(1)
    expect(t.takeErr()).toContain('is not valid: The entry has the wrong number of signatures.. Nothing changed.')
    expect(tree(t.env.home)).toEqual(before)
  })

  it('keeps a release of the removed device and proves the added device in one change, and a node takes it', async () => {
    const { root } = makeScape(t, 'night-walk')
    expect(await start(['sign', '--json'], { ...t.env, cwd: root })).toBe(0)
    const r0 = JSON.parse(t.takeOut()) as { release: string }
    t.takeErr()
    const { signer, calls } = counting(t.env.signer)
    const node = await startFakeNode()
    try {
      const c = t.hardware('c')
      const spare = t.software('spare')
      const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
      const more = ['--keep-proofs', join(root, 'releases'), '--node', node.url, '--json']
      const env: Env = { ...t.env, cwd: t.dir, signer, fetch: globalThis.fetch }
      expect(await start([...argv, ...more], env), t.io.stderr.join('\n')).toBe(0)
      const out = JSON.parse(t.takeOut())
      expect(out).toMatchObject({ kept: [r0.release], sent: [{ state: 'stored' }] })
      expect(calls()).toEqual({ paper: 1, c: 1 })
      const log = (await loadIdentity(t.env.home)).log
      expect((await verifyLog(log)).status).toBe('valid')
      expect(node.identities.get(me.config.person)!.state.head).toBe(out.head)
    } finally {
      await node.stop()
    }
  })
})
