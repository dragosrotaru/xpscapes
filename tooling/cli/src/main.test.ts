import { execFile, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { COMMANDS, HELP_PILLARS, fileProblem, start, usage as cliUsage } from './main.ts'
import { testEnv, type TestEnv } from './testing.ts'
import { VERSION } from './version.ts'

const BIN = join(import.meta.dirname, 'bin.ts')
const SLOW = 30_000

type Run = { code: number | null; stdout: string; stderr: string }

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

/** The environment of a child process: a private home folder in the scratch folder, never the real one. */
function vars(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = join(t.dir, 'person')
  mkdirSync(home, { recursive: true })
  return { PATH: process.env.PATH, HOME: home, XPSCAPES_HOME: join(home, '.xpscapes'), ...extra }
}

/** Runs bin.ts in a new Node process. `before` gives Node options that go before the program. */
function bin(args: string[], env: NodeJS.ProcessEnv, before: string[] = []): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [...before, BIN, ...args],
      { cwd: t.dir, env, encoding: 'utf8' },
      (error, stdout, stderr) =>
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr }),
    )
  })
}

/** Runs bin.ts and closes the read end of one of its output pipes at once, as `| head -c 0` does. */
function closing(args: string[], env: NodeJS.ProcessEnv, closed: 'stdout' | 'stderr'): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: t.dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const kept = closed === 'stdout' ? child.stderr : child.stdout
    child[closed].destroy()
    let text = ''
    kept.setEncoding('utf8')
    kept.on('data', (chunk: string) => (text += chunk))
    child.on('close', (code) =>
      resolve({ code, stdout: closed === 'stdout' ? '' : text, stderr: closed === 'stderr' ? '' : text }),
    )
  })
}

function broken(): void {
  throw new TypeError('broken')
}

/** An error of the file system, as Node makes it. */
function failure(code: string, path?: string): Error {
  return Object.assign(Error(`${code}: something, lstat '${path}'`), { code, path, syscall: 'lstat' })
}

describe('start', () => {
  it('turns a file error that a person causes into one line with the path, and no fault', async () => {
    writeFileSync(join(t.dir, 'plain'), 'plain')
    const path = join(t.dir, 'plain', 'scape')
    expect(await start(['pack', path], t.env)).toBe(1)
    const err = t.takeErr()
    expect(err).not.toContain('stopped on a fault')
    expect(err.split('\n')).toHaveLength(1)
    expect(err).toContain(join(t.dir, 'plain'))
    expect(err).toContain('not a folder')
  })

  it('keeps the message of a fault for another error', async () => {
    expect(await start(['--version'], { ...t.env, io: { ...t.env.io, out: broken } })).toBe(1)
    expect(t.takeErr()).toBe('xpscapes stopped on a fault: broken')
  })
})

describe('usage (--help 5-pillar grouping)', () => {
  it('groups every registered command cleanly across the 5 pillars with no players wording', async () => {
    expect(await start(['--help'], t.env)).toBe(0)
    const out = t.takeOut()
    expect(out).toBe(cliUsage())

    for (const pillar of [
      'Identity & Vault:',
      'Studio & Authoring:',
      'Verification:',
      'Publishing & Sharing:',
      'Local Node & App:',
    ]) {
      expect(out).toContain(pillar)
    }

    const listed = HELP_PILLARS.flatMap((pillar) => pillar.commands)
    expect(new Set(listed).size).toBe(listed.length)
    expect(listed.toSorted()).toEqual(Object.keys(COMMANDS).toSorted())

    for (const name of Object.keys(COMMANDS)) {
      expect(out).toContain(`  ${name}`)
    }
    expect(out).toContain('node')
    expect(out).toContain('app')
    expect(out).not.toMatch(/\bplayers\b/i)
  })
})

