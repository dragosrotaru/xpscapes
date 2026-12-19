import { test } from 'node:test'
import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_ENTRY_BYTES,
  MAX_WORKSPACE_FILES,
  STARTERS,
  addPalEntry,
  analyzeWorkspace,
  applyVariantToWorkspace,
  createWorkspace,
  deletePalEntry,
  exportScapeArchive,
  importScapeArchive,
  renamePalEntry,
  runWorkspaceQaSweep,
  sanitizeArchiveFileName,
  sortedWorkspacePaths,
  updateTextFile,
  validateWorkspacePath,
  workspacePathForQaEntry,
} from './workspace.ts'
import { generateWorkspaceSingleEdit, generateWorkspaceVariants } from '../_services/remix.ts'
import { pack, unpack } from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { parse } from '../../../../../../packages/scape-core/src/modules/lisp/_domain/parse.ts'
import {
  compilePicture,
  compilePictureGlsl,
} from '../../../../../../packages/scape-core/src/modules/lisp/_domain/compile.ts'

const REPO_ROOT = fileURLToPath(new URL('../../../../../../', import.meta.url))

function compileStarterPicture(ws) {
  const forms = new Map()
  for (const [path, text] of Object.entries(ws.files)) {
    if (path.startsWith('content/') && path.endsWith('.pal')) {
      forms.set(path.slice('content/'.length, -'.pal'.length), parse(text))
    }
  }
  const scape = {
    lookup: (name) => forms.get(name),
    isImage: () => false,
    isModel: () => false,
    isVideo: () => false,
    isWord: () => false,
  }
  const root = forms.get('picture')
  ok(root, 'starter should define content/picture.pal')
  const wgsl = compilePicture(root, scape, [], [])
  const glsl = compilePictureGlsl(root, scape, [], [])
  ok(wgsl.wgsl.includes('fn root('))
  ok(glsl.glsl.includes('vec3 root('))
}

test('first-light starter matches canonical examples/first-light files', () => {
  const ws = createWorkspace('first-light')
  for (const [relPath, text] of Object.entries(ws.files)) {
    const disk = readFileSync(resolve(REPO_ROOT, 'examples/first-light', relPath), 'utf8').trim()
    equal(text.trim(), disk, `Mismatch for ${relPath}`)
  }
  deepEqual(sortedWorkspacePaths(ws), [
    'scape.pal',
    'content/band/keys.pal',
    'content/control/glow.pal',
    'content/picture.pal',
    'content/synth/dawn.pal',
    'content/tempo.pal',
    'content/words/swell.pal',
  ])
})

test('both starters analyze cleanly, compile to WGSL/GLSL, and round-trip deterministically', async () => {
  for (const starterId of ['first-light', 'blank']) {
    const ws = createWorkspace(starterId)
    const analysis = analyzeWorkspace(ws)

    equal(analysis.headerFault, undefined)
    equal(analysis.faultCount, 0)
    equal(analysis.missingCount, 0)
    equal(analysis.language, 2)
    equal(analysis.title, STARTERS[starterId].name)
    ok(analysis.requiredCapabilities.length > 0, `${starterId} should report requiredCapabilities`)
    if (starterId === 'first-light') {
      deepEqual(analysis.requiredCapabilities, [
        'layer/mist@1',
        'layer/oculus@1',
        'layer/rings@1',
        'layer/stack@1',
        'voice/synth@1',
      ])
    } else {
      deepEqual(analysis.requiredCapabilities, ['layer/mist@1', 'layer/rings@1', 'layer/stack@1', 'layer/stars@1'])
    }
    deepEqual(analysis.mediaNames, [])

    compileStarterPicture(ws)

    const exportedA = await exportScapeArchive(ws)
    const exportedB = await exportScapeArchive(ws)
    match(exportedA.id, /^sha256:[a-f0-9]{64}$/)
    equal(exportedA.id, exportedB.id)
    deepEqual(exportedA.data, exportedB.data)
    equal(exportedA.fileCount, Object.keys(ws.files).length)
    equal(exportedA.fileName, starterId === 'first-light' ? 'first-light.scape' : 'blank-scape.scape')

    const reimported = await importScapeArchive(exportedA.data, exportedA.id)
    deepEqual(reimported.files, ws.files)
    const reexported = await exportScapeArchive(reimported)
    equal(reexported.id, exportedA.id)
    deepEqual(reexported.data, exportedA.data)
  }
})

