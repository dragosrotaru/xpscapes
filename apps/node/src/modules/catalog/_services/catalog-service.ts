import { readerOf } from '@xpscapes/protocol/scope'
import type { ExpressionsService } from '../../expressions/_services/expressions-service.ts'
import type { IdentitiesService } from '../../identities/_services/identities-service.ts'
import type { ReleasesService } from '../../releases/_services/releases-service.ts'
import { allRepoBranches, DEFAULT_GIT_OBJECT_FORMAT } from '../../repos/_domain/policy.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'
import type { ScopeService } from '../../scope/_services/scope-service.ts'

export class CatalogService {
  private readonly repos: ReposService
  private readonly releases: ReleasesService
  private readonly identities: IdentitiesService
  private readonly expressions: ExpressionsService
  private readonly scope?: ScopeService

  constructor(options: {
    repos: ReposService
    releases: ReleasesService
    identities: IdentitiesService
    expressions: ExpressionsService
    scope?: ScopeService
  }) {
    this.repos = options.repos
    this.releases = options.releases
    this.identities = options.identities
    this.expressions = options.expressions
    this.scope = options.scope
  }

  async build(origin: string) {
    const flatReleases: Record<string, unknown>[] = []
    const items = await Promise.all(
      this.repos.list().map(async (meta) => {
        const relIndex = this.releases.getIndex(meta.name)
        const latest = relIndex.latest
        const branchTargets = allRepoBranches(meta)

        const branches = await Promise.all(
          branchTargets.map(async (b) => {
            if (readerOf(b.project) === 'scope' || !b.policy) {
              const described = await this.scope?.describeBranchScope(b.project, b.releaseBranch, b.root)
              const root = described?.scope.root ?? b.root
              const policyId = described?.policyId ?? root?.chain ?? ''
              return {
                branch: b.branch,
                project: b.project,
                releaseBranch: b.releaseBranch,
                policyId,
                ...(root ? { scope: { root, delegate: described?.scope.delegate ?? null } } : {}),
                isPrimary: b.isPrimary,
              }
            }
            return {
              branch: b.branch,
              project: b.project,
              releaseBranch: b.releaseBranch,
              policyId: b.policy.id,
              isPrimary: b.isPrimary,
            }
          }),
        )
        const primary = branches[0]!

        for (const rel of relIndex.releases) {
          const target = branchTargets.find((b) => b.project === rel.project && b.releaseBranch === rel.releaseBranch)
          flatReleases.push({
            repo: meta.repoFile,
            project: rel.project,
            branch: rel.releaseBranch,
            sequence: rel.sequence,
            id: rel.id,
            manifest: rel.manifest,
            commit: rel.commit,
            ...(rel.sourceTree ? { sourceTree: rel.sourceTree } : {}),
            title: rel.title,
            publishedAt: rel.publishedAt,
            policy: rel.policy ?? target?.policy?.id ?? meta.policy?.id ?? primary.policyId,
            packageUrl: `/api/v1/repos/${meta.repoFile}/packages/${rel.manifestHex}.scape`,
            proofUrl: `/api/v1/repos/${meta.repoFile}/proofs/${rel.releaseHex}.proof.json`,
            trustUrl: `/api/v1/repos/${meta.repoFile}/trust/${rel.releaseHex}.trust.json`,
          })
        }

        return {
          name: meta.repoFile,
          slug: meta.name,
          title: latest?.title ?? meta.name,
          owner: meta.owner,
          branch: meta.branch,
          project: meta.project,
          releaseBranch: meta.releaseBranch,
          objectFormat: meta.objectFormat ?? DEFAULT_GIT_OBJECT_FORMAT,
          policyId: primary.policyId,
          ...('scope' in primary && primary.scope ? { scope: primary.scope } : {}),
          branches,
          gitUrl: `/git/${meta.repoFile}`,
          mirrorUrl: `/mirrors/${meta.repoFile}`,
          createdAt: meta.createdAt,
          updatedAt: latest?.publishedAt ?? meta.createdAt,
          latestReleaseId: latest?.id,
          latestManifest: latest?.manifest,
          latest: latest
            ? {
                id: latest.id,
                sequence: latest.sequence,
                manifest: latest.manifest,
                commit: latest.commit,
                ...(latest.sourceTree ? { sourceTree: latest.sourceTree } : {}),
                title: latest.title,
                scapeBytes: latest.scapeBytes,
                scapeUrl: latest.scapeUrl,
                packageUrl: `/api/v1/repos/${meta.repoFile}/packages/${latest.manifestHex}.scape`,
                proofUrl: `/api/v1/repos/${meta.repoFile}/proofs/${latest.releaseHex}.proof.json`,
                trustUrl: `/api/v1/repos/${meta.repoFile}/trust/${latest.releaseHex}.trust.json`,
                expressionCount: latest.expressions.length,
                publishedAt: latest.publishedAt,
              }
            : null,
        }
      }),
    )
    return {
      protocol: 'xpscapes-node@1',
      origin,
      generatedAt: new Date().toISOString(),
      identities: this.identities.list().length,
      expressions: this.expressions.list().length,
      repos: items,
      releases: flatReleases,
    }
  }
}
