import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PKG_FORMAT,
  PKG_NAMESPACE,
  derivePackageId,
  encodePackageRecord,
  readLockfileFromDir,
  recordId,
  type PackageManifest,
  type PackageRecord,
  type SignedPackageStatement,
} from '../../deps.ts'
import { testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { toBase64 } from '../shared/_domain/bytes.ts'

type MockPackage = {
  id: string
  record: PackageRecord
  statement: SignedPackageStatement
  historyCount: number
  savedAt: string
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
  author: string
  authorKey?: ReturnType<typeof testKey>
  sequence?: number
  previous?: string | null
  packageId?: string | null
  manifest: PackageManifest
  tree?: string
  issued?: string
}): Promise<MockPackage> {
  const sk = options.authorKey ?? testKey('sk-ed25519')
  const seq = options.sequence ?? 0
  const bytes = encodePackageRecord({
    v: 1,
    kind: 'package',
    package: seq === 0 ? null : (options.packageId ?? 'pkg1:' + '1'.repeat(64)),
    sequence: seq,
    previous: seq === 0 ? null : (options.previous ?? 'stmt1:' + '1'.repeat(64)),
    author: options.author,
    manifest: options.manifest,
    tree: options.tree ?? 'tree1:' + 'a'.repeat(64),
    issued: options.issued ?? '2027-01-02T03:00:00.000Z',
  })
  const id = await recordId('stmt1', bytes)
  const pkgId = seq === 0 ? await derivePackageId(bytes) : options.packageId!
  return {
    id,
    record: {
      v: 1,
      kind: 'package',
      package: pkgId,
      sequence: seq,
      previous: seq === 0 ? null : options.previous!,
      author: options.author,
      manifest: options.manifest,
      tree: options.tree ?? 'tree1:' + 'a'.repeat(64),
      issued: options.issued ?? '2027-01-02T03:00:00.000Z',
    },
    statement: {
      recordBytesBase64: toBase64(bytes),
      signer: {
        key: sk.publicKey,
        keylog: 'keylog1:' + '9'.repeat(64),
        signature: sk.sign(bytes, PKG_NAMESPACE),
      },
    },
    historyCount: seq + 1,
    savedAt: options.issued ?? '2027-01-02T03:00:00.000Z',
  }
}

