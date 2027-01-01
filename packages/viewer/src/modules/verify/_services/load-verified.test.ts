import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { policyId } from '@xpscapes/protocol/policy'
import { recordId } from '@xpscapes/protocol/record'
import { encodeRelease, RELEASE_NAMESPACE, type Release } from '@xpscapes/protocol/release'
import { inception, testKey } from '@xpscapes/protocol/testing'
import { isPackedPath, pack } from '@xpscapes/scape-core/package'
import { MAX_LATER_TOTAL } from '@xpscapes/scape-core/proof'
import { loadVerifiedScape } from './load-verified.ts'

const REPO_ROOT = join(import.meta.dirname, '../../../../../..')
const FIRST_LIGHT_DIR = join(REPO_ROOT, 'examples/first-light')
const encoder = new TextEncoder()

function collectScapeFiles(dir: string, prefix = ''): Map<string, Uint8Array<ArrayBuffer>> {
  const result = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      for (const [k, v] of collectScapeFiles(full, rel)) result.set(k, v)
    } else if (entry.isFile() && isPackedPath(rel)) {
      const buf = readFileSync(full)
      const bytes = new Uint8Array(new ArrayBuffer(buf.byteLength))
      bytes.set(buf)
      result.set(rel, bytes)
    }
  }
  return result
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

async function createSignedFirstLight(
  extraFiles?: Record<string, string>,
  overrides?: { project?: string; branch?: string; sequence?: number },
) {
  const files = collectScapeFiles(FIRST_LIGHT_DIR)
  if (extraFiles) {
    for (const [path, text] of Object.entries(extraFiles)) {
      const encoded = encoder.encode(text)
      const buf = new Uint8Array(new ArrayBuffer(encoded.byteLength))
      buf.set(encoded)
      files.set(path, buf)
    }
  }
  const packed = await pack(files)

  const key = testKey('ed25519', 'viewer-test-author')
  const firstEntry = await inception([key], [testKey('sk-ed25519', 'viewer-test-next')])
  const person = await recordId('keylog1', firstEntry.bytes)
  const project = overrides?.project ?? 'project1:first-light'
  const branch = overrides?.branch ?? 'branch1:main'
  const sequence = overrides?.sequence ?? 0
  const policyBody = { threshold: 1, owners: [person] }
  const polId = await policyId(policyBody)

  const trust = {
    project,
    branch,
    policy: { id: polId, ...policyBody },
    logs: [[{ bytes: b64(firstEntry.bytes), signatures: firstEntry.signatures }]],
    changes: [] as string[],
    follow: [] as string[],
    root: null,
    heads: [],
  }

  const releaseRecord: Release = {
    v: 1,
    kind: 'release',
    project,
    branch,
    commit: { algorithm: 'sha1', id: 'a'.repeat(40) },
    manifest: packed.id,
    previous: null,
    sequence,
    policy: polId,
    signers: [{ person, keylog: person }],
  }
  const releaseBytes = encodeRelease(releaseRecord)
  const releaseId = await recordId('stmt1', releaseBytes)
  const proof = {
    bytes: b64(releaseBytes),
    signatures: [{ person, key: key.publicKey, signature: key.sign(releaseBytes, RELEASE_NAMESPACE) }],
  }

  return {
    packed,
    person,
    project,
    branch,
    sequence,
    polId,
    releaseId,
    proof,
    proofJson: JSON.stringify(proof),
    trust,
    trustJson: JSON.stringify(trust),
  }
}

