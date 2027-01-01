import { describe, expect, it } from 'vitest'
import { encodeRecord, type Value } from '../../release/_domain/record.ts'
import { MAX_VENUE_HISTORY, readVenueBody, venueItemKind, venueStatus } from './venue.ts'

const now = new Date('2026-12-01T00:00:00.000Z')
const at = (offset: number) => new Date(now.getTime() + offset).toISOString()
const person = 'keylog1:' + 'a'.repeat(64)
const item = {
  release: 'stmt1:' + 'b'.repeat(64),
  project: 'Iris',
  branch: 'main',
  manifest: 'sha256:' + 'c'.repeat(64),
  author: person,
  hints: ['nodekey1:' + 'd'.repeat(64)],
}
const issue = {
  v: 1,
  kind: 'venue',
  venue: null,
  sequence: 0,
  previous: null,
  curator: person,
  title: 'Night music',
  description: '',
  maxPerAuthor: 1,
  items: [item],
  issued: at(0),
  expires: at(86400000),
}
const decode = (patch: Record<string, Value> = {}) => readVenueBody(encodeRecord({ ...issue, ...patch }), now)

describe('The shared venue reader', () => {
  it('separates the allowed clock difference from when an issue appears', () => {
    const early = decode({ issued: at(900000), expires: at(900000 + 30 * 86400000) })
    expect(venueStatus(early, now)).toBe('scheduled')
    expect(venueStatus(early, new Date(early.issued))).toBe('active')
    expect(venueStatus(early, new Date(early.expires))).toBe('expired')
    expect(venueStatus(decode({ issued: at(-1000), expires: at(0) }), now)).toBe('expired')
    expect(() => decode({ issued: at(900001) })).toThrow()
  })
  it('checks real calendar dates, absolute times and the 30-day limit', () => {
    const invalidDates: Record<string, Value>[] = [
      { issued: '2026-11-31T00:00:00Z' },
      { issued: '2026-12-01T00:00:00' },
      { expires: at(0) },
      { expires: at(30 * 86400000 + 1) },
    ]
    for (const patch of invalidDates) expect(() => decode(patch)).toThrow()
    expect(() => readVenueBody(encodeRecord(issue), new Date(NaN))).toThrow()
    expect(decode({ issued: '2026-11-30T19:00:00-05:00', expires: at(30 * 86400000) }).sequence).toBe(0)
  })
  it('bounds a full history and binds each numbered issue to a venue and predecessor', () => {
    expect(decode().venue).toBeNull()
    const next = { previous: item.release, venue: 'venue1:' + 'e'.repeat(64) }
    expect(decode({ ...next, sequence: MAX_VENUE_HISTORY - 1 }).previous).toBe(item.release)
    expect(() => decode({ ...next, sequence: MAX_VENUE_HISTORY })).toThrow()
    expect(() => decode(next)).toThrow()
    expect(() => decode({ sequence: 1 })).toThrow()
    expect(() => readVenueBody(new Uint8Array(65537), now)).toThrow()
  })
  it('checks text, allowed fields, duplicate works, authors and closed node hints', () => {
    expect(decode().items[0]?.hints).toEqual(item.hints)
    const invalidItems: Record<string, Value>[] = [
      { project: ' ' },
      { branch: 'line\nnext' },
      { title: 'line\u202enext' },
      { hints: ['https://example.org'] },
      { extra: 'no' },
    ]
    for (const patch of invalidItems) {
      expect(() => decode({ items: [{ ...item, ...patch }] })).toThrow()
    }
    const second = { ...item, release: 'stmt1:' + '9'.repeat(64), manifest: 'sha256:' + '0'.repeat(64) }
    expect(() => decode({ items: [item, second] })).toThrow()
    expect(() => decode({ items: [item, item], maxPerAuthor: 2 })).toThrow()
    expect(decode({ items: [item, second], maxPerAuthor: 2 }).items.length).toBe(2)
  })
  it('supports optional multi-artifact metadata while preserving legacy scape-only compatibility', () => {
    const legacy = decode()
    expect(legacy.items[0]?.kind).toBeUndefined()
    expect(venueItemKind(legacy.items[0]!)).toBe('scape')
    expect(Object.hasOwn(legacy.items[0]!, 'kind')).toBe(false)
    expect(Object.hasOwn(legacy.items[0]!, 'slug')).toBe(false)

    const enriched = decode({
      items: [
        {
          ...item,
          kind: 'skill',
          slug: 'tx6-rig',
          version: '1.0.0',
          license: 'CC-BY-4.0',
          tags: ['midi', 'hardware'],
        },
      ],
    })
    expect(enriched.items[0]).toMatchObject({
      kind: 'skill',
      slug: 'tx6-rig',
      version: '1.0.0',
      license: 'CC-BY-4.0',
      tags: ['midi', 'hardware'],
    })
    expect(venueItemKind(enriched.items[0]!)).toBe('skill')

    const badMeta: Record<string, Value>[] = [
      { kind: 'widget' },
      { slug: 'Bad_Slug' },
      { version: 'v1.0.0' },
      { license: 'bad license with spaces' },
      { tags: ['dup', 'dup'] },
      { tags: Array.from({ length: 13 }, (_, i) => `t-${i}`) },
    ]
    for (const patch of badMeta) {
      expect(() => decode({ items: [{ ...item, ...patch }] })).toThrow()
    }
    // VEN-5 anti-Sybil cap stays enforced on v: 1
    expect(() => decode({ maxPerAuthor: 4 })).toThrow()
  })
})
