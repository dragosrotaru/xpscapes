import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { encodeRecord } from '@xpscapes/protocol/record'
import {
  generateVaultKeyPair,
  openVaultObject,
  rewrapVaultEnvelope,
  sealVaultObject,
  type VaultKeyPair,
  type VaultPublicKey,
} from '@xpscapes/protocol/vault'
import { unpack } from '@xpscapes/scape-core/package'
import { header } from '@xpscapes/scape-core/scape/header'
import { fetchVaultNodeBytes, fetchVaultNodeJson } from '../../../lib/node-fetch.ts'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import { decodeB64, encodeB64 } from '../../../lib/store.ts'
import type { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
import type { IdentityService } from '../../identity/_services/identity-service.ts'
import {
  encodeVaultKeyBindingRecord,
  VAULT_KEY_BIND_NAMESPACE,
  verifyVaultKeyBinding,
  type VaultKeyBinding,
} from '../_domain/key-binding.ts'
import {
  countWeakWraps,
  createEncryptedKeystore,
  DEFAULT_SCRYPT_N,
  findMatchingWrapIndices,
  InvalidScryptParamsError,
  isWeakWrap,
  MIN_SCRYPT_N,
  reencryptKeystorePayload,
  rewrapSlot,
  summarizeWraps,
  toPublicWrapSummary,
  unlockEncryptedKeystore,
  wrapMasterKey,
  type PublicWrapSummary,
  type WrapKind,
} from '../_domain/keystore.ts'
import {
  deserializeKeyPair,
  deserializePublicKey,
  serializeKeyPair,
  serializePublicKey,
  type LocalVaultRepo,
  type SerializedVaultPublicKey,
  type StoredVaultItem,
  type VaultItemVisibility,
} from '../_repo/vault-repo.ts'

const VAULT_PUT_NAMESPACE = 'xpscapes-vault-put@1'
const MAX_REMOTE_CIPHER_BYTES = 64 * 1024 * 1024
const MAX_REMOTE_ENVELOPE_BYTES = 4 * 1024 * 1024
const MAX_VAULT_SCAPE_BYTES = 64 * 1024 * 1024
const EXACT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const SAFE_PLAY_FILENAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.scape$/

function sanitizePlayFileStem(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/[-_]+$/g, '')
}

function safePlayFileName(title: string, fallback: string): string {
  const stem = sanitizePlayFileStem(title) || sanitizePlayFileStem(fallback) || 'scape'
  const candidate = `${stem}.scape`
  return SAFE_PLAY_FILENAME_RE.test(candidate) ? candidate : 'scape.scape'
}

function toOwnedBytes(buf: Uint8Array): Uint8Array<ArrayBuffer> {
  const ab = new ArrayBuffer(buf.byteLength)
  const out = new Uint8Array(ab)
  out.set(buf)
  return out
}

function assertNoSymlinkAncestors(resolvedPath: string): void {
  // On macOS, /var and /tmp are OS-level symlinks to /private/var and /private/tmp
  // (and os.tmpdir() returns /var/folders/...). Allow only those two macOS OS root links.
  const darwinRootAliases = process.platform === 'darwin' ? new Set(['/var', '/tmp']) : null
  const parentDir = dirname(resolvedPath)
  const parsed = parse(parentDir)
  const rel = parentDir.slice(parsed.root.length)
  const parts = rel.split(/[\\/]+/).filter(Boolean)
  let current = parsed.root
  for (const part of parts) {
    current = join(current, part)
    if (darwinRootAliases?.has(current)) continue
    const st = lstatSync(current, { throwIfNoEntry: false })
    if (!st) {
      throw new VaultHttpError(404, `Parent directory not found for filePath: ${resolvedPath}`)
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new VaultHttpError(400, 'filePath must not traverse symbolic link directories.')
    }
  }
}

