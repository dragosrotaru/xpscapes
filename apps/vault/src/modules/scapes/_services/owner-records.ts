import { nodeApi, readNodeCatalog } from '@xpscapes/protocol/node/public-api'
import type { CatalogSelection } from '@xpscapes/protocol/node/catalog'
import { VaultHttpError } from '../../../lib/security.ts'

/** Ask only the selected node for the branch of that exact catalog release. Arbitrary files stay independent. */
export async function readOwnerRecords(trustUrl: string, selected: CatalogSelection | undefined) {
  const url = new URL(trustUrl)
  if (!selected || !/^\/api\/v1\/repos\/[^/]+\/trust\/[0-9a-f]{64}\.trust\.json$/.test(url.pathname)) return
  const signal = AbortSignal.timeout(15000)
  try {
    const catalog = await readNodeCatalog(url.origin, signal, fetch)
    for (const repo of catalog.repos) {
      // Publication receipts use the short repo name. The catalog includes its .git suffix.
      // Accept exactly those two addresses for the same catalog preview.
      const matchesAddress = (preview?: string) =>
        preview === trustUrl ||
        (preview !== undefined &&
          repo.name.endsWith('.git') &&
          preview.replace('/repos/' + repo.name + '/trust/', '/repos/' + repo.name.slice(0, -4) + '/trust/') ===
            trustUrl)
      const target = repo.branches.find(
        (row) =>
          row.project === selected.project &&
          row.releaseBranch === selected.branch &&
          row.releases.some(
            (r) =>
              matchesAddress(r.previewUrl) &&
              r.id === selected.id &&
              r.manifest === selected.manifest &&
              r.sequence === selected.sequence,
          ),
      )
      if (target) {
        const answer = await nodeApi(url.origin, signal, fetch).ownership(repo.name, target)
        return { ...answer, first: target.policyId }
      }
    }
  } catch {
    throw new VaultHttpError(
      502,
      'Could not read the ownership records for this branch. Refresh the catalog and check again.',
    )
  }
  throw new VaultHttpError(409, 'The selected release no longer matches the catalog.')
}

export type OwnerRecords = Awaited<ReturnType<typeof readOwnerRecords>>
