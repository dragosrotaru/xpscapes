/**
 * `xpscapes verify --source` (the guide docs/tooling/cli.md, 'Check the source with `verify --source`'): the digest of
 * the source tree that the owners signed, against the objects of the commit in a clone (the Git form) or against a copy
 * that `git archive` made (the copy form). Each answer V1 to V19 has its exact text and exit code; a failed check
 * stores nothing, also with --accept.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { RELEASE_NAMESPACE, decodeRecord, encodeRelease, type Release } from '../../deps.ts'
import { git, makeScape } from '../../testing.ts'
import { deviceKeys, readCheckpoint } from '../identity/_repo/home.ts'
import { signChecked } from '../identity/_services/signer.ts'
import { person, snapshot, world, type Who } from '../owners/testing.ts'
import { makePolicy } from '../scape/_schemas/project.ts'
import { jsonText } from '../shared/_services/files.ts'
import { nextRelease } from './_domain/release.ts'
import { proofFromJson, proofToJson } from './_schemas/proof.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 120_000

const PATH = process.env.PATH
let cleanups: (() => void)[] = []
afterEach(() => {
  process.env.PATH = PATH
  for (const cleanup of cleanups) cleanup()
  cleanups = []
})

type Signed = { package: string; proof: string; manifest: string; release: Release }

/** The state of one test: the owner A, the Scape folder, and the release that A signed. */
type Bench = { A: Who; root: string; project: { project: string; branch: string }; policy: string; signed: Signed }

const ARCHIVE = 'git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive --end-of-options'

/**
 * One owner and a Scape folder whose commit holds an executable file and a link, signed by `xpscapes sign`. With
 * `requireSourceTree` the first policy needs the digest.
 */
async function bench(options: { requireSourceTree?: boolean } = {}): Promise<Bench> {
  let A: Who
  let root: string
  let project: { project: string; branch: string }
  let policy: string
  if (options.requireSourceTree) {
    A = await person('A')
    cleanups.push(() => A.t.cleanup())
    const first = makePolicy({ owners: [A.id], threshold: 1, requireSourceTree: true })
    const made = makeScape(A.t, 'aurora', undefined, { policy: first })
    root = made.root
    project = made.project
    policy = first.id
    A.t.env.cwd = root
  } else {
    const w = await world(['A'], ['A'], 1)
    cleanups.push(() => w.cleanup())
    A = w.who('A')
    root = w.root
    project = w.project
    policy = w.first.id
  }
  writeFileSync(join(root, 'run.sh'), '#!/bin/sh\n')
  chmodSync(join(root, 'run.sh'), 0o755)
  symlinkSync('scape.pal', join(root, 'link'))
  git(A.t, root, 'add', '-A')
  git(A.t, root, 'commit', '-q', '-m', 'More')
  const code = await A.run('sign', '--json')
  const err = A.err()
  expect(code, err).toBe(0)
  const out = JSON.parse(A.out()) as { package: string; proof: string; manifest: string }
  const release = decodeRecord(proofFromJson(JSON.parse(readFileSync(out.proof, 'utf8'))).bytes) as unknown as Release
  A.touches()
  return { A, root, project, policy, signed: { ...out, release } }
}

/** A run of `xpscapes verify` on a release: the exit code and both outputs. */
async function verify(b: Bench, signed: Signed, ...more: string[]) {
  const code = await b.A.run('verify', signed.package, '--proof', signed.proof, ...more)
  return { code, out: b.A.out(), err: b.A.err() }
}

/** The commit of the release. */
const commitOf = (b: Bench) => b.signed.release.commit.id

/** A copy of the commit, made with the command of the guide cli.md into a new folder. */
function archive(b: Bench, name = 'copy', commit = commitOf(b)): string {
  const into = join(b.A.t.dir, name)
  mkdirSync(into)
  execFileSync('sh', ['-c', `${ARCHIVE} "$1" | tar -x -C "$2"`, 'sh', commit, into], {
    cwd: b.root,
    env: b.A.t.env.vars as NodeJS.ProcessEnv,
  })
  return into
}

