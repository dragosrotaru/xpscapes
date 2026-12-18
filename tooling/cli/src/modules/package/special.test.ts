/**
 * A FIFO in the folders that a package reads (`content/` and `statements/`): each command that packs the Scape
 * refuses it with a plain text before it opens the file. An open of a FIFO for a read waits for a writer for ever, so
 * each run here has a time limit of its own: a command that waits fails the test, it does not hang it.
 */
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { world, type Who } from '../owners/testing.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 120_000
/** A command that waits longer than this waits on the FIFO. */
const WAIT_MS = 60_000

let w: Awaited<ReturnType<typeof world>> | undefined
afterEach(() => {
  w?.cleanup()
  w = undefined
})

/** Each file of the folders with its bytes, and each special file by its kind only: this snapshot never opens one. */
function snapshot(...dirs: string[]): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).toSorted()) {
      if (name === '.git') continue
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) out.set(path, readFileSync(path).toString('base64'))
      else out.set(path, stat.isSymbolicLink() ? 'link' : 'special')
    }
  }
  for (const dir of dirs) walk(dir)
  return out
}

/** Runs a command with a time limit. 'waits' when it did not end in time. */
async function within(who: Who, ...argv: string[]): Promise<number | 'waits'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'waits'>((resolve) => {
    timer = setTimeout(() => resolve('waits'), WAIT_MS)
  })
  try {
    return await Promise.race([who.run(...argv), late])
  } finally {
    clearTimeout(timer)
  }
}

const refusal = (path: string) =>
  `${path} is a FIFO. A package holds only plain files, and the tool does not open such a file. Remove it or move ` +
  'it out of the Scape, then run the command again.'

describe('a FIFO in the folders of a package', () => {
  for (const [where, path] of [
    ['an entry name in content/', 'content/pipe.pal'],
    ['a deeper folder of content/', 'content/band/pipe.pal'],
    ['a name that is no entry', 'content/notes.txt'],
    ['statements/', 'statements/pipe.json'],
  ] as const)
    it(
      `at ${where}: sign, pack and doctor end with the refusal, 0 signatures and nothing written`,
      async () => {
        w = await world(['A'], ['A'], 1)
        const A = w.who('A')
        mkdirSync(join(w.root, 'statements'), { recursive: true })
        execFileSync('mkfifo', [join(w.root, ...path.split('/'))])
        const before = snapshot(w.root, A.t.env.home)
        A.touches()

        expect(await within(A, 'sign')).toBe(1)
        expect(A.err()).toBe(refusal(path))
        expect(await within(A, 'pack')).toBe(1)
        expect(A.err()).toBe(refusal(path))
        expect(await within(A, 'doctor', '--json')).toBe(1)
        const checks = (JSON.parse(A.out()) as { checks: { id: string; status: string; detail: string }[] }).checks
        expect(checks.find((check) => check.id === 'left-out')).toMatchObject({
          status: 'fail',
          detail: refusal(path),
        })
        expect(checks.find((check) => check.id === 'repository')).toMatchObject({
          status: 'fail',
          detail: refusal(path),
        })

        expect(A.touches()).toEqual({})
        expect(snapshot(w.root, A.t.env.home)).toEqual(before)
      },
      SLOW,
    )

  it(
    'shows a path with a control character through plain()',
    async () => {
      w = await world(['A'], ['A'], 1)
      const A = w.who('A')
      execFileSync('mkfifo', [join(w.root, 'content', 'a\x1b[2Jb')])
      expect(await within(A, 'pack')).toBe(1)
      expect(A.err()).toBe(refusal('content/a?[2Jb'))
    },
    SLOW,
  )
})
