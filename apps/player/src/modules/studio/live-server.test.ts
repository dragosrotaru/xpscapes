import { liveSource, memorySource, type Change, type Snapshot } from '@xpscapes/scape-core/scape/source'
import type { EditRecord } from '@xpscapes/scape-core/live/history'
import { encodeFrameBatch } from '@xpscapes/plugins/dmx'
import { LiveEnv } from './live/env.ts'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { createServer as createHttpServer, request as sendRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { attach, type Middlewares } from '../../../live-server.ts'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import config from '../../../vite.config.ts'

// A file watcher can take seconds to tell a change when the computer is busy.
vi.setConfig({ testTimeout: 20_000 })

const fixture = vi.hoisted(() => ({ root: '', live: '' }))
vi.mock('@xpscapes/scape-core/scape/content', async (original) => {
  const content = await original<typeof import('@xpscapes/scape-core/scape/content')>()
  const root = mkdtempSync(join(tmpdir(), 'scape-server-'))
  fixture.root = root
  // The live folder of the test: a temp folder, never the `.scape-live` of this checkout.
  fixture.live = join(mkdtempSync(join(tmpdir(), 'scape-live-')), '.scape-live')
  return {
    ...content,
    CONTENT: root,
    LIVE: fixture.live,
    readScape: () => ({ title: 'Test', language: 2, used: ['layer/rings@1'], requires: [] }),
    readContent: (dir?: string) => content.readContent(dir ?? root),
  }
})

describe('live requests', () => {
  let server: ViteDevServer
  let origin: string

  beforeAll(async () => {
    writeFileSync(join(fixture.root, 'art.svg'), '<svg/>')
    writeFileSync(join(fixture.root, 'level.pal'), '0')
    server = await createServer({
      ...config,
      configFile: false,
      optimizeDeps: { noDiscovery: true },
      server: { ...config.server, host: '127.0.0.1', port: 0, hmr: false, watch: null },
    })
    await server.listen()
    const address = server.httpServer!.address()
    if (!address || typeof address === 'string') throw Error('Expected a local port')
    origin = 'http://127.0.0.1:' + address.port
  })

  afterAll(async () => {
    await server?.close()
    rmSync(fixture.root, { recursive: true, force: true })
    rmSync(dirname(fixture.live), { recursive: true, force: true })
  })

  it('serves no file of the checkout outside the player, the shared packages and the modules', async () => {
    const checkout = join(import.meta.dirname, '..', '..', '..', '..', '..')
    for (const path of [
      'examples/first-light/content/tempo.pal',
      'examples/first-light/scape.pal',
      'package.json',
      'docs/concept.md',
    ])
      for (const query of ['', '?raw', '?import', '?url']) {
        const response = await fetch(origin + '/@fs' + join(checkout, path) + query)
        expect(response.status, path + query).toBe(403)
      }
    // The player imports this file of a shared package, so it still loads.
    const shared = await fetch(origin + '/@fs' + join(checkout, 'packages', 'plugins', 'visuals', 'lib.wgsl') + '?raw')
    expect(shared.status).toBe(200)
  })

  it('turns off automatic CORS in the editor and preview', () => {
    expect(config.server?.cors).toBe(false)
    expect(config.preview?.cors).toBe(false)
  })

  it('refuses a page of another site, on reads and on edits', async () => {
    const all = origin + '/live/all'
    const entry = origin + '/live/entry/level'
    for (const foreign of [
      'http://127.0.0.1:9999',
      origin.replace('http:', 'https:'),
      'null',
      'https://evil.example',
    ]) {
      const headers = { Origin: foreign }
      expect((await fetch(all, { headers })).status).toBe(403)
      expect((await fetch(entry, { method: 'PUT', headers, body: '1' })).status).toBe(403)
      expect((await fetch(entry, { method: 'DELETE', headers })).status).toBe(403)
      // The question that a browser asks before a write to another site.
      expect((await fetch(entry, { method: 'OPTIONS', headers })).status).toBe(403)
    }
    // A browser marks a request to another site, also when it sends no Origin.
    for (const site of ['cross-site', 'same-site']) {
      const headers = { 'Sec-Fetch-Site': site }
      expect((await fetch(all, { headers })).status).toBe(403)
      expect((await fetch(entry, { method: 'PUT', headers, body: '1' })).status).toBe(403)
    }
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8')).toBe('0')
    // The pages of the player name the origin of the server.
    const headers = { Origin: origin }
    expect((await fetch(all, { headers })).status).toBe(200)
    expect((await fetch(entry, { method: 'PUT', headers, body: '2' })).status).toBe(204)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8').trim()).toBe('2')
  })

  it('lets each program on this computer read and change the Scape, with no key and no browser header', async () => {
    const entry = origin + '/live/entry/level'
    // A program sends no Origin. It reads, writes, makes a checked edit, and removes and makes an entry.
    const before = (await (await fetch(origin + '/live/all')).json()) as { texts: Record<string, string> }
    expect(before.texts.level).toBe('2')
    expect((await fetch(entry, { method: 'PUT', body: '3' })).status).toBe(204)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8').trim()).toBe('3')
    const edit = JSON.stringify({ before: '3', after: '4', expected: {} })
    expect((await fetch(entry, { method: 'PATCH', body: edit })).status).toBe(204)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8').trim()).toBe('4')
    // An edit of an old version is refused, so that a person and a program do not write over each other.
    expect((await fetch(entry, { method: 'PATCH', body: edit })).status).toBe(409)
    const made = origin + '/live/entry/made-by-a-program'
    expect((await fetch(made, { method: 'PUT', body: '7' })).status).toBe(204)
    expect(readFileSync(join(fixture.root, 'made-by-a-program.pal'), 'utf8').trim()).toBe('7')
    expect((await fetch(made, { method: 'DELETE' })).status).toBe(204)
    expect(existsSync(join(fixture.root, 'made-by-a-program.pal'))).toBe(false)
    expect((await fetch(origin + '/live/session/scene', { method: 'PUT', body: 'level' })).status).toBe(204)
    expect((await fetch(origin + '/live/session/scene', { method: 'PUT', body: '' })).status).toBe(204)
    // The later tests start from the value that the first test left.
    expect((await fetch(entry, { method: 'PUT', body: '2' })).status).toBe(204)
    // A request for another host name is still refused: a site can point its name at this computer.
    const other = await new Promise<number>((resolve, reject) => {
      const address = new URL(entry)
      const request = sendRequest(
        {
          host: address.hostname,
          port: address.port,
          path: address.pathname,
          method: 'PUT',
          headers: { Host: 'evil.example' },
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        },
      )
      request.on('error', reject)
      request.end('9')
    })
    expect(other).toBe(403)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8').trim()).toBe('2')
  })

  it('includes the media kind and MIME type in the snapshot', async () => {
    const snapshot = await (await fetch(origin + '/live/all')).json()
    expect(snapshot).toMatchObject({ title: 'Test', language: 2, used: ['layer/rings@1'], requires: [] })
    expect(snapshot.media.art).toMatchObject({
      kind: 'image',
      mime: 'image/svg+xml',
      url: expect.stringMatching(/^\/live\/file\/art\.svg/),
    })
  })

  it('shares playback with another screen without creating an entry', async () => {
    const send = (key: string, body: string) =>
      fetch(origin + '/live/session/' + key, { method: 'PUT', headers: { Origin: origin }, body })
    expect((await send('scene', 'scene/sun')).status).toBe(204)
    expect((await send('level', 'bad')).status).toBe(400)
    const state = await (await fetch(origin + '/live/all')).json()
    expect(state.session.scene).toBe('scene/sun')
    expect(state.texts.scene).toBeUndefined()
    expect(() => readFileSync(join(fixture.root, 'scene.pal'))).toThrow()
    expect((await send('scene', '')).status).toBe(204)
  })

  it('sets document protections on full files and byte ranges', async () => {
    for (const partial of [false, true]) {
      const response = await fetch(origin + '/live/file/art.svg', { headers: partial ? { Range: 'bytes=0-2' } : {} })
      expect(response.status).toBe(partial ? 206 : 200)
      expect(response.headers.get('content-type')).toBe('image/svg+xml')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toBe('sandbox')
      expect(await response.text()).toBe(partial ? '<sv' : '<svg/>')
    }
  })
  it('moves the same entry and session from a live editor to a disconnected viewer', async () => {
    const request = globalThis.fetch
    vi.stubGlobal('fetch', (path: string, options?: RequestInit) =>
      request(origin + path, { ...options, headers: { ...options?.headers, Origin: origin } }),
    )
    try {
      const live = liveSource()
      await live.create('tiny', '1e-7')
      await live.set('scene', 'scene/sky', 'session')
      const snapshot = await live.all()
      const memory = memorySource(snapshot)
      const edit = { name: 'tiny', before: '1e-7', after: '2e-7' }
      await live.keep(edit, { tiny: '1e-7' })
      await expect(live.keep(edit, {})).rejects.toThrow()
      await live.set('scene', '', 'session')
      await live.remove('tiny')
      const offline = vi.fn(() => {
        throw Error('Offline')
      })
      vi.stubGlobal('fetch', offline)
      const env = await LiveEnv.connect(memory)
      expect(env.version.language).toBe(2)
      expect(env.form('scene')).toBe('scene/sky')
      expect(env.form('tiny')).toBe(1e-7)
      await env.keep(edit, { tiny: '1e-7' })
      expect(env.form('tiny')).toBe(2e-7)
      await expect(memory.keep(edit, {})).rejects.toThrow()
      expect(snapshot.texts.tiny).toBe('1e-7')
      expect(offline).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  /** The history with no texts, as a program reads it. */
  const history = async (query = '') =>
    (await (await fetch(origin + '/live/history' + query)).json()) as { records: EditRecord[]; more: boolean }
  const last = async () => (await history()).records.at(-1)!

  /** An event stream of the server, as a page reads it. */
  async function events() {
    const abort = new AbortController()
    const response = await fetch(origin + '/live/events', { signal: abort.signal })
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    const changes: Change[] = []
    const stream = { changes, snapshot: undefined as Snapshot | undefined, close: () => abort.abort() }
    void (async () => {
      let buffer = ''
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) return
          buffer += value
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const block = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            const data = block.split('\n').find((line) => line.startsWith('data: '))
            if (!data) continue
            if (block.startsWith('event: snapshot')) stream.snapshot = JSON.parse(data.slice(6))
            else changes.push(JSON.parse(data.slice(6)))
          }
        }
      } catch {
        // The test stopped the stream.
      }
    })()
    await until(() => stream.snapshot !== undefined)
    return stream
  }

  it('makes the live folder with its own .gitignore at start', () => {
    expect(readFileSync(join(fixture.live, '.gitignore'), 'utf8')).toBe('*\n')
    expect(readdirSync(join(fixture.live, 'session'))).toEqual(['look'])
  })

  it('keeps a history of each write with its label, and a write of the player has the label player', async () => {
    const entry = origin + '/live/entry/story'
    expect((await fetch(entry + '?by=claude', { method: 'PUT', body: ' first \n' })).status).toBe(204)
    expect(await last()).toMatchObject({
      kind: 'entry',
      name: 'story',
      before: null,
      after: sha('first'),
      via: 'live',
      by: 'claude',
    })
    const edit = JSON.stringify({ before: 'first', after: 'second', expected: { level: '2' } })
    expect((await fetch(entry + '?by=codex%20cli', { method: 'PATCH', body: edit })).status).toBe(204)
    expect(await last()).toMatchObject({ before: sha('first'), after: sha('second'), by: 'codex cli' })
    // A program that gives no label has no label.
    expect((await fetch(entry, { method: 'DELETE' })).status).toBe(204)
    expect(await last()).toMatchObject({ before: sha('second'), after: null, via: 'live', by: null })
    expect(existsSync(join(fixture.root, 'story.pal'))).toBe(false)
    // The list holds no texts. The text route gives each text.
    const { records } = await history()
    for (const record of records) expect(record.text ?? record.base).toBeUndefined()
    const text = await fetch(origin + '/live/history/text/' + sha('second').slice('sha256:'.length))
    expect(text.status).toBe(200)
    expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(text.headers.get('x-content-type-options')).toBe('nosniff')
    expect(text.headers.get('content-security-policy')).toBe('sandbox')
    expect(await text.text()).toBe('second')

    const request = globalThis.fetch
    vi.stubGlobal('fetch', (path: string, options?: RequestInit) => request(origin + path, options))
    try {
      await liveSource().create('by-player', '1')
    } finally {
      vi.unstubAllGlobals()
    }
    expect(await last()).toMatchObject({ name: 'by-player', after: sha('1'), by: 'player' })
    expect((await fetch(origin + '/live/entry/by-player', { method: 'DELETE' })).status).toBe(204)
  })

  it('refuses a bad label on each write route and writes nothing', async () => {
    const before = (await history()).records.length
    for (const label of ['%1B%5B31m', '-dash', 'a'.repeat(65), 'line%0Abreak'])
      for (const [path, method, body] of [
        ['/live/entry/level', 'PUT', '9'],
        ['/live/entry/level', 'PATCH', JSON.stringify({ before: '2', after: '9', expected: {} })],
        ['/live/entry/level', 'DELETE', undefined],
        ['/live/session/scene', 'PUT', 'level'],
        ['/live/undo/1', 'PUT', undefined],
      ] as const) {
        const response = await fetch(origin + path + '?by=' + label, { method, body })
        expect(response.status, method + ' ' + path).toBe(400)
        expect(await response.text()).toBe('bad label')
      }
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8').trim()).toBe('2')
    expect((await history()).records.length).toBe(before)
    expect((await (await fetch(origin + '/live/all')).json()).session).toEqual({})
  })

  it('records a direct file write and a media file that the watcher sees', async () => {
    writeFileSync(join(fixture.root, 'level.pal'), '5\n')
    await until(async () => (await last())?.after === sha('5'))
    expect(await last()).toMatchObject({ name: 'level', before: sha('2'), via: 'file', by: null })
    writeFileSync(join(fixture.root, 'sky.png'), 'not a real picture')
    await until(async () => (await last())?.kind === 'media')
    expect(await last()).toMatchObject({ kind: 'media', name: 'sky', size: 18, before: null, after: null })
    rmSync(join(fixture.root, 'sky.png'))
    await until(async () => (await last())?.size === null)
    // The later tests start from the value that the first test left.
    expect((await fetch(origin + '/live/entry/level', { method: 'PUT', body: '2' })).status).toBe(204)
  })

  it('takes back an edit with a new edit, and tells the pages', async () => {
    const stream = await events()
    try {
      const entry = origin + '/live/entry/undo-me'
      expect((await fetch(entry, { method: 'PUT', body: 'a' })).status).toBe(204)
      expect((await fetch(entry, { method: 'PUT', body: 'b' })).status).toBe(204)
      const n = (await last()).n
      const undo = (record: number | string, query = '') =>
        fetch(origin + '/live/undo/' + record + query, { method: 'PUT' })
      expect((await undo(n, '?by=claude&from=window')).status).toBe(204)
      expect(readFileSync(join(fixture.root, 'undo-me.pal'), 'utf8')).toBe('a\n')
      const record = await last()
      expect(record).toMatchObject({ undoes: n, before: sha('b'), after: sha('a'), by: 'claude', via: 'live' })
      await until(() => stream.changes.some((change) => change.name === 'undo-me' && change.text === 'a'))
      expect(stream.changes.at(-1)).toEqual({ name: 'undo-me', text: 'a', from: 'window' })
      // The disk does not hold the text after record n now.
      const changed = await undo(n)
      expect([changed.status, await changed.text()]).toEqual([409, 'changed'])
      // An undo of an undo is a redo.
      expect((await undo(record.n)).status).toBe(204)
      expect(readFileSync(join(fixture.root, 'undo-me.pal'), 'utf8')).toBe('b\n')
      // An undo of a write that made the file removes the file.
      expect((await fetch(entry, { method: 'DELETE' })).status).toBe(204)
      expect((await fetch(entry, { method: 'PUT', body: 'a' })).status).toBe(204)
      expect((await undo((await last()).n)).status).toBe(204)
      expect(existsSync(join(fixture.root, 'undo-me.pal'))).toBe(false)
      await until(() => stream.changes.at(-1)?.text === null)

      const media = (await history('?limit=500')).records.findLast((item) => item.kind === 'media')!
      for (const [target, status, text] of [
        [media.n, 400, 'not an edit'],
        [999_999, 404, 'no record'],
        ['0', 400, 'bad record'],
        ['1.5', 400, 'bad record'],
        ['abc', 400, 'bad record'],
        ['99999999999999999', 400, 'bad record'],
      ] as const) {
        const response = await undo(target)
        expect([response.status, await response.text()], String(target)).toEqual([status, text])
      }

      // A record whose text before is in no record of the log: a hand-written line.
      expect((await fetch(origin + '/live/entry/no-text', { method: 'PUT', body: 'x' })).status).toBe(204)
      const line = {
        v: 1,
        n: (await last()).n + 1,
        time: '2026-12-18T01:30:00.000Z',
        kind: 'entry',
        name: 'no-text',
        before: sha('lost'),
        after: sha('x'),
        via: 'file',
        by: null,
        text: 'x',
      }
      appendFileSync(join(fixture.live, 'history.ndjson'), JSON.stringify(line) + '\n')
      const lost = await undo(line.n)
      expect([lost.status, await lost.text()]).toEqual([410, 'no text'])
      expect((await fetch(origin + '/live/entry/no-text', { method: 'DELETE' })).status).toBe(204)
    } finally {
      stream.close()
    }
  })

  it('gives the history in pages and refuses a bad number or hash', async () => {
    const all = await history('?limit=500')
    expect(all.more).toBe(false)
    const ns = all.records.map((record) => record.n)
    expect(ns).toEqual(ns.toSorted((a, b) => a - b))
    const page = await history('?limit=2&before=' + ns.at(-1))
    expect(page.records.map((record) => record.n)).toEqual(ns.slice(-3, -1))
    expect(page.more).toBe(true)
    for (const query of ['?limit=0', '?limit=-1', '?limit=1.5', '?limit=abc', '?before=0', '?before=', '?limit=1e3'])
      expect((await fetch(origin + '/live/history' + query)).status, query).toBe(400)
    for (const hash of ['abc', 'A'.repeat(64), 'g'.repeat(64), sha('x') /* with the prefix */])
      expect((await fetch(origin + '/live/history/text/' + hash)).status, hash).toBe(400)
    expect((await fetch(origin + '/live/history/text/' + '0'.repeat(64))).status).toBe(404)
  })

  it('guards the history, the texts and undo as each other route', async () => {
    const routes = [
      ['/live/history', 'GET'],
      ['/live/history/text/' + sha('2').slice('sha256:'.length), 'GET'],
      ['/live/undo/1', 'PUT'],
    ] as const
    const foreign: Record<string, string>[] = [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]
    for (const [path, method] of routes) {
      for (const headers of foreign) expect((await fetch(origin + path, { method, headers })).status, path).toBe(403)
      // A site can point its name at this computer.
      const host = await new Promise<number>((resolve, reject) => {
        const address = new URL(origin + path)
        const request = sendRequest(
          { host: address.hostname, port: address.port, path, method, headers: { Host: 'evil.example' } },
          (response) => {
            response.resume()
            resolve(response.statusCode ?? 0)
          },
        )
        request.on('error', reject)
        request.end()
      })
      expect(host, path).toBe(403)
      // No route of the history takes a write with GET or POST.
      if (method === 'PUT') expect((await fetch(origin + path, { method: 'GET' })).status).not.toBe(204)
      expect((await fetch(origin + path, { method: 'POST' })).status).not.toBe(204)
    }
  })

  it('sends a session file that a program writes to the pages at once', async () => {
    const stream = await events()
    try {
      const file = join(fixture.live, 'session', 'look', 'palette.pal')
      writeFileSync(file, 'palette/dusk\n')
      await until(() => stream.changes.some((change) => change.name === 'look/palette'))
      expect(stream.changes.at(-1)).toEqual({ name: 'look/palette', session: 'palette/dusk', from: null })
      rmSync(file)
      await until(() => stream.changes.at(-1)?.session === null)
      expect(stream.changes.at(-1)).toEqual({ name: 'look/palette', session: null, from: null })
      // A value that is not a name is no word.
      writeFileSync(file, 'Not A Name\n')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect((await (await fetch(origin + '/live/all')).json()).session).toEqual({})
      rmSync(file)
    } finally {
      stream.close()
    }
  })

  it('keeps the session words after the last window leaves, and an entry change clears its word', async () => {
    const stream = await events()
    const put = (body: string) => fetch(origin + '/live/session/scene?from=me', { method: 'PUT', body })
    expect((await put('scene/sun')).status).toBe(204)
    await until(() => stream.changes.some((change) => change.session === 'scene/sun'))
    expect(stream.changes.at(-1)).toEqual({ name: 'scene', session: 'scene/sun', from: 'me' })
    stream.close()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(readFileSync(join(fixture.live, 'session', 'scene.pal'), 'utf8')).toBe('scene/sun\n')
    expect((await (await fetch(origin + '/live/all')).json()).session).toEqual({ scene: 'scene/sun' })
    // A write of the entry of the same name ends the session word, as before.
    expect((await fetch(origin + '/live/entry/scene', { method: 'PUT', body: 'scene/sky' })).status).toBe(204)
    expect(existsSync(join(fixture.live, 'session', 'scene.pal'))).toBe(false)
    expect((await (await fetch(origin + '/live/all')).json()).session).toEqual({})
    expect((await fetch(origin + '/live/entry/scene', { method: 'DELETE' })).status).toBe(204)
  })

  it('guards the DMX bridge routes against cross-origin requests and validates config and binary frames', async () => {
    const sameOrigin = { Origin: origin }
    const statusRes = await fetch(origin + '/live/dmx/status', { headers: sameOrigin })
    expect(statusRes.status).toBe(200)
    const status = (await statusRes.json()) as { config: { enabled: boolean; protocol: string; host: string } }
    expect(status.config).toMatchObject({ enabled: false, protocol: 'artnet', host: '127.0.0.1' })

    // GET /live/dmx/config aliases /live/dmx/status.
    const aliasRes = await fetch(origin + '/live/dmx/config', { headers: sameOrigin })
    expect(aliasRes.status).toBe(200)
    expect(await aliasRes.json()).toMatchObject({ config: { protocol: 'artnet', host: '127.0.0.1' } })

    // Cross-origin and cross-site requests are refused with 403 across all DMX routes.
    const foreignHeaders: Record<string, string>[] = [
      { Origin: 'https://evil.example' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]
    for (const headers of foreignHeaders) {
      expect((await fetch(origin + '/live/dmx/status', { headers })).status).toBe(403)
      expect((await fetch(origin + '/live/dmx/config', { headers })).status).toBe(403)
      expect(
        (await fetch(origin + '/live/dmx/config', { method: 'PUT', headers, body: '{"enabled":false}' })).status,
      ).toBe(403)
      expect(
        (await fetch(origin + '/live/dmx/frames', { method: 'PUT', headers, body: new Uint8Array(6) })).status,
      ).toBe(403)
      expect((await fetch(origin + '/live/dmx/blackout', { method: 'PUT', headers })).status).toBe(403)
    }

    // Valid config updates and SSRF host validation.
    const badHost = await fetch(origin + '/live/dmx/config', {
      method: 'PUT',
      headers: { ...sameOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: '8.8.8.8' }),
    })
    expect(badHost.status).toBe(400)

    const goodConfig = await fetch(origin + '/live/dmx/config', {
      method: 'PUT',
      headers: { ...sameOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'sacn', enabled: false }),
    })
    expect(goodConfig.status).toBe(200)
    expect(await goodConfig.json()).toMatchObject({ config: { protocol: 'sacn', port: 5568, enabled: false } })

    // Restore artnet default so later tests stay predictable.
    const resetConfig = await fetch(origin + '/live/dmx/config', {
      method: 'PUT',
      headers: { ...sameOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'artnet', enabled: false }),
    })
    expect(resetConfig.status).toBe(200)

    // Binary frame batch validation and blackout endpoint.
    expect(
      (await fetch(origin + '/live/dmx/frames', { method: 'PUT', headers: sameOrigin, body: new Uint8Array([1, 2]) }))
        .status,
    ).toBe(400)

    const batch = encodeFrameBatch(new Map([[1, new Uint8Array(512)]]))
    const frameRes = await fetch(origin + '/live/dmx/frames', {
      method: 'PUT',
      headers: { ...sameOrigin, 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(batch),
    })
    expect(frameRes.status).toBe(200)
    expect(await frameRes.json()).toEqual({ sent: 0, universes: [1] })

    const blackoutRes = await fetch(origin + '/live/dmx/blackout', { method: 'PUT', headers: sameOrigin })
    expect(blackoutRes.status).toBe(200)
    expect(await blackoutRes.json()).toMatchObject({ ok: true })
  })
})

