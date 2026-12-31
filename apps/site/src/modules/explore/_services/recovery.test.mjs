import test from 'node:test'
import assert from 'node:assert/strict'
import {
  generateNodeKeyPair,
  signNodeChallenge,
} from '../../../../../node/src/modules/operator/_domain/node-identity.ts'
import { ROOT_BOOTSTRAP } from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import { recordId } from '../../../../../../packages/protocol/src/modules/release/_domain/record.ts'
import { directoryFiles, iso, jsonFile } from '../../../lib/testing/statement.mjs'
import { scopedDirectoryFiles, scopedFiles } from '../../../lib/testing/scoped-statement.mjs'
import { fixture } from '../../../lib/testing/owners.mjs'
import { archive, iris } from '../../docs/_domain/iris.ts'
import sample from '../../docs/_domain/sample.json' with { type: 'json' }
import { ScopeRefusal } from '../../downloads/_domain/scope-report.ts'
import { checkServerOwners, recover, REGISTRY_BOOTSTRAP, verifyRegistry } from './recovery.ts'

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

const registryInput = (scoped) => ({
  file: scoped.file,
  proof: scoped.proof,
  evidence: scoped.evidence,
  ...(scoped.later ? { later: scoped.later } : {}),
})

async function search(scopeOptions = {}) {
  const scoped = await scopedDirectoryFiles(entries, {}, scopeOptions)
  const files = registryInput(scoped)
  const opts = { bootstrap: scoped.bootstrapHex }
  const { id: registryId } = await verifyRegistry(files, opts)
  return {
    scoped,
    opts,
    request: {
      files,
      registryId,
      releaseId: sample.id,
      keys: [first.nodeKey, second.nodeKey],
      trust: jsonFile(sample.trust),
    },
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

test('default registry pin equals ROOT_BOOTSTRAP and refuses synthetic or null root without network calls', async (t) => {
  assert.equal(REGISTRY_BOOTSTRAP, ROOT_BOOTSTRAP)
  assert.equal(typeof ROOT_BOOTSTRAP, 'string')
  const calls = network(t)
  const scoped = await scopedDirectoryFiles(entries)
  await assert.rejects(
    verifyRegistry(registryInput(scoped), { bootstrap: null }),
    (error) =>
      error instanceof ScopeRefusal && error.problem.status === 'cannot-verify' && error.problem.code === 'D-NO-ROOT',
  )
  await assert.rejects(
    verifyRegistry(registryInput(scoped)),
    (error) => error instanceof ScopeRefusal && error.problem.status !== 'verified',
  )
  assert.equal(calls.length, 0)
})

test('a retired registry device needs its own linked proof even when checking a saved server list again', async (t) => {
  const calls = network(t)
  const scoped = await scopedDirectoryFiles(entries, {}, { retire: true })
  const opts = { bootstrap: scoped.bootstrapHex }
  const input = registryInput(scoped)
  const { later, ...missing } = input
  await assert.rejects(
    verifyRegistry(missing, opts),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-RELEASE',
  )
  await assert.rejects(
    verifyRegistry({ ...missing, later: [jsonFile(sample.proof)] }, opts),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-RELEASE',
  )
  const directory = await verifyRegistry(input, opts)
  assert.equal(directory.nodes.length, entries.length)
  const query = { ...(await search()).request, files: missing, registryId: directory.id }
  await assert.rejects(recover(query, () => {}, opts))
  await assert.rejects(
    recover({ ...query, files: { ...missing, later: [new File([], 'missing.json')] } }, () => {}, opts),
    /nonempty/,
  )
  assert.equal(later.length, 1)
  assert.equal(calls.length, 0)
})

test('official registry guard keeps matching saved trust and ignores mismatched or unreadable trust files', async (t) => {
  const calls = network(t)
  const scoped = await scopedDirectoryFiles(entries)
  const opts = { bootstrap: scoped.bootstrapHex }
  const pair = { file: scoped.file, proof: scoped.proof }

  // Verify from ROOT_BOOTSTRAP alone + evidence, then save next trust.
  const firstRun = await verifyRegistry({ ...pair, evidence: scoped.evidence }, opts)
  assert.equal(firstRun.trustIgnored, null)
  assert.equal(firstRun.evidenceRefusal, null)

  // Matching saved trust works WITHOUT evidence and reports no ignored message.
  const savedRun = await verifyRegistry({ ...pair, trust: firstRun.next }, opts)
  assert.equal(savedRun.id, firstRun.id)
  assert.equal(savedRun.trustIgnored, null)

  // Refused evidence (> 2 MiB or wrong root) does not stop verification from valid saved trust.
  const other = await scopedDirectoryFiles(entries, {}, { issuer: 'Another test owner' })
  const withWrongEvidence = await verifyRegistry({ ...pair, trust: firstRun.next, evidence: other.evidence }, opts)
  assert.equal(withWrongEvidence.id, firstRun.id)
  assert.match(withWrongEvidence.evidenceRefusal ?? '', /not for the root that you pinned/)

  const oversized = {
    size: 2 * 1024 * 1024 + 1,
    arrayBuffer() {
      throw Error('read too soon')
    },
  }
  const withHugeEvidence = await verifyRegistry({ ...pair, trust: firstRun.next, evidence: oversized }, opts)
  assert.equal(withHugeEvidence.id, firstRun.id)
  assert.match(withHugeEvidence.evidenceRefusal ?? '', /larger than 2 MiB/)

  // Mismatched saved trust files are ignored with exact messages and fall back to the pinned root + evidence.
  const savedJson = JSON.parse(await firstRun.next.text())
  const { checkpoint: _cp, ...savedWithoutCheckpoint } = savedJson
  const plainRegistry = await directoryFiles(entries)
  const mismatchedCases = [
    { trust: jsonFile(sample.trust), pattern: /not for registry:xpscapes main/ },
    { trust: plainRegistry.trust, pattern: /names no root/ },
    { trust: jsonFile({ ...savedWithoutCheckpoint, root: null }), pattern: /no root holds no heads/ },
    { trust: other.trust, pattern: /not for the pinned root/ },
    { trust: new File(['not json'], 'bad.json'), pattern: /was ignored/ },
    { trust: new File([new Uint8Array([0xff])], 'bad-utf8.json'), pattern: /was ignored/ },
    { trust: oversized, pattern: /too large/ },
  ]
  for (const item of mismatchedCases) {
    const recovered = await verifyRegistry({ ...pair, trust: item.trust, evidence: scoped.evidence }, opts)
    assert.equal(recovered.id, firstRun.id)
    assert.match(recovered.trustIgnored ?? '', item.pattern)
  }
  assert.equal(calls.length, 0)
})

test('the signed registry needs an operator statement even for servers outside the search', async (t) => {
  const calls = network(t)
  const scoped = await scopedDirectoryFiles([first, { ...second, roles: ['vault'], operatorStatement: undefined }])
  await assert.rejects(verifyRegistry(registryInput(scoped), { bootstrap: scoped.bootstrapHex }), /operatorStatement/)
  assert.equal(calls.length, 0)
})

test('a file that moved after selection stops the registry check only if it was required', async (t) => {
  const calls = network(t)
  const scoped = await scopedDirectoryFiles(entries)
  const opts = { bootstrap: scoped.bootstrapHex }
  const files = registryInput(scoped)
  const unavailable = {
    size: 1,
    async arrayBuffer() {
      throw Error('unavailable file sentinel')
    },
  }
  const fromEvidence = await verifyRegistry({ ...files, trust: unavailable }, opts)
  assert.match(fromEvidence.trustIgnored, /was ignored.*Could not read/)
  assert.doesNotMatch(fromEvidence.trustIgnored, /sentinel/)
  const fromSaved = await verifyRegistry({ ...files, trust: fromEvidence.next, evidence: unavailable }, opts)
  assert.equal(fromSaved.id, fromEvidence.id)
  assert.equal(fromSaved.evidenceRefusal, 'Could not read the evidence file. Choose it again.')
  for (const field of ['file', 'proof']) {
    await assert.rejects(verifyRegistry({ ...files, [field]: unavailable }, opts), /unavailable file sentinel/)
  }
  assert.equal(calls.length, 0)
})

test('effectiveRegistryDeadline applies usableUntil to both registry and servers and blocks expired trust downloads', async (t) => {
  const calls = network(t)
  const at = Date.UTC(2027, 4, 1, 12, 0, 0)
  const registryEnd = new Date(at + 120_000).toISOString()
  const nodeEnd = new Date(at + 60_000).toISOString()

  // Case 1: usableUntil (at + 5s) is earlier than both node.expires (+60s) and registry.expires (+120s).
  const tight = await scopedDirectoryFiles(
    [{ ...first, since: new Date(at - 10_000).toISOString(), expires: nodeEnd }],
    { issued: new Date(at - 20_000).toISOString(), expires: registryEnd },
    { now: at, listEnd: at + 5000 },
  )
  const tightOpts = { bootstrap: tight.bootstrapHex, now: () => at }
  const checked = await verifyRegistry(registryInput(tight), tightOpts)
  assert.equal(checked.usableUntil, tight.expires)
  assert.equal(checked.deadline, at + 5000)
  assert.equal(checked.nodes[0].deadline, at + 5000)

  // At usableUntil (even though registry.expires and node.expires are still future), check and recovery fail.
  await assert.rejects(
    verifyRegistry(registryInput(tight), { bootstrap: tight.bootstrapHex, now: () => at + 5000 }),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-NO-HEAD',
  )
  await assert.rejects(
    recover(
      {
        files: registryInput(tight),
        registryId: checked.id,
        releaseId: sample.id,
        keys: [first.nodeKey],
        trust: jsonFile(sample.trust),
      },
      () => {},
      { bootstrap: tight.bootstrapHex, now: () => at + 5000 },
    ),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-NO-HEAD',
  )

  // If the clock passes usableUntil after unpack / before preparing next trust, D-USABLE blocks returning `next`.
  let tick = 0
  const advancingClock = () => (tick++ === 0 ? at + 4999 : at + 5000)
  await assert.rejects(
    verifyRegistry(registryInput(tight), { bootstrap: tight.bootstrapHex, now: advancingClock }),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-USABLE',
  )

  // Case 2: node.expires (+3s) < usableUntil (+10s) < registry.expires (+120s).
  const mixed = await scopedDirectoryFiles(
    [{ ...first, since: new Date(at - 10_000).toISOString(), expires: new Date(at + 3000).toISOString() }],
    { issued: new Date(at - 20_000).toISOString(), expires: registryEnd },
    { now: at, listEnd: at + 10_000 },
  )
  const mixedChecked = await verifyRegistry(registryInput(mixed), { bootstrap: mixed.bootstrapHex, now: () => at })
  assert.equal(mixedChecked.deadline, at + 10_000)
  assert.equal(mixedChecked.nodes[0].deadline, at + 3000)

  // Case 3: closed segment on a registry returns D-ENDED.
  const plainReg = await directoryFiles([{ ...first, since: new Date(at - 10_000).toISOString(), expires: nodeEnd }], {
    issued: new Date(at - 20_000).toISOString(),
    expires: registryEnd,
  })
  const proofBytes = Uint8Array.from(Buffer.from(JSON.parse(await plainReg.proof.text()).bytes, 'base64'))
  const releaseId = await recordId('stmt1', proofBytes)
  const closed = await scopedFiles(plainReg, { now: at, withdrawn: { sequence: 0, id: releaseId } })
  await assert.rejects(
    verifyRegistry(registryInput(closed), { bootstrap: closed.bootstrapHex, now: () => at }),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-ENDED',
  )
  assert.equal(calls.length, 0)
})

test('directory selection is offline, limited to active release servers and bound to a signed registry', async (t) => {
  const calls = network(t)
  const scoped = await scopedDirectoryFiles([first, { ...second, roles: ['vault'] }, { ...third, since: iso(30000) }])
  const opts = { bootstrap: scoped.bootstrapHex }
  const files = registryInput(scoped)
  const checked = await verifyRegistry(files, opts)
  assert.equal(checked.deadline, Date.parse(checked.expires))
  assert.equal(checked.nodes[0].deadline, Date.parse(checked.nodes[0].expires))
  assert.deepEqual(
    checked.nodes.map((n) => n.nodeKey),
    [first.nodeKey],
  )
  const wrongProject = await scopedDirectoryFiles(entries, {}, { project: 'registry:other' })
  await assert.rejects(
    verifyRegistry(registryInput(wrongProject), { bootstrap: wrongProject.bootstrapHex }),
    (error) => error instanceof ScopeRefusal && error.problem.code === 'D-PLACE',
  )
  await assert.rejects(verifyRegistry({ ...files, file: new File([data], 'other.scape') }, opts))
  const badSeq = await scopedDirectoryFiles(entries, { sequence: 1 })
  await assert.rejects(verifyRegistry(registryInput(badSeq), { bootstrap: badSeq.bootstrapHex }), /sequence/)
  const staleReg = await scopedDirectoryFiles([{ ...first, expires: iso(-20000) }], { expires: iso(-10000) })
  await assert.rejects(verifyRegistry(registryInput(staleReg), { bootstrap: staleReg.bootstrapHex }), /expired/)
  const { request, opts: reqOpts } = await search()
  for (const change of [
    { keys: [] },
    { keys: [first.nodeKey, first.nodeKey] },
    { keys: ['unknown'] },
    { registryId: checked.id },
    { releaseId: manifest },
    { trust: new File([], 'trust.json') },
  ])
    await assert.rejects(recover({ ...request, ...change }, () => {}, reqOpts))
  assert.equal(calls.length, 0)
})

test('recover a fully checked package from the next selected server after an outage', async (t) => {
  const { request, opts } = await search()
  const calls = network(t, (origin) => {
    if (origin === first.originHint) throw new TypeError('offline')
  })
  const updates = []
  const result = await recover(request, (step) => updates.push(step), opts)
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
  const { request, opts } = await search()
  const calls = network(t, (origin, path, init) => {
    if (origin === first.originHint)
      return Response.json(
        signNodeChallenge(machines[1].material, { origin, nonce: JSON.parse(init.body).nonce, now: new Date() }),
      )
    if (origin === second.originHint && path === listing.packageUrl) return new Response('damaged')
  })
  const result = await recover({ ...request, keys: entries.map((e) => e.nodeKey) }, () => {}, opts)
  assert.equal(result.origin, third.originHint)
  assert.equal(calls.filter((c) => c.origin === first.originHint).length, 1)
})

test('no substitute release, incorrect sequence, untrusted owner or cross-origin URL can open', async (t) => {
  const { request, scoped, opts } = await search()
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
      recover(request, () => {}, opts),
      /None of/,
    )
  }
  row = listing
  await assert.rejects(
    recover({ ...request, trust: scoped.trust }, () => {}, opts),
    /None of/,
  )
  assert.equal(calls.filter((c) => c.origin === third.originHint).length, 0)
  assert.equal(calls.filter((c) => c.pathname === listing.packageUrl).length, 4)
})

