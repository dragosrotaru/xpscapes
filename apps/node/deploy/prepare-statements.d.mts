import type { NodeRegistryDocument, NodeRegistryEntry } from '@xpscapes/protocol/node/registry'
import type { RootBootstrap } from '@xpscapes/protocol/scope'
import type { SoftwareRelease } from '@xpscapes/protocol/software'

export type RootsFileDocument = {
  readonly v: 1
  readonly roots: readonly RootBootstrap[]
}

export type BuildSoftwareStatementOptions = {
  readonly artifactPath: string
  readonly filename?: string
  readonly version: string
  readonly sequence: number | string
  readonly issued?: string
  readonly product?: string
  readonly platform?: string
  readonly id?: string
  readonly now?: Date
}

export type NodeRegistryInputEntry = {
  readonly nodeKey: string
  readonly originHint: string
  readonly operator: string
  readonly operatorStatement: string
  readonly roles: readonly string[]
  readonly region: string
  readonly since?: string
  readonly expires?: string
}

export type BuildNodeRegistryStatementOptions = {
  readonly nodes: readonly NodeRegistryInputEntry[]
  readonly sequence: number | string
  readonly issued?: string
  readonly ttlDays?: number | string
  readonly now?: Date
  readonly allowPlainHttp?: boolean
  readonly clampEntryExpires?: boolean
}

export function buildRootsFile(bootstrapInput: RootBootstrap | readonly RootBootstrap[]): Promise<RootsFileDocument>

export function buildSoftwareStatement(options: BuildSoftwareStatementOptions): SoftwareRelease

export function probeLiveNode(
  origin: string,
  options?: { readonly fetchImpl?: typeof fetch; readonly now?: Date; readonly allowPlainHttp?: boolean },
): Promise<Required<NodeRegistryEntry>>

export function buildNodeRegistryStatement(options: BuildNodeRegistryStatementOptions): NodeRegistryDocument

export function runCli(argv?: readonly string[]): Promise<number>
