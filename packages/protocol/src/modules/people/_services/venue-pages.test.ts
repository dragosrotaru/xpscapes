import { describe, expect, it, vi } from 'vitest'
import { readVenueHistory, readVenueList } from './venue-pages.ts'

const id = (i: number) => 'stmt1:' + i.toString(16).padStart(64, '0')
const name = (i: number) => 'venue1:' + i.toString(16).padStart(64, '0')
const hint = { venue: name(1), id: id(16), historyCount: 17 }
const issue = (i: number) => ({ id: id(i), statement: {} })
const page = {
  venue: hint.venue,
  tip: hint.id,
  historyCount: 17,
  history: Array.from({ length: 16 }, (_, i) => issue(i)),
  nextCursor: 16,
}
const last = { ...page, history: [issue(16)], nextCursor: null }

describe('bounded venue discovery', () => {
  it('saves the last whole collection as the exclusive cursor when all histories would exceed 128 issues', async () => {
    const other = { venue: name(2), id: id(500), historyCount: 112 }
    const load = vi
      .fn()
      .mockResolvedValueOnce({ venues: [hint, other], nextCursor: null })
      .mockResolvedValueOnce({ venues: [other], nextCursor: null })
    const first = await readVenueList(load)
    expect(first).toEqual({ hints: [hint], nextCursor: hint.venue })
    expect(await readVenueList(load, first.nextCursor!)).toEqual({ hints: [other], nextCursor: null })
    expect(load.mock.calls).toEqual([['/api/v1/venues'], ['/api/v1/venues?cursor=' + encodeURIComponent(hint.venue)]])
  })
  it('rejects invalid or repeated cursors, oversized or unordered directories and inline histories', async () => {
    const load = vi.fn()
    await expect(readVenueList(load, 'https://example.org')).rejects.toThrow(/inconsistent/)
    expect(load).not.toHaveBeenCalled()
    for (const listing of [
      { venues: [], nextCursor: hint.venue },
      { venues: [hint], nextCursor: name(3) },
      { venues: [hint, { ...hint, venue: name(0) }], nextCursor: null },
      { venues: [hint, hint], nextCursor: null },
      { venues: [{ ...hint, history: [] }], nextCursor: null },
      { venues: [{ ...hint, historyCount: 129 }], nextCursor: null },
      { venues: Array.from({ length: 13 }, (_, i) => ({ ...hint, venue: name(i) })), nextCursor: null },
    ])
      await expect(readVenueList(async () => listing)).rejects.toThrow(/inconsistent/)
    await expect(readVenueList(async () => ({ venues: [hint], nextCursor: null }), hint.venue)).rejects.toThrow(
      /inconsistent/,
    )
  })
  it('binds every page to one tip, venue and count and checks forward progress', async () => {
    const load = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(last)
    expect(await readVenueHistory(load, hint)).toEqual([...page.history, ...last.history])
    expect(load.mock.calls).toEqual(
      [0, 16].map((cursor) => [
        '/api/v1/venues/' + encodeURIComponent(hint.venue) + '/history?cursor=' + cursor + '&limit=16',
      ]),
    )
    for (const patch of [
      { venue: name(2) },
      { tip: id(4) },
      { historyCount: 18 },
      { nextCursor: 16 },
      { nextCursor: 'https://example.org' },
      { history: [] },
      { history: [issue(5)] },
      { history: [issue(17)] },
      { history: [issue(16), issue(17)] },
    ]) {
      const changed = vi
        .fn()
        .mockResolvedValueOnce(page)
        .mockResolvedValueOnce({ ...last, ...patch })
      await expect(readVenueHistory(changed, hint)).rejects.toThrow(/inconsistent/)
      expect(changed).toHaveBeenCalledTimes(2)
    }
    for (const patch of [
      { nextCursor: null },
      { nextCursor: 0 },
      { nextCursor: 1 },
      { history: page.history.slice(1) },
    ]) {
      const truncated = vi.fn().mockResolvedValue({ ...page, ...patch })
      await expect(readVenueHistory(truncated, hint)).rejects.toThrow(/inconsistent/)
      expect(truncated).toHaveBeenCalledTimes(1)
    }
  })
})
