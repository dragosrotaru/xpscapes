import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  parseExpressions,
  readExpressions,
  parseCatalog,
  readCatalog,
  readRelease,
  readReleaseTrustPreview,
} from './catalog.ts'

const origin = 'https://example.org'
const repo = 'sun.git'
const manifest = 'a'.repeat(64)
const statement = 'b'.repeat(64)
const base = '/api/v1/repos/' + repo
const release = {
  repo,
  project: 'Sun',
  title: 'Summer solstice',
  policy: { id: 'owners', owners: ['keylog1:' + statement], threshold: 1 },
  publishedAt: '2026-06-21T15:00:00Z',
  branch: 'scape/noon',
  sequence: 0,
  manifest: 'sha256:' + manifest,
  id: 'stmt1:' + statement,
  commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
  packageUrl: base + '/packages/' + manifest + '.scape',
  trustUrl: base + '/trust/' + statement + '.trust.json',
  proofUrl: origin + base + '/proofs/' + statement + '.proof.json',
}
const primary = {
  branch: 'scape/sun',
  project: release.project,
  releaseBranch: release.branch,
  policyId: release.policy.id,
  isPrimary: true,
}
const repository = {
  name: repo,
  owner: 'keylog1:' + statement,
  branch: primary.branch,
  project: primary.project,
  releaseBranch: primary.releaseBranch,
  policyId: primary.policyId,
  branches: [primary],
  head: release.commit.id,
  gitUrl: '/git/' + repo,
  mirrorUrl: origin + '/mirrors/' + repo,
  latestReleaseId: release.id,
  latestManifest: release.manifest,
  title: 'Sun at noon',
  updatedAt: release.publishedAt,
}
const catalog = {
  protocol: 'xpscapes-node@1',
  identities: 1,
  expressions: 12,
  repos: [repository],
  releases: [release],
}

const address = (value) => parseCatalog(value, { ...catalog, repos: [], releases: [] }).origin

test('accepts only HTTPS origins or local HTTP origins', () => {
  assert.equal(address('https://EXAMPLE.org/'), origin)
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const local = 'http://' + host + ':4180'
    assert.equal(address(local), local)
  }
  for (const bad of [
    '',
    '//example.org',
    ' https://example.org',
    'https://example.org.',
    'https://example.org:0',
    'http://127.1',
    'http://2130706433',
    'javascript:alert(1)',
    'file:///tmp/file',
    'https://',
    'https:///a',
    'http://localhost.example.org',
    'http://[::2]',
    'http://user:pass@localhost',
    'https://a@b.org',
    origin + '/foo',
    origin + '/..',
    origin + '/?token',
    origin + '#secret',
    origin + '\\other',
  ])
    assert.throws(() => address(bad), bad)
})

test('derives clone URLs from the selected node and handles empty nodes', () => {
  const { repos, expressions } = parseCatalog(origin, catalog)
  assert.equal(expressions, 12)
  assert.equal(repos[0].title, repository.title)
  assert.equal(repos[0].branch, primary.branch)
  assert.equal(repos[0].head, repository.head)
  assert.equal(repos[0].releases[0].title, release.title)
  assert.equal(repos[0].releases[0].policy, release.policy.id)
  assert.equal(repos[0].releases[0].publishedAt, release.publishedAt)
  assert.equal(repos[0].gitUrl, origin + '/git/sun.git')
  assert.equal(repos[0].mirrorUrl, origin + '/mirrors/sun.git')
  assert.equal(repos[0].releases[0].proofUrl, release.proofUrl)
  assert.equal(repos[0].releases[0].packageUrl, origin + release.packageUrl)
  assert.deepEqual(parseCatalog(origin, { ...catalog, identities: 0, repos: [], releases: [] }).repos, [])
})

