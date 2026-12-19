/**
 * A place under a root: this version reads its trust file and its checkpoint by their form only. Each command that
 * would give them to the plain reader stops first with one text and writes nothing.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UNDER_ROOT } from '../../deps.ts'
import { start } from '../../main.ts'
import { makeIdentity, makeScape, testEnv, type TestEnv } from '../../testing.ts'
import { checkpointFile, readCheckpoint, type Identity } from '../identity/_repo/home.ts'
import { readProjectFile } from '../scape/_repo/folder.ts'
import { jsonText } from '../shared/_services/files.ts'
import { trustToJson } from './_schemas/proof.ts'

let t: TestEnv
let me: Identity
let root: string

beforeEach(async () => {
  t = testEnv()
  me = await makeIdentity(t)
  root = makeScape(t, 'night-walk').root
})
afterEach(() => t.cleanup())

type Signed = { release: string; sequence: number; manifest: string; package: string; proof: string }
const run = (cwd: string, ...argv: string[]) => start(argv, { ...t.env, cwd })

/** Each file under the folders, with its time of change and its hash: two equal snapshots mean no write. */
function snapshot(...folders: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const visit = (top: string, dir: string) => {
    if (!existsSync(dir)) return
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) visit(top, path)
      else
        out[top + ':' + relative(top, path)] =
          statSync(path).mtimeMs + ':' + createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  }
  for (const folder of folders) visit(folder, folder)
  return out
}

async function signed(): Promise<Signed> {
  expect(await run(root, 'sign', '--json')).toBe(0)
  t.takeErr()
  return JSON.parse(t.takeOut()) as Signed
}

describe('a trust file under a root', () => {
  it('stops verify and verify --accept first, with one text, and writes nothing', async () => {
    const s = await signed()
    const project = readProjectFile(root)!
    const trust = join(t.dir, 'trust.json')
    const plain = trustToJson({
      project: project.project,
      branch: project.branch,
      policy: project.policy!,
      logs: [me.log],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })
    writeFileSync(
      trust,
      jsonText({ ...plain, root: { project: 'xpscapes', branch: 'root', chain: project.policy!.id } }),
    )
    const before = snapshot(t.env.home, root)
    for (const more of [[], ['--accept'], ['--json']]) {
      expect(await run(t.dir, 'verify', s.package, '--proof', s.proof, '--trust', trust, ...more)).toBe(1)
      expect(t.takeErr()).toContain(UNDER_ROOT)
      t.takeOut()
    }
    expect(await run(t.dir, 'owners', 'follow', 'stmt1:' + 'a'.repeat(64), '--trust', trust)).not.toBe(0)
    expect(t.takeErr()).toContain(UNDER_ROOT)
    t.takeOut()
    expect(snapshot(t.env.home, root)).toEqual(before)
    expect(readCheckpoint(t.env.home, project.project, project.branch)).toBeUndefined()
    // The same trust with no root opens.
    writeFileSync(trust, jsonText(plain))
    expect(await run(t.dir, 'verify', s.package, '--proof', s.proof, '--trust', trust)).toBe(0)
  })
})

describe('a stored checkpoint of a scope', () => {
  it('stops verify, verify --accept, sign, sign --proof and publish first, with one text, and writes nothing', async () => {
    const s = await signed()
    const project = readProjectFile(root)!
    const file = checkpointFile(t.env.home, project.project, project.branch)
    expect(await run(root, 'verify', s.package, '--proof', s.proof, '--accept')).toBe(0)
    t.takeOut()
    t.takeErr()
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(stored)).toHaveLength(9)
    expect(stored.segment).toBeNull()
    // The checkpoint as a scope writes it: the 9 fields with a segment.
    writeFileSync(file, jsonText({ ...stored, segment: 'stmt1:' + '9'.repeat(64) }))
    writeFileSync(join(root, 'content', 'tempo.pal'), '200\n')
    const before = snapshot(t.env.home, root)
    const commands: string[][] = [
      ['verify', s.package, '--proof', s.proof],
      ['verify', s.package, '--proof', s.proof, '--accept'],
      ['verify', '--reset'],
      ['sign', '--allow-dirty'],
      ['sign', '--proof', s.proof, '--package', s.package],
      ['publish', s.package, '--proof', s.proof, '--node', 'http://127.0.0.1:9'],
    ]
    for (const argv of commands) {
      const code = await run(root, ...argv)
      const err = t.takeErr()
      t.takeOut()
      expect(err, argv.join(' ')).toContain(UNDER_ROOT)
      expect(code, argv.join(' ')).toBe(1)
    }
    expect(snapshot(t.env.home, root)).toEqual(before)
    expect(readCheckpoint(t.env.home, project.project, project.branch)?.segment).toBe('stmt1:' + '9'.repeat(64))
  })
})

describe('a stored checkpoint of the form before', () => {
  it('stops each command that reads it, with the exact text, and writes nothing', async () => {
    const s = await signed()
    const project = readProjectFile(root)!
    const file = checkpointFile(t.env.home, project.project, project.branch)
    expect(await run(root, 'verify', s.package, '--proof', s.proof, '--accept')).toBe(0)
    t.takeOut()
    t.takeErr()
    // The 8 fields of a checkpoint made before this change: no key segment.
    const { segment: _segment, ...before8 } = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(before8)).toHaveLength(8)
    writeFileSync(file, jsonText(before8))
    writeFileSync(join(root, 'content', 'tempo.pal'), '200\n')
    const before = snapshot(t.env.home, root)
    const commands: string[][] = [
      ['verify', s.package, '--proof', s.proof],
      ['verify', s.package, '--proof', s.proof, '--accept'],
      ['verify', '--reset'],
      ['sign', '--allow-dirty'],
      ['sign', '--proof', s.proof, '--package', s.package],
      ['publish', s.package, '--proof', s.proof, '--node', 'http://127.0.0.1:9'],
      ['owners', 'status'],
    ]
    for (const argv of commands) {
      const code = await run(root, ...argv)
      const err = t.takeErr()
      t.takeOut()
      expect(err, argv.join(' ')).toContain('cannot be read: The field segment is missing.')
      expect(code, argv.join(' ')).not.toBe(0)
    }
    expect(snapshot(t.env.home, root)).toEqual(before)
  })
})