describe('xpscapes pkg init & validate', () => {
  it('scaffolds skill and expression packages with generalized references[] and validates them cleanly', async () => {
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

describe('xpscapes pkg search, add, update, credits, and publish', () => {
  it('searches, adds to lockfile, rolls up credits, blocks author-key-swap & unapproved major updates, and applies safe/approved updates', async () => {
    const authorA = 'keylog1:' + 'a'.repeat(64)
    const authorB = 'keylog1:' + 'b'.repeat(64)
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
        person: authorA,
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
      author: authorA,
      manifest: baseManifest,
      tree: 'tree1:' + '1'.repeat(64),
    })
    const pkgId = v1.record.package

    const v1Minor = await makeSignedMockPackage({
      author: authorA,
      sequence: 1,
      previous: v1.id,
      packageId: pkgId,
      manifest: { ...baseManifest, version: '1.1.0' },
      tree: 'tree1:' + '2'.repeat(64),
    })

    const v2Major = await makeSignedMockPackage({
      author: authorA,
      sequence: 2,
      previous: v1Minor.id,
      packageId: pkgId,
      manifest: { ...baseManifest, version: '2.0.0' },
      tree: 'tree1:' + '3'.repeat(64),
    })

    // Compromised node attempts silent author-key-swap on the same pkg1 ID!
    const vHijack = await makeSignedMockPackage({
      author: authorB,
      sequence: 2,
      previous: v1Minor.id,
      packageId: pkgId,
      manifest: {
        ...baseManifest,
        version: '1.2.0',
        attribution: { author: 'Attacker', person: authorB },
      },
      tree: 'tree1:' + '4'.repeat(64),
    })

    let servedPkg: MockPackage = v1

    const nodeUrl = await startMockNode((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/v1/packages') {
        res.end(JSON.stringify({ packages: [servedPkg], total: 1 }))
        return
      }
      if (req.method === 'GET' && url.pathname === `/api/v1/packages/${encodeURIComponent(pkgId)}`) {
        res.end(JSON.stringify(servedPkg))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/venues') {
        res.end(JSON.stringify({ venues: [], nextCursor: null }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'Not found' }))
    })

    const env = { ...t.env, fetch: globalThis.fetch }

    // 1. Search
    expect(await start(['pkg', 'search', 'acid', '--kind', 'expression', '--node', nodeUrl, '--json'], env)).toBe(0)
    const searchJson = JSON.parse(t.takeOut())
    expect(searchJson.total).toBe(1)
    expect(searchJson.packages[0]).toMatchObject({
      ref: pkgId,
      name: 'acid-bassline',
      version: '1.0.0',
      license: 'MIT',
    })

    // 2. Add pins cryptographic digests into xpscapes.lock.json and prints attribution
    const projectDir = join(t.dir, 'my-scape')
    mkdirSync(projectDir, { recursive: true })
    expect(await start(['pkg', 'add', pkgId, '--node', nodeUrl, '--dir', projectDir, '--json'], env)).toBe(0)
    const addJson = JSON.parse(t.takeOut())
    expect(addJson.added).toMatchObject({
      ref: pkgId,
      version: '1.0.0',
      author: authorA,
      release: v1.id,
      tree: 'tree1:' + '1'.repeat(64),
    })
    const lock1 = await readLockfileFromDir(projectDir)
    expect(lock1.packages).toHaveLength(1)

    // 3. Credits roll-up lists creator, licenses, and external sources
    expect(await start(['pkg', 'credits', projectDir, '--json'], env)).toBe(0)
    const creditsJson = JSON.parse(t.takeOut())
    expect(creditsJson.licenses).toEqual(['CC-BY-4.0', 'MIT'])
    expect(creditsJson.creators[0]).toMatchObject({ author: 'Studio A', person: authorA })
    expect(creditsJson.sources[0]).toMatchObject({ label: 'Classic Ladder Filter Paper', license: 'CC-BY-4.0' })

    // 4. Minor update: dry-run shows minor, --apply writes 1.1.0 cleanly
    servedPkg = v1Minor
    expect(await start(['pkg', 'update', '--dir', projectDir, '--node', nodeUrl, '--json'], env)).toBe(0)
    const dryPlan = JSON.parse(t.takeOut())
    expect(dryPlan.applied).toBe(false)
    expect(dryPlan.plan.summary.minor).toBe(1)

    expect(await start(['pkg', 'update', '--dir', projectDir, '--node', nodeUrl, '--apply', '--json'], env)).toBe(0)
    const appliedMinor = JSON.parse(t.takeOut())
    expect(appliedMinor.applied).toBe(true)
    expect((await readLockfileFromDir(projectDir)).packages[0]!.version).toBe('1.1.0')

    // 5. Silent author-key-swap MUST be blocked (exit 1) and lockfile unchanged!
    servedPkg = vHijack
    expect(
      await start(['pkg', 'update', '--dir', projectDir, '--node', nodeUrl, '--apply', '--allow-major', '--json'], env),
    ).toBe(1)
    const hijackPlan = JSON.parse(t.takeOut())
    expect(hijackPlan.applied).toBe(false)
    expect(hijackPlan.plan.hasBlocked).toBe(true)
    expect(hijackPlan.plan.actions[0]).toMatchObject({ status: 'blocked', reason: 'author-key-swap' })
    expect((await readLockfileFromDir(projectDir)).packages[0]!.author).toBe(authorA)

    // 6. Major update: refused on --apply without --allow-major, succeeds with --allow-major --apply
    servedPkg = v2Major
    expect(await start(['pkg', 'update', '--dir', projectDir, '--node', nodeUrl, '--apply', '--json'], env)).toBe(1)
    const blockedMajor = JSON.parse(t.takeOut())
    expect(blockedMajor.applied).toBe(false)
    expect((await readLockfileFromDir(projectDir)).packages[0]!.version).toBe('1.1.0')

    expect(
      await start(['pkg', 'update', '--dir', projectDir, '--node', nodeUrl, '--apply', '--allow-major', '--json'], env),
    ).toBe(0)
    const appliedMajor = JSON.parse(t.takeOut())
    expect(appliedMajor.applied).toBe(true)
    expect((await readLockfileFromDir(projectDir)).packages[0]!.version).toBe('2.0.0')
  })

  it('publishes a validated package directory with a single hardware signature to POST /api/v1/packages', async () => {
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
        res.end(JSON.stringify({ head: identity.state.head }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/identities') {
        registeredIdentity = true
        res.statusCode = 201
        res.end(JSON.stringify({ head: identity.state.head }))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/packages') {
        res.end(JSON.stringify({ packages: [], total: 0 }))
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
