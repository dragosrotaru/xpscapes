/**
 * `xpscapes verify --source`, the `Package` lines (the guide docs/tooling/cli.md, 'Check the source with
 * `verify --source`'): after the source matched the signed tree, the command compares the files of the package with
 * the files of the source tree that the tool packs. The comparison never changes the answer or the exit code.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeRecord, pack, packageAgainstSource, unpack, type Release } from '../../deps.ts'
import { world, type Who } from '../owners/testing.ts'
import { hasControl, plain } from '../shared/_domain/plain.ts'
import { proofFromJson } from './_schemas/proof.ts'
import { packageLines } from './verify.ts'

/** Many commands with Git and test keys: the computer is shared. */
const SLOW = 120_000

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  cleanups = []
})

type Signed = { package: string; proof: string; manifest: string; release: Release }
type Bench = { A: Who; root: string; signed: Signed }

const ARCHIVE = 'git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive --end-of-options'
const WARNING =
  'Warning: the package was not made from the source tree as it is. Its signer used --allow-dirty, or the package ' +
  'comes from other files.'

/**
 * One owner and a Scape folder (`scape.pal`, `content/tempo.pal`, `content/band/keys.pal`). `change` runs on the
 * folder after its commit and before `xpscapes sign` with `flags`.
 */
async function bench(change: (root: string, A: Who) => void = () => {}, ...flags: string[]): Promise<Bench> {
  const w = await world(['A'], ['A'], 1)
  cleanups.push(() => w.cleanup())
  const A = w.who('A')
  change(w.root, A)
  const code = await A.run('sign', '--json', ...flags)
  const err = A.err()
  expect(code, err).toBe(0)
  const out = JSON.parse(A.out()) as { package: string; proof: string; manifest: string }
  const release = decodeRecord(proofFromJson(JSON.parse(readFileSync(out.proof, 'utf8'))).bytes) as unknown as Release
  A.touches()
  return { A, root: w.root, signed: { ...out, release } }
}

async function verify(b: Bench, ...more: string[]) {
  const code = await b.A.run('verify', b.signed.package, '--proof', b.signed.proof, ...more)
  return { code, out: b.A.out(), err: b.A.err() }
}

/** A copy of the commit of the release, made with the command of the guide cli.md into a new folder. */
function archive(b: Bench, name = 'copy'): string {
  const into = join(b.A.t.dir, name)
  mkdirSync(into)
  execFileSync('sh', ['-c', `${ARCHIVE} "$1" | tar -x -C "$2"`, 'sh', b.signed.release.commit.id, into], {
    cwd: b.root,
    env: b.A.t.env.vars as NodeJS.ProcessEnv,
  })
  return into
}

/** The lines of an answer from the `Package` line up to the line before `The owners are`. */
const packagePart = (out: string) => {
  const lines = out.split('\n')
  const start = lines.findIndex((line) => line.startsWith('Package'))
  if (start < 0) return []
  const end = lines.findIndex((line, i) => i > start && line.startsWith('The owners are'))
  return lines.slice(start, end)
}