/** A clone of the Scape folder with all of its objects (a plain copy of the folder and its .git). */
function cloneOf(b: Bench, name: string): string {
  const into = join(b.A.t.dir, name)
  cpSync(b.root, into, { recursive: true, verbatimSymlinks: true })
  return into
}

/** A new repository with one commit of `files`. `format` is its object format. */
function repository(b: Bench, name: string, files: Record<string, string>, format = 'sha1'): string {
  const into = join(b.A.t.dir, name)
  mkdirSync(into)
  git(b.A.t, into, 'init', '-q', '-b', 'main', `--object-format=${format}`)
  for (const [path, text] of Object.entries(files)) writeFileSync(join(into, path), text)
  git(b.A.t, into, 'add', '-A')
  git(b.A.t, into, 'commit', '-q', '-m', 'Other')
  return into
}

/**
 * A release that A signs by hand with the package of the bench: the commit and the source tree that the test
 * chooses (no `sourceTree` when it is undefined). Its proof is in a folder of its own, so that no other proof is a
 * later release of it.
 */
async function handSigned(b: Bench, commit: Release['commit'], sourceTree: string | undefined): Promise<Signed> {
  const identity = await b.A.identity()
  const { sourceTree: _drop, ...rest } = nextRelease({
    project: b.project.project,
    branch: b.project.branch,
    commit,
    sourceTree: 'tree1:' + '0'.repeat(64),
    manifest: b.signed.manifest,
    fields: { policy: b.policy },
    signers: [{ person: b.A.id, keylog: identity.state.head }],
  })
  const release: Release = sourceTree === undefined ? rest : { ...rest, sourceTree }
  const bytes = encodeRelease(release)
  const key = deviceKeys(identity)[0]!
  const signature = await signChecked(b.A.t.env.signer, key, RELEASE_NAMESPACE, bytes)
  const dir = join(b.A.t.dir, 'hand-' + Math.random().toString(36).slice(2))
  mkdirSync(dir)
  const proof = join(dir, 'hand.proof.json')
  writeFileSync(proof, jsonText(proofToJson({ bytes, signatures: [{ person: b.A.id, key: key.line, signature }] })))
  b.A.touches()
  return { package: b.signed.package, proof, manifest: b.signed.manifest, release }
}

/** The file of a loose object of the repository at `root`. */
const looseObject = (root: string, id: string) => join(root, '.git', 'objects', id.slice(0, 2), id.slice(2))

/**
 * A `git` first in PATH that runs `script` (sh), then the real Git. The reader takes the PATH of the process;
 * afterEach puts it back.
 */
function fakeGit(b: Bench, script: string): void {
  // The real Git comes from the PATH before any fake: a fake that runs itself would never end.
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { ...process.env, PATH } }).trim()
  const bin = join(b.A.t.dir, 'fake-bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n${script}\nexec "${real}" "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  process.env.PATH = bin + delimiter + PATH
}

/** The text of V15 for a copy in `dir` (as typed) of the commit `id`, up to its optional hint. */
function v15(dir: string, got: string, want: string, id: string): string {
  return (
    `invalid: The copy in ${dir} gives ${got}, and the release names ${want}. The release holds only the digest, so ` +
    'the command cannot tell which file differs. A copy must hold each file of the commit and no other file. Line ' +
    'endings, a lost executable bit or link, a file that the archive left out, or files that the disk adds (._*, ' +
    `.DS_Store) also give this answer. Make the copy with: ${ARCHIVE} ${id} | tar -x -C ${dir} (in a clone with ` +
    'no file .git/info/attributes, into an empty folder on an APFS or ext4 disk), or check a Git clone with --source.'
  )
}

