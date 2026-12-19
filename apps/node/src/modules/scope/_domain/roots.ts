import type { LogState } from '@xpscapes/protocol/keylog'
import { decodeRecord, encodeRecord, type Value } from '@xpscapes/protocol/record'
import type { OwnerPolicy } from '@xpscapes/protocol/release'
import { loadBootstrap, ROOT_FILE_FORM, type RootBootstrap } from '@xpscapes/protocol/scope'

export const MAX_PINNED_ROOTS = 16

export type PinnedRoot = {
  readonly project: string
  readonly branch: string
  readonly chain: string
  readonly first: OwnerPolicy
  readonly logs: readonly LogState[]
  readonly bytes: Uint8Array
  readonly bootstrap: RootBootstrap
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isRecordValue(value: unknown): value is Value {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return true
  }
  if (Array.isArray(value)) {
    return value.every(isRecordValue)
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (!isRecordValue(value[key])) return false
    }
    return true
  }
  return false
}

/** Collision-free key for a validated `(project, branch)` root place (neither name may contain control chars). */
export function rootPlaceKey(project: string, branch: string): string {
  return `${project}\0${branch}`
}

/**
 * Validates an array of 1..16 `RootBootstrap` records:
 * - Each item is a plain object encoded to canonical csexp1 bytes via `encodeRecord` and verified via `loadBootstrap`
 *   (propagating exact protocol refusal messages without rewriting).
 * - Chains (`first.id`) must be in strictly ascending order (`prev.chain < curr.chain`).
 * - At most one pinned root per `(project, branch)` root place.
 */
export async function loadPinnedRootsFromList(roots: readonly RootBootstrap[]): Promise<readonly PinnedRoot[]> {
  if (!Array.isArray(roots)) {
    throw new Error('Pinned roots must be an array.')
  }
  if (roots.length < 1) {
    throw new Error('Pinned roots list must contain at least 1 root.')
  }
  if (roots.length > MAX_PINNED_ROOTS) {
    throw new Error(`Pinned roots list must contain at most ${MAX_PINNED_ROOTS} roots.`)
  }

  let prevChain: string | null = null
  const seenPlaces = new Set<string>()
  const pinned: PinnedRoot[] = []

  for (const item of roots) {
    if (!isPlainObject(item) || !isRecordValue(item)) {
      throw new Error(ROOT_FILE_FORM)
    }
    const bytes = encodeRecord(item)
    const loaded = await loadBootstrap(bytes)
    const chain = loaded.pin.first.id

    if (prevChain !== null) {
      if (chain === prevChain) {
        throw new Error(`Duplicate pinned root chain: ${chain}.`)
      }
      if (!(prevChain < chain)) {
        throw new Error(
          `Pinned roots must be in strictly ascending chain order (${prevChain} must come after ${chain}).`,
        )
      }
    }

    const place = rootPlaceKey(loaded.pin.project, loaded.pin.branch)
    if (seenPlaces.has(place)) {
      throw new Error(`Duplicate pinned root place (${loaded.pin.project}, ${loaded.pin.branch}).`)
    }
    seenPlaces.add(place)
    prevChain = chain

    pinned.push({
      project: loaded.pin.project,
      branch: loaded.pin.branch,
      chain,
      first: loaded.pin.first,
      logs: loaded.logs,
      bytes,
      bootstrap: decodeRecord(bytes) as unknown as RootBootstrap,
    })
  }

  return pinned
}

/**
 * Validates a parsed `roots.json` document of exact shape `{ v: 1, roots: RootBootstrap[] }`.
 */
export async function parseRootsFileJson(raw: unknown): Promise<readonly PinnedRoot[]> {
  if (!isPlainObject(raw)) {
    throw new Error('roots.json must be a JSON object with exact fields "v" and "roots".')
  }
  const keys = Object.keys(raw)
  if (keys.length !== 2 || !Object.hasOwn(raw, 'v') || !Object.hasOwn(raw, 'roots')) {
    throw new Error('roots.json must be a JSON object with exact fields "v" and "roots".')
  }
  if (raw.v !== 1) {
    throw new Error('roots.json field "v" must be 1.')
  }
  if (!Array.isArray(raw.roots)) {
    throw new Error('roots.json field "roots" must be an array.')
  }
  return loadPinnedRootsFromList(raw.roots as readonly RootBootstrap[])
}
