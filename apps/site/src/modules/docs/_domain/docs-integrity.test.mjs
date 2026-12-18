import { test } from 'node:test'
import { deepEqual, equal, ok } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ISLAND_NAMES, isIslandName } from './islands.ts'
import { collectHeadingIds, collectIslands, collectLinks, inlineToText } from './markdown.ts'
import { loadGuideChapters, loadManifesto, resolveDocsDir } from '../_repo/docs-repo.ts'

const EXPECTED_IDS = [
  'overview',
  'architecture',
  'language',
  'controls',
  'performance',
  'local',
  'git',
  'reuse',
  'extensions',
  'people',
  'releases',
  'hosting',
  'security',
  'network',
  'agents',
  'reference',
]

test('manifesto loads cleanly with valid heading, lead paragraphs, and registered islands', () => {
  const manifesto = loadManifesto()
  equal(manifesto.title, 'Manifesto')
  equal(manifesto.eyebrow, 'Manifesto')
  ok(inlineToText(manifesto.heading).includes('The slop flood is coming.'))
  ok(inlineToText(manifesto.heading).includes('Did you build your ark?'))
  ok(manifesto.blocks.some((b) => b.type === 'callout' && b.kind === 'lead'))
  deepEqual(collectIslands(manifesto.blocks), ['ManifestoCta'])
})

test('guide has all 16 chapters with unique IDs, sequential order, and matching filenames', () => {
  const chapters = loadGuideChapters()
  equal(chapters.length, 16)

  const seenIds = new Set()
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]
    equal(ch.order, i + 1, `${ch.filename} should have order ${i + 1}`)
    equal(seenIds.has(ch.id), false, `duplicate chapter id: ${ch.id}`)
    seenIds.add(ch.id)
    const expectedFilename = `${String(ch.order).padStart(2, '0')}-${ch.id}.md`
    equal(ch.filename, expectedFilename)
    ok(ch.label.length > 0, `${ch.filename} missing label`)
    ok(ch.title.length > 0, `${ch.filename} missing title`)
    ok(ch.blocks.length > 0, `${ch.filename} has no content blocks`)
  }

  deepEqual(
    chapters.map((c) => c.id),
    EXPECTED_IDS,
  )
})

test('every island directive in Markdown is registered in Islands.tsx and no islands are orphaned', () => {
  const manifesto = loadManifesto()
  const chapters = loadGuideChapters()
  const used = new Set([...collectIslands(manifesto.blocks), ...chapters.flatMap((c) => collectIslands(c.blocks))])

  for (const name of used) {
    equal(isIslandName(name), true, `unregistered island directive: ${name}`)
  }

  for (const registered of ISLAND_NAMES) {
    equal(used.has(registered), true, `orphaned registered island not used in any doc: ${registered}`)
  }

  // Verify Islands.tsx registry object explicitly defines every ISLAND_NAMES key
  const repoRoot = path.dirname(resolveDocsDir())
  const islandsSource = readFileSync(path.join(repoRoot, 'apps/site/src/modules/docs/_components/Islands.tsx'), 'utf8')
  const registryBlock = /export const islands:[\s\S]*?=\s*\{([\s\S]*?)\n\}/.exec(islandsSource)
  ok(registryBlock, 'Islands.tsx must export the islands registry object')
  for (const name of ISLAND_NAMES) {
    const keyRe = new RegExp(`\\b${name}\\b`)
    ok(keyRe.test(registryBlock[1]), `Islands.tsx registry missing key: ${name}`)
  }
})

test('every internal #anchor link across all 16 guide chapters resolves to a chapter or heading ID', () => {
  const chapters = loadGuideChapters()
  const validAnchors = new Set()

  for (const ch of chapters) {
    equal(validAnchors.has(ch.id), false, `duplicate anchor id: ${ch.id}`)
    validAnchors.add(ch.id)
    for (const headingId of collectHeadingIds(ch.blocks)) {
      equal(validAnchors.has(headingId), false, `duplicate heading anchor id: #${headingId} in ${ch.filename}`)
      validAnchors.add(headingId)
    }
  }

  const broken = []
  let internalCount = 0
  for (const ch of chapters) {
    for (const link of collectLinks(ch.blocks)) {
      if (link.href.startsWith('#')) {
        internalCount++
        const target = link.href.slice(1)
        if (!validAnchors.has(target)) {
          broken.push(`${ch.filename} -> ${link.href}`)
        }
      }
    }
  }

  ok(internalCount > 0, 'expected internal #anchor links across guide chapters')
  deepEqual(broken, [], `broken internal #anchor links: ${broken.join(', ')}`)
})

test('apps/site/vercel.json watches ../../docs so doc edits trigger Vercel rebuilds', () => {
  const repoRoot = path.dirname(resolveDocsDir())
  const vercelJson = JSON.parse(readFileSync(path.join(repoRoot, 'apps/site/vercel.json'), 'utf8'))
  ok(
    typeof vercelJson.ignoreCommand === 'string' && vercelJson.ignoreCommand.includes('../../docs'),
    'apps/site/vercel.json ignoreCommand must include ../../docs',
  )
})
