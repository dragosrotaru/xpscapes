import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import {
  testKey,
  inception,
  rotation,
} from '../../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { SK_ED25519 } from '../../../../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { encodeRecord, recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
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
const read = (venues, log = identity, calls = []) =>
  readVenues(async (path) => {
    calls.push(path)
    if (path === '/api/v1/venues') return { venues }
    if (path === '/api/v1/identities/' + encodeURIComponent(person)) return log
    throw Error('Unexpected path')
  }, now)

test('uses only signed venue fields, never follows hints or infers release ownership', async () => {
  const calls = []
  const copy = { ...original, record: { ...original.record, title: 'Changed', items: [] } }
  const { venues, omitted } = await read([history(copy), history(original)], identity, calls)
  assert.equal(omitted, 1)
  assert.equal(venues[0].title, 'First lights')
  assert.equal(venues[0].id, original.record.venue)
  assert.equal(venues[0].curator, person)
  assert.equal(venues[0].items[0].title, 'Iris')
  assert.equal(venues[0].items[0].ownershipConfirmed, false)
  assert.deepEqual(calls, ['/api/v1/venues', '/api/v1/identities/' + encodeURIComponent(person)])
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
    await issue({}, key, 1),
  ]
  assert.deepEqual(
    await read(
      rows.slice(0, 9).map((r) => history(r)),
      identity,
      calls,
    ),
    { venues: [], omitted: 9 },
  )
  assert.deepEqual(
    await read(
      rows.slice(9).map((r) => history(r)),
      identity,
      calls,
    ),
    { venues: [], omitted: rows.length - 9 },
  )
  assert.deepEqual(calls, ['/api/v1/venues', '/api/v1/venues'])
})

test('checks the curator log, including later removal of a signing key', async () => {
  const next = await rotation(first, 1, recovery, [testKey('sk-ed25519')], [testKey()], { suites: [SK_ED25519] })
  const revoked = { ...identity, seq: 1, head: await recordId('keylog1', next.bytes), log: [wire(first), wire(next)] }
  assert.equal((await read([history(original)], revoked)).omitted, 1)
  assert.equal((await read([history(original)], { ...identity, log: [{ ...wire(first), signatures: [] }] })).omitted, 1)
  assert.equal((await read([history(await issue({}, testKey('sk-ed25519'))), history(original)])).omitted, 1)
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
  assert.equal(calls.length, 2)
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
    original,
    latest,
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
  for (const row of invalid) assert.deepEqual(await read([row]), { venues: [], omitted: 1 })
})

test('rejects substitutions in the tip, forged ancestors, conflicting listings and oversized history', async () => {
  const row = history(genesis, latest)
  const forged = { ...genesis, statement: { ...genesis.statement, signer: original.statement.signer } }
  const changedSigner = { ...latest.statement, signer: original.statement.signer }
  const invalid = [
    { ...row, id: original.id },
    { ...row, statement: original.statement },
    { ...row, statement: changedSigner },
    { ...row, history: [] },
    { ...row, history: Array.from({ length: 129 }, () => ({ ...latest })) },
    history(forged, latest),
  ]
  assert.deepEqual(await read(invalid), { venues: [], omitted: invalid.length })
  const fork = await follow(genesis, { title: 'A different selection' })
  assert.deepEqual(await read([row, history(genesis, fork)]), { venues: [], omitted: 2 })
})