/** A refused check: its exit code and text, and nothing stored. */
async function refused(b: Bench, signed: Signed, exit: number, text: string, ...more: string[]): Promise<string> {
  const before = snapshot(b.A.t.env.home)
  const r = await verify(b, signed, ...more)
  expect(r.code, r.err).toBe(exit)
  expect(r.err).toContain(text)
  expect(r.out).not.toContain('verified')
  expect(snapshot(b.A.t.env.home)).toEqual(before)
  return r.err
}

describe('verify --source on a real signed release', () => {
  it(
    'matches the commit in a clone (Git form) and a copy made with git archive (copy form)',
    async () => {
      const b = await bench()
      const { sourceTree, commit } = b.signed.release
      expect(sourceTree).toMatch(/^tree1:[0-9a-f]{64}$/)

      const viaGit = await verify(b, b.signed, '--source', b.root)
      expect(viaGit.code, viaGit.err).toBe(0)
      expect(viaGit.out).toContain('verified: release 0')
      expect(viaGit.out).toContain(`Source   ${sourceTree} matches commit ${commit.id} in ${b.root}`)
      expect(viaGit.out).not.toContain('not checked')

      const copy = archive(b)
      const viaCopy = await verify(b, b.signed, '--source', copy)
      expect(viaCopy.code, viaCopy.err).toBe(0)
      expect(viaCopy.out).toContain(`Source   ${sourceTree} matches the copy in ${copy}`)

      // A relative folder is read from the working folder and shown as the person typed it.
      const relative = await verify(b, b.signed, '--source', '../copy')
      expect(relative.code, relative.err).toBe(0)
      expect(relative.out).toContain(`Source   ${sourceTree} matches the copy in ../copy`)
    },
    SLOW,
  )

  it(
    'gives the JSON of a match in each form, and of a digest that was not checked',
    async () => {
      const b = await bench()
      const tree = b.signed.release.sourceTree
      // The package of the bench holds the packed files of its commit (verify-package.test.ts tests the other cases).
      const empty = { paths: [], more: 0 }
      const clean = { files: 3, same: 3, absent: empty, differs: empty, link: empty, omitted: empty }
      const viaGit = await verify(b, b.signed, '--source', b.root, '--json')
      expect(viaGit.code, viaGit.err).toBe(0)
      const fromGit = JSON.parse(viaGit.out) as Record<string, unknown>
      expect(fromGit.status).toBe('verified')
      expect(fromGit.source).toEqual({ tree, form: 'git', matched: true, package: clean })
      expect(fromGit.sourceTree).toBeUndefined()

      const copy = archive(b)
      const viaCopy = JSON.parse((await verify(b, b.signed, '--source', copy, '--json')).out) as Record<string, unknown>
      expect(viaCopy.source).toEqual({ tree, form: 'copy', matched: true, package: clean })

      const none = await verify(b, b.signed, '--json')
      expect(none.code, none.err).toBe(0)
      const unchecked = JSON.parse(none.out) as Record<string, unknown>
      expect(unchecked.sourceTree).toEqual({ tree, checked: false })
      expect(unchecked.source).toBeUndefined()

      // A refusal is one JSON value too.
      writeFileSync(join(copy, '.DS_Store'), 'x')
      const bad = await verify(b, b.signed, '--source', copy, '--json')
      expect(bad.code).toBe(1)
      const answer = JSON.parse(bad.out) as Record<string, unknown>
      expect(answer.status).toBe('invalid')
      expect(answer.accepted).toBe(false)
      expect(String(answer.reason)).toMatch(/^The copy in .* gives tree1:[0-9a-f]{64}, and the release names /)
    },
    SLOW,
  )

  it(
    'names the digest as not checked without --source, also under a policy that needs the digest',
    async () => {
      const b = await bench()
      const tree = b.signed.release.sourceTree!
      const r = await verify(b, b.signed)
      expect(r.code, r.err).toBe(0)
      expect(r.out).toContain(`Source tree ${tree} (named by the owners; not checked. Check it with --source <dir>.)`)

      const strict = await bench({ requireSourceTree: true })
      const tree2 = strict.signed.release.sourceTree!
      const s = await verify(strict, strict.signed)
      expect(s.code, s.err).toBe(0)
      expect(s.out).toContain(`Source tree ${tree2} (named by the owners; not checked. Check it with --source <dir>.)`)
      const checked = await verify(strict, strict.signed, '--source', strict.root)
      expect(checked.code, checked.err).toBe(0)
      expect(checked.out).toContain(`Source   ${tree2} matches commit`)
      // Row 15: a release with no digest is invalid under this policy, before any source check (V1 never shows).
      const bare = await handSigned(strict, strict.signed.release.commit, undefined)
      await refused(
        strict,
        bare,
        1,
        'invalid: The ownership policy needs a digest of the source tree, and the release has none.',
        '--source',
        strict.root,
      )
    },
    SLOW,
  )

  it(
    '--accept stores the release only after the source matches',
    async () => {
      const b = await bench()
      const copy = archive(b)
      writeFileSync(join(copy, 'extra.txt'), 'x\n')
      const before = snapshot(b.A.t.env.home)
      const bad = await verify(b, b.signed, '--source', copy, '--accept')
      expect(bad.code).toBe(1)
      expect(bad.err).toContain('invalid: The copy in')
      expect(bad.out).toBe('')
      expect(snapshot(b.A.t.env.home)).toEqual(before)
      expect(readCheckpoint(b.A.t.env.home, b.project.project, b.project.branch)).toBeUndefined()

      // V6 with --accept: a cannot verify stores nothing either.
      const other = repository(b, 'other', { 'a.txt': 'a\n' })
      await refused(b, b.signed, 3, 'cannot verify: The repository in', '--source', other, '--accept')
      expect(readCheckpoint(b.A.t.env.home, b.project.project, b.project.branch)).toBeUndefined()

      const good = await verify(b, b.signed, '--source', b.root, '--accept')
      expect(good.code, good.err).toBe(0)
      expect(good.out).toContain('You accepted this release.')
      const id = /^Release {2}(\S+)$/m.exec(good.out)![1]
      expect(readCheckpoint(b.A.t.env.home, b.project.project, b.project.branch)?.id).toBe(id)
    },
    SLOW,
  )
})

