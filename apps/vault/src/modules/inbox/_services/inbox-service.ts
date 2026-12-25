import {
  readVenueList,
  readVenueHistory,
  type LoadVenueData,
  type VenueHint,
} from '@xpscapes/protocol/people/venue-pages'
import { nodeApi, NodeHttpError } from '@xpscapes/protocol/node/public-api'
import { compareLogs, type LogState } from '@xpscapes/protocol/keylog'
import { venueStatus, MAX_VENUE_HISTORY } from '@xpscapes/protocol/people/venue'
import { choose } from '@xpscapes/protocol/people/attention'
import { readVaultCatalog } from '../../../lib/node-catalog.ts'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
import { vaultLogReader } from '../../identity/_repo/local-guardians.ts'
import { decodeWireLog, type WireLogEntry } from '../../identity/_domain/identity.ts'
import {
  chooseVenues,
  decodeVenueRecord,
  MAX_VENUE_RECORD_BYTES,
  VENUE_ATTENTION_DEFAULTS,
  verifySignedVenueChain,
  verifySignedVenueStatement,
  type StoredSubscribedVenue,
} from '../_domain/venues.ts'
import type { InboxRepo, StoredInboxRules, StoredOffer } from '../_repo/inbox-repo.ts'

export class InboxService {
  private readonly repo: InboxRepo
  private readonly contacts: ContactsRepo

  constructor(options: { repo: InboxRepo; contacts: ContactsRepo }) {
    this.repo = options.repo
    this.contacts = options.contacts
  }

  /** Computes the local attention view strictly on-device with zero telemetry. */
  view() {
    const rules = this.repo.readRules()
    const offers = this.repo.readOffers()
    const selected = choose(
      offers,
      {
        perIntroducer: rules.perIntroducer,
        slots: rules.slots,
        showcase: rules.showcase,
        mutedAuthors: new Set(rules.mutedAuthors),
        mutedRoutes: new Set(rules.mutedRoutes),
      },
      new Set(rules.shown),
    )
    const offerMap = new Map(offers.map((o) => [o.id, o]))
    const contactsById = new Map(this.contacts.listContacts().map((c) => [c.person, c.displayName]))
    const hydrate = (list: typeof selected.follow) =>
      list.map((item) => ({
        ...offerMap.get(item.id),
        ...item,
        authorName: contactsById.get(item.author) ?? item.author.slice(0, 18),
      }))
    const alreadySelectedContent = new Set<string>()
    for (const item of [...selected.follow, ...selected.introduced, ...selected.showcase]) {
      if (item.same) alreadySelectedContent.add(item.same)
      alreadySelectedContent.add(item.id)
    }
    const recentAuthors = new Map<string, number>(Object.entries(this.repo.readAuthorHistory()))
    const now = new Date()
    const subscribedVenues = this.repo.readVenues().filter((v) => venueStatus(v.record, now) !== 'scheduled')
    const venueWorks = chooseVenues(subscribedVenues, {
      now,
      totalSlots: VENUE_ATTENTION_DEFAULTS.totalVenueSlots,
      perVenueSlots: VENUE_ATTENTION_DEFAULTS.perVenueSlots,
      maxVenueShare: VENUE_ATTENTION_DEFAULTS.maxVenueShare,
      authorDedupWindowMs: VENUE_ATTENTION_DEFAULTS.authorDedupWindowMs,
      mutedAuthors: new Set(rules.mutedAuthors),
      mutedRoutes: new Set(rules.mutedRoutes),
      alreadySelectedContent,
      shownContent: new Set(rules.shown),
      recentAuthors,
    }).map((w) => ({
      ...w,
      authorName: contactsById.get(w.author) ?? w.author.slice(0, 18),
      curatorName: contactsById.get(w.curator) ?? w.curator.slice(0, 18),
    }))
    return {
      rules,
      totalOffers: offers.length,
      follow: hydrate(selected.follow),
      introduced: hydrate(selected.introduced),
      showcase: hydrate(selected.showcase),
      venues: venueWorks,
      subscribedVenues: subscribedVenues.map((v) => ({
        id: v.id,
        venue: v.record.venue,
        sequence: v.record.sequence,
        curator: v.record.curator,
        curatorName: contactsById.get(v.record.curator) ?? v.record.curator.slice(0, 18),
        title: v.record.title,
        description: v.record.description,
        itemCount: v.record.items.length,
        expires: v.record.expires,
        muted: v.muted,
        attenuation: v.attenuation,
        nodeUrl: v.nodeUrl ?? null,
      })),
    }
  }