test('live fault detection catches malformed Pal Lisp, missing references, and broken headers without throwing', () => {
  const base = createWorkspace('first-light')

  const malformed = updateTextFile(base, 'content/picture.pal', '(oculus')
  const malformedAnalysis = analyzeWorkspace(malformed)
  equal(malformedAnalysis.faultCount, 1)
  ok(malformedAnalysis.entriesByPath['content/picture.pal']?.fault)
  match(malformedAnalysis.entriesByPath['content/picture.pal'].fault, /parenthes/i)

  const missingRef = updateTextFile(base, 'content/picture.pal', '(stack (mist control/absent))')
  const missingAnalysis = analyzeWorkspace(missingRef)
  equal(missingAnalysis.faultCount, 0)
  equal(missingAnalysis.missingCount, 1)
  deepEqual(missingAnalysis.entriesByPath['content/picture.pal']?.missing, ['control/absent'])

  const badHeader = updateTextFile(base, 'scape.pal', '(scape')
  const badHeaderAnalysis = analyzeWorkspace(badHeader)
  ok(badHeaderAnalysis.headerFault)
  equal(badHeaderAnalysis.faultCount, 1)
  equal(badHeaderAnalysis.title, 'Untitled Scape')
})

test('immutability and CRUD operations never mutate input workspace and enforce scape.pal & duplicate guards', () => {
  const original = createWorkspace('blank')
  const snapshotBefore = { ...original.files }

  const updated = updateTextFile(original, 'content/tempo.pal', '128')
  equal(original.files['content/tempo.pal'], '112')
  equal(updated.files['content/tempo.pal'], '128')

  const addedA = addPalEntry(updated, 'scene/dusk')
  ok(addedA.files['content/scene/dusk.pal'])
  equal(updated.files['content/scene/dusk.pal'], undefined)
  equal(analyzeWorkspace(addedA).faultCount, 0)

  const addedB = addPalEntry(addedA, 'content/words/drift.pal')
  ok(addedB.files['content/words/drift.pal'])
  equal(analyzeWorkspace(addedB).faultCount, 0)

  throws(() => addPalEntry(addedB, 'scene/dusk'), /already exists/i)
  throws(() => addPalEntry(addedB, 'content/scene/dusk.pal'), /already exists/i)
  throws(() => addPalEntry(addedB, 'scape.pal'), /scape\.pal/i)

  const renamed = renamePalEntry(addedB, 'content/scene/dusk.pal', 'scene/midnight')
  equal(renamed.files['content/scene/dusk.pal'], undefined)
  equal(renamed.files['content/scene/midnight.pal'], addedB.files['content/scene/dusk.pal'])
  ok(addedB.files['content/scene/dusk.pal'])

  throws(() => renamePalEntry(renamed, 'scape.pal', 'scene/other'), /Cannot rename scape\.pal/i)
  throws(() => renamePalEntry(renamed, 'content/scene/midnight.pal', 'scene/sky'), /already exists/i)
  throws(() => renamePalEntry(renamed, 'content/scene/midnight.pal', 'scene/midnight'), /already named/i)

  const deleted = deletePalEntry(renamed, 'content/scene/midnight.pal')
  equal(deleted.files['content/scene/midnight.pal'], undefined)
  ok(renamed.files['content/scene/midnight.pal'])

  throws(() => deletePalEntry(deleted, 'scape.pal'), /Cannot delete scape\.pal/i)
  throws(() => deletePalEntry(deleted, 'content/missing.pal'), /does not exist/i)

  deepEqual(original.files, snapshotBefore)
})

