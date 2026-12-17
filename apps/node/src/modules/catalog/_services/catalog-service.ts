import type { ReleasesService } from '../../releases/_services/releases-service.ts'
import type { ReposService } from '../../repos/_services/repos-service.ts'

export class CatalogService {
  private readonly repos: ReposService
  private readonly releases: ReleasesService

  constructor(options: { repos: ReposService; releases: ReleasesService }) {
    this.repos = options.repos
    this.releases = options.releases
  }

  build(origin: string) {
    const items = this.repos.list().map((meta) => {
      const relIndex = this.releases.getIndex(meta.name)
      const latest = relIndex.latest
      return {
        name: meta.name,
        owner: meta.owner,
        branch: meta.branch,
        project: meta.project,
        releaseBranch: meta.releaseBranch,
        policyId: meta.policy.id,
        gitUrl: `/git/${meta.repoFile}`,
        mirrorUrl: `/mirrors/${meta.repoFile}`,
        createdAt: meta.createdAt,
        latest: latest
          ? {
              id: latest.id,
              sequence: latest.sequence,
              manifest: latest.manifest,
              commit: latest.commit,
              title: latest.title,
              scapeBytes: latest.scapeBytes,
              scapeUrl: latest.scapeUrl,
              proofUrl: latest.proofUrl,
              trustUrl: latest.trustUrl,
              expressionCount: latest.expressions.length,
              publishedAt: latest.publishedAt,
            }
          : null,
      }
    })
    return {
      protocol: 'xpscapes-node@1',
      origin,
      generatedAt: new Date().toISOString(),
      repos: items,
    }
  }
}
