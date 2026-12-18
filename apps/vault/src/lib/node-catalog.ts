import { readNodeCatalog } from '@xpscapes/protocol/node/public-api'
import { normalizeVaultNodeOrigin } from './node-url.ts'
import { VaultHttpError } from './security.ts'

/** Catalog entries are leads. Only a separate release check can confirm who approved the bytes. */
export async function readVaultCatalog(nodeUrl: string) {
  const clean = normalizeVaultNodeOrigin(nodeUrl)
  const catalog = await readNodeCatalog(clean, AbortSignal.timeout(15000), fetch).catch(() => {
    throw new VaultHttpError(502, 'Could not read a valid catalog from this node.')
  })
  const repos = catalog.repos.map(({ name, title, owner, latest }) => {
    if (!latest) return { name, title, owner, latest: null }
    return {
      name,
      title,
      owner,
      latest: {
        id: latest.id,
        manifest: latest.manifest,
        title: latest.title ?? title ?? latest.project,
        sequence: latest.sequence,
        project: latest.project,
        branch: latest.branch,
        expressionCount: latest.expressionCount,
        publishedAt: latest.publishedAt,
        scapeUrl: latest.packageUrl,
        proofUrl: latest.proofUrl,
        trustUrl: latest.previewUrl,
      },
    }
  })
  return { origin: catalog.origin, identities: catalog.identities, expressions: catalog.expressions, repos }
}
