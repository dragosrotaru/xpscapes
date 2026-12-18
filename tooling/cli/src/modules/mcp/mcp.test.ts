import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openLive, type EditRecord } from '../../deps.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { VERSION } from '../../version.ts'
import { startDev } from '../dev/_services/server.ts'
import type { Env } from '../shared/_domain/env.ts'
import { serve } from './mcp.ts'

const BIN = join(import.meta.dirname, '..', '..', 'bin.ts')
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
}
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude Code', version: '2.0' } }

type Reply = { id: number | string | null; result?: Record<string, unknown>; error?: { code: number; message: string } }
type Result<T> = { isError: boolean; value: T; text: string }

let t: TestEnv
let env: Env
let scape: string

beforeEach(() => {
  t = testEnv()
  scape = join(t.dir, 'night')
  mkdirSync(join(scape, 'content', 'band'), { recursive: true })
  writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
  writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
  writeFileSync(join(scape, 'content', 'band', 'keys.pal'), '  tempo\n')
  writeFileSync(join(scape, 'content', 'sky.png'), 'png')
  env = { ...t.env, cwd: scape }
})
afterEach(() => t.cleanup())

/** A client of `serve` on two memory streams. */
function connect(argv: string[] = [], context: Env = env) {
  const input = new PassThrough()
  const output = new PassThrough()
  const done = serve(argv, context, { input, output })
  const waiting = new Map<unknown, (reply: Reply) => void>()
  const lines: string[] = []
  let rest = ''
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    rest += chunk
    for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
      const line = rest.slice(0, at)
      rest = rest.slice(at + 1)
      lines.push(line)
      const reply = JSON.parse(line) as Reply
      waiting.get(reply.id)?.(reply)
      waiting.delete(reply.id)
    }
  })
  let next = 1
  const request = (method: string, params?: unknown) =>
    new Promise<Reply>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  return {
    lines,
    request,
    send: (line: string) => input.write(line + '\n'),
    /** A tool call in the 2026-07-28 mode. */
    async call<T = Record<string, unknown>>(
      name: string,
      args: Record<string, unknown> = {},
      meta: unknown = META,
    ): Promise<Result<T>> {
      const reply = await request('tools/call', { _meta: meta, name, arguments: args })
      if (!reply.result) throw Error('no result: ' + JSON.stringify(reply))
      const { content, isError } = reply.result as { content: { text: string }[]; isError: boolean }
      const text = content[0]!.text
      return { isError, text, value: (isError ? undefined : JSON.parse(text)) as T }
    },
    async close() {
      input.end()
      return done
    },
  }
}

function history(): EditRecord[] {
  return openLive({ live: join(scape, '.scape-live'), content: join(scape, 'content') }).records()
}

