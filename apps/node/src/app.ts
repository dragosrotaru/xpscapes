import { readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { SCOPE_LIMITS, type RootRef } from '@xpscapes/protocol/scope'
import { ensureDir, safeJoin } from './lib/atomic-fs.ts'
import { normalizeNodeOrigin, resolveNodeConfig, type NodeConfig } from './lib/config.ts'
import { applySecurityHeaders, HttpError, readJsonBody, readStrictJsonBody, sendBytes, sendJson } from './lib/http.ts'
import { resolveClientIp, WriteRateLimiter } from './lib/rate-limit.ts'
import { CatalogService } from './modules/catalog/_services/catalog-service.ts'
import { ExpressionsRepo } from './modules/expressions/_repo/expressions-repo.ts'
import { ExpressionsService } from './modules/expressions/_services/expressions-service.ts'
import {
  FederationService,
  type FederationSyncAllResult,
  type FederationSyncResult,
} from './modules/federation/_services/federation-service.ts'
import { GitHttpService } from './modules/git/_services/git-http.ts'
import { GrantsRepo } from './modules/grants/_repo/grants-repo.ts'
import { GrantsService } from './modules/grants/_services/grants-service.ts'
import { IdentitiesRepo } from './modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from './modules/identities/_services/identities-service.ts'
import { OperatorService } from './modules/operator/_services/operator-service.ts'
import { MAX_OWNERS_FILE_BYTES } from './modules/owners/_domain/owners.ts'
import { OwnersRepo } from './modules/owners/_repo/owners-repo.ts'
import { OwnersService } from './modules/owners/_services/owners-service.ts'
import { PackagesRepo } from './modules/packages/_repo/packages-repo.ts'
import { PackagesService } from './modules/packages/_services/packages-service.ts'
import { PromptsRepo } from './modules/prompts/_repo/prompts-repo.ts'
import { PromptsService } from './modules/prompts/_services/prompts-service.ts'
import { ReleasesRepo } from './modules/releases/_repo/releases-repo.ts'
import { ReleasesService } from './modules/releases/_services/releases-service.ts'
import { allRepoBranches, DEFAULT_GIT_OBJECT_FORMAT } from './modules/repos/_domain/policy.ts'
import { ReposRepo } from './modules/repos/_repo/repos-repo.ts'
import { ReposService } from './modules/repos/_services/repos-service.ts'
import { ScopeRepo } from './modules/scope/_repo/scope-repo.ts'
import { RootsService } from './modules/scope/_services/roots-service.ts'
import { ScopeService } from './modules/scope/_services/scope-service.ts'
import { VaultRepo } from './modules/vault/_repo/vault-repo.ts'
import { VaultService } from './modules/vault/_services/vault-service.ts'
import { VenuesRepo } from './modules/venues/_repo/venues-repo.ts'
import { VenuesService } from './modules/venues/_services/venues-service.ts'

export type RunningNode = {
  readonly url: string
  readonly origin: string
  readonly port: number
  readonly dataDir: string
  readonly nodeKey: string
  readonly publicKeySpkiBase64: string
  readonly roots: RootsService
  readonly scope: ScopeService
  syncFromPeer(peerUrl: string, repoName: string): Promise<FederationSyncResult>
  syncAllFromPeer(peerUrl: string): Promise<FederationSyncAllResult>
  syncScopeFromPeer(peerUrl: string, root: RootRef, project: string, branch: string): Promise<void>
  stop(): Promise<void>
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'Malformed percent-encoding in URL path.')
  }
}

