import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, safeJoin, writeBytesAtomic } from '../../../lib/atomic-fs.ts'
import { parseVaultId } from '../_domain/vault-auth.ts'

export class VaultRepo {
  readonly dir: string

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'vault')
    ensureDir(join(this.dir, 'cipher1'))
    ensureDir(join(this.dir, 'env1'))
  }

  private pathFor(id: string): string {
    const { prefix, hex } = parseVaultId(id)
    return safeJoin(this.dir, prefix, `${hex}.bin`)
  }

  exists(id: string): boolean {
    return existsSync(this.pathFor(id))
  }

  get(id: string): Uint8Array | null {
    const file = this.pathFor(id)
    if (!existsSync(file)) return null
    return new Uint8Array(readFileSync(file))
  }

  put(id: string, bytes: Uint8Array): void {
    writeBytesAtomic(this.pathFor(id), bytes, 0o644)
  }

  delete(id: string): boolean {
    const file = this.pathFor(id)
    if (!existsSync(file)) return false
    rmSync(file, { force: true })
    return true
  }

  count(): number {
    let total = 0
    for (const sub of ['cipher1', 'env1']) {
      const folder = join(this.dir, sub)
      if (!existsSync(folder)) continue
      for (const f of readdirSync(folder)) {
        if (/^[0-9a-f]{64}\.bin$/.test(f)) total += 1
      }
    }
    return total
  }
}
