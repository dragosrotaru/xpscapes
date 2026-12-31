import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { packFolder } from '../package/pack.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'

type VaultCall = {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly body?: Record<string, unknown>
}

type FakeVault = {
  readonly url: string
  readonly port: number
  readonly csrfToken: string
  readonly sessionToken: string
  readonly calls: VaultCall[]
  stop(): Promise<void>
}

async function allocateClosedPort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen))
  const port = (srv.address() as AddressInfo).port
  await new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
  return port
}

async function startFakeVault(
  options: {
    readonly homeDir?: string
    readonly app?: string
    readonly initialized?: boolean
    readonly locked?: boolean
    readonly failStatus?: number
    readonly failError?: string
    readonly redirectPath?: string
    readonly redirectTarget?: string
  } = {},
): Promise<FakeVault> {
  const csrfToken = 'a'.repeat(64)
  const sessionToken = 'b'.repeat(64)
  const calls: VaultCall[] = []
  let server: Server

  server = createServer(async (req, res) => {
    const method = req.method ?? 'GET'
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(chunk as Buffer)
    }
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined
    calls.push({ method, path, headers: req.headers, body })

    if (options.redirectPath && options.redirectTarget && path === options.redirectPath) {
      res.writeHead(307, { Location: options.redirectTarget })
      res.end()
      return
    }

    if (method === 'GET' && path === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          app: options.app ?? 'xpscapes-vault@1',
          homeDir: options.homeDir ?? '/tmp/fake-vault-home',
        }),
      )
      return
    }
    if (method === 'GET' && path === '/api/vault') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          initialized: options.initialized ?? true,
          locked: options.locked ?? false,
        }),
      )
      return
    }
    if (method === 'GET' && path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><meta name="xp-csrf" content="${csrfToken}" /></head><body></body></html>`)
      return
    }
    if (method === 'POST' && path === '/api/vault/seal-scape') {
      const origin = req.headers.origin
      const host = req.headers.host
      if (origin !== `http://${host}` || req.headers['x-xp-token'] !== csrfToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Forbidden: invalid local Origin or X-XP-Token.' }))
        return
      }
      if (req.headers['x-xp-vault-session'] !== sessionToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Invalid X-XP-Vault-Session token.' }))
        return
      }
      if (options.failStatus) {
        res.writeHead(options.failStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: options.failError ?? 'Vault refused request.' }))
        return
      }
      const recipientPersons = Array.isArray(body?.recipientPersons) ? (body.recipientPersons as string[]) : []
      const syncNodeUrls = Array.isArray(body?.syncNodeUrls) ? (body.syncNodeUrls as string[]) : []
      const visibility = body?.visibility === 'shared' ? 'shared' : 'private'
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'item-cli-1',
          label: 'Night Walk',
          scope: visibility === 'shared' ? 'shared-scape' : 'private-scape',
          kind: 'scape',
          visibility,
          scapeTitle: 'Night Walk',
          manifest: `sha256:${'1'.repeat(64)}`,
          recipientPersons,
          ciphertextId: `cipher1:${'c'.repeat(64)}`,
          envelopeId: `env1:${'e'.repeat(64)}`,
          cipherBytes: 4096,
          recipients: ['vaultkey1:self', ...recipientPersons.map((_, idx) => `vaultkey1:peer${idx}`)],
          syncedNodes: syncNodeUrls,
          createdAt: new Date().toISOString(),
        }),
      )
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found' }))
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    csrfToken,
    sessionToken,
    calls,
    stop: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  }
}

