import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import type { OfficialSeedNode } from '@xpscapes/protocol/scope'
import { DEFAULT_LOCAL_NODE_PORT, DesktopConfigStore, resolveDesktopHome } from './lib/config-store.ts'
import {
  applyDesktopHeaders,
  DesktopHttpError,
  readDesktopJsonBody,
  sendDesktopJson,
  verifyDesktopRequest,
} from './lib/security.ts'
import { BenchmarkService } from './modules/benchmark/_services/benchmark-service.ts'
import { resolveActiveNodeTarget, validateNodeModeSelection } from './modules/local-node/_domain/node-mode.ts'
import { LocalNodeController } from './modules/local-node/_services/local-node-controller.ts'
import { StudioService } from './modules/studio-bridge/_services/studio-service.ts'
import { assertAllowedVaultBridgePath, VaultBridge } from './modules/vault-bridge/_services/vault-bridge.ts'

export type DesktopAppOptions = {
  readonly homeDir?: string
  readonly host?: string
  readonly port?: number
  readonly localNodePort?: number
  readonly studioUrl?: string
  readonly probeStudio?: boolean
  readonly uiDir?: string
  readonly repoRoot?: string
  readonly autoStartLocalNode?: boolean
  readonly scryptN?: number
  readonly rustBinaryPath?: string | null
  readonly officialSeedNodes?: readonly OfficialSeedNode[]
}

export type RunningDesktopApp = {
  readonly url: string
  readonly port: number
  readonly homeDir: string
  readonly configPath: string
  readonly csrfToken: string
  readonly vaultPort: number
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
  const csrfToken = randomBytes(32).toString('hex')

  const configStore = new DesktopConfigStore(homeDir, { defaultLocalNodePort })
  const localNode = new LocalNodeController(configStore)
  const studioService = new StudioService({
    configStore,
    repoRoot,
    studioUrl: options.studioUrl,
    probeStudio: options.probeStudio,
  })
  const benchmarkService = new BenchmarkService({
    repoRoot,
    resolveDefaultScapePath: () => studioService.resolveActiveScapePath(),
    rustBinaryPath: options.rustBinaryPath,
  })
  const vaultBridge = await VaultBridge.start({
    homeDir,
    scryptN: options.scryptN,
    ...(options.officialSeedNodes !== undefined ? { officialSeedNodes: options.officialSeedNodes } : {}),
  })

  if (options.autoStartLocalNode !== false && configStore.get().localNodeAutoStart) {
    await localNode.start()
  }

  const indexTemplate = readFileSync(join(uiDir, 'index.html'), 'utf8')
  const stylesCss = readFileSync(join(uiDir, 'styles.css'))
  const appJs = readFileSync(join(uiDir, 'app.js'))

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

  const buildUnifiedStatus = async () => {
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
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applyDesktopHeaders(res)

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

    // Mounted Pillar 2: Embedded @xpscapes/vault bridge (`/vault-api/*`) with strict raw+parsed path allowlist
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

    // Unified Obsidian UI assets (strict CSP, zero inline scripts)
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

    // Unified status across all 4 spaces
    if (req.method === 'GET' && pathname === '/api/desktop/status') {
      sendDesktopJson(res, 200, await buildUnifiedStatus())
      return
    }

    // Explore space: Curated Venues + Public Scapes from the active network target
    if (req.method === 'GET' && pathname === '/api/desktop/explore') {
      sendDesktopJson(res, 200, await localNode.fetchExplore(buildActiveNodeTarget()))
      return
    }

    // Mounted Pillar 1: Built-in Local Node lifecycle & active node mode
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
      const status = await localNode.start({ port: requestedPort, autoStart })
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

    // Mounted Pillar 3: Studio & playback workspace
    if (req.method === 'GET' && pathname === '/api/desktop/studio') {
      sendDesktopJson(res, 200, await studioService.getState())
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

    // Mounted Pillar 4: Dual-engine TypeScript vs Rust benchmark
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
    await localNode.stop()
    await vaultBridge.stop()
    throw error
  }

  const bound = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${bound.port}`,
    port: bound.port,
    homeDir,
    configPath: configStore.configPath,
    csrfToken,
    vaultPort: vaultBridge.port,
    stop: async () => {
      const closed = new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      })
      server.closeIdleConnections()
      while (inflight.size > 0) {
        await Promise.allSettled(inflight)
      }
      await closed
      await localNode.stop()
      await vaultBridge.stop()
    },
  }
}
