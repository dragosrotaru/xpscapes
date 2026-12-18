import type { EditRecord } from '@xpscapes/scape-core/live/history'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Middlewares } from '../../../live-server.ts'

// In this file the watcher of the operating system tells nothing, as when it loses each change. The computer
// does that when it is very busy, and Node does not report the loss.
const silent = vi.hoisted(() => () => ({ close() {}, unref() {}, on() {} }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, default: { ...fs, watch: silent }, watch: silent }
})

async function serve(folder: string) {
  const { attach } = await import('../../../live-server.ts')
  let handler: Parameters<Middlewares['use']>[1] | undefined
  const close = attach({ use: (_route, use) => (handler = use) }, '127.0.0.1', folder)
  const http = createServer((request, response) => {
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

async function until(test: () => boolean | Promise<boolean>, ms = 15_000) {
  const end = Date.now() + ms
  while (!(await test())) {
    if (Date.now() > end) throw Error('The condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe('a watcher that loses each change', () => {
  it('still gets a file change and a session file to the pages and the history, with the sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'scape-sweep-'))
    const folder = join(dir, 'night')
    mkdirSync(join(folder, 'content'), { recursive: true })
    writeFileSync(join(folder, 'scape.pal'), '(scape "Night")\n')
    writeFileSync(join(folder, 'content', 'tempo.pal'), '96\n')
    const server = await serve(folder)
    try {
      type All = { texts: Record<string, string>; session: Record<string, string> }
      const all = async () => (await (await fetch(server.base + '/live/all')).json()) as All
      expect((await all()).texts.tempo).toBe('96')
      // A plain program writes an entry and a session word. No event of the watcher comes.
      writeFileSync(join(folder, 'content', 'tempo.pal'), '120\n')
      mkdirSync(join(folder, '.scape-live', 'session'), { recursive: true })
      writeFileSync(join(folder, '.scape-live', 'session', 'scene.pal'), 'scene/dusk\n')
      await until(async () => (await all()).texts.tempo === '120')
      await until(async () => (await all()).session.scene === 'scene/dusk')
      const log = readFileSync(join(folder, '.scape-live', 'history.ndjson'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as EditRecord)
      expect(log).toHaveLength(1)
      expect(log[0]).toMatchObject({ name: 'tempo', via: 'file', by: null, text: '120', base: '96' })
    } finally {
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 40_000)
})