describe('verify --source: the package against the source tree', () => {
  it(
    'gives one line for a release signed from a clean folder, in the Git form and in the copy form',
    async () => {
      const b = await bench()
      const line = 'Package  its 3 files are the files of the source tree that the tool packs, with the same bytes'
      for (const dir of [b.root, archive(b)]) {
        const r = await verify(b, '--source', dir)
        expect(r.code, r.err).toBe(0)
        const lines = r.out.split('\n')
        const at = lines.findIndex((one) => one.startsWith('Source   '))
        // The line comes right after the line of the source, and the word after `Package` is in its column.
        expect(lines[at + 1]).toBe(line)
        expect(packagePart(r.out)).toEqual([line])
        expect(r.out).not.toContain('Warning')
        const json = JSON.parse((await verify(b, '--source', dir, '--json')).out) as {
          source: { package: unknown }
        }
        const none = { paths: [], more: 0 }
        expect(json.source.package).toEqual({
          files: 3,
          same: 3,
          absent: none,
          differs: none,
          link: none,
          omitted: none,
        })
      }
    },
    SLOW,
  )

  it(
    'gives the counts, the lists and the warning for a release signed with --allow-dirty, with exit 0',
    async () => {
      const b = await bench((root, A) => {
        // One changed file, one new packed file, and one tracked packed file moved away.
        writeFileSync(join(root, 'content', 'tempo.pal'), '97\n')
        writeFileSync(join(root, 'content', 'fresh.pal'), 'tempo\n')
        renameSync(join(root, 'content', 'band', 'keys.pal'), join(A.t.dir, 'keys.pal'))
      }, '--allow-dirty')
      const want = [
        'Package  1 of its 3 files are in the source tree with the same bytes',
        '  not in the source tree: content/fresh.pal',
        '  other bytes than in the source tree: content/tempo.pal',
        '  in the source tree and not in the package: content/band/keys.pal',
        WARNING,
      ]
      for (const dir of [b.root, archive(b)]) {
        const r = await verify(b, '--source', dir)
        expect(r.code, r.err).toBe(0)
        expect(r.out).toContain('verified: release 0')
        expect(r.out).toMatch(/^Source {3}tree1:[0-9a-f]{64} matches /m)
        expect(packagePart(r.out)).toEqual(want)
        const j = await verify(b, '--source', dir, '--json')
        expect(j.code, j.err).toBe(0)
        const json = JSON.parse(j.out) as { status: string; source: { matched: boolean; package: unknown } }
        expect(json.status).toBe('verified')
        expect(json.source.matched).toBe(true)
        expect(json.source.package).toEqual({
          files: 3,
          same: 1,
          absent: { paths: ['content/fresh.pal'], more: 0 },
          differs: { paths: ['content/tempo.pal'], more: 0 },
          link: { paths: [], more: 0 },
          omitted: { paths: ['content/band/keys.pal'], more: 0 },
        })
      }
    },
    SLOW,
  )

  it(
    'gives the same answer in the Git form and in the copy form of one release: a link, an executable file, names that are not packed, and lists of more than 20',
    async () => {
      const b = await bench((root, A) => {
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd: root, env: A.t.env.vars as NodeJS.ProcessEnv })
        writeFileSync(join(root, 'content', 'run.pal'), 'run\n')
        chmodSync(join(root, 'content', 'run.pal'), 0o755)
        // An executable file is a file: it counts as the same bytes.
        writeFileSync(join(root, 'content', 'exe.pal'), 'exe\n')
        chmodSync(join(root, 'content', 'exe.pal'), 0o755)
        symlinkSync('tempo.pal', join(root, 'content', 'loop.pal'))
        writeFileSync(join(root, 'content', 'Upper.pal'), 'upper\n')
        writeFileSync(join(root, 'content', 'caf\u00e9.pal'), 'cafe\n')
        const many = Array.from({ length: 23 }, (_, i) => `q${String(i).padStart(2, '0')}.pal`)
        for (const name of many) writeFileSync(join(root, 'content', name), name + '\n')
        git('add', '-A')
        git('commit', '-q', '-m', 'more')
        // The package lacks the 23 files and the link, and holds other bytes in run.pal.
        for (const name of many) rmSync(join(root, 'content', name))
        rmSync(join(root, 'content', 'loop.pal'))
        writeFileSync(join(root, 'content', 'run.pal'), 'walk\n')
      }, '--allow-dirty')
      const answers: { lines: string[]; json: unknown }[] = []
      for (const dir of [b.root, archive(b)]) {
        const r = await verify(b, '--source', dir)
        expect(r.code, r.err).toBe(0)
        const j = await verify(b, '--source', dir, '--json')
        expect(j.code, j.err).toBe(0)
        answers.push({
          lines: packagePart(r.out),
          json: (JSON.parse(j.out) as { source: { package: unknown } }).source.package,
        })
      }
      expect(answers[1]).toEqual(answers[0])
      const omitted = Array.from({ length: 20 }, (_, i) => `content/q${String(i).padStart(2, '0')}.pal`)
      expect(answers[0]!.lines).toEqual([
        'Package  4 of its 5 files are in the source tree with the same bytes',
        '  other bytes than in the source tree: content/run.pal',
        '  a link in the source tree: content/loop.pal',
        `  in the source tree and not in the package: ${omitted.join(', ')} and 3 more`,
        WARNING,
      ])
    },
    SLOW,
  )

  it(
    'prints no Package line when the source check is not asked or is refused',
    async () => {
      const b = await bench()
      for (const json of [[], ['--json']]) {
        const none = await verify(b, ...json)
        expect(none.code, none.err).toBe(0)
        expect(none.out + none.err).not.toContain('Package')
        expect(none.out + none.err).not.toContain('package"')
        const refused = await verify(b, '--source', join(b.A.t.dir, 'no-such-folder'), ...json)
        expect(refused.code).not.toBe(0)
        expect(refused.out + refused.err).not.toContain('Package')
        expect(refused.out + refused.err).not.toContain('package"')
      }
    },
    SLOW,
  )

  it(
    'prints no Package line when the source check fails',
    async () => {
      const b = await bench()
      const copy = archive(b)
      writeFileSync(join(copy, '.DS_Store'), 'x')
      for (const json of [[], ['--json']]) {
        const r = await verify(b, '--source', copy, ...json)
        expect(r.code).toBe(1)
        expect(r.out + r.err).not.toContain('Package')
        expect(r.out + r.err).not.toContain('package')
      }
    },
    SLOW,
  )
})

