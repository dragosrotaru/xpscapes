/**
 * `xpscapes sign` and the source tree of a release (the guide docs/tooling/cli.md, 'The source tree of a release'):
 * each release names the `tree1` digest of
 * exactly its commit; each refusal S1 to S10 comes before a key signs and writes nothing; the dirty check reads the
 * folder and the index itself; the second owner computes the digest again from their own clone.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeRecord, readWorkTree, treeId, type Release, type TreeEntry } from '../../deps.ts'
import { git, makeScape } from '../../testing.ts'
import { makePolicy } from '../scape/_schemas/project.ts'
import { person, snapshot, world, type Who } from '../owners/testing.ts'
import { proofFromJson } from './_schemas/proof.ts'
import { packFolder } from '../package/pack.ts'
import { readSource, type PackedRow } from './_services/source.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 120_000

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
const RAW =
  'The tool compares the raw bytes of Git. Line-ending conversion (core.autocrlf), a filter such as LFS, or a ' +
  'sparse checkout also makes files differ. Then sign from a full clone with core.autocrlf=false and no filter.'

/**
 * A run of `xpscapes sign` that must be refused with `text`: exit 1, no signature, no file written. The snapshot reads
 * each file of `dirs` (the Scape folder and the home folder by default); a test with a FIFO names other folders.
 */
async function refused(text: string, dirs = [w.root, A.t.env.home]): Promise<string> {
  const before = snapshot(...dirs)
  A.touches()
  const code = await A.run('sign')
  const err = A.err()
  expect(code, err).toBe(1)
  expect(err).toContain(text)
  expect(A.touches()).toEqual({})
  expect(snapshot(...dirs)).toEqual(before)
  return err
}

/** A run of `xpscapes sign --json` that signs: the record of the release and the output. */
async function signs(...more: string[]): Promise<{ release: Release; out: Record<string, unknown>; err: string }> {
  const code = await A.run('sign', '--json', ...more)
  const err = A.err()
  expect(code, err).toBe(0)
  const out = JSON.parse(A.out()) as Record<string, unknown> & { proof: string }
  const proof = proofFromJson(JSON.parse(readFileSync(out.proof, 'utf8')))
  return { release: decodeRecord(proof.bytes) as unknown as Release, out, err }
}

/** The tree1 of a commit from `git ls-tree` and `git cat-file`: another way than the reader of the tool. */
async function treeOfCommit(t: Who['t'], root: string, commit: string): Promise<string> {
  const listing = execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', commit], {
    cwd: root,
    env: t.env.vars as NodeJS.ProcessEnv,
  })
  const entries: TreeEntry[] = []
  for (const row of listing.toString('latin1').split('\0').filter(Boolean)) {
    const [meta, path] = [row.slice(0, row.indexOf('\t')), row.slice(row.indexOf('\t') + 1)]
    const [mode, , id] = meta.split(' ')
    const bytes = execFileSync('git', ['cat-file', 'blob', id!], { cwd: root, env: t.env.vars as NodeJS.ProcessEnv })
    entries.push({
      path: Buffer.from(path, 'latin1'),
      mode: mode!,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest(),
    })
  }
  return treeId(entries)
}

/** The file of a loose object of the repository. */
function looseObject(root: string, id: string): string {
  return join(root, '.git', 'objects', id.slice(0, 2), id.slice(2))
}

/**
 * A `git` first in PATH that runs `script` (sh), then the real Git. The reader of the tool takes the PATH of the
 * process; afterEach puts it back.
 */
function fakeGit(script: string): void {
  // The real Git comes from the PATH before any fake: a fake that runs itself would never end.
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { ...process.env, PATH } }).trim()
  const bin = join(A.t.dir, 'fake-bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\nexec "${real}" "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  process.env.PATH = bin + delimiter + PATH
}

/**
 * A fake `git` that makes one empty commit at the first `cat-file`: after the tool took the ID of HEAD, before the
 * reader ends. It gives the ID of HEAD before that commit.
 */
