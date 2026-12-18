import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startNode } from '../../node/src/app.ts'
import { startVaultApp } from '../../vault/src/app.ts'
import { inception, testKey } from '../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { SK_ED25519 } from '../../../packages/protocol/src/modules/identity/_domain/sshsig.ts'
import { encodeRecord, recordId } from '../../../packages/protocol/src/modules/release/_domain/record.ts'
import { VENUE_NAMESPACE } from '../../../packages/protocol/src/modules/people/_domain/venue.ts'
import { nodeApi } from '../src/modules/explore/_services/node-api.ts'
import { readVenues } from '../src/modules/explore/_services/venues.ts'

const base64 = (bytes) => Buffer.from(bytes).toString('base64')

async function post(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  assert.ok(response.ok, 'Unexpected HTTP ' + response.status + ' for ' + new URL(url).pathname)
  return response.json()
}

// Use real HTTP routes and test keys. The publisher advances the collection between two history requests.
test('Explorer and Vault agree on directory pages and resume at the same signed issue after an update', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xp-venue-pages-'))
  let node, vault
  try {
    node = await startNode({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'node'),
      nodeKeyPath: join(dir, 'node.pem'),
      origin: '',
      tlsCertPath: '',
      tlsKeyPath: '',
      requireHardware: true,
      rateLimitPerMinute: 100,
    })
    vault = await startVaultApp({ host: '127.0.0.1', port: 0, homeDir: join(dir, 'vault'), scryptN: 1024 })
    const key = testKey('sk-ed25519')
    const first = await inception([key], [testKey('sk-ed25519')], [SK_ED25519])
    const curator = await recordId('keylog1', first.bytes)
    await post(node.url + '/api/v1/identities', { log: [{ bytes: base64(first.bytes), signatures: first.signatures }] })
    const now = Date.now()
    async function publish(title, parent) {
      const body = encodeRecord({
        v: 1,
        kind: 'venue',
        curator,
        title,
        description: '',
        maxPerAuthor: 1,
        items: [],
        venue: parent?.record.venue ?? null,
        sequence: parent ? parent.record.sequence + 1 : 0,
        previous: parent?.id ?? null,
        issued: new Date(now - 1000).toISOString(),
        expires: new Date(now + 86400000).toISOString(),
      })
      const result = await post(node.url + '/api/v1/venues', {
        recordBytesBase64: base64(body),
        signer: { key: key.publicKey, keylog: curator, signature: key.sign(body, VENUE_NAMESPACE) },
      })
      assert.equal(result.historyCount, result.record.sequence + 1)
      assert.ok(!('history' in result))
      return result
    }
    const initial = []
    for (let i = 0; i < 13; i++) initial.push(await publish('Gallery ' + i))
    // Venue IDs depend on the test key. Pick the first ID so the long history is always on page one.
    const order = initial.map((row) => row.record.venue).toSorted()
    let tip = initial.find((row) => row.record.venue === order[0])
    for (let i = 1; i <= 16; i++) tip = await publish('Issue ' + (i + 1), tip)

    const explorer = () => nodeApi(node.url, AbortSignal.timeout(10000), 'venues').read
    const pull = (cursor) =>
      post(
        vault.url + '/api/inbox/venues/pull-node',
        { nodeUrl: node.url, cursor },
        { Origin: vault.url, 'X-XP-Token': vault.csrfToken },
      )
    const subscriptions = async () => (await (await fetch(vault.url + '/api/inbox')).json()).subscribedVenues
    const one = await pull()
    assert.deepEqual(one, { verified: 12, skipped: 0, nextCursor: order[11] })
    assert.equal((await subscriptions()).find((row) => row.venue === order[0]).id, tip.id)

    const read = explorer()
    const changed = await readVenues(async (path) => {
      const response = await read(path)
      if (path.endsWith('/history?cursor=0&limit=16') && response.venue === order[0]) {
        assert.equal(response.nextCursor, 16)
        tip = await publish('New selection', tip)
      }
      return response
    })
    assert.equal(changed.omitted, 1)
    assert.deepEqual(
      changed.venues.map((row) => row.id),
      order.slice(1, 12),
    )
    const retry = await readVenues(explorer())
    assert.equal(retry.omitted, 0)
    assert.equal(retry.nextCursor, one.nextCursor)
    assert.equal(retry.venues[0].title, 'New selection')
    assert.equal(retry.venues[0].sequence, 17)
    const two = await readVenues(explorer(), Date.now(), retry.nextCursor)
    assert.equal(two.nextCursor, null)
    assert.deepEqual(
      [...retry.venues, ...two.venues].map((row) => row.id),
      order,
    )
    assert.deepEqual(await pull(), one)
    assert.deepEqual(await pull(one.nextCursor), { verified: 1, skipped: 0, nextCursor: null })
    const saved = await subscriptions()
    assert.deepEqual(saved.map((row) => row.venue).toSorted(), order)
    assert.equal(saved.find((row) => row.venue === order[0]).id, tip.id)
  } finally {
    await Promise.all([vault?.stop(), node?.stop()])
    rmSync(dir, { recursive: true, force: true })
  }
})
