import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startDesktopApp, type RunningDesktopApp } from './app.ts'
import { computeLatencyStats, parseRustBenchOutput } from './modules/benchmark/_domain/stats.ts'
import { resolveActiveNodeTarget, validateNodeModeSelection } from './modules/local-node/_domain/node-mode.ts'
import { summarizeScapeFolder } from './modules/studio-bridge/_domain/scape-folder.ts'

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

describe('@xpscapes/desktop unified app', () => {
  const tempDirs: string[] = []
  const runningApps: RunningDesktopApp[] = []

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
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses non-loopback host binding and reports unified status with 0600 config permissions', async () => {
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

    // Verify real execFile Rust binary invocation & side-by-side digest comparison when binary exists
    const binDir = makeHome()
    const fakeRustBin = join(binDir, 'xpscapes-rs')
    const expectedDigest = String(res.json.manifestDigest)
    writeFileSync(
      fakeRustBin,
      `#!/bin/sh\nprintf '{"p50Ms":0.05,"p95Ms":0.08,"opsPerSec":20000,"manifestDigest":"%s"}\\n' '${expectedDigest}'\n`,
      'utf8',
    )
    chmodSync(fakeRustBin, 0o755)

    const appWithRust = await bootApp({ rustBinaryPath: fakeRustBin })
    const resRust = await desktopPost(appWithRust, '/api/desktop/benchmark', { iterations: 5 })
    expect(resRust.status).toBe(200)
    const rustMeasured = resRust.json.rust as Record<string, unknown>
    expect(rustMeasured.available).toBe(true)
    const comparison = resRust.json.comparison as Record<string, unknown>
    expect(comparison.digestMatch).toBe(true)
    expect(Number(comparison.rustSpeedupVsTsP50)).toBeGreaterThan(0)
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
