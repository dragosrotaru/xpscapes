import type { LogState, Signed } from '@xpscapes/protocol/keylog'
import { hasHardwareSuite, hasPostQuantumSuite } from '@xpscapes/protocol/suites'
import { decodeB64 } from '../../../lib/store.ts'

export type WireLogEntry = {
  readonly bytes: string
  readonly signatures: readonly string[]
}

export type LocalIdentityConfig = {
  readonly version: 1
  readonly person?: string
  readonly personHex?: string
  readonly displayName?: string
  readonly defaultNode?: string
  readonly nodes?: readonly string[]
  readonly primaryKeyPath?: string
  readonly backupKeyPath?: string
  readonly pqKeyPath?: string
  readonly passkeyCredentialId?: string
}

export type IdentityStatus = {
  readonly initialized: boolean
  readonly homeDir: string
  readonly config: LocalIdentityConfig
  readonly person: string | null
  readonly personHex: string | null
  readonly head: string | null
  readonly seq: number | null
  readonly devices: readonly string[]
  readonly suites: readonly string[]
  readonly hasHardwareKey: boolean
  readonly hasPostQuantumSuite: boolean
  readonly guardians: { readonly threshold: number; readonly members: readonly string[] } | null
}

export function decodeWireLog(wire: readonly WireLogEntry[]): Signed[] {
  return wire.map((entry) => ({
    bytes: decodeB64(entry.bytes),
    signatures: [...entry.signatures],
  }))
}

export function summarizeIdentity(
  homeDir: string,
  config: LocalIdentityConfig,
  state: LogState | null,
): IdentityStatus {
  const head = state?.entries.at(-1) ?? null
  const suites = head ? [...head.entry.suites] : []
  return {
    initialized: Boolean(state),
    homeDir,
    config,
    person: state?.person ?? null,
    personHex: state ? state.person.slice('keylog1:'.length) : null,
    head: state?.head ?? null,
    seq: head?.entry.seq ?? null,
    devices: head ? [...head.entry.devices] : [],
    suites,
    hasHardwareKey: hasHardwareSuite(suites),
    hasPostQuantumSuite: hasPostQuantumSuite(suites),
    guardians: head?.entry.guardians
      ? { threshold: head.entry.guardians.threshold, members: [...head.entry.guardians.members] }
      : null,
  }
}
