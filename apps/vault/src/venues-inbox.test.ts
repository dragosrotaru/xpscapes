import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord } from '@xpscapes/protocol/record'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })

import { startNode, type RunningNode } from '../../node/src/app.ts'
import { deriveVenueIdFromGenesis, VENUE_NAMESPACE } from '../../node/src/modules/venues/_domain/venue.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { chooseVenues, VENUE_ATTENTION_DEFAULTS, type StoredSubscribedVenue } from './modules/inbox/_domain/venues.ts'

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

    const now = Date.now()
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

    const pullRes = await authedPost(vault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
    expect(pullRes.status).toBe(200)
    expect(await pullRes.json()).toEqual({ verified: 1, skipped: 0 })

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

    // Publish seq 1 update to the venue -> GET /api/v1/venues exposes complete genesis-to-tip history[],
    // so BOTH an updating Vault AND a brand-new fresh Vault verify seq 0 -> seq 1 cleanly!
    const prevList = (await (await fetch(`${node.url}/api/v1/venues`)).json()) as {
      venues: Array<{ id: string; history: unknown[] }>
    }
    const seq0Id = prevList.venues[0]!.id
    expect(prevList.venues[0]!.history.length).toBe(1)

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

    const updatedList = (await (await fetch(`${node.url}/api/v1/venues`)).json()) as {
      venues: Array<{ history: Array<{ record: { sequence: number } }> }>
    }
    expect(updatedList.venues[0]!.history.map((h) => h.record.sequence)).toEqual([0, 1])

    // Existing Vault advances 0 -> 1 cleanly (unmuting first to inspect)
    await authedPost(vault, '/api/inbox/venues/preference', { venue: venueId, muted: false })
    const pullUpdate = await authedPost(vault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
    expect(pullUpdate.status).toBe(200)
    expect(await pullUpdate.json()).toEqual({ verified: 1, skipped: 0 })
    const inbox3 = (await (await fetch(`${vault.url}/api/inbox`)).json()) as { venues: Array<{ title: string }> }
    expect(inbox3.venues[0]!.title).toBe('Moonlit Drift')

    // Brand-new fresh Vault verifies the full 0 -> 1 history chain from genesis!
    const freshVault = await startVaultApp({ homeDir: join(workDir, 'fresh-vault'), host: '127.0.0.1', port: 0 })
    try {
      const freshPull = await authedPost(freshVault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
      expect(freshPull.status).toBe(200)
      expect(await freshPull.json()).toEqual({ verified: 1, skipped: 0 })
      const freshInbox = (await (await fetch(`${freshVault.url}/api/inbox`)).json()) as {
        venues: Array<{ title: string }>
      }
      expect(freshInbox.venues[0]!.title).toBe('Moonlit Drift')
    } finally {
      await freshVault.stop()
    }
  })
})
