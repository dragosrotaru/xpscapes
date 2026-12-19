import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve, sep } from 'node:path'
import type { RootBootstrap } from '@xpscapes/protocol/scope'
import { loadPinnedRootsFromList, parseRootsFileJson, rootPlaceKey, type PinnedRoot } from '../_domain/roots.ts'

const MAX_SYMLINK_HOPS = 40

function isInsideOrEqual(candidate: string, base: string): boolean {
  if (candidate === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return candidate.startsWith(prefix)
}

function resolveRealPath(absPath: string, depth = 0): string {
  try {
    return realpathSync(absPath)
  } catch {
    if (depth < MAX_SYMLINK_HOPS) {
      try {
        if (lstatSync(absPath).isSymbolicLink()) {
          const linkTarget = readlinkSync(absPath)
          return resolveRealPath(resolve(dirname(absPath), linkTarget), depth + 1)
        }
      } catch {
        // Not a symlink; continue walking ancestors.
      }
    }
    let current = absPath
    const tail: string[] = []
    for (;;) {
      const parent = dirname(current)
      if (parent === current) {
        return absPath
      }
      tail.unshift(basename(current))
      current = parent
      try {
        const realAncestor = realpathSync(current)
        return resolve(realAncestor, ...tail)
      } catch {
        if (depth < MAX_SYMLINK_HOPS) {
          try {
            if (lstatSync(current).isSymbolicLink()) {
              const linkTarget = readlinkSync(current)
              return resolveRealPath(resolve(dirname(current), linkTarget, ...tail), depth + 1)
            }
          } catch {
            // Keep walking up until an existing ancestor is found.
          }
        }
      }
    }
  }
}

/**
 * Asserts that `targetPath` lies strictly OUTSIDE `dataDir`, checking both lexical `resolve(...)` containment
 * and filesystem `realpathSync` (including dangling symlinks) so symlinks into `dataDir` cannot bypass the guard.
 */
export function assertOutsideDataDir(targetPath: string, dataDir: string, label: string): string {
  if (!targetPath || !targetPath.trim()) {
    throw new Error(`${label} must be a non-empty file path.`)
  }
  const absData = resolve(dataDir)
  const absTarget = resolve(targetPath)
  if (isInsideOrEqual(absTarget, absData)) {
    throw new Error(`${label} (${absTarget}) must reside OUTSIDE dataDir (${absData}).`)
  }
  const realData = resolveRealPath(absData)
  const realTarget = resolveRealPath(absTarget)
  if (isInsideOrEqual(realTarget, realData)) {
    throw new Error(`${label} (${absTarget}) resolves inside dataDir (${absData}); it must reside OUTSIDE dataDir.`)
  }
  return absTarget
}

export type RootsServiceLoadOptions = {
  readonly dataDir: string
  readonly rootsPath?: string
  readonly pinnedRoots?: readonly RootBootstrap[]
}

/**
 * Immutable startup-only store of pinned Step 5 root bootstraps loaded from external `roots.json`
 * (`XPS_NODE_ROOTS`, strictly outside `dataDir`) or in-memory test `pinnedRoots`.
 * No HTTP request can mutate or pin a root.
 */
export class RootsService {
  private readonly roots: readonly PinnedRoot[]
  private readonly byChain: ReadonlyMap<string, PinnedRoot>
  private readonly byPlace: ReadonlyMap<string, PinnedRoot>

  private constructor(roots: readonly PinnedRoot[]) {
    this.roots = Object.freeze([...roots])
    this.byChain = new Map(roots.map((root) => [root.chain, root]))
    this.byPlace = new Map(roots.map((root) => [rootPlaceKey(root.project, root.branch), root]))
  }

  static async load(options: RootsServiceLoadOptions): Promise<RootsService> {
    const hasRootsPath = typeof options.rootsPath === 'string' && options.rootsPath.length > 0
    const hasPinnedRoots = options.pinnedRoots !== undefined
    if (hasRootsPath && hasPinnedRoots) {
      throw new Error('Provide either rootsPath (XPS_NODE_ROOTS) or pinnedRoots, not both.')
    }
    if (!hasRootsPath && !hasPinnedRoots) {
      return new RootsService([])
    }
    if (hasRootsPath) {
      const resolvedPath = assertOutsideDataDir(options.rootsPath!, options.dataDir, 'XPS_NODE_ROOTS')
      let text: string
      try {
        text = readFileSync(resolvedPath, 'utf8')
      } catch (error) {
        throw new Error(
          `Failed to read XPS_NODE_ROOTS (${resolvedPath}): ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text) as unknown
      } catch (error) {
        throw new Error(
          `Invalid JSON in XPS_NODE_ROOTS (${resolvedPath}): ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }
      const roots = await parseRootsFileJson(parsed)
      return new RootsService(roots)
    }
    const roots = await loadPinnedRootsFromList(options.pinnedRoots!)
    return new RootsService(roots)
  }

  listRoots(): readonly PinnedRoot[] {
    return this.roots
  }

  hasAnyRoots(): boolean {
    return this.roots.length > 0
  }

  getByChain(chain: string): PinnedRoot | null {
    return this.byChain.get(chain) ?? null
  }

  getByPlace(project: string, branch: string): PinnedRoot | null {
    if (project.includes('\0') || branch.includes('\0')) return null
    return this.byPlace.get(rootPlaceKey(project, branch)) ?? null
  }

  getByBootstrapBytes(bytes: Uint8Array): PinnedRoot | null {
    for (const root of this.roots) {
      if (root.bytes.byteLength === bytes.byteLength && root.bytes.every((byte, idx) => byte === bytes[idx])) {
        return root
      }
    }
    return null
  }
}
