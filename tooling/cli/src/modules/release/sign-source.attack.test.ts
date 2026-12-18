/**
 * Attacks on `xpscapes sign` and the source tree (the guide docs/tooling/cli.md, 'The source tree of a release'): each
 * state of the folder and of the repository. A release names exactly the commit at HEAD and the `tree1` of that commit,
 * never the folder or the index. A refusal signs nothing and writes nothing, also nothing in `.git`. A hostile
 * repository starts no program.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeRecord, treeId, type Release, type TreeEntry } from '../../deps.ts'
import { git } from '../../testing.ts'
import { world, type Who } from '../owners/testing.ts'
import { proofFromJson } from './_schemas/proof.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 180_000

let w: Awaited<ReturnType<typeof world>>
let A: Who
afterEach(() => {
  w?.cleanup()
  w = undefined as unknown as typeof w
})

async function one(): Promise<void> {
  w = await world(['A'], ['A'], 1)
  A = w.who('A')
}

const head = () => git(A.t, w.root, 'rev-parse', 'HEAD')
const DIRTY = 'The folder does not hold the last commit as it is. Commit these files, or add --allow-dirty:'

/** Each file under `dir`, `.git` included, with its bytes and its mode: the proof that nothing was written. */
function everything(dir: string): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (folder: string) => {
    for (const name of readdirSync(folder).toSorted()) {
      const path = join(folder, name)
      const stat = statSync(path, { throwIfNoEntry: false })
      if (stat === undefined) out.set(path, 'dangling')
      else if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) out.set(path, stat.mode.toString(8) + ' ' + readFileSync(path).toString('base64'))
      else out.set(path, 'special')
    }
  }
  walk(dir)
  return out
}

/** A refused `xpscapes sign`: exit 1 (or `exit`), the text, no signature, nothing written in the folder or home. */
async function refused(text: string, ...more: string[]): Promise<string> {
  const before = [everything(w.root), everything(A.t.env.home)]
  A.touches()
  const code = await A.run('sign', ...more)
  const err = A.err()
  expect(code, err).toBe(1)
  expect(err).toContain(text)
  expect(A.touches()).toEqual({})
  expect([everything(w.root), everything(A.t.env.home)]).toEqual(before)
  return err
}

/** A run of `xpscapes sign --json` that signs once: the record of the release and the output. */
async function signs(...more: string[]): Promise<{ release: Release; err: string }> {
  A.touches()
  const code = await A.run('sign', '--json', ...more)
  const err = A.err()
  expect(code, err).toBe(0)
  expect(A.touches()).toEqual({ a: 1 })
  const out = JSON.parse(A.out()) as { proof: string }
  const proof = proofFromJson(JSON.parse(readFileSync(out.proof, 'utf8')))
  // The next run in the test starts from a folder with no proof of this release.
  rmSync(join(w.root, 'releases'), { recursive: true, force: true })
  return { release: decodeRecord(proof.bytes) as unknown as Release, err }
}

/** The tree1 of a commit from `git ls-tree` and `git cat-file` with no replace object: another way than the reader. */
async function treeOf(commit: string, root = w.root): Promise<string> {
  const env = { ...(A.t.env.vars as NodeJS.ProcessEnv), GIT_NO_REPLACE_OBJECTS: '1' }
  const listing = execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', commit], { cwd: root, env })
  const entries: TreeEntry[] = []
  for (const row of listing.toString('latin1').split('\0').filter(Boolean)) {
    const [meta, path] = [row.slice(0, row.indexOf('\t')), row.slice(row.indexOf('\t') + 1)]
    const [mode, , id] = meta.split(' ')
    const bytes = execFileSync('git', ['cat-file', 'blob', id!], { cwd: root, env })
    entries.push({
      path: Buffer.from(path, 'latin1'),
      mode: mode!,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest(),
    })
  }
  return treeId(entries)
}

/** Commits each change of the folder. */
function commitAll(message = 'More'): void {
  git(A.t, w.root, 'add', '-A')
  git(A.t, w.root, 'commit', '-q', '-m', message)
}

