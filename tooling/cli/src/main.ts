/**
 * `xpscapes`: one tool for a person who makes a Scape. It makes an identity from hardware keys, starts a new
 * Scape folder, plays it during edits, borrows an expression, packs, signs, verifies and publishes a release.
 *
 * The tool never holds a key or a PIN. It asks `ssh-keygen` to sign, and it checks each signature with the same
 * reader that the viewer uses before it writes or sends anything.
 */
import type { Command, Env } from './modules/shared/_domain/env.ts'
import { EXIT, Failure, reason, wrongUse } from './modules/shared/_domain/failure.ts'
import { plain } from './modules/shared/_domain/plain.ts'
import { processIo, type Io } from './modules/shared/_services/io.ts'
import { VERSION } from './version.ts'

type Entry = { summary: string; load: () => Promise<{ run: Command }> }

/** The commands, in the order of a first use. Each one loads only when the person runs it. */
export const COMMANDS: Readonly<Record<string, Entry>> = {
  doctor: {
    summary: 'Check this computer, your identity and the Scape in this folder.',
    load: () => import('./modules/doctor/doctor.ts'),
  },
  init: {
    summary: 'Make your identity from your keys.',
    load: () => import('./modules/identity/init.ts'),
  },
  new: {
    summary: 'Make a new Scape folder.',
    load: () => import('./modules/scape/new.ts'),
  },
  dev: {
    summary: 'Play the Scape in this folder while you edit it.',
    load: () => import('./modules/dev/dev.ts'),
  },
  mcp: {
    summary: 'Let an AI tool read and change the Scape in this folder through MCP.',
    load: () => import('./modules/mcp/mcp.ts'),
  },
  borrow: {
    summary: 'Copy an expression from another Scape and keep a record of its source.',
    load: () => import('./modules/borrow/borrow.ts'),
  },
  pack: {
    summary: 'Write the package of this Scape.',
    load: () => import('./modules/package/pack.ts'),
  },
  sign: {
    summary: 'Approve a release of this Scape with your keys.',
    load: () => import('./modules/release/sign.ts'),
  },
  verify: {
    summary: 'Check a package and the approval of its owners.',
    load: () => import('./modules/release/verify.ts'),
  },
  publish: {
    summary: 'Send a signed release to a node.',
    load: () => import('./modules/publish/publish.ts'),
  },
  pkg: {
    summary: 'Create, validate, discover, lock, update, credit, and publish packages.',
    load: () => import('./modules/pkg/pkg.ts'),
  },
  prompt: {
    summary: 'Create signed creative prompts and browse public venue prompts.',
    load: () => import('./modules/prompt/prompt.ts'),
  },
  delegate: {
    summary: 'Let an agent key sign a limited number of drafts.',
    load: () => import('./modules/delegate/delegate.ts'),
  },
  owners: {
    summary: 'Change the owners of a project: propose, join, approve, drop, follow, status.',
    load: () => import('./modules/owners/owners.ts'),
  },
  scope: {
    summary: 'Manage a root place and its scopes: root, grant, renew, revoke, head, fetch, status.',
    load: () => import('./modules/scope/scope.ts'),
  },
  rotate: {
    summary: 'Change the keys of your identity with a recovery key.',
    load: () => import('./modules/identity/rotate.ts'),
  },
  recover: {
    summary: 'Recover an identity with social guardians: draft, approve, finish.',
    load: () => import('./modules/identity/recover.ts'),
  },
  contact: {
    summary: 'Add a person whose key log you accept, or show your contacts.',
    load: () => import('./modules/contacts/contact.ts'),
  },
  node: {
    summary: 'Start a local XP Scapes node or check the status of any node.',
    load: () => import('./modules/node/node.ts'),
  },
  app: {
    summary: 'Launch the XP Scapes App (Vault, Studio, and Local Node).',
    load: () => import('./modules/app/app.ts'),
  },
}

export type HelpPillar = {
  readonly title: string
  readonly commands: readonly (keyof typeof COMMANDS)[]
}