describe('fileProblem', () => {
  it('names the path and the reason for each error of a path', () => {
    const reasons: Record<string, string> = {
      ENOENT: 'it is not there',
      EISDIR: 'it is a folder',
      ENOTDIR: 'not a folder',
      EACCES: 'no permission',
      EPERM: 'does not permit',
      ELOOP: 'links',
      ENAMETOOLONG: 'too long',
    }
    for (const [code, words] of Object.entries(reasons)) {
      const line = fileProblem(failure(code, '/a/b'))
      expect(line, code).toContain('/a/b')
      expect(line, code).toContain(words)
    }
  })

  it('makes the path safe to print and short', () => {
    const line = fileProblem(failure('ENAMETOOLONG', '/x\n\u001b[2J' + 'a'.repeat(5000)))!
    expect(line.includes('\n') || line.includes('\u001b')).toBe(false)
    expect(line.length).toBeLessThan(400)
  })

  it('gives nothing for another error', () => {
    expect(fileProblem(failure('ECONNRESET', '/a'))).toBeUndefined()
    expect(fileProblem(failure('ENOENT'))).toBeUndefined()
    expect(fileProblem(Error('plain'))).toBeUndefined()
    expect(fileProblem('ENOENT')).toBeUndefined()
  })
})

describe('bin.ts', () => {
  it(
    'refuses a relative XPSCAPES_HOME with one line and no stack trace',
    async () => {
      const run = await bin(['--version'], vars({ XPSCAPES_HOME: 'relative' }))
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toBe('XPSCAPES_HOME must be a full path.\n')
    },
    SLOW,
  )

  it(
    'ends quietly with the exit code of the command when the reader closes stdout or stderr',
    async () => {
      const out = await closing(['--help'], vars(), 'stdout')
      expect(out.stderr).not.toContain('node:events')
      expect(out.stderr).not.toContain('EPIPE')
      expect(out.stderr).toBe('')
      expect(out.code).toBe(0)
      // With no command, the tool writes its usage to stdout and refuses with the exit code of a wrong use.
      const usage = await closing([], vars(), 'stdout')
      expect(usage.stderr).toBe('')
      expect(usage.code).toBe(2)
      // An unknown command writes only to stderr. A closed stderr does not change its exit code.
      const err = await closing(['no-such-command'], vars(), 'stderr')
      expect(err.stdout).toBe('')
      expect(err.code).toBe(2)
    },
    SLOW,
  )

  it(
    'keeps the warnings of ML-DSA and ML-KEM off the terminal and prints every other warning',
    async () => {
      // This module runs before bin.ts. Its timer runs after bin.ts has started, as a check of a signature does.
      const later = [
        'setTimeout(() => {',
        '  process.emitWarning("The ML-DSA-65 Web Crypto API algorithm is an experimental feature and might change at any time", "ExperimentalWarning");',
        '  process.emitWarning("The ML-KEM-768 Web Crypto API algorithm is an experimental feature and might change at any time", { type: "ExperimentalWarning" });',
        '  process.emitWarning("Another feature is experimental", "ExperimentalWarning");',
        '  process.emitWarning("A plain warning");',
        '}, 200)',
      ].join('\n')
      const run = await bin(['--version'], vars(), ['--import', 'data:text/javascript,' + encodeURIComponent(later)])
      expect(run.code).toBe(0)
      expect(run.stdout).toBe(VERSION + '\n')
      expect(run.stderr).not.toContain('ML-DSA')
      expect(run.stderr).not.toContain('ML-KEM')
      expect(run.stderr).toContain('ExperimentalWarning: Another feature is experimental')
      expect(run.stderr).toContain('Warning: A plain warning')
    },
    SLOW,
  )

  it(
    'keeps the real warning of a post-quantum key off the terminal',
    async () => {
      const real = [
        'setTimeout(async () => {',
        '  await crypto.subtle.generateKey({ name: "ML-DSA-65" }, false, ["sign", "verify"]);',
        '}, 200)',
      ].join('\n')
      const run = await bin(['--version'], vars(), ['--import', 'data:text/javascript,' + encodeURIComponent(real)])
      expect(run.code).toBe(0)
      expect(run.stderr).toBe('')
    },
    SLOW,
  )
})
