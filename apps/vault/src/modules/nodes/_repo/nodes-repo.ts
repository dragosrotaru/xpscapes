import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ensurePrivateDir,
  readJsonIfExists,
  safeVaultJoin,
  writePrivateBytesAtomic,
  writePrivateJsonAtomic,
} from '../../../lib/store.ts'

const MAX_NODES_STATE_BYTES = 2 * 1024 * 1024
const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type StoredNodesState = {
  readonly version: 1
  readonly personalNodes: readonly string[]
  readonly updatedAt: string
}

export type CachedExpressionMeta = {
  readonly id: string
  readonly entry: string
  readonly manifest: string
}

export class NodesRepo {
  readonly homeDir: string
  private readonly statePath: string
  readonly cacheDir: string

  constructor(homeDir: string) {
    this.homeDir = homeDir
    const dir = join(homeDir, 'nodes')
    ensurePrivateDir(dir)
    this.statePath = join(dir, 'state.json')
    this.cacheDir = join(homeDir, 'cache', 'expressions')
    ensurePrivateDir(this.cacheDir)
  }

  readState(): StoredNodesState {
    let info
    try {
      info = lstatSync(this.statePath)
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          version: 1,
          personalNodes: [],
          updatedAt: new Date(0).toISOString(),
        }
      }
      throw error
    }
    if (!info.isFile() || info.size > MAX_NODES_STATE_BYTES) {
      throw new Error('Cannot read saved nodes state file.')
    }
    const rawBytes = readFileSync(this.statePath)
    if (rawBytes.byteLength > MAX_NODES_STATE_BYTES) {
      throw new Error('Saved nodes state file exceeds 2 MiB.')
    }
    const parsed = JSON.parse(EXACT_UTF8.decode(rawBytes)) as {
      personalNodes?: unknown
      updatedAt?: unknown
    }
    const personalNodes = Array.isArray(parsed?.personalNodes)
      ? parsed.personalNodes.filter((item): item is string => typeof item === 'string')
      : []
    const updatedAt = typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString()
    return {
      version: 1,
      personalNodes,
      updatedAt,
    }
  }

  saveState(state: StoredNodesState): void {
    writePrivateJsonAtomic(this.statePath, {
      version: 1,
      personalNodes: [...state.personalNodes],
      updatedAt: state.updatedAt,
    })
  }

  private cachePaths(hex: string): { metaPath: string; pkgPath: string } {
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error(`Invalid closure2 hex digest: ${hex}`)
    }
    return {
      metaPath: safeVaultJoin(this.cacheDir, `${hex}.meta.json`),
      pkgPath: safeVaultJoin(this.cacheDir, `${hex}.scape`),
    }
  }

  readCachedExpression(hex: string): { meta: CachedExpressionMeta; bytes: Uint8Array<ArrayBuffer> } | null {
    const { metaPath, pkgPath } = this.cachePaths(hex)
    if (!existsSync(metaPath) || !existsSync(pkgPath)) return null
    const meta = readJsonIfExists<CachedExpressionMeta>(metaPath)
    if (!meta) return null
    const buf = readFileSync(pkgPath)
    const ab = new ArrayBuffer(buf.byteLength)
    const bytes = new Uint8Array(ab)
    bytes.set(buf)
    return { meta, bytes }
  }

  writeCachedExpression(hex: string, meta: CachedExpressionMeta, bytes: Uint8Array): void {
    const { metaPath, pkgPath } = this.cachePaths(hex)
    writePrivateBytesAtomic(pkgPath, bytes)
    writePrivateJsonAtomic(metaPath, meta)
  }
}
