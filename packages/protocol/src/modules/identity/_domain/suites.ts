/**
 * Centralized registry of cryptographic signature suites for XP Scapes.
 *
 * Physical custody (`custodyTier`: 0..3) and post-quantum hardness (`pqLevel`, `latticeIndependent`) are
 * orthogonal axes. Every caller checks suite properties through this pure table instead of inspecting key
 * prefixes such as `sk-`.
 *
 * Active suites (`status: 'active'`) are verified by `sshsig.ts` today. Reserved suites (`status: 'reserved'`)
 * pin their identifiers, capabilities, and one-form wire rules ahead of reader and writer rollout.
 */

export const SUITE_ED25519 = 'ssh-ed25519'
export const SUITE_SK_P256 = 'sk-ecdsa-sha2-nistp256@openssh.com'
export const SUITE_SK_ED25519 = 'sk-ssh-ed25519@openssh.com'
export const SUITE_MLDSA44_ED25519 = 'ssh-mldsa44-ed25519'
export const SUITE_WEBAUTHN_SK_P256 = 'webauthn-sk-ecdsa-sha2-nistp256@openssh.com'
export const SUITE_XPS_MLDSA65_ED25519 = 'xps-mldsa65-ed25519'
export const SUITE_XPS_SLHDSA_SHAKE_192S = 'xps-slhdsa-shake-192s'

export const ACTIVE_SUITE_IDS = Object.freeze([
  SUITE_ED25519,
  SUITE_SK_P256,
  SUITE_SK_ED25519,
  SUITE_MLDSA44_ED25519,
] as const)

export const RESERVED_SUITE_IDS = Object.freeze([
  SUITE_WEBAUTHN_SK_P256,
  SUITE_XPS_MLDSA65_ED25519,
  SUITE_XPS_SLHDSA_SHAKE_192S,
] as const)

export const SUITE_IDS = Object.freeze([...ACTIVE_SUITE_IDS, ...RESERVED_SUITE_IDS] as const)

export type ActiveSuiteId = (typeof ACTIVE_SUITE_IDS)[number]
export type ReservedSuiteId = (typeof RESERVED_SUITE_IDS)[number]
export type SuiteId = (typeof SUITE_IDS)[number]
export type SuiteStatus = 'active' | 'reserved'

/**
 * Physical custody tier of a key:
 * - `0`: software key file
 * - `1`: narrow WebAuthn passkey (browser-mediated, no recovery/rotation/root rights)
 * - `2`: FIDO2 CTAP hardware key (claimed, unattested)
 * - `3`: FIDO2 CTAP hardware key with verified hardware maker attestation
 */
export type CustodyTier = 0 | 1 | 2 | 3

/** NIST post-quantum security category (`0` = classical only, `2` = Category 2, `3` = Category 3). */
export type PqLevel = 0 | 2 | 3

export type SuiteInfo = {
  readonly id: SuiteId
  readonly status: SuiteStatus
  readonly custodyTier: 0 | 1 | 2
  readonly pqLevel: PqLevel
  readonly latticeIndependent: boolean
  readonly attestedCapable: boolean
  readonly requiresApplication: boolean
  readonly allowsRecovery: boolean
  readonly allowsRootOrRoleScope: boolean
  readonly allowsPolicyRotation: boolean
  readonly allowsAnchors: boolean
  readonly allowsAgent: boolean
  readonly isHardware: boolean
  readonly isPasskey: boolean
  readonly isCoSignPq: boolean
}

export type SuiteStrength = {
  readonly id: SuiteId
  readonly status: SuiteStatus
  readonly custodyTier: CustodyTier
  readonly pqLevel: PqLevel
  readonly latticeIndependent: boolean
  readonly attested: boolean
}