describe('the copy form refuses a copy that differs from the commit (V15)', () => {
  it(
    'a changed file, an extra file, a lost executable bit, a link changed into a file, a CRLF file',
    async () => {
      const b = await bench()
      const want = b.signed.release.sourceTree!
      const id = commitOf(b)
      const cases: [string, (dir: string) => void][] = [
        ['changed', (dir) => writeFileSync(join(dir, 'content', 'tempo.pal'), '97\n')],
        ['extra', (dir) => writeFileSync(join(dir, '.DS_Store'), 'x')],
        ['mode', (dir) => chmodSync(join(dir, 'run.sh'), 0o644)],
        [
          'link',
          (dir) => {
            unlinkSync(join(dir, 'link'))
            writeFileSync(join(dir, 'link'), 'scape.pal')
          },
        ],
        ['crlf', (dir) => writeFileSync(join(dir, 'content', 'tempo.pal'), '96\r\n')],
      ]
      const seen = new Set<string>()
      for (const [name, change] of cases) {
        const dir = archive(b, name)
        change(dir)
        const err = await refused(b, b.signed, 1, '', '--source', dir)
        const got = /gives (tree1:[0-9a-f]{64})/.exec(err)![1]!
        expect(got).not.toBe(want)
        seen.add(got)
        expect(err).toBe(v15(dir, got, want, id))
      }
      // Each change gives its own digest.
      expect(seen.size).toBe(cases.length)
    },
    SLOW,
  )

  it(
    'quotes a folder with a space in the command, and names a bare repository given as a copy',
    async () => {
      const b = await bench()
      const want = b.signed.release.sourceTree!
      const dir = archive(b, 'my copy')
      writeFileSync(join(dir, 'extra.txt'), 'x\n')
      const err = await refused(b, b.signed, 1, '', '--source', dir)
      expect(err).toContain(`| tar -x -C '${dir}' (in a clone`)

      const bare = join(b.A.t.dir, 'bare.git')
      git(b.A.t, b.A.t.dir, 'clone', '-q', '--bare', b.root, bare)
      // A real bare clone holds empty folders (refs/tags, objects/info): V12 names the case too.
      await refused(
        b,
        b.signed,
        1,
        'invalid: The folder objects/info is empty. A copy of a Git tree has no empty folder. Make the copy again ' +
          `with git archive. ${bare} looks like a bare repository. Give a clone with a work folder.`,
        '--source',
        bare,
      )
      for (const empty of execFileSync('find', [bare, '-type', 'd', '-empty'], { encoding: 'utf8' }).split('\n'))
        if (empty) writeFileSync(join(empty, 'keep'), '')
      const text = await refused(b, b.signed, 1, '', '--source', bare)
      const got = /gives (tree1:[0-9a-f]{64})/.exec(text)![1]!
      expect(text).toBe(
        v15(bare, got, want, commitOf(b)) + ` ${bare} looks like a bare repository. Give a clone with a work folder.`,
      )
    },
    SLOW,
  )
})

