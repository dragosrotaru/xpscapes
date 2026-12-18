import { choose } from '@xpscapes/protocol/people/attention'
import { normalizeVaultNodeOrigin } from '../../../lib/node-url.ts'
import { VaultHttpError } from '../../../lib/security.ts'
import type { ContactsRepo } from '../../contacts/_repo/contacts-repo.ts'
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
    return {
      rules,
      totalOffers: offers.length,
      follow: hydrate(selected.follow),
      introduced: hydrate(selected.introduced),
      showcase: hydrate(selected.showcase),
    }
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
        at: Date.parse(repo.latest.publishedAt) || Date.now(),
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
