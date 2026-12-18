import test from 'node:test'
import assert from 'node:assert/strict'
import {
  generateNodeKeyPair,
  signNodeChallenge,
} from '../../../../../node/src/modules/operator/_domain/node-identity.ts'
import { testKey, inception } from '../../../../../../packages/protocol/src/modules/identity/_domain/testing.ts'
import { recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import {
  encodeRelease,
  RELEASE_NAMESPACE,
} from '../../../../../../packages/protocol/src/modules/release/_domain/release.ts'
import { policyId } from '../../../../../../packages/protocol/src/modules/release/_domain/policy.ts'
import { pack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { archive, iris } from '../../docs/_domain/iris.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }
import { recover, verifyRegistry } from './recovery.ts'

const jsonFile = (value) => new File([JSON.stringify(value)], 'record.json')
const base64 = (bytes) => Buffer.from(bytes).toString('base64')
const iso = (offset) => new Date(Date.now() + offset).toISOString()

async function directoryFiles(entries, overrides = {}, project = 'registry:nodes') {
  const device = testKey()
  const first = await inception([device], [testKey('sk-ed25519')])
  const person = await recordId('keylog1', first.bytes)
  const owners = { owners: [person], threshold: 1 }
  const trust = {
    project,
    branch: 'main',
    policy: { ...owners, id: await policyId(owners) },
    logs: [[{ bytes: base64(first.bytes), signatures: first.signatures }]],
  }
  const registry = {
    v: 1,
    kind: 'node-registry',
    sequence: 0,
    issued: iso(-60000),
    expires: iso(120000),
    nodes: entries.map((entry) => ({
      roles: ['mirror'],
      operator: person,
      region: 'Test',
      since: iso(-50000),
      expires: iso(60000),
      ...entry,
    })),
    ...overrides,
  }
  const enc = new TextEncoder()
  const { data, id } = await pack(
    new Map([
      ['scape.pal', enc.encode('(scape "Directory" :language 2)\n')],
      ['statements/nodes.json', enc.encode(JSON.stringify(registry))],
    ]),
  )
  const body = encodeRelease({
    v: 1,
    kind: 'release',
    project: trust.project,
    branch: trust.branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: id,
    previous: null,
    sequence: 0,
    policy: trust.policy.id,
    signers: [{ person, keylog: person }],
  })
  const proof = {
    bytes: base64(body),
    signatures: [{ person, key: device.publicKey, signature: device.sign(body, RELEASE_NAMESPACE) }],
  }
  return { file: new File([data], 'registry.scape'), trust: jsonFile(trust), proof: jsonFile(proof) }
}

const machines = ['first', 'second', 'third'].map((name) => {
  const { material } = generateNodeKeyPair()
  return { material, entry: { nodeKey: material.nodeKey, originHint: 'https://' + name + '.example.org' } }
})
const entries = machines.map(({ entry }) => entry)
const [first, second, third] = entries
const { data, id: manifest } = await archive(iris())
const { project, branch, policy } = sample.trust
const repo = 'iris.git'
const base = '/api/v1/repos/' + repo
const primary = { branch: 'main', project, releaseBranch: branch, policyId: policy.id, isPrimary: true }
const repository = {
  ...primary,
  name: repo,
  owner: policy.owners[0],
  branches: [primary],
  gitUrl: '/git/' + repo,
  mirrorUrl: '/mirrors/' + repo,
}
const listing = {
  id: sample.id,
  project,
  branch,
  sequence: 0,
  manifest,
  repo,
  packageUrl: base + '/packages/' + manifest.slice(7) + '.scape',
  proofUrl: base + '/proofs/' + sample.id.slice(6) + '.proof.json',
  trustUrl: base + '/trust/' + sample.id.slice(6) + '.trust.json',
}
const catalog = { protocol: 'xpscapes-node@1', identities: 1, expressions: 0, repos: [repository], releases: [listing] }

async function search() {
  const files = await directoryFiles(entries)
  const { id: registryId } = await verifyRegistry(files)
  return {
    files,
    registryId,
    releaseId: sample.id,
    keys: [first.nodeKey, second.nodeKey],
    trust: jsonFile(sample.trust),
  }
}

function network(t, change = () => undefined) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { origin, pathname } = new URL(url)
    calls.push({ origin, pathname, init })
    const alternate = change(origin, pathname, init)
    if (alternate) return alternate
    if (pathname === '/api/v1/challenge') {
      const { material } = machines.find(({ entry }) => entry.originHint === origin)
      return Response.json(signNodeChallenge(material, { origin, nonce: JSON.parse(init.body).nonce, now: new Date() }))
    }
    if (pathname === '/api/v1/catalog') return Response.json(catalog)
    if (pathname === listing.proofUrl) return Response.json(sample.proof)
    if (pathname === listing.packageUrl) return new Response(data)
    throw Error('Unexpected request')
  })
  return calls
}