describe('xpscapes mcp tools', () => {
  it('reads the whole Scape', async () => {
    writeFileSync(join(scape, 'content', 'broken.pal'), '(')
    const c = connect()
    const read = await c.call('scape_read')
    expect(read.value).toEqual({
      title: 'Night Walk',
      language: 2,
      entries: { 'band/keys': 'tempo', broken: '(', tempo: '96' },
      media: ['sky'],
      session: {},
      faults: { broken: 'A parenthesis is not closed.' },
    })
    expect(await c.call('scape_entry_read', { name: 'band/keys' })).toMatchObject({
      value: { name: 'band/keys', text: 'tempo' },
    })
    expect(await c.call('scape_entry_read', { name: 'nope' })).toMatchObject({
      isError: true,
      text: 'The Scape has no entry nope.',
    })
    expect(await c.close()).toBe(0)
    // A read writes nothing.
    expect(existsSync(join(scape, '.scape-live'))).toBe(false)
    expect(t.takeErr()).toContain('Serving the tools of Night Walk')
  })

  it('writes, edits and deletes entries, and each edit goes into the history', async () => {
    const c = connect()
    expect((await c.call('scape_entry_write', { name: 'scene/moon', text: '  (circle 1)  ' })).value).toEqual({
      name: 'scene/moon',
      status: 'written',
      fault: null,
    })
    expect(readFileSync(join(scape, 'content', 'scene', 'moon.pal'), 'utf8')).toBe('(circle 1)\n')
    expect((await c.call('scape_entry_write', { name: 'tempo', text: '(' })).value).toEqual({
      name: 'tempo',
      status: 'written',
      fault: 'A parenthesis is not closed.',
    })
    expect(
      (await c.call('scape_entry_edit', { name: 'band/keys', before: 'tempo\n', after: '(+ tempo 1)' })).value,
    ).toEqual({ name: 'band/keys', status: 'written', fault: null })
    // PATCH keeps the white space around the text.
    expect(readFileSync(join(scape, 'content', 'band', 'keys.pal'), 'utf8')).toBe('  (+ tempo 1)\n')
    expect((await c.call('scape_entry_delete', { name: 'scene/moon' })).value).toEqual({
      name: 'scene/moon',
      removed: true,
    })
    expect((await c.call('scape_entry_delete', { name: 'scene/moon' })).value).toEqual({
      name: 'scene/moon',
      removed: false,
    })
    await c.close()

    const records = history()
    expect(records.map((r) => [r.n, r.name, r.via, r.by, r.text ?? null])).toEqual([
      [1, 'scene/moon', 'tool', null, '(circle 1)'],
      [2, 'tempo', 'tool', null, '('],
      [3, 'band/keys', 'tool', null, '(+ tempo 1)'],
      [4, 'scene/moon', 'tool', null, null],
    ])
    expect(records[1]!.base).toBe('96')
  })

  it('refuses a conflict with the text now, and a retry with that text works', async () => {
    const c = connect()
    const conflict = await c.call('scape_entry_edit', { name: 'tempo', before: '90', after: '100' })
    expect(conflict).toEqual({
      isError: true,
      value: undefined,
      text: 'The entry tempo changed, so nothing was changed; its text now is "96"',
    })
    const expected = await c.call('scape_entry_edit', {
      name: 'tempo',
      before: '96',
      after: '100',
      expected: { 'band/keys': 'other' },
    })
    expect(expected.text).toBe('An entry of expected does not have that text now. Nothing was changed.')
    const missing = await c.call('scape_entry_edit', { name: 'gone', before: 'x', after: 'y' })
    expect(missing.text).toBe('The entry gone has no file now. Nothing was changed.')
    const retry = await c.call('scape_entry_edit', {
      name: 'tempo',
      before: '96',
      after: '100',
      expected: { 'band/keys': 'tempo' },
    })
    expect(retry.isError).toBe(false)
    expect(readFileSync(join(scape, 'content', 'tempo.pal'), 'utf8')).toBe('100\n')
    await c.close()
    expect(history()).toHaveLength(1)
  })

  it('refuses create over an entry and a name that a media file uses', async () => {
    const c = connect()
    expect(await c.call('scape_entry_write', { name: 'tempo', text: '1', create: true })).toMatchObject({
      isError: true,
      text: 'The entry tempo exists already. Use scape_entry_edit, or write without create.',
    })
    expect(await c.call('scape_entry_write', { name: 'sky', text: '1' })).toMatchObject({
      isError: true,
      text: 'A media file uses the name sky. Choose another name.',
    })
    expect(readFileSync(join(scape, 'content', 'tempo.pal'), 'utf8')).toBe('96\n')
    expect(existsSync(join(scape, 'content', 'sky.pal'))).toBe(false)
    await c.close()
    expect(history()).toEqual([])
  })

  it('refuses each bad argument as a tool result and writes nothing', async () => {
    const c = connect()
    for (const [name, args] of [
      ['scape_entry_write', { name: 'Tempo', text: '1' }],
      ['scape_entry_write', { name: 'tempo', text: ' ' }],
      ['scape_entry_write', { name: 'tempo', text: '1', extra: true }],
      ['scape_entry_edit', { name: 'tempo', before: 1, after: '2' }],
      ['scape_session_set', { name: 'mood', value: 'x' }],
      ['scape_history', { limit: 0 }],
      ['scape_history_text', { hash: 'abc' }],
      ['scape_undo', { record: -1 }],
      ['scape_read', { all: true }],
    ] as const) {
      const result = await c.call(name, args)
      expect(result.isError, name).toBe(true)
      // One sentence on one line.
      expect(result.text).toMatch(/^[^\n]+\.$/)
    }
    await c.close()
    expect(existsSync(join(scape, '.scape-live'))).toBe(false)
  })

  it('sets and clears a session word in a file', async () => {
    const c = connect()
    expect((await c.call('scape_session_set', { name: 'scene', value: 'tempo' })).value).toEqual({
      name: 'scene',
      value: 'tempo',
      changed: true,
    })
    expect(readFileSync(join(scape, '.scape-live', 'session', 'scene.pal'), 'utf8')).toBe('tempo\n')
    expect(readFileSync(join(scape, '.scape-live', '.gitignore'), 'utf8')).toBe('*\n')
    expect(
      (await c.call<{ changed: boolean }>('scape_session_set', { name: 'scene', value: 'tempo' })).value.changed,
    ).toBe(false)
    expect((await c.call<{ session: unknown }>('scape_read')).value.session).toEqual({ scene: 'tempo' })
    expect((await c.call('scape_session_set', { name: 'scene', value: null })).value).toEqual({
      name: 'scene',
      value: null,
      changed: true,
    })
    expect(existsSync(join(scape, '.scape-live', 'session', 'scene.pal'))).toBe(false)
    await c.close()
    // The session words are not in the history.
    expect(history()).toEqual([])
  })

  it('lists the history, reads a text and undoes a record', async () => {
    const c = connect()
    await c.call('scape_entry_write', { name: 'tempo', text: '100' })
    await c.call('scape_entry_write', { name: 'tempo', text: '110' })
    const listed = await c.call<{ more: boolean; records: EditRecord[] }>('scape_history', { limit: 1 })
    expect(listed.value.more).toBe(true)
    expect(listed.value.records).toHaveLength(1)
    const last = listed.value.records[0]!
    expect(last).toMatchObject({ n: 2, kind: 'entry', name: 'tempo', via: 'tool', time: '2027-01-02T03:04:05.000Z' })
    expect(last).not.toHaveProperty('text')
    expect((await c.call('scape_history', { before: 2 })).value).toMatchObject({ more: false, records: [{ n: 1 }] })

    expect((await c.call('scape_history_text', { hash: last.after })).value).toEqual({ hash: last.after, text: '110' })
    expect(await c.call('scape_history_text', { hash: 'sha256:' + '0'.repeat(64) })).toMatchObject({
      isError: true,
      text: 'The history of this Scape holds no text with that hash.',
    })

    // Record 1 is not the text now: its undo would lose record 2.
    expect(await c.call('scape_undo', { record: 1 })).toMatchObject({
      isError: true,
      text: expect.stringMatching(/later change/),
    })
    const undo = await c.call<{ record: EditRecord }>('scape_undo', { record: 2 })
    expect(undo.value).toMatchObject({ status: 'done', text: '100', record: { n: 3, undoes: 2, via: 'tool' } })
    expect(undo.value.record).not.toHaveProperty('text')
    expect(readFileSync(join(scape, 'content', 'tempo.pal'), 'utf8')).toBe('100\n')
    // An undo of an undo is a redo.
    expect((await c.call('scape_undo', { record: 3 })).value).toMatchObject({ status: 'done', text: '110' })
    expect(await c.call('scape_undo', { record: 99 })).toMatchObject({
      isError: true,
      text: 'The history has no record 99.',
    })

    openLive({ live: join(scape, '.scape-live'), content: join(scape, 'content') }).observeMedia('sky', 3)
    expect(await c.call('scape_undo', { record: 5 })).toMatchObject({
      isError: true,
      text: 'Record 5 is not an edit of an entry, so it cannot be taken back.',
    })
    // An undo of the first write takes the file back to no file.
    await c.call('scape_entry_write', { name: 'scene/new', text: 'x' })
    expect((await c.call('scape_undo', { record: 6 })).value).toMatchObject({ status: 'done', text: null })
    expect(existsSync(join(scape, 'content', 'scene', 'new.pal'))).toBe(false)
    await c.close()
  })

  it('works beside the player: both write through the store and its lock', async () => {
    const player = openLive({ live: join(scape, '.scape-live'), content: join(scape, 'content') })
    const c = connect(['--label', 'claude'])
    for (let round = 0; round < 20; round++) {
      await c.call('scape_entry_write', { name: 'tempo', text: String(100 + round) })
      player.writeEntry('tempo', String(200 + round), { via: 'live', by: 'player' })
      // A person edits the file in a text editor: the store notes it before the next write.
      if (round % 5 === 0) writeFileSync(join(scape, 'content', 'tempo.pal'), `${300 + round}\n`)
    }
    const edit = await c.call('scape_entry_edit', { name: 'tempo', before: '219', after: '400' })
    expect(edit.isError).toBe(false)
    await c.close()
    const records = history().filter((r) => r.name === 'tempo')
    expect(records.map((r) => r.n)).toEqual(records.map((_, at) => at + 1))
    // Each record starts where the one before it ended.
    for (let at = 1; at < records.length; at++) expect(records[at]!.before).toBe(records[at - 1]!.after)
    expect(records.at(-1)).toMatchObject({ via: 'tool', by: 'claude', text: '400' })
    expect(records.filter((r) => r.by === 'player')).toHaveLength(20)
    expect(records.filter((r) => r.via === 'file')).toHaveLength(4)
  })

  it('refuses a write when the live folder is a link', async () => {
    mkdirSync(join(t.dir, 'elsewhere'))
    symlinkSync(join(t.dir, 'elsewhere'), join(scape, '.scape-live'))
    const c = connect()
    expect(await c.call('scape_entry_write', { name: 'tempo', text: '1' })).toMatchObject({
      isError: true,
      text: '.scape-live in this Scape is not a plain folder, so no edit can be recorded. Check it.',
    })
    expect((await c.call('scape_history')).value).toEqual({ records: [], more: false })
    await c.close()
    expect(readFileSync(join(scape, 'content', 'tempo.pal'), 'utf8')).toBe('96\n')
  })

  it('refuses to write over or remove a file that the history cannot keep', async () => {
    const bytes = Buffer.from([0x39, 0xff, 0x0a])
    writeFileSync(join(scape, 'content', 'tempo.pal'), bytes)
    const c = connect()
    const sentence =
      'The file of tempo is not UTF-8 text or is too long, so the history cannot keep it. ' +
      'Nothing was changed. Change or remove the file itself.'
    expect(await c.call('scape_entry_write', { name: 'tempo', text: '1' })).toMatchObject({
      isError: true,
      text: sentence,
    })
    expect(await c.call('scape_entry_delete', { name: 'tempo' })).toMatchObject({ isError: true, text: sentence })
    await c.close()
    expect(readFileSync(join(scape, 'content', 'tempo.pal')).equals(bytes)).toBe(true)
    expect(history()).toEqual([])
  })

  it('refuses a write while another process holds the lock', async () => {
    mkdirSync(join(scape, '.scape-live', 'lock'), { recursive: true })
    writeFileSync(join(scape, '.scape-live', 'lock', 'owner'), String(process.pid))
    const c = connect()
    expect(await c.call('scape_entry_write', { name: 'tempo', text: '1' })).toMatchObject({
      isError: true,
      text: 'Another program is writing to this Scape now. Try again in a moment.',
    })
    await c.close()
  }, 15_000)
})