function readVerifiedScapeFile(rawPath: string): Uint8Array<ArrayBuffer> {
  const trimmed = rawPath.trim()
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new VaultHttpError(400, 'Invalid filePath.')
  }
  const rawSegments = trimmed.split(/[\\/]+/)
  if (rawSegments.includes('..')) {
    throw new VaultHttpError(400, 'filePath must not contain ".." path traversal segments.')
  }
  const expanded = trimmed.startsWith('~/') || trimmed.startsWith('~\\') ? join(homedir(), trimmed.slice(2)) : trimmed
  if (!isAbsolute(expanded)) {
    throw new VaultHttpError(400, 'filePath must be an absolute path to a .scape file.')
  }
  const resolvedPath = resolve(expanded)
  if (!resolvedPath.toLowerCase().endsWith('.scape')) {
    throw new VaultHttpError(400, 'filePath must point to a .scape file.')
  }
  assertNoSymlinkAncestors(resolvedPath)

  const preStat = lstatSync(resolvedPath, { throwIfNoEntry: false })
  if (!preStat) {
    throw new VaultHttpError(404, `Scape file not found: ${resolvedPath}`)
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new VaultHttpError(400, 'filePath must point to an existing regular (non-symlink) .scape file.')
  }
  if (preStat.size > MAX_VAULT_SCAPE_BYTES) {
    throw new VaultHttpError(413, 'Scape file exceeds the 64 MiB private vault limit.')
  }

  let fd: number
  try {
    fd = openSync(resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new VaultHttpError(404, `Scape file not found: ${resolvedPath}`)
    if (code === 'ELOOP' || code === 'EISDIR') {
      throw new VaultHttpError(400, 'filePath must point to an existing regular (non-symlink) .scape file.')
    }
    throw new VaultHttpError(
      400,
      `Could not open Scape file: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) {
      throw new VaultHttpError(400, 'filePath must point to an existing regular (non-symlink) .scape file.')
    }
    if (info.size <= 0) {
      throw new VaultHttpError(400, 'Scape file is empty.')
    }
    if (info.size > MAX_VAULT_SCAPE_BYTES) {
      throw new VaultHttpError(413, 'Scape file exceeds the 64 MiB private vault limit.')
    }
    const chunks: Buffer[] = []
    let length = 0
    while (length <= MAX_VAULT_SCAPE_BYTES) {
      const remaining = MAX_VAULT_SCAPE_BYTES + 1 - length
      const stepSize = Math.min(remaining, chunks.length ? 64 * 1024 : Math.min(info.size + 1, 1024 * 1024))
      const chunk = Buffer.alloc(stepSize)
      const count = readSync(fd, chunk, 0, chunk.length, length)
      if (count === 0) break
      chunks.push(chunk.subarray(0, count))
      length += count
    }
    if (length === 0) {
      throw new VaultHttpError(400, 'Scape file is empty.')
    }
    if (length > MAX_VAULT_SCAPE_BYTES) {
      throw new VaultHttpError(413, 'Scape file exceeds the 64 MiB private vault limit.')
    }
    return toOwnedBytes(Buffer.concat(chunks, length))
  } finally {
    closeSync(fd)
  }
}

async function inspectScapeArchive(
  bytes: Uint8Array<ArrayBuffer>,
  expectedManifest?: string,
  fallbackTitle = 'Private Scape',
): Promise<{
  readonly manifest: string
  readonly scapeTitle: string
  readonly fileCount: number
}> {
  let unpacked: Awaited<ReturnType<typeof unpack>>
  try {
    unpacked = await unpack(bytes, expectedManifest)
  } catch (err) {
    throw new VaultHttpError(400, `Invalid .scape archive: ${err instanceof Error ? err.message : String(err)}`)
  }
  let scapeTitle = fallbackTitle
  const scapePal = unpacked.files.get('scape.pal')
  if (scapePal) {
    try {
      scapeTitle = header(EXACT_UTF8.decode(scapePal)).title
    } catch (err) {
      throw new VaultHttpError(
        400,
        `Invalid scape.pal in .scape archive: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  } else if (unpacked.book === undefined) {
    throw new VaultHttpError(400, 'Scape archive must contain scape.pal.')
  }
  return {
    manifest: unpacked.id,
    scapeTitle,
    fileCount: unpacked.files.size,
  }
}

export type SealScapeInput = {
  readonly filePath?: string
  readonly scapeBase64?: string
  readonly label?: string
  readonly visibility?: VaultItemVisibility
  readonly recipientPersons?: readonly string[]
  readonly extraRecipients?: readonly SerializedVaultPublicKey[]
  readonly syncNodeUrls?: readonly string[]
}

export type OpenedVaultScape = {
  readonly viewerUrl: '/viewer.html'
  readonly fileName: string
  readonly title: string
  readonly manifest: string
  readonly packageBase64: string
  readonly ciphertextId: string
  readonly envelopeId: string
  readonly fileCount: number
  readonly visibility: VaultItemVisibility
  readonly itemId?: string
  readonly label?: string
  readonly recipientPersons?: readonly string[]
}

function verifyVaultBlobDigest(expectedId: string, bytes: Uint8Array): void {
  const match = /^(cipher1|env1):([0-9a-f]{64})$/.exec(expectedId)
  if (!match) throw new VaultHttpError(400, 'Invalid vault blob ID.')
  const actualHex = createHash('sha256').update(bytes).digest('hex')
  if (actualHex !== match[2]) {
    throw new VaultHttpError(
      502,
      `Node returned tampered vault blob for ${expectedId} (expected SHA-256 ${match[2]}, got ${actualHex}).`,
    )
  }
}

type UnlockedVaultState = {
  masterKey: Buffer
  current: VaultKeyPair
  retired: VaultKeyPair[]
  sessionToken: string
  unlockedVia: PublicWrapSummary
  wrapUpgradeError: string | null
}

export type VaultStatus = {
  readonly initialized: boolean
  readonly locked: boolean
  readonly publicKey: SerializedVaultPublicKey | null
  readonly retiredKeyIds: readonly string[]
  readonly wraps: readonly PublicWrapSummary[]
  readonly weakWraps: number
  readonly wrapUpgradeError: string | null
  readonly unlockedVia: PublicWrapSummary | null
  readonly items: readonly StoredVaultItem[]
}

function zeroKeyPair(pair: VaultKeyPair): void {
  pair.x25519Pkcs8.fill(0)
  pair.mlkemPkcs8.fill(0)
}

export class LocalVaultService {
  private readonly repo: LocalVaultRepo
  private readonly identity: IdentityService
  private readonly contacts?: ContactsRepo
  private readonly scryptN: number
  private readonly minScryptN: number
  private boundPort: number | null = null
  private unlocked: UnlockedVaultState | null = null

  constructor(options: { repo: LocalVaultRepo; identity: IdentityService; contacts?: ContactsRepo; scryptN?: number }) {
    this.repo = options.repo
    this.identity = options.identity
    this.contacts = options.contacts
    this.scryptN = options.scryptN ?? DEFAULT_SCRYPT_N
    this.minScryptN = options.scryptN !== undefined && options.scryptN < MIN_SCRYPT_N ? options.scryptN : MIN_SCRYPT_N
  }

  /** Binds the daemon's listening loopback port into the local 0600 session file metadata. */
  setBoundPort(port: number): void {
    this.boundPort = port
    if (this.unlocked) {
      this.repo.writeSessionFile({
        sessionToken: this.unlocked.sessionToken,
        port,
        homeDir: this.repo.homeDir,
        updatedAt: new Date().toISOString(),
      })
    }
  }

  private resolvePersonPublicKeys(recipientPersons?: readonly string[]): SerializedVaultPublicKey[] {
    if (!recipientPersons?.length) return []
    if (!this.contacts) throw new VaultHttpError(500, 'Contacts store unavailable for recipient lookup.')
    const out: SerializedVaultPublicKey[] = []
    for (const person of recipientPersons) {
      if (!/^keylog1:[0-9a-f]{64}$/.test(person)) {
        throw new VaultHttpError(400, `Invalid recipient person ID: ${person}`)
      }
      const contact = this.contacts.getContact(person.slice('keylog1:'.length))
      if (!contact) throw new VaultHttpError(404, `Contact ${person} is not in your trusted contacts.`)
      if (!contact.vaultPublicKey) {
        throw new VaultHttpError(
          400,
          `Contact ${contact.displayName} has no PQ vault public key saved yet. Import their Identity & Vault Card first.`,
        )
      }
      out.push(contact.vaultPublicKey)
    }
    return out
  }

  private requireUnlocked(): UnlockedVaultState {
    if (!this.unlocked) {
      throw new VaultHttpError(
        423,
        this.repo.readKeystore()
          ? 'Private vault is locked. Unlock it with your primary or recovery passphrase first.'
          : 'Private vault is not initialized yet. Set up your primary and recovery unlock passphrases first.',
      )
    }
    return this.unlocked
  }

  /**
   * Verifies the unlocked vault session token (`X-XP-Vault-Session`) which is ONLY returned by
   * `POST /api/vault/setup` or `POST /api/vault/unlock` and NEVER embedded in `GET /`.
   * This prevents a second local OS account from reading `GET /` and calling `/api/vault/open`.
   */
  verifySession(providedToken: string | undefined): void {
    const state = this.requireUnlocked()
    if (typeof providedToken !== 'string' || providedToken.length !== state.sessionToken.length) {
      throw new VaultHttpError(
        401,
        'Missing or invalid X-XP-Vault-Session token. Unlock the vault to obtain a live session token.',
      )
    }
    const a = Buffer.from(providedToken, 'utf8')
    const b = Buffer.from(state.sessionToken, 'utf8')
    if (a.byteLength !== b.byteLength || !timingSafeEqual(a, b)) {
      throw new VaultHttpError(401, 'Invalid X-XP-Vault-Session token.')
    }
  }

  status(): VaultStatus {
    const ks = this.repo.readKeystore()
    const publicKey = this.unlocked
      ? serializePublicKey(this.unlocked.current.publicKey)
      : (ks?.publicKey ?? this.repo.readPublicKey())
    return {
      initialized: Boolean(ks),
      locked: !this.unlocked,
      publicKey,
      retiredKeyIds: ks?.retiredKeyIds ?? [],
      wraps: ks ? summarizeWraps(ks, this.scryptN) : [],
      weakWraps: ks ? countWeakWraps(ks, this.scryptN) : 0,
      wrapUpgradeError: this.unlocked?.wrapUpgradeError ?? null,
      unlockedVia: this.unlocked?.unlockedVia ?? null,
      items: this.repo.listItems(),
    }
  }

  /**
   * Initializes the AEAD-encrypted PQ vault keystore with at least two independent unlock wraps
   * (primary + recovery).
   */
  setup(input: { primarySecret: string; recoverySecret: string; primaryLabel?: string; recoveryLabel?: string }): {
    sessionToken: string
    status: VaultStatus
  } {
    if (this.repo.readKeystore()) {
      throw new VaultHttpError(409, 'Vault keystore is already initialized. Unlock it instead.')
    }
    const current = generateVaultKeyPair()
    let created
    try {
      created = createEncryptedKeystore({
        current: serializeKeyPair(current),
        retired: [],
        primarySecret: input.primarySecret,
        primaryLabel: input.primaryLabel,
        recoverySecret: input.recoverySecret,
        recoveryLabel: input.recoveryLabel,
        scryptN: this.scryptN,
      })
    } catch (err) {
      throw new VaultHttpError(400, err instanceof Error ? err.message : 'Vault keystore setup failed.')
    }

    this.repo.saveKeystore(created.keystore)

    this.lock()
    const sessionToken = randomBytes(32).toString('hex')
    const primaryWrap = created.keystore.wraps[0]!
    this.unlocked = {
      masterKey: created.masterKey,
      current,
      retired: [],
      sessionToken,
      unlockedVia: toPublicWrapSummary(primaryWrap, this.scryptN),
      wrapUpgradeError: null,
    }
    this.repo.writeSessionFile({
      sessionToken,
      port: this.boundPort,
      homeDir: this.repo.homeDir,
      updatedAt: new Date().toISOString(),
    })
    return {
      sessionToken,
      status: this.status(),
    }
  }

  /**
   * Unlocks the encrypted vault keystore with any registered wrap secret and mints a live session token.
   * Transparently upgrades the matched wrap slot in place if its scrypt cost is weaker than `this.scryptN`.
   */
  unlock(input: { secret: string }): { sessionToken: string; unlockedVia: PublicWrapSummary; status: VaultStatus } {
    const ks = this.repo.readKeystore()
    if (!ks) {
      throw new VaultHttpError(400, 'Vault keystore is not initialized yet. Run setup first.')
    }
    let opened
    try {
      opened = unlockEncryptedKeystore(ks, input.secret, {
        minScryptN: this.minScryptN,
        targetScryptN: this.scryptN,
      })
    } catch (err) {
      const status = err instanceof InvalidScryptParamsError ? 400 : 401
      throw new VaultHttpError(status, err instanceof Error ? err.message : 'Invalid vault unlock passphrase.')
    }

    let unlockedVia = opened.matchedWrap
    let wrapUpgradeError: string | null = null
    const matchedEntry = ks.wraps[opened.matchedWrapIndex]
    if (matchedEntry && isWeakWrap(matchedEntry, this.scryptN)) {
      try {
        const upgraded = rewrapSlot({
          existing: matchedEntry,
          masterKey: opened.masterKey,
          secret: input.secret,
          scryptN: this.scryptN,
        })
        const nextWraps = ks.wraps.map((w, idx) => (idx === opened.matchedWrapIndex ? upgraded : w))
        this.repo.saveKeystore({
          ...ks,
          wraps: nextWraps,
          updatedAt: new Date().toISOString(),
        })
        unlockedVia = toPublicWrapSummary(upgraded, this.scryptN)
      } catch (err) {
        // Best-effort auto-upgrade: never lock the user out on disk/memory faults; keep the old wrap intact.
        wrapUpgradeError = err instanceof Error ? err.message : 'Failed to upgrade weak vault wrap.'
      }
    }

    this.lock()
    const sessionToken = randomBytes(32).toString('hex')
    this.unlocked = {
      masterKey: opened.masterKey,
      current: deserializeKeyPair(opened.payload.current),
      retired: opened.payload.retired.map(deserializeKeyPair),
      sessionToken,
      unlockedVia,
      wrapUpgradeError,
    }
    this.repo.writeSessionFile({
      sessionToken,
      port: this.boundPort,
      homeDir: this.repo.homeDir,
      updatedAt: new Date().toISOString(),
    })
    return {
      sessionToken,
      unlockedVia,
      status: this.status(),
    }
  }

  /**
   * Upgrades every weak passphrase wrap matching `currentSecret` in place to `this.scryptN` and persists atomically.
   * Requires an unlocked vault session and a valid existing passphrase for the target wrap(s).
   */
  upgradeWrap(input: { currentSecret: string }): {
    upgraded: number
    upgradedWrapIds: readonly string[]
    weakWraps: number
    status: VaultStatus
  } {
    const state = this.requireUnlocked()
    const ks = this.repo.readKeystore()
    if (!ks) throw new VaultHttpError(500, 'Vault keystore missing on disk.')
    if (typeof input.currentSecret !== 'string' || input.currentSecret.length === 0) {
      throw new VaultHttpError(401, 'Provide currentSecret (a vault unlock passphrase) to upgrade its wrap.')
    }
    let matchedIndices: number[]
    try {
      matchedIndices = findMatchingWrapIndices(ks, input.currentSecret, state.masterKey, {
        minScryptN: this.minScryptN,
      })
    } catch (err) {
      const status = err instanceof InvalidScryptParamsError ? 400 : 401
      throw new VaultHttpError(status, err instanceof Error ? err.message : 'Failed to verify vault wrap passphrase.')
    }
    if (matchedIndices.length === 0) {
      throw new VaultHttpError(401, 'Invalid currentSecret: passphrase did not match any vault wrap.')
    }

    const upgradedWrapIds: string[] = []
    const matchedSet = new Set(matchedIndices)
    const nextWraps = ks.wraps.map((wrap, idx) => {
      if (!matchedSet.has(idx) || !isWeakWrap(wrap, this.scryptN)) return wrap
      const upgraded = rewrapSlot({
        existing: wrap,
        masterKey: state.masterKey,
        secret: input.currentSecret,
        scryptN: this.scryptN,
      })
      upgradedWrapIds.push(upgraded.id)
      return upgraded
    })

    let finalKs = ks
    if (upgradedWrapIds.length > 0) {
      finalKs = {
        ...ks,
        wraps: nextWraps,
        updatedAt: new Date().toISOString(),
      }
      this.repo.saveKeystore(finalKs)
      const upgradedCurrent = nextWraps.find((w) => w.id === state.unlockedVia.id)
      if (upgradedCurrent) {
        state.unlockedVia = toPublicWrapSummary(upgradedCurrent, this.scryptN)
      }
      state.wrapUpgradeError = null
    } else if (countWeakWraps(finalKs, this.scryptN) === 0) {
      state.wrapUpgradeError = null
    }

    return {
      upgraded: upgradedWrapIds.length,
      upgradedWrapIds,
      weakWraps: countWeakWraps(finalKs, this.scryptN),
      status: this.status(),
    }
  }

  /** Zeroizes decrypted private keys & master key in RAM and invalidates the live vault session token. */
  lock(): { locked: true } {
    if (this.unlocked) {
      this.unlocked.masterKey.fill(0)
      zeroKeyPair(this.unlocked.current)
      for (const old of this.unlocked.retired) zeroKeyPair(old)
      this.unlocked = null
    }
    this.repo.clearSessionFile()
    return { locked: true }
  }

  /** Verifies a caller-supplied existing unlock secret against the stored keystore before sensitive key-wrap/rotation acts (UX-10). */
  private assertExistingSecret(
    ks: NonNullable<ReturnType<typeof this.repo.readKeystore>>,
    currentSecret: string,
  ): void {
    if (!ks) throw new VaultHttpError(500, 'Vault keystore missing on disk.')
    if (typeof currentSecret !== 'string' || currentSecret.length === 0) {
      throw new VaultHttpError(
        401,
        'Provide currentSecret (an existing vault unlock passphrase) to confirm this change.',
      )
    }
    try {
      const check = unlockEncryptedKeystore(ks, currentSecret, {
        minScryptN: this.minScryptN,
        targetScryptN: this.scryptN,
      })
      check.masterKey.fill(0)
    } catch (err) {
      if (err instanceof InvalidScryptParamsError) {
        throw new VaultHttpError(400, err.message)
      }
      throw new VaultHttpError(401, 'Invalid currentSecret: existing vault unlock passphrase did not verify.')
    }
  }

  /** Adds an additional independent unlock wrap (e.g. hardware-backed keychain secret or new recovery wrap). */
  addWrap(input: { currentSecret: string; secret: string; kind?: WrapKind; label?: string }): {
    wrap: PublicWrapSummary
    wraps: readonly PublicWrapSummary[]
  } {
    const state = this.requireUnlocked()
    const ks = this.repo.readKeystore()
    if (!ks) throw new VaultHttpError(500, 'Vault keystore missing on disk.')
    this.assertExistingSecret(ks, input.currentSecret)
    const kind: WrapKind = input.kind === 'primary' || input.kind === 'recovery' ? input.kind : 'device'
    let wrap
    try {
      wrap = wrapMasterKey({
        masterKey: state.masterKey,
        secret: input.secret,
        kind,
        label: input.label?.trim() || `${kind} wrap`,
        scryptN: this.scryptN,
      })
    } catch (err) {
      throw new VaultHttpError(400, err instanceof Error ? err.message : 'Failed to create vault wrap.')
    }
    const next = {
      ...ks,
      wraps: [...ks.wraps, wrap],
      updatedAt: new Date().toISOString(),
    }
    this.repo.saveKeystore(next)
    return {
      wrap: toPublicWrapSummary(wrap, this.scryptN),
      wraps: summarizeWraps(next, this.scryptN),
    }
  }

  /** Removes a wrap while strictly enforcing at least two independent wraps remain at all times. */
  removeWrap(input: { currentSecret: string; wrapId: string }): { wraps: readonly PublicWrapSummary[] } {
    this.requireUnlocked()
    const ks = this.repo.readKeystore()
    if (!ks) throw new VaultHttpError(500, 'Vault keystore missing on disk.')
    this.assertExistingSecret(ks, input.currentSecret)
    if (!ks.wraps.some((w) => w.id === input.wrapId)) {
      throw new VaultHttpError(404, `Vault wrap ${input.wrapId} not found.`)
    }
    if (ks.wraps.length <= 2) {
      throw new VaultHttpError(
        400,
        'Vault must retain at least two independent unlock wraps so losing one never destroys the vault. Add a replacement wrap first.',
      )
    }
    const next = {
      ...ks,
      wraps: ks.wraps.filter((w) => w.id !== input.wrapId),
      updatedAt: new Date().toISOString(),
    }
    this.repo.saveKeystore(next)
    return { wraps: summarizeWraps(next, this.scryptN) }
  }

  /**
   * Rotates the local PQ vault keypair to a brand-new `hybrid-mlkem1024-x25519@1` keypair,
   * preserving the previous keypair inside the encrypted `retired[]` array so historical items still decrypt.
   * Clears the cached hardware-signed vault key binding so a fresh card is signed for the new public key.
   */
  rotateKeyPair(input: { currentSecret: string }): {
    previousKeyId: string
    publicKey: SerializedVaultPublicKey
    retiredKeyIds: readonly string[]
    note: string
  } {
    const state = this.requireUnlocked()
    const ks = this.repo.readKeystore()
    if (!ks) throw new VaultHttpError(500, 'Vault keystore missing on disk.')
    this.assertExistingSecret(ks, input.currentSecret)

    const previousKeyId = state.current.publicKey.id
    const fresh = generateVaultKeyPair()
    const nextRetired = [state.current, ...state.retired]
    const nextKs = reencryptKeystorePayload(ks, state.masterKey, {
      current: serializeKeyPair(fresh),
      retired: nextRetired.map(serializeKeyPair),
    })
    this.repo.saveKeystore(nextKs)
    this.repo.clearKeyBinding()
    state.current = fresh
    state.retired = nextRetired

    return {
      previousKeyId,
      publicKey: serializePublicKey(fresh.publicKey),
      retiredKeyIds: nextKs.retiredKeyIds,
      note: 'Rotated local PQ vault keypair. Sign and publish a new Identity & PQ Vault Card so contacts encrypt future items to the new key. Previous keypair remains encrypted in retired keys so older items still decrypt.',
    }
  }

  /** Returns the locally cached hardware-signed vault-key binding if it still matches current person, head, and key. */
  async readValidKeyBinding(): Promise<VaultKeyBinding | null> {
    const loaded = await this.identity.loadVerified()
    if (!loaded) return null
    const existing = this.repo.readKeyBinding()
    if (!existing) return null
    const pk = this.status().publicKey
    if (!pk) return null
    try {
      await verifyVaultKeyBinding({
        binding: existing,
        expectedPerson: loaded.state.person,
        expectedPublicKey: pk,
        state: loaded.state,
      })
      return existing
    } catch {
      return null
    }
  }

  /** Signs a canonical `xpscapes-vault-key@1` binding committing this person's identity to their PQ vault public key. */
  async ensureSignedKeyBinding(): Promise<VaultKeyBinding> {
    const existing = await this.readValidKeyBinding()
    if (existing) return existing
    const loaded = await this.identity.loadVerified()
    if (!loaded) {
      throw new VaultHttpError(400, 'Initialize or import your identity before signing your vault key card.')
    }
    const pk = this.status().publicKey
    if (!pk) {
      throw new VaultHttpError(400, 'Initialize your private vault keystore before signing your vault key card.')
    }
    const recordBytes = encodeVaultKeyBindingRecord(loaded.state.person, pk)
    const signed = await this.identity.signAsSelf(recordBytes, VAULT_KEY_BIND_NAMESPACE)
    const binding: VaultKeyBinding = {
      recordBytesBase64: encodeB64(recordBytes),
      signer: { key: signed.key, keylog: signed.keylog, signature: signed.signature },
    }
    this.repo.saveKeyBinding(binding)
    return binding
  }

  /** Seals plaintext locally with ML-KEM-1024 + X25519 + ChaCha20-Poly1305 STREAM + key commitment. */
  seal(input: {
    label: string
    scope?: string
    plaintextText?: string
    plaintextBase64?: string
    extraRecipients?: readonly SerializedVaultPublicKey[]
    recipientPersons?: readonly string[]
  }): StoredVaultItem {
    const state = this.requireUnlocked()
    if (!input.label?.trim()) throw new VaultHttpError(400, 'Provide a label for the private item.')
    const bytes =
      input.plaintextBase64 !== undefined
        ? decodeB64(input.plaintextBase64)
        : new TextEncoder().encode(input.plaintextText ?? '')
    const contactKeys = this.resolvePersonPublicKeys(input.recipientPersons)
    const recipients = [
      state.current.publicKey,
      ...[...(input.extraRecipients ?? []), ...contactKeys].map(deserializePublicKey),
    ]
    const sealed = sealVaultObject(bytes, recipients)
    this.repo.saveBlob(sealed.ciphertextId, sealed.ciphertextBlob)
    this.repo.saveBlob(sealed.envelopeId, sealed.keyEnvelope)
    const item: StoredVaultItem = {
      id: randomUUID(),
      label: input.label.trim(),
      scope: input.scope?.trim() || 'private',
      ciphertextId: sealed.ciphertextId,
      envelopeId: sealed.envelopeId,
      cipherBytes: sealed.ciphertextBlob.byteLength,
      recipients: recipients.map((r) => r.id),
      syncedNodes: [],
      createdAt: new Date().toISOString(),
    }
    this.repo.saveItems([item, ...this.repo.listItems()])
    return item
  }

  /**
   * Seals a verified `.scape` archive locally using ML-KEM-1024 + X25519 + ChaCha20-Poly1305 STREAM.
   * Supports Private (Only Me) and Shared with People (By Identity), plus optional encrypted blob sync to nodes.
   */
  async sealScape(input: SealScapeInput): Promise<StoredVaultItem> {
    const state = this.requireUnlocked()
    const hasFilePath = typeof input.filePath === 'string' && input.filePath.trim().length > 0
    const hasBase64 = typeof input.scapeBase64 === 'string' && input.scapeBase64.trim().length > 0
    if (hasFilePath === hasBase64) {
      throw new VaultHttpError(400, 'Provide either filePath or scapeBase64 for the .scape archive.')
    }

    let scapeBytes: Uint8Array<ArrayBuffer>
    if (hasFilePath) {
      scapeBytes = readVerifiedScapeFile(input.filePath!)
    } else {
      scapeBytes = decodeB64(input.scapeBase64!.trim())
      if (scapeBytes.byteLength === 0) {
        throw new VaultHttpError(400, 'scapeBase64 decoded to empty bytes.')
      }
      if (scapeBytes.byteLength > MAX_VAULT_SCAPE_BYTES) {
        throw new VaultHttpError(413, 'Scape archive exceeds the 64 MiB private vault limit.')
      }
    }

    const uniqueRecipientPersons = [
      ...new Set((input.recipientPersons ?? []).map((p) => String(p).trim()).filter(Boolean)),
    ]
    const extraRecipients = input.extraRecipients ?? []

    if (input.visibility !== undefined && input.visibility !== 'private' && input.visibility !== 'shared') {
      throw new VaultHttpError(400, 'visibility must be "private" or "shared".')
    }
    const visibility: VaultItemVisibility =
      input.visibility ?? (uniqueRecipientPersons.length > 0 || extraRecipients.length > 0 ? 'shared' : 'private')

    if (visibility === 'shared' && uniqueRecipientPersons.length === 0 && extraRecipients.length === 0) {
      throw new VaultHttpError(400, 'Shared visibility requires at least one recipient person.')
    }
    if (visibility === 'private' && (uniqueRecipientPersons.length > 0 || extraRecipients.length > 0)) {
      throw new VaultHttpError(
        400,
        'Private (Only Me) visibility cannot include other recipients. Choose visibility: "shared" to share with people.',
      )
    }

    const syncUrls = [...new Set((input.syncNodeUrls ?? []).map((u) => String(u).trim()).filter(Boolean))].map((u) =>
      normalizeVaultNodeOrigin(u),
    )

    const inspected = await inspectScapeArchive(scapeBytes, undefined, input.label?.trim() || 'Private Scape')
    const label = input.label?.trim() || inspected.scapeTitle

    const contactKeys = visibility === 'shared' ? this.resolvePersonPublicKeys(uniqueRecipientPersons) : []
    const recipientCandidates: VaultPublicKey[] = [
      state.current.publicKey,
      ...(visibility === 'shared' ? [...extraRecipients, ...contactKeys].map(deserializePublicKey) : []),
    ]
    const seenIds = new Set<string>()
    const recipients: VaultPublicKey[] = []
    for (const r of recipientCandidates) {
      if (seenIds.has(r.id)) continue
      seenIds.add(r.id)
      recipients.push(r)
    }

    const sealed = sealVaultObject(scapeBytes, recipients)
    this.repo.saveBlob(sealed.ciphertextId, sealed.ciphertextBlob)
    this.repo.saveBlob(sealed.envelopeId, sealed.keyEnvelope)

    let item: StoredVaultItem = {
      id: randomUUID(),
      label,
      scope: visibility === 'shared' ? 'shared-scape' : 'private-scape',
      kind: 'scape',
      visibility,
      scapeTitle: inspected.scapeTitle,
      manifest: inspected.manifest,
      recipientPersons: visibility === 'shared' ? uniqueRecipientPersons : [],
      ciphertextId: sealed.ciphertextId,
      envelopeId: sealed.envelopeId,
      cipherBytes: sealed.ciphertextBlob.byteLength,
      recipients: recipients.map((r) => r.id),
      syncedNodes: [],
      createdAt: new Date().toISOString(),
    }
    this.repo.saveItems([item, ...this.repo.listItems()])

    for (const nodeUrl of syncUrls) {
      const synced = await this.syncToNode({ itemId: item.id, nodeUrl })
      item = synced.item
    }

    return item
  }

  private openWithAnyUnlockedKey(cipherBlob: Uint8Array, envBlob: Uint8Array, state: UnlockedVaultState): Uint8Array {
    const candidates = [state.current, ...state.retired]
    let lastErr: unknown
    for (const pair of candidates) {
      try {
        return openVaultObject(cipherBlob, envBlob, pair)
      } catch (err) {
        lastErr = err
      }
    }
    throw new VaultHttpError(
      403,
      `Could not decrypt vault item with active or retired keys: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    )
  }

  private async openRaw(input: {
    itemId?: string
    ciphertextId?: string
    envelopeId?: string
    nodeUrl?: string
  }): Promise<{
    readonly plaintext: Uint8Array<ArrayBuffer>
    readonly ciphertextId: string
    readonly envelopeId: string
    readonly item?: StoredVaultItem
  }> {
    const state = this.requireUnlocked()
    let ciphertextId = input.ciphertextId
    let envelopeId = input.envelopeId
    let foundItem: StoredVaultItem | undefined
    if (input.itemId) {
      foundItem = this.repo.listItems().find((i) => i.id === input.itemId)
      if (!foundItem) throw new VaultHttpError(404, 'Vault item not found.')
      ciphertextId = foundItem.ciphertextId
      envelopeId = foundItem.envelopeId
    }
    if (!ciphertextId || !envelopeId) {
      throw new VaultHttpError(400, 'Provide itemId or both ciphertextId and envelopeId.')
    }

    let cipherBlob = this.repo.readBlob(ciphertextId)
    let envBlob = this.repo.readBlob(envelopeId)
    if ((!cipherBlob || !envBlob) && input.nodeUrl) {
      const clean = normalizeVaultNodeOrigin(input.nodeUrl)
      if (!cipherBlob) {
        const { bytes } = await fetchVaultNodeBytes(`${clean}/api/v1/vault/${encodeURIComponent(ciphertextId)}`, {
          maxBytes: MAX_REMOTE_CIPHER_BYTES,
        })
        verifyVaultBlobDigest(ciphertextId, bytes)
        cipherBlob = bytes
        this.repo.saveBlob(ciphertextId, cipherBlob)
      }
      if (!envBlob) {
        const { bytes } = await fetchVaultNodeBytes(`${clean}/api/v1/vault/${encodeURIComponent(envelopeId)}`, {
          maxBytes: MAX_REMOTE_ENVELOPE_BYTES,
        })
        verifyVaultBlobDigest(envelopeId, bytes)
        envBlob = bytes
        this.repo.saveBlob(envelopeId, envBlob)
      }
    }
    if (!cipherBlob || !envBlob) {
      throw new VaultHttpError(404, 'Missing ciphertext or key envelope locally; supply nodeUrl to fetch.')
    }

    const plaintext = toOwnedBytes(this.openWithAnyUnlockedKey(cipherBlob, envBlob, state))
    return {
      plaintext,
      ciphertextId,
      envelopeId,
      ...(foundItem ? { item: foundItem } : {}),
    }
  }

  /** Opens a local or remote private item, verifying ciphertext hash, AEAD tags, and key commitment. */
  async open(input: {
    itemId?: string
    ciphertextId?: string
    envelopeId?: string
    nodeUrl?: string
  }): Promise<{ plaintextBase64: string; plaintextText: string; ciphertextId: string; envelopeId: string }> {
    const { plaintext, ciphertextId, envelopeId } = await this.openRaw(input)
    return {
      ciphertextId,
      envelopeId,
      plaintextBase64: encodeB64(plaintext),
      plaintextText: new TextDecoder().decode(plaintext),
    }
  }

  /**
   * Decrypts a private or shared `.scape` vault item, verifies its `.scape` archive integrity via `unpack()`,
   * and returns the viewer handoff payload for one-click isolated offline playback.
   */
  async openScape(input: {
    itemId?: string
    ciphertextId?: string
    envelopeId?: string
    nodeUrl?: string
  }): Promise<OpenedVaultScape> {
    const { plaintext, ciphertextId, envelopeId, item } = await this.openRaw(input)
    const inspected = await inspectScapeArchive(
      plaintext,
      item?.manifest,
      item?.scapeTitle ?? item?.label ?? 'Private Scape',
    )
    const title = inspected.scapeTitle
    return {
      viewerUrl: '/viewer.html',
      fileName: safePlayFileName(title, item?.label ?? 'private-scape'),
      title,
      manifest: inspected.manifest,
      packageBase64: encodeB64(plaintext),
      ciphertextId,
      envelopeId,
      fileCount: inspected.fileCount,
      visibility: item?.visibility ?? 'private',
      ...(item
        ? {
            itemId: item.id,
            label: item.label,
            recipientPersons: item.recipientPersons ?? [],
          }
        : {}),
    }
  }

  /**
   * Re-wraps an existing item's key envelope to ADD recipients without changing `cipher1:`.
   * Refuses recipient removal because `rewrap` preserves the same symmetric content key while nodes
   * serve `cipher1:` blobs publicly; removing any recipient requires `rekey()`.
   */
  rewrap(input: {
    itemId: string
    recipients?: readonly SerializedVaultPublicKey[]
    recipientPersons?: readonly string[]
  }): StoredVaultItem {
    const state = this.requireUnlocked()
    const items = this.repo.listItems()
    const idx = items.findIndex((i) => i.id === input.itemId)
    if (idx < 0) throw new VaultHttpError(404, 'Vault item not found.')
    const item = items[idx]!
    const oldEnv = this.repo.readBlob(item.envelopeId)
    if (!oldEnv) throw new VaultHttpError(404, 'Key envelope not found locally.')
    const contactKeys = this.resolvePersonPublicKeys(input.recipientPersons)
    const targetRecipients = [
      state.current.publicKey,
      ...[...(input.recipients ?? []), ...contactKeys].map(deserializePublicKey),
    ]
    const targetIds = new Set(targetRecipients.map((r) => r.id))
    const ownIds = new Set([state.current.publicKey.id, ...state.retired.map((r) => r.publicKey.id)])
    const removedExternal = item.recipients.filter((id) => !ownIds.has(id) && !targetIds.has(id))
    if (removedExternal.length > 0) {
      throw new VaultHttpError(
        400,
        'Re-wrap preserves the existing symmetric content key and cannot safely remove recipients because nodes serve cipher1: publicly. Use POST /api/vault/rekey to re-encrypt with a fresh content key.',
      )
    }

    let rewrapped: ReturnType<typeof rewrapVaultEnvelope> | null = null
    let lastErr: unknown
    for (const pair of [state.current, ...state.retired]) {
      try {
        rewrapped = rewrapVaultEnvelope(oldEnv, pair, targetRecipients)
        break
      } catch (err) {
        lastErr = err
      }
    }
    if (!rewrapped) {
      throw new VaultHttpError(
        403,
        `Could not unwrap envelope for rewrap: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      )
    }

    this.repo.saveBlob(rewrapped.envelopeId, rewrapped.keyEnvelope)
    const nextRecipientPersons =
      item.kind === 'scape'
        ? [...new Set([...(item.recipientPersons ?? []), ...(input.recipientPersons ?? [])].filter(Boolean))]
        : item.recipientPersons
    const nextRecipients = [...new Set(targetRecipients.map((r) => r.id))]
    const nextVisibility: VaultItemVisibility = nextRecipients.length > 1 ? 'shared' : 'private'
    const updated: StoredVaultItem = {
      ...item,
      envelopeId: rewrapped.envelopeId,
      recipients: nextRecipients,
      ...(item.kind === 'scape'
        ? {
            scope: nextVisibility === 'shared' ? 'shared-scape' : 'private-scape',
            recipientPersons: nextRecipientPersons,
            visibility: nextVisibility,
          }
        : {}),
    }
    const next = [...items]
    next[idx] = updated
    this.repo.saveItems(next)
    return updated
  }

  /**
   * True content re-encryption (`rekey`): decrypts the item locally and seals it with a brand-new
   * random symmetric content key (`cipher1:` + `env1:`) strictly for the new recipient set.
   * Required whenever removing a recipient or migrating off a retired PQ keypair.
   */
  rekey(input: {
    itemId: string
    recipients?: readonly SerializedVaultPublicKey[]
    recipientPersons?: readonly string[]
  }): { item: StoredVaultItem; previousCiphertextId: string; previousEnvelopeId: string; note: string } {
    const state = this.requireUnlocked()
    const items = this.repo.listItems()
    const idx = items.findIndex((i) => i.id === input.itemId)
    if (idx < 0) throw new VaultHttpError(404, 'Vault item not found.')
    const item = items[idx]!
    const cipherBlob = this.repo.readBlob(item.ciphertextId)
    const envBlob = this.repo.readBlob(item.envelopeId)
    if (!cipherBlob || !envBlob) {
      throw new VaultHttpError(404, 'Missing ciphertext or key envelope locally; cannot rekey.')
    }

    const plaintext = this.openWithAnyUnlockedKey(cipherBlob, envBlob, state)
    const contactKeys = this.resolvePersonPublicKeys(input.recipientPersons)
    const targetRecipients = [
      state.current.publicKey,
      ...[...(input.recipients ?? []), ...contactKeys].map(deserializePublicKey),
    ]
    const sealed = sealVaultObject(plaintext, targetRecipients)
    this.repo.saveBlob(sealed.ciphertextId, sealed.ciphertextBlob)
    this.repo.saveBlob(sealed.envelopeId, sealed.keyEnvelope)

    const nextRecipientPersons =
      item.kind === 'scape' ? [...new Set((input.recipientPersons ?? []).filter(Boolean))] : item.recipientPersons
    const nextRecipients = [...new Set(targetRecipients.map((r) => r.id))]
    const nextVisibility: VaultItemVisibility = nextRecipients.length > 1 ? 'shared' : 'private'
    const updated: StoredVaultItem = {
      ...item,
      ciphertextId: sealed.ciphertextId,
      envelopeId: sealed.envelopeId,
      cipherBytes: sealed.ciphertextBlob.byteLength,
      recipients: nextRecipients,
      syncedNodes: [],
      rekeyedFrom: item.ciphertextId,
      ...(item.kind === 'scape'
        ? {
            scope: nextVisibility === 'shared' ? 'shared-scape' : 'private-scape',
            recipientPersons: nextRecipientPersons,
            visibility: nextVisibility,
          }
        : {}),
    }
    const next = [...items]
    next[idx] = updated
    this.repo.saveItems(next)
    return {
      item: updated,
      previousCiphertextId: item.ciphertextId,
      previousEnvelopeId: item.envelopeId,
      note: 'Re-encrypted with a fresh content key (new cipher1: and env1:). Previously downloaded copies held by removed recipients cannot be recalled.',
    }
  }

  /**
   * Syncs an item's opaque `cipher1:` + `env1:` blobs to any `xpscapes-node@1` server under
   * ONE single hardware-signed `xpscapes-vault-put@1` batch record bound to that verified node's origin.
   */
  async syncToNode(input: { itemId: string; nodeUrl: string }): Promise<{
    item: StoredVaultItem
    uploaded: readonly string[]
  }> {
    const items = this.repo.listItems()
    const idx = items.findIndex((i) => i.id === input.itemId)
    if (idx < 0) throw new VaultHttpError(404, 'Vault item not found.')
    const item = items[idx]!
    const cipherBlob = this.repo.readBlob(item.ciphertextId)
    const envBlob = this.repo.readBlob(item.envelopeId)
    if (!cipherBlob || !envBlob) throw new VaultHttpError(404, 'Encrypted blobs missing locally.')

    const clean = normalizeVaultNodeOrigin(input.nodeUrl)
    const { data: health } = await fetchVaultNodeJson<{ origin?: string }>(`${clean}/api/v1/health`, {
      maxBytes: 256 * 1024,
    })
    if (typeof health.origin === 'string' && normalizeVaultNodeOrigin(health.origin) !== clean) {
      throw new VaultHttpError(
        502,
        `Node at ${clean} reported mismatched canonical origin ${health.origin}; refusing to sign upload.`,
      )
    }
    const origin = health.origin ? normalizeVaultNodeOrigin(health.origin) : clean

    const status = await this.identity.status()
    if (!status.person) throw new VaultHttpError(400, 'Initialize your identity before syncing to a node.')

    const issued = new Date().toISOString()
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString()
    const ids = [item.ciphertextId, item.envelopeId]
    const recordBytes = encodeRecord({
      v: 1,
      kind: 'vault-put',
      node: origin,
      owner: status.person,
      ids,
      issued,
      expires,
    })
    const signed = await this.identity.signAsSelf(recordBytes, VAULT_PUT_NAMESPACE)
    const authHeader = encodeB64(
      new TextEncoder().encode(
        JSON.stringify({
          recordBytesBase64: encodeB64(recordBytes),
          signer: { key: signed.key, keylog: signed.keylog, signature: signed.signature },
        }),
      ),
    )

    for (const [id, blob] of [
      [item.ciphertextId, cipherBlob],
      [item.envelopeId, envBlob],
    ] as const) {
      const {
        ok,
        status: uploadStatus,
        bytes,
      } = await fetchVaultNodeBytes(`${clean}/api/v1/vault/${encodeURIComponent(id)}`, {
        init: {
          method: 'PUT',
          headers: { 'X-XP-Auth': authHeader },
          body: Buffer.from(blob),
        },
        maxBytes: 64 * 1024,
        allowNonOk: true,
      })
      if (!ok) {
        const errText = new TextDecoder().decode(bytes)
        throw new VaultHttpError(uploadStatus, `Node rejected vault blob ${id}: ${errText}`)
      }
    }

    const syncedNodes = [...new Set([...item.syncedNodes, clean])]
    const updated: StoredVaultItem = { ...item, syncedNodes }
    const next = [...items]
    next[idx] = updated
    this.repo.saveItems(next)
    return { item: updated, uploaded: ids }
  }
}