test('exposes only the optional preview for the selected node, repository and release', () => {
  const preview = (trustUrl) =>
    parseCatalog(origin, { ...catalog, releases: [{ ...release, trustUrl }] }).repos[0].releases[0].previewUrl
  const path = release.trustUrl
  assert.equal(preview(path), origin + path)
  assert.equal(preview(origin + path), origin + path)
  for (const bad of [
    null,
    undefined,
    {},
    'javascript:alert(1)',
    'https://other.org' + path,
    '//other.org' + path,
    path + '?q',
    path + '#fragment',
    path.replace(statement, manifest),
    path.replace(repo, 'other.git'),
    release.proofUrl,
  ])
    assert.equal(preview(bad), undefined)
})

test('supports a new repository without commits or releases', () => {
  const repos = [{ ...repository, head: null, latestReleaseId: null, latestManifest: null }]
  const result = parseCatalog(origin, { ...catalog, repos, releases: [] })
  assert.equal(result.repos[0].head, undefined)
  assert.equal(result.repos[0].releases.length, 0)
})

test('groups releases by project and release branch, even when Git refs differ or a branch is empty', () => {
  const extra = { ...primary, branch: 'scape/night', project: 'Stars', isPrimary: false }
  const empty = { ...extra, branch: 'scape/dusk', releaseBranch: 'evening' }
  const id = 'e'.repeat(64)
  const stars = {
    ...release,
    project: extra.project,
    id: 'stmt1:' + id,
    proofUrl: release.proofUrl.replace(statement, id),
  }
  const parsed = parseCatalog(origin, {
    ...catalog,
    repos: [{ ...repository, branches: [extra, primary, empty] }],
    releases: [release, stars],
  })
  const [night, noon, dusk] = parsed.repos[0].branches
  assert.equal(noon.releases[0].gitBranch, primary.branch)
  assert.equal(noon.releases[0].branch, primary.releaseBranch)
  assert.equal(noon.branch, 'scape/sun')
  assert.equal(noon.releases[0], parsed.repos[0].releases[0])
  assert.equal(night.releases[0].id, stars.id)
  assert.deepEqual(dusk.releases, [])
})

test('requires one consistent primary and rejects missing or ambiguous branch targets', () => {
  const other = { ...primary, branch: 'scape/dawn', releaseBranch: 'morning', isPrimary: false }
  for (const branches of [
    undefined,
    [],
    [other],
    [primary, { ...other, isPrimary: true }],
    [{ ...primary, branch: 'wrong' }],
    [primary, { ...other, branch: primary.branch }],
    [primary, { ...other, releaseBranch: primary.releaseBranch }],
    [primary, { ...other, isPrimary: 1 }],
    [primary, { ...other, policyId: '' }],
  ])
    assert.throws(() => parseCatalog(origin, { ...catalog, repos: [{ ...repository, branches }] }))
  assert.throws(() => parseCatalog(origin, { ...catalog, releases: [{ ...release, branch: primary.branch }] }))
})

test('the latest shortcut must point to a release and manifest in the same repository', () => {
  for (const patch of [
    { owner: 'a name' },
    { latestReleaseId: 'stmt1:' + '1'.repeat(64) },
    { latestManifest: undefined },
    { latest: { ...release, sequence: 2 } },
    { latest: { ...release, expressionCount: -1 } },
  ])
    assert.throws(() => parseCatalog(origin, { ...catalog, repos: [{ ...repository, ...patch }] }))
  const latest = { ...release, proofUrl: 'https://elsewhere.example', expressionCount: 2 }
  const view = parseCatalog(origin, { ...catalog, repos: [{ ...repository, latest }] })
  assert.equal(view.repos[0].latest.proofUrl, release.proofUrl)
  assert.equal(view.repos[0].latest.expressionCount, 2)
})

