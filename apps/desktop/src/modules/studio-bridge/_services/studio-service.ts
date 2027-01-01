import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pack } from '@xpscapes/scape-core/package'
import { inventoryDirectory } from '@xpscapes/scape-core/scape/inventory'
import { readSelection } from '@xpscapes/scape-core/selection'
import type { DesktopConfigStore } from '../../../lib/config-store.ts'
import { MAX_RECENT_STUDIO_FOLDERS } from '../../../lib/config-store.ts'
import { DesktopHttpError } from '../../../lib/security.ts'
import { summarizeScapeFolder, type ScapeFolderSummary } from '../_domain/scape-folder.ts'

export type StudioServerStatus = {
  readonly url: string
  readonly running: boolean
  readonly managed: boolean
  readonly managedFolder: string | null
  readonly folderMismatch: boolean
  readonly outputUrl: string
  readonly remoteUrl: string
}

export type StudioState = {
  readonly activeFolder: ScapeFolderSummary | null
  readonly folders: readonly ScapeFolderSummary[]
  readonly studioServer: StudioServerStatus
  readonly viewerUrl: string
  readonly viewerAvailable: boolean
}

export type PackedActiveScape = {
  readonly path: string
  readonly title: string
  readonly manifestDigest: string
  readonly packageBytes: number
  readonly fileCount: number
  readonly scapeBase64?: string
}

const DEFAULT_STUDIO_URL = 'http://127.0.0.1:5175'
const MAX_SCAPE_PAL_BYTES = 64 * 1024
const MAX_BASE64_PACKAGE_BYTES = 32 * 1024 * 1024
const STUDIO_START_TIMEOUT_MS = 15_000
const STUDIO_POLL_INTERVAL_MS = 150
const STUDIO_STOP_GRACE_MS = 3_000
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

/**
 * Validates `studioUrl` (`XPS_STUDIO_URL`) so UI `.href` links and CSP `frame-src` can never receive
 * `javascript:` or remote origins. Permits only loopback `http:` / `https:` URLs with no credentials,
 * query string, or fragment.
 */
