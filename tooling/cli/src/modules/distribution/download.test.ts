import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cliArtifact } from '../../deps.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { VERSION } from '../../version.ts'
import { sha256Hex, text } from '../shared/_domain/bytes.ts'
import { foreignImports, scanImports } from './_domain/imports.ts'
import { NODE, isPlayerFile } from './_domain/layout.ts'
import { untarGzip, type TarEntry } from './_services/tar.ts'

const CLI = join(import.meta.dirname, '..', '..', '..')
const BUILD = join(CLI, 'build.ts')
const REPO = join(CLI, '..', '..', '..')
const FILE = `xpscapes-cli-${VERSION}.tgz`
const SLOW = 120_000

type Run = { code: number; stdout: string; stderr: string }

function node(args: string[], cwd: string, vars: NodeJS.ProcessEnv = process.env): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { cwd, env: vars, encoding: 'utf8', maxBuffer: 16 << 20 },
      (error, stdout, stderr) =>
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr }),
    )
  })
}

let t: TestEnv
let out: string
let first: Run
let entries: TarEntry[]
beforeAll(async () => {
  t = testEnv()
  out = join(t.dir, 'out')
  first = await node([BUILD, '--out', relative(REPO, out)], REPO)
  if (first.code === 0) entries = untarGzip(readFileSync(join(out, FILE)))
}, SLOW)
afterAll(() => t.cleanup())

const entry = (path: string) => entries.find((item) => item.path === path)

describe('node tooling/cli/build.ts', () => {
  it('writes exactly three files whose digest and description agree with the bytes', () => {
    expect(first.stderr).toBe('')
    expect(first.code).toBe(0)
    expect(readdirSync(out).toSorted()).toEqual([FILE, FILE + '.sha256', 'xpscapes-cli.json'])
    const archive = readFileSync(join(out, FILE))
    const sha256 = sha256Hex(archive)
    expect(readFileSync(join(out, FILE + '.sha256'), 'utf8')).toBe(`${sha256}  ${FILE}\n`)
    expect(readFileSync(join(out, 'xpscapes-cli.json'), 'utf8')).toBe(
      JSON.stringify(
        {
          name: 'xpscapes-cli',
          version: VERSION,
          file: FILE,
          sha256,
          bytes: archive.byteLength,
          node: NODE,
          install: `npm install -g ./${FILE}`,
        },
        null,
        2,
      ) + '\n',
    )
    expect(first.stdout).toContain(join(out, FILE))
    expect(first.stdout).toContain(sha256)
  })

  it('describes its archive as the artifact entry of a software release: cliArtifact of the index (S6)', () => {
    // The index that the command wrote and the entry of a signed software release must never differ.
    const index = JSON.parse(readFileSync(join(out, 'xpscapes-cli.json'), 'utf8')) as Parameters<typeof cliArtifact>[0]
    const artifact = cliArtifact(index)
    const archive = readFileSync(join(out, artifact.filename))
    expect(artifact).toEqual({
      id: 'cli',
      platform: 'node',
      filename: FILE,
      sha256: 'sha256:' + sha256Hex(archive),
      bytes: archive.byteLength,
    })
  })

  it(
    'gives the same digest again and replaces the older set',
    async () => {
      const before = readFileSync(join(out, FILE + '.sha256'), 'utf8')
      const again = await node([BUILD, '--out', out], t.dir)
      expect(again.code).toBe(0)
      expect(readFileSync(join(out, FILE + '.sha256'), 'utf8')).toBe(before)
      expect(readdirSync(out)).toHaveLength(3)
    },
    SLOW,
  )

  it('packs package.json, one program with one shebang line and mode 755, the player and the README', () => {
    expect(JSON.parse(text(entry('package/package.json')!.data))).toEqual({
      name: 'xpscapes-cli',
      version: VERSION,
      description: 'Make, sign and publish XP Scapes.',
      type: 'module',
      bin: { xpscapes: 'bin/xpscapes.mjs' },
      engines: { node: NODE },
    })
    const program = entry('package/bin/xpscapes.mjs')!
    expect(program.mode).toBe(0o755)
    const code = text(program.data)
    expect(code.startsWith('#!/usr/bin/env node\n')).toBe(true)
    expect(code.split('#!/usr/bin/env node')).toHaveLength(2)
    expect(entry('package/player/index.html')).toBeDefined()
    const player = entries.filter((item) => item.path.startsWith('package/player/'))
    expect(player.every((item) => isPlayerFile(item.path.slice('package/player/'.length)))).toBe(true)
    expect(entry('package/README.md')!.data).toEqual(new Uint8Array(readFileSync(join(CLI, 'README.md'))))
    expect(entries.every((item) => item.path.startsWith('package/'))).toBe(true)
  })

  it('holds a program with no computed import, no require and no CommonJS loader', () => {
    const code = text(entry('package/bin/xpscapes.mjs')!.data)
    const scan = scanImports(code)
    expect(foreignImports(scan)).toEqual([])
    expect(scan.computed).toEqual([])
    expect(scan.loaders).toEqual([])
    expect(code).not.toMatch(/\brequire\s*\(/)
  })

  it('is a gzip file with stored blocks and a fixed header', () => {
    const archive = readFileSync(join(out, FILE))
    expect([...archive.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255])
    // The first block is stored (BTYPE 00) and holds 65535 bytes.
    expect([...archive.subarray(10, 15)]).toEqual([0, 0xff, 0xff, 0, 0])
  })

  it(
    'runs from the unpacked archive outside the repository',
    async () => {
      const root = join(t.dir, 'unpacked')
      for (const item of entries) {
        const path = join(root, item.path)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, item.data)
        chmodSync(path, item.mode)
      }
      const home = join(t.dir, 'person')
      mkdirSync(home)
      const vars = { PATH: process.env.PATH, HOME: home, XPSCAPES_HOME: join(home, '.xpscapes') }
      const program = join(root, 'package', 'bin', 'xpscapes.mjs')

      const version = await node([program, '--version'], t.dir, vars)
      expect(version.code).toBe(0)
      expect(version.stdout.trim()).toBe(VERSION)

      const doctor = await node([program, 'doctor', '--json'], t.dir, vars)
      if (doctor.stderr.includes('not built yet')) expect(doctor.code).toBe(1)
      else expect(JSON.parse(doctor.stdout)).toBeTypeOf('object')

      // A small Scape: the bundle must carry the shared code and the stock operations to pack it.
      const scape = join(t.dir, 'night')
      mkdirSync(join(scape, 'content'), { recursive: true })
      writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
      writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
      writeFileSync(join(scape, 'content', 'picture.pal'), '(rings :count 3)\n')
      const pack = await node([program, 'pack'], scape, vars)
      expect(pack.stderr).not.toContain('stopped on a fault')
      expect(pack.stderr).not.toContain('Check picture')
      expect(pack.code).toBe(0)
      expect(pack.stdout).toMatch(/Manifest sha256:[0-9a-f]{64}/)
    },
    SLOW,
  )

  it(
    'writes nothing and prints one line when it fails',
    async () => {
      const blocked = join(t.dir, 'plain-file')
      writeFileSync(blocked, 'plain')
      const failed = await node([BUILD, '--out', join(blocked, 'out')], t.dir)
      expect(failed.code).toBe(1)
      expect(failed.stdout).toBe('')
      expect(failed.stderr.trimEnd().split('\n')).toHaveLength(1)
      expect(failed.stderr).toContain('is not a folder')
      expect(readFileSync(blocked, 'utf8')).toBe('plain')
      expect(existsSync(join(blocked, 'out'))).toBe(false)
    },
    SLOW,
  )
})
