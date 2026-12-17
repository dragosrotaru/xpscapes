import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../../deps.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { PLAYER_PAGES } from '../_domain/layout.ts'
import { readTree } from '../_repo/tree.ts'
import { keepingLogger } from './logger.ts'
import { buildPages } from './player.ts'

const SLOW = 60_000

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

/**
 * A small player in the scratch folder. Its config gives a public folder with a hidden file, a plain file and a
 * link to a file outside, and one more input page. `plugin` is the text of one more Vite plugin.
 */
function makePlayer(name: string, plugin = ''): string {
  const player = join(t.dir, name)
  mkdirSync(join(player, 'public', '.private'), { recursive: true })
  symlinkSync(join(ROOT, 'apps', 'player', 'node_modules'), join(player, 'node_modules'))
  writeFileSync(join(player, 'package.json'), '{ "type": "module" }\n')
  writeFileSync(
    join(player, 'vite.config.ts'),
    `export default {
  plugins: [${plugin}],
  publicDir: 'public',
  build: { rolldownOptions: { input: ['index.html', 'output.html', 'remote.html', 'extra.html'] } },
}
`,
  )
  for (const page of [...PLAYER_PAGES, 'extra.html'])
    writeFileSync(
      join(player, page),
      `<!doctype html><title>${page}</title><script type="module" src="./main.js"></script>\n`,
    )
  writeFileSync(join(player, 'main.js'), 'document.title += "!"\n')
  writeFileSync(join(player, 'public', '.secret'), 'secret\n')
  writeFileSync(join(player, 'public', '.private', 'token'), 'token\n')
  writeFileSync(join(player, 'public', 'notes.txt'), 'draft\n')
  writeFileSync(join(t.dir, 'outside.txt'), 'outside\n')
  symlinkSync(join(t.dir, 'outside.txt'), join(player, 'public', 'linked'))
  return player
}

describe('buildPages', () => {
  it(
    'builds only the three pages and their assets for the download, with no public file',
    async () => {
      const player = makePlayer('player')
      const out = join(t.dir, 'out')
      await buildPages(out, { player, forDownload: true, logger: keepingLogger() })
      const paths = readTree(out).map((file) => file.path)
      expect(paths.filter((path) => !path.startsWith('assets/')).toSorted()).toEqual([...PLAYER_PAGES].toSorted())
      expect(paths.some((path) => /^assets\/[\w-]+\.js$/.test(path))).toBe(true)
      expect(paths.every((path) => /^assets\/[\w-]+\.js$/.test(path) || !path.includes('/'))).toBe(true)
    },
    SLOW,
  )

  it(
    'keeps the public files for xpscapes dev',
    async () => {
      const player = makePlayer('player')
      const out = join(t.dir, 'dev')
      await buildPages(out, { player, logger: keepingLogger() })
      const paths = readTree(out).map((file) => file.path)
      expect(paths).toContain('notes.txt')
      expect(paths).toContain('extra.html')
    },
    SLOW,
  )

  it(
    'refuses a build for the download that writes another file',
    async () => {
      const stray = `{ name: 'stray', generateBundle() { this.emitFile({ type: 'asset', fileName: '.hidden', source: 'x' }) } }`
      const player = makePlayer('player', stray)
      await expect(
        buildPages(join(t.dir, 'out'), { player, forDownload: true, logger: keepingLogger() }),
      ).rejects.toThrow('.hidden')
    },
    SLOW,
  )
})