  private peekVenueRecord(statement: unknown, now: Date) {
    const rawObj = statement && typeof statement === 'object' ? (statement as { recordBytesBase64?: unknown }) : null
    if (!rawObj || typeof rawObj.recordBytesBase64 !== 'string') {
      throw new VaultHttpError(400, 'Expected venue statement { recordBytesBase64, signer }.')
    }
    if (rawObj.recordBytesBase64.length > Math.ceil((MAX_VENUE_RECORD_BYTES * 4) / 3) + 8) {
      throw new VaultHttpError(400, 'Venue record exceeds size cap.')
    }
    const bytes = Buffer.from(rawObj.recordBytesBase64, 'base64')
    if (bytes.byteLength > MAX_VENUE_RECORD_BYTES) {
      throw new VaultHttpError(400, 'Venue record exceeds size cap.')
    }
    return decodeVenueRecord(bytes, now)
  }

  private async resolveCuratorState(
    curator: string,
    explicitLog?: readonly WireLogEntry[],
    cleanNode?: string,
    load?: LoadVenueData,
  ): Promise<LogState> {
    const curatorHex = curator.slice('keylog1:'.length)
    const verify = vaultLogReader(this.contacts.homeDir)
    const storedContact = this.contacts.getContact(curatorHex)
    if (!storedContact && this.contacts.hasContactFile(curatorHex))
      throw new VaultHttpError(409, 'Check the saved curator contact before continuing.')
    let trustedState: LogState | null = null
    if (storedContact) {
      const checkedContact = await verify(decodeWireLog(storedContact.log))
      if (
        checkedContact.status !== 'valid' ||
        checkedContact.state.person !== curator ||
        storedContact.person !== curator ||
        storedContact.personHex !== curatorHex
      )
        throw new VaultHttpError(
          409,
          'Cannot check the saved curator. Check their key history and guardian records before continuing.',
        )
      trustedState = checkedContact.state
    }

    if (explicitLog && Array.isArray(explicitLog) && explicitLog.length > 0) {
      const checked = await verify(decodeWireLog(explicitLog))
      if (checked.status !== 'valid') {
        throw new VaultHttpError(403, `Curator key log invalid: ${checked.reason}`)
      }
      if (checked.state.person !== curator) {
        throw new VaultHttpError(403, 'Curator key log does not match venue curator.')
      }
      if (trustedState) {
        const rel = compareLogs(checked.state, trustedState)
        if (rel === 'conflict' || rel === 'other-person') {
          throw new VaultHttpError(409, 'Provided curator key log conflicts with trusted contact log.')
        }
        return rel === 'ahead' ? checked.state : trustedState
      }
      return checked.state
    }

    const remote = async (origin: string) => {
      const read = load ?? nodeApi(origin, AbortSignal.timeout(15000), fetch).read
      try {
        const result = await read('/api/v1/identities/' + encodeURIComponent(curator))
        if (!result || typeof result !== 'object') throw Error('Invalid identity.')
        return result as { log?: WireLogEntry[] }
      } catch (error) {
        if (error instanceof NodeHttpError && error.status === 404) return {}
        throw new VaultHttpError(502, 'Could not read the curator’s public key log.')
      }
    }

    if (trustedState) {
      if (cleanNode) {
        try {
          const idJson = await remote(cleanNode)
          if (Array.isArray(idJson.log) && idJson.log.length > 0) {
            const checkedRemote = await verify(decodeWireLog(idJson.log))
            if (
              checkedRemote.status === 'valid' &&
              checkedRemote.state.person === curator &&
              compareLogs(checkedRemote.state, trustedState) === 'ahead'
            ) {
              return checkedRemote.state
            }
          }
        } catch {
          // Keep trusted local contact log when node fetch fails.
        }
      }
      return trustedState
    }

    if (cleanNode) {
      const idJson = await remote(cleanNode)
      if (Array.isArray(idJson.log) && idJson.log.length > 0) {
        const checkedRemote = await verify(decodeWireLog(idJson.log))
        if (checkedRemote.status !== 'valid') {
          throw new VaultHttpError(403, `Curator key log invalid: ${checkedRemote.reason}`)
        }
        if (checkedRemote.state.person !== curator) {
          throw new VaultHttpError(403, 'Node returned key log for a different curator.')
        }
        return checkedRemote.state
      }
    }

    throw new VaultHttpError(
      400,
      'Curator key log is required (import the curator as a contact or provide curatorLog/nodeUrl).',
    )
  }

