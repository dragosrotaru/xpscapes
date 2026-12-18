/**
 * Attacks on `xpscapes verify --source` (the guide docs/tooling/cli.md, 'Check the source with `verify --source`'):
 * the release verifies first, so a wrong proof never
 * reaches Git or the folder; a link to a clone, a linked worktree and a plain copy of a work folder each get the
 * answer of their form; a folder name with control characters never reaches the terminal; nothing is stored.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeRecord, encodeRelease, type Release } from '../../deps.ts'
import { git } from '../../testing.ts'
import { snapshot, world, type Who } from '../owners/testing.ts'
import { jsonText } from '../shared/_services/files.ts'
import { proofFromJson, proofToJson } from './_schemas/proof.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 180_000

const PATH = process.env.PATH
let w: Awaited<ReturnType<typeof world>>
let A: Who
afterEach(() => {
  process.env.PATH = PATH
  w?.cleanup()
  w = undefined as unknown as typeof w
})

type Signed = { package: string; proof: string; release: Release }

/** One owner, a Scape folder and the release that `xpscapes sign` made of it. */
async function signed(): Promise<Signed> {
  w = await world(['A'], ['A'], 1)
  A = w.who('A')
  const code = await A.run('sign', '--json')
  expect(code, A.err()).toBe(0)
  const out = JSON.parse(A.out()) as { package: string; proof: string }
  const release = decodeRecord(proofFromJson(JSON.parse(readFileSync(out.proof, 'utf8'))).bytes) as unknown as Release
  A.touches()
  return { ...out, release }
}

/** A `git` first in PATH that writes a marker when it starts, then runs the real Git. */
function markingGit(): string {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { ...process.env, PATH } }).trim()
  const bin = join(A.t.dir, 'marking-bin')
  const marker = join(A.t.dir, 'git-ran')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ntouch "${marker}"\nexec "${real}" "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  process.env.PATH = bin + delimiter + PATH
  return marker
}

async function verify(s: Signed, proof: string, ...more: string[]) {
  const before = snapshot(A.t.env.home)
  const code = await A.run('verify', s.package, '--proof', proof, ...more)
  const out = A.out()
  const err = A.err()
  return { code, out, err, same: () => expect(snapshot(A.t.env.home)).toEqual(before) }
}

describe('verify --source: the order of the checks', () => {
  it(
    'a proof whose signature does not hold never reaches the source check: Git never starts',
    async () => {
      const s = await signed()
      const proof = proofFromJson(JSON.parse(readFileSync(s.proof, 'utf8')))
      // The same signature over a release that names another source tree.
      const changed = encodeRelease({ ...s.release, sourceTree: 'tree1:' + '7'.repeat(64) })
      const forged = join(A.t.dir, 'forged.proof.json')
      writeFileSync(forged, jsonText(proofToJson({ bytes: changed, signatures: proof.signatures })))
      const marker = markingGit()
      for (const more of [
        ['--source', w.root],
        ['--source', w.root, '--accept'],
        ['--source', w.root, '--json'],
      ]) {
        const r = await verify(s, forged, ...more)
        expect(r.code, r.err).toBe(1)
        expect(r.err + r.out).not.toContain('Source')
        expect(r.err + r.out).not.toContain('source tree')
        expect(existsSync(marker)).toBe(false)
        r.same()
      }
      // The same command with the true proof starts Git and matches.
      const good = await verify(s, s.proof, '--source', w.root)
      expect(good.code, good.err).toBe(0)
      expect(existsSync(marker)).toBe(true)
    },
    SLOW,
  )
})

