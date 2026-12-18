import { verifyLog } from '@xpscapes/protocol/keylog'
import { choose } from '@xpscapes/protocol/people/attention'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
import { decodeWireLog, type WireLogEntry } from '../../identity/_domain/identity.ts'
import {
  chooseVenues,
  decodeVenueRecord,
  VENUE_ATTENTION_DEFAULTS,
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
    const subscribedVenues = this.repo.readVenues()
    const venueWorks = chooseVenues(subscribedVenues, {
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

  /**
   * Cryptographically verifies a curator-signed `xpscapes-venue@1` statement locally against the curator's
   * verified key log (either provided inline or fetched from contacts/node) and subscribes on-device.
   */
  async subscribeVenue(input: {
    readonly statement: unknown
    readonly curatorLog?: readonly WireLogEntry[]
    readonly nodeUrl?: string
    readonly now?: Date
  }) {
    const now = input.now ?? new Date()
    let curatorLog = input.curatorLog
    const cleanNode = input.nodeUrl?.trim() ? normalizeVaultNodeOrigin(input.nodeUrl.trim()) : undefined

    if (!curatorLog && cleanNode) {
      const rawObj = input.statement as { recordBytesBase64?: string } | null
      if (rawObj && typeof rawObj.recordBytesBase64 === 'string') {
        const hinted = decodeVenueRecord(Buffer.from(rawObj.recordBytesBase64, 'base64'), now)
        const storedContact = this.contacts.getContact(hinted.curator)
        if (storedContact) {
          curatorLog = storedContact.log
        } else {
          const idRes = await fetch(`${cleanNode}/api/v1/identities/${encodeURIComponent(hinted.curator)}`)
          if (idRes.ok) {
            const idJson = (await idRes.json()) as { log?: WireLogEntry[] }
            curatorLog = idJson.log
          }
        }
      }
    }

    if (!curatorLog) {
      const rawObj = input.statement as { recordBytesBase64?: string } | null
      if (rawObj && typeof rawObj.recordBytesBase64 === 'string') {
        const hinted = decodeVenueRecord(Buffer.from(rawObj.recordBytesBase64, 'base64'), now)
        curatorLog = this.contacts.getContact(hinted.curator)?.log
      }
    }
    if (!curatorLog || !Array.isArray(curatorLog) || curatorLog.length === 0) {
      throw new VaultHttpError(
        400,
        'Curator key log is required (import the curator as a contact or provide curatorLog/nodeUrl).',
      )
    }

    const checkedLog = await verifyLog(decodeWireLog(curatorLog))
    if (checkedLog.status !== 'valid') {
      throw new VaultHttpError(403, `Curator key log invalid: ${checkedLog.reason}`)
    }

    const existingList = this.repo.readVenues()
    // Peek venueId safely: sequence 0 derives venue1 from genesis bytes; sequence > 0 carries record.venue.
    let targetVenueId: string | null = null
    try {
      const preVerified = await verifySignedVenueStatement(input.statement, {
        curatorState: checkedLog.state,
        previousVenue: null,
        now,
      })
      targetVenueId = preVerified.record.venue
    } catch (error) {
      if (error instanceof VaultHttpError && error.status === 409) {
        const rawObj = input.statement as { recordBytesBase64?: unknown }
        if (typeof rawObj?.recordBytesBase64 === 'string') {
          const decoded = decodeVenueRecord(Buffer.from(rawObj.recordBytesBase64, 'base64'), now)
          targetVenueId = decoded.venue
        }
      } else {
        throw error
      }
    }
    const existing = targetVenueId ? existingList.find((v) => v.record.venue === targetVenueId) : undefined
    const verified = await verifySignedVenueStatement(input.statement, {
      curatorState: checkedLog.state,
      previousVenue: existing
        ? { id: existing.id, sequence: existing.record.sequence, curator: existing.record.curator }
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

  /** Pulls active curated venues from a node and cryptographically verifies each genesis-to-tip chain locally. */
  async pullVenuesFromNode(nodeUrl: string): Promise<{ verified: number; skipped: number }> {
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const res = await fetch(`${clean}/api/v1/venues`)
    if (!res.ok) throw new VaultHttpError(res.status, 'Could not fetch curated venues from node.')
    const data = (await res.json()) as {
      venues?: Array<{ statement?: unknown; history?: Array<{ statement?: unknown; record?: { sequence?: number } }> }>
    }
    let verified = 0
    let skipped = 0
    for (const v of data.venues ?? []) {
      const chain =
        Array.isArray(v.history) && v.history.length > 0
          ? [...v.history].toSorted((a, b) => (a.record?.sequence ?? 0) - (b.record?.sequence ?? 0))
          : [{ statement: v.statement }]
      let advanced = false
      let failed = false
      for (const step of chain) {
        try {
          await this.subscribeVenue({ statement: step.statement, nodeUrl: clean })
          advanced = true
        } catch (err) {
          // If we already hold an earlier sequence in this chain, skip already-applied older issues (409) and continue walking forward.
          if (err instanceof VaultHttpError && err.status === 409) continue
          failed = true
          break
        }
      }
      if (advanced && !failed) verified += 1
      else skipped += 1
    }
    return { verified, skipped }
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
    const clean = normalizeVaultNodeOrigin(nodeUrl)
    const res = await fetch(`${clean}/api/v1/catalog`)
    if (!res.ok) throw new VaultHttpError(res.status, 'Could not fetch node catalog.')
    const catalog = (await res.json()) as {
      repos?: {
        name: string
        owner: string
        latest: {
          id: string
          title: string
          manifest: string
          scapeUrl: string
          proofUrl: string
          trustUrl: string
          publishedAt: string
        } | null
      }[]
    }
    const contactSet = new Set(this.contacts.listContacts().map((c) => c.person))
    const existing = new Map(this.repo.readOffers().map((o) => [o.id, o]))
    let added = 0
    for (const repo of catalog.repos ?? []) {
      if (!repo.latest) continue
      const route = contactSet.has(repo.owner) ? 'follow' : 'showcase'
      if (!existing.has(repo.latest.id)) added += 1
      existing.set(repo.latest.id, {
        id: repo.latest.id,
        author: repo.owner,
        route,
        // SIM-7: Use reader's own receipt clock, NEVER an unsigned node-supplied timestamp!
        at: Date.now(),
        same: repo.latest.manifest,
        title: repo.latest.title,
        repo: repo.name,
        nodeUrl: clean,
        scapeUrl: `${clean}${repo.latest.scapeUrl}`,
        proofUrl: `${clean}${repo.latest.proofUrl}`,
        trustUrl: `${clean}${repo.latest.trustUrl}`,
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