  /**
   * Cryptographically verifies a curator-signed `xpscapes-venue@1` statement locally against the curator's
   * verified key log (preferring trusted local contacts before optional node fetch) and subscribes on-device.
   */
  async subscribeVenue(input: {
    readonly statement: unknown
    readonly curatorLog?: readonly WireLogEntry[]
    readonly nodeUrl?: string
    readonly now?: Date
  }) {
    const now = input.now ?? new Date()
    const cleanNode = input.nodeUrl?.trim() ? normalizeVaultNodeOrigin(input.nodeUrl.trim()) : undefined
    const hinted = this.peekVenueRecord(input.statement, now)
    const curatorState = await this.resolveCuratorState(hinted.curator, input.curatorLog, cleanNode)

    const existingList = this.repo.readVenues()
    const existing = existingList.find((v) => v.record.venue === hinted.venue)
    const verified = await verifySignedVenueStatement(input.statement, {
      curatorState,
      previousVenue: existing
        ? {
            id: existing.id,
            venue: existing.record.venue,
            sequence: existing.record.sequence,
            curator: existing.record.curator,
          }
        : null,
      now,
    })

    const nextEntry: StoredSubscribedVenue = {
      id: verified.id,
      record: verified.record,
      statement: verified.statement,
      ...(cleanNode ? { nodeUrl: cleanNode } : existing?.nodeUrl ? { nodeUrl: existing.nodeUrl } : {}),
      subscribedAt: existing?.subscribedAt ?? now.toISOString(),
      muted: existing?.muted ?? false,
      attenuation: existing?.attenuation ?? 1,
    }
    const updated = [...existingList.filter((v) => v.record.venue !== verified.record.venue), nextEntry]
    this.repo.saveVenues(updated)
    return nextEntry
  }

  /**
   * Atomically verifies a complete genesis-to-tip curated venue `history[]` chain (supporting expired historical
   * ancestors that prove continuity to an active tip) and persists the verified active tip on-device.
   */
  async subscribeVenueChain(input: {
    readonly statements: readonly unknown[]
    readonly remote?: { hint: VenueHint; ids: readonly string[]; load: LoadVenueData }
    readonly curatorLog?: readonly WireLogEntry[]
    readonly nodeUrl?: string
    readonly now?: Date
  }) {
    if (!Array.isArray(input.statements) || input.statements.length === 0) {
      throw new VaultHttpError(400, 'Venue history chain must contain at least one statement.')
    }
    if (input.statements.length > MAX_VENUE_HISTORY)
      throw new VaultHttpError(400, `Venue history exceeds ${MAX_VENUE_HISTORY} issues.`)
    const now = input.now ?? new Date()
    const cleanNode = input.nodeUrl?.trim() ? normalizeVaultNodeOrigin(input.nodeUrl.trim()) : undefined
    const genesisHint = this.peekVenueRecord(input.statements[0], now)
    const curatorState = await this.resolveCuratorState(
      genesisHint.curator,
      input.curatorLog,
      cleanNode,
      input.remote?.load,
    )

    const existingList = this.repo.readVenues()
    const existing = existingList.find((v) => v.record.venue === genesisHint.venue)
    const verifiedTip = await verifySignedVenueChain(input.statements, {
      curatorState,
      expectedIds: input.remote?.ids,
      existingVenue: existing
        ? {
            id: existing.id,
            venue: existing.record.venue,
            sequence: existing.record.sequence,
            curator: existing.record.curator,
          }
        : null,
      now,
    })

    if (input.remote) {
      const { hint } = input.remote
      if (
        verifiedTip.id !== hint.id ||
        verifiedTip.record.venue !== hint.venue ||
        verifiedTip.record.sequence + 1 !== hint.historyCount ||
        venueStatus(verifiedTip.record, input.now ?? new Date()) !== 'active'
      )
        throw new VaultHttpError(409, 'Venue history does not match the selected active issue.')
    }
    // A different pull or a local preference edit can finish while we verify signatures.
    const current = this.repo.readVenues()
    const saved = current.find((v) => v.record.venue === verifiedTip.record.venue)
    if (saved?.id !== existing?.id) throw new VaultHttpError(409, 'The local subscription changed. Try again.')
    const nextEntry: StoredSubscribedVenue = {
      id: verifiedTip.id,
      record: verifiedTip.record,
      statement: verifiedTip.statement,
      ...(cleanNode ? { nodeUrl: cleanNode } : saved?.nodeUrl ? { nodeUrl: saved.nodeUrl } : {}),
      subscribedAt: saved?.subscribedAt ?? now.toISOString(),
      muted: saved?.muted ?? false,
      attenuation: saved?.attenuation ?? 1,
    }
    const updated = [...current.filter((v) => v.record.venue !== verifiedTip.record.venue), nextEntry]
    this.repo.saveVenues(updated)
    return nextEntry
  }

  /** Pulls active curated venues from a node and cryptographically verifies each genesis-to-tip chain atomically. */
  async pullVenuesFromNode(nodeUrl: string, now?: Date, after?: string) {
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    if (after !== undefined && (typeof after !== 'string' || !/^venue1:[0-9a-f]{64}$/.test(after)))
      throw new VaultHttpError(400, 'Invalid venue cursor.')
    const signal = AbortSignal.timeout(30000)
    const load = nodeApi(clean, signal, fetch, 'venues').read
    const { hints, nextCursor } = await readVenueList(load, after).catch(() => {
      throw new VaultHttpError(502, 'Could not read the venue directory.')
    })
    let verified = 0
    let skipped = 0
    for (const hint of hints) {
      try {
        const history = await readVenueHistory(load, hint)
        await this.subscribeVenueChain({
          statements: history.map((row) => row.statement),
          nodeUrl: clean,
          now,
          remote: { hint, ids: history.map((row) => row.id), load },
        })
        verified++
      } catch {
        skipped++
      }
    }
    return { verified, skipped, nextCursor }
  }

