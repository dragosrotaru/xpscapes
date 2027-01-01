import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  buildInstallCommand,
  buildInstallRef,
  filterLibraryPackages,
  kindLabel,
  libraryHref,
  mergeLibraryPackages,
  parseLibraryQueryParams,
  sanitizeNodePackageRecord,
  sanitizeReferenceUrl,
  venueItemsToLibraryPackages,
} from './library.ts'

const AUTHOR_KEY = 'keylog1:' + 'a'.repeat(64)
const PKG_ID = 'pkg1:' + 'b'.repeat(64)
const STMT_ID = 'stmt1:' + 'c'.repeat(64)
const TREE_ID = 'tree1:' + 'd'.repeat(64)
const MANIFEST_ID = 'sha256:' + 'e'.repeat(64)

test('kindLabel maps all six artifact kinds cleanly', () => {
  assert.equal(kindLabel('scape'), 'Scape')
  assert.equal(kindLabel('skill'), 'Skill')
  assert.equal(kindLabel('expression'), 'Expression')
  assert.equal(kindLabel('content'), 'Content')
  assert.equal(kindLabel('plugin'), 'Plugin')
  assert.equal(kindLabel('prompt'), 'Prompt')
})

test('sanitizeReferenceUrl accepts strict https:// URLs and rejects unsafe schemes, credentials, and control chars', () => {
  assert.equal(sanitizeReferenceUrl('https://docs.example.org/manual.pdf'), 'https://docs.example.org/manual.pdf')
  assert.equal(sanitizeReferenceUrl('  https://midi.org/specs  '), 'https://midi.org/specs')

  for (const bad of [
    'http://insecure.example.org',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'https://user:pass@example.org/secret',
    'https://example.org/bad path',
    'https://example.org/\u202eevil',
    'https://example.org/\nheader',
    '',
    null,
    42,
  ]) {
    assert.equal(sanitizeReferenceUrl(bad), undefined, `Expected rejection for ${String(bad)}`)
  }
})

test('sanitizeNodePackageRecord validates attribution, filters unsafe references/sources, and builds install commands', () => {
  const pkg = sanitizeNodePackageRecord({
    id: STMT_ID,
    package: PKG_ID,
    tree: TREE_ID,
    author: AUTHOR_KEY,
    manifest: {
      format: 'xpscapes-pkg@1',
      name: 'elektron-digitakt-midi',
      kind: 'skill',
      version: '1.2.0',
      title: 'Digitakt MIDI Clock & CC Skill',
      description: 'Guide for syncing XP Scapes rigs with Elektron Digitakt.',
      runtime: 'markdown',
      license: 'CC-BY-4.0',
      tags: ['midi', 'hardware'],
      capabilities: ['rig/midi@1'],
      attribution: {
        author: 'Nadia Synth',
        person: AUTHOR_KEY,
        sources: [
          {
            label: 'Digitakt User Manual',
            author: 'Elektron',
            url: 'https://www.elektron.se/support',
            license: 'external-reference',
          },
          {
            label: 'Offline Print Credit',
            author: 'Studio Press',
            url: null,
            license: 'CC0-1.0',
          },
          {
            label: 'Bad Source',
            url: 'javascript:alert(1)',
            license: 'MIT',
          },
        ],
      },
      references: [
        {
          kind: 'manual',
          title: 'Elektron Digitakt II PDF Manual',
          url: 'https://cdn.elektron.se/manual.pdf',
          publisher: 'Elektron',
        },
        {
          kind: 'docs',
          title: 'Rejected HTTP Link',
          url: 'http://unsafe.example.org/doc',
        },
        {
          kind: 'package',
          title: 'MIDI Clock Base',
          ref: PKG_ID,
        },
      ],
    },
  })

  assert.ok(pkg)
  assert.equal(pkg.name, 'elektron-digitakt-midi')
  assert.equal(pkg.kind, 'skill')
  assert.equal(pkg.version, '1.2.0')
  assert.equal(pkg.isOpenLicense, true)
  assert.equal(pkg.attribution.author, 'Nadia Synth')
  assert.equal(pkg.attribution.sources?.length, 2)
  assert.equal(pkg.attribution.sources?.[0]?.url, 'https://www.elektron.se/support')
  assert.equal(pkg.attribution.sources?.[1]?.label, 'Offline Print Credit')
  assert.equal(pkg.attribution.sources?.[1]?.url, undefined)
  assert.equal(pkg.references.length, 2)
  assert.equal(pkg.references[0]?.url, 'https://cdn.elektron.se/manual.pdf')
  assert.equal(pkg.references[1]?.ref, PKG_ID)
  assert.equal(pkg.installRef, `${AUTHOR_KEY}/elektron-digitakt-midi`)
  assert.equal(pkg.installCommand, `xpscapes pkg add ${AUTHOR_KEY}/elektron-digitakt-midi`)
})

