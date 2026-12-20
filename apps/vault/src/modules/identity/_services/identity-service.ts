import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { keyLine, verifyLog, type LogState } from '@xpscapes/protocol/keylog'
import { headHasHardwareDevice, isHardwareSuite } from '@xpscapes/protocol/suites'
import { evaluateHost } from '@xpscapes/scape-core/doctor'
import { hasMacosFido2Support, resolveHostBinary, resolveSsh, resolveSshKeygen } from '../../../lib/host-bins.ts'
import { fetchVaultNodeJson } from '../../../lib/node-fetch.ts'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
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

const PQC_CANDIDATES = ['ml-kem-1024', 'ml-dsa-65', 'ml-dsa-87', 'slh-dsa-shake-192f'] as const
let cachedSupportedPqc: readonly string[] | null = null

function probeSupportedPqcAlgorithms(): readonly string[] {
  if (cachedSupportedPqc) return cachedSupportedPqc
  const supported: string[] = []
  for (const alg of PQC_CANDIDATES) {
    try {
      ;(generateKeyPairSync as unknown as (type: string) => unknown)(alg)
      supported.push(alg)
    } catch {
      // Algorithm genuinely unavailable in this Node/OpenSSL runtime
    }
  }
  cachedSupportedPqc = supported
  return supported
}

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
    const sshBin = resolveSsh()
    const keygenBin = resolveSshKeygen()
    const gitBin = resolveHostBinary('git')
    const gitLfsBin = resolveHostBinary('git-lfs')
    const rustcBin = resolveHostBinary('rustc')
    const sshTypes = (readCmd(sshBin, ['-Q', 'key']) ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    return evaluateHost({
      node: process.version,
      git: readCmd(gitBin, ['--version']),
      openssh: readCmd(sshBin, ['-V']),
      gitLfs: readCmd(gitLfsBin, ['--version']),
      rustc: readCmd(rustcBin, ['--version']),
      nodePqcAlgorithms: [...probeSupportedPqcAlgorithms()],
      sshKeyTypes: sshTypes,
      sshFidoProvider: hasMacosFido2Support(keygenBin),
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
    const normalizedNode =
      input.defaultNode !== undefined && input.defaultNode.trim()
        ? normalizeVaultNodeOrigin(input.defaultNode)
        : input.defaultNode
    this.repo.saveKeylog(input.log)
    const prev = this.repo.readConfig()
    const nextConfig: LocalIdentityConfig = {
      ...prev,
      version: 1,
      person: checked.state.person,
      personHex: checked.state.person.slice('keylog1:'.length),
      ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
      ...(normalizedNode !== undefined ? { defaultNode: normalizedNode } : {}),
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
    const normalizedPatch =
      patch.defaultNode !== undefined && patch.defaultNode.trim()
        ? { ...patch, defaultNode: normalizeVaultNodeOrigin(patch.defaultNode) }
        : patch
    const prev = this.repo.readConfig()
    const next: LocalIdentityConfig = { ...prev, ...normalizedPatch, version: 1 }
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

    // Pre-sign guard: verify `${primaryKeyPath}.pub` BEFORE invoking ssh-keygen so a non-hardware key is refused immediately.
    const headEntry = loaded.state.entries.at(-1)?.entry
    const headRequiresHardware = headEntry !== undefined && headHasHardwareDevice(headEntry)
    const pubPath = `${config.primaryKeyPath}.pub`
    if (headRequiresHardware && existsSync(pubPath)) {
      const rawPub = readFileSync(pubPath, 'utf8').trim()
      if (!isHardwareSuite(rawPub)) {
        throw new VaultHttpError(
          403,
          'Your key log includes a FIDO2 hardware key; configure primaryKeyPath to your hardware key before signing.',
        )
      }
      const pubLine = keyLine(rawPub)
      if (!isHardwareSuite(pubLine)) {
        throw new VaultHttpError(
          403,
          'Your key log includes a FIDO2 hardware key; configure primaryKeyPath to your hardware key before signing.',
        )
      }
    }

    const signed = await this.signer.sign({ keyPath: config.primaryKeyPath, bytes, namespace })
    // Post-sign belt-and-suspenders guard (also covers mock signers without on-disk .pub files).
    if (headRequiresHardware && !isHardwareSuite(signed.key)) {
      throw new VaultHttpError(
        403,
        'Your key log includes a FIDO2 hardware key; configure primaryKeyPath to your hardware key for human acts.',
      )
    }
    return {
      person: loaded.state.person,
      keylog: loaded.state.head,
      key: signed.key,
      signature: signed.signature,
    }
  }

  /** Registers the local verified key log (and optional signed PQ vault key binding) with an `xpscapes-node@1` server. */
  async registerOnNode(nodeUrl: string, vaultKeyBinding?: unknown): Promise<unknown> {
    const loaded = await this.loadVerified()
    if (!loaded) throw new VaultHttpError(400, 'Initialize or import your identity before registering on a node.')
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const body: Record<string, unknown> = { log: loaded.wire }
    if (vaultKeyBinding) body.vaultKeyBinding = vaultKeyBinding
    const {
      status,
      ok,
      data: payload,
    } = await fetchVaultNodeJson<unknown>(`${clean}/api/v1/identities`, {
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      maxBytes: 2 * 1024 * 1024,
      allowNonOk: true,
    })
    if (!ok) {
      throw new VaultHttpError(status, `Node rejected identity registration: ${JSON.stringify(payload)}`)
    }
    await this.updateConfig({ defaultNode: clean })
    return payload
  }
}
