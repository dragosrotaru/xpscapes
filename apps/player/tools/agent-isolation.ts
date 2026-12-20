/**
 * The test that an agent on this computer cannot sign as the person. Only the person can run it: it needs the
 * hardware key, a touch and the PIN. It writes no key material.
 *
 * 1. Make a key on the hardware key that needs a touch and a PIN for each signature:
 *      ssh-keygen -t ed25519-sk -O verify-required -O application=ssh:xpscapes -f ~/.ssh/xpscapes_sk
 *    (On macOS, install Homebrew `openssh` so `ssh-keygen` has built-in `libfido2` support.)
 * 2. Run, with the hardware key in place:
 *      node apps/player/tools/agent-isolation.ts ~/.ssh/xpscapes_sk
 *
 * The tool does four things:
 * a. It asks `ssh-keygen` to sign as a headless agent: detached session (no `/dev/tty`), no askpass program.
 *    This must fail. It stops the attempt after 20 seconds if it is still waiting.
 * b. It asks the person to sign in this terminal: touch the key and type the PIN.
 * c. It checks that signature with the verifier of the player: the key, application (`ssh:xpscapes`),
 *    purpose, touch (UP=0x01) and PIN/biometric (UV=0x04).
 * d. It checks whether a local agent can silently strip the touch rule on a copy of the key file without a
 *    passphrase; if it can, it signs with the copy without touching the key and verifies refusal.
 */
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPublicKey, verifySignature, XPSCAPES_APPLICATION } from '@xpscapes/protocol/sshsig'
import { isHardwareSuite } from '@xpscapes/protocol/suites'

const NAMESPACE = 'xpscapes-isolation-test@1'
const key = process.argv[2]
if (!key || !existsSync(key) || !existsSync(key + '.pub')) {
  process.stderr.write('Give the path of the private key file. Its .pub file must be next to it.\n')
  process.exit(2)
}
const pub = readFileSync(key + '.pub', 'utf8')
const { type, blob } = readPublicKey(pub)
if (!isHardwareSuite(type)) {
  process.stderr.write(
    'This test is for a hardware key (sk-ssh-ed25519@openssh.com or sk-ecdsa-sha2-nistp256@openssh.com).\n',
  )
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
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })

/** Run ssh-keygen in a detached session (`setsid`) so `/dev/tty` is unreachable, matching a headless agent. */
function runHeadlessAgentSign(keyPath: string): Promise<{ status: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false
    const child = spawn('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', NAMESPACE, message], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', DISPLAY: '' },
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
      resolve({ status: null, timedOut: true })
    }, 20_000)
    child.on('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: code, timedOut: false })
    })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: -1, timedOut: false })
    })
  })
}

try {
  // a. As a headless agent: detached session (no /dev/tty), no askpass program.
  const agent = await runHeadlessAgentSign(key)
  const made = existsSync(message + '.sig')
  if (made) {
    const result = await check(readFileSync(message + '.sig', 'utf8'))
    const detail = result.status === 'valid' ? '' : ` (${result.reason})`
    say(
      `a. An agent got a signature. Our verifier says: ${result.status}${detail}. ${result.status === 'valid' ? 'FAIL' : 'PASS: it is refused'}`,
    )
    rmSync(message + '.sig')
  } else {
    say(`a. PASS: an agent got no signature (${agent.timedOut ? 'stopped after 20 s' : 'exit ' + agent.status}).`)
  }

  // b and c. The person signs.
  say('b. Now touch the key and type the PIN when ssh-keygen asks.')
  const person = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', key, '-n', NAMESPACE, message], { stdio: 'inherit' })
  if (person.status !== 0 || !existsSync(message + '.sig')) say('c. The person did not sign. The test is not complete.')
  else {
    const result = await check(readFileSync(message + '.sig', 'utf8'))
    if (result.status === 'valid') {
      const hexFlags = result.flags !== undefined ? '0x' + result.flags.toString(16).padStart(2, '0') : 'n/a'
      say(
        `c. PASS: the signature of the person is valid (type=${result.type}, flags=${hexFlags}, counter=${result.counter ?? 'n/a'}).`,
      )
    } else {
      say(`c. FAIL: the signature of the person is ${result.status} (${result.reason}).`)
    }
    rmSync(message + '.sig')
  }

  // d. A copy of the key file with no touch rule.
  const copy = join(work, 'copy')
  copyFileSync(key, copy)
  copyFileSync(key + '.pub', copy + '.pub')
  const edit = spawnSync('ssh-keygen', ['-p', '-f', copy, '-P', '', '-N', '', '-O', 'no-touch-required'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (edit.status !== 0) {
    say(
      'd. PASS: ssh-keygen refused to strip the touch rule without the passphrase (passphrase protects the key file).',
    )
  } else {
    say('d. The copy has no touch rule. Type the PIN if asked, but do NOT touch the key.')
    spawnSync('ssh-keygen', ['-Y', 'sign', '-f', copy, '-n', NAMESPACE, message], { stdio: 'inherit', timeout: 60_000 })
    if (!existsSync(message + '.sig')) say('d. PASS: the hardware key gave no signature without a touch.')
    else {
      const result = await check(readFileSync(message + '.sig', 'utf8'))
      const detail = result.status === 'valid' ? '' : ` (${result.reason})`
      say(
        `d. The hardware key gave a signature. Our verifier says ${result.status}${detail}: ${result.status === 'valid' ? 'FAIL' : 'PASS'}.`,
      )
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
say('The report has no key material. Send these lines to the other writers.')
