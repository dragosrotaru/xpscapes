import { liveSource, memorySource } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from './live/env.ts'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { request as sendRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import config from '../../../vite.config.ts'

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
})