  /** Purely local mute/attenuation for one venue — never transmitted to any server. */
  setVenuePreference(input: { venue: string; muted?: boolean; attenuation?: number }) {
    const list = this.repo.readVenues()
    const found = list.find((v) => v.record.venue === input.venue)
    if (!found) throw new VaultHttpError(404, 'Subscribed venue not found.')
    const attenuation =
      typeof input.attenuation === 'number' && Number.isFinite(input.attenuation)
        ? Math.max(0, Math.min(1, input.attenuation))
        : found.attenuation
    const updated = list.map((v) =>
      v.record.venue === input.venue ? { ...v, muted: input.muted ?? v.muted, attenuation } : v,
    )
    this.repo.saveVenues(updated)
    return this.view()
  }

  /** Records that an author was seen on-device (feeds the 7-day rolling author dedup window). */
  markAuthorSeen(author: string, now = new Date()): void {
    const history = this.repo.readAuthorHistory()
    history[author] = now.getTime()
    this.repo.saveAuthorHistory(history)
  }

  addOffer(offer: StoredOffer): StoredOffer {
    if (!offer.id || !offer.author || !offer.route) {
      throw new VaultHttpError(400, 'Offer requires id, author, and route.')
    }
    const offers = this.repo.readOffers()
    const filtered = offers.filter((o) => o.id !== offer.id)
    const next = [{ ...offer, at: offer.at || Date.now() }, ...filtered]
    this.repo.saveOffers(next)
    return next[0]!
  }

  /** Pulls latest Scape releases from a node catalog into the local inbox without reporting reads back. */
  async pullFromNode(nodeUrl: string): Promise<{ added: number; total: number }> {
    const catalog = await readVaultCatalog(nodeUrl)
    const contactSet = new Set(this.contacts.listContacts().map((c) => c.person))
    const existing = new Map(this.repo.readOffers().map((o) => [o.id, o]))
    let added = 0
    for (const repo of catalog.repos) {
      if (!repo.latest) continue
      // Keep the first local receipt and source, even if another node advertises the same ID.
      const prior = existing.get(repo.latest.id)
      if (prior) {
        if (prior.nodeUrl && prior.author === repo.owner && (prior.route === 'follow' || prior.route === 'showcase')) {
          existing.set(prior.id, { ...prior, route: contactSet.has(prior.author) ? 'follow' : 'showcase' })
        }
        continue
      }
      const route = contactSet.has(repo.owner) ? 'follow' : 'showcase'
      added += 1
      existing.set(repo.latest.id, {
        id: repo.latest.id,
        author: repo.owner,
        route,
        // SIM-7: Use reader's own receipt clock, NEVER an unsigned node-supplied timestamp!
        at: Date.now(),
        same: repo.latest.manifest,
        title: repo.latest.title,
        repo: repo.name,
        nodeUrl: catalog.origin,
        scapeUrl: repo.latest.scapeUrl,
        proofUrl: repo.latest.proofUrl,
        trustUrl: repo.latest.trustUrl,
      })
    }
    const merged = [...existing.values()]
    this.repo.saveOffers(merged)
    return { added, total: merged.length }
  }

  updateRules(patch: Partial<StoredInboxRules>): StoredInboxRules {
    const prev = this.repo.readRules()
    const next: StoredInboxRules = {
      perIntroducer: patch.perIntroducer ?? prev.perIntroducer,
      slots: patch.slots ?? prev.slots,
      showcase: patch.showcase ?? prev.showcase,
      mutedAuthors: patch.mutedAuthors ?? prev.mutedAuthors,
      mutedRoutes: patch.mutedRoutes ?? prev.mutedRoutes,
      shown: patch.shown ?? prev.shown,
    }
    this.repo.saveRules(next)
    return next
  }

  mute(input: { author?: string; route?: string; topic?: string }): StoredInboxRules {
    const prev = this.repo.readRules()
    const mutedAuthors = new Set(prev.mutedAuthors)
    const mutedRoutes = new Set(prev.mutedRoutes)
    if (input.author) mutedAuthors.add(input.author)
    if (input.route) mutedRoutes.add(input.topic ? `${input.route} ${input.topic}` : input.route)
    return this.updateRules({ mutedAuthors: [...mutedAuthors], mutedRoutes: [...mutedRoutes] })
  }
}