function commitDuringRead(): string {
  const before = head()
  const real = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: { ...process.env, PATH },
  }).trim()
  const mark = join(A.t.dir, 'moved')
  fakeGit(
    `case "$*" in *cat-file*) if [ ! -e "${mark}" ]; then : > "${mark}"; "${real}" -C "${w.root}" ` +
      '-c user.name=Later -c user.email=later@example.com commit -q --allow-empty -m Later; fi;; esac',
  )
  return before
}

describe('the source tree of a new release', () => {
  it(
    'names the tree1 of exactly the commit at HEAD, which verify accepts and Git gives again',
    async () => {
      await one()
      writeFileSync(join(w.root, 'run.sh'), '#!/bin/sh\n')
      chmodSync(join(w.root, 'run.sh'), 0o755)
      symlinkSync('scape.pal', join(w.root, 'link'))
      git(A.t, w.root, 'add', '-A')
      git(A.t, w.root, 'commit', '-q', '-m', 'More')
      const { release, out, err } = await signs()
      const commit = head()
      expect(release.commit).toEqual({ algorithm: 'sha1', id: commit })
      expect(release.sourceTree).toMatch(/^tree1:[0-9a-f]{64}$/)
      expect(release.sourceTree).toBe(await treeOfCommit(A.t, w.root, commit))
      expect(release.sourceTree).toBe((await readWorkTree(w.root, commit)).tree)
      expect(out.sourceTree).toBe(release.sourceTree)
      expect(err).toContain(`  Source tree     ${release.sourceTree}`)
      expect(A.touches()).toEqual({ a: 1 })
      expect(await A.run('verify', String(out.package), '--proof', String(out.proof))).toBe(0)
      expect(A.out()).toContain('verified')
    },
    SLOW,
  )

  it(
    'signs under a policy that requires a source tree, and the release passes its check',
    async () => {
      const p = await person('P')
      try {
        A = p
        const { root } = makeScape(p.t, 'tide', undefined, {
          policy: makePolicy({ owners: [p.id], threshold: 1, requireSourceTree: true }),
        })
        p.t.env.cwd = root
        const { release, out } = await signs()
        expect(release.sourceTree).toBe(await treeOfCommit(p.t, root, git(p.t, root, 'rev-parse', 'HEAD')))
        expect(await p.run('verify', String(out.package), '--proof', String(out.proof))).toBe(0)
      } finally {
        p.t.cleanup()
      }
    },
    SLOW,
  )

  it(
    'names the commit and its tree with --allow-dirty, never the folder',
    async () => {
      await one()
      const commit = head()
      writeFileSync(join(w.root, 'content', 'tempo.pal'), '120\n')
      const { release, err } = await signs('--allow-dirty')
      expect(release.commit.id).toBe(commit)
      expect(release.sourceTree).toBe(await treeOfCommit(A.t, w.root, commit))
      expect(err).toContain(
        `Warning: the folder does not hold commit ${commit} as it is (1 path). The release names the commit and its source tree, not the folder.`,
      )
    },
    SLOW,
  )
})

