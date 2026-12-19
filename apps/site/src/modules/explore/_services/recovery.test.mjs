import test from 'node:test'
import assert from 'node:assert/strict'
import {
  generateNodeKeyPair,
  signNodeChallenge,
} from '../../../../../node/src/modules/operator/_domain/node-identity.ts'
import { directoryFiles, iso, jsonFile } from '../../../lib/testing/statement.mjs'
import { fixture } from '../../../lib/testing/owners.mjs'
import { archive, iris } from '../../docs/_domain/iris.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }
import { recover, verifyRegistry, checkServerOwners } from './recovery.ts'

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

test('a retired registry device needs its own linked proof even when checking a saved server list again', async (t) => {
  const calls = network(t)
  const input = await directoryFiles(entries, {}, 'registry:nodes', true)
  const { later, ...missing } = input
  await assert.rejects(verifyRegistry(missing))
  await assert.rejects(verifyRegistry({ ...missing, later: [jsonFile(sample.proof)] }))
  const directory = await verifyRegistry(input)
  assert.equal(directory.nodes.length, entries.length)
  const query = { ...(await search()), files: missing, registryId: directory.id }
  await assert.rejects(recover(query, () => {}))
  await assert.rejects(
    recover({ ...query, files: { ...missing, later: [new File([], 'missing.json')] } }, () => {}),
    /nonempty/,
  )
  assert.equal(later.length, 1)
  assert.equal(calls.length, 0)
})

test('directory selection is offline, limited to active release servers and bound to a signed registry', async (t) => {
  const calls = network(t)
  const files = await directoryFiles([first, { ...second, roles: ['vault'] }, { ...third, since: iso(30000) }])
  const checked = await verifyRegistry(files)
  assert.equal(checked.deadline, Date.parse(checked.expires))
  assert.equal(checked.nodes[0].deadline, Date.parse(checked.nodes[0].expires))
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
test('an optional review checks the selected server before reading owners, with no proof, package or private upload', async (t) => {
  const request = await search()
  const choice = 'stmt1:' + '8'.repeat(64)
  const calls = network(t, (origin, path) => {
    if (origin === first.originHint) throw new TypeError('offline')
    if (path === '/api/v1/repos/iris/meta')
      return Response.json({
        ...primary,
        policy,
        name: 'iris',
        repoFile: repo,
        current: { policy: policy.id, version: 1, rotation: null, follow: [choice] },
      })
    if (path === '/api/v1/repos/iris/owners')
      return Response.json({
        repo: 'iris',
        branch,
        changes: [],
        logs: [],
        forked: [{ person: policy.owners[0], at: 1 }],
        logsLeftOut: policy.owners,
        follow: [choice],
        checkpoint: { id: choice },
      })
  })
  const review = await checkServerOwners(request, () => {})
  assert.equal(review.walk.status, 'valid')
  assert.equal(review.node.origin, second.originHint)
  assert.deepEqual(review.node.report.operatorChoices, [choice])
  assert.deepEqual(review.node.logsLeftOut, policy.owners)
  assert.deepEqual(JSON.parse(await review.file.text()), sample.trust)
  assert.deepEqual(
    calls.map((c) => c.pathname),
    [
      '/api/v1/challenge',
      '/api/v1/challenge',
      '/api/v1/catalog',
      '/api/v1/repos/iris/meta',
      '/api/v1/repos/iris/owners',
    ],
  )
  for (const call of calls) {
    assert.equal(call.init.credentials, 'omit')
    assert.equal(call.init.redirect, 'error')
    assert.equal(call.init.referrerPolicy, 'no-referrer')
    if (call.init.body) assert.deepEqual(Object.keys(JSON.parse(call.init.body)), ['nonce'])
  }
  const notes = { node: review.node, forked: review.forked }
  const result = await recover({ ...request, trust: review.file, notes }, () => {})
  assert.equal(result.original.approval.id, sample.id)
  assert.deepEqual(result.original.approval.owners.notes, notes)
  assert.equal(result.source.notes, undefined)
  const next = JSON.parse(await result.original.approval.next.text())
  assert.deepEqual(next.follow, [])
  assert.equal(next.logsLeftOut, undefined)
  assert.deepEqual(next.logs, sample.trust.logs)
  assert.equal(next.checkpoint.id, sample.id)
})

test('a wrong live server key or unrelated starting policy cannot direct the ownership check', async (t) => {
  const request = await search()
  const calls = network(t, (origin, path, init) => {
    if (origin === first.originHint)
      return Response.json(
        signNodeChallenge(machines[1].material, { origin, nonce: JSON.parse(init.body).nonce, now: new Date() }),
      )
    if (path === '/api/v1/catalog')
      return Response.json({
        ...catalog,
        repos: [
          {
            ...repository,
            policyId: 'policy1:' + '2'.repeat(64),
            branches: [{ ...primary, policyId: 'policy1:' + '2'.repeat(64) }],
          },
        ],
      })
  })
  await assert.rejects(
    checkServerOwners(request, () => {}),
    /ownership records/,
  )
  assert.deepEqual(
    calls.map((c) => c.pathname),
    ['/api/v1/challenge', '/api/v1/challenge', '/api/v1/catalog'],
  )
})

test('a matching report with competing signed records stops the search before the next server or a package download', async (t) => {
  const input = await search()
  const trust = fixture('two rivals (conflict)')
  const local = JSON.parse(await trust.text())
  const offered = local.changes.splice(1)
  const row = { ...primary, project: local.project, releaseBranch: local.branch, policyId: local.policy.id }
  const repoRow = { ...repository, ...row, branches: [row], owner: local.policy.owners[0] }
  const release = { ...listing, project: local.project, branch: local.branch }
  const calls = network(t, (_, path) => {
    if (path === '/api/v1/catalog') return Response.json({ ...catalog, repos: [repoRow], releases: [release] })
    if (path === '/api/v1/repos/iris/meta')
      return Response.json({
        ...row,
        policy: local.policy,
        name: 'iris',
        repoFile: repo,
        current: { version: 1, policy: row.policyId, rotation: null, follow: [] },
      })
    if (path === '/api/v1/repos/iris/owners')
      return Response.json({ repo: 'iris', branch: local.branch, logs: [], changes: offered, forked: [] })
  })
  const review = await checkServerOwners({ ...input, trust: jsonFile(local) }, () => {})
  assert.equal(review.walk.status, 'conflict')
  assert.equal(review.rivals.length, 2)
  assert.deepEqual(review.rivals.flatMap((rival) => rival.sources).toSorted(), [first.originHint, 'trust'].toSorted())
  assert.deepEqual(
    calls.map((c) => c.origin),
    Array(4).fill(first.originHint),
  )
  assert.equal(calls.at(-1).pathname, '/api/v1/repos/iris/owners')
})

test('the list expires between proof and package, before a second server or download', async (t) => {
  const request = await search()
  const directory = await verifyRegistry(request.files)
  const calls = network(t, (_, path) => {
    if (path === listing.proofUrl) t.mock.timers.enable({ apis: ['Date'], now: Date.parse(directory.expires) })
  })
  const reports = []
  await assert.rejects(
    recover(request, (report) => reports.push(report)),
    /registry has expired/,
  )
  assert.deepEqual(
    calls.map(({ pathname }) => pathname),
    ['/api/v1/challenge', '/api/v1/catalog', listing.proofUrl],
  )
  assert.ok(reports.every(({ origin }) => origin === first.originHint))
})

test('the list expires between the two ownership requests', async (t) => {
  const request = await search()
  const directory = await verifyRegistry(request.files)
  const calls = network(t, (_, path) => {
    if (path === '/api/v1/repos/iris/meta') {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(directory.expires) })
      return Response.json({})
    }
  })
  await assert.rejects(
    checkServerOwners(request, () => {}),
    /registry has expired/,
  )
  assert.deepEqual(
    calls.map(({ pathname }) => pathname),
    ['/api/v1/challenge', '/api/v1/catalog', '/api/v1/repos/iris/meta'],
  )
})

