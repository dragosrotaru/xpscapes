import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ensurePrivateDir,
  readJsonIfExists,
  safeVaultJoin,
  writePrivateBytesAtomic,
  writePrivateJsonAtomic,
} from '../../../lib/store.ts'
import type { NodeRegistryDocument } from '../_domain/registry.ts'

export type StoredSignedRegistry = {
  readonly releaseId: string
  readonly releaseSequence: number
  readonly manifest: string
  readonly policyId: string
  readonly registry: NodeRegistryDocument
  readonly importedAt: string
}

export type StoredNodesState = {
  readonly version: 1
  readonly personalNodes: readonly string[]
  readonly signedRegistry: StoredSignedRegistry | null
  readonly updatedAt: string
}

export type CachedExpressionMeta = {
  readonly id: string
  readonly entry: string
  readonly manifest: string
}

export class NodesRepo {
  private readonly statePath: string
  readonly cacheDir: string

  constructor(homeDir: string) {
    const dir = join(homeDir, 'nodes')
    ensurePrivateDir(dir)
    this.statePath = join(dir, 'state.json')
    this.cacheDir = join(homeDir, 'cache', 'expressions')
    ensurePrivateDir(this.cacheDir)
  }

  readState(): StoredNodesState {
    return (
      readJsonIfExists<StoredNodesState>(this.statePath) ?? {
        version: 1,
        personalNodes: [],
        signedRegistry: null,
        updatedAt: new Date(0).toISOString(),
      }
    )
  }

  saveState(state: StoredNodesState): void {
    writePrivateJsonAtomic(this.statePath, state)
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