test('venueItemsToLibraryPackages, mergeLibraryPackages, and filterLibraryPackages keep Venue provenance and enrich manifests', () => {
  const venues = [
    {
      id: 'venue1:' + '1'.repeat(64),
      sequence: 0,
      curator: AUTHOR_KEY,
      title: 'Official Launch Channel',
      description: 'Curated works and tools.',
      expires: '2027-02-01T00:00:00.000Z',
      items: [
        {
          release: 'stmt1:' + '2'.repeat(64),
          project: 'first-light',
          branch: 'main',
          manifest: MANIFEST_ID,
          author: AUTHOR_KEY,
          title: 'First Light',
          ownershipConfirmed: false,
        },
        {
          release: STMT_ID,
          project: 'acid-bassline',
          branch: 'main',
          manifest: MANIFEST_ID,
          author: AUTHOR_KEY,
          title: 'Acid Bassline Voice',
          note: 'Resonant 303-inspired Pal Lisp voice.',
          kind: 'expression',
          slug: 'acid-bassline',
          version: '1.0.0',
          license: 'CC0-1.0',
          tags: ['synth', 'acid'],
          ownershipConfirmed: false,
        },
      ],
    },
  ]

  const fromVenues = venueItemsToLibraryPackages(venues)
  assert.equal(fromVenues.length, 1)
  assert.equal(fromVenues[0]?.kind, 'expression')
  assert.equal(fromVenues[0]?.venueTitle, 'Official Launch Channel')

  const richNode = sanitizeNodePackageRecord({
    id: STMT_ID,
    package: PKG_ID,
    tree: TREE_ID,
    author: AUTHOR_KEY,
    manifest: {
      name: 'acid-bassline',
      kind: 'expression',
      version: '1.0.0',
      title: 'Acid Bassline Voice',
      description: 'Full description from package manifest.',
      runtime: 'pal',
      license: 'CC0-1.0',
      attribution: { author: 'Kai Modular', person: AUTHOR_KEY },
      references: [{ kind: 'docs', title: '303 Filter Notes', url: 'https://example.org/303' }],
    },
  })
  assert.ok(richNode)

  const merged = mergeLibraryPackages(fromVenues, [richNode])
  assert.equal(merged.length, 1)
  assert.equal(merged[0]?.venueTitle, 'Official Launch Channel')
  assert.equal(merged[0]?.attribution.author, 'Kai Modular')
  assert.equal(merged[0]?.references.length, 1)

  assert.equal(filterLibraryPackages(merged, { kind: 'expression', query: 'modular' }).length, 1)
  assert.equal(filterLibraryPackages(merged, { kind: 'skill', query: 'modular' }).length, 0)
  assert.equal(filterLibraryPackages(merged, { kind: 'all', venueId: venues[0].id }).length, 1)
})

test('parseLibraryQueryParams and libraryHref sanitize node origins and query inputs', () => {
  const parsed = parseLibraryQueryParams('?q=midi&kind=skill&node=https://friend.example.org/')
  assert.equal(parsed.query, 'midi')
  assert.equal(parsed.kind, 'skill')
  assert.deepEqual(parsed.node, { status: 'valid', origin: 'https://friend.example.org', isOfficial: false })

  const badNode = parseLibraryQueryParams('?q=x&kind=unknown&node=javascript:alert(1)')
  assert.equal(badNode.kind, 'all')
  assert.equal(badNode.node.status, 'invalid')

  assert.equal(libraryHref({ query: 'digitakt', kind: 'skill' }), '/library?q=digitakt&kind=skill')
  assert.equal(
    libraryHref({ query: 'digitakt', kind: 'skill', origin: 'javascript:alert(1)' }),
    '/library?q=digitakt&kind=skill',
  )
  assert.equal(
    buildInstallCommand(buildInstallRef({ channelAlias: 'xpscapes', name: 'digitakt' })),
    'xpscapes pkg add @xpscapes/digitakt',
  )
})
