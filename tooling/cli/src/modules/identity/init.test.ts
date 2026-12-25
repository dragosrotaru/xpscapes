import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hasMlDsa, verifyLog } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { readKeyLine } from './_domain/keys.ts'
import { identityFiles, loadIdentity } from './_repo/home.ts'
import { logFromJson } from './_schemas/keylog.ts'
import { hasControl } from '../shared/_domain/plain.ts'

/** A test that needs ML-DSA says "skipped" on a Node without it. */
const mlDsa = await hasMlDsa()

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

const pub = (path: string) => path + '.pub'

describe('xpscapes init', () => {
  it('makes an identity that each device signed, and keeps it private', async () => {
    const a = t.hardware('a')
    const b = t.hardware('b')
    const pq = await t.hybrid('pq')
    const paper = t.software('paper')
    const argv = [
      'init',
      '--key',
      a.path,
      '--backup',
      b.path,
      '--recovery',
      pub(paper.path),
      '--label',
      'Dana',
      '--json',
    ]
    if (pq) argv.push('--pq', pq.path)
    expect(await start(argv, t.env)).toBe(0)
    const printed = JSON.parse(t.takeOut())
    const files = identityFiles(t.env.home)
    const log = logFromJson(JSON.parse(readFileSync(files.keylog, 'utf8')))
    const checked = await verifyLog(log)
    expect(checked.status).toBe('valid')
    if (checked.status !== 'valid') return
    expect(printed.person).toBe(checked.state.person)
    expect(log[0]!.signatures).toHaveLength(pq ? 3 : 2)
    expect(checked.state.entries[0]!.entry.devices).toEqual([a.line, b.line, ...(pq ? [pq.line] : [])].toSorted())
    expect(checked.state.entries[0]!.entry.suites).toEqual([a.type, ...(pq ? [pq.type] : [])].toSorted())
    // The recovery key is only a hash in the log, and it is no device.
    expect(JSON.stringify(checked.state.entries[0]!.entry)).not.toContain(paper.line.split(' ')[1])
    expect(JSON.parse(readFileSync(files.config, 'utf8'))).toMatchObject({
      person: printed.person,
      label: 'Dana',
      primaryKeyPath: a.path,
      backupKeyPath: b.path,
      nodes: [],
    })
    expect(statSync(files.config).mode & 0o777).toBe(0o600)
    expect(statSync(files.keylog).mode & 0o777).toBe(0o600)
    expect(statSync(t.env.home).mode & 0o777).toBe(0o700)
    expect((await loadIdentity(t.env.home)).state.person).toBe(printed.person)
  })

  it('never replaces an identity', async () => {
    const first = await makeIdentity(t)
    const before = readFileSync(identityFiles(t.env.home).keylog)
    expect(await start(['init', '--key', t.hardware('c').path, '--recovery', pub(t.software('q').path)], t.env)).toBe(1)
    expect(t.takeErr()).toContain(first.config.person)
    expect(readFileSync(identityFiles(t.env.home).keylog).equals(before)).toBe(true)
  })

  it('needs a hardware key, unless the person accepts a key file', async () => {
    const soft = t.software('soft')
    const paper = t.software('paper')
    expect(await start(['init', '--key', soft.path, '--recovery', pub(paper.path)], t.env)).toBe(1)
    expect(t.takeErr()).toContain('not a hardware key')
    expect(existsSync(t.env.home)).toBe(false)
    expect(await start(['init', '--key', soft.path, '--recovery', pub(paper.path), '--software'], t.env)).toBe(0)
  })

  it('refuses a hardware key that gave a touch and no PIN, and writes nothing', async () => {
    const touch = t.hardware('touch', 0x01)
    expect(await start(['init', '--key', touch.path, '--recovery', pub(t.software('paper').path)], t.env)).toBe(1)
    expect(t.takeErr()).toContain('PIN')
    expect(existsSync(identityFiles(t.env.home).config)).toBe(false)
  })

  it('needs a recovery key that is no device', async () => {
    const a = t.hardware('a')
    expect(await start(['init', '--key', a.path], t.env)).toBe(2)
    expect(t.takeErr()).toContain('recovery key')
    expect(await start(['init', '--key', a.path, '--recovery', pub(a.path)], t.env)).toBe(1)
    expect(t.takeErr()).toContain('cannot be a device key')
    expect(
      await start(['init', '--key', a.path, '--backup', a.path, '--recovery', pub(t.software('p').path)], t.env),
    ).toBe(1)
    expect(t.takeErr()).toContain('more than once')
    expect(existsSync(identityFiles(t.env.home).config)).toBe(false)
  })

  it('warns when the private part of the recovery key is on this computer', async () => {
    const a = t.hardware('a')
    const paper = t.software('paper')
    writeFileSync(paper.path, 'the private part')
    expect(await start(['init', '--key', a.path, '--recovery', paper.path], t.env)).toBe(0)
    const said = t.takeErr()
    expect(said).toContain('private part of a recovery key is on this computer: ' + paper.path)
    expect(said).not.toContain('the private part\n')
  })

  it('says that the file beside a hardware recovery key is only a handle', async () => {
    const a = t.hardware('a')
    const safe = t.hardware('safe')
    writeFileSync(safe.path, 'the handle')
    expect(await start(['init', '--key', a.path, '--recovery', pub(safe.path)], t.env)).toBe(0)
    const said = t.takeErr()
    expect(said).toContain(safe.path + ' is the handle of your hardware recovery key')
    expect(said).not.toContain('private part of a recovery key')
  })

  it('takes only a hybrid key as the post-quantum key, and only a plain address as a node', async () => {
    const a = t.hardware('a')
    const paper = pub(t.software('paper').path)
    expect(await start(['init', '--key', a.path, '--recovery', paper, '--pq', t.software('s').path], t.env)).toBe(1)
    expect(t.takeErr()).toContain('hybrid key')
    expect(await start(['init', '--key', a.path, '--recovery', paper, '--node', 'http://example.org'], t.env)).toBe(2)
    expect(t.takeErr()).toContain('https')
    expect(
      await start(['init', '--key', a.path, '--recovery', paper, '--node', 'https://node.example.org/'], t.env),
    ).toBe(0)
    expect((await loadIdentity(t.env.home)).config.nodes).toEqual(['https://node.example.org'])
  })

  it('checks each argument before the first signature, and a refusal writes nothing', async () => {
    const a = t.hardware('a')
    const paper = pub(t.software('paper').path)
    let signatures = 0
    const counted = {
      ...t.env,
      signer: {
        sign: (...input: Parameters<typeof t.env.signer.sign>) => {
          signatures++
          return t.env.signer.sign(...input)
        },
        holds: (key: Parameters<typeof t.env.signer.holds>[0]) => t.env.signer.holds(key),
      },
    }
    const init = (...more: string[]) => start(['init', '--key', a.path, '--recovery', paper, ...more], counted)
    const nodes = Array.from({ length: 17 }, (_, n) => ['--node', `https://n${n}.example.org`]).flat()
    const wrong: [string[], string][] = [
      [['--label', ''], 'label'],
      [['--label', 'x'.repeat(101)], 'label'],
      [['--label', 'bell\u0007'], 'label'],
      [['--label', 'line\nbreak'], 'label'],
      [nodes, '16'],
      [['--node', 'https://a.example.org', '--node', 'ftp://b.example.org'], 'https'],
      [['--backup', t.dir + '/keys/absent'], 'absent'],
      [['--pq', t.dir + '/keys/absent'], 'absent'],
      [['--recovery', t.dir + '/keys/absent.pub'], 'absent'],
    ]
    for (const [more, said] of wrong) {
      const code = await init(...more)
      expect([1, 2], JSON.stringify(more)).toContain(code)
      const err = t.takeErr()
      expect(err, JSON.stringify(more)).toContain(said)
      expect(err, JSON.stringify(more)).not.toContain('stopped on a fault')
    }
    expect(await init('--label', '')).toBe(2)
    t.takeErr()
    expect(signatures).toBe(0)
    expect(existsSync(t.env.home)).toBe(false)
    // A label of 100 characters is good.
    expect(await init('--label', 'x'.repeat(100))).toBe(0)
    expect(signatures).toBe(1)
    expect((await loadIdentity(t.env.home)).config.label).toBe('x'.repeat(100))
  })

  it('refuses one key given twice, a device that is not present and a hardware key with no person at a terminal, before any key signs', async () => {
    const a = t.hardware('a')
    const b = t.hardware('b')
    const paper = pub(t.software('paper').path)
    const copy = t.addKey('copy', a.line, async () => {
      throw Error('The copy never signs.')
    })
    const lone = t.publicOnly('lone')
    const signed: string[] = []
    const signer = (refusal?: (key: { hardware: boolean }) => string | undefined) => ({
      ...t.env,
      signer: {
        sign: (...input: Parameters<typeof t.env.signer.sign>) => {
          signed.push(input[0].path)
          return t.env.signer.sign(...input)
        },
        holds: (key: Parameters<typeof t.env.signer.holds>[0]) => t.env.signer.holds(key),
        ...(refusal ? { refusal } : {}),
      },
    })
    const init = (env: typeof t.env, ...more: string[]) => start(['init', '--recovery', paper, ...more], env)
    for (const twice of [
      ['--key', a.path, '--backup', a.path],
      ['--key', a.path, '--backup', copy.path],
    ]) {
      expect(await init(signer(), ...twice)).toBe(1)
      expect(t.takeErr()).toContain(
        `You gave one device key more than once: ${a.path} and ${twice[3]} hold the same key. Give each device key ` +
          'once (--key, --backup, --pq). Nothing was signed.',
      )
    }
    // The first device is present, the second is only a public key: the first must not sign.
    expect(await init(signer(), '--key', a.path, '--backup', lone.path)).toBe(1)
    expect(t.takeErr()).toContain(
      `The device key ${lone.path} is not on this computer: only its public part is here. Each device of a new ` +
        'identity must be present and sign the first entry once.',
    )
    const noTerminal = 'A hardware key signs only for a person at a terminal. Run this command yourself in a terminal.'
    const refusing = signer((key) => (key.hardware ? noTerminal : undefined))
    expect(await init(refusing, '--key', a.path, '--backup', b.path)).toBe(1)
    expect(t.takeErr()).toContain(`${a.path}: ${noTerminal} Nothing was signed.`)
    expect(signed).toEqual([])
    expect(existsSync(t.env.home)).toBe(false)
    // The same keys, given once each and present: each device signs once, in the order of the entry.
    expect(await init(signer(), '--key', a.path, '--backup', b.path)).toBe(0)
    expect(signed).toEqual([a.path, b.path])
  })

  it('takes the name of the user as the label, and "me" when that name cannot be a label', async () => {
    const paper = pub(t.software('paper').path)
    t.env = { ...t.env, vars: { ...t.env.vars, USER: 'bell\u0007' } }
    expect(await start(['init', '--key', t.hardware('a').path, '--recovery', paper], t.env)).toBe(0)
    expect((await loadIdentity(t.env.home)).config.label).toBe('me')
  })

  it('needs --key', async () => {
    expect(await start(['init', '--recovery', pub(t.software('paper').path)], t.env)).toBe(2)
    expect(t.takeErr()).toContain('Give your key with --key')
    expect(existsSync(t.env.home)).toBe(false)
  })

  it('needs --recovery: a wrong use, before a key file is read', async () => {
    for (const key of [t.software('soft').path, t.dir + '/keys/none']) {
      expect(await start(['init', '--key', key], t.env)).toBe(2)
      expect(t.takeErr()).toContain('Give the public part of a recovery key with --recovery')
    }
    expect(existsSync(t.env.home)).toBe(false)
  })

  it.runIf(mlDsa)('says what a hybrid key can prove and what it cannot', async () => {
    const pq = await t.hybrid('pq')
    const argv = ['init', '--key', t.hardware('a').path, '--recovery', pub(t.software('paper').path)]
    expect(await start([...argv, '--pq', pq!.path], t.env)).toBe(0)
    const said = t.takeErr()
    expect(said).toContain('The hybrid key (--pq) is a key file.')
    expect(said).toContain('cannot prove that a person signed')
    expect(said).toContain('passphrase')
  })

  it('shows the identity', async () => {
    const identity = await makeIdentity(t)
    expect(await start(['init', '--show', '--json'], t.env)).toBe(0)
    const shown = JSON.parse(t.takeOut())
    expect(shown.person).toBe(identity.config.person)
    expect(shown.devices[0]).toMatchObject({ type: 'sk-ssh-ed25519@openssh.com', file: identity.config.primaryKeyPath })
    expect(shown.devices[0].fingerprint).toMatch(/^SHA256:/)
    expect(shown.recoveryKeys).toBe(1)
  })

  it('never prints a control character from the identity file', async () => {
    await makeIdentity(t)
    const file = identityFiles(t.env.home).config
    const config = JSON.parse(readFileSync(file, 'utf8'))
    // The companion app, or a hand, wrote the file.
    config.label = 'Dana\u001b]0;owned\u0007\u001b[2J'
    writeFileSync(file, JSON.stringify(config))
    expect(await start(['init', '--show'], t.env)).toBe(0)
    const shown = t.takeOut()
    expect(shown).toContain('Dana')
    expect(hasControl(shown.replace(/\n/g, ' '))).toBe(false)
  })

  it('refuses a key log that was changed on disk', async () => {
    await makeIdentity(t)
    const file = identityFiles(t.env.home).keylog
    const log = JSON.parse(readFileSync(file, 'utf8'))
    log[0].signatures.reverse()
    log[0].signatures[0] = log[0].signatures[0].replace(/[A-Za-z]/, (c: string) => (c === 'A' ? 'B' : 'A'))
    writeFileSync(file, JSON.stringify(log))
    expect(await start(['init', '--show'], t.env)).toBe(1)
    expect(t.takeErr()).toContain('not valid')
  })
})

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const str = (value: Buffer | string) => Buffer.concat([u32(Buffer.from(value).length), Buffer.from(value)])
const hardwareLine = (application: string) => {
  const type = 'sk-ssh-ed25519@openssh.com'
  return type + ' ' + Buffer.concat([str(type), str(Buffer.alloc(32, 7)), str(application)]).toString('base64')
}