describe('xpscapes publish --private / --share', () => {
  let t: TestEnv
  let vault: FakeVault | undefined
  let trapServer: Server | undefined
  let scapeFile: string
  let scapeBytes: Uint8Array
  let manifestId: string

  beforeEach(async () => {
    t = testEnv()
    const scapeDir = join(t.dir, 'night')
    mkdirSync(join(scapeDir, 'content'), { recursive: true })
    writeFileSync(join(scapeDir, 'scape.pal'), '(scape "Night Walk" :language 2)\n')
    writeFileSync(join(scapeDir, 'content', 'scene.pal'), '(scene (rings (radius 0.5)))\n')
    const packed = await packFolder(scapeDir)
    manifestId = packed.id
    scapeBytes = packed.data
    scapeFile = join(t.dir, 'night.scape')
    writeFileSync(scapeFile, packed.data)
  })

  afterEach(async () => {
    await vault?.stop()
    vault = undefined
    if (trapServer) {
      await new Promise<void>((resolveClose) => trapServer!.close(() => resolveClose()))
      trapServer = undefined
    }
    t.cleanup()
  })

  it('seals a Private (Only Me) .scape via verified scapeBase64 without TOCTOU or touching /api/v1/repos', async () => {
    mkdirSync(t.env.home, { recursive: true })
    vault = await startFakeVault({ homeDir: t.env.home })
    writeFileSync(
      join(t.env.home, 'vault-session.json'),
      JSON.stringify({
        sessionToken: vault.sessionToken,
        port: vault.port,
        homeDir: t.env.home,
        updatedAt: new Date().toISOString(),
      }),
    )

    const exit = await start(['publish', scapeFile, '--private', '--vault', vault.url, '--json'], {
      ...t.env,
      fetch: globalThis.fetch,
    })
    expect(exit, t.io.stderr.join('\n')).toBe(0)

    const out = JSON.parse(t.io.stdout.join('\n')) as Record<string, unknown>
    expect(out.visibility).toBe('private')
    expect(out.ciphertextId).toBe(`cipher1:${'c'.repeat(64)}`)
    expect(out.envelopeId).toBe(`env1:${'e'.repeat(64)}`)
    expect(out.recipientCount).toBe(1)
    expect(out.recipientPersons).toEqual([])
    expect(out.syncedNodes).toEqual([])

    const sealCall = vault.calls.find((c) => c.method === 'POST' && c.path === '/api/vault/seal-scape')
    expect(sealCall).toBeDefined()
    expect(sealCall!.body).toEqual({
      scapeBase64: toBase64(scapeBytes),
      visibility: 'private',
      recipientPersons: [],
      syncNodeUrls: [],
    })
    expect(vault.calls.some((c) => c.path.includes('/api/v1/repos'))).toBe(false)
  })

  it('supports repeatable and comma-separated --share person IDs and --node encrypted blob sync', async () => {
    vault = await startFakeVault({ homeDir: t.env.home })
    const bob = `keylog1:${'2'.repeat(64)}`
    const carol = `keylog1:${'3'.repeat(64)}`

    const exit = await start(
      [
        'publish',
        scapeFile,
        '--share',
        `${bob},${carol}`,
        '--share',
        bob,
        '--node',
        'https://ulysses.xpscapes.net',
        '--vault',
        vault.url,
      ],
      {
        ...t.env,
        vars: { ...t.env.vars, XPS_VAULT_SESSION: vault.sessionToken },
        fetch: globalThis.fetch,
      },
    )
    expect(exit, t.io.stderr.join('\n')).toBe(0)

    const stdout = t.io.stdout.join('\n')
    expect(stdout).toContain(`cipher1:${'c'.repeat(64)}`)
    expect(stdout).toContain(`env1:${'e'.repeat(64)}`)
    expect(stdout).toContain('shared (2 people + you)')
    expect(stdout).toContain('https://ulysses.xpscapes.net')

    const sealCall = vault.calls.find((c) => c.method === 'POST' && c.path === '/api/vault/seal-scape')
    expect(sealCall?.body).toEqual({
      scapeBase64: toBase64(scapeBytes),
      visibility: 'shared',
      recipientPersons: [bob, carol],
      syncNodeUrls: ['https://ulysses.xpscapes.net'],
    })
  })

  it('rejects 307 redirects without leaking X-XP-Vault-Session or X-XP-Token, and refuses wrong-daemon / wrong-port / wrong-homeDir targets', async () => {
    const trapRequests: Array<{ path: string; headers: Record<string, string | string[] | undefined> }> = []
    trapServer = createServer((req, res) => {
      trapRequests.push({ path: req.url ?? '/', headers: req.headers })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
    })
    await new Promise<void>((resolveListen) => trapServer!.listen(0, '127.0.0.1', resolveListen))
    const trapPort = (trapServer.address() as AddressInfo).port
    const trapUrl = `http://127.0.0.1:${trapPort}/steal`

    // 1. 307 redirect on POST /api/vault/seal-scape -> rejected, trap server receives 0 requests (zero token leakage!)
    vault = await startFakeVault({
      homeDir: t.env.home,
      redirectPath: '/api/vault/seal-scape',
      redirectTarget: trapUrl,
    })
    const redirectExit = await start(['publish', scapeFile, '--private', '--vault', vault.url], {
      ...t.env,
      vars: { ...t.env.vars, XPS_VAULT_SESSION: vault.sessionToken },
      fetch: globalThis.fetch,
    })
    expect(redirectExit).toBe(1)
    expect(trapRequests).toHaveLength(0)

    // 2. Non-Vault service on --vault port (/api/health app mismatch) -> rejected BEFORE sending credentials
    await vault.stop()
    t.io.stderr.length = 0
    vault = await startFakeVault({ homeDir: t.env.home, app: 'rogue-local-service' })
    const wrongAppExit = await start(['publish', scapeFile, '--private', '--vault', vault.url], {
      ...t.env,
      vars: { ...t.env.vars, XPS_VAULT_SESSION: vault.sessionToken },
      fetch: globalThis.fetch,
    })
    expect(wrongAppExit).toBe(1)
    expect(t.io.stderr.join('\n')).toMatch(/not an XP Scapes Vault daemon/i)
    expect(vault.calls.some((c) => c.path === '/api/vault/seal-scape')).toBe(false)

    // 3. Session file bound to a different port -> rejected BEFORE sending X-XP-Vault-Session
    await vault.stop()
    t.io.stderr.length = 0
    mkdirSync(t.env.home, { recursive: true })
    vault = await startFakeVault({ homeDir: t.env.home })
    writeFileSync(
      join(t.env.home, 'vault-session.json'),
      JSON.stringify({
        sessionToken: vault.sessionToken,
        port: vault.port + 1,
        homeDir: t.env.home,
        updatedAt: new Date().toISOString(),
      }),
    )
    const wrongPortExit = await start(['publish', scapeFile, '--private', '--vault', vault.url], {
      ...t.env,
      fetch: globalThis.fetch,
    })
    expect(wrongPortExit).toBe(1)
    expect(t.io.stderr.join('\n')).toMatch(/belongs to port/i)
    expect(vault.calls.some((c) => c.path === '/api/vault/seal-scape')).toBe(false)
  })

  it('reports clear messages when the Vault is locked, uninitialized, or not running', async () => {
    // 1. Locked Vault
    vault = await startFakeVault({ homeDir: t.env.home, locked: true })
    const lockedExit = await start(['publish', scapeFile, '--private', '--vault', vault.url], {
      ...t.env,
      fetch: globalThis.fetch,
    })
    expect(lockedExit).toBe(1)
    expect(t.io.stderr.join('\n')).toMatch(/locked/i)

    // 2. Uninitialized Vault
    await vault.stop()
    t.io.stderr.length = 0
    vault = await startFakeVault({ homeDir: t.env.home, initialized: false })
    const uninitExit = await start(['publish', scapeFile, '--private', '--vault', vault.url], {
      ...t.env,
      fetch: globalThis.fetch,
    })
    expect(uninitExit).toBe(1)
    expect(t.io.stderr.join('\n')).toMatch(/not set up/i)

    // 3. Unreachable Vault (ephemeral closed loopback port, never port 1)
    await vault.stop()
    vault = undefined
    t.io.stderr.length = 0
    const unusedPort = await allocateClosedPort()
    const downExit = await start(['publish', scapeFile, '--private', '--vault', `http://127.0.0.1:${unusedPort}`], {
      ...t.env,
      fetch: globalThis.fetch,
    })
    expect(downExit).toBe(1)
    expect(t.io.stderr.join('\n')).toMatch(/Could not reach the local Vault daemon/i)
  })

  it('supports --dry-run, rejects bad flags/remote --vault URLs, and documents flags in --help', async () => {
    const bob = `keylog1:${'4'.repeat(64)}`
    const dryExit = await start(
      ['publish', scapeFile, '--share', bob, '--node', 'https://ulysses.xpscapes.net', '--dry-run', '--json'],
      t.env,
    )
    expect(dryExit).toBe(0)
    const dryOut = JSON.parse(t.io.stdout.join('\n')) as Record<string, unknown>
    expect(dryOut.dryRun).toBe(true)
    expect(dryOut.visibility).toBe('shared')
    expect(dryOut.manifest).toBe(manifestId)
    expect(dryOut.recipientPersons).toEqual([bob])
    expect(dryOut.syncNodeUrls).toEqual(['https://ulysses.xpscapes.net'])

    // Reject non-loopback --vault URL so session tokens are never leaked remotely
    t.io.stderr.length = 0
    const remoteVaultExit = await start(['publish', scapeFile, '--private', '--vault', 'https://evil.example'], t.env)
    expect(remoteVaultExit).toBe(2)
    expect(t.io.stderr.join('\n')).toMatch(/loopback/i)

    // Reject malformed --share person ID
    t.io.stderr.length = 0
    const badShareExit = await start(['publish', scapeFile, '--share', 'not-a-person'], t.env)
    expect(badShareExit).toBe(2)
    expect(t.io.stderr.join('\n')).toMatch(/Invalid person ID/i)

    // Reject combining --proof with --private
    t.io.stderr.length = 0
    const mixedExit = await start(['publish', scapeFile, '--private', '--proof', 'p.json'], t.env)
    expect(mixedExit).toBe(2)

    // Help documents --private, --share, and --vault
    t.io.stdout.length = 0
    expect(await start(['publish', '--help'], t.env)).toBe(0)
    const help = t.io.stdout.join('\n')
    expect(help).toContain('--private')
    expect(help).toContain('--share')
    expect(help).toContain('--vault')
  })
})