describe('sign in each state of the folder', () => {
  it(
    'a skip-worktree file that differs or is gone, a lost x bit under core.fileMode=false, a staged deletion',
    async () => {
      await one()
      writeFileSync(join(w.root, 'run.sh'), '#!/bin/sh\n')
      chmodSync(join(w.root, 'run.sh'), 0o755)
      commitAll()
      git(A.t, w.root, 'update-index', '--skip-worktree', 'content/tempo.pal')
      writeFileSync(join(w.root, 'content', 'tempo.pal'), '97\n')
      expect(git(A.t, w.root, 'status', '--porcelain')).toBe('')
      expect(await refused(DIRTY)).toContain('\n  changed content/tempo.pal\n')
      rmSync(join(w.root, 'content', 'tempo.pal'))
      expect(await refused(DIRTY)).toContain('\n  missing content/tempo.pal\n')
      writeFileSync(join(w.root, 'content', 'tempo.pal'), '96\n')
      git(A.t, w.root, 'update-index', '--no-skip-worktree', 'content/tempo.pal')

      git(A.t, w.root, 'config', 'core.fileMode', 'false')
      chmodSync(join(w.root, 'run.sh'), 0o644)
      expect(git(A.t, w.root, 'status', '--porcelain')).toBe('')
      expect(await refused(DIRTY)).toContain('\n  mode run.sh\n')
      chmodSync(join(w.root, 'run.sh'), 0o755)

      // A deletion in the index only: the folder still holds the file.
      git(A.t, w.root, 'rm', '-q', '--cached', 'run.sh')
      expect(await refused(DIRTY)).toContain('\n  staged run.sh\n')
      git(A.t, w.root, 'add', 'run.sh')
      // An intent to add: the index holds a path that the commit does not hold.
      writeFileSync(join(w.root, 'later.txt'), 'later\n')
      git(A.t, w.root, 'add', '-N', 'later.txt')
      expect(await refused(DIRTY)).toContain('\n  staged later.txt\n')
    },
    SLOW,
  )

  it(
    'a filter of .gitattributes (as LFS) makes the folder dirty, and its program never starts',
    async () => {
      await one()
      const marker = join(A.t.dir, 'filter-ran')
      writeFileSync(join(w.root, '.gitattributes'), 'content/*.pal filter=fake\n')
      // The commit holds a pointer, the folder holds other bytes, as LFS leaves them.
      writeFileSync(join(w.root, 'content', 'tempo.pal'), 'version https://git-lfs.github.com/spec/v1\n')
      commitAll('Pointer')
      git(A.t, w.root, 'config', 'filter.fake.clean', `touch ${marker}; cat`)
      git(A.t, w.root, 'config', 'filter.fake.smudge', `touch ${marker}; cat`)
      git(A.t, w.root, 'config', 'filter.fake.process', `touch ${marker}`)
      git(A.t, w.root, 'config', 'filter.fake.required', 'true')
      writeFileSync(join(w.root, 'content', 'tempo.pal'), '96\n')
      rmSync(marker, { force: true })
      const err = await refused(DIRTY)
      expect(err).toContain('\n  changed content/tempo.pal\n')
      expect(existsSync(marker)).toBe(false)
    },
    SLOW,
  )

  it(
    'a submodule is S3; an untracked nested repository and an ignored file outside the package change nothing',
    async () => {
      await one()
      const inner = join(A.t.dir, 'inner')
      mkdirSync(inner)
      git(A.t, inner, 'init', '-q', '-b', 'main')
      writeFileSync(join(inner, 'x'), 'x\n')
      git(A.t, inner, 'add', '-A')
      git(A.t, inner, 'commit', '-q', '-m', 'Inner')
      const id = git(A.t, inner, 'rev-parse', 'HEAD')

      // An ignored file and an untracked nested repository, both outside content/.
      writeFileSync(join(w.root, '.gitignore'), 'build/\n')
      commitAll('Ignore')
      mkdirSync(join(w.root, 'build'))
      writeFileSync(join(w.root, 'build', 'out.txt'), 'x\n')
      execFileSync('cp', ['-R', inner, join(w.root, 'notes')])
      const { release } = await signs()
      expect(release.commit.id).toBe(head())
      expect(release.sourceTree).toBe(await treeOf(head()))

      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `160000,${id},sub`)
      git(A.t, w.root, 'commit', '-q', '-m', 'Submodule')
      await refused(
        `Commit ${head()} has a path that a release cannot hold. The path sub is a submodule. A release cannot hold ` +
          'a submodule. Change it in Git, commit, and sign again.',
      )
    },
    SLOW,
  )

  it(
    'a detached HEAD and a linked worktree name their own commit',
    async () => {
      await one()
      const first = head()
      writeFileSync(join(w.root, 'notes.txt'), 'later\n')
      commitAll()
      git(A.t, w.root, 'checkout', '-q', '--detach', first)
      const detached = await signs()
      expect(detached.release.commit.id).toBe(first)
      expect(detached.release.sourceTree).toBe(await treeOf(first))

      git(A.t, w.root, 'checkout', '-q', 'main')
      const wt = join(A.t.dir, 'wt')
      git(A.t, w.root, 'worktree', 'add', '-q', '--detach', wt, first)
      writeFileSync(join(wt, 'other.txt'), 'other\n')
      git(A.t, wt, 'add', '-A')
      git(A.t, wt, 'commit', '-q', '-m', 'In the worktree')
      const there = git(A.t, wt, 'rev-parse', 'HEAD')
      A.t.env.cwd = wt
      const code = await A.run('sign', '--json')
      const err = A.err()
      expect(code, err).toBe(0)
      const out = JSON.parse(A.out()) as { proof: string; commit: Release['commit']; sourceTree: string }
      expect(out.commit.id).toBe(there)
      expect(out.sourceTree).toBe(await treeOf(there, wt))
      expect(out.sourceTree).not.toBe(await treeOf(head()))
    },
    SLOW,
  )

  it(
    '--allow-dirty with a staged change, a new file and a changed file names the commit and its tree',
    async () => {
      await one()
      const commit = head()
      const tree = await treeOf(commit)
      writeFileSync(join(w.root, 'scape.pal'), '(scape "Other")\n')
      git(A.t, w.root, 'add', 'scape.pal')
      writeFileSync(join(w.root, 'content', 'new.pal'), '4\n')
      writeFileSync(join(w.root, 'content', 'tempo.pal'), '120\n')
      const { release, err } = await signs('--allow-dirty')
      expect(release.commit.id).toBe(commit)
      expect(release.sourceTree).toBe(tree)
      expect(err).toContain(`Warning: the folder does not hold commit ${commit} as it is (3 paths).`)
    },
    SLOW,
  )

  it(
    '--allow-dirty never skips S3, S4 or S5',
    async () => {
      await one()
      const blob = git(A.t, w.root, 'hash-object', '-w', join(w.root, 'scape.pal'))
      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},a:b`)
      git(A.t, w.root, 'commit', '-q', '-m', 'A colon')
      await refused(`Commit ${head()} has a path that a release cannot hold. The path a:b has a part`, '--allow-dirty')
    },
    SLOW,
  )

  it(
    'shows each path of a refusal through showPath: no control character reaches the terminal',
    async () => {
      await one()
      // A package never holds such a name, so only a path of the commit can carry it: S3 shows it escaped.
      const blob = git(A.t, w.root, 'hash-object', '-w', join(w.root, 'scape.pal'))
      git(A.t, w.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},notes/a\x1b[2Jb`)
      git(A.t, w.root, 'commit', '-q', '-m', 'A control character')
      const err = await refused(
        `Commit ${head()} has a path that a release cannot hold. The path notes/a\\u{1B}[2Jb holds a control character.`,
      )
      expect(err).not.toContain('\x1b')
    },
    SLOW,
  )
})