test('an old tab must recheck its registry before contacting any server', async (t) => {
  const calls = network(t)
  const { request, opts } = await search()
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 180000 })
  await assert.rejects(
    recover(request, () => {}, opts),
    /expired/,
  )
  assert.equal(calls.length, 0)
})

test('an optional review checks the selected server before reading owners, with no proof, package or private upload', async (t) => {
  const { request, opts } = await search()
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
  const review = await checkServerOwners(request, () => {}, opts)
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
  const result = await recover({ ...request, trust: review.file, notes }, () => {}, opts)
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
  const { request, opts } = await search()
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
    checkServerOwners(request, () => {}, opts),
    /ownership records/,
  )
  assert.deepEqual(
    calls.map((c) => c.pathname),
    ['/api/v1/challenge', '/api/v1/challenge', '/api/v1/catalog'],
  )
})

test('a matching report with competing signed records stops the search before the next server or a package download', async (t) => {
  const { request: input, opts } = await search()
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
  const review = await checkServerOwners({ ...input, trust: jsonFile(local) }, () => {}, opts)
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
  const { request, opts } = await search()
  const directory = await verifyRegistry(request.files, opts)
  const calls = network(t, (_, path) => {
    if (path === listing.proofUrl) t.mock.timers.enable({ apis: ['Date'], now: directory.deadline })
  })
  const reports = []
  await assert.rejects(
    recover(request, (report) => reports.push(report), opts),
    /registry has expired/,
  )
  assert.deepEqual(
    calls.map(({ pathname }) => pathname),
    ['/api/v1/challenge', '/api/v1/catalog', listing.proofUrl],
  )
  assert.ok(reports.every(({ origin }) => origin === first.originHint))
})

