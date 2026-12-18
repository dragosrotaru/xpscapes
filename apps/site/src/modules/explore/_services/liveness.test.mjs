import { nodeStatus } from './status.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import {
  generateNodeKeyPair,
  signNodeChallenge,
} from '../../../../../node/src/modules/operator/_domain/node-identity.ts'
import { nonce, verifyChallenge } from '../_domain/liveness.ts'
import { nodeApi } from './node-api.ts'
const origin = 'https://node.example.org'
const { material } = generateNodeKeyPair()
const options = { nonce: nonce(), origin }
const expected = { ...options, nodeKey: material.nodeKey }
const now = Date.parse('2026-12-11T10:00:00Z')
const answer = signNodeChallenge(material, { ...options, now: new Date(now) })

test('the browser checks an actual node signature and distinguishes a known key from first contact', async () => {
  assert.notEqual(nonce(), options.nonce)
  assert.deepEqual(await verifyChallenge(answer, expected, now), {
    nodeKey: expected.nodeKey,
    issued: new Date(now).toISOString(),
    matched: true,
  })
  assert.equal((await verifyChallenge(answer, options, now)).matched, false)
})
test('deny other keys, origins, replays, clock errors, unsigned data and a signature without the node domain', async () => {
  const other = generateNodeKeyPair().material
  for (const patch of [{ nonce: nonce() }, { origin: 'https://other.example.org' }, { nodeKey: other.nodeKey }])
    await assert.rejects(verifyChallenge(answer, { ...expected, ...patch }, now))
  for (const shift of [-300001, 300001]) await assert.rejects(verifyChallenge(answer, expected, now + shift))
  const plain = sign(null, Buffer.from(answer.recordBytesBase64, 'base64'), material.privateKey).toString('base64')
  for (const patch of [
    { nodeKey: other.nodeKey },
    { publicKeySpkiBase64: other.publicKeySpkiBase64 },
    { signatureBase64: plain },
    { signatureBase64: 'AA==' },
    { recordBytesBase64: 'AA==' },
    { recordBytesBase64: 'A'.repeat(24000) },
  ])
    await assert.rejects(verifyChallenge({ ...answer, ...patch }, expected, now))
})
test('requests stay on the selected node and bound both streamed and declared response sizes', async (t) => {
  const paths = []
  const signal = new AbortController().signal
  const api = nodeApi(origin, signal)
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.signal, signal)
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.referrerPolicy, 'no-referrer')
    paths.push(url)
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { nonce: options.nonce })
      return Response.json(answer)
    }
    if (url.endsWith('/operator')) return new Response(null, { status: 404 })
    if (url.endsWith('/venues')) return new Response('[]', { headers: { 'content-length': String(2 ** 22) } })
    return new Response('x'.repeat(2 ** 21 + 1))
  })
  assert.deepEqual(await api.challenge(options.nonce), answer)
  assert.equal(await api.read('/api/v1/operator'), undefined)
  for (const path of ['/api/v1/tombstones', '/api/v1/venues']) await assert.rejects(api.read(path), /too large/)
  const history = '/api/v1/venues/venue1%3A' + '1'.repeat(64) + '/history?'
  for (const path of [
    '//elsewhere',
    '/api/v1/venues?url=x',
    '/api/v1/identities/../secrets',
    '/api/v1/venues?cursor=https://example.org',
    history + 'cursor=-1&limit=16',
    history + 'cursor=128&limit=16',
    history + 'cursor=00&limit=16',
    history + 'cursor=0&limit=17',
    history + 'cursor=0&limit=16&url=x',
  ])
    await assert.rejects(api.read(path), /route/)
  assert.deepEqual(
    paths,
    ['challenge', 'operator', 'tombstones', 'venues'].map((v) => origin + '/api/v1/' + v),
  )
})

test('a live key without a verified operator never authenticates notices or a different node', async (t) => {
  const paths = []
  const signal = new AbortController().signal
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    paths.push(url)
    if (url.endsWith('/challenge'))
      return Response.json(signNodeChallenge(material, { origin, nonce: JSON.parse(init.body).nonce }))
    return Response.json({ record: { operator: 'unverified' } })
  })
  const result = await nodeStatus(origin, material.nodeKey, signal)
  assert.equal(result.live.matched, true)
  assert.match(result.warning, /operator statement/)
  assert.equal(result.info, undefined)
  assert.equal(result.removed, undefined)
  await assert.rejects(nodeStatus(origin, generateNodeKeyPair().material.nodeKey, signal), /does not match/)
  await assert.rejects(nodeStatus(origin, 'malformed', signal), /node ID/)
  assert.deepEqual(
    paths,
    ['challenge', 'operator', 'challenge'].map((n) => origin + '/api/v1/' + n),
  )
})