export const SUITE_REGISTRY: Readonly<Record<SuiteId, SuiteInfo>> = Object.freeze({
  [SUITE_ED25519]: Object.freeze({
    id: SUITE_ED25519,
    status: 'active',
    custodyTier: 0,
    pqLevel: 0,
    latticeIndependent: false,
    attestedCapable: false,
    requiresApplication: false,
    allowsRecovery: true,
    allowsRootOrRoleScope: false,
    allowsPolicyRotation: true,
    allowsAnchors: true,
    allowsAgent: true,
    isHardware: false,
    isPasskey: false,
    isCoSignPq: false,
  }),
  [SUITE_SK_P256]: Object.freeze({
    id: SUITE_SK_P256,
    status: 'active',
    custodyTier: 2,
    pqLevel: 0,
    latticeIndependent: false,
    attestedCapable: true,
    requiresApplication: true,
    allowsRecovery: true,
    allowsRootOrRoleScope: true,
    allowsPolicyRotation: true,
    allowsAnchors: true,
    allowsAgent: false,
    isHardware: true,
    isPasskey: false,
    isCoSignPq: false,
  }),
  [SUITE_SK_ED25519]: Object.freeze({
    id: SUITE_SK_ED25519,
    status: 'active',
    custodyTier: 2,
    pqLevel: 0,
    latticeIndependent: false,
    attestedCapable: true,
    requiresApplication: true,
    allowsRecovery: true,
    allowsRootOrRoleScope: true,
    allowsPolicyRotation: true,
    allowsAnchors: true,
    allowsAgent: false,
    isHardware: true,
    isPasskey: false,
    isCoSignPq: false,
  }),
  [SUITE_MLDSA44_ED25519]: Object.freeze({
    id: SUITE_MLDSA44_ED25519,
    status: 'active',
    custodyTier: 0,
    pqLevel: 2,
    latticeIndependent: false,
    attestedCapable: false,
    requiresApplication: false,
    allowsRecovery: true,
    allowsRootOrRoleScope: true,
    allowsPolicyRotation: true,
    allowsAnchors: true,
    allowsAgent: true,
    isHardware: false,
    isPasskey: false,
    isCoSignPq: true,
  }),
  [SUITE_WEBAUTHN_SK_P256]: Object.freeze({
    id: SUITE_WEBAUTHN_SK_P256,
    status: 'reserved',
    custodyTier: 1,
    pqLevel: 0,
    latticeIndependent: false,
    attestedCapable: false,
    requiresApplication: true,
    allowsRecovery: false,
    allowsRootOrRoleScope: false,
    allowsPolicyRotation: false,
    allowsAnchors: false,
    allowsAgent: false,
    isHardware: false,
    isPasskey: true,
    isCoSignPq: false,
  }),
  [SUITE_XPS_MLDSA65_ED25519]: Object.freeze({
    id: SUITE_XPS_MLDSA65_ED25519,
    status: 'reserved',
    custodyTier: 0,
    pqLevel: 3,
    latticeIndependent: false,
    attestedCapable: false,
    requiresApplication: false,
    allowsRecovery: true,
    allowsRootOrRoleScope: true,
    allowsPolicyRotation: true,
    allowsAnchors: true,
    allowsAgent: true,
    isHardware: false,
    isPasskey: false,
    isCoSignPq: true,
  }),
  [SUITE_XPS_SLHDSA_SHAKE_192S]: Object.freeze({
    id: SUITE_XPS_SLHDSA_SHAKE_192S,
    status: 'reserved',
    custodyTier: 0,
    pqLevel: 3,
    latticeIndependent: true,
    attestedCapable: false,
    requiresApplication: false,
    allowsRecovery: true,
    allowsRootOrRoleScope: true,
    allowsPolicyRotation: true,
    allowsAnchors: true,
    allowsAgent: true,
    isHardware: false,
    isPasskey: false,
    isCoSignPq: true,
  }),
})

export const ATTESTATION_CHALLENGE_PREFIX = 'xpscapes-attest-v1'
export const ATTESTATION_INCEPTION_LABEL = 'inception'

const HORIZONTAL_SPACE = /[ \t]/
const KEYLOG_ENTRY_ID = /^keylog1:[0-9a-f]{64}$/
const utf8 = new TextEncoder()

/**
 * Extracts the registered `SuiteId` from either a bare suite identifier or a single-line OpenSSH public-key line.
 *
 * Strictly rejects empty inputs, leading whitespace, bare suite names with trailing whitespace, embedded newlines,
 * legacy names (such as `ssh-mldsa44-ed25519@openssh.com`), prototype keys, and unknown suites.
 */
export function suiteTypeOf(keyOrSuite: string): SuiteId | undefined {
  if (typeof keyOrSuite !== 'string' || keyOrSuite.length === 0) return undefined
  const at = keyOrSuite.search(HORIZONTAL_SPACE)
  if (at === -1) {
    return Object.hasOwn(SUITE_REGISTRY, keyOrSuite) ? (keyOrSuite as SuiteId) : undefined
  }
  if (at === 0) return undefined
  const token = keyOrSuite.slice(0, at)
  if (!Object.hasOwn(SUITE_REGISTRY, token)) return undefined
  const rest = keyOrSuite.slice(at)
  const body = rest.endsWith('\r\n') ? rest.slice(0, -2) : rest.endsWith('\n') ? rest.slice(0, -1) : rest
  if (/[\r\n]/.test(body)) return undefined
  const afterSpace = body.replace(/^[ \t]+/, '')
  if (afterSpace.length === 0) return undefined
  const first = afterSpace.charCodeAt(0)
  if (first <= 0x20 || first === 0x7f || /\s/.test(afterSpace[0]!)) return undefined
  return token as SuiteId
}