describe('the dirty check: S6 with no signature and no file written', () => {
  const start = 'The folder does not hold the last commit as it is. Commit these files, or add --allow-dirty:'

  it(
    'finds a changed tracked file, a staged change, a new packed file, an ignored one, and each kind',
    async () => {
      await one()
      const root = w.root
      writeFileSync(join(root, '.gitignore'), 'content/secret.pal\n')
      writeFileSync(join(root, 'README.md'), 'Tide\n')
      writeFileSync(join(root, 'content', 'gone.pal'), '1\n')
      // The FIFO is not under content/: the package reads each file there.
      mkdirSync(join(root, 'notes'))
      writeFileSync(join(root, 'notes', 'fifo.txt'), '2\n')
      writeFileSync(join(root, 'content', 'link.pal'), '3\n')
      git(A.t, root, 'add', '-A')
      git(A.t, root, 'commit', '-q', '-m', 'More')
      // A tracked file that is not packed counts too: the release names the whole tree.
      writeFileSync(join(root, 'README.md'), 'Changed\n')
      // A change in the index, with the same bytes in the folder.
      writeFileSync(join(root, 'scape.pal'), '(scape "Other")\n')
      git(A.t, root, 'add', 'scape.pal')
      // A packed file that the commit does not hold, and one that Git ignores.
      writeFileSync(join(root, 'content', 'new.pal'), '4\n')
      writeFileSync(join(root, 'content', 'secret.pal'), '5\n')
      rmSync(join(root, 'content', 'gone.pal'))
      chmodSync(join(root, 'content', 'tempo.pal'), 0o755)
      rmSync(join(root, 'notes', 'fifo.txt'))
      execFileSync('mkfifo', [join(root, 'notes', 'fifo.txt')])
      rmSync(join(root, 'content', 'link.pal'))
      symlinkSync('tempo.pal', join(root, 'content', 'link.pal'))
      // A read of the FIFO would wait: the snapshot leaves notes/ out (sign writes only to releases/ and .scape-live/).
      const err = await refused(start, [
        join(root, 'content'),
        join(root, 'releases'),
        join(root, '.scape-live'),
        A.t.env.home,
      ])
      expect(err).toBe(
        [
          start,
          '  changed README.md',
          '  missing content/gone.pal',
          '  kind content/link.pal',
          '  new content/new.pal',
          '  new content/secret.pal',
          '  mode content/tempo.pal',
          '  special notes/fifo.txt',
          '  staged scape.pal',
          RAW,
        ].join('\n'),
      )
    },
    SLOW,
  )

  it(
    'finds a folder that a link replaced, a file that Git assumes unchanged, and a mode under core.fileMode=false',
    async () => {
      await one()
      const root = w.root
      // content/band/ becomes a link to a folder with the same bytes: a plain lstat of the file would follow it.
      cpSync(join(root, 'content', 'band'), join(A.t.dir, 'band'), { recursive: true })
      rmSync(join(root, 'content', 'band'), { recursive: true })
      symlinkSync(join(A.t.dir, 'band'), join(root, 'content', 'band'))
      expect(await refused(start)).toContain('\n  kind content/band/keys.pal\n')
      unlinkSync(join(root, 'content', 'band'))
      renameSync(join(A.t.dir, 'band'), join(root, 'content', 'band'))

      git(A.t, root, 'update-index', '--assume-unchanged', 'content/tempo.pal')
      writeFileSync(join(root, 'content', 'tempo.pal'), '97\n')
      expect(await refused(start)).toContain('\n  changed content/tempo.pal\n')
      writeFileSync(join(root, 'content', 'tempo.pal'), '96\n')
      git(A.t, root, 'update-index', '--no-assume-unchanged', 'content/tempo.pal')

      git(A.t, root, 'config', 'core.fileMode', 'false')
      chmodSync(join(root, 'content', 'tempo.pal'), 0o755)
      expect(await refused(start)).toContain('\n  mode content/tempo.pal\n')
      chmodSync(join(root, 'content', 'tempo.pal'), 0o644)
      // An untracked file that a package does not hold changes nothing.
      writeFileSync(join(root, 'notes.txt'), 'later\n')
      expect((await signs()).release.commit.id).toBe(head())
    },
    SLOW,
  )

  it(
    'calls a clean checkout under core.autocrlf=true dirty, and says why',
    async () => {
      await one()
      git(A.t, w.root, 'config', 'core.autocrlf', 'true')
      rmSync(join(w.root, 'content', 'tempo.pal'))
      git(A.t, w.root, 'checkout', '--', 'content/tempo.pal')
      expect(readFileSync(join(w.root, 'content', 'tempo.pal'), 'utf8')).toBe('96\r\n')
      expect(git(A.t, w.root, 'status', '--porcelain')).toBe('')
      const err = await refused(start)
      expect(err).toContain('\n  changed content/tempo.pal\n')
      expect(err.endsWith(RAW)).toBe(true)
    },
    SLOW,
  )

  it(
    'calls a sparse checkout dirty',
    async () => {
      await one()
      git(A.t, w.root, 'sparse-checkout', 'set', '--no-cone', '/*', '!/content/band/')
      expect(git(A.t, w.root, 'status', '--porcelain')).toBe('')
      expect(await refused(start)).toContain('\n  missing content/band/keys.pal\n')
    },
    SLOW,
  )

  it(
    'shows at most 20 paths and the number of the others',
    async () => {
      await one()
      for (let i = 0; i < 25; i++) writeFileSync(join(w.root, 'content', `n${String(i).padStart(2, '0')}.pal`), '1\n')
      const err = await refused(start)
      expect(err).toContain('\n  new content/n19.pal\n  and 5 more\n')
      expect(err).not.toContain('n20.pal')
    },
    SLOW,
  )

  it(
    'compares the bytes of the package with the commit: a file that changes back after the pack is refused',
    async () => {
      await one()
      const file = join(w.root, 'content', 'tempo.pal')
      writeFileSync(file, '120\n')
      // A program (the live player, an editor) writes the committed bytes back after the pack, before the reader runs.
      fakeGit(`case "$*" in *"--quiet --end-of-options HEAD"*) printf '96\\n' > '${file}';; esac`)
      // The fake writes content/: the snapshot reads the folders that sign writes.
      const err = await refused(start, [join(w.root, 'releases'), join(w.root, '.scape-live'), A.t.env.home])
      expect(err).toBe([start, '  changed content/tempo.pal', RAW].join('\n'))
      // With --allow-dirty the release names the commit, and sign warns that the package does not hold it.
      writeFileSync(file, '120\n')
      const { release, err: warned } = await signs('--allow-dirty')
      expect(release.commit.id).toBe(head())
      expect(warned).toContain(`Warning: the folder does not hold commit ${head()} as it is (1 path).`)
    },
    SLOW,
  )
})

