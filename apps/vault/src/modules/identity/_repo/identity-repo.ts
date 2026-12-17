import { isAbsolute, join } from 'node:path'
import { ensurePrivateDir, readJsonIfExists, writePrivateJsonAtomic } from '../../../lib/store.ts'
import type { LocalIdentityConfig, WireLogEntry } from '../_domain/identity.ts'

type CliIdentityConfig = {
  readonly person: string
  readonly label: string
  readonly primaryKeyPath: string
  readonly backupKeyPath?: string
  readonly pqKeyPath?: string
  readonly nodes: readonly string[]
}

const PERSON_RE = /^keylog1:[0-9a-f]{64}$/

function isCliNodeAddress(value: string): boolean {
  try {
    const parsed = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return false
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
    return true
  } catch {
    return false
  }
}

function normalizeNodeList(defaultNode?: string, existing?: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const candidates = [defaultNode, ...(existing ?? [])]
  for (const raw of candidates) {
    if (!raw?.trim()) continue
    const clean = raw.trim().replace(/\/+$/, '')
    if (!isCliNodeAddress(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out.slice(0, 16)
}

/**
 * Contract 1 shared `$XPSCAPES_HOME` store:
 * - Reads and writes `identity/keylog.json` and strict `identity/config.json` shared with `tooling/cli`.
 * - Falls back to legacy root `keylog.json` / `config.json` and `vault-config.json` when an identity
 *   is still being configured before `person` and an absolute `primaryKeyPath` are both present.
 */
export class IdentityRepo {
  readonly homeDir: string
  readonly identityDir: string

  constructor(homeDir: string) {
    this.homeDir = homeDir
    this.identityDir = join(homeDir, 'identity')
    ensurePrivateDir(homeDir)
    ensurePrivateDir(this.identityDir)
  }

  private get cliConfigPath(): string {
    return join(this.identityDir, 'config.json')
  }

  private get cliKeylogPath(): string {
    return join(this.identityDir, 'keylog.json')
  }

  private get vaultConfigPath(): string {
    return join(this.homeDir, 'vault-config.json')
  }

  private get legacyConfigPath(): string {
    return join(this.homeDir, 'config.json')
  }

  private get legacyKeylogPath(): string {
    return join(this.homeDir, 'keylog.json')
  }

  readConfig(): LocalIdentityConfig {
    const cli = readJsonIfExists<Partial<CliIdentityConfig>>(this.cliConfigPath)
    const fallback =
      readJsonIfExists<LocalIdentityConfig>(this.vaultConfigPath) ??
      readJsonIfExists<LocalIdentityConfig>(this.legacyConfigPath)

    if (cli && typeof cli.person === 'string') {
      const nodes = Array.isArray(cli.nodes) ? cli.nodes.filter((n): n is string => typeof n === 'string') : []
      return {
        version: 1,
        person: cli.person,
        personHex: PERSON_RE.test(cli.person) ? cli.person.slice('keylog1:'.length) : undefined,
        displayName: typeof cli.label === 'string' && cli.label ? cli.label : fallback?.displayName,
        defaultNode: nodes[0] ?? fallback?.defaultNode,
        nodes,
        primaryKeyPath: typeof cli.primaryKeyPath === 'string' ? cli.primaryKeyPath : fallback?.primaryKeyPath,
        backupKeyPath: typeof cli.backupKeyPath === 'string' ? cli.backupKeyPath : fallback?.backupKeyPath,
        pqKeyPath: typeof cli.pqKeyPath === 'string' ? cli.pqKeyPath : fallback?.pqKeyPath,
      }
    }

    return fallback ?? { version: 1 }
  }

  saveConfig(config: LocalIdentityConfig): void {
    const nodes = normalizeNodeList(config.defaultNode, config.nodes)
    const normalized: LocalIdentityConfig = {
      ...config,
      version: 1,
      ...(nodes.length ? { nodes, defaultNode: nodes[0] } : {}),
    }
    writePrivateJsonAtomic(this.vaultConfigPath, normalized)

    // Keep strict Contract 1 `identity/config.json` in sync whenever person + absolute primaryKeyPath exist.
    if (
      normalized.person &&
      PERSON_RE.test(normalized.person) &&
      normalized.primaryKeyPath &&
      isAbsolute(normalized.primaryKeyPath)
    ) {
      const label = (normalized.displayName ?? '').replace(/[\r\n\t]/g, ' ').trim() || 'me'
      const cliConfig: CliIdentityConfig = {
        person: normalized.person,
        label: label.slice(0, 100),
        primaryKeyPath: normalized.primaryKeyPath,
        ...(normalized.backupKeyPath && isAbsolute(normalized.backupKeyPath)
          ? { backupKeyPath: normalized.backupKeyPath }
          : {}),
        ...(normalized.pqKeyPath && isAbsolute(normalized.pqKeyPath) ? { pqKeyPath: normalized.pqKeyPath } : {}),
        nodes,
      }
      writePrivateJsonAtomic(this.cliConfigPath, cliConfig)
    }
  }

  readKeylog(): WireLogEntry[] | null {
    return (
      readJsonIfExists<WireLogEntry[]>(this.cliKeylogPath) ?? readJsonIfExists<WireLogEntry[]>(this.legacyKeylogPath)
    )
  }

  saveKeylog(entries: readonly WireLogEntry[]): void {
    writePrivateJsonAtomic(this.cliKeylogPath, entries)
  }
}
