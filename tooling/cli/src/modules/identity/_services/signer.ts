import { spawn } from 'node:child_process'
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import {
  SIGNER_FORM_TEXT,
  XPSCAPES_APPLICATION,
  canonicalSignature,
  readPublicKey,
  verifySignature,
} from '../../../deps.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { plain } from '../../shared/_domain/plain.ts'
import type { Io } from '../../shared/_services/io.ts'
import type { KeyFile } from '../_domain/keys.ts'

/**
 * Makes a signature in the OpenSSH format (SSHSIG) with the key of a file.
 *
 * The tool never holds a key, a PIN or a passphrase. The real signer starts `ssh-keygen`, and the key or the
 * hardware token asks the person directly. A test gives a signer that uses test keys.
 */
export interface Signer {
  /** The signature text in its one form, as a reader takes it. */
  sign(key: KeyFile, namespace: string, bytes: Uint8Array): Promise<string>
  /**
   * True when this signer can reach the private part of the key: the key file, or the handle of a key inside a
   * hardware token. A command asks it before the first key signs. A public key alone cannot sign.
   */
  holds(key: KeyFile): boolean
  /**
   * The refusal that `sign` will give for this key before it asks the key, or nothing. A command asks it before the
   * first key signs, so that such a refusal costs no signature of another key.
   */
  refusal?(key: KeyFile): string | undefined
}

const NO_TERMINAL = 'A hardware key signs only for a person at a terminal. Run this command yourself in a terminal.'

type Vars = Readonly<Record<string, string | undefined>>

/** The `ssh-keygen` to use: `$XPSCAPES_SSH_KEYGEN`, or the first one in `PATH`. */
export function findSshKeygen(vars: Vars): string {
  const chosen = vars.XPSCAPES_SSH_KEYGEN
  const names = process.platform === 'win32' ? ['ssh-keygen.exe', 'ssh-keygen'] : ['ssh-keygen']
  const candidates = chosen
    ? [chosen]
    : (vars.PATH ?? '')
        .split(delimiter)
        .filter((dir) => isAbsolute(dir))
        .flatMap((dir) => names.map((name) => join(dir, name)))
  for (const candidate of candidates) {
    try {
      if (!isAbsolute(candidate)) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try the next folder.
    }
  }
  throw new Failure(
    chosen
      ? `XPSCAPES_SSH_KEYGEN names ${chosen}, and no program is there.`
      : 'ssh-keygen is not installed. Install OpenSSH 10.6 or later and run xpscapes doctor.',
  )
}

/**
 * The environment of `ssh-keygen`. Hardware keys never reach an agent so the physical token always verifies the
 * person directly; software keys (such as the post-quantum hybrid key) may optionally use `SSH_AUTH_SOCK` when
 * loaded in `ssh-agent` to avoid repeated passphrase prompts.
 */
export function signingVars(vars: Vars, options?: { allowAgent?: boolean }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  const blocked = options?.allowAgent
    ? ['SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE']
    : ['SSH_AUTH_SOCK', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE']
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined || blocked.includes(name)) continue
    out[name] = value
  }
  out.SSH_ASKPASS_REQUIRE = 'never'
  return out
}

/** The place of the scratch folder of a signature: `$TMPDIR` when it is a full path, else the folder of the system. */
function scratchBase(vars: Vars): string {
  const chosen = vars.TMPDIR
  return chosen && isAbsolute(chosen) ? chosen : tmpdir()
}

/** The signals that stop a signature, with the usual exit code: a closed terminal, Ctrl-C, a stop from the system. */
const STOP_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const
const STOP_SIGNALS = Object.keys(STOP_CODES) as (keyof typeof STOP_CODES)[]

/**
 * The signer for real keys. The message waits in a private scratch folder. The folder goes away on each path:
 * after the signature, after a failure, and after Ctrl-C, a closed terminal or a stop from the system while
 * ssh-keygen runs.
 */