function buildCatalogJson(
  origin: string,
  fixture: Awaited<ReturnType<typeof createSignedFirstLight>>,
  options: {
    advertisePreview?: boolean
    catalogProject?: string
    catalogBranch?: string
    catalogSequence?: number
  } = {},
) {
  const repoName = 'first-light.git'
  const base = `/api/v1/repos/${repoName}`
  const packageUrl = `${base}/packages/${fixture.packed.id.slice(7)}.scape`
  const proofUrl = `${base}/proofs/${fixture.releaseId.slice(6)}.proof.json`
  const trustUrl = `${base}/trust/${fixture.releaseId.slice(6)}.trust.json`
  const catalogProject = options.catalogProject ?? fixture.project
  const catalogBranch = options.catalogBranch ?? fixture.branch
  const catalogSequence = options.catalogSequence ?? fixture.sequence
  const release = {
    repo: repoName,
    project: catalogProject,
    branch: catalogBranch,
    sequence: catalogSequence,
    id: fixture.releaseId,
    manifest: fixture.packed.id,
    title: 'First Light',
    packageUrl,
    proofUrl,
    ...(options.advertisePreview !== false ? { trustUrl } : {}),
  }
  return {
    origin,
    catalog: {
      protocol: 'xpscapes-node@1',
      identities: 1,
      expressions: 0,
      repos: [
        {
          name: repoName,
          title: 'First Light',
          owner: fixture.person,
          branch: 'main',
          project: catalogProject,
          releaseBranch: catalogBranch,
          policyId: fixture.polId,
          latestReleaseId: fixture.releaseId,
          latestManifest: fixture.packed.id,
          gitUrl: `/git/${repoName}`,
          mirrorUrl: `/mirrors/${repoName}`,
          branches: [
            {
              branch: 'main',
              project: catalogProject,
              releaseBranch: catalogBranch,
              policyId: fixture.polId,
              isPrimary: true,
            },
          ],
          latest: {
            id: fixture.releaseId,
            manifest: fixture.packed.id,
            sequence: catalogSequence,
          },
        },
      ],
      releases: [release],
    },
    packageUrl: origin + packageUrl,
    proofUrl: origin + proofUrl,
    trustUrl: origin + trustUrl,
  }
}

