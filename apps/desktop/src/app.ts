import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import type { OfficialSeedNode } from '@xpscapes/protocol/scope'
import { DEFAULT_LOCAL_NODE_PORT, DesktopConfigStore, resolveDesktopHome } from './lib/config-store.ts'
import {
  applyDesktopHeaders,
  applyEmbeddedVaultHeaders,
  DesktopHttpError,
  readDesktopJsonBody,
  sendDesktopJson,
  verifyDesktopRequest,
} from './lib/security.ts'
import { BenchmarkService } from './modules/benchmark/_services/benchmark-service.ts'
import { DocsService } from './modules/docs/_services/docs-service.ts'
import { LOCAL_PROMPT_ID_RE } from './modules/ecosystem/_domain/ecosystem.ts'
import { EcosystemService } from './modules/ecosystem/_services/ecosystem-service.ts'
import { resolveActiveNodeTarget, validateNodeModeSelection } from './modules/local-node/_domain/node-mode.ts'
import { LocalNodeController } from './modules/local-node/_services/local-node-controller.ts'
import { StudioService, type StudioLaunchCommand } from './modules/studio-bridge/_services/studio-service.ts'
import {
  assertAllowedVaultBridgePath,
  assertSafeEmbeddedVaultPath,
  renderEmbeddedVaultHtml,
  VaultBridge,
} from './modules/vault-bridge/_services/vault-bridge.ts'

export type DesktopAppOptions = {
  readonly homeDir?: string
  readonly host?: string
  readonly port?: number
  readonly localNodePort?: number
  readonly studioUrl?: string
  readonly probeStudio?: boolean
  readonly studioCommand?: StudioLaunchCommand
  readonly uiDir?: string
  readonly vaultUiDir?: string
  readonly repoRoot?: string
  readonly autoStartLocalNode?: boolean
  readonly scryptN?: number
  readonly rustBinaryPath?: string | null
  readonly officialSeedNodes?: readonly OfficialSeedNode[]
  readonly launchSecret?: string
}

export type RunningDesktopApp = {
  readonly url: string
  readonly port: number
  readonly homeDir: string
  readonly configPath: string
  readonly csrfToken: string
  readonly vaultPort: number
  readonly launchProof?: string
  stop(): Promise<void>
}

function resolveDefaultUiDir(): string {
  const bundled = join(import.meta.dirname, 'ui')
  if (existsSync(join(bundled, 'index.html'))) return bundled
  return join(import.meta.dirname, '..', 'ui')
}

function resolveDefaultRepoRoot(): string {
  return resolve(import.meta.dirname, '..', '..', '..')
}

function resolveVaultUiDir(repoRoot: string, override?: string): string {
  if (override) return resolve(override)
  const candidates = [
    join(import.meta.dirname, 'vault-ui'),
    resolve(repoRoot, 'apps', 'vault', 'ui'),
    resolve(import.meta.dirname, '..', '..', 'vault', 'ui'),
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'index.html'))) return candidate
  }
  return resolve(repoRoot, 'apps', 'vault', 'ui')
}