describe('the Package lines and hostile text', () => {
  it('a path with a control character cannot be in a row: the pack refuses it', async () => {
    const files = new Map([
      ['scape.pal', new TextEncoder().encode('(scape "A")')],
      ['content/a\u001b[2J.pal', new TextEncoder().encode('1')],
    ])
    await expect(pack(files)).rejects.toThrow()
  })

  it('puts a crafted source path with a control character into no list (it is never a packed path)', async () => {
    const { data } = await pack(new Map([['scape.pal', new TextEncoder().encode('(scape "A")')]]))
    const { rows } = await unpack(data)
    const crafted = new TextEncoder().encode('content/a\u001b[2J‮.pal')
    const entry = { path: crafted, mode: '100644', size: 1, sha256: new Uint8Array(32) }
    const link = { ...entry, path: new TextEncoder().encode('content/b\u0007.pal'), mode: '120000' }
    const source = [entry, link, { ...entry, path: new TextEncoder().encode('scape.pal'), size: 0 }]
    const result = packageAgainstSource(rows, source)!
    expect(result.omitted).toEqual({ paths: [], more: 0 })
    expect(result.link).toEqual({ paths: [], more: 0 })
    expect(result.differs).toEqual({ paths: ['scape.pal'], more: 0 })
  })

  it('passes each path through plain(): a control character and a change of direction become ?', () => {
    const hostile = 'content/a\u001b[2J‮.pal'
    const lines = packageLines({
      files: 2,
      same: 0,
      absent: { paths: [hostile], more: 0 },
      differs: { paths: ['scape.pal'], more: 3 },
      link: { paths: [hostile], more: 0 },
      omitted: { paths: [hostile, 'content/b.pal'], more: 0 },
    })
    const shown = plain(hostile)
    expect(shown).toBe('content/a?[2J?.pal')
    expect(lines).toEqual([
      'Package  0 of its 2 files are in the source tree with the same bytes',
      `  not in the source tree: ${shown}`,
      '  other bytes than in the source tree: scape.pal and 3 more',
      `  a link in the source tree: ${shown}`,
      `  in the source tree and not in the package: ${shown}, content/b.pal`,
      WARNING,
    ])
    for (const line of lines) expect(hasControl(line)).toBe(false)
  })
})
