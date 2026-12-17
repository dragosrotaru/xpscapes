import { liveSource, memorySource } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from './live/env.ts'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Plugin, type UserConfig, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import config from '../../../vite.config.ts'
import { attach, liveServer, readToken } from '../../../live-server.ts'

const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('@xpscapes/scape-core/scape/content', async (original) => {
  const content = await original<typeof import('@xpscapes/scape-core/scape/content')>()
  const root = mkdtempSync(join(tmpdir(), 'scape-server-'))
  fixture.root = root
  return {
    ...content,
    CONTENT: root,
    readScape: () => ({ title: 'Test', language: 2, used: ['layer/rings@1'], requires: [] }),
    readContent: () => content.readContent(root),
  }
})

/** The read token as the decision defines it, written again here so that the test checks the formula. */
const tokenOf = (key: string) =>
  createHash('sha256')
    .update(Buffer.from('xpscapes-live-read\0' + key, 'utf8'))
    .digest('base64url')

/** Asks for an event stream and stops it after the headers. */
async function openStream(url: string, headers: Record<string, string> = {}) {
  const stop = new AbortController()
  const response = await fetch(url, { headers, signal: stop.signal })
  const type = response.headers.get('content-type')
  stop.abort()
  return { status: response.status, type }
}

// Both groups use the same folder. It goes after the last group.
afterAll(() => rmSync(fixture.root, { recursive: true, force: true }))

