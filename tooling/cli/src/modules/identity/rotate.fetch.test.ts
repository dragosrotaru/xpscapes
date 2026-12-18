import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEYLOG_NAMESPACE, encodeEntry, type Signed } from '../../deps.ts'
import { stmt } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { jsonText } from '../shared/_services/files.ts'
import { anchorEntry } from './_domain/entry.ts'
import { readKeyFile } from './_domain/keys.ts'
import { identityFiles, loadIdentity } from './_repo/home.ts'
import { logToJson } from './_schemas/keylog.ts'

const NODE = 'https://node.example.org'

let t: TestEnv
let me: Awaited<ReturnType<typeof makeIdentity>>
let served: unknown
let asked: string[]

beforeEach(async () => {
  t = testEnv()
  me = await makeIdentity(t)
  asked = []
  t.env.fetch = async (input) => {
    asked.push(String(input))
    return new Response(JSON.stringify(served), { status: 200, headers: { 'content-type': 'application/json' } })
  }
})
afterEach(() => t.cleanup())

const run = (...argv: string[]) => start(argv, t.env)
const key = (name: string) => join(t.dir, 'keys', name)
const logFile = () => identityFiles(t.env.home).keylog
const serve = (log: readonly Signed[]) => {
  served = { person: me.config.person, head: 'x', log: logToJson(log) }
}

/** A real second entry: a change of the keys with the recovery key `paper`, made with the rotate command. */
async function rotated(): Promise<Signed[]> {
  const before = readFileSync(logFile(), 'utf8')
  const c = t.hardware('c')
  const pq = me.hybrid ? ['--pq', me.hybrid.path] : []
  const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', key('paper') + '.pub']
  expect(await run(...argv, '--keep-nothing', '--offline')).toBe(0)
  t.takeErr()
  t.takeOut()
  const log = (await loadIdentity(t.env.home)).log
  writeFileSync(logFile(), before)
  return log
}

/** A second entry that only anchors one record, signed by the recovery key `paper`. */
async function anchored(id: string): Promise<Signed[]> {
  const head = me.state.entries.at(-1)!
  const paper = readKeyFile(key('paper'))
  const entry = await anchorEntry(head, paper.line, [{ id, slot: 'slot1:' + 'e'.repeat(64) }])
  const bytes = encodeEntry(entry)
  const signature = await t.env.signer.sign(paper, KEYLOG_NAMESPACE, bytes)
  return [...me.log, { bytes, signatures: [signature] }]
}

describe('xpscapes rotate --fetch', () => {
  it('changes nothing when the node holds the same log, and asks only the node for the own log', async () => {
    serve(me.log)
    const before = readFileSync(logFile(), 'utf8')
    expect(await run('rotate', '--fetch', NODE, '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ changed: false, lost: [] })
    expect(readFileSync(logFile(), 'utf8')).toBe(before)
    expect(asked).toEqual([`${NODE}/api/v1/identities/${encodeURIComponent(me.config.person)}`])
  })

  it('takes a copy that continues the local one, with no entry lost', async () => {
    const newer = await rotated()
    serve(newer)
    expect(await run('rotate', '--fetch', NODE, '--json')).toBe(0)
    expect(JSON.parse(t.takeOut())).toMatchObject({ changed: true, entries: 2, lost: [] })
    expect((await loadIdentity(t.env.home)).log).toEqual(newer)
  })

  it('takes a copy that differs, and lists each local entry that is lost with the records that it approved', async () => {
    const theirs = await rotated()
    const record = stmt('X')
    const mine = await anchored(record)
    writeFileSync(logFile(), jsonText(logToJson(mine)))
    const local = await loadIdentity(t.env.home)
    serve(theirs)
    expect(await run('rotate', '--fetch', NODE)).toBe(0)
    const said = t.takeErr()
    expect(said).toContain(`differs from the copy of ${NODE} from entry 1`)
    expect(said).toContain(`Entry 1  ${local.state.head}`)
    expect(said).toContain(`Approves ${record}`)
    expect(t.takeOut()).toContain('Approve again each change of owners that a lost entry approved')
    expect((await loadIdentity(t.env.home)).log).toEqual(theirs)
  })

  it('refuses an older copy, a log of another person and a log that is not valid, and writes nothing', async () => {
    const newer = await rotated()
    writeFileSync(logFile(), jsonText(logToJson(newer)))
    const before = readFileSync(logFile(), 'utf8')
    serve(me.log)
    expect(await run('rotate', '--fetch', NODE)).toBe(1)
    expect(t.takeErr()).toContain('holds an older copy of your key log')
    const other = testEnv()
    try {
      const stranger = await makeIdentity(other)
      serve(stranger.log)
      expect(await run('rotate', '--fetch', NODE)).toBe(1)
      expect(t.takeErr()).toContain('the key log of another person')
    } finally {
      other.cleanup()
    }
    serve([{ ...newer[0]!, signatures: [] }])
    expect(await run('rotate', '--fetch', NODE)).toBe(1)
    expect(t.takeErr()).toContain('is not valid')
    served = { log: 'x' }
    expect(await run('rotate', '--fetch', NODE)).toBe(1)
    expect(t.takeErr()).toContain('The node did not send a key log')
    expect(readFileSync(logFile(), 'utf8')).toBe(before)
  })

  it('goes with no other option', async () => {
    serve(me.log)
    expect(await run('rotate', '--fetch', NODE, '--with', key('paper'))).toBe(2)
    expect(t.takeErr()).toContain('--fetch signs nothing: it does not go with --with.')
    expect(await run('rotate', '--fetch', NODE, '--send')).toBe(2)
    expect(await run('rotate', '--fetch', 'not an address')).toBe(2)
    expect(asked).toEqual([])
  })
})
