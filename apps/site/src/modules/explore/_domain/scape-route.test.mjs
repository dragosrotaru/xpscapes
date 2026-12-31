import { strict as assert } from 'node:assert'
import test from 'node:test'
import { parseCatalog } from '../_services/catalog.ts'
import { OFFICIAL_NODES } from './official-nodes.ts'
import {
  externalNodeConsentTarget,
  findCatalogScape,
  findRepoSlugForRelease,
  isDefaultOfficialOrigin,
  repoSlug,
  resolveNodeCandidates,
  safeDecodeSlug,
  sanitizeNodeOrigin,
  scapeHref,
  slugifyLabel,
} from './scape-route.ts'

const primaryOrigin = OFFICIAL_NODES[0].origin
const secondaryOrigin = OFFICIAL_NODES[1].origin
const manifest1 = 'a'.repeat(64)
const manifest2 = 'b'.repeat(64)
const stmt1 = '1'.repeat(64)
const stmt2 = '2'.repeat(64)
const owner = 'keylog1:' + '3'.repeat(64)

function sampleCatalog(origin = primaryOrigin) {
  const repo = 'horse-dream.git'
  const r0 = {
    repo,
    project: 'Horse Dream',
    title: 'Horse Dream',
    policy: { id: 'owners', owners: [owner], threshold: 1 },
    publishedAt: '2026-12-01T12:00:00Z',
    branch: 'scape/horse-dream',
    sequence: 0,
    manifest: 'sha256:' + manifest1,
    id: 'stmt1:' + stmt1,
    commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
    packageUrl: `/api/v1/repos/${repo}/packages/${manifest1}.scape`,
    proofUrl: `${origin}/api/v1/repos/${repo}/proofs/${stmt1}.proof.json`,
  }
  const r1 = {
    ...r0,
    sequence: 1,
    manifest: 'sha256:' + manifest2,
    id: 'stmt1:' + stmt2,
    packageUrl: `/api/v1/repos/${repo}/packages/${manifest2}.scape`,
    proofUrl: `${origin}/api/v1/repos/${repo}/proofs/${stmt2}.proof.json`,
  }
  return parseCatalog(origin, {
    protocol: 'xpscapes-node@1',
    identities: 1,
    expressions: 4,
    repos: [
      {
        name: repo,
        owner,
        branch: 'scape/horse-dream',
        project: 'Horse Dream',
        releaseBranch: 'scape/horse-dream',
        policyId: 'owners',
        branches: [
          {
            branch: 'scape/horse-dream',
            project: 'Horse Dream',
            releaseBranch: 'scape/horse-dream',
            policyId: 'owners',
            isPrimary: true,
          },
        ],
        head: r1.commit.id,
        gitUrl: '/git/' + repo,
        mirrorUrl: origin + '/mirrors/' + repo,
        latestReleaseId: r1.id,
        latestManifest: r1.manifest,
        title: 'Horse Dream',
        updatedAt: r1.publishedAt,
      },
    ],
    releases: [r0, r1],
  })
}

test('repoSlug, safeDecodeSlug, and slugifyLabel normalize repo names and titles', () => {
  assert.equal(repoSlug({ name: 'horse-dream.git' }), 'horse-dream')
  assert.equal(repoSlug({ name: 'first-light' }), 'first-light')
  assert.equal(slugifyLabel('Horse Dream!'), 'horse-dream')
  assert.equal(safeDecodeSlug('horse%20dream'), 'horse dream')
  assert.equal(safeDecodeSlug('%E0%A4%A'), '%E0%A4%A')
})

test('sanitizeNodeOrigin validates origins via protocol nodeOrigin and detects official vs external nodes', () => {
  assert.deepEqual(sanitizeNodeOrigin(undefined), { status: 'default' })
  assert.deepEqual(sanitizeNodeOrigin('   '), { status: 'default' })
  assert.deepEqual(sanitizeNodeOrigin(primaryOrigin + '/'), {
    status: 'valid',
    origin: primaryOrigin,
    isOfficial: true,
  })
  assert.deepEqual(sanitizeNodeOrigin('https://FRIEND.example.org/'), {
    status: 'valid',
    origin: 'https://friend.example.org',
    isOfficial: false,
  })
  assert.deepEqual(sanitizeNodeOrigin('http://127.0.0.1:4180'), {
    status: 'valid',
    origin: 'http://127.0.0.1:4180',
    isOfficial: false,
  })
  for (const bad of [
    'javascript:alert(1)',
    'http://evil.example.org',
    'https://evil.example.org/path',
    'https://user:pass@evil.example.org',
    'https://evil.example.org?token=1',
    'not-a-url',
  ]) {
    assert.equal(sanitizeNodeOrigin(bad).status, 'invalid', bad)
  }
})