describe('the label of the edits', () => {
  it('takes the name of the client from the handshake', async () => {
    const c = connect()
    expect((await c.request('initialize', INIT)).result).toMatchObject({
      serverInfo: { name: 'xpscapes', version: VERSION },
      instructions: expect.stringContaining('cannot approve a release'),
    })
    c.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    const reply = await c.request('tools/call', { name: 'scape_entry_write', arguments: { name: 'tempo', text: '1' } })
    expect(reply.result).toMatchObject({ isError: false })
    await c.close()
    expect(history()[0]).toMatchObject({ via: 'tool', by: 'Claude Code' })
  })

  it('takes --label before the name of the client', async () => {
    const c = connect(['--label', 'claude'])
    await c.request('initialize', INIT)
    c.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    await c.request('tools/call', { name: 'scape_entry_write', arguments: { name: 'tempo', text: '1' } })
    await c.close()
    expect(history()[0]).toMatchObject({ by: 'claude' })
  })

  it('gives no label for a client name that is not a label, and none in the newer mode', async () => {
    const c = connect()
    await c.request('initialize', { ...INIT, clientInfo: { name: '\u001b[2Jevil', version: '1' } })
    c.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    await c.request('tools/call', { name: 'scape_entry_write', arguments: { name: 'tempo', text: '1' } })
    await c.close()
    const d = connect()
    await d.call('scape_entry_write', { name: 'tempo', text: '2' })
    await d.close()
    expect(history().map((r) => r.by)).toEqual([null, null])
  })

  it('refuses a bad --label as a wrong use', async () => {
    for (const label of ['', ' x', 'a\u001bb', 'x'.repeat(65), 'é']) {
      expect(await start(['mcp', '--label', label], env)).toBe(2)
      expect(t.takeErr()).toContain('Give --label as 1 to 64 letters')
    }
    expect(await start(['mcp', '--json'], env)).toBe(2)
    t.takeErr()
    expect(await start(['mcp', 'a', 'b'], env)).toBe(2)
  })
})