export async function startDesktopApp(options: DesktopAppOptions = {}): Promise<RunningDesktopApp> {
  const requestedHost = (options.host ?? process.env.XPS_DESKTOP_HOST ?? '127.0.0.1').trim().toLowerCase()
  if (requestedHost !== '127.0.0.1' && requestedHost !== 'localhost') {
    throw new Error(`XP Scapes Desktop must bind strictly to loopback (127.0.0.1), refusing host "${requestedHost}".`)
  }
  const bindHost = '127.0.0.1'
  const port = options.port ?? Number(process.env.XPS_DESKTOP_PORT ?? 4195)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid XPS_DESKTOP_PORT "${port}". Expected 0..65535.`)
  }

  const defaultLocalNodePort =
    options.localNodePort ?? Number(process.env.XPS_DESKTOP_LOCAL_NODE_PORT ?? DEFAULT_LOCAL_NODE_PORT)
  if (!Number.isSafeInteger(defaultLocalNodePort) || defaultLocalNodePort < 0 || defaultLocalNodePort > 65_535) {
    throw new Error(`Invalid XPS_DESKTOP_LOCAL_NODE_PORT "${defaultLocalNodePort}". Expected 0..65535.`)
  }

  const homeDir = resolveDesktopHome(options.homeDir)
  const repoRoot = resolve(options.repoRoot ?? resolveDefaultRepoRoot())
  const uiDir = options.uiDir ?? resolveDefaultUiDir()
  const vaultUiDir = resolveVaultUiDir(repoRoot, options.vaultUiDir)
  const csrfToken = randomBytes(32).toString('hex')
  const launchSecret = options.launchSecret ?? process.env.XPS_DESKTOP_LAUNCH_SECRET
  let launchProof: string | undefined

  const configStore = new DesktopConfigStore(homeDir, { defaultLocalNodePort })
  const studioService = new StudioService({
    configStore,
    repoRoot,
    studioUrl: options.studioUrl,
    probeStudio: options.probeStudio,
    studioCommand: options.studioCommand,
  })
  const benchmarkService = new BenchmarkService({
    repoRoot,
    resolveDefaultScapePath: () => studioService.resolveActiveScapePath(),
    rustBinaryPath: options.rustBinaryPath,
  })
  const localNode = new LocalNodeController(configStore, {
    findRustBinary: () => benchmarkService.findRustBinary(),
  })
  const ecosystemService = new EcosystemService({
    desktopDir: configStore.desktopDir,
    localNode,
    resolveActiveFolder: () => studioService.resolveActiveScapePath(),
  })
  const docsService = new DocsService(repoRoot)
  const vaultBridge = await VaultBridge.start({
    homeDir,
    scryptN: options.scryptN,
    ...(options.officialSeedNodes !== undefined ? { officialSeedNodes: options.officialSeedNodes } : {}),
  })

  if (options.autoStartLocalNode !== false && configStore.get().localNodeAutoStart) {
    await localNode.start()
  }

  const studioOrigin = studioService.getStudioOrigin()

  const indexTemplate = readFileSync(join(uiDir, 'index.html'), 'utf8')
  const stylesCss = readFileSync(join(uiDir, 'styles.css'))
  const appJs = readFileSync(join(uiDir, 'app.js'))

  // Embedded Vault UI assets read directly from disk (never fetched from Vault with Vault's internal CSRF token).
  const vaultIndexTemplate = readFileSync(join(vaultUiDir, 'index.html'), 'utf8')
  const vaultStylesCss = readFileSync(join(vaultUiDir, 'styles.css'))
  const vaultQrJs = readFileSync(join(vaultUiDir, 'qr.js'))
  const vaultAppJs = readFileSync(join(vaultUiDir, 'app.js'))

  const buildActiveNodeTarget = () => {
    const cfg = configStore.get()
    return resolveActiveNodeTarget({
      mode: cfg.nodeMode,
      customNodeUrl: cfg.customNodeUrl,
      localNodeUrl: localNode.getRunningUrl(),
      localNodePort: cfg.localNodePort,
      officialSeedNodes: options.officialSeedNodes,
    })
  }

  const buildAppStatus = async () => {
    const [vaultSummary, localNodeStatus, studioState] = await Promise.all([
      vaultBridge.getSummary(),
      localNode.getStatus(),
      studioService.getState(),
    ])
    return {
      ok: true,
      app: 'xpscapes-desktop@1',
      homeDir,
      configPath: configStore.configPath,
      activeNode: buildActiveNodeTarget(),
      localNode: localNodeStatus,
      vault: vaultSummary,
      studio: studioState,
      engine: benchmarkService.getEngineStatus(),
      activeTryPrompt: ecosystemService.getActiveTryPrompt(),
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyDesktopHeaders(res, studioOrigin)

    if (!verifyDesktopRequest(req, csrfToken)) {
      sendDesktopJson(res, 403, { error: 'Forbidden: invalid local Host, Origin, Sec-Fetch-Site, or X-XP-Token.' })
      return
    }

    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl

    let url: URL
    try {
      url = new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      throw new DesktopHttpError(400, 'Malformed request URL.')
    }
    const pathname = url.pathname

    // Mounted Pillar 2 (API-only bridge): `/vault-api/*` remains strictly locked down (no static HTML/JS).
    if (rawPath === '/vault-api' || rawPath.startsWith('/vault-api/')) {
      const rawStripped = rawPath.slice('/vault-api'.length) || '/'
      const safeRaw = assertAllowedVaultBridgePath(rawStripped)
      const parsedStripped = pathname.slice('/vault-api'.length) || '/'
      if (parsedStripped !== safeRaw) {
        throw new DesktopHttpError(400, 'Invalid Vault bridge path.')
      }
      await vaultBridge.forwardRequest(req, res, safeRaw, url.search)
      return
    }

    // Mounted Pillar 2 (Full Native Space 3 UI): `/embedded-vault/*`
    // Serves Vault static assets directly from disk with Desktop's CSRF token (Vault's internal token never leaves server).
    if (rawPath === '/embedded-vault' || rawPath.startsWith('/embedded-vault/')) {
      const rawStripped = rawPath.slice('/embedded-vault'.length) || '/'
      const safeRaw = assertSafeEmbeddedVaultPath(rawStripped)
      const parsedStripped = pathname.slice('/embedded-vault'.length) || '/'
      if (parsedStripped !== safeRaw) {
        throw new DesktopHttpError(400, 'Invalid embedded Vault path.')
      }

      if (req.method === 'GET' && (safeRaw === '/' || safeRaw === '/index.html')) {
        const html = Buffer.from(renderEmbeddedVaultHtml(vaultIndexTemplate, csrfToken), 'utf8')
        applyEmbeddedVaultHeaders(res)
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.byteLength,
        })
        res.end(html)
        return
      }
      if (req.method === 'GET' && safeRaw === '/styles.css') {
        applyEmbeddedVaultHeaders(res)
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': vaultStylesCss.byteLength,
        })
        res.end(vaultStylesCss)
        return
      }
      if (req.method === 'GET' && safeRaw === '/qr.js') {
        applyEmbeddedVaultHeaders(res)
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': vaultQrJs.byteLength,
        })
        res.end(vaultQrJs)
        return
      }
      if (req.method === 'GET' && safeRaw === '/app.js') {
        applyEmbeddedVaultHeaders(res)
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': vaultAppJs.byteLength,
        })
        res.end(vaultAppJs)
        return
      }

      // Forward `/embedded-vault/viewer.html` and `/embedded-vault/api/*` through the exact allowlist + CSRF translator.
      const allowedForward = assertAllowedVaultBridgePath(safeRaw)
      await vaultBridge.forwardRequest(req, res, allowedForward, url.search)
      return
    }

    // XP Scapes Obsidian UI assets (strict CSP, zero inline scripts)
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = Buffer.from(indexTemplate.replace('__XP_CSRF_TOKEN__', csrfToken), 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(html)
      return
    }
    if (req.method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Content-Length': stylesCss.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(stylesCss)
      return
    }
    if (req.method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': appJs.byteLength,
        'Cache-Control': 'no-store',
      })
      res.end(appJs)
      return
    }

    // Health + optional HMAC launch proof for native Tauri v2 sidecar handshake
    if (req.method === 'GET' && pathname === '/api/desktop/health') {
      sendDesktopJson(res, 200, {
        ok: true,
        app: 'xpscapes-desktop@1',
        ...(launchProof ? { launchProof } : {}),
      })
      return
    }

    // App status across all spaces
    if (req.method === 'GET' && pathname === '/api/desktop/status') {
      sendDesktopJson(res, 200, await buildAppStatus())
      return
    }

    // Space 4: Built-in Docs & Manifesto served from single-source repoRoot/docs/
    if (req.method === 'GET' && pathname === '/api/desktop/docs') {
      sendDesktopJson(res, 200, { docs: docsService.list() })
      return
    }
    if (req.method === 'GET' && rawPath.startsWith('/api/desktop/docs/')) {
      const rawId = rawPath.slice('/api/desktop/docs/'.length)
      if (!rawId || rawId.includes('/') || rawId.includes('\\') || /%(?:2e|2f|5c|00)/i.test(rawId)) {
        throw new DesktopHttpError(400, 'Invalid document identifier.')
      }
      const parsedId = pathname.slice('/api/desktop/docs/'.length)
      if (parsedId !== rawId) {
        throw new DesktopHttpError(400, 'Invalid document identifier.')
      }
      sendDesktopJson(res, 200, docsService.read(rawId))
      return
    }

    // Space 1: Explore Curated Venues + Public Scapes & In-App Verified Player
    if (req.method === 'GET' && pathname === '/api/desktop/explore') {
      sendDesktopJson(res, 200, await localNode.fetchExplore(buildActiveNodeTarget()))
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/explore/open-scape') {
      const body = await readDesktopJsonBody(req)
      sendDesktopJson(res, 200, await localNode.openExploreScape(buildActiveNodeTarget(), body))
      return
    }

    // Space 2: Library (Subscribed Venue Channels + Node /api/v1/packages + Local Lockfile Attribution Roll-up)
    if (req.method === 'GET' && pathname === '/api/desktop/library') {
      sendDesktopJson(res, 200, await ecosystemService.fetchLibrary(buildActiveNodeTarget()))
      return
    }

    // Space 3: Prompts (Private Local Notebook + Channel Prompts + 1-Click Studio "Try" Handoff)
    if (req.method === 'GET' && pathname === '/api/desktop/prompts') {
      sendDesktopJson(res, 200, await ecosystemService.fetchPrompts(buildActiveNodeTarget()))
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/prompts') {
      const body = await readDesktopJsonBody(req)
      const created = await ecosystemService.createLocalPrompt(body)
      sendDesktopJson(res, 201, { prompt: created })
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/prompts/try') {
      const body = await readDesktopJsonBody(req)
      const activeTry = ecosystemService.stageTryPrompt(body)
      sendDesktopJson(res, 200, { ok: true, activeTry })
      return
    }
    if (req.method === 'DELETE' && pathname === '/api/desktop/prompts/try') {
      ecosystemService.clearTryPrompt()
      sendDesktopJson(res, 200, { ok: true, activeTry: null })
      return
    }
    if (req.method === 'DELETE' && rawPath.startsWith('/api/desktop/prompts/')) {
      const rawId = rawPath.slice('/api/desktop/prompts/'.length)
      if (!rawId || rawId.includes('/') || rawId.includes('\\') || /%(?:2e|2f|5c|00)/i.test(rawId)) {
        throw new DesktopHttpError(400, 'Invalid prompt identifier.')
      }
      const parsedId = pathname.slice('/api/desktop/prompts/'.length)
      if (parsedId !== rawId || !LOCAL_PROMPT_ID_RE.test(parsedId)) {
        throw new DesktopHttpError(400, 'Invalid prompt identifier.')
      }
      const deleted = await ecosystemService.deleteLocalPrompt(parsedId)
      if (!deleted) {
        throw new DesktopHttpError(404, 'Prompt not found in local notebook.')
      }
      sendDesktopJson(res, 200, { ok: true, id: parsedId })
      return
    }

    // Space 4: Built-in Local Node lifecycle (TypeScript + Rust engines) & active node mode
    if (req.method === 'POST' && pathname === '/api/desktop/local-node/start') {
      const body = await readDesktopJsonBody(req)
      let requestedPort: number | undefined
      if (body.port !== undefined) {
        if (typeof body.port !== 'number' || !Number.isSafeInteger(body.port)) {
          throw new DesktopHttpError(400, 'port must be an integer.')
        }
        requestedPort = body.port
      }
      const autoStart = typeof body.autoStart === 'boolean' ? body.autoStart : undefined
      const status = await localNode.start({ port: requestedPort, autoStart, engine: body.engine })
      sendDesktopJson(res, 200, { localNode: status, activeNode: buildActiveNodeTarget() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/local-node/stop') {
      await readDesktopJsonBody(req)
      const status = await localNode.stop()
      sendDesktopJson(res, 200, { localNode: status, activeNode: buildActiveNodeTarget() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/node-mode') {
      const body = await readDesktopJsonBody(req)
      let validated
      try {
        validated = validateNodeModeSelection(
          { mode: body.mode, customUrl: body.customUrl },
          configStore.get().customNodeUrl,
        )
      } catch (error) {
        throw new DesktopHttpError(400, error instanceof Error ? error.message : 'Invalid node mode selection.')
      }
      configStore.update({
        nodeMode: validated.mode,
        customNodeUrl: validated.customNodeUrl,
      })
      sendDesktopJson(res, 200, {
        activeNode: buildActiveNodeTarget(),
        localNode: await localNode.getStatus(),
      })
      return
    }

    // Space 2: Embedded Live Studio & Rig Patchbay
    if (req.method === 'GET' && pathname === '/api/desktop/studio') {
      sendDesktopJson(res, 200, await studioService.getState())
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/studio/start') {
      const body = await readDesktopJsonBody(req)
      sendDesktopJson(res, 200, await studioService.startStudio({ restart: body.restart === true }))
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/studio/stop') {
      await readDesktopJsonBody(req)
      sendDesktopJson(res, 200, await studioService.stopStudio())
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/studio/open') {
      const body = await readDesktopJsonBody(req)
      if (typeof body.path !== 'string') {
        throw new DesktopHttpError(400, 'Provide a string "path" to open a Scape folder.')
      }
      sendDesktopJson(res, 200, await studioService.openFolder(body.path))
      return
    }
    if (req.method === 'POST' && pathname === '/api/desktop/studio/pack-active') {
      const body = await readDesktopJsonBody(req)
      const overridePath = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined
      const includeBytes = body.includeBytes === true
      sendDesktopJson(res, 200, await studioService.packActiveFolder({ path: overridePath, includeBytes }))
      return
    }

    // Space 4: Dual-engine TypeScript vs Rust benchmark
    if (req.method === 'POST' && pathname === '/api/desktop/benchmark') {
      const body = await readDesktopJsonBody(req)
      const scapePath = typeof body.scapePath === 'string' && body.scapePath.trim() ? body.scapePath.trim() : undefined
      let iterations: number | undefined
      if (body.iterations !== undefined) {
        if (typeof body.iterations !== 'number') {
          throw new DesktopHttpError(400, 'iterations must be a number.')
        }
        iterations = body.iterations
      }
      sendDesktopJson(res, 200, await benchmarkService.run({ scapePath, iterations }))
      return
    }

    throw new DesktopHttpError(404, 'Not found.')
  }

  const inflight = new Set<Promise<void>>()
  const server = createServer((req, res) => {
    const task = handleRequest(req, res).catch((error: unknown) => {
      if (res.writableEnded) return
      if (error instanceof DesktopHttpError) {
        sendDesktopJson(res, error.status, { error: error.message })
        return
      }
      process.stderr.write(
        `xpscapes-desktop internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      )
      sendDesktopJson(res, 500, { error: 'Internal desktop error.' })
    })
    inflight.add(task)
    void task.finally(() => {
      inflight.delete(task)
    })
  })

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(port, bindHost, () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
  } catch (error) {
    await studioService.stopStudio()
    await localNode.stop()
    await vaultBridge.stop()
    throw error
  }

  const bound = server.address() as AddressInfo
  if (launchSecret && launchSecret.trim().length > 0) {
    launchProof = createHmac('sha256', launchSecret.trim()).update(`xpscapes-desktop-ready@${bound.port}`).digest('hex')
  }

  return {
    url: `http://127.0.0.1:${bound.port}`,
    port: bound.port,
    homeDir,
    configPath: configStore.configPath,
    csrfToken,
    vaultPort: vaultBridge.port,
    ...(launchProof ? { launchProof } : {}),
    stop: async () => {
      const closed = new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      })
      server.closeIdleConnections()
      while (inflight.size > 0) {
        await Promise.allSettled(inflight)
      }
      await closed
      await studioService.stopStudio()
      await localNode.stop()
      await vaultBridge.stop()
    },
  }
}
