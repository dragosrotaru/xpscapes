import { test } from 'node:test'
import { equal, deepEqual, rejects, throws, ok } from 'node:assert/strict'
import {
  Person,
  firstPolicy,
  firstStep,
  change as propose,
  resolve,
  PROJECT,
  BRANCH,
} from '../../../../../../packages/protocol/src/modules/release/_domain/rotation.testing.ts'
import { trustToJson } from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { vectors, fixture, base64 } from '../../../lib/testing/owners.mjs'
import { withReportSource } from './catalog.ts'
import { reviewOwners, chooseRival, trustFile } from './owner-review.ts'

test('an ownership review shows the first policy, new threshold, cut and approving owners from the shared vectors', async () => {
  const file = fixture('replace an owner')
  const result = await reviewOwners({ file })
  equal(result.walk.status, 'valid')
  equal(result.first, vectors.policies.transfer.id)
  deepEqual(result.changes[0].sources, ['trust'])
  const [change] = result.changes
  equal(change.version, 2)
  equal(change.policy, result.walk.steps[1].policy.id)
  deepEqual(change.cut, result.walk.steps[1].cut)
  deepEqual(change.owners, result.walk.steps[1].policy.owners)
  equal(change.threshold, result.walk.steps[1].policy.threshold)
  deepEqual(change.approvedBy, vectors.policies.transfer.owners)
  await rejects(reviewOwners({ file, expected: { project: vectors.project, branch: 'other' } }), /another project/)
  await rejects(reviewOwners({ file, expected: { project: 'other', branch: vectors.branch } }), /another project/)
  const before = await reviewOwners({ file: fixture('a missing anchor') })
  equal(before.walk.status, 'valid')
  ok(before.walk.pending.length)
  equal(before.changes.length, 0)
})
test('a competing change only takes effect after the person loads the separate file they chose', async () => {
  const file = fixture('two rivals (conflict)')
  const result = await reviewOwners({ file })
  equal(result.walk.status, 'conflict')
  equal(result.rivals.length, 2)
  for (const rival of result.rivals) {
    const copy = await chooseRival({ file }, rival.id)
    const prior = JSON.parse(await file.text())
    deepEqual(JSON.parse(await copy.text()), { ...prior, follow: [rival.id] })
    const checked = await reviewOwners({ file: copy })
    equal(checked.walk.status, 'valid')
    equal(checked.rivals.find((item) => item.chosen).id, rival.id)
    equal(checked.changes[0].id, rival.id)
    await rejects(chooseRival({ file: copy }, result.rivals.find((item) => item.id !== rival.id).id))
  }
  await rejects(chooseRival({ file }, 'stmt1:' + '0'.repeat(64)), /competing/)
  equal((await reviewOwners({ file })).walk.status, 'conflict')
})
test('choosing a rival cannot invalidate a release already accepted under the earlier rules', async () => {
  const file = fixture('two rivals (conflict)')
  const review = await reviewOwners({ file })
  const current = JSON.parse(await file.text())
  const { id, cut } = review.rivals[0]
  const marked = (sequence, release) =>
    trustFile(JSON.stringify({ ...current, checkpoint: { sequence, id: release, rotation: null, segment: null } }))
  const at = marked(cut.from, 'stmt1:' + '4'.repeat(64))
  await rejects(chooseRival({ file: at }, id), /last accepted/)
  const forced = trustFile(JSON.stringify({ ...JSON.parse(await at.text()), follow: [id] }))
  const invalid = await reviewOwners({ file: forced })
  equal(invalid.walk.status, 'valid')
  ok(invalid.stale)
  const before = marked(cut.from - 1, cut.effectiveAfter)
  const accepted = await chooseRival({ file: before }, id)
  const result = await reviewOwners({ file: accepted })
  equal(result.walk.status, 'valid')
  ok(!result.stale)
  deepEqual(JSON.parse(await accepted.text()).checkpoint, JSON.parse(await before.text()).checkpoint)
})

test('a prior checkpoint blocks a choice on the other path', async () => {
  const file = fixture('two rivals, follow one, with a checkpoint under the other')
  equal((await reviewOwners({ file })).walk.status, 'cannot-verify')
  const prior = JSON.parse(await file.text())
  const unselected = trustFile(JSON.stringify({ ...prior, follow: [] }))
  const result = await reviewOwners({ file: unselected })
  equal(result.walk.status, 'conflict')
  await rejects(chooseRival({ file: unselected }, prior.follow[0]), /last accepted/)
})