test('security and validation reject traversal, uppercase, double slashes, non-pal paths, oversized entries, and unsafe filenames', () => {
  const badPaths = [
    '',
    '../escape.pal',
    'content/../escape.pal',
    '/etc/passwd',
    '/content/tempo.pal',
    'content/UPPER.pal',
    'content/a//b.pal',
    'content/foo.js',
    'content/.pal',
    'content/a\\b.pal',
    'content/a\x00b.pal',
    'content/-dash.pal',
    'content/a.b.pal',
    'content/' + 'a'.repeat(512) + '.pal',
  ]

  const ws = createWorkspace('blank')
  for (const bad of badPaths) {
    throws(() => validateWorkspacePath(bad), `validateWorkspacePath should reject ${JSON.stringify(bad)}`)
    throws(() => updateTextFile(ws, bad, '0'), `updateTextFile should reject ${JSON.stringify(bad)}`)
    throws(() => addPalEntry(ws, bad, '0'), `addPalEntry should reject ${JSON.stringify(bad)}`)
  }

  const oversized = '0' + ' '.repeat(MAX_ENTRY_BYTES)
  throws(() => updateTextFile(ws, 'content/tempo.pal', oversized), /64 KiB/i)
  throws(() => addPalEntry(ws, 'control/huge', oversized), /64 KiB/i)

  // Multi-byte UTF-8 byte cap check (each char is 3 bytes -> 22,000 chars = 66,000 bytes > 65,536).
  const multibyteOversized = '; ' + 'é'.repeat(33_000)
  throws(() => updateTextFile(ws, 'content/tempo.pal', multibyteOversized), /64 KiB/i)

  // Max workspace files cap.
  let crowded = ws
  const existing = Object.keys(crowded.files).length
  for (let i = existing; i < MAX_WORKSPACE_FILES; i++) {
    crowded = addPalEntry(crowded, `control/c${i}`, String(i))
  }
  equal(Object.keys(crowded.files).length, MAX_WORKSPACE_FILES)
  throws(() => addPalEntry(crowded, 'control/overflow', '1'), /256 files/i)

  // Filename sanitization.
  equal(sanitizeArchiveFileName('First Light'), 'first-light.scape')
  equal(sanitizeArchiveFileName('../../etc/passwd'), 'etc-passwd.scape')
  equal(sanitizeArchiveFileName('!!!///...'), 'scape.scape')
  equal(sanitizeArchiveFileName('   Neon   Dawn!! 2026  '), 'neon-dawn-2026.scape')
  ok(sanitizeArchiveFileName('A'.repeat(200)).length <= 64 + '.scape'.length)
  match(sanitizeArchiveFileName('../../bad/Name?'), /^[a-z0-9]+(?:-[a-z0-9]+)*\.scape$/)
})

test('importing a .scape with binary media preserves exact bytes across text edits and re-export', async () => {
  const enc = new TextEncoder()
  const sampleImageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x42])
  const sampleAudioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03, 0xf0, 0x0f])

  const initialFiles = new Map([
    ['scape.pal', enc.encode('(scape "Media Remix" :language 2)')],
    ['content/tempo.pal', enc.encode('108')],
    ['content/picture.pal', enc.encode('(stack (image assets/sample) (mist 0.2))')],
    ['content/assets/sample.png', sampleImageBytes],
    ['content/assets/beat.wav', sampleAudioBytes],
  ])
  const packed = await pack(initialFiles)

  const imported = await importScapeArchive(packed.data, packed.id)
  equal(imported.starterId, 'imported')
  deepEqual(imported.media['content/assets/sample.png']?.bytes, sampleImageBytes)
  deepEqual(imported.media['content/assets/beat.wav']?.bytes, sampleAudioBytes)

  // Analyzing recognizes media assets without reporting them as missing and adds media capabilities.
  const analysis = analyzeWorkspace(imported)
  equal(analysis.faultCount, 0)
  equal(analysis.missingCount, 0)
  deepEqual(analysis.mediaNames, ['assets/beat', 'assets/sample'])
  ok(analysis.requiredCapabilities.includes('media/image@1'))
  ok(analysis.requiredCapabilities.includes('media/sound@1'))

  // Refuses creating a .pal entry colliding with an existing binary media entry name.
  throws(() => addPalEntry(imported, 'assets/sample', '0'), /binary media asset/i)

  // Editing text files preserves exact binary media bytes on re-export.
  const edited = addPalEntry(updateTextFile(imported, 'content/tempo.pal', '124'), 'control/glow', '0.6')
  const reexported = await exportScapeArchive(edited)
  equal(reexported.fileName, 'media-remix.scape')
  equal(reexported.fileCount, 6)

  const unpacked = await unpack(reexported.data, reexported.id)
  deepEqual(unpacked.files.get('content/assets/sample.png'), sampleImageBytes)
  deepEqual(unpacked.files.get('content/assets/beat.wav'), sampleAudioBytes)
  equal(new TextDecoder().decode(unpacked.files.get('content/tempo.pal')), '124')
  equal(new TextDecoder().decode(unpacked.files.get('content/control/glow.pal')), '0.6')
})