test('a late package cannot restore a successful result once the list expires', async (t) => {
  const request = await search()
  const directory = await verifyRegistry(request.files)
  const calls = network(t, (_, path) => {
    if (path === listing.packageUrl) t.mock.timers.enable({ apis: ['Date'], now: Date.parse(directory.expires) })
  })
  const reports = []
  await assert.rejects(
    recover(request, (report) => reports.push(report)),
    /registry has expired/,
  )
  assert.ok(!reports.some(({ message }) => message.startsWith('Verified')))
  assert.ok(calls.every(({ origin }) => origin === first.originHint))
})

test('one server can expire during the proof without ending the whole search', async (t) => {
  const cutoff = iso(10000)
  const files = await directoryFiles([{ ...first, expires: cutoff }, second])
  const { id: registryId } = await verifyRegistry(files)
  const calls = network(t, (origin, path) => {
    if (origin === first.originHint && path === listing.proofUrl)
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(cutoff) })
  })
  const result = await recover({ ...(await search()), files, registryId }, () => {})
  assert.equal(result.origin, second.originHint)
  assert.deepEqual(
    calls.filter(({ pathname }) => pathname === listing.packageUrl).map(({ origin }) => origin),
    [second.originHint],
  )
})

test('skip a formerly selected server on recheck without replacing it with an unselected server', async (t) => {
  const cutoff = iso(10000)
  const files = await directoryFiles([{ ...first, expires: cutoff }, second, third])
  const { id: registryId } = await verifyRegistry(files)
  const request = { ...(await search()), files, registryId }
  const calls = network(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(cutoff) })
  const current = await verifyRegistry(files)
  assert.deepEqual(current.ended, [first.nodeKey])
  assert.deepEqual(
    current.nodes.map((node) => node.nodeKey),
    [second.nodeKey, third.nodeKey],
  )
  await assert.rejects(
    recover({ ...request, keys: [first.nodeKey] }, () => {}),
    /expired/,
  )
  await assert.rejects(
    recover({ ...request, keys: ['unknown', second.nodeKey] }, () => {}),
    /no longer active/,
  )
  assert.equal(calls.length, 0)
  const result = await recover(request, () => {})
  assert.equal(result.origin, second.originHint)
  assert.ok(result.serverDeadline > Date.now())
  assert.ok(calls.every(({ origin }) => origin === second.originHint))
})