export function normalizeStudioUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) {
    throw new Error('Studio URL must be a valid loopback http:// or https:// address.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid Studio URL "${raw}".`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Studio URL must use http:// or https://, got "${parsed.protocol}".`)
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Studio URL must point to loopback (127.0.0.1, localhost, or [::1]), refusing "${parsed.hostname}".`,
    )
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Studio URL must not include credentials, query strings, or fragments.')
  }
  return parsed.origin
}

/**
 * Safely reads `scape.pal` without following symlinks or blocking on FIFOs, capped at 64 KiB.
 * Returns `{ text }` or `{ error }` for user-facing 400 responses.
 */
export function readBoundedScapePal(
  folderPath: string,
): { text: string; error?: undefined } | { text: null; error: string } {
  const abs = resolve(folderPath)
  const dirStat = lstatSync(abs, { throwIfNoEntry: false })
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { text: null, error: 'Folder does not exist or is a symbolic link.' }
  }
  const scapePalPath = join(abs, 'scape.pal')
  const fileStat = lstatSync(scapePalPath, { throwIfNoEntry: false })
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return { text: null, error: 'Folder does not contain a plain scape.pal file.' }
  }
  if (fileStat.size > MAX_SCAPE_PAL_BYTES) {
    return { text: null, error: `scape.pal exceeds the ${MAX_SCAPE_PAL_BYTES} byte limit.` }
  }
  let fd: number
  try {
    fd = openSync(scapePalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return { text: null, error: 'Could not open scape.pal safely.' }
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) {
      return { text: null, error: 'scape.pal is not a regular file.' }
    }
    if (info.size > MAX_SCAPE_PAL_BYTES) {
      return { text: null, error: `scape.pal exceeds the ${MAX_SCAPE_PAL_BYTES} byte limit.` }
    }
    const bytes = readFileSync(fd)
    if (bytes.byteLength > MAX_SCAPE_PAL_BYTES) {
      return { text: null, error: `scape.pal exceeds the ${MAX_SCAPE_PAL_BYTES} byte limit.` }
    }
    return { text: UTF8_DECODER.decode(bytes) }
  } catch {
    return { text: null, error: 'scape.pal is not valid UTF-8.' }
  } finally {
    closeSync(fd)
  }
}

function inspectFolderOnDisk(folderPath: string): ScapeFolderSummary {
  const abs = resolve(folderPath)
  const read = readBoundedScapePal(abs)
  if (read.text === null) {
    const summary = summarizeScapeFolder(abs, null, null)
    return { ...summary, error: read.error }
  }
  const inventory = inventoryDirectory(abs)
  return summarizeScapeFolder(abs, read.text, inventory)
}

async function probeLocalUrl(url: string, timeoutMs = 250): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'error', signal: controller.signal })
    try {
      await res.body?.cancel()
    } catch {
      // Ignore cancel errors
    }
    return res.status >= 200 && res.status < 500
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function terminateChild(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  const exited = new Promise<void>((resolveExit) => {
    proc.once('exit', () => resolveExit())
  })
  try {
    proc.kill('SIGTERM')
  } catch {
    return
  }
  const timer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Ignore already-dead process
      }
    }
  }, STUDIO_STOP_GRACE_MS)
  try {
    await exited
  } finally {
    clearTimeout(timer)
  }
}

export type StudioLaunchCommand = {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
}

export type StudioServiceOptions = {
  readonly configStore: DesktopConfigStore
  readonly repoRoot: string
  readonly studioUrl?: string
  readonly probeStudio?: boolean
  /** Optional override for automated tests to launch a lightweight local stub server. */
  readonly studioCommand?: StudioLaunchCommand
}

export class StudioService {
  private readonly configStore: DesktopConfigStore
  private readonly repoRoot: string
  private readonly defaultStarterPath: string | null
  private readonly studioUrl: string
  private readonly probeStudio: boolean
  private readonly viewerDistPath: string
  private readonly studioCommand?: StudioLaunchCommand
  private managedProc: ChildProcess | null = null
  private managedFolder: string | null = null
  private pending: Promise<void> = Promise.resolve()

  constructor(options: StudioServiceOptions) {
    this.configStore = options.configStore
    this.repoRoot = resolve(options.repoRoot)
    const starterCandidate = resolve(this.repoRoot, 'examples', 'first-light')
    this.defaultStarterPath = existsSync(join(starterCandidate, 'scape.pal')) ? starterCandidate : null
    this.studioUrl = normalizeStudioUrl(options.studioUrl ?? process.env.XPS_STUDIO_URL ?? DEFAULT_STUDIO_URL)
    this.probeStudio = options.probeStudio ?? true
    this.viewerDistPath = resolve(this.repoRoot, 'apps', 'player', 'dist', 'viewer.html')
    this.studioCommand = options.studioCommand
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pending.then(fn, fn)
    this.pending = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  getStudioOrigin(): string {
    return this.studioUrl
  }

  getDefaultStarterPath(): string | null {
    return this.defaultStarterPath
  }

  resolveActiveScapePath(): string | null {
    const config = this.configStore.get()
    if (config.activeStudioFolder && readBoundedScapePal(config.activeStudioFolder).text !== null) {
      return config.activeStudioFolder
    }
    return this.defaultStarterPath
  }

  private resolveLaunchCommand(): { command: string; args: string[]; cwd: string } {
    const parsed = new URL(this.studioUrl)
    const host = parsed.hostname === '::1' || parsed.hostname === '[::1]' ? '127.0.0.1' : parsed.hostname
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')

    if (this.studioCommand) {
      return {
        command: this.studioCommand.command,
        args: [...this.studioCommand.args],
        cwd: this.studioCommand.cwd ?? this.repoRoot,
      }
    }

    const playerDir = resolve(this.repoRoot, 'apps', 'player')
    const viteJsCandidates = [
      join(playerDir, 'node_modules', 'vite', 'bin', 'vite.js'),
      join(this.repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
    ]
    for (const candidate of viteJsCandidates) {
      if (existsSync(candidate)) {
        return {
          command: process.execPath,
          args: [candidate, '--host', host, '--port', port, '--strictPort'],
          cwd: playerDir,
        }
      }
    }

    const viteBinCandidates = [
      join(playerDir, 'node_modules', '.bin', 'vite'),
      join(this.repoRoot, 'node_modules', '.bin', 'vite'),
    ]
    for (const candidate of viteBinCandidates) {
      if (existsSync(candidate)) {
        return {
          command: candidate,
          args: ['--host', host, '--port', port, '--strictPort'],
          cwd: playerDir,
        }
      }
    }

    throw new DesktopHttpError(
      400,
      'Live Studio Vite server was not found in apps/player. Run pnpm install in the repository root first.',
    )
  }

  async startStudio(options: { readonly restart?: boolean } = {}): Promise<StudioState> {
    return this.enqueue(async () => {
      if (options.restart && this.managedProc) {
        const prev = this.managedProc
        this.managedProc = null
        this.managedFolder = null
        await terminateChild(prev)
      }

      // Attach cleanly if Studio is already responding on the configured loopback URL.
      if (await probeLocalUrl(this.studioUrl, 350)) {
        return this.buildState(true)
      }

      // Clean up any dead handle before spawning.
      if (this.managedProc) {
        const stale = this.managedProc
        this.managedProc = null
        this.managedFolder = null
        await terminateChild(stale)
      }

      const launch = this.resolveLaunchCommand()
      const activeFolderPath = this.resolveActiveScapePath()
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (activeFolderPath) {
        env.XPSCAPES_SCAPE = activeFolderPath
      }

      const child = spawn(launch.command, launch.args, {
        cwd: launch.cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      let stderrTail = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1000)
      })
      child.stdout?.resume()

      let earlyExitError: string | null = null
      child.once('error', (err) => {
        earlyExitError = err.message
      })
      child.once('exit', (code, signal) => {
        if (this.managedProc === child) {
          this.managedProc = null
          this.managedFolder = null
        }
        if (earlyExitError === null) {
          earlyExitError = `Studio process exited before becoming ready (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`
        }
      })

      const deadline = Date.now() + STUDIO_START_TIMEOUT_MS
      let ready = false
      while (Date.now() < deadline) {
        if (earlyExitError !== null) break
        if (await probeLocalUrl(this.studioUrl, 300)) {
          ready = true
          break
        }
        await sleep(STUDIO_POLL_INTERVAL_MS)
      }

      if (!ready) {
        await terminateChild(child)
        const detail = stderrTail.trim() ? ` ${stderrTail.trim().split('\n').at(-1)}` : ''
        throw new DesktopHttpError(
          502,
          `${earlyExitError ?? `Studio server did not respond on ${this.studioUrl} within 15s.`}${detail}`,
        )
      }

      this.managedProc = child
      this.managedFolder = activeFolderPath
      return this.buildState(true)
    })
  }

  async stopStudio(): Promise<StudioState> {
    return this.enqueue(async () => {
      const current = this.managedProc
      this.managedProc = null
      this.managedFolder = null
      if (current) {
        await terminateChild(current)
      }
      return this.getState()
    })
  }

  private buildState(studioRunning: boolean): StudioState {
    const config = this.configStore.get()
    const seen = new Set<string>()
    const candidatePaths: string[] = []

    const pushPath = (p: string | null) => {
      if (!p) return
      const abs = resolve(p)
      if (!seen.has(abs)) {
        seen.add(abs)
        candidatePaths.push(abs)
      }
    }

    pushPath(config.activeStudioFolder)
    for (const folder of config.studioFolders) pushPath(folder)
    pushPath(this.defaultStarterPath)

    const folders = candidatePaths.map((p) => inspectFolderOnDisk(p))
    const activePath = this.resolveActiveScapePath()
    const activeFolder =
      (activePath ? folders.find((f) => f.path === activePath) : undefined) ?? folders.find((f) => f.valid) ?? null

    const managed =
      this.managedProc !== null && this.managedProc.exitCode === null && this.managedProc.signalCode === null
    const managedFolder = managed ? this.managedFolder : null
    const folderMismatch = Boolean(managed && managedFolder && activeFolder && managedFolder !== activeFolder.path)

    return {
      activeFolder,
      folders,
      studioServer: {
        url: this.studioUrl,
        running: studioRunning,
        managed,
        managedFolder,
        folderMismatch,
        outputUrl: `${this.studioUrl}/output.html`,
        remoteUrl: `${this.studioUrl}/remote.html`,
      },
      viewerUrl: '/vault-api/viewer.html',
      viewerAvailable: existsSync(this.viewerDistPath),
    }
  }

  async getState(): Promise<StudioState> {
    const managedAlive =
      this.managedProc !== null && this.managedProc.exitCode === null && this.managedProc.signalCode === null
    const studioRunning = managedAlive || this.probeStudio ? await probeLocalUrl(this.studioUrl, 250) : false
    return this.buildState(studioRunning)
  }

  async openFolder(rawPath: string): Promise<StudioState> {
    const trimmed = rawPath.trim()
    if (!trimmed) {
      throw new DesktopHttpError(400, 'Provide a local Scape folder path.')
    }
    if (/[\0\r\n]/.test(trimmed)) {
      throw new DesktopHttpError(400, 'Folder path contains invalid control characters.')
    }
    const abs = resolve(trimmed)
    const summary = inspectFolderOnDisk(abs)
    if (!summary.valid) {
      throw new DesktopHttpError(400, summary.error ?? 'Selected folder is not a valid Scape directory.')
    }

    const existing = this.configStore.get().studioFolders
    const nextFolders = [abs, ...existing.filter((p) => p !== abs)].slice(0, MAX_RECENT_STUDIO_FOLDERS)
    this.configStore.update({
      activeStudioFolder: abs,
      studioFolders: nextFolders,
    })

    return this.getState()
  }

  async packActiveFolder(
    options: { readonly path?: string; readonly includeBytes?: boolean } = {},
  ): Promise<PackedActiveScape> {
    let targetPath: string | null
    if (options.path !== undefined) {
      if (/[\0\r\n]/.test(options.path)) {
        throw new DesktopHttpError(400, 'Folder path contains invalid control characters.')
      }
      targetPath = resolve(options.path)
    } else {
      targetPath = this.resolveActiveScapePath()
    }
    if (!targetPath) {
      throw new DesktopHttpError(400, 'No active local Scape folder is configured.')
    }
    const summary = inspectFolderOnDisk(targetPath)
    if (!summary.valid) {
      throw new DesktopHttpError(400, summary.error ?? 'Active folder is not a valid Scape.')
    }
    let files: Map<string, Uint8Array<ArrayBuffer>>
    let packed: Awaited<ReturnType<typeof pack>>
    try {
      const inventory = inventoryDirectory(targetPath)
      const selection = [...inventory.entry, ...inventory.media].filter((p) => !inventory.unplayable.includes(p))
      files = readSelection(targetPath, selection)
      packed = await pack(files)
    } catch (error) {
      throw new DesktopHttpError(400, error instanceof Error ? error.message : 'Could not pack Scape folder.')
    }

    const includeBytes = options.includeBytes === true
    if (includeBytes && packed.data.byteLength > MAX_BASE64_PACKAGE_BYTES) {
      throw new DesktopHttpError(
        413,
        `Packed Scape (${packed.data.byteLength} bytes) exceeds the ${MAX_BASE64_PACKAGE_BYTES} byte inline transfer limit.`,
      )
    }

    return {
      path: targetPath,
      title: summary.title,
      manifestDigest: packed.id,
      packageBytes: packed.data.byteLength,
      fileCount: files.size,
      ...(includeBytes
        ? {
            scapeBase64: Buffer.from(packed.data.buffer, packed.data.byteOffset, packed.data.byteLength).toString(
              'base64',
            ),
          }
        : {}),
    }
  }
}
