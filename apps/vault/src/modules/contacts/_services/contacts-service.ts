import { randomBytes } from 'node:crypto'
import { compareLogs, type LogState } from '@xpscapes/protocol/keylog'
import {
  encode,
  MAX_DAYS,
  NAMESPACES,
  saltedId,
  verifyDiscovery,
  verifyMet,
  verifyWithdraw,
  type Discovery,
  type Met,
  type Signature,
  type Withdraw,
} from '@xpscapes/protocol/people/records'
import { decodeRecord } from '@xpscapes/protocol/record'
import { meetsHumanCustody } from '@xpscapes/protocol/suites'
import { fetchVaultNodeJson } from '../../../lib/node-fetch.ts'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import { decodeB64, encodeB64 } from '../../../lib/store.ts'
import { vaultLogReader } from '../../identity/_repo/local-guardians.ts'
import { decodeWireLog, type WireLogEntry } from '../../identity/_domain/identity.ts'
import type { IdentityService } from '../../identity/_services/identity-service.ts'
import { verifyVaultKeyBinding, type VaultKeyBinding } from '../../vault/_domain/key-binding.ts'
import { deserializePublicKey, type SerializedVaultPublicKey } from '../../vault/_repo/vault-repo.ts'
import {
  computeMeetPinHash,
  computeVaultKeyBindingId,
  encodeReceiptUri as encodeCompactReceiptUri,
  parseMeetOrReceiptUri,
  pinHashesEqual,
  type ReceiptKind,
} from '../_domain/meet-uri.ts'
import {
  buildDiscoveryPreview,
  evaluateSocialPaths,
  type StoredContact,
  type StoredDiscoveryRecord,
  type StoredMetRecord,
  type StoredWithdrawRecord,
} from '../_domain/social.ts'
import type { ContactsRepo } from '../_repo/contacts-repo.ts'

export class ContactsService {
  private readonly repo: ContactsRepo
  private readonly identity: IdentityService

  constructor(options: { repo: ContactsRepo; identity: IdentityService }) {
    this.repo = options.repo
    this.identity = options.identity
  }

  private async logStateFor(person: string): Promise<LogState | undefined> {
    const self = await this.identity.loadVerified()
    if (self && self.state.person === person) return self.state
    if (!/^keylog1:[0-9a-f]{64}$/.test(person)) return undefined
    const contact = this.repo.getContact(person.slice('keylog1:'.length))
    if (!contact) return undefined
    const checked = await vaultLogReader(this.repo.homeDir)(decodeWireLog(contact.log))
    return checked.status === 'valid' && checked.state.person === person && contact.person === person
      ? checked.state
      : undefined
  }

  async listAll() {
    const self = await this.identity.loadVerified()
    const contacts = this.repo.listContacts()
    const mets = this.repo.listMets()
    const withdraws = this.repo.listWithdraws()
    const discoveries = this.repo.listDiscoveries()
    const graph = self
      ? await evaluateSocialPaths({ selfPerson: self.state.person, contacts, mets, withdraws, discoveries })
      : { paths: [], sharedByPerson: {}, withdrawnMetIds: [] }
    return { contacts, mets, withdraws, discoveries, ...graph }
  }

