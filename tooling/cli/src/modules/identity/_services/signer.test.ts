import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { XPSCAPES_APPLICATION, hasMlDsa, readPublicKey, verifySignature } from '../../../deps.ts'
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
// OpenSSH 10.6 and later write the one name of the hybrid type. The name of OpenSSH 10.5 is refused.
const hybridType = sshTypes.find((type) => type === 'ssh-mldsa44-ed25519')
const mlDsa = await hasMlDsa()
/** A stand-in for ssh-keygen is a Node program. Its first line names this Node, which needs a path with no space. */
const canStandIn = process.platform !== 'win32' && !/\s/.test(process.execPath)

let t: TestEnv
let real: Env
/** The scratch folder of the signer in a test: `$TMPDIR` of the test, so that the test sees only its own folders. */
let scratch: string
beforeEach(() => {
  t = testEnv()
  scratch = join(t.dir, 'tmp')
  mkdirSync(scratch)
  const vars = { ...t.env.vars, TMPDIR: scratch }
  real = { ...t.env, vars, signer: sshKeygenSigner({ vars, terminal: false, io: t.io }) }
})
afterEach(() => t.cleanup())

function makeKey(name: string, type: string): KeyFile {
  const path = join(t.dir, 'keys', name)
  execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', 'test', '-f', path])
  return readKeyFile(path)
}

/**
 * Writes a stand-in for ssh-keygen. It writes its process ID and the message path to `$STAND_IN_NOTE`. Then it
 * signs (`sign`), fails (`fail`) or waits for a stop (`wait`), as `$STAND_IN` says.
 */
function standIn(): string {
  const path = join(t.dir, 'stand-in-keygen')
  const program = [
    '#!' + process.execPath,
    "const { writeFileSync } = require('node:fs')",
    'const message = process.argv.at(-1)',
    'writeFileSync(process.env.STAND_IN_NOTE, JSON.stringify({ pid: process.pid, message }))',
    "if (process.env.STAND_IN === 'sign') writeFileSync(message + '.sig', 'stand-in signature')",
    "else if (process.env.STAND_IN === 'fail') { process.stderr.write('no key here\\n'); process.exitCode = 1 }",
    'else setTimeout(() => {}, 60_000)',
    '',
  ].join('\n')
  writeFileSync(path, program, { mode: 0o755 })
  return path
}
const note = () => join(t.dir, 'stand-in.json')
const readNote = () => JSON.parse(readFileSync(note(), 'utf8')) as { pid: number; message: string }
const listeners = () =>
  process.listenerCount('SIGHUP') + process.listenerCount('SIGINT') + process.listenerCount('SIGTERM')

