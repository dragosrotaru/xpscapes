import { liveSource, memorySource } from '@xpscapes/scape-core/scape/source'
import { LiveEnv } from './live/env.ts'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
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

  it('turns off automatic CORS in the editor and preview', () => {
    expect(config.server?.cors).toBe(false)
    expect(config.preview?.cors).toBe(false)
  })

  it('allows local reads and checks the full origin on reads and edits', async () => {
    const all = origin + '/live/all'
    const entry = origin + '/live/entry/level'
    for (const foreign of ['http://127.0.0.1:9999', origin.replace('http:', 'https:'), 'null']) {
      const headers = { Origin: foreign }
      expect((await fetch(all, { headers })).status).toBe(403)
      expect((await fetch(entry, { method: 'PUT', headers, body: '1' })).status).toBe(403)
    }
    expect((await fetch(entry, { method: 'PUT', body: '1' })).status).toBe(403)
    expect(readFileSync(join(fixture.root, 'level.pal'), 'utf8')).toBe('0')
    expect((await fetch(all)).status).toBe(200)
    const headers = { Origin: origin }
    expect((await fetch(all, { headers })).status).toBe(200)
    expect((await fetch(entry, { method: 'PUT', headers, body: '2' })).status).toBe(204)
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
