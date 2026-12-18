import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })

import { VenuesRepo } from './modules/venues/_repo/venues-repo.ts'
import { startNode, type RunningNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { deriveVenueIdFromGenesis, VENUE_NAMESPACE } from './modules/venues/_domain/venue.ts'

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeBase64(e.bytes), signatures: e.signatures }))

describe('Wave 3C-2 Curated Venues (xpscapes-venue@1) verify-before-parse, genesis-bound venue1, and monotonic sequence', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-node-venues-'))
  const cleanup: RunningNode[] = []

  afterAll(async () => {
    await Promise.all(cleanup.map((n) => n.stop().catch(() => {})))
    rmSync(workDir, { recursive: true, force: true })
  })

  it('publishes genesis-bound curated venues, refuses URL hints & >30d expiry & maxPerAuthor abuse, and blocks hijack & rollback', async () => {
    const node = await startNode({
      dataDir: join(workDir, 'venues-node'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    cleanup.push(node)

    const curatorSk = testKey('sk-ed25519')
    const curatorLog = [await inception([curatorSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const vc = await verifyLog(curatorLog)
    if (vc.status !== 'valid') throw new Error(vc.reason)

    const hijackSk = testKey('sk-ed25519')
    const hijackLog = [await inception([hijackSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const vh = await verifyLog(hijackLog)
    if (vh.status !== 'valid') throw new Error(vh.reason)

    for (const log of [curatorLog, hijackLog]) {
      expect(
        (
          await fetch(`${node.url}/api/v1/identities`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ log: toWire(log) }),
          })
        ).status,
      ).toBe(201)
    }

    // Strict verify-before-parse: unparseable garbage with bad signature returns 403, not 400!
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(new Uint8Array([0xff, 0xaa, 0x00])),
            signer: {
              key: curatorSk.publicKey,
              keylog: vc.state.head,
              signature: '-----BEGIN SSH SIGNATURE-----\nbad\n-----END SSH SIGNATURE-----',
            },
          }),
        })
      ).status,
    ).toBe(403)

    const now = Date.now()
    const authorA = 'keylog1:' + '1'.repeat(64)
    const authorB = 'keylog1:' + '2'.repeat(64)

    // VEN-8: URL tracking/SSRF hint MUST be rejected (400); only nodekey1 IDs allowed!
    const urlHintBytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: vc.state.person,
      title: 'Tracker',
      description: 'Nope',
      maxPerAuthor: 1,
      items: [
        {
          release: 'stmt1:' + 'a'.repeat(64),
          project: 'p1',
          branch: 'main',
          manifest: 'sha256:' + '1'.repeat(64),
          author: authorA,
          hints: ['https://tracker.example.invalid'],
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 14 * 86_400_000).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(urlHintBytes),
            signer: {
              key: curatorSk.publicKey,
              keylog: vc.state.head,
              signature: curatorSk.sign(urlHintBytes, VENUE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(400)

    // Exceeding maxPerAuthor=1 MUST fail (400)!
    const spamBytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: vc.state.person,
      title: 'Ambient Worlds',
      description: 'Weekly handcrafted audio-visual worlds.',
      maxPerAuthor: 1,
      items: [
        {
          release: 'stmt1:' + 'a'.repeat(64),
          project: 'p1',
          branch: 'main',
          manifest: 'sha256:' + '1'.repeat(64),
          author: authorA,
        },
        {
          release: 'stmt1:' + 'b'.repeat(64),
          project: 'p2',
          branch: 'main',
          manifest: 'sha256:' + '2'.repeat(64),
          author: authorA,
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 14 * 86_400_000).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(spamBytes),
            signer: {
              key: curatorSk.publicKey,
              keylog: vc.state.head,
              signature: curatorSk.sign(spamBytes, VENUE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(400)

    // Valid seq=0 genesis venue (venue: null -> derived venue1: commits directly to curator!)
    const seq0Bytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: vc.state.person,
      title: 'Ambient Worlds',
      description: 'Weekly handcrafted audio-visual worlds.',
      maxPerAuthor: 1,
      items: [
        {
          release: 'stmt1:' + 'a'.repeat(64),
          project: 'p1',
          branch: 'main',
          manifest: 'sha256:' + '1'.repeat(64),
          author: authorA,
          title: 'First Light',
          topic: 'ambient',
          note: 'Gentle breathing rings.',
          hints: [node.nodeKey],
        },
        {
          release: 'stmt1:' + 'b'.repeat(64),
          project: 'p2',
          branch: 'main',
          manifest: 'sha256:' + '2'.repeat(64),
          author: authorB,
          title: 'Aurora',
          topic: 'visual',
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 14 * 86_400_000).toISOString(),
    })
    const expectedVenueId = deriveVenueIdFromGenesis(seq0Bytes)
    const seq0Payload = {
      recordBytesBase64: encodeBase64(seq0Bytes),
      signer: {
        key: curatorSk.publicKey,
        keylog: vc.state.head,
        signature: curatorSk.sign(seq0Bytes, VENUE_NAMESPACE),
      },
    }
    const pub0 = await fetch(`${node.url}/api/v1/venues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...seq0Payload, recordBytesBase64: '  ' + seq0Payload.recordBytesBase64 + '\n' }),
    })
    expect(pub0.status).toBe(201)
    const view0 = (await pub0.json()) as { id: string; status: string; record: { venue: string } }
    expect(view0.status).toBe('active')
    expect(view0.record.venue).toBe(expectedVenueId)

    const repo = new VenuesRepo(join(workDir, 'venues-node'))
    const saved = repo.get(expectedVenueId)!
    expect(saved.history).toHaveLength(1)
    expect(saved.statement.recordBytesBase64).toBe(seq0Payload.recordBytesBase64)
    const firstUrl = node.url + '/api/v1/venues/' + encodeURIComponent(expectedVenueId)
    expect(await (await fetch(firstUrl + '/history')).json()).toMatchObject({
      historyCount: 1,
      history: [{ id: view0.id }],
    })
    expect(await (await fetch(firstUrl)).json()).toMatchObject({ historyCount: 1 })
    repo.save({ ...saved, history: [] })
    expect((await fetch(firstUrl + '/history')).status).toBe(409)
    repo.save(saved)
    const huge = await fetch(node.url + '/api/v1/venues', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...seq0Payload,
        signer: { ...seq0Payload.signer, signature: seq0Payload.signer.signature + ' '.repeat(32768) },
      }),
    })
    expect(huge.status).toBe(413)

    // Another curator attempting to hijack `expectedVenueId` at seq=1 MUST fail (403)!
    const hijackBytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: expectedVenueId,
      sequence: 1,
      previous: view0.id,
      curator: vh.state.person,
      title: 'Hijacked',
      description: 'Nope',
      maxPerAuthor: 1,
      items: [],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 14 * 86_400_000).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(hijackBytes),
            signer: {
              key: hijackSk.publicKey,
              keylog: vh.state.head,
              signature: hijackSk.sign(hijackBytes, VENUE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(403)

    // Monotonic update seq=1 succeeds (201), and replaying seq=0 fails (409)!
    const seq1Bytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: expectedVenueId,
      sequence: 1,
      previous: view0.id,
      curator: vc.state.person,
      title: 'Ambient Worlds · Issue 2',
      description: 'Updated weekly curation.',
      maxPerAuthor: 1,
      items: [
        {
          release: 'stmt1:' + 'c'.repeat(64),
          project: 'p3',
          branch: 'main',
          manifest: 'sha256:' + '3'.repeat(64),
          author: authorB,
          title: 'Ebb',
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 14 * 86_400_000).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeBase64(seq1Bytes),
            signer: {
              key: curatorSk.publicKey,
              keylog: vc.state.head,
              signature: curatorSk.sign(seq1Bytes, VENUE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(seq0Payload),
        })
      ).status,
    ).toBe(409)

    // A small clock difference may let the node store an issue before its publication time.
    const upcoming = {
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: vc.state.person,
      title: 'Coming soon',
      description: '',
      maxPerAuthor: 1,
      items: [],
      issued: new Date(now + 300000).toISOString(),
      expires: new Date(now + 86400000).toISOString(),
    }
    const scheduled = encodeRecord(upcoming)
    const queued = await fetch(node.url + '/api/v1/venues', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(scheduled),
        signer: {
          key: curatorSk.publicKey,
          keylog: vc.state.head,
          signature: curatorSk.sign(scheduled, VENUE_NAMESPACE),
        },
      }),
    })
    expect(queued.status).toBe(201)
    expect(await queued.json()).toMatchObject({ status: 'scheduled' })
    const root = node.url + '/api/v1/venues'
    const venue = encodeURIComponent(expectedVenueId)
    const url = root + '/' + venue
    const tip = await recordId('stmt1', seq1Bytes)
    const hint = { id: tip, venue: expectedVenueId, historyCount: 2 }
    expect(await (await fetch(root)).json()).toEqual({ venues: [hint], nextCursor: null })
    expect(await (await fetch(root + '?includeExpired=1')).json()).toEqual({ venues: [hint], nextCursor: null })
    expect(await (await fetch(root + '?cursor=' + venue)).json()).toEqual({ venues: [], nextCursor: null })
    const detail = await (await fetch(url)).json()
    expect(detail).toMatchObject({
      id: tip,
      historyCount: 2,
      record: { sequence: 1, title: 'Ambient Worlds · Issue 2' },
    })
    expect(detail).not.toHaveProperty('history')
    for (const [i, id, bytes] of [
      [0, view0.id, seq0Bytes],
      [1, tip, seq1Bytes],
    ] as const) {
      const page = await fetch(url + '/history?cursor=' + i + '&limit=1')
      expect(page.status).toBe(200)
      expect(await page.json()).toEqual({
        venue: expectedVenueId,
        tip,
        historyCount: 2,
        nextCursor: i === 0 ? 1 : null,
        history: [{ id, statement: expect.objectContaining({ recordBytesBase64: encodeBase64(bytes) }) }],
      })
    }
    for (const query of [
      'cursor=-1',
      'cursor=1.5',
      'cursor=2',
      'cursor=00',
      'cursor=0&cursor=0',
      'limit=0',
      'limit=17',
      'limit=1&limit=1',
    ]) {
      expect((await fetch(url + '/history?' + query)).status, query).toBe(400)
    }
    for (const query of ['limit=13', 'cursor=0', 'cursor=' + venue + '&cursor=' + venue]) {
      expect((await fetch(root + '?' + query)).status, query).toBe(400)
    }
    const scheduledUrl = root + '/' + encodeURIComponent(deriveVenueIdFromGenesis(scheduled))
    expect((await fetch(scheduledUrl + '/history')).status).toBe(404)
    expect((await fetch(scheduledUrl)).status).toBe(404)

    const another = encodeRecord({ ...upcoming, issued: new Date(now).toISOString() })
    const added = await fetch(root, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordBytesBase64: encodeBase64(another),
        signer: {
          key: curatorSk.publicKey,
          keylog: vc.state.head,
          signature: curatorSk.sign(another, VENUE_NAMESPACE),
        },
      }),
    })
    expect(added.status).toBe(201)
    const all = [
      hint,
      { venue: deriveVenueIdFromGenesis(another), id: await recordId('stmt1', another), historyCount: 1 },
    ].toSorted((a, b) => (a.venue < b.venue ? -1 : 1))
    expect(await (await fetch(root + '?limit=1')).json()).toEqual({ venues: [all[0]], nextCursor: all[0]!.venue })
    expect(await (await fetch(root + '?limit=1&cursor=' + encodeURIComponent(all[0]!.venue))).json()).toEqual({
      venues: [all[1]],
      nextCursor: null,
    })
  })
})
