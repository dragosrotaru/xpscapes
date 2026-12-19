import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  checkDaemonBundle,
  DAEMON_FILENAME,
  detectTargetTriple,
  foreignBundleImports,
  MANIFEST_FILENAME,
  REPO_ROOT,
  REQUIRED_UI_FILES,
  scanBundleImports,
  SHEBANG,
  VAULT_DIR,
  VIEWER_FILENAME,
  type DaemonManifest,
} from '../build-daemon.ts'

vi.setConfig({ testTimeout: 30_000 })

type ReadinessPayload = {
  readonly xpscapesVaultReady: boolean
  readonly port: number
  readonly launchProof: string
}

function readFirstStdoutLine(child: ChildProcess, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolveLine, rejectLine) => {
    let buffer = ''
    let stderr = ''
    let settled = false

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout?.off('data', onStdout)
      child.stderr?.off('data', onStderr)
      child.off('error', onError)
      child.off('exit', onExit)
      fn()
    }

    const onStdout = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl !== -1) {
        const line = buffer.slice(0, nl).trim()
        finish(() => resolveLine(line))
      }
    }
    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    }
    const onError = (err: Error) => {
      finish(() => rejectLine(err))
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() =>
        rejectLine(
          new Error(
            `Bundled daemon exited before readiness line (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
          ),
        ),
      )
    }

    const timer = setTimeout(() => {
      finish(() => rejectLine(new Error(`Timed out waiting for daemon readiness line. stderr: ${stderr}`)))
    }, timeoutMs)

    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveExit) => {
    const forceKill = setTimeout(() => {
      child.kill('SIGKILL')
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(forceKill)
      resolveExit()
    })
    child.kill('SIGTERM')
  })
}

describe('apps/vault self-contained Tauri daemon bundler & CSP hardening', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-bundle-test-'))
  const outDir = join(workDir, 'out')
  const daemonPath = join(outDir, 'resources', DAEMON_FILENAME)
  const uiDir = join(outDir, 'resources', 'ui')
  const manifestPath = join(outDir, 'resources', MANIFEST_FILENAME)

  beforeAll(() => {
    const buildScript = join(VAULT_DIR, 'build-daemon.ts')
    execFileSync(process.execPath, [buildScript, '--out', outDir, '--no-node-binary'], {
      cwd: VAULT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  })

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true })
  })

  it('produces a single-file ESM daemon with zero foreign imports, zero checkout path leakage, and complete UI assets', () => {
    expect(existsSync(daemonPath)).toBe(true)
    const daemonStat = statSync(daemonPath)
    expect(daemonStat.isFile()).toBe(true)
    if (process.platform !== 'win32') {
      expect(daemonStat.mode & 0o111).not.toBe(0)
    }

    const code = readFileSync(daemonPath, 'utf8')
    expect(code.startsWith(`${SHEBANG}\n`)).toBe(true)

    const scan = scanBundleImports(code)
    expect(scan.names.length).toBeGreaterThan(0)
    expect(foreignBundleImports(scan)).toEqual([])
    expect(scan.computed).toEqual([])
    expect(scan.loaders).toEqual([])

    expect(code).not.toContain(REPO_ROOT)
    expect(code).not.toContain(REPO_ROOT.replace(/\\/g, '/'))
    expect(code).not.toContain(VAULT_DIR)
    expect(code).not.toContain(VAULT_DIR.replace(/\\/g, '/'))

    // --no-node-binary skips staging the host Node binary.
    expect(existsSync(join(outDir, 'binaries'))).toBe(false)

    // Verify all static Vault UI assets were copied identically, plus generated offline viewer.html.
    for (const file of REQUIRED_UI_FILES) {
      const copiedPath = join(uiDir, file)
      expect(existsSync(copiedPath)).toBe(true)
      expect(readFileSync(copiedPath)).toEqual(readFileSync(join(VAULT_DIR, 'ui', file)))
    }
    const viewerPath = join(uiDir, VIEWER_FILENAME)
    expect(existsSync(viewerPath)).toBe(true)
    const viewerHtml = readFileSync(viewerPath, 'utf8')
    expect(viewerHtml).toContain('<!doctype html>')
    expect(viewerHtml).toContain('XP Scapes')
    expect(viewerHtml).toContain('Open a Scape')
    expect(viewerHtml).toContain("default-src 'none'")

    // Verify daemon-manifest.json metadata and SHA-256 digest.
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as DaemonManifest
    const expectedSha = createHash('sha256').update(readFileSync(daemonPath)).digest('hex')
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(manifest.targetTriple).toBe(detectTargetTriple())
    expect(manifest.daemonSha256).toBe(expectedSha)
    expect(manifest.nodeSha256).toBeNull()
    expect(manifest.uiFiles).toEqual([...REQUIRED_UI_FILES, VIEWER_FILENAME].toSorted())
  })

  it('spawns standalone outside the repo, emits valid launchProof readiness JSON, and serves /api/health and Vault UI', async () => {
    const launchSecret = randomBytes(32).toString('hex')
    const homeDir = join(workDir, 'home')

    const child = spawn(process.execPath, [daemonPath], {
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        XPS_VAULT_PORT: '0',
        XPS_VAULT_HOST: '127.0.0.1',
        XPS_VAULT_UI_DIR: uiDir,
        XPS_VAULT_LAUNCH_SECRET: launchSecret,
        XPSCAPES_HOME: homeDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    try {
      const line = await readFirstStdoutLine(child)
      const ready = JSON.parse(line) as ReadinessPayload
      expect(ready.xpscapesVaultReady).toBe(true)
      expect(Number.isInteger(ready.port) && ready.port > 0).toBe(true)

      const expectedProof = createHmac('sha256', launchSecret)
        .update(`xpscapes-vault-ready@${ready.port}`)
        .digest('hex')
      expect(ready.launchProof).toBe(expectedProof)

      const origin = `http://127.0.0.1:${ready.port}`

      const healthRes = await fetch(`${origin}/api/health`)
      expect(healthRes.status).toBe(200)
      const health = (await healthRes.json()) as {
        ok?: boolean
        app?: string
        homeDir?: string
        launchProof?: string
      }
      expect(health).toEqual({
        ok: true,
        app: 'xpscapes-vault@1',
        homeDir,
        launchProof: expectedProof,
      })

      const uiRes = await fetch(`${origin}/`)
      expect(uiRes.status).toBe(200)
      expect(uiRes.headers.get('content-type')).toContain('text/html')
      const csp = uiRes.headers.get('content-security-policy') ?? ''
      expect(csp).toContain("connect-src 'self'")
      expect(csp).toContain("frame-src 'self'")
      expect(csp).toContain("frame-ancestors 'none'")
      expect(uiRes.headers.get('x-frame-options')).toBe('DENY')
      expect(csp).not.toContain('4191')

      const html = await uiRes.text()
      expect(html).toContain('XP SCAPES')
      expect(html).toContain('name="xp-csrf"')
      expect(html).not.toContain('__XP_CSRF_TOKEN__')

      for (const asset of ['/styles.css', '/qr.js', '/app.js']) {
        const assetRes = await fetch(`${origin}${asset}`)
        expect(assetRes.status).toBe(200)
      }

      const viewerRes = await fetch(`${origin}/viewer.html`)
      expect(viewerRes.status).toBe(200)
      expect(viewerRes.headers.get('content-type')).toContain('text/html')
      expect(viewerRes.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      const viewerCsp = viewerRes.headers.get('content-security-policy') ?? ''
      expect(viewerCsp).toContain("default-src 'none'")
      expect(viewerCsp).toContain("frame-ancestors 'self'")
      expect(await viewerRes.text()).toContain('Open a Scape')
    } finally {
      await stopChild(child)
    }
  })

  it('auto-discovers sibling resources/ui when spawned standalone without XPS_VAULT_UI_DIR', async () => {
    const launchSecret = randomBytes(32).toString('hex')
    const homeDir = join(workDir, 'home-auto-ui')

    const child = spawn(process.execPath, [daemonPath], {
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        XPS_VAULT_PORT: '0',
        XPS_VAULT_HOST: '127.0.0.1',
        XPS_VAULT_LAUNCH_SECRET: launchSecret,
        XPSCAPES_HOME: homeDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    try {
      const ready = JSON.parse(await readFirstStdoutLine(child)) as ReadinessPayload
      expect(ready.xpscapesVaultReady).toBe(true)
      const uiRes = await fetch(`http://127.0.0.1:${ready.port}/`)
      expect(uiRes.status).toBe(200)
      expect(await uiRes.text()).toContain('XP SCAPES')
      const viewerRes = await fetch(`http://127.0.0.1:${ready.port}/viewer.html`)
      expect(viewerRes.status).toBe(200)
      expect(viewerRes.headers.get('x-frame-options')).toBe('SAMEORIGIN')
      expect(await viewerRes.text()).toContain('Open a Scape')
    } finally {
      await stopChild(child)
    }
  })

  it('hardens Tauri v2 tauri.conf.json CSP, bundle.resources, bundle.externalBin, and src-tauri/.gitignore', () => {
    const confPath = join(VAULT_DIR, 'desktop', 'src-tauri', 'tauri.conf.json')
    const conf = JSON.parse(readFileSync(confPath, 'utf8')) as {
      $schema?: string
      app?: { security?: { csp?: string } }
      bundle?: { active?: boolean; resources?: string[]; externalBin?: string[] }
    }

    expect(conf.$schema).toBe('https://schema.tauri.app/config/2')
    const csp = conf.app?.security?.csp ?? ''
    expect(csp).toContain("connect-src 'self'")
    expect(csp).not.toContain('127.0.0.1:4191')
    expect(csp).not.toContain('4191')
    expect(conf.bundle?.active).toBe(true)
    expect(conf.bundle?.resources).toEqual(['resources/**/*'])
    expect(conf.bundle?.externalBin).toEqual(['binaries/xpscapes-node'])

    const gitignore = readFileSync(join(VAULT_DIR, 'desktop', 'src-tauri', '.gitignore'), 'utf8')
    expect(gitignore).toMatch(/\/?resources\//)
    expect(gitignore).toMatch(/\/?binaries\//)
    expect(gitignore).toMatch(/\/?target\//)
  })

  it('maps host platforms to Tauri target triples and enforces bundle import/path checks', () => {
    expect(detectTargetTriple('darwin', 'arm64')).toBe('aarch64-apple-darwin')
    expect(detectTargetTriple('darwin', 'x64')).toBe('x86_64-apple-darwin')
    expect(detectTargetTriple('linux', 'x64')).toBe('x86_64-unknown-linux-gnu')
    expect(detectTargetTriple('linux', 'arm64')).toBe('aarch64-unknown-linux-gnu')
    expect(detectTargetTriple('win32', 'x64')).toBe('x86_64-pc-windows-msvc')
    expect(detectTargetTriple('win32', 'arm64')).toBe('aarch64-pc-windows-msvc')
    expect(() => detectTargetTriple('freebsd', 'x64')).toThrow(/Unsupported host platform/)

    expect(() => checkDaemonBundle("import { build } from 'vite'\n", ['/fake/root'])).toThrow(/non-builtin modules/)
    expect(() => checkDaemonBundle('const m = await import(modName)\n', ['/fake/root'])).toThrow(/computed imports/)
    expect(() =>
      checkDaemonBundle("import { createRequire } from 'node:module'\nconst r = createRequire(import.meta.url)\n", [
        '/fake/root',
      ]),
    ).toThrow(/CommonJS loaders/)
    expect(() => checkDaemonBundle('const p = "/fake/root/apps/vault"\n', ['/fake/root'])).toThrow(
      /leaks checkout path/,
    )
  })
})
