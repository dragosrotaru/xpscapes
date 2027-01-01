import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import {
  derivePackageId,
  encodePackageRecord,
  PKG_FORMAT,
  PKG_NAMESPACE,
  type PackageManifest,
} from '@xpscapes/protocol/pkg'
import { derivePromptId, encodePromptBody, PROMPT_NAMESPACE } from '@xpscapes/protocol/prompt'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { deriveVenueIdFromGenesis, VENUE_NAMESPACE } from './modules/venues/_domain/venue.ts'

vi.setConfig({ testTimeout: 20_000 })

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

function makeManifest(overrides: Partial<PackageManifest> = {}): PackageManifest {
  return {
    format: PKG_FORMAT,
    name: 'acid-bassline',
    kind: 'expression',
    version: '1.0.0',
    title: 'Acid Bassline',
    description: 'Resonant 303-style Pal Lisp voice patch.',
    runtime: 'pal',
    license: 'MIT',
    attribution: {
      author: 'Studio A',
    },
    tags: ['acid', 'bass'],
    references: [
      {
        kind: 'docs',
        title: 'Filter Design Notes',
        url: 'https://example.org/acid-filter',
      },
    ],
    ...overrides,
  }
}

describe('Wave 2A Multi-Artifact Packages, Signed Venue Prompts, and Multi-Artifact Venues', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-pkg-prompt-'))
  const cleanup: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanup.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('verifies, stores, filters, paginates, enforces immutability, and persists packages and venue prompts across restart', async () => {
    const dataDir = join(workDir, 'eco-node')
    const node = await startNode({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    cleanup.push(node)

    // /api/v1/info and /api/v1/health advertise packages & prompts capabilities
    for (const ep of ['/api/v1/health', '/api/v1/info']) {
      const infoRes = await fetch(`${node.url}${ep}`)
      expect(infoRes.status).toBe(200)
      const info = (await infoRes.json()) as {
        packages: boolean
        prompts: boolean
        capabilities: string[]
      }
      expect(info.packages).toBe(true)
      expect(info.prompts).toBe(true)
      expect(info.capabilities).toEqual(expect.arrayContaining(['packages', 'prompts', 'curated-venues']))
    }

    const authorSk = testKey('sk-ed25519')
    const authorLog = [await inception([authorSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const va = await verifyLog(authorLog)
    if (va.status !== 'valid') throw new Error(va.reason)

    const hijackSk = testKey('sk-ed25519')
    const hijackLog = [await inception([hijackSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const vh = await verifyLog(hijackLog)
    if (vh.status !== 'valid') throw new Error(vh.reason)

    for (const log of [authorLog, hijackLog]) {
      const reg = await fetch(`${node.url}/api/v1/identities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: toWire(log) }),
      })
      expect(reg.status).toBe(201)
    }

    const now = Date.now()
    const tree0 = 'tree1:' + 'a'.repeat(64)
    const tree1 = 'tree1:' + 'b'.repeat(64)

    // --- PACKAGES ---
    // Strict verify-before-parse: unparseable garbage with bad signature returns 403, not 400!
    const garbagePkg = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(new Uint8Array([0xff, 0x00, 0xfe])),
        signer: {
          key: authorSk.publicKey,
          keylog: va.state.head,
          signature: '-----BEGIN SSH SIGNATURE-----\nbad\n-----END SSH SIGNATURE-----',
        },
      }),
    })
    expect(garbagePkg.status).toBe(403)

    // Valid seq=0 genesis package -> 201 with canonical { id: stmt1:, package: pkg1:, record, statement, savedAt, historyCount }
    const seq0Bytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: null,
      sequence: 0,
      previous: null,
      author: va.state.person,
      manifest: makeManifest({ attribution: { author: 'Studio A', person: va.state.person } }),
      tree: tree0,
      issued: new Date(now).toISOString(),
    })
    const pkgId = await derivePackageId(seq0Bytes)
    const seq0StmtId = await recordId('stmt1', seq0Bytes)
    const seq0Sig = authorSk.sign(seq0Bytes, PKG_NAMESPACE)

    // Tampered signature over valid bytes -> 403
    const tamperedBytes = new Uint8Array(seq0Bytes)
    tamperedBytes[tamperedBytes.length - 1] = (tamperedBytes.at(-1) ?? 0) ^ 0xff
    const tamperedRes = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(tamperedBytes),
        signer: { key: authorSk.publicKey, keylog: va.state.head, signature: seq0Sig },
      }),
    })
    expect(tamperedRes.status).toBe(403)

    const pub0 = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(seq0Bytes),
        signer: { key: authorSk.publicKey, keylog: va.state.head, signature: seq0Sig },
      }),
    })
    expect(pub0.status).toBe(201)
    const view0 = (await pub0.json()) as {
      id: string
      package: string
      historyCount: number
      record: { package: string; sequence: number; manifest: { version: string } }
    }
    expect(view0.id).toBe(seq0StmtId)
    expect(view0.package).toBe(pkgId)
    expect(view0.record.package).toBe(pkgId)
    expect(view0.record.sequence).toBe(0)
    expect(view0.historyCount).toBe(1)

    // Wrong author hijack on seq=1 -> 403
    const hijackBytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: 1,
      previous: view0.id,
      author: vh.state.person,
      manifest: makeManifest({ version: '1.0.1', attribution: { author: 'Hijacker', person: vh.state.person } }),
      tree: tree1,
      issued: new Date(now + 1000).toISOString(),
    })
    const hijackRes = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(hijackBytes),
        signer: {
          key: hijackSk.publicKey,
          keylog: vh.state.head,
          signature: hijackSk.sign(hijackBytes, PKG_NAMESPACE),
        },
      }),
    })
    expect(hijackRes.status).toBe(403)

    // P1-2: Mutating manifest.name or manifest.kind on seq=1 -> 409!
    const renameBytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: 1,
      previous: view0.id,
      author: va.state.person,
      manifest: makeManifest({
        name: 'renamed-slug',
        version: '1.0.1',
        attribution: { author: 'Studio A', person: va.state.person },
      }),
      tree: tree1,
      issued: new Date(now + 1500).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/packages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(renameBytes),
            signer: {
              key: authorSk.publicKey,
              keylog: va.state.head,
              signature: authorSk.sign(renameBytes, PKG_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(409)

    const rekindBytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: 1,
      previous: view0.id,
      author: va.state.person,
      manifest: makeManifest({
        kind: 'plugin',
        version: '1.0.1',
        attribution: { author: 'Studio A', person: va.state.person },
      }),
      tree: tree1,
      issued: new Date(now + 1600).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/packages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(rekindBytes),
            signer: {
              key: authorSk.publicKey,
              keylog: va.state.head,
              signature: authorSk.sign(rekindBytes, PKG_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(409)

    // Sequence gap (seq=2 when tip is 0) -> 409
    const gapBytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: 2,
      previous: view0.id,
      author: va.state.person,
      manifest: makeManifest({ version: '1.2.0', attribution: { author: 'Studio A', person: va.state.person } }),
      tree: tree1,
      issued: new Date(now + 2000).toISOString(),
    })
    const gapRes = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(gapBytes),
        signer: {
          key: authorSk.publicKey,
          keylog: va.state.head,
          signature: authorSk.sign(gapBytes, PKG_NAMESPACE),
        },
      }),
    })
    expect(gapRes.status).toBe(409)

    // Valid seq=1 -> 201
    const seq1Bytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: 1,
      previous: view0.id,
      author: va.state.person,
      manifest: makeManifest({ version: '1.1.0', attribution: { author: 'Studio A', person: va.state.person } }),
      tree: tree1,
      issued: new Date(now + 3000).toISOString(),
    })
    const pub1 = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(seq1Bytes),
        signer: {
          key: authorSk.publicKey,
          keylog: va.state.head,
          signature: authorSk.sign(seq1Bytes, PKG_NAMESPACE),
        },
      }),
    })
    expect(pub1.status).toBe(201)
    const view1 = (await pub1.json()) as {
      id: string
      package: string
      historyCount: number
      record: { manifest: { version: string } }
    }
    expect(view1.package).toBe(pkgId)
    expect(view1.historyCount).toBe(2)
    expect(view1.record.manifest.version).toBe('1.1.0')

    // Second package of kind='skill' for filtering & cursor pagination tests
    const skillBytes = encodePackageRecord({
      v: 1,
      kind: 'package',
      package: null,
      sequence: 0,
      previous: null,
      author: vh.state.person,
      manifest: makeManifest({
        name: 'eurorack-clock-skill',
        kind: 'skill',
        runtime: 'markdown',
        title: 'Eurorack Clock Sync Guide',
        description: 'Hardware clock calibration guide for modular rigs.',
        license: 'CC-BY-4.0',
        tags: ['modular', 'clock'],
        attribution: { author: 'Rig Lab', person: vh.state.person },
      }),
      tree: 'tree1:' + 'c'.repeat(64),
      issued: new Date(now + 4000).toISOString(),
    })
    const skillPkgId = await derivePackageId(skillBytes)
    const pubSkill = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(skillBytes),
        signer: {
          key: hijackSk.publicKey,
          keylog: vh.state.head,
          signature: hijackSk.sign(skillBytes, PKG_NAMESPACE),
        },
      }),
    })
    expect(pubSkill.status).toBe(201)

    // GET single, invalid ID (400), missing ID (404), canonical history shape [{ id, statement }]
    expect((await fetch(`${node.url}/api/v1/packages/not-a-pkg`)).status).toBe(400)
    expect((await fetch(`${node.url}/api/v1/packages/pkg1:${'f'.repeat(64)}`)).status).toBe(404)
    const singleRes = await fetch(`${node.url}/api/v1/packages/${encodeURIComponent(pkgId)}`)
    expect(singleRes.status).toBe(200)
    expect(await singleRes.json()).toMatchObject({
      id: view1.id,
      package: pkgId,
      historyCount: 2,
      record: { package: pkgId, sequence: 1, manifest: { version: '1.1.0' } },
    })

    const hist0 = (await (
      await fetch(`${node.url}/api/v1/packages/${encodeURIComponent(pkgId)}/history?cursor=0&limit=1`)
    ).json()) as {
      package: string
      tip: string
      historyCount: number
      nextCursor: number | null
      history: Array<Record<string, unknown>>
    }
    expect(hist0.package).toBe(pkgId)
    expect(hist0.tip).toBe(view1.id)
    expect(hist0.historyCount).toBe(2)
    expect(hist0.nextCursor).toBe(1)
    expect(hist0.history).toHaveLength(1)
    expect(Object.keys(hist0.history[0]!).toSorted()).toEqual(['id', 'statement'])
    expect(hist0.history[0]!.id).toBe(view0.id)

    const hist1 = (await (
      await fetch(`${node.url}/api/v1/packages/${encodeURIComponent(pkgId)}/history?cursor=1&limit=1`)
    ).json()) as { nextCursor: number | null; history: Array<{ id: string }> }
    expect(hist1.nextCursor).toBeNull()
    expect(hist1.history[0]!.id).toBe(view1.id)

    // GET list filtering by kind, tag, author, q, limit, and cursor pagination
    const allPkgs = (await (await fetch(`${node.url}/api/v1/packages`)).json()) as {
      packages: { package: string }[]
      total: number
      nextCursor: string | null
    }
    expect(allPkgs.total).toBe(2)
    expect(allPkgs.packages).toHaveLength(2)
    expect(allPkgs.nextCursor).toBeNull()

    const page1 = (await (await fetch(`${node.url}/api/v1/packages?limit=1`)).json()) as {
      packages: { package: string }[]
      total: number
      nextCursor: string | null
    }
    expect(page1.total).toBe(2)
    expect(page1.packages).toHaveLength(1)
    expect(page1.nextCursor).toBe(page1.packages[0]!.package)

    const page2 = (await (
      await fetch(`${node.url}/api/v1/packages?limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`)
    ).json()) as { packages: { package: string }[]; total: number; nextCursor: string | null }
    expect(page2.packages).toHaveLength(1)
    expect(page2.packages[0]!.package).not.toBe(page1.packages[0]!.package)
    expect(page2.nextCursor).toBeNull()

    const byKind = (await (await fetch(`${node.url}/api/v1/packages?kind=skill`)).json()) as {
      packages: { package: string }[]
      total: number
    }
    expect(byKind.total).toBe(1)
    expect(byKind.packages[0]!.package).toBe(skillPkgId)

    const byTag = (await (await fetch(`${node.url}/api/v1/packages?tag=acid`)).json()) as {
      packages: { package: string }[]
      total: number
    }
    expect(byTag.total).toBe(1)
    expect(byTag.packages[0]!.package).toBe(pkgId)

    const byQ = (await (await fetch(`${node.url}/api/v1/packages?q=eurorack`)).json()) as {
      packages: { package: string }[]
      total: number
    }
    expect(byQ.total).toBe(1)
    expect(byQ.packages[0]!.package).toBe(skillPkgId)

    const byAuthor = (await (
      await fetch(`${node.url}/api/v1/packages?author=${encodeURIComponent(va.state.person)}`)
    ).json()) as { total: number }
    expect(byAuthor.total).toBe(1)

    // Tight 256 KiB body cap enforced on POST /api/v1/packages
    const tooBig = await fetch(`${node.url}/api/v1/packages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(260 * 1024) }),
    })
    expect(tooBig.status).toBe(413)

    // --- PROMPTS ---
    // Verify-before-parse: bad sig over garbage -> 403
    const badPromptSig = await fetch(`${node.url}/api/v1/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(new Uint8Array([0xff, 0xaa])),
        signer: {
          key: authorSk.publicKey,
          keylog: va.state.head,
          signature: '-----BEGIN SSH SIGNATURE-----\nbad\n-----END SSH SIGNATURE-----',
        },
      }),
    })
    expect(badPromptSig.status).toBe(403)

    // STRICT PRIVACY GATE: private -> 400, circle -> 400
    for (const forbidden of ['private', 'circle'] as const) {
      const bytes = encodePromptBody({
        v: 1,
        kind: 'prompt',
        author: va.state.person,
        title: `Secret ${forbidden}`,
        text: 'Never leave the Vault unencrypted.',
        visibility: forbidden,
        issued: new Date(now).toISOString(),
      })
      const res = await fetch(`${node.url}/api/v1/prompts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recordBytesBase64: encodeBase64(bytes),
          signer: {
            key: authorSk.publicKey,
            keylog: va.state.head,
            signature: authorSk.sign(bytes, PROMPT_NAMESPACE),
          },
        }),
      })
      expect(res.status, `visibility=${forbidden}`).toBe(400)
    }

    // Valid venue prompt -> 201 on create, 200 on idempotent duplicate POST!
    const promptBytes = encodePromptBody({
      v: 1,
      kind: 'prompt',
      author: va.state.person,
      title: 'Ambient Tape Loop',
      text: 'Build a warm 4-track tape loop with slow pitch drift and soft lowpass filtering.',
      tags: ['ambient', 'tape'],
      skills: [skillPkgId],
      packages: [pkgId],
      visibility: 'venue',
      issued: new Date(now).toISOString(),
    })
    const expectedPromptId = await derivePromptId(promptBytes)
    const expectedPromptStmtId = await recordId('stmt1', promptBytes)
    const promptPayload = {
      recordBytesBase64: encodeBase64(promptBytes),
      signer: {
        key: authorSk.publicKey,
        keylog: va.state.head,
        signature: authorSk.sign(promptBytes, PROMPT_NAMESPACE),
      },
    }
    const promptPub = await fetch(`${node.url}/api/v1/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(promptPayload),
    })
    expect(promptPub.status).toBe(201)
    const storedPrompt = (await promptPub.json()) as {
      id: string
      prompt: string
      record: { visibility: string; title: string }
    }
    expect(storedPrompt.id).toBe(expectedPromptStmtId)
    expect(storedPrompt.prompt).toBe(expectedPromptId)
    expect(storedPrompt.record.visibility).toBe('venue')

    // Idempotent duplicate POST -> 200
    const promptDup = await fetch(`${node.url}/api/v1/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(promptPayload),
    })
    expect(promptDup.status).toBe(200)

    // GET single & filtered prompts
    expect((await fetch(`${node.url}/api/v1/prompts/not-a-prompt`)).status).toBe(400)
    expect((await fetch(`${node.url}/api/v1/prompts/prompt1:${'0'.repeat(64)}`)).status).toBe(404)
    expect((await fetch(`${node.url}/api/v1/prompts/${encodeURIComponent(expectedPromptId)}`)).status).toBe(200)

    const promptList = (await (
      await fetch(`${node.url}/api/v1/prompts?tag=tape&q=pitch&author=${encodeURIComponent(va.state.person)}`)
    ).json()) as { prompts: { id: string; prompt: string }[]; total: number; nextCursor: string | null }
    expect(promptList.total).toBe(1)
    expect(promptList.nextCursor).toBeNull()
    expect(promptList.prompts[0]!.id).toBe(expectedPromptStmtId)
    expect(promptList.prompts[0]!.prompt).toBe(expectedPromptId)

    // --- MULTI-ARTIFACT VENUE ---
    const venueBytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: va.state.person,
      title: 'Community Craft Channel',
      description: 'Playable Scapes and reusable skills curated together.',
      maxPerAuthor: 2,
      items: [
        // Legacy Scape-only venue item (no kind/slug/version/license/tags)
        {
          release: 'stmt1:' + '1'.repeat(64),
          project: 'project1:first-light',
          branch: 'branch1:main',
          manifest: 'sha256:' + '1'.repeat(64),
          author: va.state.person,
          title: 'First Light',
        },
        // Multi-artifact skill item
        {
          release: 'stmt1:' + '2'.repeat(64),
          project: 'project1:eurorack-clock',
          branch: 'branch1:main',
          manifest: 'sha256:' + '2'.repeat(64),
          author: vh.state.person,
          title: 'Eurorack Clock Sync Guide',
          kind: 'skill',
          slug: 'eurorack-clock-skill',
          version: '1.0.0',
          license: 'CC-BY-4.0',
          tags: ['modular', 'clock'],
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 14 * 86_400_000).toISOString(),
    })
    const venueId = deriveVenueIdFromGenesis(venueBytes)
    const venuePub = await fetch(`${node.url}/api/v1/venues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(venueBytes),
        signer: {
          key: authorSk.publicKey,
          keylog: va.state.head,
          signature: authorSk.sign(venueBytes, VENUE_NAMESPACE),
        },
      }),
    })
    expect(venuePub.status).toBe(201)
    const venueDetail = (await (await fetch(`${node.url}/api/v1/venues/${encodeURIComponent(venueId)}`)).json()) as {
      record: { items: { kind?: string; slug?: string; version?: string; license?: string; tags?: string[] }[] }
    }
    expect(venueDetail.record.items).toHaveLength(2)
    expect(venueDetail.record.items[0]!.kind).toBeUndefined()
    expect(venueDetail.record.items[1]).toMatchObject({
      kind: 'skill',
      slug: 'eurorack-clock-skill',
      version: '1.0.0',
      license: 'CC-BY-4.0',
      tags: ['modular', 'clock'],
    })

    // Metrics counts include packages and prompts
    const metrics = (await (await fetch(`${node.url}/api/v1/metrics`)).json()) as {
      counts: { packages: number; prompts: number; venues: number }
    }
    expect(metrics.counts.packages).toBe(2)
    expect(metrics.counts.prompts).toBe(1)
    expect(metrics.counts.venues).toBe(1)

    // --- PERSISTENCE & SYMLINK-SAFE RELOAD ACROSS RESTART ---
    await node.stop()

    // Plant a symlink file inside dataDir/packages to ensure reload skips it safely
    const decoy = join(workDir, 'decoy.json')
    writeFileSync(decoy, '{"forged":true}')
    symlinkSync(decoy, join(dataDir, 'packages', 'e'.repeat(64) + '.json'))

    const restarted = await startNode({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    cleanup.push(restarted)

    const reloadedPkg = await fetch(`${restarted.url}/api/v1/packages/${encodeURIComponent(pkgId)}`)
    expect(reloadedPkg.status).toBe(200)
    expect(await reloadedPkg.json()).toMatchObject({
      id: view1.id,
      package: pkgId,
      historyCount: 2,
      record: { manifest: { version: '1.1.0' } },
    })

    const reloadedList = (await (await fetch(`${restarted.url}/api/v1/packages`)).json()) as { total: number }
    expect(reloadedList.total).toBe(2) // decoy symlink was ignored!

    const reloadedPrompt = await fetch(`${restarted.url}/api/v1/prompts/${encodeURIComponent(expectedPromptId)}`)
    expect(reloadedPrompt.status).toBe(200)
    expect(await reloadedPrompt.json()).toMatchObject({
      id: expectedPromptStmtId,
      prompt: expectedPromptId,
      record: { title: 'Ambient Tape Loop', visibility: 'venue' },
    })
  })
})