  async importContact(input: {
    displayName: string
    log: readonly WireLogEntry[]
    trustNote?: string
    vaultPublicKey?: SerializedVaultPublicKey
    vaultKeyBinding?: VaultKeyBinding
    confirmKeyChange?: boolean
    expectedPerson?: string
    expectedPinHash?: string
  }): Promise<StoredContact> {
    if (!input.displayName?.trim()) throw new VaultHttpError(400, 'Give this contact a display name.')
    if (!Array.isArray(input.log) || !input.log.length) throw new VaultHttpError(400, 'Missing contact key log.')
    if (input.vaultPublicKey !== undefined) {
      try {
        deserializePublicKey(input.vaultPublicKey)
      } catch (err) {
        if (input.expectedPinHash !== undefined) {
          throw new VaultHttpError(
            409,
            `Meet URI pin mismatch: invalid PQ vaultPublicKey returned by node (${err instanceof Error ? err.message : String(err)}).`,
          )
        }
        throw new VaultHttpError(
          400,
          `Invalid PQ vaultPublicKey in contact card: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    const verify = vaultLogReader(this.repo.homeDir)
    const checked = await verify(decodeWireLog(input.log))
    if (checked.status === 'cannot-verify' && checked.missingGuardians?.length)
      throw new VaultHttpError(
        409,
        'Cannot verify this recovery. Add or update the guardians’ local contacts and try again.',
      )
    if (checked.status !== 'valid') {
      throw new VaultHttpError(400, `Contact key log invalid: ${checked.reason}`)
    }
    const person = checked.state.person
    if (input.expectedPerson && input.expectedPerson !== person) {
      throw new VaultHttpError(
        input.expectedPinHash !== undefined ? 409 : 400,
        'Card person ID does not match the verified key log.',
      )
    }
    if (input.vaultPublicKey !== undefined) {
      try {
        await verifyVaultKeyBinding({
          binding: input.vaultKeyBinding,
          expectedPerson: person,
          expectedPublicKey: input.vaultPublicKey,
          state: checked.state,
        })
      } catch (err) {
        if (input.expectedPinHash !== undefined) {
          throw new VaultHttpError(
            409,
            `Meet URI pin mismatch: node returned an invalid or tampered PQ vaultKeyBinding (${err instanceof Error ? err.message : String(err)}).`,
          )
        }
        throw err
      }
    }
    if (input.expectedPinHash !== undefined) {
      const fetchedVaultKeyId = input.vaultPublicKey ? input.vaultPublicKey.id : null
      const fetchedBindingId =
        input.vaultPublicKey && input.vaultKeyBinding ? computeVaultKeyBindingId(input.vaultKeyBinding) : null
      const pinMatched = checked.state.entries.some((entry) =>
        pinHashesEqual(
          computeMeetPinHash({
            person,
            head: entry.id,
            vaultKeyId: fetchedVaultKeyId,
            bindingId: fetchedBindingId,
          }),
          input.expectedPinHash!,
        ),
      )
      if (!pinMatched) {
        throw new VaultHttpError(
          409,
          'Meet URI pin mismatch: fetched key log head or PQ vault key binding does not match pinned hash h.',
        )
      }
    }
    const personHex = person.slice('keylog1:'.length)
    const existing = this.repo.getContact(personHex)
    if (!existing && this.repo.hasContactFile(personHex))
      throw new VaultHttpError(409, 'Check the saved contact before replacing its key history.')
    if (existing) {
      const oldVerified = await verify(decodeWireLog(existing.log))
      if (
        oldVerified.status !== 'valid' ||
        oldVerified.state.person !== person ||
        existing.person !== person ||
        existing.personHex !== personHex
      )
        throw new VaultHttpError(
          409,
          'Cannot check the saved contact. Check its key history and guardian records before updating it.',
        )
      const rel = compareLogs(checked.state, oldVerified.state)
      if (rel === 'behind' || rel === 'conflict')
        throw new VaultHttpError(409, `Contact key log ${rel}: refusing rollback or fork.`)
      if (
        input.vaultPublicKey &&
        existing.vaultPublicKey &&
        existing.vaultPublicKey.id !== input.vaultPublicKey.id &&
        !input.confirmKeyChange
      ) {
        throw new VaultHttpError(
          409,
          `Contact ${existing.displayName} already pins PQ vault key ${existing.vaultPublicKey.id}. Pass confirmKeyChange: true to replace it with ${input.vaultPublicKey.id}.`,
        )
      }
    }
    const head = checked.state.entries.at(-1)!
    const vaultPublicKey = input.vaultPublicKey ?? existing?.vaultPublicKey
    const contact: StoredContact = {
      person,
      personHex,
      displayName: input.displayName.trim(),
      ...(input.trustNote ? { trustNote: input.trustNote.trim() } : {}),
      head: checked.state.head,
      seq: head.entry.seq,
      devices: [...head.entry.devices],
      suites: [...head.entry.suites],
      log: input.log,
      ...(vaultPublicKey ? { vaultPublicKey } : {}),
      addedAt: existing?.addedAt ?? new Date().toISOString(),
    }
    if (existing && JSON.stringify(this.repo.getContact(personHex)) !== JSON.stringify(existing))
      throw new VaultHttpError(409, 'The saved contact changed during this import. Check the new copy and try again.')
    this.repo.saveContact(contact)
    return contact
  }

  /** Imports a peer's cryptographically bound Identity & PQ Vault Card JSON exported from `/api/identity/card/sign`. */
  async importContactCard(input: {
    card: {
      readonly displayName?: string | null
      readonly person?: string | null
      readonly log?: readonly WireLogEntry[]
      readonly vaultPublicKey?: SerializedVaultPublicKey
      readonly vaultKeyBinding?: VaultKeyBinding
    }
    displayName?: string
    trustNote?: string
    confirmKeyChange?: boolean
  }): Promise<StoredContact> {
    if (!input.card || typeof input.card !== 'object') {
      throw new VaultHttpError(400, 'Provide a JSON identity & vault card object.')
    }
    const log = Array.isArray(input.card.log) ? input.card.log : []
    const displayName = (input.displayName ?? input.card.displayName ?? '').trim()
    if (!displayName) {
      throw new VaultHttpError(400, 'Provide a display name for this contact card.')
    }
    return this.importContact({
      displayName,
      log,
      trustNote: input.trustNote,
      vaultPublicKey: input.card.vaultPublicKey,
      vaultKeyBinding: input.card.vaultKeyBinding,
      confirmKeyChange: input.confirmKeyChange,
      expectedPerson: input.card.person ?? undefined,
    })
  }

  async fetchContactFromNode(
    nodeUrl: string,
    person: string,
    displayName: string,
    options?: { confirmKeyChange?: boolean; expectedPinHash?: string },
  ): Promise<StoredContact> {
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const { data } = await fetchVaultNodeJson<{
      log?: WireLogEntry[]
      vaultPublicKey?: SerializedVaultPublicKey
      vaultKeyBinding?: VaultKeyBinding
    }>(`${clean}/api/v1/identities/${encodeURIComponent(person)}`, {
      maxBytes: 2 * 1024 * 1024,
    })
    if (!Array.isArray(data.log)) throw new VaultHttpError(502, 'Node returned malformed identity response.')
    return this.importContact({
      displayName,
      log: data.log,
      expectedPerson: person,
      expectedPinHash: options?.expectedPinHash,
      ...(data.vaultPublicKey && data.vaultKeyBinding
        ? {
            vaultPublicKey: data.vaultPublicKey,
            vaultKeyBinding: data.vaultKeyBinding,
            confirmKeyChange: options?.confirmKeyChange,
          }
        : {}),
    })
  }

  /**
   * UX-14: Purely local inspection of a Tier 1 `xpscapes://meet?...` URI or Tier 2 `XPSCAPES://R/1/...`
   * offline compact receipt URI. Performs ZERO network calls so the UI shows a confirmation screen first.
   */
  async inspectMeetUri(uri: string) {
    const parsed = parseMeetOrReceiptUri(uri)
    const selfStatus = await this.identity.status()
    if (parsed.kind === 'meet') {
      const existing = this.repo.getContact(parsed.personHex)
      const sameDefaultNode =
        typeof selfStatus.config.defaultNode === 'string' &&
        selfStatus.config.defaultNode.trim().length > 0 &&
        (() => {
          try {
            return normalizeVaultNodeOrigin(selfStatus.config.defaultNode) === parsed.nodeOrigin
          } catch {
            return false
          }
        })()
      const warning = sameDefaultNode
        ? `Confirming will contact your configured node (${parsed.nodeOrigin}) over the network to fetch this person's key log and verify pin ${parsed.pinHash.slice(0, 12)}...`
        : `Confirming will contact ${parsed.nodeOrigin} over the network (revealing your IP address to that node) to fetch this person's key log and verify pin ${parsed.pinHash.slice(0, 12)}...`
      return {
        kind: 'meet' as const,
        person: parsed.person,
        nodeOrigin: parsed.nodeOrigin,
        displayName: parsed.displayName,
        pinHash: parsed.pinHash,
        warning,
        requiresNetwork: true,
        alreadyKnown: Boolean(existing),
        existingDisplayName: existing?.displayName ?? null,
      }
    }

    const person = parsed.kind === 'discovery' ? String(parsed.record.person ?? '') : String(parsed.record.issuer ?? '')
    const personHex = /^keylog1:[0-9a-f]{64}$/.test(person) ? person.slice('keylog1:'.length) : ''
    const existing = personHex ? this.repo.getContact(personHex) : null
    const isSelf = Boolean(selfStatus.person && selfStatus.person === person)
    const known = Boolean(existing || isSelf)
    const displayName = existing?.displayName ?? (isSelf ? (selfStatus.config.displayName ?? 'You') : null)
    const warning = known
      ? `Offline ${parsed.kind} receipt decoded with zero network calls. Confirm to verify its cryptographic signature locally and save it.`
      : `Offline ${parsed.kind} receipt decoded with zero network calls. The issuer (${person.slice(0, 18)}...) is not in your saved contacts yet — import their contact first so your device can verify the signature.`

    return {
      kind: parsed.kind,
      person,
      nodeOrigin: null,
      displayName,
      pinHash: null,
      warning,
      requiresNetwork: false,
      alreadyKnown: known,
      existingDisplayName: existing?.displayName ?? null,
      receipt: {
        kind: parsed.kind,
        keylog: parsed.signer.keylog,
        ...(parsed.kind === 'met'
          ? {
              subject: String(parsed.record.subject ?? ''),
              channel: String(parsed.record.channel ?? ''),
              issued: String(parsed.record.issued ?? ''),
              expires: String(parsed.record.expires ?? ''),
            }
          : parsed.kind === 'discovery'
            ? {
                peer: String(parsed.record.peer ?? ''),
                expires: String(parsed.record.expires ?? ''),
                excludeCount: Array.isArray(parsed.record.exclude) ? parsed.record.exclude.length : 0,
              }
            : {
                sequence: Number(parsed.record.sequence ?? 0),
                withdrawnCount: Array.isArray(parsed.record.withdrawn) ? parsed.record.withdrawn.length : 0,
              }),
      },
    }
  }

  /**
   * Imports a confirmed Tier 1 `xpscapes://meet?...` pointer (fetches from `nodeOrigin` and enforces UX-13
   * canonical pin hash `h`, throwing 409 on any mismatch) or a Tier 2 offline `XPSCAPES://R/1/...` receipt.
   */
  async importMeetUri(input: {
    uri: string
    displayName?: string
    confirmKeyChange?: boolean
    confirmed?: boolean
  }): Promise<
    | {
        readonly kind: 'meet'
        readonly contact: StoredContact
        readonly pinVerified: true
        readonly pinHash: string
        readonly nodeOrigin: string
      }
    | { readonly kind: 'met'; readonly record: StoredMetRecord }
    | { readonly kind: 'discovery'; readonly record: StoredDiscoveryRecord }
    | { readonly kind: 'withdraw'; readonly record: StoredWithdrawRecord }
  > {
    if (input.confirmed === false) {
      throw new VaultHttpError(400, 'Explicit user confirmation is required before importing a Meet URI.')
    }
    const parsed = parseMeetOrReceiptUri(input.uri)
    if (parsed.kind === 'meet') {
      const displayName = input.displayName?.trim() || parsed.displayName || parsed.person.slice(0, 18)
      const contact = await this.fetchContactFromNode(parsed.nodeOrigin, parsed.person, displayName, {
        confirmKeyChange: input.confirmKeyChange,
        expectedPinHash: parsed.pinHash,
      })
      return {
        kind: 'meet',
        contact,
        pinVerified: true,
        pinHash: parsed.pinHash,
        nodeOrigin: parsed.nodeOrigin,
      }
    }
    if (parsed.kind === 'met') {
      const record = await this.importMet({ bytesBase64: parsed.bytesBase64, signer: parsed.signer })
      return { kind: 'met', record }
    }
    if (parsed.kind === 'discovery') {
      const record = await this.importDiscovery({ bytesBase64: parsed.bytesBase64, signer: parsed.signer })
      return { kind: 'discovery', record }
    }
    const record = await this.importWithdraw({ bytesBase64: parsed.bytesBase64, signer: parsed.signer })
    return { kind: 'withdraw', record }
  }

  /** Encodes a signed `met`, `discovery`, or `withdraw` receipt into an offline `XPSCAPES://R/1/...` QR URI. */
  encodeReceiptUri(input: { kind: ReceiptKind; id?: string; bytesBase64?: string; signer?: Signature }): {
    uri: string
    kind: ReceiptKind
    chars: number
    alphanumeric: true
  } {
    let bytesBase64 = input.bytesBase64
    let signer = input.signer
    if ((!bytesBase64 || !signer) && input.id) {
      if (input.kind === 'met') {
        const found = this.repo.listMets().find((m) => m.id === input.id)
        if (!found) throw new VaultHttpError(404, `Meeting receipt ${input.id} not found.`)
        bytesBase64 = found.bytesBase64
        signer = found.signer
      } else if (input.kind === 'discovery') {
        const found = this.repo.listDiscoveries().find((d) => d.id === input.id)
        if (!found) throw new VaultHttpError(404, `Discovery receipt ${input.id} not found.`)
        bytesBase64 = found.bytesBase64
        signer = found.signer
      } else {
        const found = this.repo.listWithdraws().find((w) => w.id === input.id)
        if (!found) throw new VaultHttpError(404, `Withdrawal receipt ${input.id} not found.`)
        bytesBase64 = found.bytesBase64
        signer = found.signer
      }
    }
    if (!bytesBase64 || !signer) {
      throw new VaultHttpError(400, 'Provide { kind, bytesBase64, signer } or { kind, id } to encode a receipt URI.')
    }
    const uri = encodeCompactReceiptUri({ kind: input.kind, bytesBase64, signer })
    return { uri, kind: input.kind, chars: uri.length, alphanumeric: true }
  }

  /** Refreshes an existing contact's key log (and optional signed vault key card) from a node. */
  async refreshContactFromNode(
    nodeUrl: string,
    person: string,
    options?: { confirmKeyChange?: boolean },
  ): Promise<{ contact: StoredContact; updated: boolean }> {
    if (!/^keylog1:[0-9a-f]{64}$/.test(person)) {
      throw new VaultHttpError(400, 'Invalid contact person ID.')
    }
    const existing = this.repo.getContact(person.slice('keylog1:'.length))
    if (!existing) throw new VaultHttpError(404, `Contact ${person} is not saved yet.`)
    const prevSeq = existing.seq
    const contact = await this.fetchContactFromNode(nodeUrl, person, existing.displayName, options)
    return { contact, updated: contact.seq > prevSeq }
  }

  async issueMet(input: { subject: string; channel: 'in-person' | 'online'; days?: number }): Promise<StoredMetRecord> {
    const self = await this.identity.loadVerified()
    if (!self) throw new VaultHttpError(400, 'Initialize your identity before vouching for a meeting.')
    if (input.channel !== 'in-person' && input.channel !== 'online') {
      throw new VaultHttpError(400, 'Channel must be in-person or online.')
    }
    const maxDays = MAX_DAYS[input.channel]
    const days = Math.min(maxDays, Math.max(1, Math.floor(input.days ?? maxDays)))
    const now = new Date()
    const expires = new Date(now.getTime() + days * 86_400_000)
    const met: Met = {
      v: 1,
      kind: 'met',
      issuer: self.state.person,
      subject: input.subject,
      channel: input.channel,
      issued: now.toISOString(),
      expires: expires.toISOString(),
      salt: randomBytes(16).toString('hex'),
    }
    const bytes = encode(met)
    const signed = await this.identity.signAsSelf(bytes, NAMESPACES.met)
    const signer: Signature = { key: signed.key, keylog: signed.keylog, signature: signed.signature }
    return this.importMet({ bytesBase64: encodeB64(bytes), signer })
  }

  async importMet(input: { bytesBase64: string; signer: Signature }): Promise<StoredMetRecord> {
    const bytes = decodeB64(input.bytesBase64)
    const now = new Date()
    // Peek issuer only via verified contacts/self log states after verifyMet validates fields & signatures.
    let issuerLog: LogState | undefined
    const self = await this.identity.loadVerified()
    const candidates: LogState[] = []
    if (self) candidates.push(self.state)
    const verify = vaultLogReader(this.repo.homeDir)
    for (const c of this.repo.listContacts()) {
      const checked = await verify(decodeWireLog(c.log))
      if (checked.status === 'valid' && checked.state.person === c.person) candidates.push(checked.state)
    }
    for (const state of candidates) {
      // If the signer's key-log head has a FIDO2 hardware device, only a hardware key may sign met records.
      const headEntry = state.entries.find((e) => e.id === input.signer.keylog)?.entry
      if (headEntry && !meetsHumanCustody(headEntry, input.signer.key)) {
        continue
      }
      const attempt = await verifyMet(bytes, input.signer, { issuer: state, now })
      if (attempt.status === 'valid' && attempt.met && attempt.id) {
        issuerLog = state
        const stored: StoredMetRecord = {
          id: attempt.id,
          met: attempt.met,
          signer: input.signer,
          bytesBase64: input.bytesBase64,
          savedAt: now.toISOString(),
        }
        this.repo.saveMet(stored)
        return stored
      }
    }
    if (!issuerLog) {
      throw new VaultHttpError(400, 'Meeting record signature could not be verified against any known contact or self.')
    }
    throw new VaultHttpError(400, 'Meeting record verification failed.')
  }

  async issueWithdraw(input: { metIds: readonly string[] }): Promise<StoredWithdrawRecord> {
    const self = await this.identity.loadVerified()
    if (!self) throw new VaultHttpError(400, 'Initialize your identity before withdrawing a meeting record.')
    if (!Array.isArray(input.metIds) || !input.metIds.length) {
      throw new VaultHttpError(400, 'Provide at least one metId to withdraw.')
    }
    const allMets = this.repo.listMets()
    const existingWithdraws = this.repo.listWithdraws().filter((w) => w.withdraw.issuer === self.state.person)
    const latest = existingWithdraws.at(-1)
    const cumulative = new Set<string>(latest?.withdraw.withdrawn ?? [])

    for (const metId of input.metIds) {
      const found = allMets.find((m) => m.id === metId && m.met.issuer === self.state.person)
      if (!found) {
        throw new VaultHttpError(404, `Meeting record ${metId} issued by you was not found.`)
      }
      cumulative.add(await saltedId(found.met.salt, found.id))
    }

    const record: Withdraw = {
      v: 1,
      kind: 'withdraw',
      issuer: self.state.person,
      sequence: latest ? latest.withdraw.sequence + 1 : 0,
      previous: latest ? latest.id : null,
      withdrawn: [...cumulative].toSorted(),
    }
    const bytes = encode(record)
    const signed = await this.identity.signAsSelf(bytes, NAMESPACES.withdraw)
    const signer: Signature = { key: signed.key, keylog: signed.keylog, signature: signed.signature }
    return this.importWithdraw({ bytesBase64: encodeB64(bytes), signer })
  }

  async importWithdraw(input: { bytesBase64: string; signer: Signature }): Promise<StoredWithdrawRecord> {
    const bytes = decodeB64(input.bytesBase64)
    const self = await this.identity.loadVerified()
    const candidates: LogState[] = []
    if (self) candidates.push(self.state)
    for (const c of this.repo.listContacts()) {
      const state = await this.logStateFor(c.person)
      if (state) candidates.push(state)
    }
    for (const state of candidates) {
      const headEntry = state.entries.find((e) => e.id === input.signer.keylog)?.entry
      if (headEntry && !meetsHumanCustody(headEntry, input.signer.key)) {
        continue
      }
      const checked = await verifyWithdraw(bytes, input.signer, state)
      if (checked.status === 'valid' && checked.id && checked.withdrawn) {
        const parsed = decodeRecord(bytes) as unknown as Withdraw
        const existing = this.repo.listWithdraws().filter((w) => w.withdraw.issuer === parsed.issuer)
        const latest = existing.at(-1)
        if (latest) {
          if (parsed.sequence < latest.withdraw.sequence) {
            throw new VaultHttpError(409, 'Withdrawal log rollback refused.')
          }
          if (parsed.sequence === latest.withdraw.sequence && checked.id !== latest.id) {
            throw new VaultHttpError(409, 'Withdrawal log conflict at the same sequence number.')
          }
        }
        const stored: StoredWithdrawRecord = {
          id: checked.id,
          withdraw: parsed,
          signer: input.signer,
          bytesBase64: input.bytesBase64,
          savedAt: new Date().toISOString(),
        }
        this.repo.saveWithdraw(stored)
        return stored
      }
    }
    throw new VaultHttpError(
      400,
      'Withdrawal record signature could not be verified against any known contact or self.',
    )
  }

  async previewDiscovery(peer: string, exclude: readonly string[] = []) {
    const self = await this.identity.loadVerified()
    if (!self) throw new VaultHttpError(400, 'Initialize your identity first.')
    return buildDiscoveryPreview({
      selfPerson: self.state.person,
      peerPerson: peer,
      contacts: this.repo.listContacts(),
      mets: this.repo.listMets(),
      withdraws: this.repo.listWithdraws(),
      discoveries: this.repo.listDiscoveries(),
      pendingExcluded: exclude,
    })
  }

  async issueDiscovery(input: {
    peer: string
    exclude?: readonly string[]
    days?: number
  }): Promise<StoredDiscoveryRecord> {
    const self = await this.identity.loadVerified()
    if (!self) throw new VaultHttpError(400, 'Initialize your identity first.')
    const salt = randomBytes(16).toString('hex')
    const excludeHashes: string[] = []
    for (const person of input.exclude ?? []) {
      excludeHashes.push(await saltedId(salt, person))
    }
    const days = Math.min(90, Math.max(1, Math.floor(input.days ?? 90)))
    const now = new Date()
    const record: Discovery = {
      v: 1,
      kind: 'discovery',
      person: self.state.person,
      peer: input.peer,
      exclude: excludeHashes,
      salt,
      expires: new Date(now.getTime() + days * 86_400_000).toISOString(),
    }
    const bytes = encode(record)
    const signed = await this.identity.signAsSelf(bytes, NAMESPACES.discovery)
    const signer: Signature = { key: signed.key, keylog: signed.keylog, signature: signed.signature }
    return this.importDiscovery({ bytesBase64: encodeB64(bytes), signer })
  }

  async importDiscovery(input: { bytesBase64: string; signer: Signature }): Promise<StoredDiscoveryRecord> {
    const bytes = decodeB64(input.bytesBase64)
    const now = new Date()
    const self = await this.identity.loadVerified()
    const candidates: LogState[] = []
    if (self) candidates.push(self.state)
    for (const c of this.repo.listContacts()) {
      const state = await this.logStateFor(c.person)
      if (state) candidates.push(state)
    }
    for (const state of candidates) {
      // If the signer's key-log head has a FIDO2 hardware device, only a hardware key may sign discovery consent.
      const headEntry = state.entries.find((e) => e.id === input.signer.keylog)?.entry
      if (headEntry && !meetsHumanCustody(headEntry, input.signer.key)) {
        continue
      }
      const checked = await verifyDiscovery(bytes, input.signer, { person: state, now })
      if (checked.status === 'valid' && checked.discovery && checked.id) {
        const stored: StoredDiscoveryRecord = {
          id: checked.id,
          discovery: checked.discovery,
          signer: input.signer,
          bytesBase64: input.bytesBase64,
          savedAt: now.toISOString(),
        }
        this.repo.saveDiscovery(stored)
        return stored
      }
    }
    throw new VaultHttpError(
      400,
      'Discovery consent signature could not be verified against any known contact or self.',
    )
  }
}
