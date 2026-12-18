/**
 * Surroundings for the tests of the tool: a scratch folder, a private home folder inside it, collected output,
 * a fixed clock and a signer that holds test keys. Only tests import this file.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { hybridKey, testKey } from './deps.testing.ts'
import { start } from './main.ts'
import { readKeyFile, type KeyFile } from './modules/identity/_domain/keys.ts'
import { loadIdentity, type Identity } from './modules/identity/_repo/home.ts'
import { logToJson } from './modules/identity/_schemas/keylog.ts'
import type { Signer } from './modules/identity/_services/signer.ts'
import { writeProjectFile } from './modules/scape/_repo/folder.ts'
import { newProjectId, slug, type Project } from './modules/scape/_schemas/project.ts'
import type { Env } from './modules/shared/_domain/env.ts'
import { jsonText } from './modules/shared/_services/files.ts'
import { memoryIo } from './modules/shared/_services/io.ts'

type Sign = (bytes: Uint8Array, namespace: string) => string | Promise<string>

export function testEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'xpscapes-cli-'))
  mkdirSync(join(dir, 'keys'))
  const keys = new Map<string, Sign>()
  const flagsOf = new Map<string, number>()
  const io = memoryIo()
  const signer: Signer = {
    async sign(key, namespace, bytes) {
      const sign = keys.get(key.path)
      if (!sign) throw Error('The test has no key at ' + key.path)
      return sign(bytes, namespace)
    },
    holds: (key) => keys.has(key.path),
  }
  const env: Env = {
    cwd: dir,
    home: join(dir, 'home'),
    io,
    signer,
    now: () => new Date('2027-01-02T03:04:05Z'),
    fetch: async () => {
      throw Error('A test gives its own network.')
    },
    terminal: false,
    // Git must not read the settings of the person who runs the tests.
    vars: {
      PATH: process.env.PATH,
      HOME: dir,
      USER: 'tester',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      // Git must not pack or prune objects in the background after a commit: a test copies a repository right
      // after one, and a file of .git/objects that goes away during the copy fails the copy.
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'gc.auto',
      GIT_CONFIG_VALUE_0: '0',
      GIT_CONFIG_KEY_1: 'maintenance.auto',
      GIT_CONFIG_VALUE_1: 'false',
    },
  }
  /** Adds a key file `keys/<name>.pub`. The signer of the test holds the private part. */
  const addKey = (name: string, publicKey: string, sign: Sign): KeyFile => {
    const path = join(dir, 'keys', name)
    writeFileSync(path + '.pub', publicKey + ' test\n')
    keys.set(path, sign)
    return readKeyFile(path)
  }
  return {
    dir,
    env,
    io,
    addKey,
    /** A stand-in for a hardware key. `flags` 0x05 is a touch and a PIN; 0x01 is a touch only. */
    hardware(name: string, flags = 0x05): KeyFile {
      const key = testKey('sk-ed25519')
      const path = join(dir, 'keys', name)
      flagsOf.set(path, flags)
      return addKey(name, key.publicKey, (bytes, namespace) => key.sign(bytes, namespace, flagsOf.get(path)))
    },
    /** Changes what a hardware stand-in reports from now on: 0x01 is a touch with no PIN, 0 is no touch. */
    setFlags(name: string, flags: number): void {
      flagsOf.set(join(dir, 'keys', name), flags)
    },
    software(name: string): KeyFile {
      const key = testKey()
      return addKey(name, key.publicKey, (bytes, namespace) => key.sign(bytes, namespace))
    },
    /** Only the public part `keys/<name>.pub` of a hardware key: the signer of the test does not hold it. */
    publicOnly(name: string): KeyFile {
      const path = join(dir, 'keys', name)
      writeFileSync(path + '.pub', testKey('sk-ed25519').publicKey + ' test\n')
      return readKeyFile(path)
    },
    /** A hybrid post-quantum key. Nothing where this Node has no ML-DSA. */
    async hybrid(name: string): Promise<KeyFile | undefined> {
      const key = await hybridKey()
      return key && addKey(name, key.publicKey, (bytes, namespace) => key.sign(bytes, namespace))
    },
    /** The collected lines of the result, as one text. It empties the collection. */
    takeOut(): string {
      return io.stdout.splice(0).join('\n')
    },
    takeErr(): string {
      return io.stderr.splice(0).join('\n')
    },
    // A real node of a test can still write a file for a moment after it stops. Node tries again on ENOTEMPTY.
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

export type TestEnv = ReturnType<typeof testEnv>

/**
 * Makes an identity with the real `init` command: a hardware stand-in `a`, a hybrid key `pq` when this Node has
 * ML-DSA, and a recovery key that stays out of the home folder.
 */
export async function makeIdentity(
  t: TestEnv,
  options: { backup?: boolean; hybrid?: boolean } = {},
): Promise<Identity & { hybrid: KeyFile | undefined }> {
  const argv = ['init', '--key', t.hardware('a').path, '--recovery', t.software('paper').path + '.pub']
  if (options.backup) argv.push('--backup', t.hardware('b').path)
  const hybrid = options.hybrid === false ? undefined : await t.hybrid('pq')
  if (hybrid) argv.push('--pq', hybrid.path)
  const code = await start(argv, t.env)
  if (code !== 0) throw Error('init failed: ' + t.io.stderr.join('\n'))
  t.io.stdout.length = 0
  t.io.stderr.length = 0
  return { ...(await loadIdentity(t.env.home)), hybrid }
}

/** Puts the key log of one person into the contacts of another home folder. */
export function addContact(home: string, identity: Identity): void {
  const file = join(home, 'contacts', identity.config.person.slice('keylog1:'.length) + '.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    jsonText({
      person: identity.config.person,
      personHex: identity.config.person.slice('keylog1:'.length),
      displayName: identity.config.label,
      log: logToJson(identity.log),
    }),
  )
}

export function git(t: TestEnv, cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: t.env.vars as NodeJS.ProcessEnv, encoding: 'utf8' }).trim()
}

/** A small Scape folder with a project file and one commit. `files` are paths from the folder to texts. */
export function makeScape(
  t: TestEnv,
  name: string,
  files: Record<string, string> = { 'content/tempo.pal': '96\n', 'content/band/keys.pal': 'tempo\n' },
  project: Partial<Project> = {},
): { root: string; project: Project } {
  const root = join(t.dir, name)
  const title = name.replace(
    /(^|-)([a-z])/g,
    (_, gap: string, letter: string) => (gap ? ' ' : '') + letter.toUpperCase(),
  )
  for (const [path, text] of Object.entries({ 'scape.pal': `(scape "${title}")\n`, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const made: Project = {
    v: 1,
    project: newProjectId(),
    branch: 'branch1:main',
    repo: slug(title) + '.git',
    ...project,
  }
  writeProjectFile(root, made)
  git(t, root, 'init', '-q', '-b', 'main')
  git(t, root, 'add', '-A')
  git(t, root, 'commit', '-q', '-m', 'Start')
  return { root, project: made }
}
