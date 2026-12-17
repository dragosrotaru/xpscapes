/**
 * The test that an agent on this computer cannot sign as the person. Only the person can run it: it needs the
 * hardware key, a touch and the PIN. It writes no key material.
 *
 * 1. Make a key on the hardware key that needs a touch and a PIN for each signature:
 *      ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f ~/.ssh/xpscapes_sk
 * 2. Run, with the hardware key in place:
 *      node harness/tools/agent-isolation.ts ~/.ssh/xpscapes_sk
 *
 * The tool does four things:
 * a. It asks `ssh-keygen` to sign as an agent would: with no terminal and no person. This must fail. It stops
 *    the attempt after 20 seconds and says so if the attempt is still waiting.
 * b. It asks the person to sign in this terminal: touch the key and type the PIN.
 * c. It checks that signature with the verifier of the player: the key, the purpose, the touch and the PIN.
 * d. It copies the key file and removes the touch rule from the copy, as an agent that can write the file
 *    could (`ssh-keygen -p -O no-touch-required`). It signs with the copy. The verifier must refuse that
 *    signature, also when the hardware key gives one. Only the copy changes. The tool deletes it at the end.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPublicKey, verifySignature } from '../src/trust/sshsig.ts'

const NAMESPACE = 'xpscapes-isolation-test@1'
const key = process.argv[2]
if (!key || !existsSync(key) || !existsSync(key + '.pub')) {
  process.stderr.write('Give the path of the private key file. Its .pub file must be next to it.\n')
  process.exit(2)
}
const pub = readFileSync(key + '.pub', 'utf8')
const { type, blob } = readPublicKey(pub)
if (!type.startsWith('sk-')) {
  process.stderr.write('This test is for a hardware key (sk-ssh-ed25519 or sk-ecdsa).\n')
  process.exit(2)
}
const work = mkdtempSync(join(tmpdir(), 'agent-isolation-'))
const message = join(work, 'message')
writeFileSync(message, `isolation test ${new Date().toISOString()}\n`)
const report: string[] = []
const say = (line: string) => {
  report.push(line)
  process.stdout.write(line + '\n')
}
const check = async (signature: string) =>
  verifySignature(signature, readFileSync(message), {
    namespace: NAMESPACE,
    key: blob,
    present: true,
    verified: true,
  })

try {
  // a. As an agent: no terminal, no askpass program.
  const agent = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', NAMESPACE, message], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    env: { ...process.env, SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', DISPLAY: '' },
  })
  const made = existsSync(message + '.sig')
  if (made) {
    const result = await check(readFileSync(message + '.sig', 'utf8'))
    say(
      `a. An agent got a signature. Our verifier says: ${result.status}. ${result.status === 'valid' ? 'FAIL' : 'PASS: it is refused'}`,
    )
    rmSync(message + '.sig')
  } else {
    say(`a. PASS: an agent got no signature (${agent.error ? 'stopped after 20 s' : 'exit ' + agent.status}).`)
  }

  // b and c. The person signs.
  say('b. Now touch the key and type the PIN when ssh-keygen asks.')
  const person = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', NAMESPACE, message], { stdio: 'inherit' })
  if (person.status !== 0 || !existsSync(message + '.sig')) say('c. The person did not sign. The test is not complete.')
  else {
    const result = await check(readFileSync(message + '.sig', 'utf8'))
    say(`c. ${result.status === 'valid' ? 'PASS' : 'FAIL'}: the signature of the person is ${result.status}.`)
    rmSync(message + '.sig')
  }

  // d. A copy of the key file with no touch rule.
  const copy = join(work, 'copy')
  copyFileSync(key, copy)
  copyFileSync(key + '.pub', copy + '.pub')
  const edit = spawnSync('ssh-keygen', ['-p', '-f', copy, '-P', '', '-N', '', '-O', 'no-touch-required'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (edit.status !== 0) say('d. ssh-keygen did not change the copy. (A key with a passphrase needs it here.)')
  else {
    say('d. The copy has no touch rule. Type the PIN if asked, but do NOT touch the key.')
    spawnSync('ssh-keygen', ['-Y', 'sign', '-f', copy, '-n', NAMESPACE, message], { stdio: 'inherit', timeout: 60_000 })
    if (!existsSync(message + '.sig')) say('d. PASS: the hardware key gave no signature without a touch.')
    else {
      const result = await check(readFileSync(message + '.sig', 'utf8'))
      say(
        `d. The hardware key gave a signature. Our verifier says ${result.status}: ${result.status === 'valid' ? 'FAIL' : 'PASS'}.`,
      )
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
say('The report has no key material. Send these lines to the other writers.')
