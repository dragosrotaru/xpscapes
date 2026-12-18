import { join } from 'node:path'
import type { Offer } from '@xpscapes/protocol/people/attention'
import { ensurePrivateDir, readJsonIfExists, writePrivateJsonAtomic } from '../../../lib/store.ts'
import type { StoredSubscribedVenue } from '../_domain/venues.ts'

export type StoredInboxRules = {
  readonly perIntroducer: number
  readonly slots: number
  readonly showcase: number
  readonly mutedAuthors: readonly string[]
  readonly mutedRoutes: readonly string[]
  readonly shown: readonly string[]
}

export type StoredOffer = Offer & {
  readonly title?: string
  readonly repo?: string
  readonly nodeUrl?: string
  readonly scapeUrl?: string
  readonly proofUrl?: string
  readonly trustUrl?: string
}

const DEFAULT_RULES: StoredInboxRules = {
  perIntroducer: 2,
  slots: 12,
  showcase: 3,
  mutedAuthors: [],
  mutedRoutes: [],
  shown: [],
}

export class InboxRepo {
  readonly dir: string

  constructor(homeDir: string) {
    this.dir = join(homeDir, 'inbox')
    ensurePrivateDir(this.dir)
  }

  readRules(): StoredInboxRules {
    return readJsonIfExists<StoredInboxRules>(join(this.dir, 'rules.json')) ?? DEFAULT_RULES
  }

  saveRules(rules: StoredInboxRules): void {
    writePrivateJsonAtomic(join(this.dir, 'rules.json'), rules)
  }

  readOffers(): StoredOffer[] {
    return readJsonIfExists<StoredOffer[]>(join(this.dir, 'offers.json')) ?? []
  }

  saveOffers(offers: readonly StoredOffer[]): void {
    writePrivateJsonAtomic(join(this.dir, 'offers.json'), offers)
  }

  readVenues(): StoredSubscribedVenue[] {
    return readJsonIfExists<StoredSubscribedVenue[]>(join(this.dir, 'venues.json')) ?? []
  }

  saveVenues(venues: readonly StoredSubscribedVenue[]): void {
    writePrivateJsonAtomic(join(this.dir, 'venues.json'), venues)
  }

  readAuthorHistory(): Record<string, number> {
    return readJsonIfExists<Record<string, number>>(join(this.dir, 'author-history.json')) ?? {}
  }

  saveAuthorHistory(history: Record<string, number>): void {
    writePrivateJsonAtomic(join(this.dir, 'author-history.json'), history)
  }
}
