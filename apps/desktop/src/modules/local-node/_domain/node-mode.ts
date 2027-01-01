import { nodeOrigin } from '@xpscapes/protocol/node/address'
import { OFFICIAL_SEED_NODES, type OfficialSeedNode } from '@xpscapes/protocol/scope'

export type NodeMode = 'official' | 'local' | 'custom'

export type NodeModeInput = {
  readonly mode: unknown
  readonly customUrl?: unknown
}

export type ValidatedNodeMode = {
  readonly mode: NodeMode
  readonly customNodeUrl: string | null
}

export type ActiveNodeTarget = {
  readonly mode: NodeMode
  readonly label: string
  readonly primaryUrl: string | null
  readonly fallbackUrls: readonly string[]
  readonly officialNodes: readonly OfficialSeedNode[]
  readonly customNodeUrl: string | null
}

/**
 * Pure domain validator for switching the XP Scapes App's active network target.
 * Uses `@xpscapes/protocol/node/address` (`nodeOrigin`) so custom URLs follow the exact protocol origin rules.
 */
export function validateNodeModeSelection(
  input: NodeModeInput,
  existingCustomUrl: string | null = null,
): ValidatedNodeMode {
  if (input.mode !== 'official' && input.mode !== 'local' && input.mode !== 'custom') {
    throw new Error('Node mode must be "official", "local", or "custom".')
  }

  if (input.mode === 'custom') {
    const raw = typeof input.customUrl === 'string' ? input.customUrl.trim() : ''
    if (!raw) {
      throw new Error('Provide a custom node URL such as https://node.example.org.')
    }
    const normalized = nodeOrigin(raw)
    return { mode: 'custom', customNodeUrl: normalized }
  }

  let preservedCustom = existingCustomUrl
  if (typeof input.customUrl === 'string' && input.customUrl.trim().length > 0) {
    preservedCustom = nodeOrigin(input.customUrl.trim())
  }
  return { mode: input.mode, customNodeUrl: preservedCustom }
}

export function resolveActiveNodeTarget(options: {
  readonly mode: NodeMode
  readonly customNodeUrl: string | null
  readonly localNodeUrl: string | null
  readonly localNodePort: number
  readonly officialSeedNodes?: readonly OfficialSeedNode[]
}): ActiveNodeTarget {
  const officialNodes = options.officialSeedNodes ?? OFFICIAL_SEED_NODES

  if (options.mode === 'local') {
    const fallbackPort = options.localNodePort > 0 ? options.localNodePort : 4192
    return {
      mode: 'local',
      label: 'My Local Node',
      primaryUrl: options.localNodeUrl ?? `http://127.0.0.1:${fallbackPort}`,
      fallbackUrls: [],
      officialNodes,
      customNodeUrl: options.customNodeUrl,
    }
  }

  if (options.mode === 'custom' && options.customNodeUrl) {
    return {
      mode: 'custom',
      label: 'Custom Node',
      primaryUrl: options.customNodeUrl,
      fallbackUrls: [],
      officialNodes,
      customNodeUrl: options.customNodeUrl,
    }
  }

  const origins = officialNodes.map((n) => n.origin)
  return {
    mode: 'official',
    label: 'Official Nodes (Ulysses + Odysseus)',
    primaryUrl: origins[0] ?? null,
    fallbackUrls: origins.slice(1),
    officialNodes,
    customNodeUrl: options.customNodeUrl,
  }
}
