import { resolve } from 'node:path'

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
  /** Maximum clock skew allowed on signed `issued` timestamps in milliseconds (default 15 minutes). */
  readonly maxClockSkewMs: number
  /** Per-IP write requests (POST/PUT) allowed per minute; 0 disables rate limiting (default 120). */
  readonly rateLimitPerMinute: number
  readonly tlsCertPath?: string
  readonly tlsKeyPath?: string
  /** Path to the node's Ed25519 private key PEM; MUST reside outside `dataDir`. */
  readonly nodeKeyPath?: string
}

export const DEFAULT_MAX_JSON_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_PACKAGE_BYTES = 256 * 1024 * 1024
export const DEFAULT_MAX_VAULT_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_GIT_PUSH_BYTES = 256 * 1024 * 1024
export const DEFAULT_MAX_CLOCK_SKEW_MS = 15 * 60 * 1000
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120

export function normalizeNodeOrigin(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error(`Invalid XPS_NODE_ORIGIN: ${raw}`)
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/'
  ) {
    throw new Error(`XPS_NODE_ORIGIN must be an HTTP/HTTPS origin without path, query, hash, or credentials: ${raw}`)
  }
  return parsed.origin
}

export function resolveNodeConfig(partial: Partial<NodeConfig> = {}): NodeConfig {
  const rawOrigin = partial.origin ?? process.env.XPS_NODE_ORIGIN
  return {
    dataDir: resolve(partial.dataDir ?? process.env.XPS_NODE_DATA ?? './node-data'),
    host: partial.host ?? process.env.XPS_NODE_HOST ?? '127.0.0.1',
    port: partial.port ?? Number(process.env.XPS_NODE_PORT ?? 4180),
    origin: rawOrigin ? normalizeNodeOrigin(rawOrigin) : undefined,
    corsOrigin: partial.corsOrigin ?? process.env.XPS_NODE_CORS ?? '*',
    maxJsonBytes: partial.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES,
    maxPackageBytes: partial.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES,
    maxVaultBytes: partial.maxVaultBytes ?? DEFAULT_MAX_VAULT_BYTES,
    maxGitPushBytes: partial.maxGitPushBytes ?? DEFAULT_MAX_GIT_PUSH_BYTES,
    requireHardware: partial.requireHardware ?? process.env.XPS_NODE_ALLOW_SOFTWARE_KEYS !== '1',
    maxClockSkewMs: partial.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
    rateLimitPerMinute:
      partial.rateLimitPerMinute ?? Number(process.env.XPS_NODE_RATE_LIMIT ?? DEFAULT_RATE_LIMIT_PER_MINUTE),
    tlsCertPath: partial.tlsCertPath ?? process.env.XPS_NODE_TLS_CERT,
    tlsKeyPath: partial.tlsKeyPath ?? process.env.XPS_NODE_TLS_KEY,
    nodeKeyPath: partial.nodeKeyPath ?? process.env.XPS_NODE_KEY_PATH,
  }
}