test('a choice keeps the publishing list and grants from the selected change only', async () => {
  const [jane, ben, pat, mike] = await Promise.all(['Jane', 'Ben', 'Pat', 'Mike'].map((label) => Person.make(label)))
  const owners = [jane, ben]
  const prior = { owners: [pat.id], threshold: 1 }
  const next = { owners: [mike.id], threshold: 1 }
  const policy = await firstPolicy(owners, 1, { headSigners: prior })
  const base = { before: firstStep(policy), owners, threshold: 1, from: 13 }
  const carryDelegations = [
    { project: 'registry:nodes', branch: 'main', tip: 'stmt1:' + '1'.repeat(64) },
    { project: 'software:xpscapes-cli', branch: 'main', tip: 'stmt1:' + '2'.repeat(64) },
  ]
  const keep = await propose({ ...base, extra: { headSigners: next }, carryDelegations })
  const end = await propose(base)
  await jane.anchor(keep)
  await ben.anchor(end)
  const file = trustFile(
    trustToJson({
      project: PROJECT,
      branch: BRANCH,
      policy,
      logs: owners.map((person) => person.snap()),
      changes: [keep.bytes, end.bytes],
      follow: [],
      root: null,
      heads: [],
    }),
  )
  // The worker sends records to Explorer by structured clone.
  const review = structuredClone(await reviewOwners({ file }))
  equal(review.walk.status, 'conflict')
  deepEqual(review.policy.headSigners, prior)
  for (const { id, signers, histories } of [
    { id: keep.id, signers: next, histories: carryDelegations },
    { id: end.id, signers: undefined, histories: [] },
  ]) {
    const rival = review.rivals.find((item) => item.id === id)
    deepEqual(rival.headSigners, signers)
    deepEqual(rival.carryDelegations, histories)
    const chosen = await chooseRival({ file }, id)
    const checked = structuredClone(await reviewOwners({ file: chosen }))
    equal(checked.walk.status, 'valid')
    equal(checked.changes.length, 1)
    deepEqual(checked.changes[0].headSigners, signers)
    deepEqual(checked.changes[0].carryDelegations, histories)
  }
  equal((await reviewOwners({ file })).walk.status, 'conflict')
})

test('a choice between decisions can reveal two remaining changes at the same version', async () => {
  const people = await Promise.all(['Jane', 'Ben', 'Mike'].map((label) => Person.make(label)))
  const policy = await firstPolicy(people, 1)
  const before = firstStep(policy)
  const moves = await Promise.all(people.map((owner) => propose({ before, owners: [owner], threshold: 1, from: 13 })))
  const left = await resolve({ before, keep: null, drop: [moves[1].id] })
  const right = await resolve({ before, keep: moves[1].id, drop: [moves[0].id] })
  for (const [i, owner] of people.entries()) {
    await owner.anchor(moves[i])
    await owner.anchor(left, right)
  }
  const text = trustToJson({
    project: PROJECT,
    branch: BRANCH,
    policy,
    logs: people.map((p) => p.snap()),
    changes: [...moves, left, right].map((item) => item.bytes),
    follow: [],
    root: null,
    heads: [],
  })
  const file = trustFile(text)
  const original = await reviewOwners({ file })
  deepEqual(original.walk.ids, [left.id, right.id].toSorted())
  const step = await chooseRival({ file }, left.id)
  const second = await reviewOwners({ file: step })
  equal(second.walk.version, original.walk.version)
  deepEqual(second.walk.ids, [moves[0].id, moves[2].id].toSorted())
  const final = await chooseRival({ file: step }, moves[0].id)
  const result = await reviewOwners({ file: final })
  equal(result.walk.status, 'valid')
  deepEqual(JSON.parse(await final.text()).follow, [left.id, moves[0].id].toSorted())
})

