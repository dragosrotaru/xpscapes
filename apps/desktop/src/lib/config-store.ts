import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { nodeOrigin } from '@xpscapes/protocol/node/address'
import type { NodeMode } from '../modules/local-node/_domain/node-mode.ts'

export const DEFAULT_LOCAL_NODE_PORT = 4192
export const MAX_RECENT_STUDIO_FOLDERS = 12

export type DesktopConfig = {
  readonly version: 1
  readonly nodeMode: NodeMode
  readonly customNodeUrl: string | null
  readonly localNodePort: number
  readonly localNodeAutoStart: boolean
  readonly activeStudioFolder: string | null
  readonly studioFolders: readonly string[]
}

export function resolveDesktopHome(override?: string): string {
  return resolve(override ?? process.env.XPSCAPES_HOME ?? join(homedir(), '.xpscapes'))
}

/** Ensures directory exists with strict 0700 permissions and refuses symlinks. */
export function ensurePrivateDir(dir: string): void {
  const existing = lstatSync(dir, { throwIfNoEntry: false })
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Refusing non-directory or symbolic link at private path: ${dir}`)
    }
    chmodSync(dir, 0o700)
    return
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const created = lstatSync(dir)
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Refusing non-directory or symbolic link at private path: ${dir}`)
  }
  chmodSync(dir, 0o700)
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  ensurePrivateDir(dirname(filePath))
  const existing = lstatSync(filePath, { throwIfNoEntry: false })
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to overwrite symlink or non-file config: ${filePath}`)
  }
  const payload = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8')
  const temp = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`
  try {
    writeFileSync(temp, payload, { mode: 0o600, flag: 'wx' })
    chmodSync(temp, 0o600)
    renameSync(temp, filePath)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 65_535
}

function sanitizeConfig(raw: unknown, defaultLocalNodePort: number): DesktopConfig {
  const base: DesktopConfig = {
    version: 1,
    nodeMode: 'official',
    customNodeUrl: null,
    localNodePort: defaultLocalNodePort,
    localNodeAutoStart: false,
    activeStudioFolder: null,
    studioFolders: [],
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const obj = raw as Record<string, unknown>

  const mode =
    obj.nodeMode === 'official' || obj.nodeMode === 'local' || obj.nodeMode === 'custom' ? obj.nodeMode : 'official'

  let customNodeUrl: string | null = null
  if (typeof obj.customNodeUrl === 'string' && obj.customNodeUrl.trim().length > 0) {
    try {
      customNodeUrl = nodeOrigin(obj.customNodeUrl.trim())
    } catch {
      customNodeUrl = null
    }
  }

  const effectiveMode: NodeMode = mode === 'custom' && customNodeUrl === null ? 'official' : mode
  const localNodePort = isValidPort(obj.localNodePort) ? obj.localNodePort : defaultLocalNodePort
  const localNodeAutoStart = obj.localNodeAutoStart === true

  const folders: string[] = []
  if (Array.isArray(obj.studioFolders)) {
    for (const item of obj.studioFolders) {
      if (typeof item === 'string' && item.trim().length > 0 && !/[\0\r\n]/.test(item)) {
        const normalized = resolve(item.trim())
        if (!folders.includes(normalized)) folders.push(normalized)
        if (folders.length >= MAX_RECENT_STUDIO_FOLDERS) break
      }
    }
  }

  const activeStudioFolder =
    typeof obj.activeStudioFolder === 'string' &&
    obj.activeStudioFolder.trim().length > 0 &&
    !/[\0\r\n]/.test(obj.activeStudioFolder)
      ? resolve(obj.activeStudioFolder.trim())
      : null

  return {
    version: 1,
    nodeMode: effectiveMode,
    customNodeUrl,
    localNodePort,
    localNodeAutoStart,
    activeStudioFolder,
    studioFolders: folders,
  }
}

export class DesktopConfigStore {
  readonly homeDir: string
  readonly desktopDir: string
  readonly configPath: string
  private readonly defaultLocalNodePort: number
  private current: DesktopConfig

  constructor(homeDir: string, options: { readonly defaultLocalNodePort?: number } = {}) {
    this.homeDir = resolve(homeDir)
    this.desktopDir = join(this.homeDir, 'desktop')
    this.configPath = join(this.desktopDir, 'config.json')
    this.defaultLocalNodePort = options.defaultLocalNodePort ?? DEFAULT_LOCAL_NODE_PORT
    ensurePrivateDir(this.homeDir)
    ensurePrivateDir(this.desktopDir)
    this.current = this.loadFromDisk()
  }

  private loadFromDisk(): DesktopConfig {
    if (!existsSync(this.configPath)) {
      const stat = lstatSync(this.configPath, { throwIfNoEntry: false })
      if (stat?.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link at desktop config path: ${this.configPath}`)
      }
      const initial = sanitizeConfig(null, this.defaultLocalNodePort)
      writePrivateJsonAtomic(this.configPath, initial)
      return initial
    }
    const stat = lstatSync(this.configPath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing symbolic link or non-file at desktop config path: ${this.configPath}`)
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as unknown
      return sanitizeConfig(parsed, this.defaultLocalNodePort)
    } catch {
      const fallback = sanitizeConfig(null, this.defaultLocalNodePort)
      writePrivateJsonAtomic(this.configPath, fallback)
      return fallback
    }
  }

  get(): DesktopConfig {
    return this.current
  }

  update(patch: Partial<Omit<DesktopConfig, 'version'>>): DesktopConfig {
    const next = sanitizeConfig({ ...this.current, ...patch }, this.defaultLocalNodePort)
    writePrivateJsonAtomic(this.configPath, next)
    this.current = next
    return next
  }
}
