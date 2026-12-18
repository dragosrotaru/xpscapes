import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRecord } from '@xpscapes/protocol/record'
import { inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })

import { startNode, type RunningNode } from '../../node/src/app.ts'
import { deriveVenueIdFromGenesis, VENUE_NAMESPACE } from '../../node/src/modules/venues/_domain/venue.ts'
import { MAX_VENUE_HISTORY } from '@xpscapes/protocol/people/venue'
import { InboxService } from './modules/inbox/_services/inbox-service.ts'
import { InboxRepo } from './modules/inbox/_repo/inbox-repo.ts'
import { ContactsRepo } from './modules/contacts/_repo/contacts-repo.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import {
  chooseVenues,
  VENUE_ATTENTION_DEFAULTS,
  verifySignedVenueChain,
  type StoredSubscribedVenue,
} from './modules/inbox/_domain/venues.ts'

const encodeB64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))

async function authedPost(app: RunningVaultApp, path: string, body: unknown) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: { Origin: app.url, 'Content-Type': 'application/json', 'X-XP-Token': app.csrfToken },
    body: JSON.stringify(body),
  })
}

describe('Wave 3C-2 Vault Curated Venue verification, 25% share cap, per-venue author dedup, and local mute', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-venues-'))
  let node: RunningNode | null = null
  let vault: RunningVaultApp | null = null

  afterAll(async () => {
    if (vault) await vault.stop().catch(() => {})
    if (node) await node.stop().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  })

  it('rejects oversized histories before examining any statement or looking up a curator', async () => {
    const home = join(workDir, 'bounds')
    const service = new InboxService({ repo: new InboxRepo(home), contacts: new ContactsRepo(home) })
    const statements = Array.from({ length: MAX_VENUE_HISTORY + 1 }, () => ({}))
    await expect(service.subscribeVenueChain({ statements })).rejects.toThrow(/128/)
    const read = vi.spyOn(service, 'subscribeVenueChain')
    const fetchList = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        venues: [{ id: 'stmt1:' + 'a'.repeat(64), venue: 'venue1:' + 'b'.repeat(64), historyCount: 129 }],
        nextCursor: null,
      }),
    )
    try {
      await expect(service.pullVenuesFromNode('https://node.example.org')).rejects.toThrow(/directory/)
      expect(read).not.toHaveBeenCalled()
      expect(fetchList).toHaveBeenCalledTimes(1)
    } finally {
      fetchList.mockRestore()
      read.mockRestore()
    }
  })

  it('enforces maxVenueShare=0.25, perVenueSlots=3, permanent contentDedup, per-venue author isolation, and local mute', () => {
    expect(VENUE_ATTENTION_DEFAULTS.totalVenueSlots).toBe(12)
    expect(VENUE_ATTENTION_DEFAULTS.perVenueSlots).toBe(3)
    expect(VENUE_ATTENTION_DEFAULTS.maxVenueShare).toBe(0.25)
    expect(VENUE_ATTENTION_DEFAULTS.authorDedupWindowMs).toBe(7 * 86_400_000)

    const now = new Date('2026-12-18T00:00:00.000Z')
    const expires = '2027-01-10T00:00:00.000Z'
    const mkVenue = (
      idx: number,
      count: number,
      sharedManifest?: string,
      targetAuthor?: string,
    ): StoredSubscribedVenue => ({
      id: `stmt1:${String(idx).repeat(64)}`,
      subscribedAt: now.toISOString(),
      muted: false,
      attenuation: 1,
      statement: {
        recordBytesBase64: '',
        signer: { key: '', keylog: '', signature: '' },
      },
      record: {
        v: 1,
        kind: 'venue',
        venue: `venue1:${String(idx).repeat(64)}`,
        sequence: 0,
        previous: null,
        curator: `keylog1:${String(idx).repeat(64)}`,
        title: `Venue ${idx}`,
        description: '',
        maxPerAuthor: 1,
        issued: now.toISOString(),
        expires,
        items: Array.from({ length: count }, (_, j) => ({
          release: `stmt1:${idx.toString(16).padStart(2, '0')}${j.toString(16).padStart(62, '0')}`,
          project: `p-${idx}-${j}`,
          branch: 'main',
          manifest:
            j === 0 && sharedManifest
              ? sharedManifest
              : `sha256:${idx.toString(16).padStart(2, '0')}${j.toString(16).padStart(62, '0')}`,
          author:
            j === 2 && targetAuthor
              ? targetAuthor
              : `keylog1:${idx.toString(16).padStart(2, '0')}${j.toString(16).padStart(62, '0')}`,
          title: `Work ${idx}-${j}`,
        })),
      },
    })

    // VEN-5: A hostile venue listing targetAuthor's older work CANNOT suppress targetAuthor's new work in an honest venue!
    const sharedMan = 'sha256:' + 'e'.repeat(64)
    const targetAuthor = 'keylog1:' + '7'.repeat(64)
    const vSybil = mkVenue(1, 20, sharedMan, targetAuthor)
    const vHonest = mkVenue(2, 6, sharedMan, targetAuthor)
    const recentAuthor = vHonest.record.items[1]!.author
    const selection = { mutedAuthors: new Set<string>(), mutedRoutes: new Set<string>() }
    expect(chooseVenues([vHonest], { ...selection, now: new Date(now.getTime() - 1) })).toEqual([])
    expect(chooseVenues([vHonest], { ...selection, now })).not.toEqual([])
    expect(chooseVenues([vHonest], { ...selection, now: new Date(expires) })).toEqual([])

    const picked = chooseVenues([vSybil, vHonest], {
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
      recentAuthors: new Map([[recentAuthor, now.getTime() - 3 * 86_400_000]]),
      now,
    })

    expect(picked.every((w) => w.ownershipConfirmed === false)).toBe(true)
    expect(picked.filter((w) => w.venueId === vSybil.record.venue).length).toBe(3)
    expect(picked.filter((w) => w.venueId === vHonest.record.venue).length).toBe(3)
    expect(picked.filter((w) => w.manifest === sharedMan).length).toBe(1)
    expect(picked.some((w) => w.author === recentAuthor)).toBe(false)
    // Honest venue's work by targetAuthor STILL appears even though Sybil venue also listed targetAuthor!
    expect(picked.some((w) => w.venueId === vHonest.record.venue && w.author === targetAuthor)).toBe(true)

    // Local mute eliminates Sybil venue immediately!
    const afterMute = chooseVenues([{ ...vSybil, muted: true }, vHonest], {
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
      now,
    })
    expect(afterMute.filter((w) => w.venueId === vSybil.record.venue).length).toBe(0)
    expect(afterMute.length).toBe(3)
  })

  it('pulls and cryptographically verifies genesis-bound curated venues from apps/node into Vault inbox and supports purely local mute', async () => {
    node = await startNode({
      dataDir: join(workDir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })
    vault = await startVaultApp({ homeDir: join(workDir, 'vault-home'), host: '127.0.0.1', port: 0, scryptN: 1024 })

    const curatorSk = testKey('sk-ed25519')
    const curatorLog = [await inception([curatorSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
    const vc = await verifyLog(curatorLog)
    if (vc.status !== 'valid') throw new Error(vc.reason)

    expect(
      (
        await fetch(`${node.url}/api/v1/identities`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ log: toWire(curatorLog) }),
        })
      ).status,
    ).toBe(201)

    // The second issue is dated one second after the first. Both are already public during this test.
    const now = Date.now() - 2000
    const bytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: vc.state.person,
      title: 'Night Signals',
      description: 'Late-night sound sculptures.',
      maxPerAuthor: 1,
      items: [
        {
          release: 'stmt1:' + 'd'.repeat(64),
          project: 'night-1',
          branch: 'main',
          manifest: 'sha256:' + '4'.repeat(64),
          author: 'keylog1:' + '9'.repeat(64),
          title: 'Starfield Pulse',
          topic: 'sound',
          note: 'Pure calm.',
          hints: [node.nodeKey],
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 20 * 86_400_000).toISOString(),
    })
    const venueId = deriveVenueIdFromGenesis(bytes)
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeB64(bytes),
            signer: {
              key: curatorSk.publicKey,
              keylog: vc.state.head,
              signature: curatorSk.sign(bytes, VENUE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    const direct = new InboxService({
      repo: new InboxRepo(join(workDir, 'direct')),
      contacts: new ContactsRepo(join(workDir, 'direct')),
    })
    const statement = {
      recordBytesBase64: encodeB64(bytes),
      signer: { key: curatorSk.publicKey, keylog: vc.state.head, signature: curatorSk.sign(bytes, VENUE_NAMESPACE) },
    }
    const disconnected = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockRejectedValueOnce(Error('Offline'))
    try {
      await expect(direct.subscribeVenue({ statement, nodeUrl: node.url })).rejects.toThrow(
        /Curator key log is required/,
      )
      await expect(direct.subscribeVenue({ statement, nodeUrl: node.url })).rejects.toThrow(/Could not read/)
    } finally {
      disconnected.mockRestore()
    }
    const pullRes = await authedPost(vault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
    expect(pullRes.status).toBe(200)
    expect(await pullRes.json()).toEqual({ verified: 1, skipped: 0, nextCursor: null })

    const inbox1 = (await (await fetch(`${vault.url}/api/inbox`)).json()) as {
      venues: Array<{ title: string; venueTitle: string; ownershipConfirmed: boolean }>
      subscribedVenues: Array<{ venue: string; muted: boolean }>
    }
    expect(inbox1.venues.length).toBe(1)
    expect(inbox1.venues[0]!.title).toBe('Starfield Pulse')
    expect(inbox1.venues[0]!.venueTitle).toBe('Night Signals')
    expect(inbox1.venues[0]!.ownershipConfirmed).toBe(false)

    // Local mute hides the venue immediately without touching apps/node!
    const muteRes = await authedPost(vault, '/api/inbox/venues/preference', { venue: venueId, muted: true })
    expect(muteRes.status).toBe(200)
    const inbox2 = (await muteRes.json()) as { venues: unknown[]; subscribedVenues: Array<{ muted: boolean }> }
    expect(inbox2.venues.length).toBe(0)
    expect(inbox2.subscribedVenues[0]!.muted).toBe(true)

    // The directory contains only a pointer. Both a new and returning Vault fetch the entire signed history.
    const prevList = (await (await fetch(`${node.url}/api/v1/venues`)).json()) as {
      venues: Array<{ id: string; historyCount: number }>
    }
    const seq0Id = prevList.venues[0]!.id
    expect(prevList.venues[0]!.historyCount).toBe(1)

    const seq1Bytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: venueId,
      sequence: 1,
      previous: seq0Id,
      curator: vc.state.person,
      title: 'Night Signals',
      description: 'Ambient night-walk scapes (issue 2).',
      maxPerAuthor: 2,
      items: [
        {
          release: 'stmt1:' + 'a'.repeat(64),
          project: 'project1:' + 'b'.repeat(64),
          branch: 'main',
          manifest: 'sha256:' + 'c'.repeat(64),
          author: 'keylog1:' + 'd'.repeat(64),
          title: 'Moonlit Drift',
          topic: 'sound',
          note: 'Issue 2 pick.',
          hints: [node.nodeKey],
        },
      ],
      issued: new Date(now + 1000).toISOString(),
      expires: new Date(now + 20 * 86_400_000).toISOString(),
    })
    expect(
      (
        await fetch(`${node.url}/api/v1/venues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recordBytesBase64: encodeB64(seq1Bytes),
            signer: {
              key: curatorSk.publicKey,
              keylog: vc.state.head,
              signature: curatorSk.sign(seq1Bytes, VENUE_NAMESPACE),
            },
          }),
        })
      ).status,
    ).toBe(201)

    const updatedList = await (await fetch(node.url + '/api/v1/venues')).json()
    expect(updatedList.venues[0].historyCount).toBe(2)
    await authedPost(vault, '/api/inbox/venues/preference', { venue: venueId, muted: false })
    const pullPath = '/api/inbox/venues/pull-node'
    expect((await authedPost(vault, pullPath, { nodeUrl: node.url, cursor: 'bad' })).status).toBe(400)
    const past = await authedPost(vault, pullPath, { nodeUrl: node.url, cursor: venueId })
    expect(await past.json()).toEqual({ verified: 0, skipped: 0, nextCursor: null })

    // Substituting an ancestor's ID must leave the saved collection unchanged even with valid signatures.
    const realFetch = globalThis.fetch
    const intercepted = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const response = await realFetch(input, options)
      if (!String(input).endsWith('/history?cursor=0&limit=16')) return response
      const page = await response.json()
      page.history[0].id = 'stmt1:' + 'f'.repeat(64)
      return Response.json(page)
    })
    try {
      const bad = await authedPost(vault, pullPath, { nodeUrl: node.url })
      expect(await bad.json()).toEqual({ verified: 0, skipped: 1, nextCursor: null })
      const unchanged = await (await fetch(vault.url + '/api/inbox')).json()
      expect(unchanged.venues[0].title).toBe('Starfield Pulse')
    } finally {
      intercepted.mockRestore()
    }

    const pullUpdate = await authedPost(vault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
    expect(pullUpdate.status).toBe(200)
    expect(await pullUpdate.json()).toEqual({ verified: 1, skipped: 0, nextCursor: null })
    const inbox3 = (await (await fetch(`${vault.url}/api/inbox`)).json()) as { venues: Array<{ title: string }> }
    expect(inbox3.venues[0]!.title).toBe('Moonlit Drift')

    // Brand-new fresh Vault verifies the full 0 -> 1 history chain from genesis!
    const freshVault = await startVaultApp({ homeDir: join(workDir, 'fresh-vault'), host: '127.0.0.1', port: 0 })
    try {
      const freshPull = await authedPost(freshVault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
      expect(freshPull.status).toBe(200)
      expect(await freshPull.json()).toEqual({ verified: 1, skipped: 0, nextCursor: null })
      const freshInbox = (await (await fetch(`${freshVault.url}/api/inbox`)).json()) as {
        venues: Array<{ title: string }>
      }
      expect(freshInbox.venues[0]!.title).toBe('Moonlit Drift')
    } finally {
      await freshVault.stop()
    }
  })

  it('resolves trusted local contacts offline, allows expired historical ancestors with an active tip, and blocks non-genesis or forked histories', async () => {
    const offlineVault = await startVaultApp({
      homeDir: join(workDir, 'offline-contact-vault'),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
    })
    try {
      const curatorSk = testKey('sk-ed25519')
      const recovery = testKey('sk-ed25519')
      const genEntry = await inception([curatorSk], [recovery], ['sk-ssh-ed25519@openssh.com'])
      const curatorLog = [genEntry]
      const vc = await verifyLog(curatorLog)
      if (vc.status !== 'valid') throw new Error(vc.reason)

      // Import curator as a trusted local contact (stored at contacts/<personHex>.json)
      const importRes = await authedPost(offlineVault, '/api/contacts', {
        displayName: 'Curator Mira',
        log: toWire(curatorLog),
      })
      expect(importRes.status).toBe(201)

      const nowMs = Date.now()
      const expiredIssued = new Date(nowMs - 55 * 86_400_000).toISOString()
      const expiredAt = new Date(nowMs - 30 * 86_400_000).toISOString()
      const activeIssued = new Date(nowMs - 60_000).toISOString()
      const activeExpires = new Date(nowMs + 20 * 86_400_000).toISOString()

      const seq0Bytes = encodeRecord({
        v: 1,
        kind: 'venue',
        venue: null,
        sequence: 0,
        previous: null,
        curator: vc.state.person,
        title: 'Long-Lived Archive',
        description: 'Genesis issue (now expired).',
        maxPerAuthor: 1,
        items: [],
        issued: expiredIssued,
        expires: expiredAt,
      })
      const venueId = deriveVenueIdFromGenesis(seq0Bytes)
      const seq0Id = await recordId('stmt1', seq0Bytes)
      const seq0Stmt = {
        recordBytesBase64: encodeB64(seq0Bytes),
        signer: {
          key: curatorSk.publicKey,
          keylog: vc.state.head,
          signature: curatorSk.sign(seq0Bytes, VENUE_NAMESPACE),
        },
      }

      const seq1Bytes = encodeRecord({
        v: 1,
        kind: 'venue',
        venue: venueId,
        sequence: 1,
        previous: seq0Id,
        curator: vc.state.person,
        title: 'Long-Lived Archive',
        description: 'Active renewal issue.',
        maxPerAuthor: 1,
        items: [
          {
            release: 'stmt1:' + '1'.repeat(64),
            project: 'archive-one',
            branch: 'main',
            manifest: 'sha256:' + '2'.repeat(64),
            author: 'keylog1:' + '3'.repeat(64),
            title: 'Still Standing',
          },
        ],
        issued: activeIssued,
        expires: activeExpires,
      })
      const seq1Stmt = {
        recordBytesBase64: encodeB64(seq1Bytes),
        signer: {
          key: curatorSk.publicKey,
          keylog: vc.state.head,
          signature: curatorSk.sign(seq1Bytes, VENUE_NAMESPACE),
        },
      }

      // 1. Non-genesis seq 1 alone WITHOUT prior subscription MUST fail with 409 (prevents forged venue1 IDs)
      const forgeRes = await authedPost(offlineVault, '/api/inbox/venues/subscribe', {
        statement: seq1Stmt,
      })
      expect(forgeRes.status).toBe(409)

      // 2. Full genesis-to-tip chain [expired seq 0 -> active seq 1] verifies OFFLINE using trusted local contact ONLY!
      const chainRes = await authedPost(offlineVault, '/api/inbox/venues/subscribe', {
        statements: [seq0Stmt, seq1Stmt],
      })
      expect(chainRes.status).toBe(201)
      const inbox = (await (await fetch(`${offlineVault.url}/api/inbox`)).json()) as {
        venues: Array<{ title: string; venueId: string }>
      }
      expect(inbox.venues).toHaveLength(1)
      expect(inbox.venues[0]!.title).toBe('Still Standing')
      expect(inbox.venues[0]!.venueId).toBe(venueId)

      // 3. Chain whose TIP is expired MUST still be refused
      await expect(
        verifySignedVenueChain([seq0Stmt], { curatorState: vc.state, now: new Date(nowMs) }),
      ).rejects.toThrow(/expired/i)

      // 4. Equivocating / forked seq 1' with same venueId MUST be rejected with 409
      const fork1Bytes = encodeRecord({
        v: 1,
        kind: 'venue',
        venue: venueId,
        sequence: 1,
        previous: seq0Id,
        curator: vc.state.person,
        title: 'Equivocated Archive',
        description: 'Conflicting issue 1.',
        maxPerAuthor: 1,
        items: [],
        issued: activeIssued,
        expires: activeExpires,
      })
      const fork1Stmt = {
        recordBytesBase64: encodeB64(fork1Bytes),
        signer: {
          key: curatorSk.publicKey,
          keylog: vc.state.head,
          signature: curatorSk.sign(fork1Bytes, VENUE_NAMESPACE),
        },
      }
      const forkRes = await authedPost(offlineVault, '/api/inbox/venues/subscribe', {
        statements: [seq0Stmt, fork1Stmt],
      })
      expect(forkRes.status).toBe(409)

      // 5. Conflicting curatorLog fork against trusted local contact MUST be rejected with 409 (L1)
      const altDeviceA = testKey('sk-ed25519')
      const altDeviceB = testKey('sk-ed25519')
      const branchA = [
        genEntry,
        await rotation(genEntry, 1, recovery, [altDeviceA], [testKey('sk-ed25519')], {
          suites: ['sk-ssh-ed25519@openssh.com'],
        }),
      ]
      const branchB = [
        genEntry,
        await rotation(genEntry, 1, recovery, [altDeviceB], [testKey('sk-ed25519')], {
          suites: ['sk-ssh-ed25519@openssh.com'],
        }),
      ]
      // Advance trusted contact to branchA
      const advRes = await authedPost(offlineVault, '/api/contacts', {
        displayName: 'Curator Mira',
        log: toWire(branchA),
      })
      expect(advRes.status).toBe(201)
      // Submitting branchB as curatorLog conflicts with trusted contact branchA -> 409
      const conflictLogRes = await authedPost(offlineVault, '/api/inbox/venues/subscribe', {
        statements: [seq0Stmt, seq1Stmt],
        curatorLog: toWire(branchB),
      })
      expect(conflictLogRes.status).toBe(409)
    } finally {
      await offlineVault.stop()
    }
  })
})