describe('sign in each state of the repository', () => {
  it(
    'HEAD names a commit whose object is missing or damaged: S4, not "no commit yet"',
    async () => {
      await one()
      const commit = head()
      const file = join(w.root, '.git', 'objects', commit.slice(0, 2), commit.slice(2))
      const kept = readFileSync(file)
      rmSync(file, { force: true })
      const s4 =
        `The clone does not hold all objects of commit ${commit}, or one is damaged. The tool does not fetch them. ` +
        'Run git fsck. Make a full clone with no --filter, and sign there.'
      expect(await refused(s4)).not.toContain('no commit yet')
      writeFileSync(file, Buffer.from('not zlib'))
      expect(await refused(s4)).not.toContain('no commit yet')
      chmodSync(file, 0o644)
      writeFileSync(file, kept)
      expect((await signs()).release.commit.id).toBe(commit)
    },
    SLOW,
  )

  it(
    'a repository with no commit, and no repository at all',
    async () => {
      await one()
      rmSync(join(w.root, '.git'), { recursive: true })
      await refused('This folder is not in a Git repository.')
      git(A.t, w.root, 'init', '-q', '-b', 'main')
      await refused('This repository has no commit yet. Run git add -A and git commit.')
    },
    SLOW,
  )

  it(
    'a hostile repository: replace refs, grafts, hooks and settings that name programs; no program starts',
    async () => {
      await one()
      const real = head()
      const tree = await treeOf(real)
      // Another commit with another tree, which a replace ref and a graft put in the place of HEAD.
      writeFileSync(join(w.root, 'content', 'tempo.pal'), '1\n')
      commitAll('Fake')
      const fake = head()
      git(A.t, w.root, 'reset', '-q', '--hard', real)
      git(A.t, w.root, 'replace', real, fake)
      writeFileSync(join(w.root, '.git', 'info', 'grafts'), `${real} ${fake}\n`)
      expect(git(A.t, w.root, 'rev-parse', 'HEAD^{tree}')).toBe(git(A.t, w.root, 'rev-parse', `${fake}^{tree}`))

      const marker = join(A.t.dir, 'marker')
      const run = `touch ${marker}`
      const script = join(A.t.dir, 'program')
      writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`)
      chmodSync(script, 0o755)
      const hooks = join(w.root, '.git', 'hooks')
      mkdirSync(hooks, { recursive: true })
      for (const hook of ['reference-transaction', 'post-index-change', 'post-checkout', 'pre-auto-gc', 'post-rewrite'])
        writeFileSync(join(hooks, hook), `#!/bin/sh\n${run}\n`, { mode: 0o755 })
      for (const [key, value] of [
        ['core.fsmonitor', script],
        ['core.pager', script],
        ['core.sshCommand', script],
        ['core.askPass', script],
        ['core.alternateRefsCommand', script],
        ['core.hooksPath', hooks],
        ['gpg.program', script],
        ['log.showSignature', 'true'],
        ['diff.external', script],
        ['credential.helper', `!${run}`],
        ['uploadpack.packObjectsHook', script],
        ['pager.cat-file', script],
        ['pager.ls-files', script],
        ['alias.version', `!${run}`],
        ['remote.origin.url', 'ext::sh -c touch% ' + marker],
        ['remote.origin.promisor', 'true'],
        ['protocol.ext.allow', 'always'],
        ['extensions.partialClone', 'origin'],
        ['core.untrackedCache', 'true'],
      ])
        git(A.t, w.root, 'config', key!, value!)
      rmSync(marker, { force: true })

      const { release } = await signs()
      expect(existsSync(marker)).toBe(false)
      expect(release.commit.id).toBe(real)
      expect(release.sourceTree).toBe(tree)
    },
    SLOW,
  )
})

