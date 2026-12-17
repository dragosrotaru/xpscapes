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
  readonly tlsCertPath?: string
  readonly tlsKeyPath?: string
}

export const DEFAULT_MAX_JSON_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_PACKAGE_BYTES = 256 * 1024 * 1024
export const DEFAULT_MAX_VAULT_BYTES = 64 * 1024 * 1024
export const DEFAULT_MAX_GIT_PUSH_BYTES = 256 * 1024 * 1024
export const DEFAULT_MAX_CLOCK_SKEW_MS = 15 * 60 * 1000

export function resolveNodeConfig(partial: Partial<NodeConfig> = {}): NodeConfig {
  return {
    dataDir: resolve(partial.dataDir ?? process.env.XPS_NODE_DATA ?? './node-data'),
    host: partial.host ?? process.env.XPS_NODE_HOST ?? '127.0.0.1',
    port: partial.port ?? Number(process.env.XPS_NODE_PORT ?? 4180),
    origin: partial.origin ?? process.env.XPS_NODE_ORIGIN,
    corsOrigin: partial.corsOrigin ?? process.env.XPS_NODE_CORS ?? '*',
    maxJsonBytes: partial.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES,
    maxPackageBytes: partial.maxPackageBytes ?? DEFAULT_MAX_PACKAGE_BYTES,
    maxVaultBytes: partial.maxVaultBytes ?? DEFAULT_MAX_VAULT_BYTES,
    maxGitPushBytes: partial.maxGitPushBytes ?? DEFAULT_MAX_GIT_PUSH_BYTES,
    requireHardware: partial.requireHardware ?? process.env.XPS_NODE_ALLOW_SOFTWARE_KEYS !== '1',
    maxClockSkewMs: partial.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS,
    tlsCertPath: partial.tlsCertPath ?? process.env.XPS_NODE_TLS_CERT,
    tlsKeyPath: partial.tlsKeyPath ?? process.env.XPS_NODE_TLS_KEY,
  }
}
