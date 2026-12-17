import { join } from 'node:path'
import { ensurePrivateDir, readJsonIfExists, writePrivateJsonAtomic } from '../../../lib/store.ts'
import type { LocalIdentityConfig, WireLogEntry } from '../_domain/identity.ts'

export class IdentityRepo {
  readonly homeDir: string

  constructor(homeDir: string) {
    this.homeDir = homeDir
    ensurePrivateDir(homeDir)
  }

  private get configPath(): string {
    return join(this.homeDir, 'config.json')
  }

  private get keylogPath(): string {
    return join(this.homeDir, 'keylog.json')
  }

  readConfig(): LocalIdentityConfig {
    return readJsonIfExists<LocalIdentityConfig>(this.configPath) ?? { version: 1 }
  }

  saveConfig(config: LocalIdentityConfig): void {
    writePrivateJsonAtomic(this.configPath, config)
  }

  readKeylog(): WireLogEntry[] | null {
    return readJsonIfExists<WireLogEntry[]>(this.keylogPath)
  }

  saveKeylog(entries: readonly WireLogEntry[]): void {
    writePrivateJsonAtomic(this.keylogPath, entries)
  }
}
