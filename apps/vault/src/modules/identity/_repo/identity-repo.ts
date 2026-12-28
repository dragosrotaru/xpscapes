import { isAbsolute, join } from 'node:path'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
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

function normalizeNodeList(defaultNode?: string, existing?: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const candidates = [defaultNode, ...(existing ?? [])]
  for (const raw of candidates) {
    if (!raw?.trim()) continue
    let clean: string
    try {
      clean = normalizeVaultNodeOrigin(raw)
    } catch {
      continue
    }
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out.slice(0, 16)
}

/**
 * Contract 1 shared `$XPSCAPES_HOME` store:
 * Reads and writes `identity/keylog.json` and strict `identity/config.json` shared with `tooling/cli`,
 * plus `vault-config.json` while a local identity is still being initialized.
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

  readConfig(): LocalIdentityConfig {
    const cli = readJsonIfExists<Partial<CliIdentityConfig>>(this.cliConfigPath)
    const fallback = readJsonIfExists<LocalIdentityConfig>(this.vaultConfigPath)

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
        ...(typeof fallback?.passkeyCredentialId === 'string'
          ? { passkeyCredentialId: fallback.passkeyCredentialId }
          : {}),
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
    return readJsonIfExists<WireLogEntry[]>(this.cliKeylogPath)
  }

  saveKeylog(entries: readonly WireLogEntry[]): void {
    writePrivateJsonAtomic(this.cliKeylogPath, entries)
  }
}