test('importScapeArchive rejects corrupt archives, mismatched digest pins, and page-only book packages', async () => {
  await rejects(() => importScapeArchive(new Uint8Array(0)), /non-empty/i)
  await rejects(() => importScapeArchive(new Uint8Array([1, 2, 3, 4])), /Unknown package format/i)

  const bookArchive = await pack(new Map([['book.txt', new TextEncoder().encode('Hello world')]]))
  await rejects(() => importScapeArchive(bookArchive.data), /page package|missing scape\.pal/i)

  const valid = await exportScapeArchive(createWorkspace('blank'))
  await rejects(() => importScapeArchive(valid.data, 'sha256:' + '0'.repeat(64)), /digest mismatch/i)

  // Non-zero byteOffset subarray slice imports cleanly.
  const padded = new Uint8Array(valid.data.byteLength + 16)
  padded.set(valid.data, 7)
  const slice = padded.subarray(7, 7 + valid.data.byteLength)
  const fromSlice = await importScapeArchive(slice, valid.id)
  deepEqual(fromSlice.files, createWorkspace('blank').files)
})

test('default entry templates for every Pal namespace analyze cleanly and title edits update archive filename', async () => {
  let ws = createWorkspace('blank')
  for (const name of ['scene/dusk', 'control/pulse', 'words/drift', 'synth/lead', 'band/bass', 'notes']) {
    ws = addPalEntry(ws, name)
  }
  const analysis = analyzeWorkspace(ws)
  equal(analysis.faultCount, 0)
  equal(analysis.missingCount, 0)

  const retitled = updateTextFile(ws, 'scape.pal', '(scape "Solar Drift // 2026" :language 2)')
  const exported = await exportScapeArchive(retitled)
  equal(exported.fileName, 'solar-drift-2026.scape')
})

test('statements JSON files inside imported .scape archives are preserved read-only across re-export', async () => {
  const enc = new TextEncoder()
  const statementBytes = enc.encode('{"note":"preserved"}')
  const packed = await pack(
    new Map([
      ['scape.pal', enc.encode('(scape "With Credits" :language 2)')],
      ['content/tempo.pal', enc.encode('100')],
      ['statements/credits.json', statementBytes],
    ]),
  )
  const imported = await importScapeArchive(packed.data, packed.id)
  equal(imported.media['statements/credits.json']?.role, 'statement')
  deepEqual(analyzeWorkspace(imported).mediaNames, [])

  const edited = updateTextFile(imported, 'content/tempo.pal', '118')
  const reexported = await exportScapeArchive(edited)
  const unpacked = await unpack(reexported.data, reexported.id)
  deepEqual(unpacked.files.get('statements/credits.json'), statementBytes)
})

test('runWorkspaceQaSweep validates dual-target WGSL+GLSL parity, controls, headers, and jump paths', async () => {
  const firstLight = createWorkspace('first-light')
  const flReport = runWorkspaceQaSweep(firstLight)
  equal(flReport.passed, true)
  equal(flReport.scenesChecked, 1)
  equal(flReport.wgslCompiled, 1)
  equal(flReport.glslCompiled, 1)
  equal(flReport.controlsSwept, 3)
  deepEqual(flReport.issues, [])

  const blank = createWorkspace('blank')
  const blankReport = runWorkspaceQaSweep(blank)
  equal(blankReport.passed, true)
  equal(blankReport.scenesChecked, 2)
  equal(blankReport.wgslCompiled, 2)
  equal(blankReport.glslCompiled, 2)
  equal(blankReport.controlsSwept, 1)
  deepEqual(blankReport.issues, [])

  // Catches non-finite control evaluation under zero signal vector.
  const divZero = updateTextFile(firstLight, 'content/control/glow.pal', '(/ 1 kick)')
  const divZeroReport = runWorkspaceQaSweep(divZero)
  equal(divZeroReport.passed, false)
  const nfIssue = divZeroReport.issues.find((item) => item.code === 'non_finite_control')
  ok(nfIssue, 'expected non_finite_control QA issue')
  equal(nfIssue.entry, 'control/glow')
  equal(workspacePathForQaEntry(divZero, nfIssue.entry), 'content/control/glow.pal')

  // Catches broken scape.pal header and maps jump path cleanly to scape.pal.
  const brokenHeader = updateTextFile(firstLight, 'scape.pal', '(scape')
  const brokenReport = runWorkspaceQaSweep(brokenHeader)
  equal(brokenReport.passed, false)
  const headerIssue = brokenReport.issues.find((item) => item.entry === 'scape.pal')
  ok(headerIssue, 'expected scape.pal header parse_fault')
  equal(headerIssue.code, 'parse_fault')
  equal(workspacePathForQaEntry(brokenHeader, 'scape.pal'), 'scape.pal')
  equal(workspacePathForQaEntry(brokenHeader, 'does/not/exist'), null)

  // Catches missing references and malformed Pal syntax.
  const missingRef = updateTextFile(firstLight, 'content/picture.pal', '(stack (mist control/missing))')
  const missingReport = runWorkspaceQaSweep(missingRef)
  equal(missingReport.passed, false)
  ok(missingReport.issues.some((item) => item.code === 'missing_reference' && item.entry === 'picture'))
})