describe('each answer V1 to V19', () => {
  it(
    'V1: a release with no digest of the source tree',
    async () => {
      const b = await bench()
      const old = await handSigned(b, b.signed.release.commit, undefined)
      // Without --source it verifies and names no digest.
      const r = await verify(b, old)
      expect(r.code, r.err).toBe(0)
      expect(r.out).not.toContain('Source tree')
      expect((JSON.parse((await verify(b, old, '--json')).out) as Record<string, unknown>).sourceTree).toBeUndefined()
      for (const dir of [b.root, archive(b)])
        await refused(
          b,
          old,
          3,
          `cannot verify: The release names no digest of the source tree, so nothing can show that ${dir} is its source.`,
          '--source',
          dir,
          '--accept',
        )
    },
    SLOW,
  )

  it(
    'V2: no folder, a file, and --source without --proof (exit 2)',
    async () => {
      const b = await bench()
      const missing = join(b.A.t.dir, 'nothing')
      await refused(b, b.signed, 2, `There is no folder at ${missing}.`, '--source', missing)
      const file = join(b.A.t.dir, 'file.txt')
      writeFileSync(file, 'x')
      await refused(b, b.signed, 2, `There is no folder at ${file}.`, '--source', file)
      expect(await b.A.run('verify', b.signed.package, '--source', b.root)).toBe(2)
      expect(b.A.err()).toContain('--source goes with --proof: without a proof there is no signed source tree.')
      expect(await b.A.run('verify', '--reset', '--source', b.root)).toBe(2)
      expect(b.A.err()).toContain('--reset does not go with --source.')
    },
    SLOW,
  )

  it(
    'V3: Git reads another folder as the top (core.worktree)',
    async () => {
      const b = await bench()
      const clone = cloneOf(b, 'clone')
      const elsewhere = join(b.A.t.dir, 'elsewhere')
      mkdirSync(elsewhere)
      git(b.A.t, clone, 'config', 'core.worktree', elsewhere)
      await refused(
        b,
        b.signed,
        2,
        `${clone} holds .git, but Git reads another folder as the top of the repository. Give the top folder of a clone.`,
        '--source',
        clone,
      )
    },
    SLOW,
  )

  it(
    'V4, V16, V18, V19: Git does not trust the folder, fails, stops on a signal, waits, is too old',
    async () => {
      const b = await bench()
      fakeGit(b, 'if [ "$1" = version ]; then echo "git version 2.39.5"; exit 0; fi')
      await refused(
        b,
        b.signed,
        3,
        'cannot verify: This tool needs Git 2.44 or later. This computer has Git 2.39.5.',
        '--source',
        b.root,
      )
      fakeGit(
        b,
        'case "$*" in *--show-toplevel*) echo "fatal: detected dubious ownership in repository at \'/x\'" >&2; exit 128;; esac',
      )
      await refused(
        b,
        b.signed,
        3,
        `cannot verify: Git does not trust ${b.root}, because another user owns it. The tool does not use your ` +
          'safe.directory setting. Check it as that user, or check a clone that you own.',
        '--source',
        b.root,
      )
      fakeGit(b, 'case "$*" in *--show-object-format*) printf "fatal: broken\\033[2J here\\n" >&2; exit 128;; esac')
      await refused(b, b.signed, 3, 'cannot verify: Git failed: fatal: broken?[2J here', '--source', b.root)
      fakeGit(b, 'case "$*" in *--show-object-format*) kill -KILL $$;; esac')
      await refused(b, b.signed, 3, 'cannot verify: Git stopped with signal SIGKILL.', '--source', b.root)
      // The idle limit of 30 seconds: the command has no option to change it.
      fakeGit(b, 'case "$*" in *cat-file*) exec sleep 120;; esac')
      await refused(
        b,
        b.signed,
        3,
        'cannot verify: Git did not answer for 30 seconds (or the read took more than 10 minutes). A setting or a ' +
          `file in the repository in ${b.root} can make Git wait. Check a fresh clone.`,
        '--source',
        b.root,
        '--accept',
      )
    },
    SLOW,
  )

  it(
    'V5: the repository uses another object format',
    async () => {
      const b = await bench()
      const other = repository(b, 'other256', { 'a.txt': 'a\n' }, 'sha256')
      await refused(
        b,
        b.signed,
        3,
        `cannot verify: The release names a sha1 commit, and the repository in ${other} uses sha256. Check a clone ` +
          'with the object format sha1.',
        '--source',
        other,
      )
    },
    SLOW,
  )

  it(
    'V6: a repository that lacks the commit',
    async () => {
      const b = await bench()
      const other = repository(b, 'other', { 'a.txt': 'a\n' })
      await refused(
        b,
        b.signed,
        3,
        `cannot verify: The repository in ${other} does not have commit ${commitOf(b)}. Fetch the branch of the ` +
          'release, then check again.',
        '--source',
        other,
      )
    },
    SLOW,
  )

  it(
    'V7 and V8: a missing object, and a forged object',
    async () => {
      const b = await bench()
      const blob = git(b.A.t, b.root, 'rev-parse', `${commitOf(b)}:content/tempo.pal`)

      const lacking = cloneOf(b, 'lacking')
      rmSync(looseObject(lacking, blob))
      await refused(
        b,
        b.signed,
        3,
        `cannot verify: The repository in ${lacking} does not hold all objects of commit ${commitOf(b)}, or one is ` +
          'damaged. Run git fsck. Make a full clone with no --filter, then check again.',
        '--source',
        lacking,
      )

      // The object file keeps its name (the ID) and holds other bytes: Git gives them, the reader hashes them.
      const forged = cloneOf(b, 'forged')
      const file = looseObject(forged, blob)
      chmodSync(file, 0o644)
      writeFileSync(file, deflateSync(Buffer.from('blob 3\x0097\n')))
      await refused(
        b,
        b.signed,
        3,
        `cannot verify: The repository in ${forged} holds a changed copy of content/tempo.pal. Run git fsck, or ` +
          'check a fresh clone.',
        '--source',
        forged,
      )
    },
    SLOW,
  )

  it(
    'V9 and V10: a commit with a path that no release can hold, and a commit with another digest',
    async () => {
      const b = await bench()
      const bad = repository(b, 'bad', { 'con.txt': 'x\n' })
      const head = git(b.A.t, bad, 'rev-parse', 'HEAD')
      const badRelease = await handSigned(b, { algorithm: 'sha1', id: head }, 'tree1:' + '1'.repeat(64))
      await refused(
        b,
        badRelease,
        1,
        'invalid: The source holds a path that no release can hold. The path con.txt has a part that Windows ' +
          'cannot hold: one of < > : " | ? *, a dot or space at its end, or a device name such as CON or COM1.',
        '--source',
        bad,
      )

      const want = 'tree1:' + '0'.repeat(64)
      const other = await handSigned(b, b.signed.release.commit, want)
      await refused(
        b,
        other,
        1,
        `invalid: Commit ${commitOf(b)} in ${b.root} gives ${b.signed.release.sourceTree}, and the release names ` +
          `${want}. The owners signed a digest that is not this commit's tree.`,
        '--source',
        b.root,
        '--accept',
      )
      // The copy form gives V15 for the same release.
      const copy = archive(b)
      const err = await refused(b, other, 1, '', '--source', copy)
      expect(err).toBe(v15(copy, b.signed.release.sourceTree!, want, commitOf(b)))
    },
    SLOW,
  )

  it(
    'V11, V12, V13, V17: a FIFO, an empty folder, an attribute, a name that Windows cannot hold',
    async () => {
      const b = await bench()
      const fifo = archive(b, 'fifo')
      execFileSync('mkfifo', [join(fifo, 'content', 'pipe')])
      await refused(
        b,
        b.signed,
        1,
        'invalid: content/pipe is a FIFO. A copy of a Git tree holds only files, links and folders.',
        '--source',
        fifo,
      )

      const empty = archive(b, 'empty')
      mkdirSync(join(empty, 'content', 'nothing'))
      await refused(
        b,
        b.signed,
        1,
        'invalid: The folder content/nothing is empty. A copy of a Git tree has no empty folder. Make the copy again ' +
          'with git archive.',
        '--source',
        empty,
      )

      const attributes = archive(b, 'attributes')
      writeFileSync(join(attributes, '.gitattributes'), '*.pal export-ignore\n')
      await refused(
        b,
        b.signed,
        3,
        'cannot verify: .gitattributes sets export-ignore. Git changes the bytes of files under this setting, so a ' +
          'copy cannot show the signed bytes. Check a Git clone with --source instead.',
        '--source',
        attributes,
      )
      const linked = archive(b, 'linked')
      symlinkSync('scape.pal', join(linked, 'content', '.gitattributes'))
      await refused(
        b,
        b.signed,
        3,
        'cannot verify: content/.gitattributes sets attributes through a link. Git changes the bytes',
        '--source',
        linked,
      )

      const windows = archive(b, 'windows')
      writeFileSync(join(windows, 'con.txt'), 'x\n')
      await refused(
        b,
        b.signed,
        3,
        'cannot verify: The path con.txt has a part that Windows cannot hold: one of < > : " | ? *, a dot or space at ' +
          'its end, or a device name such as CON or COM1. Some disks (HFS+, FAT, exFAT) change file names or modes, ' +
          `so the copy in ${windows} cannot show the signed tree. Make the copy on an APFS or ext4 disk, or check a ` +
          'Git clone with --source.',
        '--source',
        windows,
      )
    },
    SLOW,
  )

  it.skipIf(process.getuid?.() === 0)(
    'V14: a file that the command cannot read',
    async () => {
      const b = await bench()
      const locked = archive(b, 'locked')
      chmodSync(join(locked, 'scape.pal'), 0)
      await refused(
        b,
        b.signed,
        3,
        `cannot verify: The command cannot read scape.pal as one stable file: it cannot be opened (EACCES). Check ` +
          `again when no program writes to ${locked}.`,
        '--source',
        locked,
      )
      chmodSync(join(locked, 'scape.pal'), 0o644)
    },
    SLOW,
  )
})
