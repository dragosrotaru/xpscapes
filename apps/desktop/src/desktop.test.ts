import { createHmac } from 'node:crypto'
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { policyId } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { pack } from '@xpscapes/scape-core/package'
import { afterEach, describe, expect, it } from 'vitest'
import { startDesktopApp, type RunningDesktopApp } from './app.ts'
import { computeLatencyStats, parseRustBenchOutput } from './modules/benchmark/_domain/stats.ts'
import { resolveActiveNodeTarget, validateNodeModeSelection } from './modules/local-node/_domain/node-mode.ts'
import { summarizeScapeFolder } from './modules/studio-bridge/_domain/scape-folder.ts'
import { normalizeStudioUrl } from './modules/studio-bridge/_services/studio-service.ts'
import { assertAllowedVaultBridgePath } from './modules/vault-bridge/_services/vault-bridge.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const FIRST_LIGHT_DIR = join(REPO_ROOT, 'examples', 'first-light')

type RawResponse = {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly text: string
}

function rawHttp(options: {
  readonly port: number
  readonly path: string
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<RawResponse> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        })
        res.on('error', rejectReq)
      },
    )
    req.on('error', rejectReq)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function desktopPost(app: RunningDesktopApp, path: string, body: Record<string, unknown> = {}) {
  const payload = JSON.stringify(body)
  const res = await rawHttp({
    port: app.port,
    path,
    method: 'POST',
    headers: {
      Host: `127.0.0.1:${app.port}`,
      Origin: `http://127.0.0.1:${app.port}`,
      'Sec-Fetch-Site': 'same-origin',
      'X-XP-Token': app.csrfToken,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload)),
    },
    body: payload,
  })
  return {
    status: res.status,
    headers: res.headers,
    json: JSON.parse(res.text) as Record<string, unknown>,
  }
}

async function desktopDelete(app: RunningDesktopApp, path: string) {
  const res = await rawHttp({
    port: app.port,
    path,
    method: 'DELETE',
    headers: {
      Host: `127.0.0.1:${app.port}`,
      Origin: `http://127.0.0.1:${app.port}`,
      'Sec-Fetch-Site': 'same-origin',
      'X-XP-Token': app.csrfToken,
    },
  })
  return {
    status: res.status,
    headers: res.headers,
    json: JSON.parse(res.text) as Record<string, unknown>,
  }
}

async function desktopGet(app: RunningDesktopApp, path: string) {
  const res = await rawHttp({
    port: app.port,
    path,
    method: 'GET',
    headers: {
      Host: `127.0.0.1:${app.port}`,
      'Sec-Fetch-Site': 'same-origin',
    },
  })
  return res
}