describe('xpscapes mcp', () => {
  it('prints its usage and is in the list of commands', async () => {
    expect(await start(['mcp', '--help'], env)).toBe(0)
    expect(t.takeOut()).toContain('xpscapes mcp [folder] [--label <text>]')
    expect(await start(['--help'], env)).toBe(0)
    expect(t.takeOut()).toMatch(/\n {2}mcp +Let an AI tool read and change the Scape/)
  })

  it('refuses a folder that is not a Scape', async () => {
    expect(await start(['mcp', t.dir], { ...env, cwd: t.dir })).toBe(1)
    expect(t.takeErr()).toContain('No Scape here.')
  })

  it('answers a line that is too long and goes on', async () => {
    const c = connect()
    c.send('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"' + 'x'.repeat(1024 * 1024) + '"}}')
    c.send('not json')
    expect((await c.request('ping')).result).toEqual({})
    await c.close()
    expect(c.lines.map((line) => JSON.parse(line))).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Message exceeds 1 MiB' } },
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { jsonrpc: '2.0', id: 1, result: {} },
    ])
  })

  it('serves a real client over stdio in a child process', async () => {
    const home = join(t.dir, 'person')
    mkdirSync(home)
    const child = spawn(process.execPath, [BIN, 'mcp', scape, '--label', 'claude'], {
      cwd: t.dir,
      env: { PATH: process.env.PATH, HOME: home, XPSCAPES_HOME: join(home, '.xpscapes') },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'scape_entry_write', arguments: { name: 'tempo', text: '120' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'scape_entry_read', arguments: { name: 'tempo' } },
      },
      { jsonrpc: '2.0', id: 5, method: 'server/discover', params: { _meta: META } },
    ]
    // Two messages in one chunk, and one message in two chunks.
    const text = messages.map((message) => JSON.stringify(message) + '\n').join('')
    child.stdin.write(text.slice(0, 50))
    child.stdin.end(text.slice(50))
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
    expect(code).toBe(0)
    const replies = stdout
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Reply)
    expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3, 4, 5])
    expect(replies[0]!.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'xpscapes' } })
    expect((replies[1]!.result!.tools as { name: string }[]).map((tool) => tool.name)).toContain('scape_undo')
    expect(replies[2]!.result).toMatchObject({ isError: false })
    expect(replies[3]!.result).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ name: 'tempo', text: '120' }) }],
      isError: false,
    })
    expect(replies[4]!.result).toMatchObject({ resultType: 'complete', supportedVersions: expect.any(Array) })
    expect(stderr).toContain('Serving the tools of Night Walk')
    expect(history()).toMatchObject([{ n: 1, name: 'tempo', via: 'tool', by: 'claude', text: '120' }])
    // It reads nothing in the private home folder and makes nothing there.
    expect(existsSync(join(home, '.xpscapes'))).toBe(false)
  }, 30_000)
})