const sha = (bytes: string) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

describe('the rows of the package against the commit (part (c) of the dirty check)', () => {
  it(
    'refuses packed bytes whose SHA-256 or size is not that of the commit, also when the folder is clean',
    async () => {
      await one()
      const packed = await packFolder(w.root)
      // The folder holds the commit: the rows of its package give no line.
      expect((await readSource(w.root, packed.rows)).dirty).toEqual([])
      // A pack that read other bytes, while the folder holds the commit again when the check reads it.
      const other = packed.rows.map((row): PackedRow =>
        row[0] === 'content/tempo.pal' ? [row[0], sha('97\n'), 3] : row,
      )
      const lines = (rows: readonly PackedRow[]) =>
        readSource(w.root, rows).then(({ dirty }) => dirty.map((line) => `${line.word} ${Buffer.from(line.path)}`))
      expect(await lines(other)).toEqual(['changed content/tempo.pal'])
      // The same digest with another size, and another digest with the same size.
      const tempo = packed.rows.find((row) => row[0] === 'content/tempo.pal')!
      expect(await lines(packed.rows.map((row) => (row === tempo ? [row[0], row[1], 4] : row)))).toEqual([
        'changed content/tempo.pal',
      ])
      expect(await lines(packed.rows.map((row) => (row === tempo ? [row[0], sha('99\n'), 3] : row)))).toEqual([
        'changed content/tempo.pal',
      ])
      // A packed path that the commit does not hold stays `new`.
      expect(await lines([...packed.rows, ['content/zz.pal', sha('1\n'), 2]])).toEqual(['new content/zz.pal'])
    },
    SLOW,
  )

  it(
    'calls a packed path that the commit holds as a link `kind`',
    async () => {
      await one()
      symlinkSync('tempo.pal', join(w.root, 'content', 'link.pal'))
      git(A.t, w.root, 'add', '-A')
      git(A.t, w.root, 'commit', '-q', '-m', 'Link')
      const rows = (await packFolder(w.root)).rows
      // The folder holds the link of the commit, so parts (a) and (b) find nothing. A package never holds a link:
      // a row with the bytes of the target at that path is not the commit.
      const dirty = (await readSource(w.root, [...rows, ['content/link.pal', sha('tempo.pal'), 9]])).dirty
      expect(dirty.map((line) => `${line.word} ${Buffer.from(line.path)}`)).toEqual(['kind content/link.pal'])
    },
    SLOW,
  )

  it(
    'signs a clean folder, and the release holds exactly the commit, its tree and the manifest of the package',
    async () => {
      await one()
      const packed = await packFolder(w.root)
      // The rows are the files of the folder: path, SHA-256 and size, in the order of the manifest.
      const files = packed.paths.map((path): PackedRow => {
        const bytes = readFileSync(join(w.root, path))
        return [path, 'sha256:' + createHash('sha256').update(bytes).digest('hex'), bytes.byteLength]
      })
      expect(packed.rows).toEqual(files)
      const { release, out, err } = await signs()
      const commit = head()
      // The dirty check only refuses: the record has the fields that it had before this check, from the same inputs.
      expect(release.commit).toEqual({ algorithm: 'sha1', id: commit })
      expect(release.sourceTree).toBe(await treeOfCommit(A.t, w.root, commit))
      expect(release.manifest).toBe(packed.id)
      expect(err).not.toContain('Warning')
      expect(await A.run('verify', String(out.package), '--proof', String(out.proof))).toBe(0)
    },
    SLOW,
  )
})