export async function startNode(
  options: Partial<NodeConfig> & { readonly now?: () => Date } = {},
): Promise<RunningNode> {
  const config = resolveNodeConfig(options)
  const rootsService = await RootsService.load({
    dataDir: config.dataDir,
    rootsPath: config.rootsPath,
    pinnedRoots: config.pinnedRoots,
  })
  ensureDir(config.dataDir)

  const identitiesRepo = new IdentitiesRepo(config.dataDir)
  const reposRepo = new ReposRepo(config.dataDir)
  const releasesRepo = new ReleasesRepo(config.dataDir)
  const expressionsRepo = new ExpressionsRepo(config.dataDir)
  const vaultRepo = new VaultRepo(config.dataDir)
  const grantsRepo = new GrantsRepo(config.dataDir)
  const venuesRepo = new VenuesRepo(config.dataDir)
  const packagesRepo = new PackagesRepo(config.dataDir)
  const promptsRepo = new PromptsRepo(config.dataDir)
  const ownersRepo = new OwnersRepo(config.dataDir)
  const scopeRepo = new ScopeRepo(config.dataDir)

  let reposService!: ReposService
  const identitiesService = new IdentitiesService({
    repo: identitiesRepo,
    requireHardware: config.requireHardware,
    guardianHoldHours: config.guardianHoldHours,
    onUpdated: (person) => reposService?.syncOwnerSignersAsync(person),
  })
  const operatorService = new OperatorService({
    dataDir: config.dataDir,
    keyPath: config.nodeKeyPath,
    pinnedOperator: config.pinnedOperator,
    identities: identitiesService,
  })
  const grantsService = new GrantsService({
    repo: grantsRepo,
    operator: operatorService,
    identities: identitiesService,
    reposRepo,
    releasesRepo,
    requireGrants: config.requireGrants,
  })
  const scopeService = new ScopeService({
    roots: rootsService,
    repo: scopeRepo,
    identities: identitiesService,
    reposRepo,
    releasesRepo,
    now: options.now,
  })
  reposService = new ReposService({
    repo: reposRepo,
    identities: identitiesService,
    grants: grantsService,
    operator: operatorService,
    roots: rootsService,
    scope: scopeService,
    maxClockSkewMs: config.maxClockSkewMs,
  })
  scopeService.setOnScopeChanged((project, branch) => reposService.syncScopedReposAsync(project, branch))
  const expressionsService = new ExpressionsService(expressionsRepo, releasesRepo)
  const ownersService = new OwnersService({
    repo: ownersRepo,
    repos: reposService,
    releasesRepo,
    identities: identitiesService,
    operator: operatorService,
    scope: scopeService,
  })
  reposService.setBranchOwnersResolver((meta, target) => ownersService.resolveActiveBranchOwners(meta, target))
  const releasesService = new ReleasesService({
    repo: releasesRepo,
    owners: ownersService,
    repos: reposService,
    identities: identitiesService,
    expressions: expressionsService,
    grants: grantsService,
    roots: rootsService,
    scope: scopeService,
    maxPackageBytes: config.maxPackageBytes,
    maxGitPushBytes: config.maxGitPushBytes,
  })
  const vaultService = new VaultService({
    repo: vaultRepo,
    identities: identitiesService,
    grants: grantsService,
    operator: operatorService,
    maxVaultBytes: config.maxVaultBytes,
    maxClockSkewMs: config.maxClockSkewMs,
  })
  const venuesService = new VenuesService({
    repo: venuesRepo,
    identities: identitiesService,
    grants: grantsService,
    operator: operatorService,
  })
  const packagesService = new PackagesService({
    repo: packagesRepo,
    identities: identitiesService,
    grants: grantsService,
    operator: operatorService,
  })
  const promptsService = new PromptsService({
    repo: promptsRepo,
    identities: identitiesService,
    grants: grantsService,
    operator: operatorService,
  })
  const MAX_ECOSYSTEM_BODY_BYTES = 256 * 1024
  const gitService = new GitHttpService({
    reposRepo,
    grants: grantsService,
    maxGitPushBytes: config.maxGitPushBytes,
  })
  const catalogService = new CatalogService({
    repos: reposService,
    releases: releasesService,
    identities: identitiesService,
    expressions: expressionsService,
    scope: scopeService,
  })
  const federationService = new FederationService({
    identities: identitiesService,
    reposRepo,
    repos: reposService,
    releases: releasesService,
    owners: ownersService,
    grants: grantsService,
    operator: operatorService,
    roots: rootsService,
    scope: scopeService,
  })
  const writeLimiter = new WriteRateLimiter(config.rateLimitPerMinute)
  const startedAt = Date.now()
  const stats = { total: 0, writes: 0, rateLimited: 0, errors: 0 }

  let resolvedOrigin = config.origin ?? ''

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    stats.total += 1
    applySecurityHeaders(res, config.corsOrigin)
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }

    if (req.method === 'POST' || req.method === 'PUT') {
      stats.writes += 1
      const clientIp = resolveClientIp(req, config.trustProxy)
      const limitCheck = writeLimiter.check(clientIp)
      if (!limitCheck.allowed) {
        stats.rateLimited += 1
        res.setHeader('Retry-After', String(limitCheck.retryAfterSeconds))
        sendJson(res, 429, { error: 'Rate limit exceeded. Retry later.' })
        return
      }
    }

    const url = new URL(req.url ?? '/', resolvedOrigin || 'http://127.0.0.1')
    const pathname = url.pathname

    if (pathname.startsWith('/git/')) {
      const subPath = pathname.slice('/git'.length)
      const seg = subPath.split('/')[1] ?? ''
      if (seg.endsWith('.git')) {
        operatorService.assertNotTombstoned('repo', seg.slice(0, -'.git'.length))
      }
      await gitService.handleSmartHttp(req, res, subPath, url.search.slice(1))
      return
    }
    if (pathname.startsWith('/mirrors/')) {
      const subPath = pathname.slice('/mirrors'.length)
      const seg = subPath.split('/')[1] ?? ''
      if (seg.endsWith('.git')) {
        operatorService.assertNotTombstoned('repo', seg.slice(0, -'.git'.length))
      }
      await gitService.handleStaticMirror(req, res, subPath)
      return
    }

    if (req.method === 'GET' && (pathname === '/api/v1/health' || pathname === '/api/v1/info')) {
      const opStmt = operatorService.getOperatorStatement()
      sendJson(res, 200, {
        ok: true,
        protocol: 'xpscapes-node@1',
        origin: resolvedOrigin,
        nodeKey: operatorService.nodeKey,
        publicKeySpkiBase64: operatorService.publicKeySpkiBase64,
        operator: opStmt?.record.operator ?? null,
        capabilities: [
          'repos-meta',
          'release-single',
          'expressions-v2',
          'expressions-multi-source',
          'repo-create-proof',
          'identity-vault-binding',
          'node-identity-challenge',
          'node-operator-statement',
          'multi-branch-repos',
          'host-grants',
          'curated-venues',
          'packages',
          'prompts',
          'node-tombstones',
          'policy-rotation',
          'source-tree',
          'scope-delegation',
          'git-sha256',
          'release-source-bundle',
        ],
        packages: true,
        prompts: true,
        maxPackageBytes: config.maxPackageBytes,
        maxGitPushBytes: config.maxGitPushBytes,
        maxVaultBytes: config.maxVaultBytes,
        requireHardware: config.requireHardware,
        requireGrants: config.requireGrants,
        maxClockSkewMs: config.maxClockSkewMs,
      })
      return
    }

    // Cryptographic node identity liveness challenge (proves live possession of `nodeKey`)
    if (req.method === 'POST' && pathname === '/api/v1/challenge') {
      const body = await readJsonBody(req, 4096)
      const obj = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
      const nonce = typeof obj?.nonce === 'string' ? obj.nonce : ''
      sendJson(res, 200, operatorService.challenge(nonce, resolvedOrigin))
      return
    }

    // Operator statement (`xpscapes-node-operator@1`) binding this nodeKey to its human operator
    if (pathname === '/api/v1/operator') {
      if (req.method === 'GET') {
        const stored = operatorService.getOperatorStatement()
        if (!stored) throw new HttpError(404, 'No operator statement registered on this node.')
        sendJson(res, 200, stored, 'public, max-age=60')
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, config.maxJsonBytes)
        const stored = await operatorService.setOperatorStatement(body)
        sendJson(res, 201, stored)
        return
      }
    }

    // Operator-signed Tombstones (`xpscapes-node-tombstone@1`) stored in external `/keys` pins (HG-10)
    if (pathname === '/api/v1/tombstones') {
      if (req.method === 'GET') {
        sendJson(res, 200, { tombstones: operatorService.listTombstones() }, 'public, max-age=30')
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, config.maxJsonBytes)
        const stored = await operatorService.registerTombstone(body)
        // Immediately purge tombstoned content from local /data storage.
        let deleted = false
        if (stored.record.targetKind === 'repo') {
          deleted = reposRepo.delete(stored.record.targetId)
          ownersRepo.deleteRepo(stored.record.targetId)
          rmSync(safeJoin(releasesRepo.packagesDir, stored.record.targetId), { recursive: true, force: true })
          rmSync(safeJoin(releasesRepo.releasesDir, stored.record.targetId), { recursive: true, force: true })
        } else if (stored.record.targetKind === 'vault') {
          deleted = vaultRepo.delete(stored.record.targetId)
          grantsService.removeVaultObjectEverywhere(stored.record.targetId)
        } else if (stored.record.targetKind === 'venue') {
          deleted = venuesRepo.delete(stored.record.targetId)
        } else if (stored.record.targetKind === 'package') {
          deleted = await packagesService.deletePackage(stored.record.targetId)
        } else if (stored.record.targetKind === 'prompt') {
          deleted = await promptsService.deletePrompt(stored.record.targetId)
        }
        sendJson(res, 201, { ...stored, deleted })
        return
      }
    }

    // Friend Hosting Grants (`xpscapes-host-grant@1`) signed offline by the operator's hardware key
    if (pathname === '/api/v1/grants') {
      if (req.method === 'GET') {
        sendJson(res, 200, { requireGrants: config.requireGrants, grants: grantsService.list() })
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, config.maxJsonBytes)
        const view = await grantsService.register(body)
        sendJson(res, 201, view)
        return
      }
    }
    const grantMatch = /^\/api\/v1\/grants\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && grantMatch) {
      const person = decodeSegment(grantMatch[1]!)
      const view = grantsService.get(person)
      if (!view) throw new HttpError(404, 'Hosting grant not found.')
      sendJson(res, 200, view)
      return
    }

    // Curated Venues (`xpscapes-venue@1`) signed data programs (zero executable code)
    if (pathname === '/api/v1/venues') {
      if (req.method === 'GET') {
        sendJson(res, 200, venuesService.directory(url.searchParams), 'no-store')
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, config.maxJsonBytes)
        const { history, ...view } = await venuesService.publish(body)
        sendJson(res, 201, { ...view, historyCount: history.length })
        return
      }
    }
    const venueHistory = /^\/api\/v1\/venues\/([^/]+)\/history$/.exec(pathname)
    if (req.method === 'GET' && venueHistory) {
      sendJson(res, 200, venuesService.history(decodeSegment(venueHistory[1]!), url.searchParams), 'no-store')
      return
    }
    const venueMatch = /^\/api\/v1\/venues\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && venueMatch) {
      const venueId = decodeSegment(venueMatch[1]!)
      const view = venuesService.get(venueId)
      if (!view || view.status === 'scheduled') throw new HttpError(404, 'Curated venue not found.')
      const { history, ...tip } = view
      sendJson(res, 200, { ...tip, historyCount: history.length }, 'no-store')
      return
    }

    // Signed Multi-Artifact Packages (`xpscapes-pkg@1`)
    if (pathname === '/api/v1/packages') {
      if (req.method === 'GET') {
        sendJson(res, 200, packagesService.list(url.searchParams, options.now?.()), 'no-store')
        return
      }
      if (req.method === 'POST') {
        const body = await readStrictJsonBody(req, Math.min(config.maxJsonBytes, MAX_ECOSYSTEM_BODY_BYTES))
        const view = await packagesService.publish(body, options.now?.())
        sendJson(res, 201, view)
        return
      }
    }
    const pkgHistoryMatch = /^\/api\/v1\/packages\/([^/]+)\/history$/.exec(pathname)
    if (req.method === 'GET' && pkgHistoryMatch) {
      sendJson(
        res,
        200,
        packagesService.history(decodeSegment(pkgHistoryMatch[1]!), url.searchParams, options.now?.()),
        'no-store',
      )
      return
    }
    const pkgSingleMatch = /^\/api\/v1\/packages\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && pkgSingleMatch) {
      const pkgId = decodeSegment(pkgSingleMatch[1]!)
      const view = packagesService.get(pkgId, options.now?.())
      if (!view) throw new HttpError(404, 'Package not found.')
      sendJson(res, 200, view, 'no-store')
      return
    }

    // Signed Public Venue Prompts (`xpscapes-prompt@1`, strictly visibility === 'venue')
    if (pathname === '/api/v1/prompts') {
      if (req.method === 'GET') {
        sendJson(res, 200, promptsService.list(url.searchParams), 'no-store')
        return
      }
      if (req.method === 'POST') {
        const body = await readStrictJsonBody(req, Math.min(config.maxJsonBytes, MAX_ECOSYSTEM_BODY_BYTES))
        const result = await promptsService.publish(body, options.now?.())
        sendJson(res, result.status, result.prompt)
        return
      }
    }
    const promptSingleMatch = /^\/api\/v1\/prompts\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && promptSingleMatch) {
      const promptId = decodeSegment(promptSingleMatch[1]!)
      const stored = promptsService.get(promptId)
      if (!stored) throw new HttpError(404, 'Prompt not found.')
      sendJson(res, 200, stored, 'no-store')
      return
    }

    if (req.method === 'GET' && pathname === '/api/v1/metrics') {
      const repos = reposService.list()
      let releaseCount = 0
      for (const r of repos) {
        releaseCount += releasesService.getIndex(r.name).total
      }
      sendJson(res, 200, {
        protocol: 'xpscapes-node@1',
        origin: resolvedOrigin,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        counts: {
          identities: identitiesService.list().length,
          repos: repos.length,
          releases: releaseCount,
          expressions: expressionsService.list().length,
          vaultObjects: vaultRepo.count(),
          venues: venuesService.list().length,
          packages: packagesService.count(options.now?.()),
          prompts: promptsService.count(),
        },
        requests: { ...stats },
      })
      return
    }

    if (req.method === 'GET' && pathname === '/api/v1/catalog') {
      sendJson(res, 200, await catalogService.build(resolvedOrigin), 'public, max-age=15')
      return
    }

    // Scoped root delegation: records, pooled heads, and portable evidence files
    if (pathname === '/api/v1/scope') {
      if (req.method === 'GET') {
        const jsonText = await scopeService.getScopeEvidence(url.searchParams)
        sendBytes(res, 200, Buffer.from(jsonText, 'utf8'), 'application/json; charset=utf-8', 'no-store')
        return
      }
      if (req.method === 'POST') {
        const body = await readStrictJsonBody(req, SCOPE_LIMITS.evidenceBytes)
        const result = await scopeService.registerScopeRecord(body)
        sendJson(res, result.status, result.body)
        return
      }
    }
    if (req.method === 'POST' && pathname === '/api/v1/scope/heads') {
      const body = await readStrictJsonBody(req, SCOPE_LIMITS.evidenceBytes)
      const result = await scopeService.registerScopeHead(body)
      sendJson(res, result.status, result.body)
      return
    }

    // Identities
    if (req.method === 'GET' && pathname === '/api/v1/identities') {
      sendJson(res, 200, { identities: identitiesService.list() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/v1/identities') {
      const body = await readJsonBody(req, config.maxJsonBytes)
      const result = await identitiesService.register(body)
      sendJson(res, result.status, result.identity)
      return
    }
    const holdMatch = /^\/api\/v1\/identities\/([^/]+)\/guardian-hold$/.exec(pathname)
    if (req.method === 'GET' && holdMatch) {
      const person = decodeSegment(holdMatch[1]!)
      const notice = identitiesService.guardianNotice(person)
      if (!notice) throw new HttpError(404, 'No pending guardian recovery or guardian conflict.')
      sendJson(res, 200, { person, ...notice })
      return
    }
    const idMatch = /^\/api\/v1\/identities\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && idMatch) {
      const person = decodeSegment(idMatch[1]!)
      const identity = identitiesService.get(person)
      const notice = identitiesService.guardianNotice(person)
      const details = notice
        ? {
            guardianHold: {
              url: `/api/v1/identities/${encodeURIComponent(person)}/guardian-hold`,
              pendingHead: notice.pending?.head ?? null,
              finalAt: notice.pending?.finalAt ?? null,
              conflictAt: notice.conflict?.at ?? null,
            },
          }
        : {}
      if (!identity) throw new HttpError(404, 'Identity not found.', details)
      sendJson(res, 200, { ...identity, ...details })
      return
    }

    // Repositories
    if (req.method === 'GET' && pathname === '/api/v1/repos') {
      sendJson(res, 200, { repos: reposService.list() })
      return
    }
    if (req.method === 'POST' && pathname === '/api/v1/repos') {
      const body = await readJsonBody(req, config.maxJsonBytes)
      const meta = await reposService.create(body, resolvedOrigin)
      sendJson(res, 201, {
        ...meta,
        gitUrl: `${resolvedOrigin}/git/${meta.repoFile}`,
        mirrorUrl: `${resolvedOrigin}/mirrors/${meta.repoFile}`,
      })
      return
    }
    const repoBranchesMatch = /^\/api\/v1\/repos\/([^/]+)\/branches$/.exec(pathname)
    if (repoBranchesMatch) {
      const name = decodeSegment(repoBranchesMatch[1]!)
      if (req.method === 'GET') {
        const meta = reposService.get(name)
        if (!meta) throw new HttpError(404, 'Repository not found.')
        sendJson(res, 200, {
          repo: meta.name,
          branches: allRepoBranches(meta).map((b) => ({
            ...b,
            latest: releasesService.getIndex(meta.name, { branch: b.releaseBranch }).latest,
          })),
        })
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, config.maxJsonBytes)
        const result = await reposService.addBranch(name, body, resolvedOrigin)
        sendJson(res, 201, {
          ...result.meta,
          addedBranch: result.branch,
          gitUrl: `${resolvedOrigin}/git/${result.meta.repoFile}`,
          mirrorUrl: `${resolvedOrigin}/mirrors/${result.meta.repoFile}`,
        })
        return
      }
    }

    // Policy-rotation & policy-resolve owners records per branch (Wave 3B-1 Step 3)
    const repoOwnersMatch = /^\/api\/v1\/repos\/([^/]+)\/owners$/.exec(pathname)
    if (repoOwnersMatch) {
      const name = decodeSegment(repoOwnersMatch[1]!)
      if (req.method === 'GET') {
        const branch = url.searchParams.get('branch') ?? undefined
        sendJson(res, 200, await ownersService.getOwners(name, branch), 'no-store')
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, Math.min(config.maxJsonBytes, MAX_OWNERS_FILE_BYTES))
        const result = await ownersService.registerOwnersRecord(name, body)
        sendJson(res, result.status, result.body)
        return
      }
    }

    const repoMetaMatch = /^\/api\/v1\/repos\/([^/]+)\/meta$/.exec(pathname)
    if (req.method === 'GET' && repoMetaMatch) {
      const name = decodeSegment(repoMetaMatch[1]!)
      const meta = reposService.get(name)
      if (!meta) throw new HttpError(404, 'Repository not found.')
      const index = releasesService.getIndex(meta.name)
      const allBranches = allRepoBranches(meta)
      const rootPolicy = await ownersService.describeBranchPolicy(meta, allBranches[0]!)
      const enrichedBranches = meta.branches
        ? await Promise.all(
            meta.branches.map(async (b, idx) => {
              const described = await ownersService.describeBranchPolicy(meta, allBranches[idx + 1]!)
              return { ...b, ...described }
            }),
          )
        : undefined
      sendJson(res, 200, {
        ...meta,
        objectFormat: meta.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT,
        ...(enrichedBranches ? { branches: enrichedBranches } : {}),
        ...rootPolicy,
        gitUrl: `${resolvedOrigin}/git/${meta.repoFile}`,
        mirrorUrl: `${resolvedOrigin}/mirrors/${meta.repoFile}`,
        latest: index.latest,
        releaseCount: index.total,
      })
      return
    }

    const repoMatch = /^\/api\/v1\/repos\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && repoMatch) {
      const name = decodeSegment(repoMatch[1]!)
      const meta = reposService.get(name)
      if (!meta) throw new HttpError(404, 'Repository not found.')
      const index = releasesService.getIndex(meta.name)
      sendJson(res, 200, {
        ...meta,
        objectFormat: meta.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT,
        gitUrl: `${resolvedOrigin}/git/${meta.repoFile}`,
        mirrorUrl: `${resolvedOrigin}/mirrors/${meta.repoFile}`,
        releases: index,
      })
      return
    }

    // Body-authorized package upload tickets (supports arbitrarily large multi-owner PQ proofs)
    const uploadMatch = /^\/api\/v1\/repos\/([^/]+)\/uploads$/.exec(pathname)
    if (req.method === 'POST' && uploadMatch) {
      const repoName = decodeSegment(uploadMatch[1]!)
      const body = await readJsonBody(req, config.maxJsonBytes)
      const ticket = await releasesService.createUploadTicket(repoName, body)
      sendJson(res, 201, ticket)
      return
    }

    // Release-authorized Git source bundle tickets & uploads (one-touch atomic publish)
    const sourceTicketMatch = /^\/api\/v1\/repos\/([^/]+)\/source-tickets$/.exec(pathname)
    if (req.method === 'POST' && sourceTicketMatch) {
      const repoName = decodeSegment(sourceTicketMatch[1]!)
      const body = await readJsonBody(req, config.maxJsonBytes)
      const ticket = await releasesService.createSourceUploadTicket(repoName, body)
      sendJson(res, 201, ticket)
      return
    }
    const sourceBundleMatch = /^\/api\/v1\/repos\/([^/]+)\/source-bundle\/([0-9a-f]{32})$/.exec(pathname)
    if (req.method === 'PUT' && sourceBundleMatch) {
      const repoName = decodeSegment(sourceBundleMatch[1]!)
      const ticketId = sourceBundleMatch[2]!
      const result = await releasesService.applySourceBundleStream(repoName, ticketId, req)
      sendJson(res, 200, result)
      return
    }

    // Package upload (PUT up to 256 MiB) and published package download (GET by manifestHex for Node Explorer)
    const pkgMatch = /^\/api\/v1\/repos\/([^/]+)\/packages\/([0-9a-f]{64})\.scape$/.exec(pathname)
    if (pkgMatch) {
      const repoName = decodeSegment(pkgMatch[1]!)
      const manifestHex = pkgMatch[2]!
      if (req.method === 'GET') {
        const bytes = releasesService.readPublishedPackage(repoName, manifestHex)
        if (!bytes) throw new HttpError(404, 'Published package not found.')
        sendBytes(res, 200, bytes, 'application/octet-stream')
        return
      }
      if (req.method === 'PUT') {
        const uploadTicketId = url.searchParams.get('upload') ?? undefined
        const result = await releasesService.stagePackageStream(repoName, manifestHex, req, uploadTicketId)
        sendJson(res, 201, result)
        return
      }
    }

    // Releases (supports optional pagination via ?limit=50&cursor=<seq>)
    const relListMatch = /^\/api\/v1\/repos\/([^/]+)\/releases$/.exec(pathname)
    if (relListMatch) {
      const repoName = decodeSegment(relListMatch[1]!)
      if (req.method === 'GET') {
        const rawLimit = url.searchParams.get('limit')
        const rawCursor = url.searchParams.get('cursor')
        const branch = url.searchParams.get('branch') ?? undefined
        const limit = rawLimit !== null ? Number(rawLimit) : undefined
        const cursor = rawCursor !== null ? Number(rawCursor) : undefined
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
          throw new HttpError(400, 'Query parameter limit must be a positive integer.')
        }
        if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
          throw new HttpError(400, 'Query parameter cursor must be a non-negative integer.')
        }
        sendJson(res, 200, releasesService.getIndex(repoName, { limit, cursor, branch }))
        return
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req, config.maxJsonBytes)
        const result = await releasesService.publish(repoName, body)
        sendJson(res, result.status, result.release)
        return
      }
    }

    const relSingleMatch = /^\/api\/v1\/repos\/([^/]+)\/releases\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && relSingleMatch) {
      const repoName = decodeSegment(relSingleMatch[1]!)
      const releaseId = decodeSegment(relSingleMatch[2]!)
      const found = releasesService.getReleaseById(repoName, releaseId)
      if (!found) throw new HttpError(404, 'Release not found.')
      sendJson(res, 200, found)
      return
    }

    const scapeMatch = /^\/api\/v1\/repos\/([^/]+)\/scapes\/([0-9a-f]{64})\.scape$/.exec(pathname)
    if (req.method === 'GET' && scapeMatch) {
      const bytes = releasesService.readScape(decodeSegment(scapeMatch[1]!), scapeMatch[2]!)
      if (!bytes) throw new HttpError(404, 'Release package not found.')
      sendBytes(res, 200, bytes, 'application/octet-stream')
      return
    }

    const proofMatch = /^\/api\/v1\/repos\/([^/]+)\/proofs\/([0-9a-f]{64})\.proof\.json$/.exec(pathname)
    if (req.method === 'GET' && proofMatch) {
      const bytes = releasesService.readProof(decodeSegment(proofMatch[1]!), proofMatch[2]!)
      if (!bytes) throw new HttpError(404, 'Release proof not found.')
      sendBytes(res, 200, bytes, 'application/json; charset=utf-8')
      return
    }

    const trustMatch = /^\/api\/v1\/repos\/([^/]+)\/trust\/([0-9a-f]{64})\.trust\.json$/.exec(pathname)
    if (req.method === 'GET' && trustMatch) {
      const bytes = releasesService.readTrust(decodeSegment(trustMatch[1]!), trustMatch[2]!)
      if (!bytes) throw new HttpError(404, 'Release preview trust not found.')
      sendBytes(res, 200, bytes, 'application/json; charset=utf-8', 'public, max-age=60')
      return
    }

    // Shared expressions. Each ID is closure2:.
    if (req.method === 'GET' && pathname === '/api/v1/expressions') {
      const repo = url.searchParams.get('repo') ?? undefined
      const entry = url.searchParams.get('entry') ?? undefined
      const summaryParam = url.searchParams.get('summary')
      const summary = summaryParam === '1' || summaryParam === 'true'
      const rawLimit = url.searchParams.get('limit')
      const cursor = url.searchParams.get('cursor') ?? undefined
      const limit = rawLimit !== null ? Number(rawLimit) : undefined
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
        throw new HttpError(400, 'Query parameter limit must be a positive integer.')
      }
      const page = expressionsService.listPage({ repo, entry, limit, cursor })
      const expressions = summary ? page.expressions.map(({ files: _files, ...rest }) => rest) : page.expressions
      sendJson(res, 200, { expressions, total: page.total, nextCursor: page.nextCursor }, 'public, max-age=30')
      return
    }
    const exprMatch = /^\/api\/v1\/expressions\/([^/]+)$/.exec(pathname)
    if (req.method === 'GET' && exprMatch) {
      const id = decodeSegment(exprMatch[1]!)
      const found = expressionsService.get(id)
      if (!found) throw new HttpError(404, 'Shared expression not found.')
      const summaryParam = url.searchParams.get('summary')
      if (summaryParam === '1' || summaryParam === 'true') {
        const { files: _files, ...rest } = found
        sendJson(res, 200, rest, 'public, max-age=30')
        return
      }
      sendJson(res, 200, found, 'public, max-age=30')
      return
    }

    // Private ciphertext-only vault CAS (cipher1: and env1:)
    const vaultMatch = /^\/api\/v1\/vault\/([^/]+)$/.exec(pathname)
    if (vaultMatch) {
      const id = decodeSegment(vaultMatch[1]!)
      if (req.method === 'GET') {
        const bytes = vaultService.get(id)
        if (!bytes) throw new HttpError(404, 'Vault object not found.')
        sendBytes(res, 200, bytes, 'application/octet-stream')
        return
      }
      if (req.method === 'PUT') {
        const result = await vaultService.put(id, req, resolvedOrigin)
        sendJson(res, result.status, result)
        return
      }
    }

    throw new HttpError(404, 'Not found.')
  }

  const inflight = new Set<Promise<void>>()
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const task = handleRequest(req, res).catch((error: unknown) => {
      stats.errors += 1
      if (res.writableEnded) return
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, ...error.details })
        return
      }
      // N5: Log unexpected errors server-side only; never leak internal paths to HTTP clients.
      process.stderr.write(
        `xpscapes-node internal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
      )
      sendJson(res, 500, { error: 'Internal server error.' })
    })
    inflight.add(task)
    void task.finally(() => {
      inflight.delete(task)
    })
  }

  const useTls = Boolean(config.tlsCertPath && config.tlsKeyPath)
  const server = useTls
    ? createHttpsServer(
        {
          cert: readFileSync(config.tlsCertPath!),
          key: readFileSync(config.tlsKeyPath!),
        },
        listener,
      )
    : createHttpServer(listener)

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const addr = server.address() as AddressInfo
  const scheme = useTls ? 'https' : 'http'
  const rawHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host
  // N3: Bracket IPv6 literals such as ::1 so URL formatting and origin matching stay valid.
  const hostForUrl = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost
  const rawUrl = `${scheme}://${hostForUrl}:${addr.port}`
  const url = normalizeNodeOrigin(rawUrl)
  if (!resolvedOrigin) {
    resolvedOrigin = url
  }

  return {
    url,
    origin: resolvedOrigin,
    port: addr.port,
    dataDir: config.dataDir,
    nodeKey: operatorService.nodeKey,
    publicKeySpkiBase64: operatorService.publicKeySpkiBase64,
    roots: rootsService,
    scope: scopeService,
    syncFromPeer: (peerUrl, repoName) => federationService.syncRepoFromPeer(peerUrl, repoName),
    syncAllFromPeer: (peerUrl) => federationService.syncAllFromPeer(peerUrl),
    syncScopeFromPeer: (peerUrl, root, project, branch) =>
      federationService.syncScopeFromPeer(peerUrl, root, project, branch),
    stop: async () => {
      const closed = new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
      server.closeIdleConnections()
      while (inflight.size > 0) {
        await Promise.allSettled(inflight)
      }
      await gitService.drain()
      await closed
    },
  }
}
