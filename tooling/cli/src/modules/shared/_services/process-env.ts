import { homeFolder } from '../../identity/_repo/home.ts'
import { sshKeygenSigner } from '../../identity/_services/signer.ts'
import type { Env } from '../_domain/env.ts'
import { processIo } from './io.ts'

/** The real surroundings of a command: this process, this clock, real keys and the real network. */
export function processEnv(): Env {
  const vars = process.env
  // A person is present only when both the keyboard and the messages are a terminal.
  const terminal = process.stdin.isTTY === true && process.stderr.isTTY === true
  return {
    cwd: process.cwd(),
    home: homeFolder(vars),
    io: processIo,
    signer: sshKeygenSigner({ vars, terminal, io: processIo }),
    now: () => new Date(),
    fetch: (input, init) => fetch(input, init),
    terminal,
    vars,
  }
}
