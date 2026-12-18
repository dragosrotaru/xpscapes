import { unpack } from '@xpscapes/scape-core/package'
import { header } from '@xpscapes/scape-core/scape/header'
import { VaultHttpError } from '../../../lib/security.ts'

export async function readPublishPackage(
  packageBytes: Uint8Array<ArrayBuffer>,
  repoName: string,
  expected?: string,
): Promise<{
  packageBytes: Uint8Array<ArrayBuffer>
  manifest: string
  unpacked: Awaited<ReturnType<typeof unpack>>
  title: string
}> {
  let unpacked: Awaited<ReturnType<typeof unpack>>
  try {
    unpacked = await unpack(packageBytes, expected)
  } catch (error) {
    throw new VaultHttpError(400, `Invalid .scape package: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Text pages have no header. Use the public repository name in Git's subject, never a line of the page.
  if (unpacked.book !== undefined) return { packageBytes, manifest: unpacked.id, unpacked, title: repoName }
  const scapePal = unpacked.files.get('scape.pal')
  if (!scapePal) {
    throw new VaultHttpError(400, 'Package must contain scape.pal.')
  }
  let title: string
  try {
    title = header(new TextDecoder('utf-8', { fatal: true }).decode(scapePal)).title
  } catch (error) {
    throw new VaultHttpError(
      400,
      `Invalid scape.pal in package: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { packageBytes, manifest: unpacked.id, unpacked, title }
}
