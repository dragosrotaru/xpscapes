import { strict as assert } from 'node:assert'
import test from 'node:test'
import { parseCatalog } from '../_services/catalog.ts'
import {
  formatVenueExpiry,
  isSystemRepo,
  matchVenueRelease,
  mergeVenues,
  shortCuratorId,
  summarizeVerifiedSigners,
} from './venues-view.ts'

const origin = 'https://ulysses.xpscapes.net'
const manifestA = 'a'.repeat(64)
const manifestB = 'b'.repeat(64)
const stmtA = '1'.repeat(64)
const stmtB = '2'.repeat(64)
const curator = 'keylog1:0123456789abcdef' + '0'.repeat(44) + 'cafe'
const otherOwner = 'keylog1:fedcba9876543210' + '0'.repeat(44) + 'beef'

function makeCatalog() {
  const repoA = 'first-light.git'
  const repoSys = 'software-xpscapes-cli.git'
  const releaseA = {
    repo: repoA,
    project: 'First Light',
    title: 'First Light',
    policy: { id: 'owners', owners: [curator], threshold: 1 },
    publishedAt: '2026-12-01T12:00:00Z',
    branch: 'scape/first-light',
    sequence: 1,
    manifest: 'sha256:' + manifestA,
    id: 'stmt1:' + stmtA,
    commit: { algorithm: 'sha1', id: 'c'.repeat(40) },
    packageUrl: `/api/v1/repos/${repoA}/packages/${manifestA}.scape`,
    proofUrl: `${origin}/api/v1/repos/${repoA}/proofs/${stmtA}.proof.json`,
  }
  const releaseSys = {
    repo: repoSys,
    project: 'software:xpscapes-cli',
    title: 'XP Scapes CLI',
    policy: { id: 'owners', owners: [curator], threshold: 1 },
    publishedAt: '2026-12-02T12:00:00Z',
    branch: 'main',
    sequence: 1,
    manifest: 'sha256:' + manifestB,
    id: 'stmt1:' + stmtB,
    commit: { algorithm: 'sha1', id: 'd'.repeat(40) },
    packageUrl: `/api/v1/repos/${repoSys}/packages/${manifestB}.scape`,
    proofUrl: `${origin}/api/v1/repos/${repoSys}/proofs/${stmtB}.proof.json`,
  }
  return parseCatalog(origin, {
    protocol: 'xpscapes-node@1',
    identities: 2,
    expressions: 5,
    repos: [
      {
        name: repoA,
        owner: curator,
        branch: 'scape/first-light',
        project: releaseA.project,
        releaseBranch: releaseA.branch,
        policyId: 'owners',
        branches: [
          {
            branch: 'scape/first-light',
            project: releaseA.project,
            releaseBranch: releaseA.branch,
            policyId: 'owners',
            isPrimary: true,
          },
        ],
        head: releaseA.commit.id,
        gitUrl: '/git/' + repoA,
        mirrorUrl: origin + '/mirrors/' + repoA,
        latestReleaseId: releaseA.id,
        latestManifest: releaseA.manifest,
        title: 'First Light',
        updatedAt: releaseA.publishedAt,
      },
      {
        name: repoSys,
        owner: curator,
        branch: 'main',
        project: releaseSys.project,
        releaseBranch: releaseSys.branch,
        policyId: 'owners',
        branches: [
          {
            branch: 'main',
            project: releaseSys.project,
            releaseBranch: releaseSys.branch,
            policyId: 'owners',
            isPrimary: true,
          },
        ],
        head: releaseSys.commit.id,
        gitUrl: '/git/' + repoSys,
        mirrorUrl: origin + '/mirrors/' + repoSys,
        latestReleaseId: releaseSys.id,
        latestManifest: releaseSys.manifest,
        title: 'XP Scapes CLI',
        updatedAt: releaseSys.publishedAt,
      },
    ],
    releases: [releaseA, releaseSys],
  })
}

