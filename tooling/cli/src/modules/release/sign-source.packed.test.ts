/**
 * Part (c) of the dirty check of `sign` (the rows of the package against the commit; S6 in the guide
 * docs/tooling/cli.md, 'What `sign` refuses') in both directions: each row of the package is a file of the
 * commit, and each file of the commit at a path that the tool packs (`isPackedPath`) is a row of the package. Else
 * the word is `missing`: the package lacks a file that the commit holds.
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FILE_TYPES, decodeRecord, isPackedPath, unpack, type Release } from '../../deps.ts'
import { git } from '../../testing.ts'
import { selectionPaths } from '../scape/_repo/folder.ts'
import { snapshot, world, type Who } from '../owners/testing.ts'
import { proofFromJson } from './_schemas/proof.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 180_000

let w: Awaited<ReturnType<typeof world>>
let A: Who
const PATH = process.env.PATH
afterEach(() => {
  process.env.PATH = PATH
  w?.cleanup()
  w = undefined as unknown as typeof w
})

async function one(): Promise<void> {
  w = await world(['A'], ['A'], 1)
  A = w.who('A')
}

const head = () => git(A.t, w.root, 'rev-parse', 'HEAD')
const START = 'The folder does not hold the last commit as it is. Commit these files, or add --allow-dirty:'
const RAW =
  'The tool compares the raw bytes of Git. Line-ending conversion (core.autocrlf), a filter such as LFS, or a ' +
  'sparse checkout also makes files differ. Then sign from a full clone with core.autocrlf=false and no filter.'

/** True when the disk of `folder` finds a file by a name in another case. */
function ignoresCase(folder: string): boolean {
  const probe = join(folder, 'case-probe')
  writeFileSync(probe, '')
  try {
    return lstatSync(join(folder, 'CASE-PROBE'), { throwIfNoEntry: false }) !== undefined
  } finally {
    rmSync(probe)
  }
}

/** The same check before the tests start, in the temp folder of the computer: `it.skipIf` needs it then. */
const CASELESS = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'xp-case-'))
  try {
    return ignoresCase(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})()

/** A run of `xpscapes sign` that is refused: exit 1, no signature, nothing written in `dirs`. */
async function refused(dirs: string[]): Promise<string> {
  const before = snapshot(...dirs)
  A.touches()
  const code = await A.run('sign')
  const err = A.err()
  expect(code, err).toBe(1)
  expect(A.touches()).toEqual({})
  expect(snapshot(...dirs)).toEqual(before)
  return err
}

/** A run of `xpscapes sign --json` that signs: the record, the output and the text for the person. */
async function signs(...more: string[]): Promise<{ release: Release; out: Record<string, string>; err: string }> {
  const code = await A.run('sign', '--json', ...more)
  const err = A.err()
  expect(code, err).toBe(0)
  const out = JSON.parse(A.out()) as Record<string, string>
  const proof = proofFromJson(JSON.parse(readFileSync(out.proof!, 'utf8')))
  return { release: decodeRecord(proof.bytes) as unknown as Release, out, err }
}

/** A `git` first in PATH that runs `script` (sh), then the real Git. afterEach puts PATH back. */
function fakeGit(script: string): void {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { ...process.env, PATH } }).trim()
  const bin = join(A.t.dir, 'fake-bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\nexec "${real}" "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  process.env.PATH = bin + delimiter + PATH
}

/** The folders that sign writes, and the home folder: the snapshot of a test whose fake writes `content/`. */
const written = () => [join(w.root, 'releases'), join(w.root, '.scape-live'), A.t.env.home]

describe('a file of the commit that the package lacks (part (c) of the dirty check): missing', () => {
  it.skipIf(!CASELESS)(
    'refuses a folder that holds content/Tempo.pal for the commit content/tempo.pal on a disk that ignores case',
    async () => {
      await one()
      renameSync(join(w.root, 'content', 'tempo.pal'), join(w.root, 'content', 'Tempo.pal'))
      // Git and part (b) find the bytes of the commit at content/tempo.pal; the selection leaves Tempo.pal out.
      expect(git(A.t, w.root, 'status', '--porcelain')).toBe('')
      expect(selectionPaths(w.root)).not.toContain('content/tempo.pal')
      const err = await refused([w.root, A.t.env.home])
      expect(err).toBe([START, '  missing content/tempo.pal', RAW].join('\n'))
      // `doctor` reads the same rows.
      expect(await A.run('doctor', '--json')).toBe(1)
      const checks = (JSON.parse(A.out()) as { checks: { id: string; detail: string }[] }).checks
      expect(checks.find((check) => check.id === 'repository')!.detail).toContain('missing content/tempo.pal')
      // With --allow-dirty the release names the commit, and sign warns.
      const { release, err: warned } = await signs('--allow-dirty')
      expect(release.commit.id).toBe(head())
      expect(warned).toContain(`Warning: the folder does not hold commit ${head()} as it is (1 path).`)
    },
    SLOW,
  )

  it(
    'refuses a package that lacks a file that a program moved away while the pack read the folder',
    async () => {
      await one()
      const file = join(w.root, 'content', 'tempo.pal')
      const away = join(A.t.dir, 'tempo.away')
      renameSync(file, away)
      // The program puts the file back after the pack, before the reader runs: the folder is clean again then.
      fakeGit(`case "$*" in *"--quiet --end-of-options HEAD"*) [ -e '${away}' ] && mv '${away}' '${file}';; esac`)
      const err = await refused(written())
      expect(err).toBe([START, '  missing content/tempo.pal', RAW].join('\n'))
      expect(readFileSync(file, 'utf8')).toBe('96\n')
      // --allow-dirty skips the check with the rest of S6.
      renameSync(file, away)
      const { release, err: warned } = await signs('--allow-dirty')
      expect(release.commit.id).toBe(head())
      expect(warned).toContain(`Warning: the folder does not hold commit ${head()} as it is (1 path).`)
    },
    SLOW,
  )

  it(
    'calls a link of the commit at a path that the tool packs `kind`',
    async () => {
      await one()
      symlinkSync('tempo.pal', join(w.root, 'content', 'link.pal'))
      git(A.t, w.root, 'add', '-A')
      git(A.t, w.root, 'commit', '-q', '-m', 'Link')
      // The folder holds the link of the commit, and a package never holds a link.
      const err = await refused([w.root, A.t.env.home])
      expect(err).toBe([START, '  kind content/link.pal', RAW].join('\n'))
    },
    SLOW,
  )
})

