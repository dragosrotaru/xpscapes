import { generateKeyPairSync, sign as ed25519Sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { policyId, type PolicyContent } from '@xpscapes/protocol/policy'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type OwnerPolicy } from '@xpscapes/protocol/release'
import { OFFICIAL_SEED_NODES, type OfficialSeedNode } from '@xpscapes/protocol/scope'
import {
  anchorAll,
  bootstrap as makeRootBootstrap,
  grant as makeScopeGrant,
  head as makeScopeHead,
  headScope,
  person as makeScopePerson,
  rootPolicy,
  rootRef,
  type Person,
} from '@xpscapes/protocol/scope/testing'
import { pack } from '@xpscapes/scape-core/package'
import { evidenceToJson, OFFICIAL_REGISTRY_BRANCH, OFFICIAL_REGISTRY_PROJECT } from '@xpscapes/scape-core/proof'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import { encodeB64 } from './lib/store.ts'
import { deriveNodeKeyId, NODE_CHALLENGE_DOMAIN } from './modules/nodes/_domain/registry.ts'

const utf8 = (s: string) => new TextEncoder().encode(s)
const encodeHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const scopeIso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

const tempDirs: string[] = []
const runningApps: RunningVaultApp[] = []

function makeHome(prefix = 'xps-official-nodes-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (runningApps.length) {
    await runningApps
      .pop()!
      .stop()
      .catch(() => {})
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeEd25519NodeIdentity(origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }))
  const nodeKey = deriveNodeKeyId(spki)
  const publicKeySpkiBase64 = encodeB64(spki)

  function signChallenge(nonce: string) {
    const recordBytes = encodeRecord({
      v: 1,
      kind: 'node-challenge',
      nodeKey,
      origin,
      nonce,
      issued: new Date().toISOString(),
    })
    const payload = Buffer.concat([Buffer.from(NODE_CHALLENGE_DOMAIN, 'utf8'), Buffer.from(recordBytes)])
    const signature = ed25519Sign(null, payload, privateKey)
    return {
      nodeKey,
      publicKeySpkiBase64,
      recordBytesBase64: encodeB64(recordBytes),
      signatureBase64: encodeB64(new Uint8Array(signature)),
    }
  }

  return { nodeKey, publicKeySpkiBase64, signChallenge }
}

async function makeDelegatePolicy(owner: Person): Promise<OwnerPolicy> {
  const body: PolicyContent = { owners: [owner.id], threshold: 1 }
  return { id: await policyId(body), ...body }
}

async function buildSignedOfficialFixture(seeds: readonly OfficialSeedNode[]) {
  const rootOwner = await makeScopePerson('official-sync-root-owner')
  const headSigner = await makeScopePerson('official-sync-head-signer')
  const delegate = await makeScopePerson('official-sync-delegate')
  const rootFirst = await rootPolicy([rootOwner], 1, [headSigner], 1)
  const root = rootRef(rootFirst, 'xpscapes', 'root')
  const boot = await makeRootBootstrap(rootFirst, [rootOwner, headSigner], 'xpscapes', 'root')
  const rootBootstrapHex = encodeHex(boot.bytes)
  const delegatePolicy = await makeDelegatePolicy(delegate)

  const now = new Date()
  const grant = await makeScopeGrant({
    root,
    delegate: delegatePolicy,
    previous: null,
    project: OFFICIAL_REGISTRY_PROJECT,
    branch: OFFICIAL_REGISTRY_BRANCH,
    expires: scopeIso(now.getTime() + 180 * 86_400_000),
  })
  await anchorAll(rootOwner, [grant])
  const head = await makeScopeHead({
    root,
    by: [headSigner],
    scopes: [headScope(grant)],
    expires: scopeIso(now.getTime() + 14 * 86_400_000),
  })
  const evidenceJson = evidenceToJson({
    v: 1,
    kind: 'xpscapes-scope-evidence',
    root,
    project: OFFICIAL_REGISTRY_PROJECT,
    branch: OFFICIAL_REGISTRY_BRANCH,
    records: [grant.bytes],
    heads: [head.file],
    logs: [rootOwner.snap(), headSigner.snap(), delegate.snap()],
    later: [],
  })

  const doc = {
    v: 1,
    kind: 'node-registry',
    sequence: 0,
    issued: now.toISOString(),
    expires: scopeIso(now.getTime() + 90 * 86_400_000),
    nodes: seeds.map((seed, idx) => ({
      nodeKey: seed.nodeKey,
      originHint: seed.origin,
      operator: delegate.id,
      operatorStatement: `stmt1:${String(idx + 1).repeat(64)}`,
      roles: ['seed', 'mirror'],
      region: seed.region,
      since: scopeIso(now.getTime() - 60_000),
      expires: scopeIso(now.getTime() + 90 * 86_400_000),
    })),
  }

  const pkg = await pack(
    new Map([
      ['scape.pal', utf8('(scape "XP Scapes Official Registry" :language 2)\n')],
      ['statements/nodes.json', utf8(JSON.stringify(doc))],
    ]),
  )
  const relBytes = encodeRelease({
    v: 1,
    kind: 'release',
    project: OFFICIAL_REGISTRY_PROJECT,
    branch: OFFICIAL_REGISTRY_BRANCH,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: pkg.id,
    previous: null,
    sequence: 0,
    policy: delegatePolicy.id,
    signers: [{ person: delegate.id, keylog: await delegate.head() }],
  })
  const releaseId = await recordId('stmt1', relBytes)
  const releaseHex = releaseId.slice('stmt1:'.length)
  const manifestHex = pkg.id.slice('sha256:'.length)
  const dev = delegate.devices[0]!
  const proof = {
    bytes: encodeB64(relBytes),
    signatures: [
      {
        person: delegate.id,
        key: dev.publicKey,
        signature: await dev.sign(relBytes, RELEASE_NAMESPACE),
      },
    ],
  }

  return {
    root,
    rootBootstrapHex,
    delegate,
    pkg,
    proof,
    evidenceJson,
    releaseId,
    releaseHex,
    manifestHex,
  }
}