test('shortCuratorId formats keylog1 identities compactly', () => {
  assert.equal(shortCuratorId(curator), 'keylog1:01234567…cafe')
  assert.equal(shortCuratorId('short-id'), 'short-id')
})

test('formatVenueExpiry formats UTC ISO timestamps cleanly', () => {
  assert.equal(formatVenueExpiry('2026-12-31T00:00:00.000Z'), 'Dec 31, 2026')
  assert.equal(formatVenueExpiry('not-a-date'), 'not-a-date')
})

test('isSystemRepo separates creative Scapes from registry and software packages', () => {
  const catalog = makeCatalog()
  assert.equal(isSystemRepo(catalog.repos[0]), false)
  assert.equal(isSystemRepo(catalog.repos[1]), true)
})

test('matchVenueRelease strictly requires both release ID and manifest digest to match', () => {
  const catalog = makeCatalog()
  const baseItem = {
    release: 'stmt1:' + stmtA,
    project: 'First Light',
    branch: 'scape/first-light',
    manifest: 'sha256:' + manifestA,
    author: curator,
    title: 'First Light',
    ownershipConfirmed: false,
  }

  const exact = matchVenueRelease(catalog, baseItem)
  assert.equal(exact?.release.id, 'stmt1:' + stmtA)
  assert.equal(exact?.isSystem, false)

  // Both release ID and manifest match even if display label differs.
  const sameIdAndManifest = matchVenueRelease(catalog, {
    ...baseItem,
    project: 'Different label',
  })
  assert.equal(sameIdAndManifest?.release.id, 'stmt1:' + stmtA)

  // Single-field mismatches MUST NOT match.
  const releaseOnlyMismatch = matchVenueRelease(catalog, {
    ...baseItem,
    manifest: 'sha256:' + 'f'.repeat(64),
  })
  assert.equal(releaseOnlyMismatch, undefined)

  const manifestOnlyMismatch = matchVenueRelease(catalog, {
    ...baseItem,
    release: 'stmt1:' + '9'.repeat(64),
  })
  assert.equal(manifestOnlyMismatch, undefined)

  const systemMatch = matchVenueRelease(catalog, {
    ...baseItem,
    release: 'stmt1:' + stmtB,
    manifest: 'sha256:' + manifestB,
    project: 'software:xpscapes-cli',
    branch: 'main',
  })
  assert.equal(systemMatch?.isSystem, true)
})

test('summarizeVerifiedSigners uses verified policy owners and detects mismatched repo.owner', () => {
  const matched = summarizeVerifiedSigners([{ policy: { owners: [curator] } }], curator)
  assert.deepEqual(matched, {
    verifiedOwners: [curator],
    primaryOwner: curator,
    matchesRepoOwner: true,
  })

  const mismatched = summarizeVerifiedSigners([{ policy: { owners: [otherOwner] } }], curator)
  assert.deepEqual(mismatched, {
    verifiedOwners: [otherOwner],
    primaryOwner: otherOwner,
    matchesRepoOwner: false,
  })

  const empty = summarizeVerifiedSigners(undefined, curator)
  assert.deepEqual(empty, {
    verifiedOwners: [],
    primaryOwner: undefined,
    matchesRepoOwner: false,
  })
})

test('mergeVenues appends new venues and replaces duplicates by venue ID', () => {
  const v1 = {
    id: 'venue1:' + '1'.repeat(64),
    sequence: 0,
    curator,
    title: 'Opening Night',
    description: 'First set',
    expires: '2026-12-31T00:00:00.000Z',
    items: [],
  }
  const v2 = { ...v1, id: 'venue1:' + '2'.repeat(64), title: 'Late Hours' }
  const v1Updated = { ...v1, sequence: 1, title: 'Opening Night (Updated)' }

  const merged = mergeVenues([v1], [v1Updated, v2])
  assert.deepEqual(
    merged.map((v) => v.title),
    ['Opening Night (Updated)', 'Late Hours'],
  )
})