test('directory selection is offline, limited to active release servers and bound to a signed registry', async (t) => {
  const calls = network(t)
  const files = await directoryFiles([first, { ...second, roles: ['vault'] }, { ...third, since: iso(30000) }])
  const checked = await verifyRegistry(files)
  assert.deepEqual(
    checked.nodes.map((n) => n.nodeKey),
    [first.nodeKey],
  )
  await assert.rejects(verifyRegistry(await directoryFiles(entries, {}, 'ordinary-scape')), /registry project/)
  await assert.rejects(verifyRegistry({ ...files, trust: jsonFile(sample.trust) }))
  await assert.rejects(verifyRegistry({ ...files, file: new File([data], 'other.scape') }))
  await assert.rejects(verifyRegistry(await directoryFiles(entries, { sequence: 1 })), /sequence/)
  await assert.rejects(
    verifyRegistry(await directoryFiles([{ ...first, expires: iso(-20000) }], { expires: iso(-10000) })),
    /expired/,
  )
  const request = await search()
  for (const change of [
    { keys: [] },
    { keys: [first.nodeKey, first.nodeKey] },
    { keys: ['unknown'] },
    { registryId: checked.id },
    { releaseId: manifest },
    { trust: new File([], 'trust.json') },
  ])
    await assert.rejects(recover({ ...request, ...change }, () => {}))
  assert.equal(calls.length, 0)
})

test('recover a fully checked package from the next selected server after an outage', async (t) => {
  const request = await search()
  const calls = network(t, (origin) => {
    if (origin === first.originHint) throw new TypeError('offline')
  })
  const updates = []
  const result = await recover(request, (step) => updates.push(step))
  assert.equal(result.origin, second.originHint)
  assert.equal(result.original.approval.id, sample.id)
  assert.equal(result.original.id, manifest)
  assert.equal(result.source.trust, request.trust)
  assert.match(updates[1].message, /offline/)
  assert.deepEqual(
    calls.map((c) => c.pathname),
    ['/api/v1/challenge', '/api/v1/challenge', '/api/v1/catalog', listing.proofUrl, listing.packageUrl],
  )
  assert.notEqual(calls[0].init.body, calls[1].init.body)
  for (const { init, origin } of calls) {
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    assert.equal(init.referrerPolicy, 'no-referrer')
    assert.notEqual(origin, third.originHint)
    if (init.body) assert.deepEqual(Object.keys(JSON.parse(init.body)), ['nonce'])
  }
})

test('skip a wrong server key and a damaged copy before opening a good one', async (t) => {
  const calls = network(t, (origin, path, init) => {
    if (origin === first.originHint)
      return Response.json(
        signNodeChallenge(machines[1].material, { origin, nonce: JSON.parse(init.body).nonce, now: new Date() }),
      )
    if (origin === second.originHint && path === listing.packageUrl) return new Response('damaged')
  })
  const result = await recover({ ...(await search()), keys: entries.map((e) => e.nodeKey) }, () => {})
  assert.equal(result.origin, third.originHint)
  assert.equal(calls.filter((c) => c.origin === first.originHint).length, 1)
})

test('no substitute release, incorrect sequence, untrusted owner or cross-origin URL can open', async (t) => {
  const request = await search()
  let row = listing
  const calls = network(t, (_, path) =>
    path === '/api/v1/catalog' ? Response.json({ ...catalog, releases: [row] }) : undefined,
  )
  for (const change of [
    { id: 'stmt1:' + 'a'.repeat(64) },
    { packageUrl: third.originHint + listing.packageUrl },
    { sequence: 1 },
  ]) {
    row = { ...listing, ...change }
    await assert.rejects(
      recover(request, () => {}),
      /None of/,
    )
  }
  row = listing
  await assert.rejects(
    recover({ ...request, trust: request.files.trust }, () => {}),
    /None of/,
  )
  assert.equal(calls.filter((c) => c.origin === third.originHint).length, 0)
  assert.equal(calls.filter((c) => c.pathname === listing.packageUrl).length, 4)
})

test('an old tab must recheck its registry before contacting any server', async (t) => {
  const calls = network(t)
  const request = await search()
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 180000 })
  await assert.rejects(
    recover(request, () => {}),
    /expired/,
  )
  assert.equal(calls.length, 0)
})