describe('a live folder that is a link', () => {
  it('writes nothing through the link, plays with no session and says why once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scape-link-'))
    const folder = join(dir, 'night')
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(join(folder, 'content'), { recursive: true })
    mkdirSync(elsewhere)
    writeFileSync(join(folder, 'content', 'tempo.pal'), '96\n')
    symlinkSync(elsewhere, join(folder, '.scape-live'))
    const errors = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    let handler: Parameters<Middlewares['use']>[1] | undefined
    const close = attach({ use: (_route, use) => (handler = use) }, '127.0.0.1', folder)
    const http = createHttpServer((request, response) => {
      request.url = request.url!.slice('/live'.length)
      handler!(request, response, () => {
        response.statusCode = 404
        response.end()
      })
    })
    try {
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
      const address = http.address()
      if (!address || typeof address === 'string') throw Error('Expected a local port')
      const base = 'http://127.0.0.1:' + address.port
      const all = await (await fetch(base + '/live/all')).json()
      expect(all.texts).toEqual({ tempo: '96' })
      expect(all.session).toEqual({})
      const write = await fetch(base + '/live/entry/tempo', { method: 'PUT', body: '120' })
      expect([write.status, await write.text()]).toEqual([500, 'the live folder is not a plain folder'])
      expect((await fetch(base + '/live/session/scene', { method: 'PUT', body: 'tempo' })).status).toBe(500)
      expect(await (await fetch(base + '/live/history')).json()).toEqual({ records: [], more: false })
      expect(readFileSync(join(folder, 'content', 'tempo.pal'), 'utf8')).toBe('96\n')
      expect(readdirSync(elsewhere)).toEqual([])
      const said = errors.mock.calls.filter(([text]) => String(text).includes('not a plain folder'))
      expect(said).toHaveLength(1)
    } finally {
      errors.mockRestore()
      close()
      await new Promise((resolve) => http.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a Scape folder with its live folder', () => {
  it('records no text for a file that is not UTF-8, because the file does not hold that text', async () => {
    const { dir, folder } = scape()
    const server = await serve(folder)
    try {
      expect((await fetch(server.base + '/live/entry/tempo', { method: 'PUT', body: '120' })).status).toBe(204)
      // The reader shows U+FFFD in place of the byte FF. The history must not say that the file holds that text.
      writeFileSync(join(folder, 'content', 'broken.pal'), Buffer.from([0x61, 0xff, 0x62, 0x0a]))
      writeFileSync(join(folder, 'content', 'tempo.pal'), Buffer.from([0x31, 0xff, 0x0a]))
      await until(async () => (await (await fetch(server.base + '/live/all')).json()).texts.broken === 'a\uFFFDb')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(logOf(folder).filter((record) => record.name === 'broken')).toEqual([])
      expect(logOf(folder).filter((record) => record.name === 'tempo')).toHaveLength(1)
      // A valid text after it has a record again. The text before was no text that the store can hold.
      writeFileSync(join(folder, 'content', 'broken.pal'), 'ab\n')
      await until(() => logOf(folder).some((record) => record.name === 'broken'))
      expect(logOf(folder).at(-1)).toMatchObject({ name: 'broken', before: null, after: sha('ab'), via: 'file' })
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes an entry with no text as before, and records it', async () => {
    const { dir, folder } = scape()
    const server = await serve(folder)
    try {
      // The control window sends the text of the code box as it is, also when the person cleared it.
      const put = await fetch(server.base + '/live/entry/tempo?by=player', { method: 'PUT', body: '  \n' })
      expect(put.status).toBe(204)
      expect(readFileSync(join(folder, 'content', 'tempo.pal'), 'utf8')).toBe('\n')
      expect((await (await fetch(server.base + '/live/all')).json()).texts.tempo).toBe('')
      expect(logOf(folder).at(-1)).toMatchObject({ name: 'tempo', after: sha(''), text: '', by: 'player' })
      const text = await fetch(server.base + '/live/history/text/' + sha('').slice('sha256:'.length))
      expect([text.status, await text.text()]).toEqual([200, ''])
      // A checked edit still cannot empty an entry.
      const patch = await fetch(server.base + '/live/entry/tempo', {
        method: 'PATCH',
        body: JSON.stringify({ before: '', after: ' ', expected: {} }),
      })
      expect([patch.status, await patch.text()]).toEqual([400, 'bad edit'])
      // An undo brings the text back.
      const undo = await fetch(server.base + '/live/undo/' + logOf(folder).at(-1)!.n, { method: 'PUT' })
      expect(undo.status).toBe(204)
      expect(readFileSync(join(folder, 'content', 'tempo.pal'), 'utf8').trim()).toBe('96')
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not write over or remove a file that the history cannot keep', async () => {
    const { dir, folder } = scape()
    const server = await serve(folder)
    try {
      const path = join(folder, 'content', 'tempo.pal')
      const bytes = Buffer.from([0x39, 0xff, 0x0a])
      writeFileSync(path, bytes)
      const refusal = [409, 'the history cannot keep the text of this file']
      const put = await fetch(server.base + '/live/entry/tempo', { method: 'PUT', body: '120' })
      expect([put.status, await put.text()]).toEqual(refusal)
      const remove = await fetch(server.base + '/live/entry/tempo', { method: 'DELETE' })
      expect([remove.status, await remove.text()]).toEqual(refusal)
      expect(readFileSync(path).equals(bytes)).toBe(true)
      expect(existsSync(join(folder, '.scape-live', 'history.ndjson'))).toBe(false)
      // A program repairs the file itself. Then the server writes it again, and the history has the old text.
      writeFileSync(path, '97\n')
      expect((await fetch(server.base + '/live/entry/tempo', { method: 'PUT', body: '120' })).status).toBe(204)
      expect(logOf(folder).at(-1)).toMatchObject({ before: sha('97'), after: sha('120') })
      expect(logOf(folder).some((record) => record.before === null)).toBe(false)
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('answers a bad percent code and a body over the limit, and goes on', async () => {
    const { dir, folder } = scape()
    const server = await serve(folder)
    try {
      // An extension is lower case: horn.WAV is not a media file.
      for (const path of ['/live/entry/%E0', '/live/entry/tempo%', '/live/file/%E0%A4%A.png', '/live/file/horn.WAV']) {
        const response = await fetch(server.base + path, {
          method: path.includes('file') ? 'GET' : 'PUT',
          body: path.includes('file') ? undefined : '1',
        })
        expect([path, response.status, await response.text()]).toEqual([path, 400, 'bad name'])
      }
      const large = await fetch(server.base + '/live/entry/tempo', { method: 'PUT', body: 'x'.repeat(4 * 1024 * 1024) })
      expect(large.status).toBe(413)
      expect(readFileSync(join(folder, 'content', 'tempo.pal'), 'utf8')).toBe('96\n')
      expect((await fetch(server.base + '/live/entry/tempo', { method: 'PUT', body: '97' })).status).toBe(204)
      expect(logOf(folder).map((record) => record.text)).toEqual(['97'])
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps no fact in memory: a new server on the folder gives the same snapshot, session and history', async () => {
    const { dir, folder } = scape()
    let server = await serve(folder)
    try {
      const write = await fetch(server.base + '/live/entry/tempo?by=claude', { method: 'PUT', body: '120' })
      expect(write.status).toBe(204)
      const look = await fetch(server.base + '/live/session/look/palette', { method: 'PUT', body: 'palette/dusk' })
      expect(look.status).toBe(204)
      const state = async () => ({
        all: { ...(await (await fetch(server.base + '/live/all')).json()), addresses: [] },
        history: await (await fetch(server.base + '/live/history')).json(),
      })
      const before = await state()
      expect(before.all.session).toEqual({ 'look/palette': 'palette/dusk' })
      await server.stop()
      server = await serve(folder)
      expect(await state()).toEqual(before)
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** A server on a Scape folder, as the creator CLI starts it. */
async function serve(folder: string) {
  let handler: Parameters<Middlewares['use']>[1] | undefined
  const close = attach({ use: (_route, use) => (handler = use) }, '127.0.0.1', folder)
  const http = createHttpServer((request, response) => {
    request.url = request.url!.slice('/live'.length)
    handler!(request, response, () => {
      response.statusCode = 404
      response.end()
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw Error('Expected a local port')
  return {
    base: 'http://127.0.0.1:' + address.port,
    stop: async () => {
      close()
      http.closeAllConnections()
      await new Promise((resolve) => http.close(resolve))
    },
  }
}
function scape() {
  const dir = mkdtempSync(join(tmpdir(), 'scape-folder-'))
  const folder = join(dir, 'night')
  mkdirSync(join(folder, 'content'), { recursive: true })
  writeFileSync(join(folder, 'scape.pal'), '(scape "Night")\n')
  writeFileSync(join(folder, 'content', 'tempo.pal'), '96\n')
  return { dir, folder }
}
function logOf(folder: string) {
  return readFileSync(join(folder, '.scape-live', 'history.ndjson'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as EditRecord)
}

function sha(text: string) {
  return 'sha256:' + createHash('sha256').update(text).digest('hex')
}

/** Waits for a condition that a watcher makes true. */
async function until(test: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms
  while (!(await test())) {
    if (Date.now() > end) throw Error('The condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