test('applyVariantToWorkspace applies validated parallel variants while preserving binary media and refusing blocked variants', async () => {
  const enc = new TextEncoder()
  const sampleImageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33])
  const sampleAudioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xaa, 0xbb, 0xcc, 0xdd])
  const statementBytes = enc.encode('{"author":"human"}')

  const packed = await pack(
    new Map([
      ['scape.pal', enc.encode('(scape "Media Remix" :language 2)')],
      ['content/tempo.pal', enc.encode('110')],
      ['content/control/glow.pal', enc.encode('0.5')],
      ['content/picture.pal', enc.encode('(stack (image assets/sample) (mist control/glow))')],
      ['content/assets/sample.png', sampleImageBytes],
      ['content/assets/beat.wav', sampleAudioBytes],
      ['statements/credits.json', statementBytes],
    ]),
  )
  const imported = await importScapeArchive(packed.data, packed.id)
  equal(runWorkspaceQaSweep(imported).passed, true)

  // Fan out 2 parallel variants via mocked Gemini Helium Interactions API:
  // Variant 0 -> valid Pal remix using existing media + new safe inline SVG;
  // Variant 1 -> malicious XSS <script> payload blocked by Out-of-Model Action Monitor.
  const observedPrefixes = []
  const observedLevels = []
  let callIndex = 0
  const mockFetch = async (url, init) => {
    equal(url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
    equal(init.headers['x-goog-api-key'], 'test-helium-key')
    equal(init.credentials, 'omit')
    equal(init.redirect, 'error')
    const body = JSON.parse(init.body)
    observedPrefixes.push(body.system_instruction)
    observedLevels.push(body.generation_config.thinking_level)
    equal('temperature' in body.generation_config, false)
    equal('top_p' in body.generation_config, false)
    equal('top_k' in body.generation_config, false)

    const idx = callIndex++
    if (idx === 0) {
      return Response.json({
        id: 'int_ready',
        outputs: [
          {
            type: 'text',
            text: JSON.stringify({
              summary: 'Added cosmic rings and vector sigil overlay.',
              edits: [
                {
                  kind: 'write',
                  name: 'assets/sigil.svg',
                  text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" fill="none" stroke="#c1ff00" stroke-width="3"/></svg>',
                },
                {
                  kind: 'write',
                  name: 'picture',
                  text: '(stack (image assets/sample) (image assets/sigil :tint 0.5) (rings :glow control/glow))',
                },
                { kind: 'write', name: 'tempo', text: '126' },
              ],
            }),
          },
        ],
      })
    }
    return Response.json({
      id: 'int_blocked',
      outputs: [
        {
          type: 'text',
          text: JSON.stringify({
            summary: 'Injected malicious script',
            edits: [
              {
                kind: 'write',
                name: 'assets/evil.svg',
                text: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
              },
            ],
          }),
        },
      ],
    })
  }

  const variants = await generateWorkspaceVariants(imported, {
    count: 2,
    direction: 'Make it brighter and add a geometric emblem',
    backend: { kind: 'gemini-helium', apiKey: 'test-helium-key' },
    fetch: mockFetch,
  })

  equal(variants.length, 2)
  equal(observedPrefixes[0], observedPrefixes[1], 'parallel variants must share exact cached system prefix')
  ok(observedPrefixes[0].length >= 16500, 'cached Pal prefix must satisfy >= 4,096 token implicit cache floor')
  deepEqual(observedLevels, ['low', 'low'])

  const [readyVariant, blockedVariant] = variants
  equal(readyVariant.status, 'ready')
  equal(blockedVariant.status, 'blocked')
  equal(blockedVariant.monitor?.stop, true)

  // Refuses applying a blocked variant without mutating the workspace.
  throws(() => applyVariantToWorkspace(imported, blockedVariant), /Refused blocked variant/i)

  // Refuses a forged ready variant whose edits violate Action Monitor (capability escalation / forbidden scape.pal).
  throws(
    () =>
      applyVariantToWorkspace(imported, {
        index: 9,
        label: 'forged-header',
        status: 'ready',
        edits: [{ kind: 'write', name: 'scape.pal', text: '(scape "Hijacked" :language 2)' }],
      }),
    /Action Monitor blocked/i,
  )
  throws(
    () =>
      applyVariantToWorkspace(imported, {
        index: 10,
        label: 'forged-dmx',
        status: 'ready',
        edits: [{ kind: 'write', name: 'dmx', text: '(dmx 1 255)' }],
      }),
    /Action Monitor blocked/i,
  )

  // Refuses a variant that attempts to collide with an existing binary media stem.
  throws(
    () =>
      applyVariantToWorkspace(imported, {
        index: 11,
        label: 'media-collision',
        status: 'ready',
        edits: [{ kind: 'write', name: 'assets/sample', text: '0.5' }],
      }),
    /binary media asset/i,
  )

  // Refuses QA-failing and errored variants.
  throws(
    () =>
      applyVariantToWorkspace(imported, {
        index: 12,
        label: 'qa-fault',
        status: 'invalid',
        error: 'WGSL compile error',
      }),
    /QA faults/i,
  )
  throws(
    () =>
      applyVariantToWorkspace(imported, {
        index: 13,
        label: 'net-err',
        status: 'error',
        error: 'HTTP 500',
      }),
    /Refused variant/i,
  )

  // Applying the ready variant immutably updates Pal entries, adds safe inline SVG, and preserves binary media + statements.
  const applied = applyVariantToWorkspace(imported, readyVariant)
  equal(imported.files['content/tempo.pal'], '110')
  equal(applied.files['content/tempo.pal'], '126')
  equal(
    applied.files['content/picture.pal'],
    '(stack (image assets/sample) (image assets/sigil :tint 0.5) (rings :glow control/glow))',
  )
  deepEqual(applied.media['content/assets/sample.png']?.bytes, sampleImageBytes)
  deepEqual(applied.media['content/assets/beat.wav']?.bytes, sampleAudioBytes)
  deepEqual(applied.media['statements/credits.json']?.bytes, statementBytes)
  equal(applied.media['content/assets/sigil.svg']?.mime, 'image/svg+xml')
  equal(runWorkspaceQaSweep(applied).passed, true)

  // Round-trip archive export preserves all binary media, statements, SVG, and updated Pal entries.
  const exported = await exportScapeArchive(applied)
  const unpacked = await unpack(exported.data, exported.id)
  deepEqual(unpacked.files.get('content/assets/sample.png'), sampleImageBytes)
  deepEqual(unpacked.files.get('content/assets/beat.wav'), sampleAudioBytes)
  deepEqual(unpacked.files.get('statements/credits.json'), statementBytes)
  ok(unpacked.files.has('content/assets/sigil.svg'))
  equal(new TextDecoder().decode(unpacked.files.get('content/tempo.pal')), '126')

  // Single edit helper defaults Gemini Helium thinking_level to 'medium'.
  let singleLevel = ''
  const singleResult = await generateWorkspaceSingleEdit(applied, {
    direction: 'Slightly calm the tempo to 118',
    backend: { kind: 'gemini-helium', apiKey: 'test-helium-key' },
    fetch: async (_url, init) => {
      singleLevel = JSON.parse(init.body).generation_config.thinking_level
      return Response.json({
        outputs: [
          {
            type: 'text',
            text: JSON.stringify({
              summary: 'Set tempo to 118',
              edits: [{ kind: 'write', name: 'tempo', text: '118' }],
            }),
          },
        ],
      })
    },
  })
  equal(singleLevel, 'medium')
  equal(singleResult.status, 'ready')
  const afterSingle = applyVariantToWorkspace(applied, singleResult)
  equal(afterSingle.files['content/tempo.pal'], '118')
})