describe('loadVerifiedScape', () => {
  it('unpacks and verifies real examples/first-light bytes in manifest-only mode and copies caller bytes defensively', async () => {
    const fixture = await createSignedFirstLight()
    const callerCopy = new Uint8Array(fixture.packed.data)
    const phases: string[] = []
    const result = await loadVerifiedScape({ kind: 'bytes', bytes: callerCopy }, { onPhase: (p) => phases.push(p) })

    expect(phases).toEqual(['verifying'])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.phase).toBe('ready')
    expect(result.summary.verified).toBe(true)
    expect(result.summary.trustSource).toBe('manifest-only')
    expect(result.summary.manifest).toBe(fixture.packed.id)
    expect(result.summary.title).toBe('First Light')
    expect(result.summary.scenes).toEqual(['picture'])
    expect(result.summary.author).toBeUndefined()

    // Mutating caller's buffer after verification must not mutate returned verified bytes.
    const originalLast = result.bytes[result.bytes.length - 1]
    callerCopy[callerCopy.length - 1] = ((originalLast ?? 0) ^ 0xff) & 0xff
    expect(result.bytes[result.bytes.length - 1]).toBe(originalLast)
  })

  it('extracts sorted scene/* entries when present in a Scape package', async () => {
    const fixture = await createSignedFirstLight({
      'content/scene/dusk.pal': '(rings)',
      'content/scene/dawn.pal': '(rings)',
    })
    const result = await loadVerifiedScape({ kind: 'bytes', bytes: fixture.packed.data })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.summary.scenes).toEqual(['scene/dawn', 'scene/dusk'])
  })

  it('verifies full cryptographic owner signatures with user-trust in bytes mode', async () => {
    const fixture = await createSignedFirstLight()
    const result = await loadVerifiedScape({
      kind: 'bytes',
      bytes: fixture.packed.data,
      proof: fixture.proof,
      trust: fixture.trust,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.summary.verified).toBe(true)
    expect(result.summary.trustSource).toBe('user-trust')
    expect(result.summary.releaseId).toBe(fixture.releaseId)
    expect(result.summary.manifest).toBe(fixture.packed.id)
    expect(result.summary.author).toBe(fixture.person)
    expect(result.summary.signers).toEqual([fixture.person])
    expect(result.summary.title).toBe('First Light')
  })

  it('fails closed into tampered when .scape bytes are altered by even one bit', async () => {
    const fixture = await createSignedFirstLight()
    const tampered = new Uint8Array(fixture.packed.data)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0x01) & 0xff

    const result = await loadVerifiedScape({
      kind: 'bytes',
      bytes: tampered,
      proof: fixture.proof,
      trust: fixture.trust,
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.phase).toBe('tampered')
    expect(result.summary.verified).toBe(false)
    expect(result.summary.trustSource).toBe('unverified')
  })

  it('fails closed into tampered when release signature is forged', async () => {
    const fixture = await createSignedFirstLight()
    const otherKey = testKey('ed25519', 'attacker-key')
    const forgedProof = {
      ...fixture.proof,
      signatures: [
        {
          person: fixture.person,
          key: otherKey.publicKey,
          signature: otherKey.sign(Buffer.from(fixture.proof.bytes, 'base64'), RELEASE_NAMESPACE),
        },
      ],
    }

    const result = await loadVerifiedScape({
      kind: 'bytes',
      bytes: fixture.packed.data,
      proof: forgedProof,
      trust: fixture.trust,
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.phase).toBe('tampered')
    expect(result.summary.verified).toBe(false)
  })

  it('loads and verifies from a mocked node catalog using advertised node-preview trust', async () => {
    const fixture = await createSignedFirstLight()
    const origin = 'https://ulysses.xpscapes.net'
    const mock = buildCatalogJson(origin, fixture, { advertisePreview: true })
    const seenInits: RequestInit[] = []

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (init) seenInits.push(init)
      if (url === `${origin}/api/v1/catalog`) {
        return new Response(JSON.stringify(mock.catalog), { status: 200 })
      }
      if (url === mock.packageUrl) {
        return new Response(fixture.packed.data, { status: 200 })
      }
      if (url === mock.proofUrl) {
        return new Response(fixture.proofJson, { status: 200 })
      }
      if (url === mock.trustUrl) {
        return new Response(fixture.trustJson, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const phases: string[] = []
    const result = await loadVerifiedScape(
      { kind: 'node', node: origin, slug: 'first-light' },
      { fetch: mockFetch, onPhase: (p) => phases.push(p) },
    )

    expect(phases).toEqual(['loading', 'verifying'])
    expect(seenInits.length).toBe(4)
    for (const init of seenInits) {
      expect(init.redirect).toBe('error')
      expect(init.credentials).toBe('omit')
      expect(init.referrerPolicy).toBe('no-referrer')
      expect(init.cache).toBe('no-store')
    }

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.summary.verified).toBe(true)
    expect(result.summary.trustSource).toBe('node-preview')
    expect(result.summary.releaseId).toBe(fixture.releaseId)
    expect(result.summary.manifest).toBe(fixture.packed.id)
    expect(result.summary.author).toBe(fixture.person)
    expect(result.summary.title).toBe('First Light')
  })

  it('FAILS CLOSED into tampered when catalog project, branch, or sequence mismatches the signed release (matchesSelection)', async () => {
    const fixture = await createSignedFirstLight()
    const origin = 'https://ulysses.xpscapes.net'

    const cases: Array<{
      label: string
      opts: Parameters<typeof buildCatalogJson>[2]
    }> = [
      { label: 'signed mismatched project', opts: { advertisePreview: true, catalogProject: 'project1:spoofed' } },
      { label: 'signed mismatched branch', opts: { advertisePreview: true, catalogBranch: 'branch1:spoofed' } },
      { label: 'signed mismatched sequence', opts: { advertisePreview: true, catalogSequence: 99 } },
      {
        label: 'manifest-only mismatched project',
        opts: { advertisePreview: false, catalogProject: 'project1:spoofed' },
      },
      {
        label: 'manifest-only mismatched branch',
        opts: { advertisePreview: false, catalogBranch: 'branch1:spoofed' },
      },
      { label: 'manifest-only mismatched sequence', opts: { advertisePreview: false, catalogSequence: 42 } },
    ]

    for (const testCase of cases) {
      const mock = buildCatalogJson(origin, fixture, testCase.opts)
      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url === `${origin}/api/v1/catalog`) return new Response(JSON.stringify(mock.catalog), { status: 200 })
        if (url === mock.packageUrl) return new Response(fixture.packed.data, { status: 200 })
        if (url === mock.proofUrl) return new Response(fixture.proofJson, { status: 200 })
        if (url === mock.trustUrl) return new Response(fixture.trustJson, { status: 200 })
        return new Response('not found', { status: 404 })
      }

      const result = await loadVerifiedScape({ kind: 'node', node: origin, slug: 'first-light' }, { fetch: mockFetch })
      expect(result.ok, testCase.label).toBe(false)
      if (!result.ok) {
        expect(result.phase, testCase.label).toBe('tampered')
        expect(result.summary.verified, testCase.label).toBe(false)
      }
    }
  })

  it('FAILS CLOSED into tampered when an advertised trustUrl preview fails to load (never downgrades)', async () => {
    const fixture = await createSignedFirstLight()
    const origin = 'https://ulysses.xpscapes.net'
    const mock = buildCatalogJson(origin, fixture, { advertisePreview: true })

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === `${origin}/api/v1/catalog`) {
        return new Response(JSON.stringify(mock.catalog), { status: 200 })
      }
      if (url === mock.packageUrl) {
        return new Response(fixture.packed.data, { status: 200 })
      }
      if (url === mock.proofUrl) {
        return new Response(fixture.proofJson, { status: 200 })
      }
      if (url === mock.trustUrl) {
        return new Response('server error', { status: 500 })
      }
      return new Response('not found', { status: 404 })
    }

    const result = await loadVerifiedScape({ kind: 'node', node: origin, slug: 'first-light' }, { fetch: mockFetch })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.phase).toBe('tampered')
    expect(result.summary.verified).toBe(false)
    expect(result.summary.trustSource).toBe('unverified')
    expect(result.reason).toMatch(/signature preview/i)
  })

  it('honestly reports manifest-only when the node advertises no trustUrl preview', async () => {
    const fixture = await createSignedFirstLight()
    const origin = 'https://ulysses.xpscapes.net'
    const mock = buildCatalogJson(origin, fixture, { advertisePreview: false })

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === `${origin}/api/v1/catalog`) {
        return new Response(JSON.stringify(mock.catalog), { status: 200 })
      }
      if (url === mock.packageUrl) {
        return new Response(fixture.packed.data, { status: 200 })
      }
      if (url === mock.proofUrl) {
        return new Response(fixture.proofJson, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const result = await loadVerifiedScape({ kind: 'node', node: origin, slug: 'first-light' }, { fetch: mockFetch })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.summary.verified).toBe(true)
    expect(result.summary.trustSource).toBe('manifest-only')
    expect(result.summary.releaseId).toBe(fixture.releaseId)
    expect(result.summary.author).toBeUndefined()
  })

  it('prefers caller-supplied user-trust over node preview when provided', async () => {
    const fixture = await createSignedFirstLight()
    const origin = 'https://ulysses.xpscapes.net'
    const mock = buildCatalogJson(origin, fixture, { advertisePreview: true })
    let fetchedPreview = false

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === `${origin}/api/v1/catalog`) return new Response(JSON.stringify(mock.catalog), { status: 200 })
      if (url === mock.packageUrl) return new Response(fixture.packed.data, { status: 200 })
      if (url === mock.proofUrl) return new Response(fixture.proofJson, { status: 200 })
      if (url === mock.trustUrl) {
        fetchedPreview = true
        return new Response('should not be needed', { status: 500 })
      }
      return new Response('not found', { status: 404 })
    }

    const result = await loadVerifiedScape(
      { kind: 'node', node: origin, slug: 'first-light', trust: fixture.trust },
      { fetch: mockFetch },
    )

    expect(fetchedPreview).toBe(false)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.summary.trustSource).toBe('user-trust')
    expect(result.summary.author).toBe(fixture.person)
  })

  it('refuses BOM-prefixed verification JSON and redirected fetch responses', async () => {
    const fixture = await createSignedFirstLight()
    const origin = 'https://ulysses.xpscapes.net'
    const mock = buildCatalogJson(origin, fixture, { advertisePreview: true })

    // UTF-8 BOM prepended to proof JSON must fail closed as tampered.
    const bomProof = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode(fixture.proofJson)])
    const bomFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === `${origin}/api/v1/catalog`) return new Response(JSON.stringify(mock.catalog), { status: 200 })
      if (url === mock.packageUrl) return new Response(fixture.packed.data, { status: 200 })
      if (url === mock.proofUrl) return new Response(bomProof, { status: 200 })
      if (url === mock.trustUrl) return new Response(fixture.trustJson, { status: 200 })
      return new Response('not found', { status: 404 })
    }
    const bomRes = await loadVerifiedScape({ kind: 'node', node: origin, slug: 'first-light' }, { fetch: bomFetch })
    expect(bomRes.ok).toBe(false)
    if (!bomRes.ok) expect(bomRes.phase).toBe('tampered')

    // Redirected response on trust preview must fail closed as tampered.
    const redirectFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === `${origin}/api/v1/catalog`) return new Response(JSON.stringify(mock.catalog), { status: 200 })
      if (url === mock.packageUrl) return new Response(fixture.packed.data, { status: 200 })
      if (url === mock.proofUrl) return new Response(fixture.proofJson, { status: 200 })
      if (url === mock.trustUrl) {
        const res = new Response(fixture.trustJson, { status: 200 })
        Object.defineProperty(res, 'redirected', { value: true })
        return res
      }
      return new Response('not found', { status: 404 })
    }
    const redirRes = await loadVerifiedScape(
      { kind: 'node', node: origin, slug: 'first-light' },
      { fetch: redirectFetch },
    )
    expect(redirRes.ok).toBe(false)
    if (!redirRes.ok) expect(redirRes.phase).toBe('tampered')
  })

  it('enforces cumulative MAX_LATER_TOTAL byte cap on later release proofs', async () => {
    const fixture = await createSignedFirstLight()
    const chunk = JSON.stringify({ pad: 'x'.repeat(1_800_000) })
    const count = Math.ceil(MAX_LATER_TOTAL / chunk.length) + 1
    const later = Array.from({ length: count }, () => chunk)

    const result = await loadVerifiedScape({
      kind: 'bytes',
      bytes: fixture.packed.data,
      proof: fixture.proof,
      trust: fixture.trust,
      later,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.phase).toBe('tampered')
      expect(result.reason).toMatch(/32 MiB/i)
    }
  })

  it('loads and verifies direct URL sources and fails closed if trustUrl fails', async () => {
    const fixture = await createSignedFirstLight()
    const scapeUrl = 'https://cdn.example.org/first-light.scape'
    const proofUrl = 'https://cdn.example.org/first-light.proof.json'
    const trustUrl = 'https://cdn.example.org/first-light.trust.json'

    const okFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === scapeUrl) return new Response(fixture.packed.data, { status: 200 })
      if (url === proofUrl) return new Response(fixture.proofJson, { status: 200 })
      if (url === trustUrl) return new Response(fixture.trustJson, { status: 200 })
      return new Response('not found', { status: 404 })
    }

    const verified = await loadVerifiedScape({ kind: 'url', scapeUrl, proofUrl, trustUrl }, { fetch: okFetch })
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.summary.trustSource).toBe('node-preview')
      expect(verified.summary.manifest).toBe(fixture.packed.id)
    }

    const brokenTrustFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === scapeUrl) return new Response(fixture.packed.data, { status: 200 })
      if (url === proofUrl) return new Response(fixture.proofJson, { status: 200 })
      return new Response('forbidden', { status: 403 })
    }
    const blocked = await loadVerifiedScape({ kind: 'url', scapeUrl, proofUrl, trustUrl }, { fetch: brokenTrustFetch })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.phase).toBe('tampered')
    }
  })

  it('rejects invalid node origin, traversal slug, or invalid Date before issuing any fetch call', async () => {
    let called = false
    const spyFetch: typeof fetch = async () => {
      called = true
      return new Response('unexpected', { status: 200 })
    }

    const badNode = await loadVerifiedScape(
      { kind: 'node', node: 'javascript:alert(1)', slug: 'first-light' },
      { fetch: spyFetch },
    )
    expect(badNode.ok).toBe(false)
    expect(badNode.phase).toBe('error')

    const badSlug = await loadVerifiedScape(
      { kind: 'node', node: 'https://ulysses.xpscapes.net', slug: '../etc/passwd' },
      { fetch: spyFetch },
    )
    expect(badSlug.ok).toBe(false)
    expect(badSlug.phase).toBe('error')

    const badDate = await loadVerifiedScape(
      { kind: 'node', node: 'https://ulysses.xpscapes.net', slug: 'first-light' },
      { fetch: spyFetch, now: new Date('invalid') },
    )
    expect(badDate.ok).toBe(false)
    expect(badDate.phase).toBe('error')
    expect(called).toBe(false)
  })
})