test('a server can extend a key log but cannot supply the first policy, checkpoint or visitor choice', async (t) => {
  const file = fixture('a missing anchor')
  const before = JSON.parse(await file.text())
  const expected = { project: before.project, branch: before.branch }
  const target = {
    project: before.project,
    branch: 'scape/test',
    releaseBranch: before.branch,
    isPrimary: true,
    policyId: before.policy.id,
  }
  const from = { origin: 'https://node.example.org', repo: 'work.git', target }
  const choice = 'stmt1:' + '8'.repeat(64)
  const meta = {
    ...target,
    policy: before.policy,
    name: 'work',
    repoFile: from.repo,
    current: { policy: before.policy.id, version: 1, rotation: null, follow: [choice] },
  }
  const paths = []
  let log = 'transfer A'
  const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
    paths.push(url)
    equal(options.body, undefined)
    equal(options.credentials, 'omit')
    if (url.endsWith('/meta')) return Response.json(meta)
    const entries = vectors.logs[log]?.entries.map(({ bytes, signatures }) => ({ bytes: base64(bytes), signatures }))
    return Response.json({
      repo: 'work',
      branch: target.releaseBranch,
      changes: [...before.changes, ...before.changes, 'AQ=='],
      logs: log ? [entries] : [],
      logsLeftOut: log ? undefined : before.policy.owners,
      forked: [],
      follow: [choice],
      checkpoint: { id: choice },
    })
  })
  equal((await reviewOwners({ file, expected })).changes.length, 0)
  await rejects(
    reviewOwners({ file, expected, from: { ...from, target: { ...target, policyId: 'policy1:' + '9'.repeat(64) } } }),
    /starting policy/,
  )
  equal(request.mock.callCount(), 0)
  const review = await reviewOwners({ file, expected, from })
  deepEqual(paths, [
    from.origin + '/api/v1/repos/work/meta',
    from.origin + '/api/v1/repos/work/owners?branch=' + encodeURIComponent(target.releaseBranch),
  ])
  deepEqual(review.node.report.operatorChoices, [choice])
  deepEqual(review.node.logsLeftOut, [])
  const checked = JSON.parse(await review.file.text())
  deepEqual(checked, { ...before, logs: checked.logs })
  equal(review.walk.status, 'valid')
  equal(review.changes.length, 1)
  deepEqual(review.changes[0].sources, [from.origin, 'trust'].toSorted())
  equal(JSON.parse(await file.text()).logs[0].length, 1)
  const missing = trustFile(JSON.stringify({ ...before, changes: [] }))
  const supplied = await reviewOwners({ file: missing, expected, from })
  deepEqual(JSON.parse(await supplied.file.text()), checked)
  equal(supplied.changes.length, 1)
  deepEqual(supplied.changes[0].sources, [from.origin])
  equal(supplied.node.added, 1)
  equal(supplied.node.ignored, 2)
  equal(supplied.walk.status, 'valid')
  log = null
  const partial = await reviewOwners({ file: review.file, expected, from })
  deepEqual(partial.node.logsLeftOut, before.policy.owners)
  equal(partial.node.logsIgnored, 0)
  deepEqual(JSON.parse(await partial.file.text()), checked)
  equal(partial.walk.status, 'valid')
  log = 'transfer A fork 1'
  const fork = await reviewOwners({ file: review.file, expected, from })
  equal(fork.forked.length, 1)
  deepEqual(JSON.parse(await fork.file.text()), checked)
})
test('only an exact catalog entry supplies the server address and repository for ownership review', () => {
  const row = {
    branch: 'scape/test',
    releaseBranch: 'public',
    project: 'project1:test',
    policyId: 'policy1:' + '3'.repeat(64),
    isPrimary: true,
  }
  const release = {
    gitBranch: row.branch,
    branch: row.releaseBranch,
    project: row.project,
    manifest: 'sha256:' + '4'.repeat(64),
    id: 'stmt1:' + 'a'.repeat(64),
    sequence: 3,
    proofUrl: 'https://node.example.org/a',
  }
  const catalog = {
    origin: 'https://node.example.org',
    repos: [{ name: 'demo.git', releases: [release], branches: [{ ...row, releases: [release] }] }],
  }
  const withHost = withReportSource(catalog, { ...release, reportSource: { origin: 'https://unrelated.example.org' } })
  deepEqual(withHost.reportSource, { origin: catalog.origin, repo: 'demo.git', target: row })
  throws(() => withReportSource(catalog, { ...release, sequence: 2 }), /current catalog/)
  throws(() => withReportSource(catalog, { ...release, proofUrl: 'https://other.example.org/a' }), /current catalog/)
})