/** The 5 functional pillars used to organize `xpscapes --help`. */
export const HELP_PILLARS: readonly HelpPillar[] = [
  {
    title: 'Identity & Vault',
    commands: ['init', 'rotate', 'recover', 'contact', 'delegate'],
  },
  {
    title: 'Studio & Authoring',
    commands: ['new', 'dev', 'mcp', 'borrow', 'pack', 'doctor'],
  },
  {
    title: 'Verification',
    commands: ['verify', 'sign'],
  },
  {
    title: 'Publishing & Sharing',
    commands: ['publish', 'pkg', 'prompt', 'owners', 'scope'],
  },
  {
    title: 'Local Node & App',
    commands: ['node', 'app'],
  },
]

export function usage(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length))
  const sections: string[] = []
  for (const pillar of HELP_PILLARS) {
    sections.push(`${pillar.title}:`)
    for (const name of pillar.commands) {
      const entry = COMMANDS[name]
      if (entry) sections.push(`  ${name.padEnd(width)}  ${entry.summary}`)
    }
    sections.push('')
  }
  return [
    'xpscapes <command> [options]',
    '',
    'Create, verify, publish, and host XP Scapes from your terminal.',
    '',
    ...sections,
    'Run xpscapes <command> --help for the options of a command.',
    '',
    'Settings of the environment:',
    '  XPSCAPES_HOME        Your private folder. The default is .xpscapes in your home folder.',
    '  XPSCAPES_SSH_KEYGEN  The ssh-keygen program that signs. The default is the first one in PATH.',
    '  XPSCAPES_PLAYER      A folder with the built pages of the player, for xpscapes dev.',
    '  XPSCAPES_DEBUG       Set it to see the details of a fault of the tool itself.',
  ].join('\n')
}

/** Runs one command line and gives its exit code. */
export async function main(argv: readonly string[], env: Env): Promise<number> {
  const [name, ...rest] = argv
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
    env.io.out(usage())
    return name === undefined ? EXIT.usage : EXIT.ok
  }
  if (name === '--version' || name === 'version') {
    env.io.out(VERSION)
    return EXIT.ok
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
  if (!command) throw wrongUse(`xpscapes has no command ${name}.\n${usage()}`)
  return (await command.load()).run(rest, env)
}

/** The errors of the file system that a wrong path or a wrong permission causes, with the reason for a person. */
const FILE_ERRORS: Readonly<Record<string, string>> = {
  ENOENT: 'it is not there',
  EISDIR: 'it is a folder, not a file',
  ENOTDIR: 'a part of the path is a file, not a folder',
  EACCES: 'you have no permission for it',
  EPERM: 'the system does not permit this change',
  ELOOP: 'it has too many symbolic links',
  ENAMETOOLONG: 'the path is too long',
}

/** One line for an error of the file system that a person causes. Nothing for another error. */
export function fileProblem(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  const { code, path } = error as NodeJS.ErrnoException
  if (code === undefined || !Object.hasOwn(FILE_ERRORS, code) || typeof path !== 'string') return undefined
  return `The tool cannot use ${plain(path)}: ${FILE_ERRORS[code]}.`
}

/**
 * Runs a command line and turns a refusal into a message and an exit code. `env` can be a function that makes
 * the surroundings: then its refusal is reported in the same way, on the stderr of this process.
 */
export async function start(argv: readonly string[], env: Env | (() => Env)): Promise<number> {
  let io: Io = typeof env === 'function' ? processIo : env.io
  try {
    const ready = typeof env === 'function' ? env() : env
    io = ready.io
    return await main(argv, ready)
  } catch (error) {
    if (error instanceof Failure) {
      io.err(error.message)
      return error.exit
    }
    const problem = fileProblem(error)
    if (problem !== undefined) {
      io.err(problem)
      return EXIT.failed
    }
    const vars = typeof env === 'function' ? process.env : env.vars
    const detail = vars.XPSCAPES_DEBUG && error instanceof Error && error.stack ? error.stack : reason(error)
    io.err('xpscapes stopped on a fault: ' + detail)
    return EXIT.failed
  }
}
