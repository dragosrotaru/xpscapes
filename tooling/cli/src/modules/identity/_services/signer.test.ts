import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hasMlDsa, readPublicKey, verifySignature } from '../../../deps.ts'
import { start } from '../../../main.ts'
import { makeScape, testEnv, type TestEnv } from '../../../testing.ts'
import { utf8 } from '../../shared/_domain/bytes.ts'
import type { Env } from '../../shared/_domain/env.ts'
import { readKeyFile, type KeyFile } from '../_domain/keys.ts'
import { findSshKeygen, signChecked, signingVars, sshKeygenSigner } from './signer.ts'

/** These tests use the real `ssh-keygen` with key files that they make. No hardware key is touched. */
const sshTypes = (() => {
  try {
    return execFileSync('ssh', ['-Q', 'key'], { encoding: 'utf8' }).split('\n')
  } catch {
    return []
  }
})()
const hasSsh = sshTypes.includes('ssh-ed25519')
const hybridType = sshTypes.find((type) => type === 'ssh-mldsa44-ed25519' || type === 'ssh-mldsa44-ed25519@openssh.com')

let t: TestEnv
let real: Env
beforeEach(() => {
  t = testEnv()
  real = { ...t.env, signer: sshKeygenSigner({ vars: t.env.vars, terminal: false, io: t.io }) }
})
afterEach(() => t.cleanup())

function makeKey(name: string, type: string): KeyFile {
  const path = join(t.dir, 'keys', name)
  execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', 'test', '-f', path])
  return readKeyFile(path)
}
const scratchFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith('xpscapes-sign-')).length

describe('the ssh-keygen signer', () => {
  it.runIf(hasSsh)('signs with a key file, and a reader accepts the bytes', async () => {
    const key = makeKey('plain', 'ed25519')
    const before = scratchFolders()
    const message = utf8('a release')
    const signature = await signChecked(real.signer, key, 'xpscapes-release@1', message)
    expect(signature).toContain('-----BEGIN SSH SIGNATURE-----')
    const policy = { namespace: 'xpscapes-release@1', key: readPublicKey(key.line).blob }
    expect((await verifySignature(signature, message, policy)).status).toBe('valid')
    // Another purpose and another message both fail.
    expect((await verifySignature(signature, message, { ...policy, namespace: 'xpscapes-keylog@1' })).status).toBe(
      'invalid',
    )
    expect((await verifySignature(signature, utf8('another release'), policy)).status).toBe('invalid')
    // The message file and the signature file are gone.
    expect(scratchFolders()).toBe(before)
  })

  it.runIf(hasSsh && hybridType !== undefined)('signs with a hybrid key of this OpenSSH', async () => {
    if (!(await hasMlDsa())) return
    const key = makeKey('pq', 'mldsa44-ed25519')
    expect(key.type).toBe(hybridType)
    expect(key.hardware).toBe(false)
    await expect(signChecked(real.signer, key, 'xpscapes-release@1', utf8('a release'))).resolves.toContain(
      'SSH SIGNATURE',
    )
  })

  it.runIf(hasSsh)('says why a key did not sign', async () => {
    const key = makeKey('plain', 'ed25519')
    await expect(
      real.signer.sign({ ...key, path: key.path + '-absent' }, 'xpscapes-release@1', utf8('x')),
    ).rejects.toThrow('did not sign')
  })

  it('refuses a hardware key when no person is at a terminal', async () => {
    const key = t.hardware('a')
    await expect(real.signer.sign(key, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('person at a terminal')
  })

  it('refuses a signature that a reader would refuse', async () => {
    const key = t.software('one')
    const other = t.software('two')
    const wrongKey = { sign: () => t.env.signer.sign(other, 'xpscapes-release@1', utf8('x')) }
    await expect(signChecked(wrongKey, key, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('not good')
    const wrongPurpose = { sign: () => t.env.signer.sign(key, 'xpscapes-keylog@1', utf8('x')) }
    await expect(signChecked(wrongPurpose, key, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('another purpose')
    const noTouch = t.hardware('h', 0)
    await expect(signChecked(t.env.signer, noTouch, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('touched')
  })

  it('never reaches a key agent and never asks another program for the PIN', () => {
    const vars = signingVars({ PATH: '/bin', SSH_AUTH_SOCK: '/tmp/agent', SSH_ASKPASS: '/tmp/answer', HOME: '/home/x' })
    expect(vars).toEqual({ PATH: '/bin', HOME: '/home/x', SSH_ASKPASS_REQUIRE: 'never' })
  })

  it('finds ssh-keygen only at a full path', () => {
    expect(() => findSshKeygen({ PATH: '' })).toThrow('not installed')
    expect(() => findSshKeygen({ PATH: '.:relative/bin' })).toThrow('not installed')
    expect(() => findSshKeygen({ XPSCAPES_SSH_KEYGEN: join(t.dir, 'absent') })).toThrow('no program is there')
    if (hasSsh) expect(findSshKeygen({ PATH: process.env.PATH })).toMatch(/ssh-keygen(\.exe)?$/)
  })
})

describe('the whole way with real key files', () => {
  it.runIf(hasSsh)('makes an identity, signs a release and verifies it', async () => {
    const device = makeKey('device', 'ed25519')
    const paper = makeKey('paper', 'ed25519')
    const argv = ['init', '--software', '--key', device.path, '--recovery', paper.path + '.pub']
    if (hybridType && (await hasMlDsa())) argv.push('--pq', makeKey('pq', 'mldsa44-ed25519').path)
    expect(await start(argv, real)).toBe(0)
    t.takeOut()
    const { root } = makeScape(t, 'real-keys')
    expect(await start(['sign', '--json'], { ...real, cwd: root })).toBe(0)
    const signed = JSON.parse(t.takeOut())
    expect(signed.complete).toBe(true)
    expect(await start(['verify', signed.package, '--proof', signed.proof, '--json'], { ...real, cwd: root })).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ status: 'verified', release: signed.release })
  })
})