test('refuses ambiguous repositories, malformed fields and substituted files', () => {
  for (const bad of [
    null,
    {},
    { ...catalog, identities: -1 },
    { ...catalog, protocol: 'xpscapes-node@2' },
    { ...catalog, expressions: 1.1 },
    { ...catalog, repos: [{ ...repository, gitUrl: 'https://other.org/git/' + repo }] },
    { ...catalog, repos: [{ ...repository, mirrorUrl: '/mirrors/other.git' }] },
    { ...catalog, repos: [{ name: '../escape.git' }] },
    { ...catalog, repos: [...catalog.repos, ...catalog.repos] },
    { ...catalog, releases: [release, release] },
    ...[
      { project: {} },
      { repo: undefined },
      { title: { name: 'bad' } },
      { branch: 'a\u202eb' },
      { sequence: -1 },
      { repo: 'other.git' },
      { id: 'bad' },
      { manifest: 'sha256:' + statement },
      { packageUrl: 'https://other.org' + release.packageUrl },
      { proofUrl: '//other.org' },
      { proofUrl: release.proofUrl + '?x' },
      { proofUrl: 'javascript:alert(1)' },
      { packageUrl: '/api/v1/vault/secret' },
    ].map((patch) => ({ ...catalog, releases: [{ ...release, ...patch }] })),
  ])
    assert.throws(() => parseCatalog(origin, bad))
})

test('fetches only on request and passes through exact file bytes without choosing trust records', async (t) => {
  const seen = []
  const signal = new AbortController().signal
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.credentials, 'omit')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.equal(options.redirect, 'error')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.signal, signal)
    seen.push(url)
    return new Response(seen.length === 1 ? JSON.stringify(catalog) : Uint8Array.of(255, 0, 5))
  })
  const parsed = await readCatalog(origin, signal)
  assert.deepEqual(seen, [origin + '/api/v1/catalog'])
  const { file, proof } = await readRelease(parsed.repos[0].releases[0], signal)
  assert.deepEqual(seen.slice(1), [release.proofUrl, origin + release.packageUrl])
  assert.deepEqual(await file.bytes(), Uint8Array.of(255, 0, 5))
  assert.deepEqual(await proof.bytes(), Uint8Array.of(255, 0, 5))
})

test('rejects missing, invalid and oversized responses, including streamed bytes', async (t) => {
  const signal = new AbortController().signal
  const inputs = [
    new Response(null, { status: 404 }),
    new Response('bad JSON'),
    new Response('{}', { headers: { 'Content-Length': '999999999' } }),
    new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
  ]
  t.mock.method(globalThis, 'fetch', async () => inputs.shift())
  await assert.rejects(readCatalog(origin, signal), /404/)
  await assert.rejects(readCatalog(origin, signal), /catalog/i)
  await assert.rejects(readCatalog(origin, signal), /too large/i)
  await assert.rejects(readCatalog(origin, signal), /too large/i)
})

test('stops before a package when the proof exceeds 2 MiB and caps packages at 256 MiB', async (t) => {
  const signal = new AbortController().signal
  const selected = parseCatalog(origin, catalog).repos[0].releases[0]
  const inputs = [
    new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
    new Response('{}'),
    new Response('test', { headers: { 'Content-Length': String(256 * 1024 * 1024 + 1) } }),
  ]
  const mock = t.mock.method(globalThis, 'fetch', async () => inputs.shift())
  await assert.rejects(readRelease(selected, signal), /2 MiB/)
  assert.equal(mock.mock.callCount(), 1)
  await assert.rejects(readRelease(selected, signal), /256 MiB/)
})

const publisher = {
  entry: 'synth/prism',
  repo: 'sun',
  release: release.id,
  project: release.project,
  branch: release.branch,
  sequence: release.sequence,
  manifest: release.manifest,
  indexedAt: release.publishedAt,
  packageUrl: 'https://not-the-node.example/tampered',
}
const part = { id: 'closure2:' + '4'.repeat(64), language: 2, sources: [publisher] }

