import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import {
  testKey,
  inception,
  rotation,
  webAuthnKey,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { SK_ED25519 } from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { encodeRecord, recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import { nodeApi } from '../../../../../../packages/protocol/src/modules/node/_services/public-api.ts'
import { readVenues } from './venues.ts'

const now = Date.parse('2026-12-01T00:00:00Z')
const day = 86400000
const date = (offset) => new Date(now + offset).toISOString()
const base64 = (bytes) => Buffer.from(bytes).toString('base64')
const wire = (entry) => ({ bytes: base64(entry.bytes), signatures: entry.signatures })
const key = testKey('sk-ed25519')
const recovery = testKey('sk-ed25519')
const first = await inception([key], [recovery], [SK_ED25519])
const person = await recordId('keylog1', first.bytes)
const identity = { person, head: person, seq: 0, log: [wire(first)] }
const item = {
  release: 'stmt1:' + '1'.repeat(64),
  project: 'Iris',
  branch: 'scape/iris',
  manifest: 'sha256:' + '2'.repeat(64),
  author: 'keylog1:' + '3'.repeat(64),
  title: 'Iris',
  hints: ['nodekey1:' + 'a'.repeat(64)],
}
async function issue(patch = {}, device = key, flags = 5) {
  const fields = {
    v: 1,
    kind: 'venue',
    venue: null,
    sequence: 0,
    previous: null,
    curator: person,
    title: 'First lights',
    description: 'Music',
    maxPerAuthor: 1,
    items: [item],
    issued: date(0),
    expires: date(30 * day),
    ...patch,
  }
  const body = encodeRecord(fields)
  const venue = 'venue1:' + createHash('sha256').update('xpscapes:venue1\0').update(body).digest('hex')
  return {
    id: await recordId('stmt1', body),
    status: 'active',
    record: { ...fields, venue: fields.venue ?? venue },
    statement: {
      recordBytesBase64: base64(body),
      signer: { key: device.publicKey, keylog: person, signature: device.sign(body, 'xpscapes-venue@1', flags) },
    },
  }
}
const history = (...issues) => ({ ...issues.at(-1), history: issues })
const original = await issue()
function transport(rows, log = identity, calls = []) {
  return async (path) => {
    calls.push(path)
    if (path === '/api/v1/venues')
      return {
        venues: rows
          .map((row) => ({ id: row.id, venue: row.record.venue, historyCount: row.history?.length ?? 0 }))
          .toSorted((a, b) => (a.venue < b.venue ? -1 : a.venue === b.venue ? 0 : 1)),
        nextCursor: null,
      }
    if (path === '/api/v1/identities/' + encodeURIComponent(person)) return log
    const url = new URL(path, 'https://node.example.org')
    const row = rows.find(
      (entry) => url.pathname === '/api/v1/venues/' + encodeURIComponent(entry.record.venue) + '/history',
    )
    if (!row) throw Error('Unexpected path')
    const cursor = Number(url.searchParams.get('cursor'))
    const end = cursor + Number(url.searchParams.get('limit'))
    return {
      venue: row.record.venue,
      tip: row.id,
      historyCount: row.history.length,
      history: row.history.slice(cursor, end).map(({ id, statement }) => ({ id, statement })),
      nextCursor: end < row.history.length ? end : null,
    }
  }
}
const read = (...args) => readVenues(transport(...args), now)

test('uses only signed venue fields, never follows hints or infers release ownership', async () => {
  const calls = []
  const copy = { ...original, record: { ...original.record, title: 'Changed', items: [] } }
  const { venues, omitted } = await read([history(copy)], identity, calls)
  assert.equal(omitted, 0)
  await assert.rejects(read([history(copy), history(original)]), /inconsistent venue page/)
  assert.equal(venues[0].title, 'First lights')
  assert.equal(venues[0].id, original.record.venue)
  assert.equal(venues[0].curator, person)
  assert.equal(venues[0].items[0].title, 'Iris')
  assert.equal(venues[0].items[0].ownershipConfirmed, false)
  assert.deepEqual(calls, [
    '/api/v1/venues',
    '/api/v1/venues/' + encodeURIComponent(original.record.venue) + '/history?cursor=0&limit=16',
    '/api/v1/identities/' + encodeURIComponent(person),
  ])
})

test('filters malformed and unbound issues before reading identity logs', async () => {
  const calls = []
  const rows = [
    { ...original, id: item.release },
    { ...original, record: { ...original.record, venue: 'venue1:' + '4'.repeat(64) } },
    { ...original, statement: { ...original.statement, recordBytesBase64: base64(Buffer.alloc(65537)) } },
    {
      ...original,
      statement: {
        ...original.statement,
        recordBytesBase64: (await issue({ title: 'Changed' })).statement.recordBytesBase64,
      },
    },
    await issue({ expires: date(30 * day + 1) }),
    await issue({ issued: date(-day), expires: date(0) }),
    await issue({ issued: date(day) }),
    await issue({ issued: date(1) }),
    await issue({ issued: '2026-11-31T00:00:00.000Z' }),
    await issue({ issued: date(-day) }),
    await issue({ items: [{ ...item, hints: ['https://tracker.example.org'] }] }),
    await issue({ items: [item, item] }),
    await issue({ sequence: 1, previous: original.id, venue: original.record.venue }),
    await issue({}, testKey()),
    await issue({}, webAuthnKey('localhost')),
    await issue({}, key, 1),
  ]
  for (const row of rows)
    assert.deepEqual(await read([history(row)], identity, calls), { venues: [], omitted: 1, nextCursor: null })
  assert.equal(calls.length, rows.length * 2)
  assert.ok(calls.every((path) => path.startsWith('/api/v1/venues')))
})

test('checks the curator log, including later removal of a signing key', async () => {
  const next = await rotation(first, 1, recovery, [testKey('sk-ed25519')], [testKey()], { suites: [SK_ED25519] })
  const revoked = { ...identity, seq: 1, head: await recordId('keylog1', next.bytes), log: [wire(first), wire(next)] }
  assert.equal((await read([history(original)], revoked)).omitted, 1)
  assert.equal((await read([history(original)], { ...identity, log: [{ ...wire(first), signatures: [] }] })).omitted, 1)
  assert.equal((await read([history(await issue({}, testKey('sk-ed25519')))])).omitted, 1)
})

function follow(previous, patch = {}, signer = key) {
  return issue(
    {
      title: 'Second lights',
      sequence: previous.record.sequence + 1,
      previous: previous.id,
      venue: previous.record.venue,
      ...patch,
    },
    signer,
  )
}

const genesis = await issue({ issued: date(-35 * day), expires: date(-5 * day) })
const latest = await follow(genesis)

test('keeps an expired signed parent as proof and shows the active successor', async () => {
  const calls = []
  const { venues, omitted } = await read([history(genesis, latest)], identity, calls)
  assert.equal(omitted, 0)
  assert.equal(venues[0].id, genesis.record.venue)
  assert.equal(venues[0].sequence, 1)
  assert.equal(venues[0].title, 'Second lights')
  assert.equal(venues[0].items[0].ownershipConfirmed, false)
  assert.equal(calls.length, 3)
  assert.equal((await read([history(genesis)])).venues.length, 0)
})

test('applies the display time to the latest issue while allowing clock differences in its history', async () => {
  const ahead = await issue({ issued: date(60000), expires: date(30 * day + 60000) })
  assert.equal((await read([history(ahead)])).venues.length, 0)
  assert.equal((await read([history(ahead, await follow(ahead))])).venues.length, 1)
})

test('requires signed continuity from the first issue, including the same curator and venue ID', async () => {
  const next = await follow(latest)
  const rogue = await follow(genesis, {}, testKey('sk-ed25519'))
  const long = await issue({ issued: date(-35 * day), expires: date(-day) })
  const invalid = [
    history(latest),
    history(genesis, next),
    history(genesis, await follow(genesis, { sequence: 2 })),
    history(genesis, await follow(genesis, { previous: original.id })),
    history(genesis, await follow(genesis, { venue: original.record.venue })),
    history(genesis, await follow(genesis, { curator: item.author })),
    history(genesis, rogue, await follow(rogue)),
    history(long, await follow(long)),
    history(genesis, await follow(genesis, { issued: date(1) })),
    history(genesis, await follow(genesis, { issued: date(-day), expires: date(0) })),
  ]
  for (const row of invalid) assert.deepEqual(await read([row]), { venues: [], omitted: 1, nextCursor: null })
})

test('rejects substitutions in the tip, forged ancestors, conflicting listings and oversized history', async () => {
  const row = history(genesis, latest)
  const forged = { ...genesis, statement: { ...genesis.statement, signer: original.statement.signer } }
  const changedSigner = { ...latest.statement, signer: original.statement.signer }
  const invalid = [
    { ...row, id: original.id },
    history(genesis, { ...latest, statement: original.statement }),
    history(genesis, { ...latest, statement: changedSigner }),
    history(forged, latest),
  ]
  for (const bad of invalid) assert.deepEqual(await read([bad]), { venues: [], omitted: 1, nextCursor: null })
  const fork = await follow(genesis, { title: 'A different selection' })
  for (const rows of [
    [row, history(genesis, fork)],
    [original],
    [latest],
    [{ ...row, history: [] }],
    [{ ...row, history: Array(129).fill(latest) }],
  ]) {
    await assert.rejects(read(rows), /inconsistent venue page/)
  }
})

test('verifies 128 signed issues over eight bounded pages and reads the curator once', async () => {
  const items = Array.from({ length: 46 }, (_, i) => {
    const hex = i.toString(16).padStart(64, '0')
    return {
      ...item,
      author: 'keylog1:' + hex,
      release: 'stmt1:' + hex,
      manifest: 'sha256:' + hex,
      project: 'p'.repeat(256),
      branch: 'b'.repeat(256),
      note: 'x'.repeat(280),
    }
  })
  const issues = [await issue({ items })]
  while (issues.length < 128) issues.push(await follow(issues.at(-1), { items }))
  const calls = []
  const serve = transport([history(...issues)], identity, calls)
  let bytes = 0
  const api = nodeApi(
    'https://node.example.org',
    new AbortController().signal,
    async (address, options) => {
      assert.equal(options.redirect, 'error')
      const url = new URL(address)
      const body = JSON.stringify(await serve(url.pathname + url.search))
      assert.ok(Buffer.byteLength(body) < 2 * 1024 * 1024)
      bytes += Buffer.byteLength(body)
      return new Response(body)
    },
    'venues',
  )
  const result = await readVenues(api.read, now)
  assert.equal(result.omitted, 0)
  assert.equal(result.venues[0].sequence, 127)
  assert.equal(result.venues[0].items.length, items.length)
  assert.ok(bytes > 8 * 1024 * 1024)
  assert.equal(calls.filter((path) => path.includes('/history?')).length, 8)
  assert.equal(calls.filter((path) => path.includes('/identities/')).length, 1)
})

test('cancelling a history read stops the action instead of reporting omitted collections', async () => {
  await assert.rejects(
    readVenues(async (path) => {
      if (path.includes('/history?')) throw new DOMException('Stopped', 'AbortError')
      return transport([history(original)])(path)
    }, now),
    { name: 'AbortError' },
  )
})