describe('@xpscapes/desktop app', () => {
  const tempDirs: string[] = []
  const runningApps: RunningDesktopApp[] = []
  const mockServers: Server[] = []

  async function startMockHttp(
    handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void,
  ): Promise<string> {
    const srv = createServer(handler)
    await new Promise<void>((resolveSrv, rejectSrv) => {
      srv.once('error', rejectSrv)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', rejectSrv)
        resolveSrv()
      })
    })
    mockServers.push(srv)
    const addr = srv.address() as AddressInfo
    return `http://127.0.0.1:${addr.port}`
  }

  function makeHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'xpscapes-desktop-test-'))
    tempDirs.push(dir)
    return dir
  }

  async function bootApp(overrides: Parameters<typeof startDesktopApp>[0] = {}): Promise<RunningDesktopApp> {
    const app = await startDesktopApp({
      homeDir: makeHome(),
      port: 0,
      localNodePort: 0,
      probeStudio: false,
      rustBinaryPath: null,
      scryptN: 16_384,
      ...overrides,
    })
    runningApps.push(app)
    return app
  }

  afterEach(async () => {
    while (runningApps.length > 0) {
      const app = runningApps.pop()!
      await app.stop()
    }
    while (mockServers.length > 0) {
      const srv = mockServers.pop()!
      srv.closeAllConnections()
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses non-loopback host binding and reports app status with 0600 config permissions', async () => {
    await expect(startDesktopApp({ homeDir: makeHome(), host: '0.0.0.0', port: 0 })).rejects.toThrow(
      /loopback \(127\.0\.0\.1\)/i,
    )

    const app = await bootApp()
    const stat = statSync(app.configPath)
    expect(stat.mode & 0o777).toBe(0o600)

    const res = await desktopGet(app, '/api/desktop/status')
    expect(res.status).toBe(200)
    const status = JSON.parse(res.text) as Record<string, unknown>
    expect(status.ok).toBe(true)
    expect(status.app).toBe('xpscapes-desktop@1')

    const activeNode = status.activeNode as Record<string, unknown>
    expect(activeNode.mode).toBe('official')
    expect(activeNode.primaryUrl).toBe('https://ulysses.xpscapes.net')

    const localNode = status.localNode as Record<string, unknown>
    expect(localNode.running).toBe(false)

    const vault = status.vault as Record<string, unknown>
    expect(vault.healthy).toBe(true)

    const studio = status.studio as Record<string, unknown>
    const activeFolder = studio.activeFolder as Record<string, unknown>
    expect(activeFolder.title).toBe('First Light')
    expect(activeFolder.valid).toBe(true)

    const engine = status.engine as Record<string, unknown>
    expect((engine.typescript as Record<string, unknown>).available).toBe(true)
    expect((engine.rust as Record<string, unknown>).available).toBe(false)
  })

  it('enforces Host, Origin, Sec-Fetch-Site, and CSRF token guards on mutating endpoints', async () => {
    const app = await bootApp()

    // Non-loopback Host rejected
    const badHost = await rawHttp({
      port: app.port,
      path: '/api/desktop/status',
      headers: { Host: 'evil.example:4190' },
    })
    expect(badHost.status).toBe(403)

    // Cross-site Sec-Fetch-Site rejected
    const badFetchSite = await rawHttp({
      port: app.port,
      path: '/api/desktop/status',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        'Sec-Fetch-Site': 'cross-site',
      },
    })
    expect(badFetchSite.status).toBe(403)

    // Cross-origin Origin rejected on POST
    const badOrigin = await rawHttp({
      port: app.port,
      path: '/api/desktop/local-node/start',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        Origin: 'https://evil.example',
        'X-XP-Token': app.csrfToken,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    expect(badOrigin.status).toBe(403)

    // Missing CSRF token rejected on POST
    const missingCsrf = await rawHttp({
      port: app.port,
      path: '/api/desktop/local-node/start',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        Origin: `http://127.0.0.1:${app.port}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    expect(missingCsrf.status).toBe(403)

    // Wrong CSRF token rejected on POST
    const wrongCsrf = await rawHttp({
      port: app.port,
      path: '/api/desktop/local-node/start',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        Origin: `http://127.0.0.1:${app.port}`,
        'X-XP-Token': '0'.repeat(app.csrfToken.length),
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    expect(wrongCsrf.status).toBe(403)
  })

  it('starts a real embedded @xpscapes/node on 127.0.0.1, verifies health & catalog, and stops it cleanly', async () => {
    const app = await bootApp()

    const started = await desktopPost(app, '/api/desktop/local-node/start', { port: 0 })
    expect(started.status).toBe(200)
    const localNode = started.json.localNode as Record<string, unknown>
    expect(localNode.running).toBe(true)
    const localNodeUrl = String(localNode.url)
    expect(localNodeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(String(localNode.nodeKey)).toMatch(/^nodekey1:[0-9a-f]{64}$/)

    // Directly probe the real built-in @xpscapes/node HTTP endpoints
    const healthRes = await fetch(`${localNodeUrl}/api/v1/health`)
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as Record<string, unknown>
    expect(healthJson.ok).toBe(true)
    expect(healthJson.protocol).toBe('xpscapes-node@1')

    const catalogRes = await fetch(`${localNodeUrl}/api/v1/catalog`)
    expect(catalogRes.status).toBe(200)
    const catalogJson = (await catalogRes.json()) as Record<string, unknown>
    expect(Array.isArray(catalogJson.repos)).toBe(true)

    // Switch active mode to local and verify /api/desktop/explore reads from the real built-in Local Node
    const switched = await desktopPost(app, '/api/desktop/node-mode', { mode: 'local' })
    expect(switched.status).toBe(200)
    const exploreRes = await desktopGet(app, '/api/desktop/explore')
    expect(exploreRes.status).toBe(200)
    const exploreJson = JSON.parse(exploreRes.text) as Record<string, unknown>
    expect(exploreJson.reachable).toBe(true)
    expect(exploreJson.activeNodeUrl).toBe(localNodeUrl)

    // Stop the built-in Local Node and confirm it shuts down cleanly
    const stopped = await desktopPost(app, '/api/desktop/local-node/stop', {})
    expect(stopped.status).toBe(200)
    expect((stopped.json.localNode as Record<string, unknown>).running).toBe(false)

    await expect(fetch(`${localNodeUrl}/api/v1/health`)).rejects.toThrow()
  })

  it('switches active node modes (official, local, custom) and rejects invalid custom URLs', async () => {
    const app = await bootApp()

    const customOk = await desktopPost(app, '/api/desktop/node-mode', {
      mode: 'custom',
      customUrl: 'https://community.xpscapes.org/',
    })
    expect(customOk.status).toBe(200)
    expect((customOk.json.activeNode as Record<string, unknown>).mode).toBe('custom')
    expect((customOk.json.activeNode as Record<string, unknown>).primaryUrl).toBe('https://community.xpscapes.org')

    const badUrls = [
      'javascript:alert(1)',
      'http://evil.example/foo?bar',
      'https://evil.example/with/path',
      'https://evil.example?query=1',
      'http://user:pass@127.0.0.1:4192',
      'http://nonlocal.example.org',
      '',
    ]
    for (const bad of badUrls) {
      const res = await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: bad })
      expect(res.status, `Expected 400 for customUrl "${bad}"`).toBe(400)
    }

    const toLocal = await desktopPost(app, '/api/desktop/node-mode', { mode: 'local' })
    expect(toLocal.status).toBe(200)
    expect((toLocal.json.activeNode as Record<string, unknown>).mode).toBe('local')

    const toOfficial = await desktopPost(app, '/api/desktop/node-mode', { mode: 'official' })
    expect(toOfficial.status).toBe(200)
    expect((toOfficial.json.activeNode as Record<string, unknown>).mode).toBe('official')
  })

  it('mounts the real @xpscapes/vault bridge under /vault-api/*', async () => {
    const app = await bootApp()

    const healthRes = await desktopGet(app, '/vault-api/api/health')
    expect(healthRes.status).toBe(200)
    const health = JSON.parse(healthRes.text) as Record<string, unknown>
    expect(health.ok).toBe(true)
    expect(health.app).toBe('xpscapes-vault@1')
    expect(health.homeDir).toBe(app.homeDir)

    // Mutating Vault route works through Desktop CSRF boundary
    const updateRes = await desktopPost(app, '/vault-api/api/identity/config', {
      displayName: 'Studio Artist',
    })
    expect(updateRes.status).toBe(200)

    const idRes = await desktopGet(app, '/vault-api/api/identity')
    expect(idRes.status).toBe(200)
    const idJson = JSON.parse(idRes.text) as Record<string, unknown>
    expect((idJson.config as Record<string, unknown>).displayName).toBe('Studio Artist')

    // Missing CSRF on /vault-api/* POST is still blocked by Desktop boundary
    const unauthVaultPost = await rawHttp({
      port: app.port,
      path: '/vault-api/api/identity/config',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        Origin: `http://127.0.0.1:${app.port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Blocked' }),
    })
    expect(unauthVaultPost.status).toBe(403)
  })

  it('tracks local Scape folders in Studio and packs the active Scape deterministically', async () => {
    const app = await bootApp()

    const studioRes = await desktopGet(app, '/api/desktop/studio')
    expect(studioRes.status).toBe(200)
    const studioJson = JSON.parse(studioRes.text) as Record<string, unknown>
    expect((studioJson.activeFolder as Record<string, unknown>).path).toBe(FIRST_LIGHT_DIR)

    // Rejects a directory with no scape.pal
    const emptyDir = makeHome()
    const badOpen = await desktopPost(app, '/api/desktop/studio/open', { path: emptyDir })
    expect(badOpen.status).toBe(400)

    // Accepts a valid local Scape folder
    const customScapeDir = join(makeHome(), 'amber-room')
    mkdirSync(join(customScapeDir, 'content'), { recursive: true })
    writeFileSync(join(customScapeDir, 'scape.pal'), '(scape "Amber Room" :language 2)\n', 'utf8')
    writeFileSync(join(customScapeDir, 'content', 'tempo.pal'), '112\n', 'utf8')

    const opened = await desktopPost(app, '/api/desktop/studio/open', { path: customScapeDir })
    expect(opened.status).toBe(200)
    expect((opened.json.activeFolder as Record<string, unknown>).title).toBe('Amber Room')

    const packed = await desktopPost(app, '/api/desktop/studio/pack-active', {})
    expect(packed.status).toBe(200)
    expect(packed.json.title).toBe('Amber Room')
    expect(String(packed.json.manifestDigest)).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(Number(packed.json.packageBytes)).toBeGreaterThan(44)
    expect(packed.json.scapeBase64).toBeUndefined()

    const packedWithBytes = await desktopPost(app, '/api/desktop/studio/pack-active', { includeBytes: true })
    expect(packedWithBytes.status).toBe(200)
    expect(typeof packedWithBytes.json.scapeBase64).toBe('string')
    expect(String(packedWithBytes.json.scapeBase64).length).toBeGreaterThan(0)
  })

  it('runs a real TypeScript @xpscapes/scape-core benchmark and handles optional Rust binary comparison', async () => {
    const app = await bootApp()

    const res = await desktopPost(app, '/api/desktop/benchmark', { iterations: 8 })
    expect(res.status).toBe(200)
    expect(res.json.scapeTitle).toBe('First Light')
    expect(res.json.iterations).toBe(8)
    expect(String(res.json.manifestDigest)).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(Number(res.json.fileCount)).toBeGreaterThan(0)
    expect(Number(res.json.packageBytes)).toBeGreaterThan(0)

    const ts = res.json.typescript as Record<string, unknown>
    const total = ts.total as Record<string, unknown>
    expect(Number(total.p50Ms)).toBeGreaterThan(0)
    expect(Number(total.p95Ms)).toBeGreaterThanOrEqual(Number(total.p50Ms))
    expect(Number(total.opsPerSec)).toBeGreaterThan(0)

    const rust = res.json.rust as Record<string, unknown>
    expect(rust.available).toBe(false)
    expect(rust.buildHint).toBe('cargo build --release --manifest-path crates/Cargo.toml')

    // Verify real execFile Rust binary invocation (`bench <path> --frames N --json`) & us/fps parsing
    const binDir = makeHome()
    const fakeRustBin = join(binDir, 'xpscapes-rs')
    const expectedDigest = String(res.json.manifestDigest)
    writeFileSync(
      fakeRustBin,
      `#!/bin/sh\nif [ "$1" != "bench" ] || [ "$3" != "--frames" ] || [ "$5" != "--json" ]; then exit 2; fi\nprintf '{"p50_us":50,"p95_us":80,"fps":20000,"manifest_digest":"%s"}\\n' '${expectedDigest}'\n`,
      'utf8',
    )
    chmodSync(fakeRustBin, 0o755)

    const appWithRust = await bootApp({ rustBinaryPath: fakeRustBin })
    const resRust = await desktopPost(appWithRust, '/api/desktop/benchmark', { iterations: 5 })
    expect(resRust.status).toBe(200)
    const rustMeasured = resRust.json.rust as Record<string, unknown>
    expect(rustMeasured.available).toBe(true)
    const parsedRust = rustMeasured.parsed as Record<string, unknown>
    expect(parsedRust.p50Ms).toBe(0.05)
    expect(parsedRust.p95Ms).toBe(0.08)
    expect(parsedRust.opsPerSec).toBe(20000)
    const comparison = resRust.json.comparison as Record<string, unknown>
    expect(comparison.digestMatch).toBe(true)
    expect(Number(comparison.rustSpeedupVsTsP50)).toBeGreaterThan(0)

    // Rust binary exiting non-zero degrades cleanly with rust.error
    const failBin = join(binDir, 'xpscapes-rs-fail')
    writeFileSync(failBin, '#!/bin/sh\necho "boom" >&2\nexit 1\n', 'utf8')
    chmodSync(failBin, 0o755)
    const appFailRust = await bootApp({ rustBinaryPath: failBin })
    const resFail = await desktopPost(appFailRust, '/api/desktop/benchmark', { iterations: 3 })
    expect(resFail.status).toBe(200)
    expect((resFail.json.rust as Record<string, unknown>).available).toBe(false)
    expect(typeof (resFail.json.rust as Record<string, unknown>).error).toBe('string')

    // Rust binary emitting malformed JSON degrades cleanly with rust.error
    const badJsonBin = join(binDir, 'xpscapes-rs-badjson')
    writeFileSync(badJsonBin, '#!/bin/sh\necho "not-json"\n', 'utf8')
    chmodSync(badJsonBin, 0o755)
    const appBadJson = await bootApp({ rustBinaryPath: badJsonBin })
    const resBadJson = await desktopPost(appBadJson, '/api/desktop/benchmark', { iterations: 3 })
    expect(resBadJson.status).toBe(200)
    expect((resBadJson.json.rust as Record<string, unknown>).available).toBe(false)
    expect(typeof (resBadJson.json.rust as Record<string, unknown>).error).toBe('string')

    // Passing a directory as rustBinaryPath must not be treated as an executable file
    const appDirRust = await bootApp({ rustBinaryPath: binDir })
    const resDirRust = await desktopPost(appDirRust, '/api/desktop/benchmark', { iterations: 3 })
    expect(resDirRust.status).toBe(200)
    expect((resDirRust.json.rust as Record<string, unknown>).available).toBe(false)
  })

  it('blocks /vault-api/* static HTML/JS access (no internal CSRF leak) and path-smuggling / traversal', async () => {
    const app = await bootApp()

    for (const blockedStatic of [
      '/vault-api',
      '/vault-api/',
      '/vault-api/index.html',
      '/vault-api/app.js',
      '/vault-api/styles.css',
      '/vault-api/qr.js',
    ]) {
      const res = await desktopGet(app, blockedStatic)
      expect(res.status, `Expected 404 for ${blockedStatic}`).toBe(404)
      expect(res.text).not.toContain('xp-csrf')
    }

    for (const smuggled of [
      '/vault-api//evil/index.html',
      '/vault-api/../index.html',
      '/vault-api/%2e%2e/index.html',
      '/vault-api/api/..%2findex.html',
      '/vault-api/api\\health',
    ]) {
      const res = await desktopGet(app, smuggled)
      expect(res.status, `Expected 400 for ${smuggled}`).toBe(400)
    }
  })

  it('rejects symlink, null-byte, and oversized scape.pal with HTTP 400 and keeps node-key.pem 0600 outside data/', async () => {
    const app = await bootApp()

    // Local Node key perms & placement outside data/
    const started = await desktopPost(app, '/api/desktop/local-node/start', { port: 0 })
    expect(started.status).toBe(200)
    const localNode = started.json.localNode as Record<string, unknown>
    const dataDir = String(localNode.dataDir)
    const keyPath = join(app.homeDir, 'desktop', 'local-node', 'keys', 'node-key.pem')
    expect(keyPath.startsWith(dataDir)).toBe(false)
    expect(statSync(keyPath).mode & 0o777).toBe(0o600)

    // EADDRINUSE returns 409 when port is already taken
    const occupiedUrl = await startMockHttp((_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    const occupiedPort = Number(new URL(occupiedUrl).port)
    await desktopPost(app, '/api/desktop/local-node/stop', {})
    const conflict = await desktopPost(app, '/api/desktop/local-node/start', { port: occupiedPort })
    expect(conflict.status).toBe(409)

    // Symlink scape.pal -> 400
    const symDir = join(makeHome(), 'sym-scape')
    mkdirSync(symDir, { recursive: true })
    const realPal = join(makeHome(), 'real.pal')
    writeFileSync(realPal, '(scape "Sym" :language 2)\n', 'utf8')
    symlinkSync(realPal, join(symDir, 'scape.pal'))
    expect((await desktopPost(app, '/api/desktop/studio/open', { path: symDir })).status).toBe(400)
    expect((await desktopPost(app, '/api/desktop/benchmark', { scapePath: symDir, iterations: 2 })).status).toBe(400)

    // Null byte path -> 400
    expect((await desktopPost(app, '/api/desktop/studio/open', { path: '/tmp/bad\0path' })).status).toBe(400)
    expect((await desktopPost(app, '/api/desktop/studio/pack-active', { path: '/tmp/bad\0path' })).status).toBe(400)
    expect(
      (await desktopPost(app, '/api/desktop/benchmark', { scapePath: '/tmp/bad\0path', iterations: 2 })).status,
    ).toBe(400)

    // Oversized (>64 KiB) scape.pal -> 400
    const bigDir = join(makeHome(), 'big-scape')
    mkdirSync(bigDir, { recursive: true })
    writeFileSync(join(bigDir, 'scape.pal'), `(scape "${'A'.repeat(70_000)}" :language 2)\n`, 'utf8')
    expect((await desktopPost(app, '/api/desktop/studio/open', { path: bigDir })).status).toBe(400)
    expect((await desktopPost(app, '/api/desktop/benchmark', { scapePath: bigDir, iterations: 2 })).status).toBe(400)
  })

  it('hydrates real xpscapes-node@1 venue hints and rejects HTTP 302 redirects and oversized JSON in Explore', async () => {
    const venueId = 'venue1:' + 'a'.repeat(64)

    // 1) Real venue hint hydration
    const venueServerUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ repos: [{ name: 'first-light', title: 'First Light' }] }))
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            venues: [{ id: 'stmt1:' + 'b'.repeat(64), venue: venueId, historyCount: 2 }],
            nextCursor: null,
          }),
        )
        return
      }
      if (req.url === `/api/v1/venues/${encodeURIComponent(venueId)}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'stmt1:' + 'b'.repeat(64),
            status: 'active',
            historyCount: 2,
            record: {
              venue: venueId,
              title: 'XP Scapes · Launch Showcase',
              description: 'Curated launch program for anyone to explore.',
              items: [{ project: 'first-light', title: 'First Light' }],
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end('{}')
    })

    const app = await bootApp()
    await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: venueServerUrl })
    const exploreOk = await desktopGet(app, '/api/desktop/explore')
    expect(exploreOk.status).toBe(200)
    const exploreData = JSON.parse(exploreOk.text) as Record<string, unknown>
    expect(exploreData.reachable).toBe(true)
    const venues = exploreData.venues as Record<string, unknown>[]
    expect(venues).toHaveLength(1)
    expect(venues[0]?.title).toBe('XP Scapes · Launch Showcase')
    expect(venues[0]?.description).toBe('Curated launch program for anyone to explore.')
    expect(Array.isArray(venues[0]?.items) ? venues[0].items.length : 0).toBe(1)

    // 2) HTTP 302 redirect rejected (SSRF protection)
    const redirectServerUrl = await startMockHttp((_req, res) => {
      res.writeHead(302, { Location: venueServerUrl + '/api/v1/catalog' })
      res.end()
    })
    await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: redirectServerUrl })
    const exploreRedirect = JSON.parse((await desktopGet(app, '/api/desktop/explore')).text) as Record<string, unknown>
    expect(exploreRedirect.reachable).toBe(false)

    // 3) Oversized >2 MiB JSON rejected (OOM protection)
    const hugeServerUrl = await startMockHttp((_req, res) => {
      const huge = `{"repos":[{"pad":"${'x'.repeat(2_300_000)}"}]}`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(huge)
    })
    await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: hugeServerUrl })
    const exploreHuge = JSON.parse((await desktopGet(app, '/api/desktop/explore')).text) as Record<string, unknown>
    expect(exploreHuge.reachable).toBe(false)
  })

  it('serves the dark obsidian UI shell with strict CSP, zero blue buttons, zero accordions, and zero "players" text', async () => {
    const app = await bootApp()

    const htmlRes = await desktopGet(app, '/')
    expect(htmlRes.status).toBe(200)
    expect(String(htmlRes.headers['content-security-policy'])).toContain("script-src 'self'")
    expect(String(htmlRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'")
    expect(htmlRes.headers['x-frame-options']).toBe('DENY')
    expect(htmlRes.headers['x-content-type-options']).toBe('nosniff')

    expect(htmlRes.text).toContain(app.csrfToken)
    expect(htmlRes.text).not.toContain('__XP_CSRF_TOKEN__')
    expect(htmlRes.text).not.toMatch(/\son[a-z]+\s*=/i)
    expect(htmlRes.text).not.toMatch(/<details\b/i)
    expect(htmlRes.text).not.toMatch(/\bplayers\b/i)
    expect(htmlRes.text).not.toMatch(/\b(?:Unified|Companion)\b/i)
    // Rail mirrors xpscapes.com: Explore, Studio, Vault, Docs, Settings & Node
    expect(htmlRes.text).toContain('data-space="explore"')
    expect(htmlRes.text).toContain('data-space="studio"')
    expect(htmlRes.text).toContain('data-space="vault"')
    expect(htmlRes.text).toContain('data-space="docs"')
    expect(htmlRes.text).toContain('data-space="node"')
    // Human-centered Explore shows Curated Venues only (raw catalog lives in Developer & Advanced)
    expect(htmlRes.text).not.toContain('explore-scapes-grid')
    expect(htmlRes.text).toContain('dev-catalog-grid')
    // Embedded Studio & Vault iframes carry explicit Permissions-Policy allow attributes
    expect(htmlRes.text).toContain('allow="autoplay; fullscreen; midi; microphone; clipboard-write"')
    expect(htmlRes.text).toContain(
      'allow="fullscreen; clipboard-write; publickey-credentials-get; publickey-credentials-create"',
    )

    const cssRes = await desktopGet(app, '/styles.css')
    expect(cssRes.status).toBe(200)
    expect(cssRes.text).toContain('#0c0c10')
    expect(cssRes.text).toContain('#14141a')
    expect(cssRes.text).toContain('#f4f4f6')
    expect(cssRes.text).toContain('#c1ff00')
    expect(cssRes.text).not.toMatch(/#(?:007aff|0a84ff|2563eb|3b82f6|1d4ed8|0066ff|0055ff)/i)
    expect(cssRes.text).not.toMatch(/\bplayers\b/i)

    const jsRes = await desktopGet(app, '/app.js')
    expect(jsRes.status).toBe(200)
    expect(jsRes.text).not.toMatch(/\bplayers\b/i)
    expect(jsRes.text).not.toMatch(/\b(?:Unified|Companion)\b/i)
    expect(jsRes.text).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/)
    expect(jsRes.text).not.toMatch(/\beval\s*\(|new\s+Function\b/)
  })

  it('serves single-source Manifesto and Guide docs via /api/desktop/docs and blocks traversal & symlinks', async () => {
    const app = await bootApp()

    const listRes = await desktopGet(app, '/api/desktop/docs')
    expect(listRes.status).toBe(200)
    const listJson = JSON.parse(listRes.text) as { docs: Array<Record<string, unknown>> }
    expect(listJson.docs.length).toBeGreaterThanOrEqual(17)
    expect(listJson.docs[0]?.id).toBe('manifesto')
    expect(listJson.docs[1]?.id).toBe('01-overview')
    expect(listJson.docs.at(-1)?.id).toBe('16-reference')

    const manifestoRes = await desktopGet(app, '/api/desktop/docs/manifesto')
    expect(manifestoRes.status).toBe(200)
    const manifesto = JSON.parse(manifestoRes.text) as Record<string, unknown>
    expect(manifesto.id).toBe('manifesto')
    expect(String(manifesto.markdown)).toContain('slop flood')

    const overviewRes = await desktopGet(app, '/api/desktop/docs/01-overview')
    expect(overviewRes.status).toBe(200)
    const overview = JSON.parse(overviewRes.text) as Record<string, unknown>
    expect(overview.id).toBe('01-overview')
    expect(overview.slug).toBe('overview')
    expect(String(overview.markdown)).toContain('What is XP Scapes?')

    // Slug alias lookup works too
    const aliasRes = await desktopGet(app, '/api/desktop/docs/overview')
    expect(aliasRes.status).toBe(200)
    expect((JSON.parse(aliasRes.text) as Record<string, unknown>).id).toBe('01-overview')

    // Unknown doc returns 404
    expect((await desktopGet(app, '/api/desktop/docs/nonexistent-chapter')).status).toBe(404)

    // Traversal and smuggling return 400
    for (const bad of [
      '/api/desktop/docs/..%2fpackage.json',
      '/api/desktop/docs/../manifesto',
      '/api/desktop/docs/a/b',
      '/api/desktop/docs/manifesto%5c..',
    ]) {
      const res = await desktopGet(app, bad)
      expect(res.status, `Expected 400 for ${bad}`).toBe(400)
    }

    // Symlinked markdown inside a custom repoRoot/docs is refused
    const fakeRepo = makeHome()
    mkdirSync(join(fakeRepo, 'docs', 'guide'), { recursive: true })
    const secretFile = join(makeHome(), 'secret.md')
    writeFileSync(secretFile, '# Secret\n', 'utf8')
    symlinkSync(secretFile, join(fakeRepo, 'docs', 'manifesto.md'))
    const symApp = await bootApp({ repoRoot: fakeRepo })
    expect((await desktopGet(symApp, '/api/desktop/docs/manifesto')).status).toBe(404)
  })

  it('exposes /api/desktop/health with exact HMAC launchProof when launchSecret is provided', async () => {
    const plainApp = await bootApp()
    const plainHealth = JSON.parse((await desktopGet(plainApp, '/api/desktop/health')).text) as Record<string, unknown>
    expect(plainHealth).toEqual({ ok: true, app: 'xpscapes-desktop@1' })
    expect(plainApp.launchProof).toBeUndefined()

    const secret = 'a'.repeat(64)
    const app = await bootApp({ launchSecret: secret })
    const expectedProof = createHmac('sha256', secret).update(`xpscapes-desktop-ready@${app.port}`).digest('hex')
    expect(app.launchProof).toBe(expectedProof)

    const healthRes = await desktopGet(app, '/api/desktop/health')
    expect(healthRes.status).toBe(200)
    const healthJson = JSON.parse(healthRes.text) as Record<string, unknown>
    expect(healthJson).toEqual({
      ok: true,
      app: 'xpscapes-desktop@1',
      launchProof: expectedProof,
    })
  })

  it('serves the full /embedded-vault/* UI with Desktop CSRF (never Vault internal token) and blocks traversal', async () => {
    const app = await bootApp()

    // Fetch Vault's own HTML directly on its loopback port so we can prove its internal CSRF never leaks.
    const directVaultHtml = await rawHttp({
      port: app.vaultPort,
      path: '/',
      headers: { Host: `127.0.0.1:${app.vaultPort}`, 'Sec-Fetch-Site': 'same-origin' },
    })
    expect(directVaultHtml.status).toBe(200)
    const internalTokenMatch = /<meta name="xp-csrf" content="([0-9a-f]{64})" \/>/.exec(directVaultHtml.text)
    expect(internalTokenMatch).not.toBeNull()
    const vaultInternalToken = internalTokenMatch![1]!
    expect(vaultInternalToken).not.toBe(app.csrfToken)

    // /embedded-vault/ serves the full Vault UI with Desktop's CSRF token + xp-base + SAMEORIGIN
    const embeddedRes = await desktopGet(app, '/embedded-vault/')
    expect(embeddedRes.status).toBe(200)
    expect(embeddedRes.headers['x-frame-options']).toBe('SAMEORIGIN')
    expect(String(embeddedRes.headers['content-security-policy'])).toContain("frame-ancestors 'self'")
    expect(embeddedRes.text).toContain(`<meta name="xp-csrf" content="${app.csrfToken}" />`)
    expect(embeddedRes.text).toContain('<meta name="xp-base" content="/embedded-vault" />')
    expect(embeddedRes.text).toContain('<body class="desktop-embedded">')
    expect(embeddedRes.text).toContain('href="/embedded-vault/styles.css"')
    expect(embeddedRes.text).toContain('src="/embedded-vault/app.js"')
    expect(embeddedRes.text).not.toContain(vaultInternalToken)

    // Static assets under /embedded-vault/*
    for (const asset of ['/embedded-vault/styles.css', '/embedded-vault/qr.js', '/embedded-vault/app.js']) {
      const res = await desktopGet(app, asset)
      expect(res.status, `Expected 200 for ${asset}`).toBe(200)
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN')
    }

    // API reads and mutating POSTs work under /embedded-vault/api/* using Desktop's CSRF token
    const embHealth = await desktopGet(app, '/embedded-vault/api/health')
    expect(embHealth.status).toBe(200)
    expect((JSON.parse(embHealth.text) as Record<string, unknown>).app).toBe('xpscapes-vault@1')

    const embPost = await desktopPost(app, '/embedded-vault/api/identity/config', {
      displayName: 'Embedded Vault Artist',
    })
    expect(embPost.status).toBe(200)
    const embId = JSON.parse((await desktopGet(app, '/embedded-vault/api/identity')).text) as Record<string, unknown>
    expect((embId.config as Record<string, unknown>).displayName).toBe('Embedded Vault Artist')

    // /vault-api/ STILL returns 404 (no regression!)
    expect((await desktopGet(app, '/vault-api/')).status).toBe(404)
    expect((await desktopGet(app, '/vault-api/index.html')).status).toBe(404)

    // Traversal and smuggling attempts on /embedded-vault/* return 400
    for (const bad of [
      '/embedded-vault//evil/index.html',
      '/embedded-vault/../index.html',
      '/embedded-vault/%2e%2e/index.html',
      '/embedded-vault/api/..%2findex.html',
      '/embedded-vault/api\\health',
    ]) {
      const res = await desktopGet(app, bad)
      expect(res.status, `Expected 400 for ${bad}`).toBe(400)
    }

    // P0-2 regression: VaultBridge forwards x-xp-manifest, x-xp-repo, x-xp-node, and x-xp-object-format
    const publishBody = Buffer.from('test-scape-bytes', 'utf8')
    const badFormatRes = await rawHttp({
      port: app.port,
      path: '/embedded-vault/api/scapes/publish',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        Origin: `http://127.0.0.1:${app.port}`,
        'Sec-Fetch-Site': 'same-origin',
        'X-XP-Token': app.csrfToken,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(publishBody.byteLength),
        'X-XP-Manifest': `sha256:${'a'.repeat(64)}`,
        'X-XP-Repo': 'signal-ark',
        'X-XP-Node': 'http://127.0.0.1:4192',
        'X-XP-Object-Format': 'md5',
      },
      body: publishBody.toString('utf8'),
    })
    expect(badFormatRes.status).toBe(400)
    const badFormatJson = JSON.parse(badFormatRes.text) as Record<string, unknown>
    // Proves x-xp-manifest, x-xp-repo, x-xp-node were NOT dropped (otherwise Vault returns "Choose the package, repository and node again.")
    // AND proves x-xp-object-format arrived and failed Vault's own sha1/sha256 validation!
    expect(String(badFormatJson.error)).not.toContain('Choose the package, repository and node again')
    expect(String(badFormatJson.error)).toMatch(/sha1|sha256|format/i)
  })

  it('verifies and opens Explore Scapes via POST /api/desktop/explore/open-scape, supports inspectOnly, and fails closed on tampering', async () => {
    const encoder = new TextEncoder()
    const deviceKey = testKey('ed25519', 'desktop-explore-device')
    const recoveryKey = testKey('ed25519', 'desktop-explore-recovery')
    const firstLog = await inception([deviceKey], [recoveryKey])
    const person = await recordId('keylog1', firstLog.bytes)
    const policyBody = { threshold: 1, owners: [person] }
    const ownerPolicy = { id: await policyId(policyBody), ...policyBody }

    const packed = await pack(
      new Map([
        ['scape.pal', encoder.encode('(scape "Signal Ark" :language 2 :used (layer/rings@1))\n')],
        ['content/scene/opening.pal', encoder.encode('(layer :name "rings")\n')],
        ['content/tempo.pal', encoder.encode('118\n')],
      ]),
    )

    const project = 'project1:signal-ark'
    const branch = 'branch1:main'
    const releaseRecord: Release = {
      v: 1,
      kind: 'release',
      project,
      branch,
      commit: { algorithm: 'sha1', id: 'b'.repeat(40) },
      manifest: packed.id,
      previous: null,
      sequence: 0,
      policy: ownerPolicy.id,
      signers: [{ person, keylog: person }],
    }
    const releaseBytes = encodeRelease(releaseRecord)
    const releaseId = await recordId('stmt1', releaseBytes)
    const releaseHex = releaseId.slice('stmt1:'.length)
    const manifestHex = packed.id.slice('sha256:'.length)

    const proofJson = JSON.stringify({
      bytes: Buffer.from(releaseBytes).toString('base64'),
      signatures: [
        {
          person,
          key: deviceKey.publicKey,
          signature: deviceKey.sign(releaseBytes, RELEASE_NAMESPACE),
        },
      ],
    })
    const trustJson = JSON.stringify({
      project,
      branch,
      policy: ownerPolicy,
      logs: [[{ bytes: Buffer.from(firstLog.bytes).toString('base64'), signatures: firstLog.signatures }]],
      changes: [],
      follow: [],
      root: null,
      heads: [],
    })

    let tamperPackage = false
    let failTrustPreview = false
    let redirectPackage = false
    const venueId = 'venue1:' + 'c'.repeat(64)

    const mockNodeUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            protocol: 'xpscapes-node@1',
            identities: 1,
            expressions: 0,
            repos: [
              {
                name: 'signal-ark.git',
                slug: 'signal-ark',
                title: 'Signal Ark',
                owner: person,
                branch: 'main',
                project,
                releaseBranch: branch,
                policyId: ownerPolicy.id,
                branches: [
                  { branch: 'main', project, releaseBranch: branch, policyId: ownerPolicy.id, isPrimary: true },
                ],
                gitUrl: '/git/signal-ark.git',
                mirrorUrl: '/mirrors/signal-ark.git',
                latestReleaseId: releaseId,
                latestManifest: packed.id,
                latest: {
                  id: releaseId,
                  sequence: 0,
                  manifest: packed.id,
                  title: 'Signal Ark',
                  packageUrl: `/api/v1/repos/signal-ark.git/packages/${manifestHex}.scape`,
                  proofUrl: `/api/v1/repos/signal-ark.git/proofs/${releaseHex}.proof.json`,
                  trustUrl: `/api/v1/repos/signal-ark.git/trust/${releaseHex}.trust.json`,
                },
              },
            ],
            releases: [
              {
                repo: 'signal-ark.git',
                project,
                branch,
                sequence: 0,
                id: releaseId,
                manifest: packed.id,
                title: 'Signal Ark',
                packageUrl: `/api/v1/repos/signal-ark.git/packages/${manifestHex}.scape`,
                proofUrl: `/api/v1/repos/signal-ark.git/proofs/${releaseHex}.proof.json`,
                trustUrl: `/api/v1/repos/signal-ark.git/trust/${releaseHex}.trust.json`,
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [{ id: 'stmt1:' + 'd'.repeat(64), venue: venueId }] }))
        return
      }
      if (req.url === `/api/v1/venues/${encodeURIComponent(venueId)}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'stmt1:' + 'd'.repeat(64),
            status: 'active',
            record: {
              venue: venueId,
              title: 'Featured Showcase',
              description: 'Curated works matched to catalog slugs.',
              items: [
                {
                  title: 'Signal Ark',
                  topic: 'Ambient',
                  note: 'Opening transmission.',
                  release: releaseId,
                  project,
                  branch,
                  manifest: packed.id,
                },
              ],
            },
          }),
        )
        return
      }
      if (req.url === `/api/v1/repos/signal-ark.git/packages/${manifestHex}.scape`) {
        if (redirectPackage) {
          res.writeHead(302, { Location: 'http://127.0.0.1:1/forbidden' })
          res.end()
          return
        }
        const payload = Buffer.from(packed.data)
        if (tamperPackage && payload.byteLength > 0) {
          payload[payload.byteLength - 1] = (payload[payload.byteLength - 1] ?? 0) ^ 0xff
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(payload)
        return
      }
      if (req.url === `/api/v1/repos/signal-ark.git/proofs/${releaseHex}.proof.json`) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(proofJson)
        return
      }
      if (req.url === `/api/v1/repos/signal-ark.git/trust/${releaseHex}.trust.json`) {
        if (failTrustPreview) {
          res.writeHead(500)
          res.end('boom')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(trustJson)
        return
      }
      res.writeHead(404)
      res.end()
    })

    const app = await bootApp()
    await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: mockNodeUrl })

    // 1) Enhanced /api/desktop/explore matches venue items to catalog slug and exposes latest URLs
    const exploreJson = JSON.parse((await desktopGet(app, '/api/desktop/explore')).text) as Record<string, unknown>
    expect(exploreJson.reachable).toBe(true)
    const repos = exploreJson.repos as Record<string, unknown>[]
    expect(repos[0]?.slug).toBe('signal-ark')
    const venues = exploreJson.venues as Record<string, unknown>[]
    const venueItems = venues[0]?.items as Record<string, unknown>[]
    expect(venueItems[0]?.slug).toBe('signal-ark')
    expect(venueItems[0]?.playable).toBe(true)

    // 2) Full verified open-scape returns verified:true + scenes + capabilities + packageBase64 + proofJson + trustJson
    const opened = await desktopPost(app, '/api/desktop/explore/open-scape', { slug: 'signal-ark' })
    expect(opened.status).toBe(200)
    expect(opened.json.verified).toBe(true)
    expect(opened.json.trustSource).toBe('node-preview')
    expect(opened.json.title).toBe('Signal Ark')
    expect(opened.json.slug).toBe('signal-ark')
    expect(opened.json.manifest).toBe(packed.id)
    expect(opened.json.releaseId).toBe(releaseId)
    expect(opened.json.scenes).toEqual(['scene/opening'])
    expect(opened.json.capabilities).toEqual(['layer/rings@1'])
    expect(typeof opened.json.packageBase64).toBe('string')
    expect(typeof opened.json.proofJson).toBe('string')
    expect(typeof opened.json.trustJson).toBe('string')

    // 3) inspectOnly: true omits packageBase64 / proofJson / trustJson
    const inspected = await desktopPost(app, '/api/desktop/explore/open-scape', {
      releaseId,
      manifest: packed.id,
      inspectOnly: true,
    })
    expect(inspected.status).toBe(200)
    expect(inspected.json.verified).toBe(true)
    expect(inspected.json.scenes).toEqual(['scene/opening'])
    expect(inspected.json.packageBase64).toBeUndefined()
    expect(inspected.json.proofJson).toBeUndefined()
    expect(inspected.json.trustJson).toBeUndefined()

    // 4) Tampered package bytes fail closed with verified:false and NO packageBase64
    tamperPackage = true
    const tampered = await desktopPost(app, '/api/desktop/explore/open-scape', { slug: 'signal-ark' })
    expect(tampered.status).toBe(200)
    expect(tampered.json.verified).toBe(false)
    expect(tampered.json.trustSource).toBe('refused')
    expect(tampered.json.packageBase64).toBeUndefined()
    tamperPackage = false

    // 5) Failed advertised trust preview fails closed with verified:false
    failTrustPreview = true
    const missingTrust = await desktopPost(app, '/api/desktop/explore/open-scape', { slug: 'signal-ark' })
    expect(missingTrust.status).toBe(200)
    expect(missingTrust.json.verified).toBe(false)
    expect(missingTrust.json.packageBase64).toBeUndefined()
    failTrustPreview = false

    // 6) Redirect on package artifact is blocked (fail closed) and invalid nodeUrl returns 400
    redirectPackage = true
    const redirected = await desktopPost(app, '/api/desktop/explore/open-scape', { slug: 'signal-ark' })
    expect(redirected.status).toBe(200)
    expect(redirected.json.verified).toBe(false)
    redirectPackage = false

    const badNode = await desktopPost(app, '/api/desktop/explore/open-scape', {
      nodeUrl: 'http://evil.example/ssrf',
      slug: 'signal-ark',
    })
    expect(badNode.status).toBe(400)

    // 7) P0-1 + P1-3: Cross-port / cross-origin catalog URLs & non-protocol catalogs are refused with ZERO requests to secondary listener
    let secondaryHits = 0
    const secondaryListenerUrl = await startMockHttp((_req, res) => {
      secondaryHits += 1
      res.writeHead(200)
      res.end('should-never-be-fetched')
    })

    const ssrfCatalogNodeUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            protocol: 'xpscapes-node@1',
            identities: 1,
            expressions: 0,
            repos: [
              {
                name: 'ssrf-scape.git',
                slug: 'ssrf-scape',
                title: 'SSRF Scape',
                owner: person,
                branch: 'main',
                project,
                releaseBranch: branch,
                policyId: ownerPolicy.id,
                branches: [
                  { branch: 'main', project, releaseBranch: branch, policyId: ownerPolicy.id, isPrimary: true },
                ],
                gitUrl: '/git/ssrf-scape.git',
                mirrorUrl: '/mirrors/ssrf-scape.git',
                latestReleaseId: releaseId,
                latestManifest: packed.id,
                latest: {
                  id: releaseId,
                  sequence: 0,
                  manifest: packed.id,
                  packageUrl: `${secondaryListenerUrl}/evil.scape`,
                  proofUrl: `${secondaryListenerUrl}/evil.proof.json`,
                  trustUrl: `${secondaryListenerUrl}/evil.trust.json`,
                },
              },
            ],
            releases: [
              {
                repo: 'ssrf-scape.git',
                project,
                branch,
                sequence: 0,
                id: releaseId,
                manifest: packed.id,
                packageUrl: `${secondaryListenerUrl}/evil.scape`,
                proofUrl: `${secondaryListenerUrl}/evil.proof.json`,
                trustUrl: `${secondaryListenerUrl}/evil.trust.json`,
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [] }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const ssrfOpen = await desktopPost(app, '/api/desktop/explore/open-scape', {
      nodeUrl: ssrfCatalogNodeUrl,
      slug: 'ssrf-scape',
    })
    expect(ssrfOpen.status).toBe(404)
    expect(secondaryHits).toBe(0)
  })

  it('starts and stops managed Studio cleanly, sets CSP frame-src for validated loopback studioUrl, and detects folder changes', async () => {
    // Pick an available loopback port for the stub Studio server
    const probeSrv = createServer((_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    await new Promise<void>((r) => probeSrv.listen(0, '127.0.0.1', () => r()))
    const freePort = (probeSrv.address() as AddressInfo).port
    await new Promise<void>((r) => probeSrv.close(() => r()))

    const studioUrl = `http://127.0.0.1:${freePort}`
    const stubScript = join(makeHome(), 'stub-studio.mjs')
    writeFileSync(
      stubScript,
      `import { createServer } from 'node:http';
const srv = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<h1>Live Studio</h1>'); });
srv.listen(${freePort}, '127.0.0.1');
const stop = () => srv.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
`,
      'utf8',
    )

    const app = await bootApp({
      studioUrl,
      probeStudio: true,
      studioCommand: { command: process.execPath, args: [stubScript] },
    })

    // Outer Desktop CSP allows validated loopback studioUrl in frame-src while keeping frame-ancestors 'none'
    const homeRes = await desktopGet(app, '/')
    expect(String(homeRes.headers['content-security-policy'])).toContain(`frame-src 'self' ${studioUrl}`)
    expect(String(homeRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'")

    // Start managed Studio
    const started = await desktopPost(app, '/api/desktop/studio/start', {})
    expect(started.status).toBe(200)
    const serverStatus = started.json.studioServer as Record<string, unknown>
    expect(serverStatus.running).toBe(true)
    expect(serverStatus.managed).toBe(true)
    expect(serverStatus.folderMismatch).toBe(false)

    // Switch active folder -> detects folderMismatch until restarted
    const secondScape = join(makeHome(), 'second-scape')
    mkdirSync(join(secondScape, 'content'), { recursive: true })
    writeFileSync(join(secondScape, 'scape.pal'), '(scape "Second Scape" :language 2)\n', 'utf8')
    const opened = await desktopPost(app, '/api/desktop/studio/open', { path: secondScape })
    expect(opened.status).toBe(200)
    expect((opened.json.studioServer as Record<string, unknown>).folderMismatch).toBe(true)

    // Restart managed Studio on the new folder
    const restarted = await desktopPost(app, '/api/desktop/studio/start', { restart: true })
    expect(restarted.status).toBe(200)
    expect((restarted.json.studioServer as Record<string, unknown>).running).toBe(true)
    expect((restarted.json.studioServer as Record<string, unknown>).folderMismatch).toBe(false)

    // Stop managed Studio and verify port is released
    const stopped = await desktopPost(app, '/api/desktop/studio/stop', {})
    expect(stopped.status).toBe(200)
    expect((stopped.json.studioServer as Record<string, unknown>).running).toBe(false)
    expect((stopped.json.studioServer as Record<string, unknown>).managed).toBe(false)
    await expect(fetch(studioUrl)).rejects.toThrow()
  })

  it('validates Local Node engine selection (typescript | rust), rejects missing Rust binary, and runs Rust engine lifecycle cleanly', async () => {
    const appNoRust = await bootApp({ rustBinaryPath: null })

    // Invalid engine rejected with 400
    const badEngine = await desktopPost(appNoRust, '/api/desktop/local-node/start', { engine: 'wasm' })
    expect(badEngine.status).toBe(400)

    // Missing Rust binary rejected cleanly with 400
    const missingRust = await desktopPost(appNoRust, '/api/desktop/local-node/start', { engine: 'rust', port: 0 })
    expect(missingRust.status).toBe(400)

    // Fake Rust node binary supporting `node start --host 127.0.0.1 --port 0 --data <dir>`
    const binDir = makeHome()
    const fakeRustNode = join(binDir, 'xpscapes-rs')
    writeFileSync(
      fakeRustNode,
      `#!${process.execPath}
import { createServer } from 'node:http';
const args = process.argv.slice(2);
if (args[0] !== 'node' || args[1] !== 'start') process.exit(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
const srv = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url === '/api/v1/health') {
    res.end(JSON.stringify({ ok: true, protocol: 'xpscapes-node@1', engine: 'rust', nodeKey: 'nodekey1:' + 'e'.repeat(64) }));
  } else if (req.url === '/api/v1/info') {
    res.end(JSON.stringify({ protocol: 'xpscapes-node@1', engine: 'xpscapes-node-rs', uptimeSeconds: 4, nodeKey: 'nodekey1:' + 'e'.repeat(64) }));
  } else if (req.url === '/api/v1/catalog') {
    res.end(JSON.stringify({ protocol: 'xpscapes-node@1', repos: [], counts: { repos: 2, identities: 1, venues: 1, vaultObjects: 3 } }));
  } else if (req.url === '/api/v1/venues') {
    res.end(JSON.stringify({ venues: [] }));
  } else {
    res.end('{}');
  }
});
srv.listen(port, '127.0.0.1', () => {
  const bound = srv.address();
  process.stdout.write('xpscapes-node-rs listening on http://127.0.0.1:' + bound.port + '\\n');
});
const stop = () => srv.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
`,
      'utf8',
    )
    chmodSync(fakeRustNode, 0o755)

    const appWithRust = await bootApp({ rustBinaryPath: fakeRustNode })
    const startedRust = await desktopPost(appWithRust, '/api/desktop/local-node/start', { engine: 'rust', port: 0 })
    expect(startedRust.status).toBe(200)
    const ln = startedRust.json.localNode as Record<string, unknown>
    expect(ln.running).toBe(true)
    expect(ln.engine).toBe('rust')
    expect(String(ln.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect((ln.counts as Record<string, unknown>).repos).toBe(2)
    expect((ln.counts as Record<string, unknown>).vaultObjects).toBe(3)

    const rustUrl = String(ln.url)
    const stoppedRust = await desktopPost(appWithRust, '/api/desktop/local-node/stop', {})
    expect(stoppedRust.status).toBe(200)
    expect((stoppedRust.json.localNode as Record<string, unknown>).running).toBe(false)
    expect((stoppedRust.json.localNode as Record<string, unknown>).engine).toBeNull()
    await expect(fetch(`${rustUrl}/api/v1/health`)).rejects.toThrow()
  })

  it('serves GET /api/desktop/library with local lockfile attribution roll-up, remote /api/v1/packages, graceful 404 fallback, and 302 redirect/SSRF refusal', async () => {
    const authorA = 'keylog1:' + 'a'.repeat(64)
    const authorB = 'keylog1:' + 'b'.repeat(64)
    const venueId = 'venue1:' + 'c'.repeat(64)
    const pkgId = 'pkg1:' + 'd'.repeat(64)
    const releaseA = 'stmt1:' + '1'.repeat(64)
    const treeA = 'tree1:' + '2'.repeat(64)
    const manifestA = 'sha256:' + '3'.repeat(64)

    // Create a local Scape folder with xpscapes.pkg.json and xpscapes.lock.json
    const scapeDir = join(makeHome(), 'studio-lib-scape')
    mkdirSync(join(scapeDir, 'content'), { recursive: true })
    writeFileSync(join(scapeDir, 'scape.pal'), '(scape "Library Studio" :language 2)\n', 'utf8')
    writeFileSync(
      join(scapeDir, 'xpscapes.pkg.json'),
      JSON.stringify(
        {
          format: 'xpscapes-pkg@1',
          name: 'library-studio',
          kind: 'scape',
          version: '1.0.0',
          title: 'Library Studio',
          description: 'Studio project exercising attribution roll-up.',
          runtime: 'pal',
          license: 'CC-BY-4.0',
          attribution: { author: 'Maya Composer', person: authorA },
          references: [{ kind: 'docs', title: 'Rig Notes', url: 'https://docs.example.org/rig' }],
        },
        null,
        2,
      ),
      'utf8',
    )
    writeFileSync(
      join(scapeDir, 'xpscapes.lock.json'),
      JSON.stringify(
        {
          format: 'xpscapes-lock@1',
          channels: { xpscapes: { venue: venueId, label: 'Official Venue' } },
          packages: [
            {
              ref: '@xpscapes/digitakt-midi',
              name: 'digitakt-midi',
              kind: 'skill',
              version: '1.2.0',
              author: authorB,
              release: releaseA,
              tree: treeA,
              manifest: manifestA,
              license: 'CC0-1.0',
              channel: 'xpscapes',
              venue: venueId,
              attribution: {
                author: 'Nadia Hardware',
                person: authorB,
                sources: [
                  {
                    label: 'MIDI 1.0 Specification',
                    url: 'https://midi.org/specs',
                    license: 'external-reference',
                  },
                ],
              },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    // Mock rich node serving /api/v1/catalog, /api/v1/venues, and /api/v1/packages (with an unsafe reference to be filtered!)
    const richNodeUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ protocol: 'xpscapes-node@1', repos: [], releases: [] }))
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [] }))
        return
      }
      if (req.url === '/api/v1/packages') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            packages: [
              {
                id: releaseA,
                package: pkgId,
                tree: treeA,
                author: authorB,
                manifest: {
                  format: 'xpscapes-pkg@1',
                  name: 'acid-bassline',
                  kind: 'expression',
                  version: '1.0.0',
                  title: 'Acid Bassline Voice',
                  description: 'Resonant Pal Lisp synth voice.',
                  runtime: 'pal',
                  license: 'MIT',
                  attribution: { author: 'Kai Synth', person: authorB },
                  references: [
                    { kind: 'manual', title: 'Safe HTTPS Manual', url: 'https://example.org/manual.pdf' },
                    { kind: 'docs', title: 'Unsafe JS Link', url: 'javascript:alert(1)' },
                  ],
                },
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    const app = await bootApp()
    expect((await desktopPost(app, '/api/desktop/studio/open', { path: scapeDir })).status).toBe(200)
    expect((await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: richNodeUrl })).status).toBe(
      200,
    )

    const libRes = await desktopGet(app, '/api/desktop/library')
    expect(libRes.status).toBe(200)
    const lib = JSON.parse(libRes.text) as Record<string, unknown>
    expect(lib.reachable).toBe(true)

    const installed = lib.installed as Array<Record<string, unknown>>
    expect(installed).toHaveLength(1)
    expect(installed[0]?.name).toBe('digitakt-midi')

    const attributions = lib.attributions as Record<string, unknown>
    const creators = attributions.creators as Array<Record<string, unknown>>
    expect(creators.map((c) => c.author)).toEqual(['Maya Composer', 'Nadia Hardware'])
    expect(attributions.licenses).toEqual(['CC-BY-4.0', 'CC0-1.0', 'external-reference'])

    const available = lib.available as Array<Record<string, unknown>>
    expect(available).toHaveLength(1)
    expect(available[0]?.name).toBe('acid-bassline')
    const refs = available[0]?.references as Array<Record<string, unknown>>
    expect(refs).toHaveLength(1)
    expect(refs[0]?.url).toBe('https://example.org/manual.pdf')

    // Graceful 404 fallback on older node without /api/v1/packages
    const legacyNodeUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ protocol: 'xpscapes-node@1', repos: [], releases: [] }))
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    expect(
      (await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: legacyNodeUrl })).status,
    ).toBe(200)
    const legacyRes = await desktopGet(app, '/api/desktop/library')
    expect(legacyRes.status).toBe(200)
    const legacyLib = JSON.parse(legacyRes.text) as Record<string, unknown>
    expect(legacyLib.reachable).toBe(true)
    expect(legacyLib.available).toEqual([])
    expect((legacyLib.installed as unknown[]).length).toBe(1)

    // 302 redirect / SSRF block: redirected /api/v1/packages must NEVER follow redirect to a second server!
    let ssrfTargetHits = 0
    const ssrfTargetUrl = await startMockHttp((_req, res) => {
      ssrfTargetHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ packages: [{ name: 'leaked', kind: 'skill', version: '1.0.0', title: 'Leaked' }] }))
    })
    const redirectNodeUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/packages') {
        res.writeHead(302, { Location: `${ssrfTargetUrl}/api/v1/packages` })
        res.end()
        return
      }
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ protocol: 'xpscapes-node@1', repos: [], releases: [] }))
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    expect(
      (await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: redirectNodeUrl })).status,
    ).toBe(200)
    const redirectRes = await desktopGet(app, '/api/desktop/library')
    expect(redirectRes.status).toBe(200)
    expect((JSON.parse(redirectRes.text) as Record<string, unknown>).available).toEqual([])
    expect(ssrfTargetHits).toBe(0)
  })

  it('persists local prompts with 0600 atomic writes, enforces validation & CSRF, merges channel prompts, and stages Studio Try handoff', async () => {
    const channelNodeUrl = await startMockHttp((req, res) => {
      if (req.url === '/api/v1/catalog') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ protocol: 'xpscapes-node@1', repos: [], releases: [] }))
        return
      }
      if (req.url === '/api/v1/venues') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ venues: [] }))
        return
      }
      if (req.url === '/api/v1/prompts') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            prompts: [
              {
                prompt: 'prompt1:' + 'e'.repeat(64),
                id: 'stmt1:' + '0'.repeat(64),
                record: {
                  title: 'Solstice Drift',
                  text: 'Warm generative horizon with slow harmonic drift.',
                  author: 'keylog1:' + 'f'.repeat(64),
                  tags: ['ambient'],
                  skills: ['@xpscapes/harmonic-pad', 'not valid skill!'],
                  visibility: 'venue',
                },
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    const app = await bootApp()
    expect(
      (await desktopPost(app, '/api/desktop/node-mode', { mode: 'custom', customUrl: channelNodeUrl })).status,
    ).toBe(200)

    // Missing CSRF rejected on POST /api/desktop/prompts
    const noCsrf = await rawHttp({
      port: app.port,
      path: '/api/desktop/prompts',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${app.port}`,
        Origin: `http://127.0.0.1:${app.port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Blocked without CSRF' }),
    })
    expect(noCsrf.status).toBe(403)

    // Control chars, bidi chars, and oversized (>4000) prompt text rejected with 400
    expect((await desktopPost(app, '/api/desktop/prompts', { text: '   ' })).status).toBe(400)
    expect((await desktopPost(app, '/api/desktop/prompts', { text: 'Bad\u0007bell' })).status).toBe(400)
    expect((await desktopPost(app, '/api/desktop/prompts', { text: 'Bidi\u202eoverride' })).status).toBe(400)
    expect((await desktopPost(app, '/api/desktop/prompts', { text: 'x'.repeat(4001) })).status).toBe(400)

    // Valid create returns 201 and writes 0600 prompts.json atomically
    const created = await desktopPost(app, '/api/desktop/prompts', {
      title: 'Midnight Tape Study',
      text: 'Build a tactile tape loop with glowing amber oscilloscope rings.',
      tags: ['ambient', 'tape'],
      skills: ['@xpscapes/tape-delay'],
      visibility: 'private',
    })
    expect(created.status).toBe(201)
    const promptObj = created.json.prompt as Record<string, unknown>
    const promptId = String(promptObj.id)
    expect(promptId).toMatch(/^local-[0-9a-f]{16}$/)

    const promptsFilePath = join(app.homeDir, 'desktop', 'prompts.json')
    const promptsStat = statSync(promptsFilePath)
    expect(promptsStat.mode & 0o777).toBe(0o600)

    // GET /api/desktop/prompts combines local notebook + channel prompts
    const listRes = await desktopGet(app, '/api/desktop/prompts')
    expect(listRes.status).toBe(200)
    const listJson = JSON.parse(listRes.text) as Record<string, unknown>
    expect((listJson.local as Array<Record<string, unknown>>)[0]?.id).toBe(promptId)
    const firstChannel = (listJson.channel as Array<Record<string, unknown>>)[0]
    expect(firstChannel?.id).toBe('prompt1:' + 'e'.repeat(64))
    expect(firstChannel?.title).toBe('Solstice Drift')
    expect(firstChannel?.skills).toEqual(['@xpscapes/harmonic-pad'])

    // Stage Studio "Try from scratch" handoff and verify in /api/desktop/status + clear via DELETE
    const staged = await desktopPost(app, '/api/desktop/prompts/try', {
      id: promptId,
      title: 'Midnight Tape Study',
      text: 'Build a tactile tape loop with glowing amber oscilloscope rings.',
      skills: ['@xpscapes/tape-delay'],
    })
    expect(staged.status).toBe(200)
    expect((staged.json.activeTry as Record<string, unknown>).title).toBe('Midnight Tape Study')

    const statusAfterTry = JSON.parse((await desktopGet(app, '/api/desktop/status')).text) as Record<string, unknown>
    expect((statusAfterTry.activeTryPrompt as Record<string, unknown>).text).toContain('tactile tape loop')

    const dismissed = await desktopDelete(app, '/api/desktop/prompts/try')
    expect(dismissed.status).toBe(200)
    expect(dismissed.json.activeTry).toBeNull()

    // Delete local prompt cleanly (and second delete returns 404)
    const deleted = await desktopDelete(app, `/api/desktop/prompts/${promptId}`)
    expect(deleted.status).toBe(200)
    const deletedAgain = await desktopDelete(app, `/api/desktop/prompts/${promptId}`)
    expect(deletedAgain.status).toBe(404)

    // Symlink refusal for prompts.json (file symlink)
    const decoyFile = join(makeHome(), 'decoy.json')
    writeFileSync(decoyFile, JSON.stringify({ version: 1, prompts: [] }), 'utf8')
    rmSync(promptsFilePath, { force: true })
    symlinkSync(decoyFile, promptsFilePath)
    expect((await desktopGet(app, '/api/desktop/prompts')).status).toBe(500)
    expect((await desktopPost(app, '/api/desktop/prompts', { text: 'Should refuse symlink' })).status).toBe(500)
    rmSync(promptsFilePath, { force: true })

    // Symlink refusal for parent desktopDir
    const decoyDir = makeHome()
    const desktopDir = join(app.homeDir, 'desktop')
    rmSync(desktopDir, { recursive: true, force: true })
    symlinkSync(decoyDir, desktopDir)
    expect((await desktopGet(app, '/api/desktop/prompts')).status).toBe(500)
    unlinkSync(desktopDir)
  })

  it('keeps Desktop UI assets free of XSS sinks, <details> accordions, blue buttons, and forbidden wording', () => {
    const uiDir = join(REPO_ROOT, 'apps', 'desktop', 'ui')
    const html = readFileSync(join(uiDir, 'index.html'), 'utf8')
    const css = readFileSync(join(uiDir, 'styles.css'), 'utf8')
    const js = readFileSync(join(uiDir, 'app.js'), 'utf8')

    // Zero innerHTML / outerHTML / insertAdjacentHTML / eval / new Function in app.js
    expect(js).not.toMatch(/\binnerHTML\b/)
    expect(js).not.toMatch(/\bouterHTML\b/)
    expect(js).not.toMatch(/\binsertAdjacentHTML\b/)
    expect(js).not.toMatch(/\beval\s*\(/)
    expect(js).not.toMatch(/\bnew\s+Function\b/)

    // Zero <details> accordions in UI HTML
    expect(html).not.toMatch(/<details\b/i)

    // Zero blue button tokens in Desktop CSS
    expect(css).not.toMatch(/#246bff/i)
    expect(css).not.toMatch(/#0066ff/i)

    // Zero forbidden brand/user wording across all Desktop UI assets
    for (const content of [html, css, js]) {
      expect(content).not.toMatch(/Unified App/i)
      expect(content).not.toMatch(/Companion App/i)
      expect(content).not.toMatch(/\bplayers\b/i)
    }
  })
})

describe('@xpscapes/desktop pure domain modules', () => {
  it('validates node modes and resolves active node targets', () => {
    expect(validateNodeModeSelection({ mode: 'official' })).toEqual({ mode: 'official', customNodeUrl: null })
    expect(validateNodeModeSelection({ mode: 'custom', customUrl: 'https://node.example.org/' })).toEqual({
      mode: 'custom',
      customNodeUrl: 'https://node.example.org',
    })
    expect(() => validateNodeModeSelection({ mode: 'invalid' })).toThrow()
    expect(() => validateNodeModeSelection({ mode: 'custom', customUrl: 'javascript:alert(1)' })).toThrow()

    const localTarget = resolveActiveNodeTarget({
      mode: 'local',
      customNodeUrl: null,
      localNodeUrl: 'http://127.0.0.1:4192',
      localNodePort: 4192,
    })
    expect(localTarget.primaryUrl).toBe('http://127.0.0.1:4192')
    expect(localTarget.label).toBe('My Local Node')
  })

  it('computes latency percentiles and parses Rust bench JSON cleanly', () => {
    const stats = computeLatencyStats([10, 2, 4, 8, 6])
    expect(stats.iterations).toBe(5)
    expect(stats.minMs).toBe(2)
    expect(stats.p50Ms).toBe(6)
    expect(stats.maxMs).toBe(10)
    expect(stats.meanMs).toBe(6)
    expect(stats.opsPerSec).toBeGreaterThan(0)

    const parsed = parseRustBenchOutput(
      '{"p50_ms":0.25,"p95_ms":0.4,"ops_per_sec":4000,"manifest_digest":"sha256:abc"}',
    )
    expect(parsed.p50Ms).toBe(0.25)
    expect(parsed.p95Ms).toBe(0.4)
    expect(parsed.opsPerSec).toBe(4000)
    expect(parsed.manifestDigest).toBe('sha256:abc')

    const parsedUs = parseRustBenchOutput('{"p50_us":150,"p95_us":300,"fps":6666}')
    expect(parsedUs.p50Ms).toBe(0.15)
    expect(parsedUs.p95Ms).toBe(0.3)
    expect(parsedUs.opsPerSec).toBe(6666)
  })

  it('validates Studio URLs and Vault bridge allowlisted paths strictly', () => {
    expect(normalizeStudioUrl('http://127.0.0.1:5175/')).toBe('http://127.0.0.1:5175')
    expect(normalizeStudioUrl('http://localhost:5175')).toBe('http://localhost:5175')
    expect(() => normalizeStudioUrl('javascript:alert(1)')).toThrow()
    expect(() => normalizeStudioUrl('https://evil.example')).toThrow()
    expect(() => normalizeStudioUrl('http://user:pass@127.0.0.1:5175')).toThrow()

    expect(assertAllowedVaultBridgePath('/viewer.html')).toBe('/viewer.html')
    expect(assertAllowedVaultBridgePath('/api/health')).toBe('/api/health')
    expect(() => assertAllowedVaultBridgePath('/')).toThrow()
    expect(() => assertAllowedVaultBridgePath('/index.html')).toThrow()
    expect(() => assertAllowedVaultBridgePath('//evil/api/health')).toThrow()
    expect(() => assertAllowedVaultBridgePath('/api/../index.html')).toThrow()
  })

  it('summarizes valid and invalid Scape folders deterministically', () => {
    const missing = summarizeScapeFolder('/tmp/empty', null, null)
    expect(missing.valid).toBe(false)

    const valid = summarizeScapeFolder('/tmp/demo', '(scape "Demo Sky" :language 2)', {
      entry: ['scape.pal', 'content/tempo.pal', 'content/rig.pal'],
      media: ['content/pad.wav'],
      author: [],
      program: [],
      unplayable: [],
      hasProgram: false,
    })
    expect(valid.valid).toBe(true)
    expect(valid.title).toBe('Demo Sky')
    expect(valid.entryCount).toBe(2)
    expect(valid.mediaCount).toBe(1)
    expect(valid.hasRig).toBe(true)
  })
})