test('resolve the repository name used by the node and never follow addresses from an expression list', async (t) => {
  const listing = parseCatalog(origin, catalog)
  const abort = new AbortController()
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, origin + '/api/v1/expressions?summary=1&limit=200')
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.signal, abort.signal)
    return Response.json({ expressions: [part], nextCursor: null })
  })
  const { matches, omitted } = await readExpressions(listing, abort.signal)
  assert.equal(omitted, 0)
  assert.deepEqual(matches, [
    { id: part.id, language: 2, entry: publisher.entry, repo: 'sun', release: listing.repos[0].releases[0] },
  ])
  assert.equal(matches[0].release.packageUrl, origin + release.packageUrl)
  // An unrelated publisher on the row cannot add a source or change a download.
  const supplied = { ...part, ...publisher, entry: 'picture', packageUrl: 'https://elsewhere.example' }
  assert.deepEqual(parseExpressions(listing, { expressions: [supplied] }), { matches, omitted: 0 })
  assert.throws(() => parseExpressions(listing, { expressions: [{ ...supplied, sources: undefined }] }))
})
test('one ID can have several sources, each with its own catalog download and credit', () => {
  const second = {
    ...repository,
    project: 'Moon',
    branches: [{ ...primary, project: 'Moon' }],
    name: 'moon.git',
    latestReleaseId: 'stmt1:' + 'd'.repeat(64),
    gitUrl: '/git/moon.git',
    mirrorUrl: '/mirrors/moon.git',
  }
  const other = {
    ...release,
    id: 'stmt1:' + 'd'.repeat(64),
    repo: second.name,
    project: 'Moon',
    title: 'Summer solstice',
    packageUrl: release.packageUrl.replace(repo, second.name),
    proofUrl: release.proofUrl.replace(repo, second.name).replace(statement, 'd'.repeat(64)),
  }
  const listing = parseCatalog(origin, { ...catalog, repos: [repository, second], releases: [release, other] })
  const alternate = {
    ...publisher,
    release: other.id,
    repo: 'moon',
    project: 'Moon',
    proofUrl: 'https://elsewhere.example/proof',
  }
  const read = (sources) => parseExpressions(listing, { expressions: [{ ...part, sources }] })
  const result = read([publisher, alternate, { ...alternate }])
  assert.equal(result.omitted, 0)
  assert.deepEqual(
    result.matches.map((m) => m.repo),
    ['sun', 'moon'],
  )
  assert.equal(result.matches[1].release.proofUrl, other.proofUrl)
  assert.equal(result.matches[1].release.packageUrl, origin + other.packageUrl)
  const stale = read([{ ...publisher, repo: 'gone' }, alternate])
  assert.deepEqual(stale, { matches: [result.matches[1]], omitted: 1 })
  for (const bad of [{ branch: 'other' }, { sequence: 3 }, { manifest: 'other' }, { project: 'Sun' }])
    assert.deepEqual(read([publisher, { ...alternate, ...bad }]), { matches: [result.matches[0]], omitted: 1 })
  for (const sources of [
    undefined,
    [],
    null,
    {},
    [null],
    [{ ...alternate, entry: '../oops' }],
    Array.from({ length: 8193 }, () => ({ ...publisher })),
  ])
    assert.throws(() => read(sources))
})

test('stale or unrelated releases do not become downloads and malformed part IDs are rejected', () => {
  const listing = parseCatalog(origin, catalog)
  const parse = (...rows) => parseExpressions(listing, { expressions: rows })
  for (const patch of [
    { manifest: 'mismatch' },
    { branch: 'x' },
    { project: 'other' },
    { sequence: 2 },
    { release: 'other' },
    { repo: 'unknown' },
    { repo: 'sun.git' },
  ])
    assert.deepEqual(parse({ ...part, sources: [{ ...publisher, ...patch }] }), { matches: [], omitted: 1 })
  for (const entry of ['../file', '%2f']) assert.throws(() => parse({ ...part, sources: [{ ...publisher, entry }] }))
  for (const language of [1, 3, undefined]) assert.throws(() => parse({ ...part, language }))
  for (const id of ['bad', 'closure1:' + '4'.repeat(64), 'closure2:' + '4'.repeat(63), 'closure2:' + 'A'.repeat(64)])
    assert.throws(() => parse({ ...part, id }))
  assert.throws(() => parse(part, part))
  assert.throws(() => parseExpressions(listing, { expressions: Array(8193) }))
})

