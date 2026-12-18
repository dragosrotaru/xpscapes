/**
 * Part (b) of the dirty check of `sign` (the folder against the commit; S6 in the guide docs/tooling/cli.md, 'What
 * `sign` refuses') compares the folder with the SHA-256 and the size of each file and link of
 * the commit: the digests that `sourceTree` covers, not the Git ID (SHA-1 in a sha1 repository). The reader is
 * wrapped so that a test can give it the digest of other bytes, as two blobs with one Git ID would.
 */
import { createHash } from 'node:crypto'
import { symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { git, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { packFolder } from '../package/pack.ts'
import { readSource } from './_services/source.ts'

/** The paths whose SHA-256 the wrapped reader gives as the digest of other bytes. */
const other = new Set<string>()

vi.mock('../../deps.ts', async (load) => {
  const real = await load<typeof import('../../deps.ts')>()
  return {
    ...real,
    readWorkTree: async (...args: Parameters<typeof real.readWorkTree>) => {
      const read = await real.readWorkTree(...args)
      const { walk } = read
      const sha256 = (i: number) =>
        other.has(Buffer.from(walk.path(i)).toString('latin1'))
          ? createHash('sha256').update('other bytes').digest()
          : walk.sha256(i)
      return {
        ...read,
        walk: {
          count: walk.count,
          path: (i: number) => walk.path(i),
          mode: (i: number) => walk.mode(i),
          id: (i: number) => walk.id(i),
          size: (i: number) => walk.size(i),
          sha256,
        },
      }
    },
  }
})

/** Many commands with Git: the computer is shared. */
const SLOW = 120_000

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => {
  other.clear()
  t.cleanup()
})

describe('the folder against the commit (part (b) of the dirty check)', () => {
  it(
    'compares the SHA-256 of a file and of a link target, not their Git ID',
    async () => {
      const { root } = makeScape(t, 'tide')
      writeFileSync(join(root, 'README.md'), 'Tide\n')
      symlinkSync('scape.pal', join(root, 'link'))
      git(t, root, 'add', '-A')
      git(t, root, 'commit', '-q', '-m', 'More')
      // The rows of the package of the folder: part (c) finds no row that the commit lacks, and no file of the commit
      // that the package lacks.
      const { rows } = await packFolder(root)
      const words = async () =>
        (await readSource(root, rows)).dirty.map((one) => `${one.word} ${Buffer.from(one.path).toString()}`)
      // The folder holds the commit: the digests of the reader give no line.
      expect(await words()).toEqual([])
      // The bytes of the folder have the Git ID of the commit, but not its SHA-256.
      other.add('README.md')
      other.add('link')
      expect(await words()).toEqual(['changed README.md', 'changed link'])
    },
    SLOW,
  )
})
