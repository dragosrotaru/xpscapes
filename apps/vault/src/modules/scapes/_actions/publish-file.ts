import type { IncomingMessage } from 'node:http'
import { fileRole, MAX_BYTES } from '@xpscapes/scape-core/package'
import { VaultHttpError } from '../../../lib/security.ts'
import { validatePublishObjectFormat } from '../_domain/publish.ts'
import { readPublishPackage } from '../_domain/publish-package.ts'
import type { ScapesPublishService } from '../_services/publish-service.ts'

// A browser File supplies Content-Length. Read into a single bounded buffer and keep the
// JSON limit independent of the largest package the node accepts.
async function readFileBody(req: IncomingMessage) {
  if (req.headers['content-type'] !== 'application/octet-stream') throw new VaultHttpError(415, 'Choose a .scape file.')
  const size = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(size) || size <= 0) throw new VaultHttpError(400, 'Choose a nonempty file of known size.')
  if (size > MAX_BYTES) throw new VaultHttpError(413, 'Choose a package no larger than 256 MiB.')
  const body = new Uint8Array(size)
  let offset = 0
  for await (const chunk of req) {
    if (!(chunk instanceof Uint8Array) || offset + chunk.byteLength > size)
      throw new VaultHttpError(400, 'Invalid package length.')
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (offset !== size) throw new VaultHttpError(400, 'Incomplete package.')
  return body
}

export function fileActions(publisher: Pick<ScapesPublishService, 'publish'>) {
  let busy = false
  return async (req: IncomingMessage, action: 'review' | 'publish') => {
    if (busy) throw new VaultHttpError(409, 'Another package is in progress. Try again when it finishes.')
    busy = true
    try {
      if (action === 'review') {
        const { manifest, unpacked } = await readPublishPackage(await readFileBody(req), 'Text page')
        const files = Array.from(unpacked.files, ([path, bytes]) => ({
          path,
          size: bytes.length,
          role: fileRole(path),
        }))
        return { manifest, files }
      }
      const manifest = req.headers['x-xp-manifest']
      const repoName = req.headers['x-xp-repo']
      const nodeUrl = req.headers['x-xp-node']
      if (typeof manifest !== 'string' || typeof repoName !== 'string' || typeof nodeUrl !== 'string')
        throw new VaultHttpError(400, 'Choose the package, repository and node again.')
      const rawObjectFormat = req.headers['x-xp-object-format']
      if (Array.isArray(rawObjectFormat)) throw new VaultHttpError(400, 'Invalid x-xp-object-format header.')
      const objectFormat =
        rawObjectFormat !== undefined ? validatePublishObjectFormat(rawObjectFormat.trim()) : undefined
      const bytes = await readFileBody(req)
      return await publisher.publish({
        repoName,
        nodeUrl,
        reviewedPackage: { bytes, expectedManifest: manifest },
        ...(objectFormat !== undefined ? { objectFormat } : {}),
      })
    } finally {
      busy = false
    }
  }
}
