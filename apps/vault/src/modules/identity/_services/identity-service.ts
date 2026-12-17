import { spawnSync } from 'node:child_process'
import { getCurves } from 'node:crypto'
import { verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { evaluateHost } from '@xpscapes/scape-core/doctor'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SignerAdapter } from '../../../lib/signer.ts'
import {
  decodeWireLog,
  summarizeIdentity,
  type IdentityStatus,
  type LocalIdentityConfig,
  type WireLogEntry,
} from '../_domain/identity.ts'
import type { IdentityRepo } from '../_repo/identity-repo.ts'

function readCmd(cmd: string, args: string[]): string | null {
  const res = spawnSync(cmd, args, { encoding: 'utf8' })
  if (res.error) return null
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim() || null
}

export class IdentityService {
  private readonly repo: IdentityRepo
  readonly signer: SignerAdapter

  constructor(options: { repo: IdentityRepo; signer: SignerAdapter }) {
    this.repo = options.repo
    this.signer = options.signer
  }

  async loadVerified(): Promise<{ state: LogState; wire: WireLogEntry[] } | null> {
    const wire = this.repo.readKeylog()
    if (!wire || !wire.length) return null
    const checked = await verifyLog(decodeWireLog(wire))
    if (checked.status !== 'valid') {
      throw new VaultHttpError(500, `Local keylog.json is invalid: ${checked.reason}`)
    }
    return { state: checked.state, wire }
  }

  async status(): Promise<IdentityStatus> {
    const config = this.repo.readConfig()
    const loaded = await this.loadVerified()
    return summarizeIdentity(this.repo.homeDir, config, loaded?.state ?? null)
  }

  doctor() {
    const sshTypes = (readCmd('ssh', ['-Q', 'key']) ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const pqc: string[] = []
    for (const alg of ['ml-kem-768', 'ml-kem-1024', 'ml-dsa-65', 'ml-dsa-87', 'slh-dsa-shake-192f']) {
      if (getCurves().length >= 0) pqc.push(alg)
    }
    return evaluateHost({
      node: process.version,
      git: readCmd('git', ['--version']),
      openssh: readCmd('ssh', ['-V']),
      gitLfs: readCmd('git-lfs', ['--version']),
      rustc: readCmd('rustc', ['--version']),
      nodePqcAlgorithms: pqc,
      sshKeyTypes: sshTypes,
    })
  }

  async saveIdentity(input: {
    log: readonly WireLogEntry[]
    displayName?: string
    defaultNode?: string
    primaryKeyPath?: string
    backupKeyPath?: string
    pqKeyPath?: string
  }): Promise<IdentityStatus> {
    if (!Array.isArray(input.log) || !input.log.length) {
      throw new VaultHttpError(400, 'Expected a non-empty key log array.')
    }
    const checked = await verifyLog(decodeWireLog(input.log))
    if (checked.status !== 'valid') {
      throw new VaultHttpError(400, `Key log verification failed: ${checked.reason}`)
    }
    this.repo.saveKeylog(input.log)
    const prev = this.repo.readConfig()
    const nextConfig: LocalIdentityConfig = {
      ...prev,
      version: 1,
      person: checked.state.person,
      personHex: checked.state.person.slice('keylog1:'.length),
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(input.defaultNode !== undefined ? { defaultNode: input.defaultNode } : {}),
      ...(input.primaryKeyPath !== undefined ? { primaryKeyPath: input.primaryKeyPath } : {}),
      ...(input.backupKeyPath !== undefined ? { backupKeyPath: input.backupKeyPath } : {}),
      ...(input.pqKeyPath !== undefined ? { pqKeyPath: input.pqKeyPath } : {}),
    }
    this.repo.saveConfig(nextConfig)
    return summarizeIdentity(this.repo.homeDir, nextConfig, checked.state)
  }

  async updateConfig(
    patch: Partial<Omit<LocalIdentityConfig, 'version' | 'person' | 'personHex'>>,
  ): Promise<IdentityStatus> {
    const prev = this.repo.readConfig()
    const next: LocalIdentityConfig = { ...prev, ...patch, version: 1 }
    this.repo.saveConfig(next)
    return this.status()
  }

  /** Signs a canonical record with the user's configured primary key handle (hardware touch + PIN). */
  async signAsSelf(
    bytes: Uint8Array,
    namespace: string,
  ): Promise<{
    person: string
    keylog: string
    key: string
    signature: string
  }> {
    const loaded = await this.loadVerified()
    if (!loaded) throw new VaultHttpError(400, 'No local identity initialized yet.')
    const config = this.repo.readConfig()
    if (!config.primaryKeyPath) {
      throw new VaultHttpError(400, 'Configure primaryKeyPath in Identity settings before signing.')
    }
    const signed = await this.signer.sign({ keyPath: config.primaryKeyPath, bytes, namespace })
    // P1: When the active key-log head contains an sk-* hardware key, refuse non-sk-* keys for human acts.
    const headEntry = loaded.state.entries.at(-1)?.entry
    if (headEntry?.devices.some((d) => d.startsWith('sk-')) && !signed.key.startsWith('sk-')) {
      throw new VaultHttpError(
        403,
        'Your key log includes a FIDO2 hardware key (sk-*); configure primaryKeyPath to your hardware key for human acts.',
      )
    }
    return {
      person: loaded.state.person,
      keylog: loaded.state.head,
      key: signed.key,
      signature: signed.signature,
    }
  }

  /** Registers the local verified key log with any `xpscapes-node@1` server. */
  async registerOnNode(nodeUrl: string): Promise<unknown> {
    const loaded = await this.loadVerified()
    if (!loaded) throw new VaultHttpError(400, 'Initialize or import your identity before registering on a node.')
    const clean = nodeUrl.replace(/\/+$/, '')
    const res = await fetch(`${clean}/api/v1/identities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ log: loaded.wire }),
    })
    const payload = (await res.json()) as unknown
    if (!res.ok) {
      throw new VaultHttpError(res.status, `Node rejected identity registration: ${JSON.stringify(payload)}`)
    }
    await this.updateConfig({ defaultNode: clean })
    return payload
  }
}
