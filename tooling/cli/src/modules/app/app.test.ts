import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { DEFAULT_APP_HOST, DEFAULT_APP_PORT, findDesktopServer, validateAppPort } from './_domain/options.ts'
import { parseAppArgs, startUnifiedApp } from './app.ts'

let t: TestEnv

beforeEach(() => {
  t = testEnv()
})

afterEach(() => t.cleanup())

describe('xpscapes app flags & help', () => {
  it('prints usage on --help', async () => {
    expect(await start(['app', '--help'], t.env)).toBe(0)
    const out = t.takeOut()
    expect(out).toContain('xpscapes app [--port <n>]')
    expect(out).toContain('127.0.0.1')
    expect(out).toContain('4190')
    expect(out).not.toMatch(/\bplayers\b/i)
  })

  it('defaults to loopback 127.0.0.1, port 4190, and open=false', () => {
    expect(parseAppArgs([], t.env)).toEqual({
      options: { host: DEFAULT_APP_HOST, port: DEFAULT_APP_PORT, open: false },
      json: false,
    })
    expect(validateAppPort(undefined)).toBe(4190)
    expect(validateAppPort('0')).toBe(0)
    expect(validateAppPort('65535')).toBe(65535)
  })

  it('rejects invalid ports, unknown flags, and unexpected positional arguments', async () => {
    for (const bad of ['-1', '65536', 'nope', '4190.1', '']) {
      expect(await start(['app', '--port', bad], t.env)).toBe(2)
      expect(t.takeErr()).toContain('--port')
    }

    expect(await start(['app', '--unknown'], t.env)).toBe(2)
    expect(t.takeErr()).toContain('xpscapes app')

    expect(await start(['app', 'extra'], t.env)).toBe(2)
    expect(t.takeErr()).toContain('xpscapes app')
  })
})

describe('xpscapes app workspace lookup & launch', () => {
  it('returns undefined from findDesktopServer when apps/desktop/src/server.ts is absent', () => {
    expect(findDesktopServer(t.dir, t.dir)).toBeUndefined()
  })

  it('refuses gracefully with a helpful message when the desktop server is not present in the workspace', async () => {
    await expect(startUnifiedApp([], t.env, undefined)).rejects.toThrow(/apps\/desktop\/src\/server\.ts/)
  })

  it('launches a workspace desktop server, prints its loopback URL, and shuts down cleanly without opening a browser', async () => {
    const serverDir = join(t.dir, 'apps', 'desktop', 'src')
    mkdirSync(serverDir, { recursive: true })
    const mockServer = join(serverDir, 'server.ts')
    writeFileSync(
      mockServer,
      [
        'const host = process.env.XPSCAPES_DESKTOP_HOST ?? "127.0.0.1"',
        'const port = process.env.XPSCAPES_DESKTOP_PORT ?? "4190"',
        'process.stdout.write(`XP Scapes Unified App listening on http://${host}:${port}\\n`)',
        'const timer = setInterval(() => {}, 1000)',
        'process.once("SIGTERM", () => { clearInterval(timer); process.exit(0) })',
      ].join('\n'),
    )

    const started = await startUnifiedApp(['--port', '4195', '--json'], t.env)
    expect(started).toBeDefined()
    try {
      expect(started!.url).toBe('http://127.0.0.1:4195')
      expect(started!.host).toBe('127.0.0.1')
      expect(started!.port).toBe(4195)
      const json = JSON.parse(t.takeOut())
      expect(json).toMatchObject({
        url: 'http://127.0.0.1:4195',
        host: '127.0.0.1',
        port: 4195,
      })
    } finally {
      await started!.stop()
    }
  })
})