describe('the ssh-keygen signer', () => {
  it.runIf(hasSsh)('signs with a key file, and a reader accepts the bytes', async () => {
    const key = makeKey('plain', 'ed25519')
    const message = utf8('a release')
    const signature = await signChecked(real.signer, key, 'xpscapes-release@1', message)
    expect(signature).toContain('-----BEGIN SSH SIGNATURE-----')
    const policy = {
      namespace: 'xpscapes-release@1',
      key: readPublicKey(key.line).blob,
      application: XPSCAPES_APPLICATION,
    }
    expect((await verifySignature(signature, message, policy)).status).toBe('valid')
    // Another purpose and another message both fail.
    expect((await verifySignature(signature, message, { ...policy, namespace: 'xpscapes-keylog@1' })).status).toBe(
      'invalid',
    )
    expect((await verifySignature(signature, utf8('another release'), policy)).status).toBe('invalid')
    // The message file and the signature file are gone.
    expect(readdirSync(scratch)).toEqual([])
  })

  it.runIf(hasSsh && hybridType !== undefined && mlDsa)('signs with a hybrid key of this OpenSSH', async () => {
    const key = makeKey('pq', 'mldsa44-ed25519')
    expect(key.type).toBe(hybridType)
    expect(key.hardware).toBe(false)
    await expect(signChecked(real.signer, key, 'xpscapes-release@1', utf8('a release'))).resolves.toContain(
      'SSH SIGNATURE',
    )
  })

  it('holds a key only when the file that ssh-keygen signs with is on this computer', () => {
    const signer = sshKeygenSigner({ vars: {}, terminal: false, io: t.io })
    const key = t.software('one')
    // The test signer keeps the private part in memory: only `one.pub` is on the disk.
    expect(signer.holds(key)).toBe(false)
    writeFileSync(key.path, 'a private key\n')
    expect(signer.holds(key)).toBe(true)
    // A folder is not a key file.
    const folder = t.publicOnly('folder')
    mkdirSync(folder.path)
    expect(signer.holds(folder)).toBe(false)
  })

  it.runIf(hasSsh)('says why a key did not sign', async () => {
    const key = makeKey('plain', 'ed25519')
    await expect(
      real.signer.sign({ ...key, path: key.path + '-absent' }, 'xpscapes-release@1', utf8('x')),
    ).rejects.toThrow('did not sign')
  })

  it.runIf(canStandIn)('works in a scratch folder in $TMPDIR, removes it and leaves no signal handler', async () => {
    const vars = { PATH: '', XPSCAPES_SSH_KEYGEN: standIn(), TMPDIR: scratch, STAND_IN_NOTE: note() }
    const before = listeners()
    const key = t.software('one')
    const signer = sshKeygenSigner({ vars: { ...vars, STAND_IN: 'sign' }, terminal: false, io: t.io })
    await expect(signer.sign(key, 'xpscapes-release@1', utf8('x'))).resolves.toBe('stand-in signature')
    const { message } = readNote()
    expect(message.startsWith(join(scratch, 'xpscapes-sign-'))).toBe(true)
    expect(readdirSync(scratch)).toEqual([])
    expect(listeners()).toBe(before)
    // A failure also removes the folder and the handlers.
    const failing = sshKeygenSigner({ vars: { ...vars, STAND_IN: 'fail' }, terminal: false, io: t.io })
    await expect(failing.sign(key, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('no key here')
    expect(readdirSync(scratch)).toEqual([])
    expect(listeners()).toBe(before)
    // A TMPDIR that is not a full path is not used.
    const relative = sshKeygenSigner({ vars: { ...vars, STAND_IN: 'sign', TMPDIR: 'tmp' }, terminal: false, io: t.io })
    await relative.sign(key, 'xpscapes-release@1', utf8('x'))
    expect(readNote().message.startsWith(join(scratch, 'xpscapes-sign-'))).toBe(false)
  })

  // SIGHUP comes when the person closes the terminal window during the PIN or touch prompt.
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)
    it.runIf(canStandIn)(`removes its scratch folder and ends with ${code} on ${signal}`, async () => {
      const key = t.software('one')
      const script = join(t.dir, 'sign.ts')
      const signerFile = fileURLToPath(new URL('./signer.ts', import.meta.url))
      const keysFile = fileURLToPath(new URL('../_domain/keys.ts', import.meta.url))
      writeFileSync(
        script,
        [
          `const { sshKeygenSigner } = await import(${JSON.stringify(signerFile)})`,
          `const { readKeyFile } = await import(${JSON.stringify(keysFile)})`,
          'const io = { out() {}, err() {} }',
          'const vars = { ...process.env }',
          'const signer = sshKeygenSigner({ vars, terminal: false, io })',
          `await signer.sign(readKeyFile(${JSON.stringify(key.path)}), 'xpscapes-release@1', new Uint8Array([1]))`,
          '',
        ].join('\n'),
      )
      const vars = {
        PATH: '',
        XPSCAPES_SSH_KEYGEN: standIn(),
        TMPDIR: scratch,
        STAND_IN_NOTE: note(),
        STAND_IN: 'wait',
      }
      const child = spawn(process.execPath, [script], { env: vars, stdio: 'ignore' })
      const ended = new Promise<number | null>((done) => child.once('exit', (exit) => done(exit)))
      try {
        // The stand-in writes its note when ssh-keygen would ask for the PIN.
        for (let wait = 0; !existsSync(note()) && wait < 200; wait++) await new Promise((done) => setTimeout(done, 50))
        expect(existsSync(note())).toBe(true)
        const { pid } = readNote()
        expect(readdirSync(scratch).filter((name) => name.startsWith('xpscapes-sign-'))).toHaveLength(1)
        child.kill(signal)
        expect(await ended).toBe(code)
        expect(readdirSync(scratch)).toEqual([])
        // ssh-keygen stops too.
        expect(() => process.kill(pid, 0)).toThrow()
      } finally {
        child.kill('SIGKILL')
      }
    })

  it('refuses a hardware key when no person is at a terminal', async () => {
    const key = t.hardware('a')
    await expect(real.signer.sign(key, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('person at a terminal')
  })

  it('refuses a signature that a reader would refuse', async () => {
    const key = t.software('one')
    const other = t.software('two')
    const wrongKey = { sign: () => t.env.signer.sign(other, 'xpscapes-release@1', utf8('x')), holds: () => true }
    await expect(signChecked(wrongKey, key, 'xpscapes-release@1', utf8('x'))).rejects.toThrow('not good')
    const wrongPurpose = { sign: () => t.env.signer.sign(key, 'xpscapes-keylog@1', utf8('x')), holds: () => true }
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
    if (hybridType && mlDsa) argv.push('--pq', makeKey('pq', 'mldsa44-ed25519').path)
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