describe('Official Seed Nodes & POST /api/nodes/official/sync', () => {
  it('exposes canonical OFFICIAL_SEED_NODES in @xpscapes/protocol/scope and GET /api/nodes', async () => {
    expect(OFFICIAL_SEED_NODES).toHaveLength(2)
    expect(OFFICIAL_SEED_NODES[0]).toEqual({
      name: 'Ulysses',
      origin: 'https://ulysses.xpscapes.net',
      nodeKey: 'nodekey1:2758ea382ac143b6e6a577a948e29b8f06aaa2e035be325220396dad28f18a75',
      region: 'ca-homelab',
    })
    expect(OFFICIAL_SEED_NODES[1]).toEqual({
      name: 'Odysseus',
      origin: 'https://odysseus.xpscapes.org',
      nodeKey: 'nodekey1:295c3b8e4fde8e0c8c840bb138c68264e563a3f71e05e96acb9dafb482b8eb79',
      region: 'ca-homelab',
    })

    const vault = await startVaultApp({ homeDir: makeHome(), host: '127.0.0.1', port: 0, scryptN: 1024 })
    runningApps.push(vault)

    const res = await fetch(`${vault.url}/api/nodes`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      officialNodes?: OfficialSeedNode[]
      personalNodes?: string[]
      signedRegistry?: unknown
      activeNodes?: unknown[]
    }
    expect(body.officialNodes).toEqual(OFFICIAL_SEED_NODES)
    expect(body.personalNodes).toEqual([])
    expect(body.signedRegistry).toBeNull()
    expect(body.activeNodes).toEqual([])

    // CSRF protection must block unauthenticated POST /api/nodes/official/sync
    const unauthed = await fetch(`${vault.url}/api/nodes/official/sync`, {
      method: 'POST',
      headers: { Origin: vault.url, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(unauthed.status).toBe(403)
  })

  it('syncs signed registry:xpscapes release + scope evidence with fallback from Ulysses to Odysseus and verifies live Ed25519 probes', async () => {
    const ulyssesOrigin = 'https://ulysses.xpscapes.net'
    const odysseusOrigin = 'https://odysseus.xpscapes.org'
    const ulyssesKey = makeEd25519NodeIdentity(ulyssesOrigin)
    const odysseusKey = makeEd25519NodeIdentity(odysseusOrigin)

    const testSeeds: readonly OfficialSeedNode[] = [
      { name: 'Ulysses', origin: ulyssesOrigin, nodeKey: ulyssesKey.nodeKey, region: 'ca-homelab' },
      { name: 'Odysseus', origin: odysseusOrigin, nodeKey: odysseusKey.nodeKey, region: 'ca-homelab' },
    ]
    const fixture = await buildSignedOfficialFixture(testSeeds)

    const vault = await startVaultApp({
      homeDir: makeHome(),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      rootBootstrapHex: fixture.rootBootstrapHex,
      officialSeedNodes: testSeeds,
    })
    runningApps.push(vault)

    const realFetch = globalThis.fetch.bind(globalThis)
    const seenUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith(vault.url)) {
        return realFetch(input, init)
      }
      seenUrls.push(url)

      // Simulate Ulysses catalog temporarily returning 503 so sync falls back to Odysseus
      if (url === `${ulyssesOrigin}/api/v1/catalog`) {
        return new Response(JSON.stringify({ error: 'temporarily unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      if (url === `${odysseusOrigin}/api/v1/catalog`) {
        return new Response(
          JSON.stringify({
            protocol: 'xpscapes-node@1',
            origin: odysseusOrigin,
            repos: [],
            releases: [
              {
                repo: 'xpscapes-registry.git',
                project: OFFICIAL_REGISTRY_PROJECT,
                branch: OFFICIAL_REGISTRY_BRANCH,
                sequence: 0,
                id: fixture.releaseId,
                manifest: fixture.pkg.id,
                packageUrl: `/api/v1/repos/xpscapes-registry.git/packages/${fixture.manifestHex}.scape`,
                proofUrl: `/api/v1/repos/xpscapes-registry.git/proofs/${fixture.releaseHex}.proof.json`,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === `${odysseusOrigin}/api/v1/repos/xpscapes-registry.git/packages/${fixture.manifestHex}.scape`) {
        return new Response(fixture.pkg.data, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      }

      if (url === `${odysseusOrigin}/api/v1/repos/xpscapes-registry.git/proofs/${fixture.releaseHex}.proof.json`) {
        return new Response(JSON.stringify(fixture.proof), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      if (url.startsWith(`${odysseusOrigin}/api/v1/scope?`)) {
        const parsed = new URL(url)
        expect(parsed.searchParams.get('rootProject')).toBe(fixture.root.project)
        expect(parsed.searchParams.get('rootBranch')).toBe(fixture.root.branch)
        expect(parsed.searchParams.get('chain')).toBe(fixture.root.chain)
        expect(parsed.searchParams.get('project')).toBe(OFFICIAL_REGISTRY_PROJECT)
        expect(parsed.searchParams.get('branch')).toBe(OFFICIAL_REGISTRY_BRANCH)
        return new Response(fixture.evidenceJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      if (url === `${ulyssesOrigin}/api/v1/health`) {
        return new Response(
          JSON.stringify({ ok: true, nodeKey: ulyssesKey.nodeKey, operator: fixture.delegate.id, capabilities: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === `${odysseusOrigin}/api/v1/health`) {
        return new Response(
          JSON.stringify({ ok: true, nodeKey: odysseusKey.nodeKey, operator: fixture.delegate.id, capabilities: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === `${ulyssesOrigin}/api/v1/challenge`) {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { nonce: string }
        return new Response(JSON.stringify(ulyssesKey.signChallenge(reqBody.nonce)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === `${odysseusOrigin}/api/v1/challenge`) {
        const reqBody = JSON.parse(String(init?.body ?? '{}')) as { nonce: string }
        return new Response(JSON.stringify(odysseusKey.signChallenge(reqBody.nonce)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      return new Response('Not found', { status: 404 })
    })

    const syncRes = await fetch(`${vault.url}/api/nodes/official/sync`, {
      method: 'POST',
      headers: { Origin: vault.url, 'Content-Type': 'application/json', 'X-XP-Token': vault.csrfToken },
      body: '{}',
    })
    expect(syncRes.status).toBe(200)
    const syncBody = (await syncRes.json()) as {
      ok: boolean
      syncedFrom: string | null
      message: string
      attempts: Array<{ name: string; origin: string; outcome: string }>
      status: {
        registryStatus: string
        officialNodes: OfficialSeedNode[]
        activeNodes: Array<{ origin: string; source: string; expectedNodeKey?: string }>
      }
      probes: Array<{ origin: string; ok: boolean; nodeKeyVerified: boolean; name?: string }>
    }

    expect(syncBody.ok).toBe(true)
    expect(syncBody.syncedFrom).toBe(odysseusOrigin)
    expect(syncBody.message).toContain('Odysseus')
    expect(syncBody.attempts).toHaveLength(2)
    expect(syncBody.attempts[0]?.name).toBe('Ulysses')
    expect(syncBody.attempts[1]).toEqual({ name: 'Odysseus', origin: odysseusOrigin, outcome: 'verified' })
    expect(syncBody.status.registryStatus).toBe('active')
    expect(syncBody.status.officialNodes).toEqual(testSeeds)
    expect(syncBody.status.activeNodes.map((n) => n.origin).toSorted()).toEqual(
      [odysseusOrigin, ulyssesOrigin].toSorted(),
    )
    expect(syncBody.probes).toHaveLength(2)
    expect(syncBody.probes.every((p) => p.ok && p.nodeKeyVerified)).toBe(true)
    expect(seenUrls).toContain(`${ulyssesOrigin}/api/v1/catalog`)
    expect(seenUrls).toContain(`${odysseusOrigin}/api/v1/catalog`)

    // Verify persisted state via GET /api/nodes
    const afterRes = await fetch(`${vault.url}/api/nodes`)
    expect(afterRes.status).toBe(200)
    const afterBody = (await afterRes.json()) as { registryStatus: string; activeNodes: unknown[] }
    expect(afterBody.registryStatus).toBe('active')
    expect(afterBody.activeNodes).toHaveLength(2)
  })

  it('rejects forged registry releases from official seed URLs and handles offline networks cleanly without crashing', async () => {
    const ulyssesOrigin = 'https://ulysses.xpscapes.net'
    const odysseusOrigin = 'https://odysseus.xpscapes.org'
    const ulyssesKey = makeEd25519NodeIdentity(ulyssesOrigin)
    const odysseusKey = makeEd25519NodeIdentity(odysseusOrigin)
    const testSeeds: readonly OfficialSeedNode[] = [
      { name: 'Ulysses', origin: ulyssesOrigin, nodeKey: ulyssesKey.nodeKey, region: 'ca-homelab' },
      { name: 'Odysseus', origin: odysseusOrigin, nodeKey: odysseusKey.nodeKey, region: 'ca-homelab' },
    ]

    // Build an attacker-signed fixture under a DIFFERENT root than the vault's pinned ROOT_BOOTSTRAP
    const forgedFixture = await buildSignedOfficialFixture(testSeeds)

    const vault = await startVaultApp({
      homeDir: makeHome(),
      host: '127.0.0.1',
      port: 0,
      scryptN: 1024,
      officialSeedNodes: testSeeds,
      // Uses real production ROOT_BOOTSTRAP — forgedFixture is signed under a different root!
    })
    runningApps.push(vault)

    const realFetch = globalThis.fetch.bind(globalThis)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith(vault.url)) return realFetch(input, init)

      // Ulysses serves the forged registry signed by an untrusted root; Odysseus is offline
      if (url === `${ulyssesOrigin}/api/v1/catalog`) {
        return new Response(
          JSON.stringify({
            releases: [
              {
                repo: 'xpscapes-registry.git',
                project: OFFICIAL_REGISTRY_PROJECT,
                branch: OFFICIAL_REGISTRY_BRANCH,
                sequence: 0,
                id: forgedFixture.releaseId,
                manifest: forgedFixture.pkg.id,
                packageUrl: `/api/v1/repos/xpscapes-registry.git/packages/${forgedFixture.manifestHex}.scape`,
                proofUrl: `/api/v1/repos/xpscapes-registry.git/proofs/${forgedFixture.releaseHex}.proof.json`,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === `${ulyssesOrigin}/api/v1/repos/xpscapes-registry.git/packages/${forgedFixture.manifestHex}.scape`) {
        return new Response(forgedFixture.pkg.data, { status: 200 })
      }
      if (url === `${ulyssesOrigin}/api/v1/repos/xpscapes-registry.git/proofs/${forgedFixture.releaseHex}.proof.json`) {
        return new Response(JSON.stringify(forgedFixture.proof), { status: 200 })
      }
      if (url.startsWith(`${ulyssesOrigin}/api/v1/scope?`)) {
        return new Response(forgedFixture.evidenceJson, { status: 200 })
      }
      throw new Error('Network unreachable')
    })

    const res = await fetch(`${vault.url}/api/nodes/official/sync`, {
      method: 'POST',
      headers: { Origin: vault.url, 'Content-Type': 'application/json', 'X-XP-Token': vault.csrfToken },
      body: '{}',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      syncedFrom: string | null
      message: string
      status: { registryStatus: string; activeNodes: unknown[] }
      probes: Array<{ ok: boolean }>
    }
    expect(body.ok).toBe(false)
    expect(body.syncedFrom).toBeNull()
    expect(body.status.registryStatus).toBe('none')
    expect(body.status.activeNodes).toEqual([])
    expect(typeof body.message).toBe('string')
    expect(body.message.length).toBeGreaterThan(10)
    expect(body.probes.every((p) => !p.ok)).toBe(true)
  })
})
