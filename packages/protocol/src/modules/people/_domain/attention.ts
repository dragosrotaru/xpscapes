/**
 * What a reader sees from the people they know. It is computed on the reader's device, from records that the
 * reader holds. No score travels, and nobody else learns what the reader muted or skipped.
 *
 * Rules, from the simulation and the five reviews of round 2:
 * - Each introducer has a small budget in each period. It is counted for the person who authorised a work, after
 *   a delegation is resolved, so a thousand drafts of one person's agents use one place.
 * - The places go round the introducers in turn, by the newest offer of each, never by popularity, so a quiet
 *   friend is not starved by a busy one.
 * - A few places are open to the showcase, so a person with no connection can be seen.
 * - "Shared friend" is shown only for a friend who met the person in person.
 */

export type Offer = {
  /** The ID of the work. */
  id: string
  /** The person who authorised the work. */
  author: string
  /** The introducer, or `follow` for a person that the reader follows, or `showcase`. */
  route: string
  /** A topic that the reader can mute for one route: "I love your stories, please stop sending me music". */
  topic?: string
  /** When the reader got it, on the reader's clock. */
  at: number
  /** The ID of equal content: two routes to one work use one place. */
  same?: string
}

export type Rules = {
  /** Places for each introducer in one period. */
  perIntroducer: number
  /** Places for introduced works in one period. */
  slots: number
  /** Places for the showcase in one period. */
  showcase: number
  mutedAuthors: ReadonlySet<string>
  /** A route, or a route and a topic as `route topic`. */
  mutedRoutes: ReadonlySet<string>
}

export type View = { follow: Offer[]; introduced: Offer[]; showcase: Offer[] }

/** Chooses what the reader sees in this period. `shown` holds the works that the reader saw before. */
export function choose(offers: readonly Offer[], rules: Rules, shown: ReadonlySet<string> = new Set()): View {
  const muted = (o: Offer) =>
    rules.mutedAuthors.has(o.author) ||
    rules.mutedRoutes.has(o.route) ||
    (o.topic !== undefined && rules.mutedRoutes.has(o.route + ' ' + o.topic))
  const fresh = offers.filter((o) => !muted(o) && !shown.has(o.same ?? o.id)).toSorted((a, b) => b.at - a.at)
  // One place for one work, whatever the number of routes. A follow comes before an introduction.
  const works = new Map<string, Offer>()
  for (const o of fresh) {
    const key = o.same ?? o.id
    const known = works.get(key)
    if (!known || (o.route === 'follow' && known.route !== 'follow')) works.set(key, o)
  }
  const all = [...works.values()].toSorted((a, b) => b.at - a.at)
  // Follows: in order of time, one place for each author in a period, so a burst becomes one group.
  const follow: Offer[] = []
  const followed = new Set<string>()
  for (const o of all.filter((x) => x.route === 'follow'))
    if (!followed.has(o.author)) {
      followed.add(o.author)
      follow.push(o)
    }
  // Introductions: in turn by introducer, each at most `perIntroducer`, each author once.
  const byRoute = new Map<string, Offer[]>()
  for (const o of all.filter((x) => x.route !== 'follow' && x.route !== 'showcase'))
    byRoute.set(o.route, [...(byRoute.get(o.route) ?? []), o])
  const introduced: Offer[] = []
  const authors = new Set(followed)
  const used = new Map<string, number>()
  const routes = [...byRoute.keys()].toSorted((a, b) => byRoute.get(b)![0]!.at - byRoute.get(a)![0]!.at)
  for (let added = true; added && introduced.length < rules.slots;) {
    added = false
    for (const route of routes) {
      if (introduced.length >= rules.slots || (used.get(route) ?? 0) >= rules.perIntroducer) continue
      const next = byRoute.get(route)!.find((o) => !authors.has(o.author))
      if (!next) continue
      introduced.push(next)
      authors.add(next.author)
      used.set(route, (used.get(route) ?? 0) + 1)
      added = true
    }
  }
  // The showcase: in the order that works came, one for each author, never one that the reader already has.
  const showcase: Offer[] = []
  for (const o of all.filter((x) => x.route === 'showcase').toSorted((a, b) => a.at - b.at)) {
    if (showcase.length >= rules.showcase || authors.has(o.author)) continue
    showcase.push(o)
    authors.add(o.author)
  }
  return { follow, introduced, showcase }
}

export type MetFact = { issuer: string; subject: string; channel: 'in-person' | 'online' }

/**
 * The friends of the reader that a request from `requester` can show as "shared friend": contacts of the
 * reader who met the requester in person. An online contact gives no proof, because a fake account wins
 * most of its acceptances through that line.
 */
export function sharedFriends(requester: string, contacts: ReadonlySet<string>, mets: readonly MetFact[]): string[] {
  return [
    ...new Set(
      mets
        .filter((m) => m.subject === requester && m.channel === 'in-person' && contacts.has(m.issuer))
        .map((m) => m.issuer),
    ),
  ].toSorted()
}