test('read summary pages from one origin and search all returned entries together', async (t) => {
  const listing = parseCatalog(origin, catalog)
  const later = { ...part, id: 'closure2:' + '7'.repeat(64), sources: [{ ...publisher, entry: 'band/keys' }] }
  const first = origin + '/api/v1/expressions?summary=1&limit=200'
  const urls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url)
    return urls.length === 1
      ? Response.json({ expressions: [part], total: 2, nextCursor: part.id })
      : Response.json({ expressions: [later], total: 2, nextCursor: null })
  })
  const result = await readExpressions(listing, new AbortController().signal)
  assert.deepEqual(
    result.matches.map((m) => m.entry),
    ['band/keys', 'synth/prism'],
  )
  assert.deepEqual(urls, [first, first + '&cursor=' + encodeURIComponent(part.id)])
})

test('never follow a link, inconsistent cursor, or endlessly repeated page', async (t) => {
  const listing = parseCatalog(origin, catalog)
  let count = 0
  let nextCursor
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(new URL(url).origin, origin)
    count++
    return Response.json({ expressions: [part], nextCursor })
  })
  for (const invalid of [
    undefined,
    '',
    'https://another.example/x',
    part.id + '&extra=1',
    'closure1:' + '7'.repeat(64),
    'closure2:' + '7'.repeat(64),
    part.id,
  ]) {
    count = 0
    nextCursor = invalid
    await assert.rejects(readExpressions(listing, new AbortController().signal), /invalid expression list/)
    assert.equal(count, invalid === part.id ? 2 : 1)
  }
})

test('checks the last page too, including its size and the order across pages', async (t) => {
  const listing = parseCatalog(origin, catalog)
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...part, id: 'closure2:' + i.toString(16).padStart(64, '0') }))
  const read = () => readExpressions(listing, new AbortController().signal)
  const pages = [
    { expressions: rows, nextCursor: null },
    { expressions: [part], nextCursor: part.id },
    { expressions: [rows[0]], nextCursor: null },
    { expressions: [rows[1], rows[0]], nextCursor: null },
    { expressions: [], nextCursor: null },
  ]
  t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()))
  for (let i = 0; i < 3; i++) await assert.rejects(read(), /invalid expression list/)
  assert.deepEqual(await read(), { matches: [], omitted: 0 })
})

test('readReleaseTrustPreview returns undefined only when absent and fails closed on HTTP/size/network errors', async (t) => {
  const signal = new AbortController().signal
  const withPreview = parseCatalog(origin, catalog).repos[0].releases[0]
  const withoutPreview = parseCatalog(origin, {
    ...catalog,
    releases: [{ ...release, trustUrl: undefined }],
  }).repos[0].releases[0]

  assert.equal(await readReleaseTrustPreview(withoutPreview, signal), undefined)

  const responses = [
    () => Promise.resolve(new Response('{"ok":true}')),
    () => Promise.resolve(new Response(null, { status: 500 })),
    () => Promise.resolve(new Response(null, { status: 404 })),
    () => Promise.resolve(new Response(new Uint8Array(0))),
    () => Promise.resolve(new Response(new Uint8Array(2 * 1024 * 1024 + 1))),
    () => Promise.reject(new TypeError('network down')),
  ]
  t.mock.method(globalThis, 'fetch', () => responses.shift()())

  const previewFile = await readReleaseTrustPreview(withPreview, signal)
  assert.ok(previewFile)
  assert.equal(await previewFile.text(), '{"ok":true}')

  await assert.rejects(readReleaseTrustPreview(withPreview, signal), /HTTP 500/)
  await assert.rejects(readReleaseTrustPreview(withPreview, signal), /HTTP 404/)
  await assert.rejects(readReleaseTrustPreview(withPreview, signal), /empty file/)
  await assert.rejects(readReleaseTrustPreview(withPreview, signal), /2 MiB/)
  await assert.rejects(readReleaseTrustPreview(withPreview, signal), TypeError)
})
