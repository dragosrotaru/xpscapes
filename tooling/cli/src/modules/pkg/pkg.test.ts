import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PKG_FORMAT,
  PKG_NAMESPACE,
  VENUE_NAMESPACE,
  derivePackageId,
  domainSha256,
  encodePackageRecord,
  encodeRecord,
  readLockfileFromDir,
  recordId,
  verifyLog,
  type PackageManifest,
  type PackageRecord,
  type Signed,
  type SignedPackageStatement,
} from '../../deps.ts'
import { inception, testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'

type MockPackage = {
  id: string
  package: string
  record: PackageRecord
  statement: SignedPackageStatement
  historyCount: number
  savedAt: string
}

type TestActor = {
  sk: ReturnType<typeof testKey>
  person: string
  head: string
  log: Signed[]
}

let t: TestEnv
const servers: Array<() => Promise<void>> = []

beforeEach(() => {
  t = testEnv()
})

afterEach(async () => {
  while (servers.length > 0) {
    const close = servers.pop()!
    await close()
  }
  t.cleanup()
})

async function makeActor(): Promise<TestActor> {
  const sk = testKey('sk-ed25519')
  const log = [await inception([sk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]
  const checked = await verifyLog(log)
  if (checked.status !== 'valid') throw new Error(checked.reason)
  return { sk, person: checked.state.person, head: checked.state.head, log }
}

async function startMockNode(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${port}`
}

async function makeSignedMockPackage(options: {
  actor: TestActor
  sequence?: number
  previous?: string | null
  packageId?: string | null
  manifest: PackageManifest
  tree?: string
  issued?: string
  tamperSignature?: boolean
}): Promise<MockPackage> {
  const seq = options.sequence ?? 0
  const bytes = encodePackageRecord({
    v: 1,
    kind: 'package',
    package: seq === 0 ? null : (options.packageId ?? 'pkg1:' + '1'.repeat(64)),
    sequence: seq,
    previous: seq === 0 ? null : (options.previous ?? 'stmt1:' + '1'.repeat(64)),
    author: options.actor.person,
    manifest: options.manifest,
    tree: options.tree ?? 'tree1:' + 'a'.repeat(64),
    issued: options.issued ?? '2027-01-02T03:00:00.000Z',
  })
  const id = await recordId('stmt1', bytes)
  const pkgId = seq === 0 ? await derivePackageId(bytes) : options.packageId!
  const signature = options.tamperSignature
    ? '-----BEGIN SSH SIGNATURE-----\nforged\n-----END SSH SIGNATURE-----'
    : options.actor.sk.sign(bytes, PKG_NAMESPACE)
  return {
    id,
    package: pkgId,
    record: {
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: seq,
      previous: seq === 0 ? null : options.previous!,
      author: options.actor.person,
      manifest: options.manifest,
      tree: options.tree ?? 'tree1:' + 'a'.repeat(64),
      issued: options.issued ?? '2027-01-02T03:00:00.000Z',
    },
    statement: {
      recordBytesBase64: toBase64(bytes),
      signer: {
        key: options.actor.sk.publicKey,
        keylog: options.actor.head,
        signature,
      },
    },
    historyCount: seq + 1,
    savedAt: options.issued ?? '2027-01-02T03:00:00.000Z',
  }
}

describe('xpscapes pkg init & validate', () => {
  it('scaffolds skill and expression packages with generalized references[], rejects symlink target dirs, and validates them cleanly', async () => {
    const skillDir = join(t.dir, 'my-skill')
    expect(
      await start(
        ['pkg', 'init', skillDir, '--kind', 'skill', '--name', 'eurorack-clock', '--license', 'CC-BY-4.0', '--json'],
        t.env,
      ),
    ).toBe(0)
    const initJson = JSON.parse(t.takeOut())
    expect(initJson.manifest).toMatchObject({
      format: PKG_FORMAT,
      name: 'eurorack-clock',
      kind: 'skill',
      runtime: 'markdown',
      license: 'CC-BY-4.0',
      entrypoints: { skill: 'SKILL.md' },
    })
    expect(initJson.manifest.references).toHaveLength(1)
    expect(existsSync(join(skillDir, 'SKILL.md'))).toBe(true)

    // Refuses overwriting existing xpscapes.pkg.json
    expect(await start(['pkg', 'init', skillDir, '--kind', 'skill', '--name', 'eurorack-clock'], t.env)).toBe(1)
    expect(t.takeErr()).toContain('already exists')

    // P1-5: Refuses symlinked target directory
    const realTarget = join(t.dir, 'real-dir')
    mkdirSync(realTarget)
    const linkDir = join(t.dir, 'link-dir')
    symlinkSync(realTarget, linkDir)
    expect(await start(['pkg', 'init', linkDir, '--kind', 'skill', '--name', 'sym-skill'], t.env)).toBe(1)
    expect(t.takeErr()).toContain('symlink')

    // Validate succeeds
    expect(await start(['pkg', 'validate', skillDir, '--json'], t.env)).toBe(0)
    const valJson = JSON.parse(t.takeOut())
    expect(valJson.ok).toBe(true)
    expect(valJson.files).toEqual(expect.arrayContaining(['SKILL.md', 'xpscapes.pkg.json']))

    // Expression scaffolding creates entry.pal
    const exprDir = join(t.dir, 'my-expr')
    expect(await start(['pkg', 'init', exprDir, '--kind', 'expression', '--name', 'acid-bassline'], t.env)).toBe(0)
    t.takeOut()
    expect(existsSync(join(exprDir, 'entry.pal'))).toBe(true)
    expect(await start(['pkg', 'validate', exprDir], t.env)).toBe(0)
    expect(t.takeOut()).toContain('Package is valid: acid-bassline@0.1.0')
  })

  it('rejects postinstall scripts, non-https reference URLs, and missing entrypoints', async () => {
    const dir = join(t.dir, 'bad-pkg')
    expect(await start(['pkg', 'init', dir, '--kind', 'plugin', '--name', 'bad-plugin'], t.env)).toBe(0)
    t.takeOut()

    const manifestPath = join(dir, 'xpscapes.pkg.json')
    const base = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>

    // 1. Forbidden postinstall / scripts field
    writeFileSync(manifestPath, JSON.stringify({ ...base, scripts: { postinstall: 'echo pwned' } }, null, 2))
    expect(await start(['pkg', 'validate', dir, '--json'], t.env)).toBe(1)
    const badScripts = JSON.parse(t.takeOut())
    expect(badScripts.ok).toBe(false)
    expect(badScripts.errors.join(' ')).toContain('Unexpected field')

    // 2. Non-https reference URL
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...base, references: [{ kind: 'docs', title: 'Bad', url: 'javascript:alert(1)' }] }, null, 2),
    )
    expect(await start(['pkg', 'validate', dir, '--json'], t.env)).toBe(1)
    const badUrl = JSON.parse(t.takeOut())
    expect(badUrl.ok).toBe(false)
    expect(badUrl.errors.join(' ')).toContain('https://')

    // 3. Missing entrypoint file
    writeFileSync(manifestPath, JSON.stringify(base, null, 2))
    rmSync(join(dir, 'index.ts'))
    expect(await start(['pkg', 'validate', dir, '--json'], t.env)).toBe(1)
    const missingEp = JSON.parse(t.takeOut())
    expect(missingEp.ok).toBe(false)
    expect(missingEp.errors.join(' ')).toContain('Entrypoint "main"')
  })
})

describe('xpscapes pkg search, add, update, credits, and publish (cryptographically verified)', () => {
  it('verifies signatures & history chains, blocks forged signatures, unbound channels, author-key-swap, and unapproved major upgrades', async () => {
    const actorA = await makeActor()
    const actorB = await makeActor()
    const identities = new Map<string, TestActor>([
      [actorA.person, actorA],
      [actorB.person, actorB],
    ])

    const baseManifest: PackageManifest = {
      format: PKG_FORMAT,
      name: 'acid-bassline',
      kind: 'expression',
      version: '1.0.0',
      title: 'Acid Bassline',
      description: 'Warm resonant Pal Lisp voice.',
      runtime: 'pal',
      license: 'MIT',
      attribution: {
        author: 'Studio A',
        person: actorA.person,
        sources: [
          {
            label: 'Classic Ladder Filter Paper',
            author: 'Moog Archive',
            url: 'https://example.org/ladder',
            license: 'CC-BY-4.0',
          },
        ],
      },
      tags: ['acid', 'bass'],
      references: [{ kind: 'docs', title: 'Acid Guide', url: 'https://example.org/acid' }],
    }

    const v1 = await makeSignedMockPackage({
      actor: actorA,
      manifest: baseManifest,
      tree: 'tree1:' + '1'.repeat(64),
    })
    const pkgId = v1.package

    const v1Minor = await makeSignedMockPackage({
      actor: actorA,
      sequence: 1,
      previous: v1.id,
      packageId: pkgId,
      manifest: { ...baseManifest, version: '1.1.0' },
      tree: 'tree1:' + '2'.repeat(64),
    })

    const v2Major = await makeSignedMockPackage({
      actor: actorA,
      sequence: 2,
      previous: v1Minor.id,
      packageId: pkgId,
      manifest: { ...baseManifest, version: '2.0.0' },
      tree: 'tree1:' + '3'.repeat(64),
    })

    // Forged signature payload (must be rejected by CLI verify-before-parse!)
    const vForged = await makeSignedMockPackage({
      actor: actorA,
      sequence: 2,
      previous: v1Minor.id,
      packageId: pkgId,
      manifest: { ...baseManifest, version: '1.2.0' },
      tree: 'tree1:' + '9'.repeat(64),
      tamperSignature: true,
    })

    // Author B publishes a separate valid package with the same slug, and a venue tries to swap author on `@curated/acid-bassline`!
    const vAuthorB = await makeSignedMockPackage({
      actor: actorB,
      manifest: {
        ...baseManifest,
        version: '1.2.0',
        attribution: { author: 'Other Author', person: actorB.person },
      },
      tree: 'tree1:' + '4'.repeat(64),
    })

    // Signed Venue pinning v1 initially, later updated to vAuthorB (for author-key-swap test on @curated/acid-bassline)
    const venue0Bytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: null,
      sequence: 0,
      previous: null,
      curator: actorA.person,
      title: 'Curated Synth Channel',
      description: 'Verified synth voices.',
      maxPerAuthor: 2,
      items: [
        {
          release: v1.id,
          project: 'project1:acid',
          branch: 'branch1:main',
          manifest: 'sha256:' + '1'.repeat(64),
          author: actorA.person,
          title: 'Acid Bassline',
          kind: 'expression',
          slug: 'acid-bassline',
          version: '1.0.0',
          license: 'MIT',
          tags: ['acid'],
        },
      ],
      issued: '2027-01-02T02:00:00.000Z',
      expires: '2027-01-16T02:00:00.000Z',
    })
    const venueId = 'venue1:' + (await domainSha256('xpscapes:venue1', venue0Bytes))
    const venue0StmtId = await recordId('stmt1', venue0Bytes)
    const venue0Stmt = {
      recordBytesBase64: toBase64(venue0Bytes),
      signer: {
        key: actorA.sk.publicKey,
        keylog: actorA.head,
        signature: actorA.sk.sign(venue0Bytes, VENUE_NAMESPACE),
      },
    }

    const venue1SwapBytes = encodeRecord({
      v: 1,
      kind: 'venue',
      venue: venueId,
      sequence: 1,
      previous: venue0StmtId,
      curator: actorA.person,
      title: 'Curated Synth Channel',
      description: 'Swapped author without handover.',
      maxPerAuthor: 2,
      items: [
        {
          release: vAuthorB.id,
          project: 'project1:acid',
          branch: 'branch1:main',
          manifest: 'sha256:' + '2'.repeat(64),
          author: actorB.person,
          title: 'Acid Bassline',
          kind: 'expression',
          slug: 'acid-bassline',
          version: '1.2.0',
          license: 'MIT',
          tags: ['acid'],
        },
      ],
      issued: '2027-01-02T02:30:00.000Z',
      expires: '2027-01-16T02:30:00.000Z',
    })
    const venue1StmtId = await recordId('stmt1', venue1SwapBytes)
    const venue1Stmt = {
      recordBytesBase64: toBase64(venue1SwapBytes),
      signer: {
        key: actorA.sk.publicKey,
        keylog: actorA.head,
        signature: actorA.sk.sign(venue1SwapBytes, VENUE_NAMESPACE),
      },
    }

    let servedChain: MockPackage[] = [v1]
    let extraPkgs: MockPackage[] = []
    let servedVenueIssues = [{ id: venue0StmtId, statement: venue0Stmt }]

    const nodeUrl = await startMockNode((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const idMatch = /^\/api\/v1\/identities\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'GET' && idMatch) {
        const person = decodeURIComponent(idMatch[1]!)
        const actor = identities.get(person)
        if (!actor) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'Not found' }))
          return
        }
        res.end(JSON.stringify({ person: actor.person, head: actor.head, log: logToJson(actor.log) }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/packages') {
        const tip = servedChain.at(-1)!
        const list = [tip, ...extraPkgs]
        res.end(JSON.stringify({ packages: list, total: list.length, nextCursor: null }))
        return
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/packages/${encodeURIComponent(pkgId)}`) {
        res.end(JSON.stringify(servedChain.at(-1)!))
        return
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/packages/${encodeURIComponent(pkgId)}/history`) {
        const tip = servedChain.at(-1)!
        res.end(
          JSON.stringify({
            package: pkgId,
            tip: tip.id,
            historyCount: servedChain.length,
            history: servedChain.map((item) => ({ id: item.id, statement: item.statement })),
            nextCursor: null,
          }),
        )
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/venues') {
        const vTip = servedVenueIssues.at(-1)!
        res.end(
          JSON.stringify({
            venues: [{ id: vTip.id, venue: venueId, historyCount: servedVenueIssues.length }],
            nextCursor: null,
          }),
        )
        return
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/venues/${encodeURIComponent(venueId)}`) {
        const vTip = servedVenueIssues.at(-1)!
        res.end(JSON.stringify({ id: vTip.id, historyCount: servedVenueIssues.length }))
        return
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/venues/${encodeURIComponent(venueId)}/history`) {
        const vTip = servedVenueIssues.at(-1)!
        res.end(
          JSON.stringify({
            venue: venueId,
            tip: vTip.id,
            historyCount: servedVenueIssues.length,
            history: servedVenueIssues,
            nextCursor: null,
          }),
        )
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Not found' }))
    })

    const env = { ...t.env, fetch: globalThis.fetch }

    // 1. Search verifies packages & venue history cryptographically
    expect(await start(['pkg', 'search', 'acid', '--kind', 'expression', '--node', nodeUrl, '--json'], env)).toBe(0)
    const searchJson = JSON.parse(t.takeOut())
    expect(searchJson.total).toBe(1)
    expect(searchJson.packages[0]).toMatchObject({
      ref: pkgId,
      name: 'acid-bassline',
      version: '1.0.0',
      license: 'MIT',
    })

    // 2. Unbound channel alias `@curated/acid-bassline` without --venue MUST fail (P0-1)!
    const projectDir = join(t.dir, 'my-scape')
    mkdirSync(projectDir, { recursive: true })
    expect(await start(['pkg', 'add', '@curated/acid-bassline', '--node', nodeUrl, '--dir', projectDir], env)).toBe(1)
    expect(t.takeErr()).toContain('not bound')

    // 3. Explicit --venue binds `@curated/acid-bassline` with full venue & package signature verification!
    expect(
      await start(
        ['pkg', 'add', '@curated/acid-bassline', '--venue', venueId, '--node', nodeUrl, '--dir', projectDir, '--json'],
        env,
      ),
    ).toBe(0)
    const channelAdd = JSON.parse(t.takeOut())
    expect(channelAdd.added).toMatchObject({
      ref: '@curated/acid-bassline',
      version: '1.0.0',
      author: actorA.person,
      release: v1.id,
      venue: venueId,
      channel: 'curated',
    })

    // 4. Channel author-key-swap on `pkg update` MUST be blocked (exit 1)!
    extraPkgs = [vAuthorB]
    servedVenueIssues = [
      { id: venue0StmtId, statement: venue0Stmt },
      { id: venue1StmtId, statement: venue1Stmt },
    ]
    expect(
      await start(['pkg', 'update', '--dir', projectDir, '--node', nodeUrl, '--apply', '--allow-major', '--json'], env),
    ).toBe(1)
    const swapPlan = JSON.parse(t.takeOut())
    expect(swapPlan.applied).toBe(false)
    expect(swapPlan.plan.hasBlocked).toBe(true)
    expect(swapPlan.plan.actions[0]).toMatchObject({ status: 'blocked', reason: 'author-key-swap' })
    expect((await readLockfileFromDir(projectDir)).packages[0]!.author).toBe(actorA.person)

    // 5. Direct `pkg1:` lifecycle: add v1, credits roll-up, minor update, reject forged sig, refuse major on add & update without --allow-major!
    const dir2 = join(t.dir, 'scape-direct')
    mkdirSync(dir2, { recursive: true })
    extraPkgs = []
    servedChain = [v1]

    expect(await start(['pkg', 'add', pkgId, '--node', nodeUrl, '--dir', dir2, '--json'], env)).toBe(0)
    t.takeOut()

    expect(await start(['pkg', 'credits', dir2, '--json'], env)).toBe(0)
    const creditsJson = JSON.parse(t.takeOut())
    expect(creditsJson.licenses).toEqual(['CC-BY-4.0', 'MIT'])
    expect(creditsJson.creators[0]).toMatchObject({ author: 'Studio A', person: actorA.person })

    // Minor update verifies full genesis-to-tip chain [v1, v1Minor]
    servedChain = [v1, v1Minor]
    expect(await start(['pkg', 'update', '--dir', dir2, '--node', nodeUrl, '--apply', '--json'], env)).toBe(0)
    const appliedMinor = JSON.parse(t.takeOut())
    expect(appliedMinor.applied).toBe(true)
    expect((await readLockfileFromDir(dir2)).packages[0]!.version).toBe('1.1.0')

    // Forged signature MUST be rejected by `pkg update` AND `pkg add` (P0-1)!
    servedChain = [v1, v1Minor, vForged]
    expect(await start(['pkg', 'update', '--dir', dir2, '--node', nodeUrl], env)).toBe(1)
    expect(t.takeErr()).toContain('signature failed verification')

    const dirForged = join(t.dir, 'scape-forged')
    mkdirSync(dirForged, { recursive: true })
    expect(await start(['pkg', 'add', pkgId, '--node', nodeUrl, '--dir', dirForged], env)).toBe(1)
    expect(t.takeErr()).toContain('signature failed verification')

    // Major update: refused on BOTH `pkg add` (P1-7) and `pkg update --apply` without `--allow-major`, succeeds with `--allow-major`!
    servedChain = [v1, v1Minor, v2Major]
    expect(await start(['pkg', 'add', pkgId, '--node', nodeUrl, '--dir', dir2], env)).toBe(1)
    expect(t.takeErr()).toContain('--allow-major')

    expect(await start(['pkg', 'update', '--dir', dir2, '--node', nodeUrl, '--apply', '--json'], env)).toBe(1)
    expect(JSON.parse(t.takeOut()).applied).toBe(false)

    expect(
      await start(['pkg', 'update', '--dir', dir2, '--node', nodeUrl, '--apply', '--allow-major', '--json'], env),
    ).toBe(0)
    expect(JSON.parse(t.takeOut()).applied).toBe(true)
    expect((await readLockfileFromDir(dir2)).packages[0]!.version).toBe('2.0.0')
  })

  it('publishes a validated package directory with single-fd tree1 and a single hardware signature to POST /api/v1/packages', async () => {
    const identity = await makeIdentity(t, { hybrid: false })
    const pkgDir = join(t.dir, 'pub-skill')
    expect(
      await start(
        ['pkg', 'init', pkgDir, '--kind', 'skill', '--name', 'patchbay-routing', '--license', 'CC-BY-4.0'],
        t.env,
      ),
    ).toBe(0)
    t.takeOut()

    const receivedPosts: unknown[] = []
    let registeredIdentity = false

    const nodeUrl = await startMockNode((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/identities/')) {
        if (!registeredIdentity) {
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'Not found' }))
          return
        }
        res.end(
          JSON.stringify({
            person: identity.config.person,
            head: identity.state.head,
            log: logToJson(identity.log),
          }),
        )
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/identities') {
        registeredIdentity = true
        res.statusCode = 201
        res.end(JSON.stringify({ head: identity.state.head }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/packages') {
        res.end(JSON.stringify({ packages: [], total: 0, nextCursor: null }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/packages') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          void (async () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SignedPackageStatement
            receivedPosts.push(body)
            const bytes = Buffer.from(body.recordBytesBase64, 'base64')
            const stmtId = await recordId('stmt1', bytes)
            const derivedId = await derivePackageId(bytes)
            res.statusCode = 201
            res.end(
              JSON.stringify({
                id: stmtId,
                package: derivedId,
                record: { package: derivedId },
                statement: body,
                historyCount: 1,
                savedAt: '2027-01-02T03:04:05.000Z',
              }),
            )
          })()
        })
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Not found' }))
    })

    const env = { ...t.env, fetch: globalThis.fetch }
    expect(await start(['pkg', 'publish', pkgDir, '--node', nodeUrl, '--json'], env)).toBe(0)
    const pubJson = JSON.parse(t.takeOut())
    expect(pubJson.package).toMatch(/^pkg1:[0-9a-f]{64}$/)
    expect(pubJson.id).toMatch(/^stmt1:[0-9a-f]{64}$/)
    expect(pubJson.tree).toMatch(/^tree1:[0-9a-f]{64}$/)
    expect(pubJson.sequence).toBe(0)
    expect(receivedPosts).toHaveLength(1)
  })
})