export function sshKeygenSigner(options: { vars: Vars; terminal: boolean; io: Io }): Signer {
  let program: string | undefined
  return {
    async sign(key, namespace, bytes) {
      if (key.hardware && !options.terminal) throw new Failure(NO_TERMINAL)
      program ??= findSshKeygen(options.vars)
      const dir = mkdtempSync(join(scratchBase(options.vars), 'xpscapes-sign-'))
      // The exit code after a signal: 128 and the number of the signal.
      let stopped: number | undefined
      let stop: ((signal: NodeJS.Signals) => void) | undefined
      try {
        const message = join(dir, 'message')
        writeFileSync(message, bytes, { flag: 'wx', mode: 0o600 })
        // For non-hardware keys (e.g. post-quantum hybrid key), try ssh-agent first when SSH_AUTH_SOCK is set
        // so the person does not re-type the software passphrase on every sign. Hardware keys NEVER use an agent.
        if (!key.hardware && options.vars.SSH_AUTH_SOCK) {
          const pubFile = join(dir, 'key.pub')
          writeFileSync(pubFile, `${key.line}\n`, { flag: 'wx', mode: 0o600 })
          const agentOk = await new Promise<boolean>((resolve) => {
            const agentChild = spawn(program!, ['-Y', 'sign', '-U', '-f', pubFile, '-n', namespace, message], {
              env: signingVars(options.vars, { allowAgent: true }),
              stdio: ['ignore', 'ignore', 'ignore'],
            })
            agentChild.once('error', () => resolve(false))
            agentChild.once('close', (code) => resolve(code === 0))
          })
          if (agentOk) {
            return oneForm(readFileSync(message + '.sig', 'utf8'))
          }
        }
        if (key.hardware) options.io.err(`Sign with ${plain(key.path)}: give the PIN, then touch the key.`)
        const failure = await new Promise<string | undefined>((resolve) => {
          const child = spawn(program!, ['-Y', 'sign', '-f', key.path, '-n', namespace, message], {
            env: signingVars(options.vars),
            // A hardware key talks to the person. A key file can ask for its passphrase on the terminal itself.
            stdio: key.hardware ? 'inherit' : ['ignore', 'ignore', 'pipe'],
          })
          // A signal stops ssh-keygen first. The cleanup below then runs, and the program ends.
          stop = (signal) => {
            stopped = STOP_CODES[signal as keyof typeof STOP_CODES]
            child.kill(signal)
          }
          for (const signal of STOP_SIGNALS) process.on(signal, stop)
          let stderr = ''
          child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
            if (stderr.length < 4096) stderr += chunk
          })
          child.once('error', (error) => resolve(error.message))
          child.once('exit', () => {
            if (stopped !== undefined) resolve('it was stopped.')
          })
          child.once('close', (code) => {
            const last = stderr.trim().split('\n').at(-1) ?? ''
            resolve(code === 0 ? undefined : last || `ssh-keygen stopped with code ${code}.`)
          })
        })
        if (failure !== undefined) throw new Failure(`The key ${plain(key.path)} did not sign: ${plain(failure)}`)
        return oneForm(readFileSync(message + '.sig', 'utf8'))
      } finally {
        if (stop) for (const signal of STOP_SIGNALS) process.off(signal, stop)
        rmSync(dir, { recursive: true, force: true })
        // After a signal the program ends here, with the usual exit code of that signal.
        if (stopped !== undefined) process.exit(stopped)
      }
    },
    holds(key) {
      // ssh-keygen signs with the file at this path. The tool gives it no agent, so the file must be here.
      return statSync(key.path, { throwIfNoEntry: false })?.isFile() ?? false
    },
    refusal: (key) => (key.hardware && !options.terminal ? NO_TERMINAL : undefined),
  }
}

/**
 * The one form of a signature that ssh-keygen just wrote on this computer. ssh-keygen gives about half of the
 * P-256 signatures a high s, and other versions can write other line ends or line lengths. A reader takes only the
 * one form (docs/packages/protocol/policy-change.md), so the tool stores that form. Only for a fresh signature of
 * this person: the tool never changes a signature text of another person.
 */
function oneForm(written: string): string {
  try {
    return canonicalSignature(written)
  } catch {
    throw new Failure(SIGNER_FORM_TEXT)
  }
}

/**
 * Signs, then checks the signature exactly as a reader will: the right key, the right purpose and, for a
 * hardware key, a touch and a PIN. Nothing that fails this check leaves the tool.
 */
export async function signChecked(signer: Signer, key: KeyFile, namespace: string, bytes: Uint8Array): Promise<string> {
  const signature = await signer.sign(key, namespace, bytes)
  const result = await verifySignature(signature, bytes, {
    namespace,
    key: readPublicKey(key.line).blob,
    application: XPSCAPES_APPLICATION,
    present: true,
    verified: true,
  })
  if (result.status === 'valid') return signature
  if (result.status === 'unsupported')
    throw new Failure(
      `This Node cannot check the signature of ${plain(key.path)}: ${result.reason} Use Node 24.7 or later.`,
    )
  const hint = /PIN/.test(result.reason)
    ? ' Make the hardware key again with -O verify-required, so that it asks for the PIN.'
    : ''
  throw new Failure(`The signature of ${plain(key.path)} is not good: ${result.reason}${hint}`)
}