describe('the refusals S1 to S10 come before a key signs and write nothing', () => {
  it(
    'S1: a Scape with no repository, and a Scape inside a larger repository',
    async () => {
      await one()
      rmSync(join(w.root, '.git'), { recursive: true })
      await refused(
        'This folder is not in a Git repository. A release names a commit as its source: run git init, git add -A and git commit.',
      )
      // The Scape folder moves into a larger repository.
      const parent = join(A.t.dir, 'everything')
      mkdirSync(parent)
      git(A.t, parent, 'init', '-q', '-b', 'main')
      const inner = join(parent, 'aurora')
      renameSync(w.root, inner)
      writeFileSync(join(parent, 'private.txt'), 'secret\n')
      git(A.t, parent, 'add', '-A')
      git(A.t, parent, 'commit', '-q', '-m', 'All')
      w = { ...w, root: inner }
      A.t.env.cwd = inner
      await refused(`This Scape is inside a larger Git repository (${parent}).`)
    },
    SLOW,
  )

  it(
    'S1: a repository whose work tree is another folder',
    async () => {
      await one()
      const away = join(A.t.dir, 'away')
      mkdirSync(away)
      git(A.t, w.root, 'config', 'core.worktree', away)
      const err = await refused('This Scape is inside a larger Git repository (')
      expect(err).toContain('away')
    },
    SLOW,
  )

  it(
    'S3: a path that a release cannot hold',
    async () => {
      await one()
      const blob = git(A.t, w.root, 'hash-object', '-w', join(w.root, 'scape.pal'))
      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},notes/Read.md`)
      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},notes/READ.md`)
      git(A.t, w.root, 'commit', '-q', '-m', 'Two names')
      await refused(
        `Commit ${head()} has a path that a release cannot hold. The paths notes/Read.md and notes/READ.md are one ` +
          'path on a disk that ignores case, the Unicode form or some invisible characters. Change it in Git, commit, ' +
          'and sign again.',
      )
    },
    SLOW,
  )

  it(
    'S4: a missing object; S5: an object whose bytes do not have its ID',
    async () => {
      await one()
      const blob = git(A.t, w.root, 'rev-parse', 'HEAD:content/tempo.pal')
      const file = looseObject(w.root, blob)
      const kept = readFileSync(file)
      rmSync(file, { force: true })
      await refused(
        `The clone does not hold all objects of commit ${head()}, or one is damaged. The tool does not fetch them. ` +
          'Run git fsck. Make a full clone with no --filter, and sign there.',
      )
      // Another blob of the same length at the place of the object.
      writeFileSync(file, deflateSync(Buffer.from('blob 3\x0097\n')))
      await refused(
        'Git gave bytes for content/tempo.pal that do not have their Git ID. The repository is damaged or changed. ' +
          'Run git fsck, and sign from a fresh clone.',
      )
      chmodSync(file, 0o644)
      writeFileSync(file, kept)
      expect((await signs()).release.commit.id).toBe(head())
    },
    SLOW,
  )

  it(
    'S2, S7, S8, S10: what Git says about its object format, the owner, a failure, a signal and its version',
    async () => {
      await one()
      const cases: [string, string][] = [
        [
          'case "$*" in *--show-object-format*) echo sha512; exit 0;; esac',
          'Git reports the object format sha512. The tool knows only sha1 and sha256.',
        ],
        [
          'case "$*" in *--show-toplevel*) echo "fatal: detected dubious ownership in repository at \'/x\'" >&2; exit 128;; esac',
          'Git does not trust this folder, because another user owns it. The tool does not use your safe.directory ' +
            'setting. Sign as that user, or in a clone that you own.',
        ],
        ['case "$*" in *cat-file*) printf "fatal: boom\\033[2J\\n" >&2; exit 1;; esac', 'Git failed: fatal: boom?[2J'],
        ['case "$*" in *cat-file*) kill -9 $$;; esac', 'Git stopped with signal SIGKILL.'],
        [
          'case "$*" in version) echo "git version 2.39.5"; exit 0;; esac',
          'This tool needs Git 2.44 or later. This computer has Git 2.39.5.',
        ],
      ]
      for (const [script, text] of cases) {
        fakeGit(script)
        await refused(text)
      }
    },
    SLOW,
  )

  it(
    'S9: a Git that does not answer for 30 seconds',
    async () => {
      await one()
      // exec: SIGKILL ends the sleep itself, so no child keeps the pipe open.
      fakeGit('case "$*" in *cat-file*) exec sleep 120;; esac')
      await refused(
        'Git did not answer for 30 seconds (or the read took more than 10 minutes). A setting or a file in the ' +
          'repository can make Git wait. Sign from a fresh clone.',
      )
    },
    SLOW,
  )
})