/** Runs the CLI in a child process with these input lines, then ends its input. */
function runChild(argv: string[], input: string, vars: Record<string, string> = {}) {
  const running = spawn(process.execPath, [BIN, ...argv], {
    cwd: t.dir,
    env: { PATH: process.env.PATH, HOME: join(t.dir, 'no-such-home'), ...vars },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const out: Buffer[] = []
  let stderr = ''
  running.stdout.on('data', (chunk: Buffer) => out.push(chunk))
  running.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  const done = new Promise<{ code: number | null; replies: Reply[]; stderr: string }>((resolve) =>
    running.on('close', (code) => {
      const text = Buffer.concat(out).toString('utf8')
      const replies = text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Reply)
      resolve({ code, replies, stderr })
    }),
  )
  return {
    process: running,
    input: (text: string) => running.stdin.write(text),
    end: () => running.stdin.end(),
    done,
    first: input,
  }
}

const toolLine = (id: number, name: string, args: Record<string, unknown>) =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { _meta: META, name, arguments: args } }) + '\n'
const sha = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex')

describe('attacks', () => {
  it('keeps a hostile client name out of the history', async () => {
    const names = ['a\nb', 'x'.repeat(65), '\u0000x', ' lead', 'a b', 'tab\there', '\u001b]0;t\u0007']
    for (const name of names) {
      const c = connect()
      await c.request('initialize', { ...INIT, clientInfo: { name, version: '1' } })
      c.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
      const reply = await c.request('tools/call', {
        name: 'scape_entry_write',
        arguments: { name: 'tempo', text: String(names.indexOf(name)) },
      })
      expect(reply.result).toMatchObject({ isError: false })
      await c.close()
    }
    // A label of 64 characters is still a label.
    const c = connect()
    await c.request('initialize', { ...INIT, clientInfo: { name: 'y'.repeat(64), version: '1' } })
    c.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    await c.request('tools/call', { name: 'scape_entry_write', arguments: { name: 'tempo', text: 'last' } })
    await c.close()
    expect(history().map((r) => r.by)).toEqual([...names.map(() => null), 'y'.repeat(64)])
    const raw = readFileSync(join(scape, '.scape-live', 'history.ndjson'), 'utf8')
    for (const name of names) expect(raw).not.toContain(JSON.stringify(name).slice(1, -1))
    expect(raw).not.toContain('x'.repeat(65))
  })

  it('takes 100 tool edits and 100 HTTP edits at once and keeps each chain complete', async () => {
    const player = join(t.dir, 'pages')
    mkdirSync(player)
    const dev = await startDev({ root: scape, player, host: '127.0.0.1', port: 0 })
    const names = ['tempo', 'band/keys']
    try {
      // The tools in a real second process, so the lock is shared between two processes.
      let input = ''
      const toolTexts = new Map<number, { name: string; text: string; edit: boolean }>()
      for (let i = 0; i < 100; i++) {
        const name = names[i % 2]!
        const text = `(tool ${i})`
        const edit = i % 4 >= 2
        toolTexts.set(i + 1, { name, text, edit })
        input += edit
          ? toolLine(i + 1, 'scape_entry_edit', { name, before: `(tool ${i - 4})`, after: text })
          : toolLine(i + 1, 'scape_entry_write', { name, text })
      }
      const tools = runChild(['mcp', scape, '--label', 'claude'], input)
      tools.input(input)
      tools.end()
      const http = Array.from({ length: 100 }, async (_, i) => {
        const name = names[i % 2]!
        const text = `(http ${i})`
        const edit = i % 4 >= 2
        const response = await fetch(`${dev.url}live/entry/${name}?by=player`, {
          method: edit ? 'PATCH' : 'PUT',
          body: edit ? JSON.stringify({ before: `(http ${i - 4})`, after: text, expected: {} }) : text,
        })
        return { name, text, edit, status: response.status, body: await response.text() }
      })
      const [result, answers] = await Promise.all([tools.done, Promise.all(http)])
      expect(result.code).toBe(0)
      expect(result.replies).toHaveLength(100)
      const records = history()
      const missing: string[] = []
      for (const reply of result.replies) {
        const sent = toolTexts.get(reply.id as number)!
        const r = reply.result as { isError: boolean; content: { text: string }[] }
        if (r.isError) {
          // Only an edit can meet a conflict, and the refusal says so.
          expect(sent.edit, r.content[0]!.text).toBe(true)
          expect(r.content[0]!.text).toMatch(/changed, so nothing was changed|has no file now/)
        } else if (!records.some((x) => x.name === sent.name && x.text === sent.text && x.by === 'claude'))
          missing.push(sent.text)
      }
      for (const answer of answers) {
        if (answer.status === 409) expect(answer.edit).toBe(true)
        else {
          expect(answer.status, answer.body).toBe(204)
          if (!records.some((x) => x.name === answer.name && x.text === answer.text && x.by === 'player'))
            missing.push(answer.text)
        }
      }
      expect(missing).toEqual([])
      // The watcher of the player can record a text that it read before a write of the tool process: the store
      // takes the text of observeEntry as it is. So the test lets the watcher settle and ends with one tool write
      // for each entry, and then checks that the last record equals the disk.
      await new Promise((resolve) => setTimeout(resolve, 300))
      const c = connect(['--label', 'claude'])
      for (const name of names) expect((await c.call('scape_entry_write', { name, text: '(end)' })).isError).toBe(false)
      await c.close()
      await new Promise((resolve) => setTimeout(resolve, 300))
      const all = history()
      expect(all.map((r) => r.n)).toEqual(all.map((_, at) => at + 1))
      for (const name of names) {
        const chain = all.filter((r) => r.name === name)
        for (let at = 1; at < chain.length; at++) expect(chain[at]!.before, `${name} ${at}`).toBe(chain[at - 1]!.after)
        const disk = readFileSync(join(scape, 'content', name + '.pal'), 'utf8').trim()
        expect(chain.at(-1)!.after, `${name}: last record ${JSON.stringify(chain.at(-1))}, disk ${disk}`).toBe(
          sha(disk),
        )
      }
    } finally {
      await dev.close()
    }
  }, 60_000)

  it('answers a call that waits for the lock after the input ends, and every reply reaches stdout', async () => {
    // A second process holds the lock for one second.
    const script = join(t.dir, 'hold.mjs')
    const lock = join(scape, '.scape-live', 'lock')
    mkdirSync(join(scape, '.scape-live'))
    writeFileSync(
      script,
      `import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
mkdirSync(${JSON.stringify(lock)})
writeFileSync(${JSON.stringify(join(lock, 'owner'))}, String(process.pid))
process.stdout.write('held\\n')
setTimeout(() => rmSync(${JSON.stringify(lock)}, { recursive: true, force: true }), 1000)
`,
    )
    const holder = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise((resolve) => holder.stdout.once('data', resolve))
    // A large entry, so the replies fill the pipe many times over.
    writeFileSync(join(scape, 'content', 'big.pal'), 'a'.repeat(60_000) + '\n')
    let input = toolLine(1, 'scape_entry_write', { name: 'tempo', text: '(held)' })
    for (let id = 2; id <= 60; id++) input += toolLine(id, 'scape_read', {})
    const c = runChild(['mcp', scape], input, { XPSCAPES_HOME: join(t.dir, 'no-such-home', '.xpscapes') })
    c.input(input)
    c.end()
    const result = await c.done
    expect(result.code).toBe(0)
    expect(result.replies.map((reply) => reply.id)).toEqual(Array.from({ length: 60 }, (_, at) => at + 1))
    expect(result.replies[0]!.result).toMatchObject({ isError: false })
    expect(readFileSync(join(scape, 'content', 'tempo.pal'), 'utf8')).toBe('(held)\n')
    expect(existsSync(join(t.dir, 'no-such-home'))).toBe(false)
  }, 30_000)
})