describe('the second owner (sign --proof)', () => {
  it(
    'a clone whose work tree is another folder gets the text of S1, not "Git failed: <folder>"; nothing signs',
    async () => {
      w = await world(['A', 'B'], ['A', 'B'], 2)
      A = w.who('A')
      const B = w.who('B')
      expect(await A.run('sign', '--json', '--with', B.id), A.err()).toBe(0)
      const out = JSON.parse(A.out()) as { package: string; proof: string }
      const copy = join(B.t.dir, 'aurora')
      execFileSync('cp', ['-R', w.root, copy])
      B.t.env.cwd = copy
      const elsewhere = join(B.t.dir, 'elsewhere')
      mkdirSync(elsewhere)
      git(B.t, copy, 'config', 'core.worktree', elsewhere)
      const local = (file: string) => join(copy, 'releases', file.split('/').at(-1)!)
      const before = [everything(copy), everything(B.t.env.home)]
      B.touches()
      expect(await B.run('sign', '--proof', local(out.proof), '--package', local(out.package))).toBe(1)
      const err = B.err()
      expect(err).toContain(`This Scape is inside a larger Git repository (${realpathSync.native(elsewhere)}).`)
      expect(err).toContain('Do not approve it.')
      expect(err).not.toContain('Git failed')
      expect(B.touches()).toEqual({})
      expect([everything(copy), everything(B.t.env.home)]).toEqual(before)
    },
    SLOW,
  )
})
