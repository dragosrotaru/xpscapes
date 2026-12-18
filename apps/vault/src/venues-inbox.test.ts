import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord } from '@xpscapes/protocol/record'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 20_000 })

import { startNode, type RunningNode } from '../../node/src/app.ts'
import { deriveVenueId, VENUE_NAMESPACE } from '../../node/src/modules/venues/_domain/venue.ts'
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

describe('Wave 3C-2 Vault Curated Venue verification, 25% share cap, 7-day author dedup, and local mute', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-vault-venues-'))
  let node: RunningNode | null = null
  let vault: RunningVaultApp | null = null

  afterAll(async () => {
    if (vault) await vault.stop().catch(() => {})
    if (node) await node.stop().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  })

  it('enforces maxVenueShare=0.25, perVenueSlots=3, permanent contentDedup, 7-day authorDedup, and local mute in chooseVenues()', () => {
    expect(VENUE_ATTENTION_DEFAULTS.totalVenueSlots).toBe(12)
    expect(VENUE_ATTENTION_DEFAULTS.perVenueSlots).toBe(3)
    expect(VENUE_ATTENTION_DEFAULTS.maxVenueShare).toBe(0.25)
    expect(VENUE_ATTENTION_DEFAULTS.authorDedupWindowMs).toBe(7 * 86_400_000)

    const now = new Date('2026-12-18T00:00:00.000Z')
    const expires = '2027-02-01T00:00:00.000Z'
    const mkVenue = (idx: number, count: number, sharedManifest?: string): StoredSubscribedVenue => ({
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
          author: `keylog1:${idx.toString(16).padStart(2, '0')}${j.toString(16).padStart(62, '0')}`,
          title: `Work ${idx}-${j}`,
        })),
      },
    })

    // Sybil flood venue with 20 items can NEVER take more than 3 slots (25% of 12)!
    const sharedMan = 'sha256:' + 'e'.repeat(64)
    const vSybil = mkVenue(1, 20, sharedMan)
    const vHonest = mkVenue(2, 6, sharedMan) // Shares manifest with vSybil[0] -> permanent content dedup!
    const recentAuthor = vHonest.record.items[1]!.author

    const picked = chooseVenues([vSybil, vHonest], {
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
      recentAuthors: new Map([[recentAuthor, now.getTime() - 3 * 86_400_000]]), // Seen 3 days ago (< 7d window -> deduped!)
      now,
    })

    const sybilCount = picked.filter((w) => w.venueId === vSybil.record.venue).length
    const honestCount = picked.filter((w) => w.venueId === vHonest.record.venue).length
    expect(sybilCount).toBe(3)
    expect(honestCount).toBe(3)
    // Shared manifest appears AT MOST ONCE across both venues
    expect(picked.filter((w) => w.manifest === sharedMan).length).toBe(1)
    // Author seen 3 days ago is excluded by the 7-day rolling window
    expect(picked.some((w) => w.author === recentAuthor)).toBe(false)

    // After 8 days (> 7-day Pareto knee), that honest author is eligible again!
    const later = new Date(now.getTime() + 8 * 86_400_000)
    const pickedLater = chooseVenues([vHonest], {
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
      recentAuthors: new Map([[recentAuthor, now.getTime()]]),
      now: later,
    })
    expect(pickedLater.some((w) => w.author === recentAuthor)).toBe(true)

    // Local mute eliminates Sybil venue to 0.0% immediately with zero network call!
    const afterMute = chooseVenues([{ ...vSybil, muted: true }, vHonest], {
      mutedAuthors: new Set(),
      mutedRoutes: new Set(),
      now,
    })
    expect(afterMute.filter((w) => w.venueId === vSybil.record.venue).length).toBe(0)
    expect(afterMute.length).toBe(3)
  })

  it('pulls and cryptographically verifies curated venues from apps/node into Vault inbox and supports purely local mute', async () => {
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

    const venueId = await deriveVenueId(vc.state.person, 'night-signals')
    const now = Date.now()
    const bytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: venueId,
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
        },
      ],
      issued: new Date(now).toISOString(),
      expires: new Date(now + 45 * 86_400_000).toISOString(),
    })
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

    // Pull & verify from node into Vault inbox
    const pullRes = await authedPost(vault, '/api/inbox/venues/pull-node', { nodeUrl: node.url })
    expect(pullRes.status).toBe(200)
    expect(await pullRes.json()).toEqual({ verified: 1, skipped: 0 })

    const inbox1 = (await (await fetch(`${vault.url}/api/inbox`)).json()) as {
      venues: Array<{ title: string; venueTitle: string }>
      subscribedVenues: Array<{ venue: string; muted: boolean }>
    }
    expect(inbox1.venues.length).toBe(1)
    expect(inbox1.venues[0]!.title).toBe('Starfield Pulse')
    expect(inbox1.venues[0]!.venueTitle).toBe('Night Signals')

    // Local mute hides the venue immediately without touching apps/node!
    const muteRes = await authedPost(vault, '/api/inbox/venues/preference', { venue: venueId, muted: true })
    expect(muteRes.status).toBe(200)
    const inbox2 = (await muteRes.json()) as { venues: unknown[]; subscribedVenues: Array<{ muted: boolean }> }
    expect(inbox2.venues.length).toBe(0)
    expect(inbox2.subscribedVenues[0]!.muted).toBe(true)
  })
})
