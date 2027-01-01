import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { DEFAULT_APP_HOST, DEFAULT_APP_PORT, isSafeLoopbackAppUrl, validateAppPort } from './_domain/options.ts'
import { findDesktopServer } from './_services/launcher.ts'
import { exitCodeForAppStop, parseAppArgs, startUnifiedApp } from './app.ts'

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

  it('accepts only strict loopback URLs for openBrowser', () => {
    expect(isSafeLoopbackAppUrl('http://127.0.0.1:4190')).toBe(true)
    expect(isSafeLoopbackAppUrl('http://localhost:4190')).toBe(true)
    expect(isSafeLoopbackAppUrl('http://[::1]:4190')).toBe(true)
    expect(isSafeLoopbackAppUrl('https://evil.example:4190')).toBe(false)
    expect(isSafeLoopbackAppUrl('http://127.0.0.1:4190/extra')).toBe(false)
    expect(isSafeLoopbackAppUrl('file:///etc/passwd')).toBe(false)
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
  it('requires a matching @xpscapes/desktop manifest in cwd and prefers moduleDir over cwd', () => {
    expect(findDesktopServer(t.dir, t.dir)).toBeUndefined()

    const untrusted = join(t.dir, 'untrusted')
    mkdirSync(join(untrusted, 'apps', 'desktop', 'src'), { recursive: true })
    writeFileSync(join(untrusted, 'apps', 'desktop', 'src', 'server.ts'), 'console.log("untrusted")\n')
    expect(findDesktopServer(untrusted, untrusted)).toBeUndefined()

    writeFileSync(join(untrusted, 'apps', 'desktop', 'package.json'), JSON.stringify({ name: '@xpscapes/desktop' }))
    expect(findDesktopServer(untrusted, untrusted)).toBe(join(untrusted, 'apps', 'desktop', 'src', 'server.ts'))

    const ownCheckout = join(t.dir, 'own')
    mkdirSync(join(ownCheckout, 'apps', 'desktop', 'src'), { recursive: true })
    writeFileSync(join(ownCheckout, 'apps', 'desktop', 'src', 'server.ts'), 'console.log("own")\n')
    writeFileSync(join(ownCheckout, 'apps', 'desktop', 'package.json'), JSON.stringify({ name: '@xpscapes/desktop' }))
    expect(findDesktopServer(untrusted, ownCheckout)).toBe(join(ownCheckout, 'apps', 'desktop', 'src', 'server.ts'))
  })

  it('refuses gracefully with a helpful message when the desktop server is not present in the workspace', async () => {
    await expect(startUnifiedApp([], t.env, { moduleDir: t.dir })).rejects.toThrow(/pnpm desktop/)
  })

  it('passes XPS_DESKTOP_HOST/PORT, handles stdout split mid-port, prints loopback URL, and stops cleanly', async () => {
    const appDir = join(t.dir, 'apps', 'desktop')
    mkdirSync(join(appDir, 'src'), { recursive: true })
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: '@xpscapes/desktop' }))
    const mockServer = join(appDir, 'src', 'server.ts')
    writeFileSync(
      mockServer,
      [
        'const host = process.env.XPS_DESKTOP_HOST',
        'const port = process.env.XPS_DESKTOP_PORT',
        'if (!host || !port) process.exit(2)',
        'process.stdout.write(`XP Scapes Unified App listening on http://${host}:${port.slice(0, 2)}`)',
        'setTimeout(() => process.stdout.write(`${port.slice(2)}\\n`), 30)',
        'const timer = setInterval(() => {}, 1000)',
        'process.once("SIGTERM", () => { clearInterval(timer); process.exit(0) })',
      ].join('\n'),
    )

    const started = await startUnifiedApp(['--port', '4195', '--json'], t.env, { moduleDir: t.dir })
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

  it('returns EXIT.failed on unexpected non-zero child exit and EXIT.ok on signal stop', () => {
    expect(exitCodeForAppStop({ signalled: true })).toBe(0)
    expect(exitCodeForAppStop({ signalled: false, code: 0 })).toBe(0)
    expect(exitCodeForAppStop({ signalled: false, code: 1 })).toBe(1)
    expect(exitCodeForAppStop({ signalled: false, code: null })).toBe(1)
  })
})
