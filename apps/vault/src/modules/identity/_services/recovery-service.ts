import { existsSync, readFileSync } from 'node:fs'
import {
  GUARDIAN_CONSENT_WARNING,
  GUARDIAN_RECOVERY_NAMESPACE,
  KEYLOG_NAMESPACE,
  keyLine,
  type GuardianSigner,
} from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { isHardwareSuite, suiteInfo } from '@xpscapes/protocol/suites'
import { VaultHttpError } from '../../../lib/security.ts'
import type { SignerAdapter } from '../../../lib/signer.ts'
import type { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
import { decodeWireLog, type IdentityStatus, type WireLogEntry } from '../_domain/identity.ts'
import {
  VAULT_RECOVERY_APPROVAL_KIND,
  VAULT_RECOVERY_REQUEST_KIND,
  assemblePasskeySignature,
  buildGuardianRecoveryEntry,
  buildPasskeyInceptionEntry,
  mergeVaultRecoverySignatures,
  parseVaultRecoveryApproval,
  parseVaultRecoveryRequest,
  resolvePasskeyPublicKeyLine,
  validateCredentialId,
  validateWireLog,
  type VaultRecoveryApproval,
  type VaultRecoveryRequest,
  type WebAuthnAssertionInput,
} from '../_domain/passkey-recovery.ts'
import type { IdentityRepo } from '../_repo/identity-repo.ts'
import { vaultLogReader } from '../_repo/local-guardians.ts'
import type { IdentityService } from './identity-service.ts'

export class RecoveryService {
  private readonly identity: IdentityService
  private readonly identityRepo: IdentityRepo
  private readonly contactsRepo: ContactsRepo
  private readonly signer: SignerAdapter

  constructor(options: {
    readonly identity: IdentityService
    readonly identityRepo: IdentityRepo
    readonly contactsRepo: ContactsRepo
    readonly signer: SignerAdapter
  }) {
    this.identity = options.identity
    this.identityRepo = options.identityRepo
    this.contactsRepo = options.contactsRepo
    this.signer = options.signer
  }

  /** Prepares a canonical v: 2 WebAuthn passkey inception entry and its SSHSIG challenge for browser signing. */
  async preparePasskey(input: {
    readonly publicKeyLine?: string
    readonly publicKeyRawBase64?: string
    readonly rpId?: string
    readonly guardians?: { readonly threshold: number; readonly members: readonly string[] }
    readonly recoveryPublicKeys?: readonly string[]
  }) {
    const publicKeyLine = resolvePasskeyPublicKeyLine(input)
    const built = await buildPasskeyInceptionEntry({
      publicKeyLine,
      guardians: input.guardians,
      recoveryPublicKeys: input.recoveryPublicKeys,
    })
    return {
      publicKeyLine,
      entryBytesBase64: built.entryBytesBase64,
      challengeBase64Url: built.challengeBase64Url,
      namespace: built.namespace,
      warning: built.entry.guardians ? GUARDIAN_CONSENT_WARNING : null,
    }
  }

  /**
   * Verifies a signed passkey inception entry (accepting either a canonical armored SSHSIG `signature`
   * OR raw WebAuthn assertion bytes assembled via `encodeWebAuthnSignature`) and saves the local identity.
   */
  async createPasskey(input: {
    readonly entryBytesBase64: string
    readonly signature?: string
    readonly assertion?: WebAuthnAssertionInput
    readonly authenticatorDataBase64?: string
    readonly clientDataJsonBase64?: string
    readonly signatureDerBase64?: string
    readonly origin?: string
    readonly publicKeyLine?: string
    readonly displayName?: string
    readonly defaultNode?: string
    readonly credentialIdBase64Url?: string
  }): Promise<IdentityStatus> {
    if (typeof input.entryBytesBase64 !== 'string' || !input.entryBytesBase64.trim()) {
      throw new VaultHttpError(400, 'Provide entryBytesBase64.')
    }
    let armoredSignature: string
    if (typeof input.signature === 'string' && input.signature.trim()) {
      armoredSignature = input.signature
    } else {
      const assertion: WebAuthnAssertionInput | null = input.assertion
        ? input.assertion
        : input.authenticatorDataBase64 &&
            input.clientDataJsonBase64 &&
            input.signatureDerBase64 &&
            input.origin &&
            input.publicKeyLine
          ? {
              publicKeyLine: input.publicKeyLine,
              authenticatorDataBase64: input.authenticatorDataBase64,
              clientDataJsonBase64: input.clientDataJsonBase64,
              signatureDerBase64: input.signatureDerBase64,
              origin: input.origin,
            }
          : null
      if (!assertion) {
        throw new VaultHttpError(400, 'Provide either signature or WebAuthn assertion fields.')
      }
      armoredSignature = assemblePasskeySignature(assertion, KEYLOG_NAMESPACE)
    }

    const validatedCredId =
      input.credentialIdBase64Url !== undefined ? validateCredentialId(input.credentialIdBase64Url) : undefined
    const log: WireLogEntry[] = [{ bytes: input.entryBytesBase64, signatures: [armoredSignature] }]
    let status = await this.identity.saveIdentity({
      log,
      displayName: input.displayName,
      defaultNode: input.defaultNode,
    })
    if (validatedCredId !== undefined) {
      status = await this.identity.updateConfig({
        passkeyCredentialId: validatedCredId,
      })
    }
    return status
  }

  /**
   * Drafts a portable social guardian recovery request, pinning each requested guardian's verified local
   * contact head and optionally signing with local keys or browser WebAuthn assertions.
   */
  async draftRecovery(input: {
    readonly log: readonly WireLogEntry[]
    readonly newDevicePublicKeyLines: readonly string[]
    readonly guardianPersons: readonly string[]
    readonly recoveryPublicKeys?: readonly string[]
    readonly deviceSignatures?: readonly string[]
    readonly assertions?: readonly WebAuthnAssertionInput[]
    readonly newDeviceKeyPaths?: readonly string[]
  }) {
    const { log: decodedOldLog, wireLog: validatedOldWire } = validateWireLog(input.log, 'existing account key log')
    if (!Array.isArray(input.guardianPersons) || input.guardianPersons.length === 0) {
      throw new VaultHttpError(400, 'Provide guardianPersons.')
    }

    const verify = vaultLogReader(this.identityRepo.homeDir)
    const oldChecked = await verify(decodedOldLog)
    if (oldChecked.status === 'cannot-verify' && oldChecked.missingGuardians?.length) {
      throw new VaultHttpError(409, 'Cannot verify this key log: add or update the local guardian contacts first.')
    }
    if (oldChecked.status !== 'valid') {
      throw new VaultHttpError(400, `Old key log verification failed: ${oldChecked.reason}`)
    }

    const before = oldChecked.state.entries.at(-1)!
    const guardianSigners: GuardianSigner[] = []
    for (const gPerson of input.guardianPersons) {
      if (typeof gPerson !== 'string' || !/^keylog1:[0-9a-f]{64}$/.test(gPerson)) {
        throw new VaultHttpError(400, `Invalid guardian person ID: ${String(gPerson)}`)
      }
      const contact = this.contactsRepo.getContact(gPerson.slice('keylog1:'.length))
      if (!contact || !Array.isArray(contact.log) || contact.log.length === 0) {
        throw new VaultHttpError(
          409,
          `Missing local contact for guardian ${gPerson}. Add this friend in Contacts first.`,
        )
      }
      const gChecked = await verify(decodeWireLog(contact.log))
      if (gChecked.status !== 'valid' || gChecked.state.person !== gPerson) {
        throw new VaultHttpError(409, `Stored contact log for guardian ${gPerson} could not be verified.`)
      }
      guardianSigners.push({ person: gChecked.state.person, keylog: gChecked.state.head })
    }

    const built = await buildGuardianRecoveryEntry({
      before,
      newDevicePublicKeyLines: input.newDevicePublicKeyLines,
      guardianSigners,
      recoveryPublicKeys: input.recoveryPublicKeys,
    })

    const deviceSignatures: string[] = []
    const seen = new Set<string>()
    const addSig = (s: string) => {
      if (!seen.has(s)) {
        seen.add(s)
        deviceSignatures.push(s)
      }
    }
    for (const sig of input.deviceSignatures ?? []) {
      if (typeof sig === 'string' && sig.trim()) addSig(sig)
    }
    for (const assertion of input.assertions ?? []) {
      addSig(assemblePasskeySignature(assertion, KEYLOG_NAMESPACE))
    }
    for (const keyPath of input.newDeviceKeyPaths ?? []) {
      if (typeof keyPath !== 'string' || !keyPath.trim()) continue
      const signed = await this.signer.sign({
        keyPath: keyPath.trim(),
        bytes: built.entryBytes,
        namespace: KEYLOG_NAMESPACE,
      })
      addSig(signed.signature)
    }

    const request: VaultRecoveryRequest = {
      v: 1,
      kind: VAULT_RECOVERY_REQUEST_KIND,
      person: oldChecked.state.person,
      entryId: built.entryId,
      log: validatedOldWire,
      entryBytes: built.entryBytesBase64,
      deviceSignatures,
    }

    return {
      request,
      challengeBase64Url: built.challengeBase64Url,
      namespace: KEYLOG_NAMESPACE,
      addedDevices: built.addedDevices,
      needsDeviceSignatures: deviceSignatures.length < built.addedDevices.length,
      needsPasskeySigning: built.needsPasskeySigning,
      warning: GUARDIAN_CONSENT_WARNING,
    }
  }

  /**
   * As a guardian, verifies a friend's recovery request against the local guardian identity and signs
   * `entryBytes` under `GUARDIAN_RECOVERY_NAMESPACE` (`xpscapes-guardian-recover@1`).
   */
  async approveRecovery(input: { readonly request: unknown }): Promise<{
    readonly approval: VaultRecoveryApproval
    readonly summary: {
      readonly targetPerson: string
      readonly previousHead: string
      readonly entryId: string
      readonly newDevices: readonly string[]
      readonly nextRecoveryKeyCount: number
      readonly guardians: { readonly threshold: number; readonly members: readonly string[] } | null
      readonly guardiansChanged: boolean
    }
    readonly warning: string
  }> {
    const self = await this.identity.loadVerified()
    if (!self) {
      throw new VaultHttpError(400, 'Initialize your local identity before approving a friend’s recovery.')
    }
    const { request, log: targetLog, entryBytes, entry } = parseVaultRecoveryRequest(input.request)
    const verify = vaultLogReader(this.identityRepo.homeDir)
    const targetChecked = await verify(targetLog)
    if (targetChecked.status === 'cannot-verify' && targetChecked.missingGuardians?.length) {
      throw new VaultHttpError(409, 'Cannot verify target key log: missing local guardian contacts.')
    }
    if (targetChecked.status !== 'valid') {
      throw new VaultHttpError(400, `Target key log in request is invalid: ${targetChecked.reason}`)
    }
    if (targetChecked.state.person !== request.person) {
      throw new VaultHttpError(400, 'Recovery request person ID does not match embedded key log.')
    }
    const actualEntryId = await recordId('keylog1', entryBytes)
    if (actualEntryId !== request.entryId) {
      throw new VaultHttpError(400, 'Recovery request entryId does not match entryBytes.')
    }
    if (entry.previous !== targetChecked.state.head || entry.seq !== targetChecked.state.entries.length) {
      throw new VaultHttpError(400, 'Recovery entry does not continue the embedded key log head.')
    }

    const targetHead = targetChecked.state.entries.at(-1)!.entry
    if (!targetHead.guardians || !targetHead.guardians.members.includes(self.state.person)) {
      throw new VaultHttpError(
        403,
        `Your identity (${self.state.person}) is not an authorized guardian on the current head of ${request.person}.`,
      )
    }

    const myPin = entry.guardianSigners?.find((s) => s.person === self.state.person)
    if (!myPin) {
      throw new VaultHttpError(403, `Your identity (${self.state.person}) is not a pinned guardian in this request.`)
    }
    const pinnedSelf = self.state.entries.find((e) => e.id === myPin.keylog)
    if (!pinnedSelf) {
      throw new VaultHttpError(409, `Pinned guardian head ${myPin.keylog} is not present in your local key log.`)
    }

    for (const suite of pinnedSelf.entry.suites) {
      if (suiteInfo(suite)?.allowsRecovery !== true) {
        throw new VaultHttpError(403, `Guardian suite ${suite} is not allowed for recovery.`)
      }
    }

    const forbidden = new Set<string>()
    for (const item of targetChecked.state.entries) {
      for (const d of item.entry.devices) forbidden.add(d)
      for (const r of item.entry.reveals ?? []) forbidden.add(keyLine(r))
    }
    for (const d of entry.devices) forbidden.add(d)

    const config = this.identityRepo.readConfig()
    const configuredPaths = [
      ...new Set(
        [config.primaryKeyPath, config.backupKeyPath, config.pqKeyPath].filter(
          (p): p is string => typeof p === 'string' && p.trim().length > 0,
        ),
      ),
    ]
    if (!configuredPaths.length) {
      throw new VaultHttpError(400, 'Configure primaryKeyPath in Identity settings before approving a recovery.')
    }

    const pinnedDevices = new Set(pinnedSelf.entry.devices)
    const headHasHardware = pinnedSelf.entry.devices.some(isHardwareSuite)

    // Partition candidates strictly: any path whose `.pub` exists on disk and is unreadable/ineligible/forbidden
    // is permanently disqualified and NEVER falls back to calling `signer.sign`.
    const eligibleWithPub: { path: string; line: string; suite: string }[] = []
    const withoutPubPaths: string[] = []
    for (const path of configuredPaths) {
      const pubPath = `${path}.pub`
      if (existsSync(pubPath)) {
        try {
          const clean = keyLine(readFileSync(pubPath, 'utf8').trim())
          if (pinnedDevices.has(clean) && suiteInfo(clean)?.allowsRecovery === true && !forbidden.has(clean)) {
            eligibleWithPub.push({ path, line: clean, suite: clean.slice(0, clean.indexOf(' ')) })
          }
        } catch {
          // Malformed .pub on disk -> disqualified, never sign.
        }
      } else {
        withoutPubPaths.push(path)
      }
    }

    // Select at most ONE key per required suite from eligibleWithPub (+ at most ONE hardware key if required).
    const selectedPubPaths: string[] = []
    const usedPaths = new Set<string>()
    const coveredSuites = new Set<string>()
    let coveredHardware = false

    for (const suite of pinnedSelf.entry.suites) {
      const match = eligibleWithPub.find((c) => c.suite === suite)
      if (match) {
        if (!usedPaths.has(match.path)) {
          usedPaths.add(match.path)
          selectedPubPaths.push(match.path)
        }
        coveredSuites.add(suite)
        if (isHardwareSuite(match.line)) coveredHardware = true
      }
    }
    if (headHasHardware && !coveredHardware) {
      const hw = eligibleWithPub.find((c) => isHardwareSuite(c.line))
      if (hw) {
        if (!usedPaths.has(hw.path)) {
          usedPaths.add(hw.path)
          selectedPubPaths.push(hw.path)
        }
        coveredHardware = true
      }
    }

    const missingSuites = new Set(pinnedSelf.entry.suites.filter((s) => !coveredSuites.has(s)))
    let stillNeedsHardware = headHasHardware && !coveredHardware

    // Fail closed BEFORE any signing if requirements are unmet and there are no missing-.pub fallback paths.
    if ((missingSuites.size > 0 || stillNeedsHardware) && withoutPubPaths.length === 0) {
      if (missingSuites.size > 0) {
        const firstMissing = [...missingSuites][0]!
        throw new VaultHttpError(403, `No eligible local key configured for required guardian suite ${firstMissing}.`)
      }
      throw new VaultHttpError(403, 'Your pinned head includes a FIDO2 hardware key; configure it to approve.')
    }

    const signatures: string[] = []
    const signedSuites = new Set<string>()
    const signedLines = new Set<string>()
    let signedHardware = false

    for (const keyPath of selectedPubPaths) {
      const signed = await this.signer.sign({
        keyPath,
        bytes: entryBytes,
        namespace: GUARDIAN_RECOVERY_NAMESPACE,
      })
      const clean = keyLine(signed.key)
      if (!pinnedDevices.has(clean) || suiteInfo(clean)?.allowsRecovery !== true || forbidden.has(clean)) {
        throw new VaultHttpError(403, 'The signing key is not an eligible guardian device at your pinned head.')
      }
      const suite = clean.slice(0, clean.indexOf(' '))
      const needSuite = pinnedSelf.entry.suites.includes(suite) && !signedSuites.has(suite)
      const needHw = headHasHardware && !signedHardware && isHardwareSuite(clean)
      if (!needSuite && !needHw) continue
      if (!signedLines.has(clean)) {
        signedLines.add(clean)
        signatures.push(signed.signature)
        signedSuites.add(suite)
        if (isHardwareSuite(clean)) signedHardware = true
      }
    }

    // Fallback strictly for configured key paths without an on-disk `.pub` file (e.g., mock test signers),
    // stopping as soon as every required suite and hardware floor is satisfied, never emitting duplicate suite sigs.
    if (missingSuites.size > 0 || stillNeedsHardware) {
      for (const keyPath of withoutPubPaths) {
        if (missingSuites.size === 0 && !stillNeedsHardware) break
        const signed = await this.signer.sign({
          keyPath,
          bytes: entryBytes,
          namespace: GUARDIAN_RECOVERY_NAMESPACE,
        })
        const clean = keyLine(signed.key)
        if (!pinnedDevices.has(clean)) {
          throw new VaultHttpError(403, 'The signing key is not an active device at your pinned guardian head.')
        }
        if (suiteInfo(clean)?.allowsRecovery !== true) {
          throw new VaultHttpError(403, 'The signing key suite is not allowed for guardian recovery.')
        }
        if (forbidden.has(clean)) {
          throw new VaultHttpError(403, 'A key shared with the target identity cannot approve its recovery.')
        }
        const suite = clean.slice(0, clean.indexOf(' '))
        const fillsSuite = missingSuites.has(suite)
        const fillsHardware = stillNeedsHardware && isHardwareSuite(clean)
        if (!fillsSuite && !fillsHardware) continue
        if (!signedLines.has(clean)) {
          signedLines.add(clean)
          signatures.push(signed.signature)
          if (fillsSuite) missingSuites.delete(suite)
          if (isHardwareSuite(clean)) {
            signedHardware = true
            stillNeedsHardware = false
          }
          signedSuites.add(suite)
        }
      }
    }

    for (const suite of pinnedSelf.entry.suites) {
      if (!signedSuites.has(suite)) {
        throw new VaultHttpError(403, `Missing guardian signature for required suite ${suite}.`)
      }
    }
    if (headHasHardware && !signedHardware) {
      throw new VaultHttpError(403, 'Your pinned head includes a FIDO2 hardware key; a hardware signature is required.')
    }

    const guardiansChanged =
      entry.guardians === undefined ||
      entry.guardians.threshold !== targetHead.guardians.threshold ||
      entry.guardians.members.length !== targetHead.guardians.members.length ||
      entry.guardians.members.some((m, i) => m !== targetHead.guardians!.members[i])

    return {
      approval: {
        v: 1,
        kind: VAULT_RECOVERY_APPROVAL_KIND,
        guardian: self.state.person,
        keylog: pinnedSelf.id,
        entryId: request.entryId,
        signatures,
      },
      summary: {
        targetPerson: request.person,
        previousHead: targetChecked.state.head,
        entryId: request.entryId,
        newDevices: [...entry.devices],
        nextRecoveryKeyCount: entry.next.length,
        guardians: entry.guardians
          ? { threshold: entry.guardians.threshold, members: [...entry.guardians.members] }
          : null,
        guardiansChanged,
      },
      warning: GUARDIAN_CONSENT_WARNING,
    }
  }

  /**
   * Merges device signatures + guardian approvals, verifies the full recovered log with `vaultLogReader`
   * (failing closed with 409 if any guardian contact is missing), and optionally saves as the local identity.
   */
  async finishRecovery(input: {
    readonly request: unknown
    readonly approvals: readonly unknown[]
    readonly deviceSignatures?: readonly string[]
    readonly assertions?: readonly WebAuthnAssertionInput[]
    readonly save?: boolean
    readonly displayName?: string
    readonly defaultNode?: string
    readonly primaryKeyPath?: string
    readonly backupKeyPath?: string
    readonly pqKeyPath?: string
    readonly credentialIdBase64Url?: string
  }): Promise<{
    readonly status: IdentityStatus | null
    readonly person: string
    readonly head: string
    readonly log: readonly WireLogEntry[]
  }> {
    const { request, entryBytes, entry } = parseVaultRecoveryRequest(input.request)
    const actualEntryId = await recordId('keylog1', entryBytes)
    if (actualEntryId !== request.entryId) {
      throw new VaultHttpError(400, 'Recovery request entryId does not match entryBytes.')
    }
    if (!Array.isArray(input.approvals) || input.approvals.length === 0) {
      throw new VaultHttpError(400, 'Provide guardian approvals.')
    }
    const parsedApprovals = input.approvals.map((a) => parseVaultRecoveryApproval(a))

    const deviceSigs = [...request.deviceSignatures]
    for (const sig of input.deviceSignatures ?? []) {
      if (typeof sig === 'string' && sig.trim()) deviceSigs.push(sig)
    }
    for (const assertion of input.assertions ?? []) {
      deviceSigs.push(assemblePasskeySignature(assertion, KEYLOG_NAMESPACE))
    }

    const signatures = mergeVaultRecoverySignatures(
      deviceSigs,
      parsedApprovals,
      request.entryId,
      entry.guardianSigners ?? [],
    )
    const fullWireLog: WireLogEntry[] = [
      ...request.log.map((e) => ({ bytes: e.bytes, signatures: [...e.signatures] })),
      { bytes: request.entryBytes, signatures },
    ]

    const checked = await vaultLogReader(this.identityRepo.homeDir)(decodeWireLog(fullWireLog))
    if (checked.status === 'cannot-verify' && checked.missingGuardians?.length) {
      throw new VaultHttpError(
        409,
        'Cannot verify this recovery. Add or update the guardians’ local contacts and try again.',
      )
    }
    if (checked.status !== 'valid') {
      throw new VaultHttpError(400, `Recovered key log verification failed: ${checked.reason}`)
    }
    if (checked.state.person !== request.person) {
      throw new VaultHttpError(400, 'Recovered key log person ID does not match the request.')
    }

    const validatedCredId =
      input.credentialIdBase64Url !== undefined ? validateCredentialId(input.credentialIdBase64Url) : undefined
    let status: IdentityStatus | null = null
    if (input.save) {
      status = await this.identity.saveIdentity({
        log: fullWireLog,
        displayName: input.displayName,
        defaultNode: input.defaultNode,
        primaryKeyPath: input.primaryKeyPath,
        backupKeyPath: input.backupKeyPath,
        pqKeyPath: input.pqKeyPath,
      })
      if (validatedCredId !== undefined) {
        status = await this.identity.updateConfig({
          passkeyCredentialId: validatedCredId,
        })
      }
    }

    return {
      status,
      person: checked.state.person,
      head: checked.state.head,
      log: fullWireLog,
    }
  }
}