test('externalNodeConsentTarget requires 1-click consent for non-official valid origins only', () => {
  assert.equal(externalNodeConsentTarget(undefined), undefined)
  assert.equal(externalNodeConsentTarget(primaryOrigin), undefined)
  assert.equal(externalNodeConsentTarget(secondaryOrigin), undefined)
  assert.equal(externalNodeConsentTarget('javascript:alert(1)'), undefined)
  assert.equal(externalNodeConsentTarget('https://friend.example.org/'), 'https://friend.example.org')
  assert.equal(externalNodeConsentTarget('http://localhost:4180'), 'http://localhost:4180')
})

test('scapeHref omits ?node for Ulysses, strips invalid origins, and avoids double-encoding slugs', () => {
  assert.equal(isDefaultOfficialOrigin(primaryOrigin), true)
  assert.equal(isDefaultOfficialOrigin(secondaryOrigin), false)

  assert.equal(scapeHref({ slug: 'horse-dream', origin: primaryOrigin }), '/s/horse-dream')
  assert.equal(scapeHref({ slug: 'horse%20dream', origin: primaryOrigin }), '/s/horse%20dream')
  assert.equal(scapeHref({ slug: 'horse-dream', origin: primaryOrigin, mode: 'inspect' }), '/s/horse-dream/inspect')
  assert.equal(
    scapeHref({ slug: 'horse-dream', origin: secondaryOrigin }),
    `/s/horse-dream?node=${encodeURIComponent(secondaryOrigin)}`,
  )
  assert.equal(
    scapeHref({
      slug: 'horse-dream',
      origin: 'https://friend.example.org/',
      mode: 'inspect',
      releaseId: 'stmt1:' + stmt1,
    }),
    `/s/horse-dream/inspect?node=${encodeURIComponent('https://friend.example.org')}&release=${encodeURIComponent('stmt1:' + stmt1)}`,
  )
  // Invalid/unsafe origins are never echoed into links.
  assert.equal(scapeHref({ slug: 'horse-dream', origin: 'javascript:alert(1)' }), '/s/horse-dream')
})

test('resolveNodeCandidates defaults to official nodes in failover order and returns [] for invalid ?node', () => {
  assert.deepEqual(resolveNodeCandidates(), [primaryOrigin, secondaryOrigin])
  assert.deepEqual(resolveNodeCandidates('  https://custom.example.org/  '), ['https://custom.example.org'])
  assert.deepEqual(resolveNodeCandidates('javascript:alert(1)'), [])
})

test('findCatalogScape resolves by slug, .git name, title, or release ID and honors explicit releaseId', () => {
  const catalog = sampleCatalog()

  const latest = findCatalogScape(catalog, 'horse-dream')
  assert.equal(latest?.slug, 'horse-dream')
  assert.equal(latest?.release.id, 'stmt1:' + stmt2)
  assert.equal(latest?.isSystem, false)

  const pinned = findCatalogScape(catalog, 'horse-dream', 'stmt1:' + stmt1)
  assert.equal(pinned?.release.id, 'stmt1:' + stmt1)

  const byGitName = findCatalogScape(catalog, 'horse-dream.git')
  assert.equal(byGitName?.slug, 'horse-dream')

  const byTitle = findCatalogScape(catalog, 'Horse Dream')
  assert.equal(byTitle?.slug, 'horse-dream')

  const byReleaseId = findCatalogScape(catalog, 'stmt1:' + stmt1)
  assert.equal(byReleaseId?.release.id, 'stmt1:' + stmt1)

  assert.equal(findCatalogScape(catalog, 'nonexistent'), undefined)
  assert.ok(latest)
  assert.equal(findRepoSlugForRelease(catalog, latest.release), 'horse-dream')
})
