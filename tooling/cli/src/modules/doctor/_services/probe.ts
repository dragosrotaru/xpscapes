import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { accessSync, constants, existsSync, realpathSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { REQUIRED_NODE_PQC, hasMlDsa } from '../../../deps.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { findSshKeygen } from '../../identity/_services/signer.ts'
import type { ComputerProbe, Read } from '../_domain/checks.ts'

/**
 * Reads the versions of the programs on this computer. It starts each program directly with a list of
 * arguments, never through a shell, and it never uses the network.
 */

type Vars = Readonly<Record<string, string | undefined>>

const TIMEOUT = 10_000
const MAX_OUTPUT = 1024 * 1024

/** The first program with this name in the absolute folders of `PATH`. */
export function findProgram(name: string, vars: Vars): string | null {
  const names = process.platform === 'win32' ? [name + '.exe', name] : [name]
  for (const dir of (vars.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    for (const file of names) {
      const path = join(dir, file)
      try {
        accessSync(path, constants.X_OK)
        return path
      } catch {
        // Try the next folder.
      }
    }
  }
  return null
}

function environment(vars: Vars): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(vars)) if (value !== undefined) out[name] = value
  return out
}

type Output = { status: number | null; stdout: string; stderr: string }

/**
 * Starts a program with a list of arguments and no shell. Nothing when it cannot start. The output is not
 * trimmed: the first columns of a line can be spaces.
 */
export function start(program: string | null, args: readonly string[], vars: Vars): Output | null {
  if (program === null) return null
  const result = spawnSync(program, [...args], {
    encoding: 'utf8',
    env: environment(vars),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: TIMEOUT,
    maxBuffer: MAX_OUTPUT,
  })
  if (result.error) return null
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** The version line of a program. Some programs, such as `ssh -V`, write it to the error stream. */
function version(program: string | null, args: readonly string[], vars: Vars): string | null {
  const output = start(program, args, vars)
  if (!output) return null
  return output.stdout.trim() || output.stderr.trim() || null
}

function sshKeyTypes(ssh: string | null, vars: Vars): string[] {
  const output = start(ssh, ['-Q', 'key'], vars)
  if (!output || output.status !== 0) return []
  return output.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function nodePqc(): string[] {
  const supported: string[] = []
  for (const algorithm of REQUIRED_NODE_PQC) {
    try {
      generateKeyPairSync(algorithm as never)
      supported.push(algorithm)
    } catch {
      // This Node does not have the algorithm.
    }
  }
  return supported
}

/**
 * On macOS: true when the `ssh-sk-helper` of the active `ssh-keygen` links `libfido2`. The `ssh-keygen` of
 * Apple in `/usr/bin` often does not, and then it cannot use a hardware key.
 */
function fidoProvider(program: string | null, vars: Vars): boolean | undefined {
  if (process.platform !== 'darwin' || program === null) return undefined
  const otool = findProgram('otool', vars)
  if (otool === null) return undefined
  try {
    const real = realpathSync(program)
    const helper =
      real === '/usr/bin/ssh-keygen'
        ? '/usr/libexec/ssh-sk-helper'
        : resolve(dirname(real), '..', 'libexec', 'ssh-sk-helper')
    if (!existsSync(helper)) return undefined
    return /libfido2/i.test(version(otool, ['-L', helper], vars) ?? '')
  } catch {
    return undefined
  }
}

function keygen(vars: Vars): Read<{ path: string; version: string | null }> {
  let path: string
  try {
    path = findSshKeygen(vars)
  } catch (error) {
    return { fault: reason(error) }
  }
  // ssh-keygen prints no version. The ssh in the same folder comes from the same OpenSSH.
  const beside = join(dirname(path), process.platform === 'win32' ? 'ssh.exe' : 'ssh')
  return { value: { path, version: existsSync(beside) ? version(beside, ['-V'], vars) : null } }
}

/**
 * Reads this computer: the versions of Node, Git and OpenSSH, and the cryptography of Node. xpscapes never uses
 * Git LFS or Rust, so the probe does not start them.
 */
export async function probeHost(vars: Vars): Promise<ComputerProbe> {
  const ssh = findProgram('ssh', vars)
  const sshKeygen = keygen(vars)
  return {
    node: process.version,
    git: version(findProgram('git', vars), ['--version'], vars),
    openssh: version(ssh, ['-V'], vars),
    gitLfs: null,
    rustc: null,
    nodePqcAlgorithms: nodePqc(),
    sshKeyTypes: sshKeyTypes(ssh, vars),
    sshFidoProvider: fidoProvider('value' in sshKeygen ? sshKeygen.value.path : null, vars),
    sshKeygen,
    ssh,
    mlDsa: await hasMlDsa(),
  }
}