describe('a clean folder signs with no line', () => {
  it(
    'signs nested folders, each media type, a record and tracked files that the tool does not pack',
    async () => {
      await one()
      const r = w.root
      const files: Record<string, string> = {
        'content/band/deep/er/most.pal': '1\n',
        'statements/idea.json': '{}\n',
        'content/notes.txt': 'not packed\n',
        'README.md': 'not packed\n',
        'content/Upper.pal': 'not packed\n',
        'content/Folder/x.pal': 'not packed\n',
        'statements/deep/x.json': 'not packed\n',
        'book.txt': 'not packed\n',
      }
      for (const extension of Object.keys(FILE_TYPES))
        files[`content/media/one-${extension.slice(1)}${extension}`] = `bytes of ${extension}\n`
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(r, path, '..'), { recursive: true })
        writeFileSync(join(r, path), text)
      }
      git(A.t, r, 'add', '-A')
      git(A.t, r, 'commit', '-q', '-m', 'Many')
      // The disk keeps the case of a name.
      expect(readdirSync(join(r, 'content'))).toContain('Upper.pal')
      expect(git(A.t, r, 'ls-files', '--', 'content/Upper.pal')).toBe('content/Upper.pal')
      const { release, out, err } = await signs()
      expect(err).not.toContain('Warning')
      expect(release.commit.id).toBe(head())
      // The release holds exactly the rows of the predicate over the commit.
      const tracked = git(A.t, r, 'ls-tree', '-r', '--name-only', '--full-tree', 'HEAD').split('\n')
      const { rows } = await unpack(new Uint8Array(readFileSync(out.package!)))
      expect(release.manifest).toBe((await unpack(new Uint8Array(readFileSync(out.package!)))).id)
      expect(rows.map((row) => row[0])).toEqual(tracked.filter(isPackedPath).toSorted())
      expect(rows.length).toBe(Object.keys(FILE_TYPES).length + 5)
    },
    SLOW,
  )
})

describe('the selection and the predicate', () => {
  it('takes exactly the plain files whose paths the predicate accepts', () => {
    const root = mkdtempSync(join(tmpdir(), 'xp-select-'))
    try {
      const names = [
        'scape.pal',
        'book.txt',
        'README.md',
        'public/screens/x/index.html',
        'content/tempo.pal',
        'content/band/keys.pal',
        'content/a/b-c/d_e/0f.wav',
        'content/Upper.pal',
        'content/Folder/x.pal',
        'content/dot.ted/x.pal',
        'content/two.dots.pal',
        'content/notes.txt',
        'content/loud.WAV',
        'content/.hidden.pal',
        'content/_under.pal',
        'content/x/.png',
        'content/trail.',
        'content/noext',
        'content/é.pal',
        'content/sp ace.pal',
        'statements/idea.json',
        'statements/a_b-0.json',
        'statements/Idea.json',
        'statements/idea.JSON',
        'statements/x/deep.json',
        'statements/.json',
        'statements/idé.json',
        ...Object.keys(FILE_TYPES).map((extension) => `content/media/one-${extension.slice(1)}${extension}`),
      ]
      for (const name of names) {
        mkdirSync(join(root, name, '..'), { recursive: true })
        writeFileSync(join(root, name), 'x')
      }
      symlinkSync('tempo.pal', join(root, 'content', 'link.pal'))
      symlinkSync('idea.json', join(root, 'statements', 'link.json'))
      mkdirSync(join(root, 'content', 'folder.pal'))
      const all: string[] = []
      const walk = (folder: string, prefix: string) => {
        for (const item of readdirSync(folder, { withFileTypes: true })) {
          if (item.isDirectory()) walk(join(folder, item.name), prefix + item.name + '/')
          else if (item.isFile()) all.push(prefix + item.name)
        }
      }
      walk(root, '')
      const taken = selectionPaths(root)
      expect(taken).toEqual(all.filter(isPackedPath).toSorted())
      expect(taken).toContain('content/a/b-c/d_e/0f.wav')
      expect(taken).toContain('statements/a_b-0.json')
      expect(taken).not.toContain('content/link.pal')
      expect(taken).not.toContain('statements/link.json')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