describe('a key file', () => {
  it('reads the application of a hardware key and refuses a key of another application', () => {
    expect(readKeyLine(hardwareLine('ssh:xpscapes') + ' my key', 'the key')).toMatchObject({
      hardware: true,
      application: 'ssh:xpscapes',
      line: hardwareLine('ssh:xpscapes'),
    })
    expect(() => readKeyLine(hardwareLine('ssh:elsewhere'), 'the key')).toThrow('application=ssh:xpscapes')
    // The default application of OpenSSH is not the application of the tool.
    expect(() => readKeyLine(hardwareLine('ssh:'), 'the key')).toThrow(
      'The tool takes only a hardware key for the application ssh:xpscapes. Make one with ssh-keygen -O application=ssh:xpscapes.',
    )
    // The application comes from the key file: the message shows it in plain form.
    expect(() => readKeyLine(hardwareLine('ssh:\u001b[2J'), 'the key')).toThrow('the application ssh:?[2J.')
  })

  it('refuses a line whose type is not the type inside the key, and an unknown key type', () => {
    const good = hardwareLine('ssh:xpscapes')
    expect(() => readKeyLine('ssh-ed25519 ' + good.split(' ')[1], 'the key')).toThrow('not a public key')
    const rsa =
      'ssh-rsa ' +
      Buffer.concat([str('ssh-rsa'), str(Buffer.alloc(3, 1)), str(Buffer.alloc(256, 1))]).toString('base64')
    expect(() => readKeyLine(rsa, 'the key')).toThrow('key type ssh-rsa')
  })

  it('refuses a hybrid key of OpenSSH 10.5 and a compressed P-256 point: the protocol knows one form of a key', () => {
    const old = 'ssh-mldsa44-ed25519@openssh.com'
    const keys = Buffer.concat([Buffer.alloc(1312, 1), Buffer.alloc(32, 1)])
    const line = old + ' ' + Buffer.concat([str(old), str(keys)]).toString('base64')
    expect(() => readKeyLine(line, 'the key')).toThrow(
      'the key is not a public key: The key type ssh-mldsa44-ed25519@openssh.com is not allowed. Make the key again with OpenSSH 10.6 or later.',
    )
    const one = 'ssh-mldsa44-ed25519'
    expect(readKeyLine(one + ' ' + Buffer.concat([str(one), str(keys)]).toString('base64'), 'the key').type).toBe(one)
    const p256 = 'sk-ecdsa-sha2-nistp256@openssh.com'
    const point = Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 1)])
    const compressed =
      p256 + ' ' + Buffer.concat([str(p256), str('nistp256'), str(point), str('ssh:xpscapes')]).toString('base64')
    expect(() => readKeyLine(compressed, 'the key')).toThrow(
      'A P-256 key must have its point uncompressed: 65 bytes that start with 0x04.',
    )
  })
})
