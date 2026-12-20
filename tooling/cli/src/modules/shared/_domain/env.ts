import type { Signer } from '../../identity/_services/signer.ts'
import type { Io } from '../_services/io.ts'

/** What a command gets from the outside. A test gives its own folders, clock, signer and network. */
export type Env = {
  /** The folder that the person runs the command in. */
  cwd: string
  /** The private folder of the person: `$XPSCAPES_HOME`, or `.xpscapes` in the home folder. */
  home: string
  io: Io
  signer: Signer
  now: () => Date
  fetch: typeof fetch
  /** True when a person is at a terminal. A hardware key signs only then. */
  terminal: boolean
  /** The environment of the programs that the tool starts, such as Git. */
  vars: Readonly<Record<string, string | undefined>>
  /** Optional root bootstrap hex override for tests. Absent in normal CLI runs, which use ROOT_BOOTSTRAP. */
  bootstrap?: string | null
}

/** A command reads its own arguments and gives its exit code. It throws a `Failure` to refuse. */
export type Command = (argv: readonly string[], env: Env) => Promise<number>