describe('a commit made while sign reads the repository', () => {
  it(
    'names the commit that the reader read in the release, never the later HEAD',
    async () => {
      await one()
      const read = commitDuringRead()
      const { release, out } = await signs()
      expect(head()).not.toBe(read)
      expect(release.commit.id).toBe(read)
      expect(out.sourceTree).toBe(await treeOfCommit(A.t, w.root, read))
    },
    SLOW,
  )

  it(
    'names the commit that the reader read in S3 and S4',
    async () => {
      await one()
      const blob = git(A.t, w.root, 'hash-object', '-w', join(w.root, 'scape.pal'))
      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},notes/Read.md`)
      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},notes/READ.md`)
      git(A.t, w.root, 'commit', '-q', '-m', 'Two names')
      let read = commitDuringRead()
      await refused(`Commit ${read} has a path that a release cannot hold.`)
      expect(head()).not.toBe(read)

      process.env.PATH = PATH
      rmSync(join(A.t.dir, 'moved'))
      git(A.t, w.root, 'reset', '-q', '--hard', 'HEAD~2')
      rmSync(looseObject(w.root, git(A.t, w.root, 'rev-parse', 'HEAD:content/tempo.pal')), { force: true })
      read = commitDuringRead()
      await refused(`The clone does not hold all objects of commit ${read}, or one is damaged.`)
      expect(head()).not.toBe(read)
    },
    SLOW,
  )
})

describe('the second owner computes the source tree again (sign --proof)', () => {
  it(
    'approves only with the commit in their own clone, and refuses a damaged clone with no signature',
    async () => {
      w = await world(['A', 'B'], ['A', 'B'], 2)
      A = w.who('A')
      const B = w.who('B')
      const { out } = await signs('--with', B.id)
      const copy = join(B.t.dir, 'aurora')
      cpSync(w.root, copy, { recursive: true })
      B.t.env.cwd = copy
      const inCopy = (file: unknown) => join(copy, 'releases', String(file).split('/').at(-1)!)
      const approve = () => B.run('sign', '--proof', inCopy(out.proof), '--package', inCopy(out.package))
      const blob = git(B.t, copy, 'rev-parse', 'HEAD:content/tempo.pal')
      const file = looseObject(copy, blob)
      const kept = readFileSync(file)
      rmSync(file, { force: true })
      B.touches()
      const before = snapshot(copy, B.t.env.home)
      expect(await approve()).toBe(1)
      expect(B.err()).toContain(
        `The clone does not hold all objects of commit ${head()}, or one is damaged. The tool does not fetch them. ` +
          'Run git fsck. Make a full clone with no --filter, and sign there. Do not approve it.',
      )
      expect(B.touches()).toEqual({})
      expect(snapshot(copy, B.t.env.home)).toEqual(before)
      writeFileSync(file, kept)
      expect(await approve(), B.err()).toBe(0)
      expect(B.touches()).toEqual({ a: 1 })
    },
    SLOW,
  )
})