describe('verify --source: the forms of a folder', () => {
  it(
    'a link to a clone and a linked worktree use the Git form; a plain copy of the work folder is a copy',
    async () => {
      const s = await signed()
      const tree = s.release.sourceTree!
      const id = s.release.commit.id
      const link = join(A.t.dir, 'link-to-clone')
      symlinkSync(w.root, link)
      const viaLink = await verify(s, s.proof, '--source', link)
      expect(viaLink.code, viaLink.err).toBe(0)
      expect(viaLink.out).toContain(`Source   ${tree} matches commit ${id} in ${link}`)

      const wt = join(A.t.dir, 'wt')
      git(A.t, w.root, 'worktree', 'add', '-q', '--detach', wt, id)
      const viaWorktree = await verify(s, s.proof, '--source', wt)
      expect(viaWorktree.code, viaWorktree.err).toBe(0)
      expect(viaWorktree.out).toContain(`Source   ${tree} matches commit ${id} in ${wt}`)

      // A copy of the work folder with no .git: it also holds the files that sign wrote in releases/.
      const plainCopy = join(A.t.dir, 'plain')
      cpSync(w.root, plainCopy, { recursive: true, verbatimSymlinks: true, filter: (from) => !from.endsWith('/.git') })
      const r = await verify(s, s.proof, '--source', plainCopy, '--accept')
      expect(r.code, r.err).toBe(1)
      expect(r.err).toContain(`invalid: The copy in ${plainCopy} gives tree1:`)
      r.same()
    },
    SLOW,
  )

  it(
    'a folder name with control characters is shown through plain() in each answer',
    async () => {
      const s = await signed()
      const odd = join(A.t.dir, 'a\x1b[2Jb\nc')
      mkdirSync(odd)
      writeFileSync(join(odd, 'x.txt'), 'x\n')
      const copy = await verify(s, s.proof, '--source', odd)
      expect(copy.code).toBe(1)
      expect(copy.err).toContain(`The copy in ${join(A.t.dir, 'a?[2Jb?c')} gives`)
      expect(copy.err).not.toContain('\x1b')
      copy.same()
      const missing = await verify(s, s.proof, '--source', odd + '\x07')
      expect(missing.code).toBe(2)
      expect(missing.err).toBe(`There is no folder at ${join(A.t.dir, 'a?[2Jb?c?')}.`)
      // The Git form: a repository with no commit of the release.
      git(A.t, odd, 'init', '-q', '-b', 'main')
      const other = await verify(s, s.proof, '--source', odd)
      expect(other.code).toBe(3)
      expect(other.err).toContain(`cannot verify: The repository in ${join(A.t.dir, 'a?[2Jb?c')} does not have commit`)
      expect(other.err).not.toContain('\x1b')
    },
    SLOW,
  )
})

describe('verify --help', () => {
  it(
    'names each exit code that verify --source gives, 2 included (V2, V3, --source without --proof)',
    async () => {
      const s = await signed()
      expect(await A.run('verify', s.package, '--proof', s.proof, '--source', join(A.t.dir, 'none'))).toBe(2)
      A.err()
      expect(await A.run('verify', '--help')).toBe(0)
      const help = A.out()
      const line = help.split('\n').find((text) => text.startsWith('Exit code'))!
      expect(line).toMatch(/\b2 /)
    },
    SLOW,
  )
})

describe('a repository of the object format sha256', () => {
  it(
    'sign finds it clean and names a sha256 commit; verify --source matches it in both forms',
    async () => {
      w = await world(['A'], ['A'], 1)
      A = w.who('A')
      const root = w.root
      rmSync(join(root, '.git'), { recursive: true })
      git(A.t, root, 'init', '-q', '-b', 'main', '--object-format=sha256')
      git(A.t, root, 'add', '-A')
      git(A.t, root, 'commit', '-q', '-m', 'Start')
      const id = git(A.t, root, 'rev-parse', 'HEAD')
      expect(id).toMatch(/^[0-9a-f]{64}$/)
      expect(await A.run('sign', '--json'), A.err()).toBe(0)
      const out = JSON.parse(A.out()) as {
        package: string
        proof: string
        commit: Release['commit']
        sourceTree: string
      }
      expect(out.commit).toEqual({ algorithm: 'sha256', id })
      const s: Signed = { package: out.package, proof: out.proof, release: {} as Release }
      const viaGit = await verify(s, s.proof, '--source', root)
      expect(viaGit.code, viaGit.err).toBe(0)
      expect(viaGit.out).toContain(`Source   ${out.sourceTree} matches commit ${id} in ${root}`)
      const copy = join(A.t.dir, 'copy')
      mkdirSync(copy)
      execFileSync(
        'sh',
        [
          '-c',
          'git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive --end-of-options "$1" | tar -x -C "$2"',
          'sh',
          id,
          copy,
        ],
        { cwd: root, env: A.t.env.vars as NodeJS.ProcessEnv },
      )
      const viaCopy = await verify(s, s.proof, '--source', copy)
      expect(viaCopy.code, viaCopy.err).toBe(0)
      expect(viaCopy.out).toContain(`Source   ${out.sourceTree} matches the copy in ${copy}`)
      // A sha1 clone of the same files gives V5.
      const sha1 = join(A.t.dir, 'sha1')
      mkdirSync(sha1)
      git(A.t, sha1, 'init', '-q', '-b', 'main')
      const other = await verify(s, s.proof, '--source', sha1)
      expect(other.code).toBe(3)
      expect(other.err).toContain('The release names a sha256 commit, and the repository in')
    },
    SLOW,
  )
})