describe('live requests', () => {
  let server: ViteDevServer
  let origin: string
  let key: string
  const keyed = (headers: Record<string, string> = {}) => ({ ...headers, 'X-Scape-Key': key })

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
    const plugin = server.config.plugins.find((p) => p.name === 'scape-live') as
      | (Plugin & { api?: { key?: string } })
      | undefined
    key = plugin?.api?.key ?? ''
  })

  afterAll(async () => {
    await server?.close()
  })

  it('serves no file of the checkout outside the player, the shared packages and the modules', async () => {
    const checkout = join(import.meta.dirname, '..', '..', '..', '..', '..')
    for (const path of ['content/tempo.pal', 'scape.pal', 'package.json', 'docs/concept.md'])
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

  it('has one random key for the plugin and a read token from a fixed formula', () => {
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(readToken(key)).toBe(tokenOf(key))
    expect(readToken(key)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(readToken(key)).not.toBe(readToken(key + 'x'))
  })

  it('allows local reads and checks the full origin on reads and edits', async () => {
    const all = origin + '/live/all'
    const entry = origin + '/live/entry/level'
    for (const foreign of ['http://127.0.0.1:9999', origin.replace('http:', 'https:'), 'null']) {
      // The origin check comes first. The right key does not open the door to another site.
      for (const headers of [{ Origin: foreign }, keyed({ Origin: foreign })]) {
        expect((await fetch(all, { headers })).status).toBe(403)
        expect((await fetch(entry, { method: 'PUT', headers, body: '1' })).status).toBe(403)
      }
    }
    expect((await fetch(entry, { method: 'PUT', headers: keyed(), body: '1' })).status).toBe(403)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8')).toBe('0')
    expect((await fetch(all, { headers: keyed() })).status).toBe(200)
    const headers = keyed({ Origin: origin })
    expect((await fetch(all, { headers })).status).toBe(200)
    expect((await fetch(entry, { method: 'PUT', headers, body: '2' })).status).toBe(204)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8').trim()).toBe('2')
  })

  it('refuses each read of the whole Scape and each write without the key, and writes nothing', async () => {
    const file = join(fixture.root, 'level.pal')
    const before = readFileSync(file, 'utf8')
    const token = readToken(key)
    const wrong = key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A')
    const cases: { query: string; headers: Record<string, string> }[] = [
      { query: '', headers: {} },
      { query: '', headers: { 'X-Scape-Key': wrong } },
      { query: '', headers: { 'X-Scape-Key': key + 'more' } },
      { query: '', headers: { 'X-Scape-Key': key.slice(1) } },
      { query: '', headers: { 'X-Scape-Key': token } },
      // The read token opens only the event stream and the media files.
      { query: '?t=' + token, headers: {} },
      // The key never comes from a query string.
      { query: '?k=' + key, headers: {} },
      { query: '?t=' + key, headers: {} },
    ]
    for (const { query, headers } of cases) {
      const own = { ...headers, Origin: origin }
      const at = (path: string) => origin + path + (query && (path.includes('?') ? '&' + query.slice(1) : query))
      const answers = [
        await fetch(at('/live/all'), { headers }),
        await fetch(at('/live/address'), { headers }),
        await fetch(at('/live/entry/level'), { method: 'PUT', headers: own, body: '9' }),
        await fetch(at('/live/entry/fresh?from=x'), { method: 'PUT', headers: own, body: '9' }),
        await fetch(at('/live/entry/level'), {
          method: 'PATCH',
          headers: { ...own, 'Content-Type': 'application/json' },
          body: JSON.stringify({ before: before.trim(), after: '9', expected: {} }),
        }),
        await fetch(at('/live/entry/level'), { method: 'DELETE', headers: own }),
        await fetch(at('/live/session/scene'), { method: 'PUT', headers: own, body: 'scene/sun' }),
        await fetch(at('/live/nothing'), { headers }),
      ]
      for (const answer of answers) {
        expect(answer.status).toBe(401)
        expect(await answer.text()).toBe('key needed')
      }
    }
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(() => readFileSync(join(fixture.root, 'fresh.pal'))).toThrow()
    const state = await (await fetch(origin + '/live/all', { headers: keyed() })).json()
    expect(state.session.scene).toBeUndefined()
  })

  it('opens the event stream and the media files with the read token or the key', async () => {
    const token = readToken(key)
    expect(await openStream(origin + '/live/events?t=' + token)).toEqual({ status: 200, type: 'text/event-stream' })
    expect(await openStream(origin + '/live/events', keyed())).toEqual({ status: 200, type: 'text/event-stream' })
    for (const path of ['/live/events', '/live/events?t=' + token.slice(1), '/live/events?k=' + key])
      expect((await openStream(origin + path)).status).toBe(401)
    const file = await fetch(origin + '/live/file/art.svg?t=' + token)
    expect(file.status).toBe(200)
    expect(await file.text()).toBe('<svg/>')
    for (const path of ['/live/file/art.svg', '/live/file/art.svg?t=x', '/live/file/art.svg?k=' + key]) {
      const refused = await fetch(origin + path)
      expect(refused.status).toBe(401)
      expect(await refused.text()).toBe('key needed')
    }
  })

  it('refuses a weak key in the local mode', () => {
    // An empty key would let an empty header in, and its read token is a value that each program can compute.
    const middlewares = { use: () => {} }
    for (const weak of ['', 'short', 'has a space 0123456789', 'é'.repeat(20)])
      expect(() => attach(middlewares, '127.0.0.1', undefined, { key: weak })).toThrow('The key of the live server')
  })

  it('answers the workspace probe without a key', async () => {
    const answer = await fetch(origin + '/live/workspace')
    expect(answer.status).toBe(200)
    expect(await answer.text()).toMatch(/^[0-9a-f]{64}$/)
  })

  it('includes the media kind and MIME type in the snapshot', async () => {
    const snapshot = await (await fetch(origin + '/live/all', { headers: keyed() })).json()
    expect(snapshot).toMatchObject({ title: 'Test', language: 2, used: ['layer/rings@1'], requires: [] })
    expect(snapshot.media.art).toMatchObject({
      kind: 'image',
      mime: 'image/svg+xml',
      url: expect.stringMatching(/^\/live\/file\/art\.svg/),
    })
  })

  it('puts the read token into each media address of the snapshot, and the address loads', async () => {
    const snapshot = await (await fetch(origin + '/live/all', { headers: keyed() })).json()
    const url: string = snapshot.media.art.url
    expect(url).toMatch(/^\/live\/file\/art\.svg\?v=\d+&t=[A-Za-z0-9_-]{43}$/)
    expect(new URL(url, origin).searchParams.get('t')).toBe(readToken(key))
    expect(url).not.toContain(key)
    const file = await fetch(origin + url)
    expect(file.status).toBe(200)
    expect(await file.text()).toBe('<svg/>')
  })

  it('shares playback with another screen without creating an entry', async () => {
    const send = (name: string, body: string) =>
      fetch(origin + '/live/session/' + name, { method: 'PUT', headers: keyed({ Origin: origin }), body })
    expect((await send('scene', 'scene/sun')).status).toBe(204)
    expect((await send('level', 'bad')).status).toBe(400)
    const state = await (await fetch(origin + '/live/all', { headers: keyed() })).json()
    expect(state.session.scene).toBe('scene/sun')
    expect(state.texts.scene).toBeUndefined()
    expect(() => readFileSync(join(fixture.root, 'scene.pal'))).toThrow()
    expect((await send('scene', '')).status).toBe(204)
  })

  it('sets document protections on full files and byte ranges', async () => {
    for (const partial of [false, true]) {
      const response = await fetch(origin + '/live/file/art.svg', {
        headers: keyed(partial ? { Range: 'bytes=0-2' } : {}),
      })
      expect(response.status).toBe(partial ? 206 : 200)
      expect(response.headers.get('content-type')).toBe('image/svg+xml')
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('content-security-policy')).toBe('sandbox')
      expect(await response.text()).toBe(partial ? '<sv' : '<svg/>')
    }
  })

  it('prints one extra line with the local address and the key after the lines of Vite', () => {
    const info = vi.spyOn(server.config.logger, 'info')
    try {
      server.printUrls()
      const lines = info.mock.calls.map(([line]) => line)
      expect(lines.length).toBeGreaterThan(1)
      expect(lines.filter((line) => line.includes(key))).toEqual(['  Open the player: ' + origin + '/#k=' + key])
      expect(lines.at(-1)).toContain(key)
    } finally {
      info.mockRestore()
    }
  })

  it('opens the browser at the address with the key in the local mode only', () => {
    const plugin = liveServer() as Plugin & { api: { key: string } }
    const hook = plugin.config as (config: UserConfig) => UserConfig | undefined
    const open = '/#k=' + plugin.api.key
    expect(hook({ server: { host: 'localhost', open: true } })).toEqual({ server: { open } })
    expect(hook({ preview: { host: 'localhost', open: true } })).toEqual({ preview: { open } })
    expect(hook({ server: { host: 'localhost' } })).toBeUndefined()
    expect(hook({ server: { host: 'localhost', open: '/output.html' } })).toBeUndefined()
    for (const host of [true, '0.0.0.0', '::'] as const) {
      expect(hook({ server: { host, open: true } })).toBeUndefined()
      expect(hook({ server: { host }, preview: { open: true } })).toBeUndefined()
    }
  })

  it('moves the same entry and session from a live editor to a disconnected viewer', async () => {
    const request = globalThis.fetch
    const store = new Map<string, string>()
    vi.stubGlobal('location', { hash: '#k=' + key, pathname: '/', search: '' })
    vi.stubGlobal('history', { state: null, replaceState: () => {} })
    vi.stubGlobal('sessionStorage', {
      getItem: (name: string) => store.get(name) ?? null,
      setItem: (name: string, value: string) => store.set(name, value),
    })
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
      expect(env.language).toBe(2)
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

  it('tells a page without the key to open the printed address', async () => {
    const request = globalThis.fetch
    vi.stubGlobal('fetch', (path: string, options?: RequestInit) => request(origin + path, options))
    try {
      await expect(liveSource().all()).rejects.toThrow(
        'This page has no key for the player. Open the address that the tool printed when it started.',
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('live requests on a trusted network', () => {
  let http: Server
  let origin: string
  let close: () => void

  beforeAll(async () => {
    writeFileSync(join(fixture.root, 'art.svg'), '<svg/>')
    let live: ((request: IncomingMessage, response: ServerResponse, next: () => void) => void) | undefined
    // The network mode, on a server that listens on this computer only.
    close = attach(
      {
        use(route, handler) {
          if (route === '/live') live = handler
        },
      },
      '0.0.0.0',
      undefined,
      { key: 'never-used' },
    )
    http = createHttpServer((request, response) => {
      request.url = request.url!.slice('/live'.length) || '/'
      live!(request, response, () => {
        response.statusCode = 404
        response.end()
      })
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const address = http.address()
    if (!address || typeof address === 'string') throw Error('Expected a local port')
    origin = 'http://127.0.0.1:' + address.port
  })

  afterAll(async () => {
    close?.()
    http?.closeAllConnections()
    await new Promise((resolve) => http?.close(resolve))
  })

  it('answers each route with no key and gives media addresses with no token', async () => {
    const own = { Origin: origin }
    const all = await fetch(origin + '/live/all')
    expect(all.status).toBe(200)
    const snapshot = await all.json()
    expect(snapshot.media.art.url).toMatch(/^\/live\/file\/art\.svg\?v=\d+$/)
    expect((await fetch(origin + snapshot.media.art.url)).status).toBe(200)
    expect((await fetch(origin + '/live/address')).status).toBe(200)
    expect((await fetch(origin + '/live/workspace')).status).toBe(200)
    expect(await openStream(origin + '/live/events')).toEqual({ status: 200, type: 'text/event-stream' })
    expect((await fetch(origin + '/live/entry/lan', { method: 'PUT', headers: own, body: '3' })).status).toBe(204)
    expect(readFileSync(join(fixture.root, 'lan.pal'), 'utf8')).toBe('3\n')
    const patch = await fetch(origin + '/live/entry/lan', {
      method: 'PATCH',
      headers: { ...own, 'Content-Type': 'application/json' },
      body: JSON.stringify({ before: '3', after: '4', expected: {} }),
    })
    expect(patch.status).toBe(204)
    expect(readFileSync(join(fixture.root, 'lan.pal'), 'utf8')).toBe('4\n')
    expect((await fetch(origin + '/live/session/scene', { method: 'PUT', headers: own, body: '' })).status).toBe(204)
    expect((await fetch(origin + '/live/entry/lan', { method: 'DELETE', headers: own })).status).toBe(204)
    expect(() => readFileSync(join(fixture.root, 'lan.pal'))).toThrow()
    // The guard of the origin stays.
    expect((await fetch(origin + '/live/all', { headers: { Origin: 'http://evil.example' } })).status).toBe(403)
  })
})