/** Returns the immutable registry entry for a bare suite identifier or OpenSSH public-key line, else `undefined`. */
export function suiteInfo(keyOrSuite: string): SuiteInfo | undefined {
  const id = suiteTypeOf(keyOrSuite)
  return id === undefined ? undefined : SUITE_REGISTRY[id]
}

/**
 * Computes the orthogonal security strength of a suite.
 *
 * Upgrades `custodyTier` from `2` to `3` ONLY when `info.attestedCapable` is true and `options?.attested === true`.
 * Software (`custodyTier: 0`) and passkey (`custodyTier: 1`) suites never upgrade even when `attested: true` is passed.
 */
export function suiteStrength(
  keyOrSuite: string,
  options?: { readonly attested?: boolean },
): SuiteStrength | undefined {
  const info = suiteInfo(keyOrSuite)
  if (info === undefined) return undefined
  const attested = info.attestedCapable && options?.attested === true
  return Object.freeze({
    id: info.id,
    status: info.status,
    custodyTier: attested ? 3 : info.custodyTier,
    pqLevel: info.pqLevel,
    latticeIndependent: info.latticeIndependent,
    attested,
  })
}

/** True only for FIDO2 CTAP hardware suites (`custodyTier >= 2`). Never true for WebAuthn passkeys or software keys. */
export function isHardwareSuite(keyOrSuite: string): boolean {
  return (suiteInfo(keyOrSuite)?.custodyTier ?? 0) >= 2
}

/** True only for WebAuthn passkey suites (`custodyTier === 1`, `isPasskey === true`). */
export function isPasskeySuite(keyOrSuite: string): boolean {
  return suiteInfo(keyOrSuite)?.isPasskey === true
}

/** True when the suite provides post-quantum signature security (`pqLevel > 0`). */
export function isPostQuantumSuite(keyOrSuite: string): boolean {
  return (suiteInfo(keyOrSuite)?.pqLevel ?? 0) > 0
}

/** True when the suite provides post-quantum security without structured-lattice assumptions. */
export function isLatticeIndependentPq(keyOrSuite: string): boolean {
  return suiteInfo(keyOrSuite)?.latticeIndependent === true
}

/** True when at least one suite or key line in `suites` is a FIDO2 CTAP hardware suite. */
export function hasHardwareSuite(suites: readonly string[]): boolean {
  return suites.some(isHardwareSuite)
}

/** True when at least one suite or key line in `suites` is a post-quantum suite. */
export function hasPostQuantumSuite(suites: readonly string[]): boolean {
  return suites.some(isPostQuantumSuite)
}

/** True when the key log entry holds at least one FIDO2 CTAP hardware device key. */
export function headHasHardwareDevice(entry: { readonly devices: readonly string[] }): boolean {
  return entry.devices.some(isHardwareSuite)
}

/**
 * True when `keyOrSuite` is a known suite and satisfies the human custody floor of `entry`:
 * if the entry holds any hardware device key, only a hardware device key satisfies it.
 */
export function meetsHumanCustody(entry: { readonly devices: readonly string[] }, keyOrSuite: string): boolean {
  return suiteInfo(keyOrSuite) !== undefined && (!headHasHardwareDevice(entry) || isHardwareSuite(keyOrSuite))
}

/**
 * Returns the exact UTF-8 preimage bytes to hash with SHA-256 to derive the hardware attestation challenge:
 * - Inception entry (`previousEntryId === null`): `"xpscapes-attest-v1\0inception"`
 * - Rotation entry (`previousEntryId` is a `keylog1:` ID): `"xpscapes-attest-v1\0" + previousEntryId`
 */
export function attestationChallengeBytes(previousEntryId: string | null): Uint8Array {
  if (previousEntryId === null) {
    return utf8.encode(`${ATTESTATION_CHALLENGE_PREFIX}\0${ATTESTATION_INCEPTION_LABEL}`)
  }
  if (typeof previousEntryId !== 'string' || !KEYLOG_ENTRY_ID.test(previousEntryId)) {
    throw new Error('The previous key log entry ID must be null or a valid keylog1 ID.')
  }
  return utf8.encode(`${ATTESTATION_CHALLENGE_PREFIX}\0${previousEntryId}`)
}

/** Computes the derived 32-byte SHA-256 hardware attestation challenge for an inception or rotation entry. */
export async function attestationChallenge(previousEntryId: string | null): Promise<Uint8Array> {
  const input = attestationChallengeBytes(previousEntryId)
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input as Uint8Array<ArrayBuffer>))
}
