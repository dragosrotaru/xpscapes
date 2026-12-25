import { resolve } from 'node:path'
import { nodeOrigin } from '@xpscapes/protocol/node/address'
import type { RootBootstrap } from '@xpscapes/protocol/scope'

export type TrustProxyMode = 'none' | 'forwarded' | 'cloudflare'

export type NodeConfig = {
  readonly dataDir: string
  readonly host: string
  readonly port: number
  /** Public canonical origin reported by /api/v1/health and bound inside signed repo-create & vault-put records. */
  readonly origin?: string
  readonly corsOrigin: string
  readonly maxJsonBytes: number
  readonly maxPackageBytes: number
  readonly maxVaultBytes: number
  readonly maxGitPushBytes: number
  /** Require at least one FIDO2 hardware sk-* suite in registered key logs (default true in production). */
  readonly requireHardware: boolean
  /** Local wait before publishing a guardian recovery, in hours (48 to 72). */
  readonly guardianHoldHours?: number
  /** Maximum clock skew allowed on signed `issued` timestamps in milliseconds (default 15 minutes). */
  readonly maxClockSkewMs: number
  /** Per-IP write requests (POST/PUT) allowed per minute; 0 disables rate limiting (default 120). */
  readonly rateLimitPerMinute: number
  /** Reverse-proxy client-IP trust mode for rate limiting ('none' | 'forwarded' | 'cloudflare'; default 'none'). */
  readonly trustProxy: TrustProxyMode
  readonly tlsCertPath?: string
  readonly tlsKeyPath?: string
  /** Path to the node's Ed25519 private key PEM; MUST reside outside `dataDir`. */
  readonly nodeKeyPath?: string
  /** Require an active operator-signed Friend Hosting Grant (`xpscapes-host-grant@1`) for non-operator writes. */
  readonly requireGrants: boolean
  /** Optional pinned operator `keylog1:<64 hex>` ID (blocks first-come operator takeover on fresh nodes). */
  readonly pinnedOperator?: string
  /** Optional path to external `roots.json` pinning Step 5 root bootstraps; MUST reside outside `dataDir`. */
  readonly rootsPath?: string
  /** Optional in-memory pinned Step 5 root bootstraps (tests only; never read from env). */
  readonly pinnedRoots?: readonly RootBootstrap[]
}

export const DEFAULT_MAX_JSON_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_PACKAGE_BYTES = 256 * 1024 * 1024
export const DEFAULT_MAX_VAULT_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_GIT_PUSH_BYTES = 256 * 1024 * 1024
export const DEFAULT_MAX_CLOCK_SKEW_MS = 15 * 60 * 1000
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120

export function parseTrustProxyMode(raw: string | undefined): TrustProxyMode {
  const normalized = (raw ?? 'none').trim().toLowerCase()
  if (normalized === '' || normalized === 'none') return 'none'
  if (normalized === 'forwarded' || normalized === 'cloudflare') return normalized
  throw new Error(`Invalid XPS_NODE_TRUST_PROXY "${raw}". Expected "none", "forwarded", or "cloudflare".`)
}

function parseNonNegativeInt(raw: number | string | undefined, fallback: number, name: string): number {
  const value = raw === undefined || raw === '' ? fallback : Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${name} "${String(raw)}". Expected a non-negative integer.`)
  }
  return value
}

export function normalizeNodeOrigin(raw: string): string {
  try {
    return nodeOrigin(raw, { allowPlainHttp: true })
  } catch (error) {
    throw new Error(`Invalid XPS_NODE_ORIGIN: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
}

export function configuredGuardianHoldHours(): number | undefined {
  const raw = process.env.XPS_NODE_GUARDIAN_HOLD_HOURS
  return raw === undefined ? undefined : Number(raw)
}

export function resolveNodeConfig(partial: Partial<NodeConfig> = {}): NodeConfig {
  const rawOrigin = partial.origin ?? process.env.XPS_NODE_ORIGIN
  const rawRootsPath = partial.rootsPath ?? process.env.XPS_NODE_ROOTS
  const rootsPath = rawRootsPath && rawRootsPath.length > 0 ? rawRootsPath : undefined
  const pinnedRoots = partial.pinnedRoots
  if (rootsPath !== undefined && pinnedRoots !== undefined) {
    throw new Error('Provide either rootsPath (XPS_NODE_ROOTS) or pinnedRoots, not both.')
  }
  const port = parseNonNegativeInt(partial.port ?? process.env.XPS_NODE_PORT, 4180, 'XPS_NODE_PORT')
  if (port > 65_535) {
    throw new Error(`Invalid XPS_NODE_PORT "${port}". Expected 0..65535.`)
  }
  return {
    dataDir: resolve(partial.dataDir ?? process.env.XPS_NODE_DATA ?? './node-data'),
    host: partial.host ?? process.env.XPS_NODE_HOST ?? '127.0.0.1',
    port,
    origin: rawOrigin ? normalizeNodeOrigin(rawOrigin) : undefined,
    corsOrigin: partial.corsOrigin ?? process.env.XPS_NODE_CORS ?? '*',
    maxJsonBytes: partial.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES,
    maxPackageBytes: partial.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES,
    maxVaultBytes: partial.maxVaultBytes ?? DEFAULT_MAX_VAULT_BYTES,
    maxGitPushBytes: partial.maxGitPushBytes ?? DEFAULT_MAX_GIT_PUSH_BYTES,
    requireHardware: partial.requireHardware ?? process.env.XPS_NODE_ALLOW_SOFTWARE_KEYS !== '1',
    guardianHoldHours: partial.guardianHoldHours ?? configuredGuardianHoldHours(),
    maxClockSkewMs: partial.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
    rateLimitPerMinute: parseNonNegativeInt(
      partial.rateLimitPerMinute ?? process.env.XPS_NODE_RATE_LIMIT,
      DEFAULT_RATE_LIMIT_PER_MINUTE,
      'XPS_NODE_RATE_LIMIT',
    ),
    trustProxy: partial.trustProxy ?? parseTrustProxyMode(process.env.XPS_NODE_TRUST_PROXY),
    tlsCertPath: partial.tlsCertPath ?? process.env.XPS_NODE_TLS_CERT,
    tlsKeyPath: partial.tlsKeyPath ?? process.env.XPS_NODE_TLS_KEY,
    nodeKeyPath: partial.nodeKeyPath ?? process.env.XPS_NODE_KEY_PATH,
    requireGrants: partial.requireGrants ?? process.env.XPS_NODE_REQUIRE_GRANTS === '1',
    pinnedOperator: partial.pinnedOperator ?? process.env.XPS_NODE_OPERATOR,
    rootsPath,
    pinnedRoots,
  }
}
