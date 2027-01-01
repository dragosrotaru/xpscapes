import { existsSync, lstatSync, readFileSync } from 'node:fs'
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
  readonly scapeBase64: string
}

const DEFAULT_STUDIO_URL = 'http://127.0.0.1:5175'

function inspectFolderOnDisk(folderPath: string): ScapeFolderSummary {
  const abs = resolve(folderPath)
  const dirStat = lstatSync(abs, { throwIfNoEntry: false })
  if (!dirStat || !dirStat.isDirectory()) {
    return summarizeScapeFolder(abs, null, null)
  }
  const scapePalPath = join(abs, 'scape.pal')
  const fileStat = lstatSync(scapePalPath, { throwIfNoEntry: false })
  if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink()) {
    return summarizeScapeFolder(abs, null, null)
  }
  const scapePalText = readFileSync(scapePalPath, 'utf8')
  const inventory = inventoryDirectory(abs)
  return summarizeScapeFolder(abs, scapePalText, inventory)
}

async function probeLocalUrl(url: string, timeoutMs = 250): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'HEAD', signal: controller.signal })
    return res.status >= 200 && res.status < 500
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export type StudioServiceOptions = {
  readonly configStore: DesktopConfigStore
  readonly repoRoot: string
  readonly studioUrl?: string
  readonly probeStudio?: boolean
}

export class StudioService {
  private readonly configStore: DesktopConfigStore
  private readonly defaultStarterPath: string | null
  private readonly studioUrl: string
  private readonly probeStudio: boolean
  private readonly viewerDistPath: string

  constructor(options: StudioServiceOptions) {
    this.configStore = options.configStore
    const starterCandidate = resolve(options.repoRoot, 'examples', 'first-light')
    this.defaultStarterPath = existsSync(join(starterCandidate, 'scape.pal')) ? starterCandidate : null
    this.studioUrl = (options.studioUrl ?? process.env.XPS_STUDIO_URL ?? DEFAULT_STUDIO_URL).replace(/\/+$/, '')
    this.probeStudio = options.probeStudio ?? true
    this.viewerDistPath = resolve(options.repoRoot, 'apps', 'player', 'dist', 'viewer.html')
  }

  getDefaultStarterPath(): string | null {
    return this.defaultStarterPath
  }

  resolveActiveScapePath(): string | null {
    const config = this.configStore.get()
    if (config.activeStudioFolder && existsSync(join(config.activeStudioFolder, 'scape.pal'))) {
      return config.activeStudioFolder
    }
    return this.defaultStarterPath
  }

  async getState(): Promise<StudioState> {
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

    const studioRunning = this.probeStudio ? await probeLocalUrl(this.studioUrl, 250) : false

    return {
      activeFolder,
      folders,
      studioServer: {
        url: this.studioUrl,
        running: studioRunning,
        outputUrl: `${this.studioUrl}/output.html`,
        remoteUrl: `${this.studioUrl}/remote.html`,
      },
      viewerUrl: '/vault-api/viewer.html',
      viewerAvailable: existsSync(this.viewerDistPath),
    }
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

  async packActiveFolder(overridePath?: string): Promise<PackedActiveScape> {
    const targetPath = overridePath ? resolve(overridePath) : this.resolveActiveScapePath()
    if (!targetPath) {
      throw new DesktopHttpError(400, 'No active local Scape folder is configured.')
    }
    const summary = inspectFolderOnDisk(targetPath)
    if (!summary.valid) {
      throw new DesktopHttpError(400, summary.error ?? 'Active folder is not a valid Scape.')
    }
    const inventory = inventoryDirectory(targetPath)
    const selection = [...inventory.entry, ...inventory.media].filter((p) => !inventory.unplayable.includes(p))
    const files = readSelection(targetPath, selection)
    const packed = await pack(files)
    return {
      path: targetPath,
      title: summary.title,
      manifestDigest: packed.id,
      packageBytes: packed.data.byteLength,
      fileCount: files.size,
      scapeBase64: Buffer.from(packed.data.buffer, packed.data.byteOffset, packed.data.byteLength).toString('base64'),
    }
  }
}
