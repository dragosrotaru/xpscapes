/**
 * Guards between plain places and scoped places: a plain project with a root pin in a trust file,
 * a stored checkpoint with a segment on a plain project, and a checkpoint missing required fields
 * each stop cleanly and write nothing.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CHECKPOINT_GRANT, noRoleText } from '../../deps.ts'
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

describe('a trust file with a root pin for a plain project', () => {
  it('refuses verify and owners follow on a non-role project and writes nothing', async () => {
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
      expect(t.takeErr()).toContain(noRoleText(project.project))
      t.takeOut()
    }
    expect(await run(t.dir, 'owners', 'follow', 'stmt1:' + 'a'.repeat(64), '--trust', trust)).not.toBe(0)
    expect(t.takeErr()).toContain(CHECKPOINT_GRANT)
    t.takeOut()
    expect(snapshot(t.env.home, root)).toEqual(before)
    expect(readCheckpoint(t.env.home, project.project, project.branch)).toBeUndefined()
    // The same trust with no root opens.
    writeFileSync(trust, jsonText(plain))
    expect(await run(t.dir, 'verify', s.package, '--proof', s.proof, '--trust', trust)).toBe(0)
  })
})

describe('a stored checkpoint of a scope on a plain project', () => {
  it('stops verify, verify --accept, sign, sign --proof and publish with CHECKPOINT_GRANT, and writes nothing', async () => {
    const s = await signed()
    const project = readProjectFile(root)!
    const file = checkpointFile(t.env.home, project.project, project.branch)
    expect(await run(root, 'verify', s.package, '--proof', s.proof, '--accept')).toBe(0)
    t.takeOut()
    t.takeErr()
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(stored)).toHaveLength(9)
    expect(stored.segment).toBeNull()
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
      expect(err, argv.join(' ')).toContain(CHECKPOINT_GRANT)
      expect(code, argv.join(' ')).toBe(1)
    }
    expect(snapshot(t.env.home, root)).toEqual(before)
    expect(readCheckpoint(t.env.home, project.project, project.branch)?.segment).toBe('stmt1:' + '9'.repeat(64))
  })
})

describe('a stored checkpoint with missing fields', () => {
  it('stops each command that reads it with the exact missing-field refusal, and writes nothing', async () => {
    const s = await signed()
    const project = readProjectFile(root)!
    const file = checkpointFile(t.env.home, project.project, project.branch)
    expect(await run(root, 'verify', s.package, '--proof', s.proof, '--accept')).toBe(0)
    t.takeOut()
    t.takeErr()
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
      expect(err, argv.join(' ')).toContain(
        `The file ${file} has a field that this program does not know, or lacks one.`,
      )
      expect(code, argv.join(' ')).not.toBe(0)
    }
    expect(snapshot(t.env.home, root)).toEqual(before)
  })
})