test('the list expires between the two ownership requests', async (t) => {
  const { request, opts } = await search()
  const directory = await verifyRegistry(request.files, opts)
  const calls = network(t, (_, path) => {
    if (path === '/api/v1/repos/iris/meta') {
      t.mock.timers.enable({ apis: ['Date'], now: directory.deadline })
      return Response.json({})
    }
  })
  await assert.rejects(
    checkServerOwners(request, () => {}, opts),
    /registry has expired/,
  )
  assert.deepEqual(
    calls.map(({ pathname }) => pathname),
    ['/api/v1/challenge', '/api/v1/catalog', '/api/v1/repos/iris/meta'],
  )
})

test('a late package cannot restore a successful result once the list expires', async (t) => {
  const { request, opts } = await search()
  const directory = await verifyRegistry(request.files, opts)
  const calls = network(t, (_, path) => {
    if (path === listing.packageUrl) t.mock.timers.enable({ apis: ['Date'], now: directory.deadline })
  })
  const reports = []
  await assert.rejects(
    recover(request, (report) => reports.push(report), opts),
    /registry has expired/,
  )
  assert.ok(!reports.some(({ message }) => message.startsWith('Verified')))
  assert.ok(calls.every(({ origin }) => origin === first.originHint))
})

test('one server can expire during the proof without ending the whole search', async (t) => {
  const cutoff = iso(10000)
  const scoped = await scopedDirectoryFiles([{ ...first, expires: cutoff }, second])
  const opts = { bootstrap: scoped.bootstrapHex }
  const files = registryInput(scoped)
  const { id: registryId } = await verifyRegistry(files, opts)
  const calls = network(t, (origin, path) => {
    if (origin === first.originHint && path === listing.proofUrl)
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(cutoff) })
  })
  const baseRequest = (await search()).request
  const result = await recover({ ...baseRequest, files, registryId }, () => {}, opts)
  assert.equal(result.origin, second.originHint)
  assert.deepEqual(
    calls.filter(({ pathname }) => pathname === listing.packageUrl).map(({ origin }) => origin),
    [second.originHint],
  )
})

test('skip a formerly selected server on recheck without replacing it with an unselected server', async (t) => {
  const cutoff = iso(10000)
  const scoped = await scopedDirectoryFiles([{ ...first, expires: cutoff }, second, third])
  const opts = { bootstrap: scoped.bootstrapHex }
  const files = registryInput(scoped)
  const { id: registryId } = await verifyRegistry(files, opts)
  const request = { ...(await search()).request, files, registryId }
  const calls = network(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(cutoff) })
  const current = await verifyRegistry(files, opts)
  assert.deepEqual(current.ended, [first.nodeKey])
  assert.deepEqual(
    current.nodes.map((node) => node.nodeKey),
    [second.nodeKey, third.nodeKey],
  )
  await assert.rejects(
    recover({ ...request, keys: [first.nodeKey] }, () => {}, opts),
    /expired/,
  )
  await assert.rejects(
    recover({ ...request, keys: ['unknown', second.nodeKey] }, () => {}, opts),
    /no longer active/,
  )
  assert.equal(calls.length, 0)
  const result = await recover(request, () => {}, opts)
  assert.equal(result.origin, second.originHint)
  assert.ok(result.serverDeadline > Date.now())
  assert.ok(calls.every(({ origin }) => origin === second.originHint))
})
