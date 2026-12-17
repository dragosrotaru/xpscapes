import { describe, expect, it } from 'vitest'
import { choose, sharedFriends, type Offer, type Rules } from './attention.ts'

const rules: Rules = { perIntroducer: 1, slots: 3, showcase: 1, mutedAuthors: new Set(), mutedRoutes: new Set() }
const offer = (id: string, author: string, route: string, at: number, extra: Partial<Offer> = {}): Offer => ({
  id,
  author,
  route,
  at,
  ...extra,
})

describe('what a reader sees', () => {
  it('gives one place to a thousand drafts of one person through one introducer', () => {
    const flood = Array.from({ length: 1000 }, (_, i) => offer('w' + i, 'spammer', 'bob', 1000 + i))
    const view = choose([...flood, offer('x', 'carol', 'dan', 5)], rules)
    expect(view.introduced.map((o) => o.author)).toEqual(['spammer', 'carol'])
  })

  it('goes round the introducers in turn, so a busy friend does not starve a quiet one', () => {
    const busy = Array.from({ length: 50 }, (_, i) => offer('h' + i, 'a' + i, 'hub', 100 + i))
    const view = choose([...busy, offer('q', 'quiet-maker', 'quiet', 1)], { ...rules, perIntroducer: 2 })
    expect(view.introduced.map((o) => o.route)).toEqual(['hub', 'quiet', 'hub'])
  })

  it('honours "I know you, I love your stories, please stop sending me music"', () => {
    const view = choose(
      [offer('s', 'x', 'bob', 2, { topic: 'stories' }), offer('m', 'y', 'bob', 3, { topic: 'music' })],
      {
        ...rules,
        mutedRoutes: new Set(['bob music']),
      },
    )
    expect(view.introduced.map((o) => o.id)).toEqual(['s'])
  })

  it('keeps a place for the showcase when the introductions are full', () => {
    const full = ['b', 'c', 'd'].map((r, i) => offer('i' + i, 'm' + i, r, 10 + i))
    const view = choose([...full, offer('new', 'newcomer', 'showcase', 1), offer('again', 'm0', 'showcase', 0)], rules)
    expect(view.introduced).toHaveLength(3)
    expect(view.showcase.map((o) => o.author)).toEqual(['newcomer'])
  })

  it('gives one place to one work that came by two routes, and the follow wins', () => {
    const view = choose(
      [offer('a', 'zoe', 'bob', 5, { same: 'work' }), offer('b', 'zoe', 'follow', 4, { same: 'work' })],
      rules,
    )
    expect(view.follow.map((o) => o.id)).toEqual(['b'])
    expect(view.introduced).toEqual([])
  })

  it('does not show again what the reader saw, and shows nothing of a muted author', () => {
    const view = choose(
      [offer('a', 'zoe', 'bob', 5), offer('b', 'max', 'bob', 6)],
      { ...rules, mutedAuthors: new Set(['max']) },
      new Set(['a']),
    )
    expect(view.introduced).toEqual([])
  })
})

describe('"shared friend" on a request', () => {
  it('counts only a contact who met the person in person', () => {
    const contacts = new Set(['ann', 'ben'])
    const mets = [
      { issuer: 'ann', subject: 'fake', channel: 'online' as const },
      { issuer: 'ben', subject: 'real', channel: 'in-person' as const },
      { issuer: 'stranger', subject: 'real', channel: 'in-person' as const },
    ]
    expect(sharedFriends('fake', contacts, mets)).toEqual([])
    expect(sharedFriends('real', contacts, mets)).toEqual(['ben'])
  })
})
