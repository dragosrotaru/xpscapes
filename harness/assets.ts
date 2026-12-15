/** HyperFS identifies a file by its original bytes. Names belong to each Scape. */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

export type FileID = Readonly<{ sha256: string; bytes: number }>
type Data = AsyncIterable<Uint8Array>

export interface StorageBackend {
  get(id: FileID): Promise<Data>
  /** Open the source only if the object is absent. */
  add(id: FileID, open: () => Data): Promise<void>
}

export async function identify(data: Data): Promise<FileID> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of data) {
    hash.update(chunk)
    bytes += chunk.byteLength
  }
  return { sha256: hash.digest('hex'), bytes }
}

async function verify(path: string, expected: FileID) {
  const actual = await identify(createReadStream(path))
  if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes)
    throw Error('Asset failed verification. Expected sha256:' + expected.sha256 + ' and ' + expected.bytes + ' bytes.')
}

/** The caller owns the new destination and discards it on failure. */
export async function copyVerified(data: Data, path: string, expected: FileID) {
  await pipeline(data, createWriteStream(path, { flags: 'wx' }))
  await verify(path, expected)
}

export function localStorageBackend(folder: string): StorageBackend {
  function objectPath(id: FileID) {
    if (!/^[0-9a-f]{64}$/.test(id.sha256)) throw Error('Invalid SHA-256.')
    const path = join(folder, id.sha256)
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file && !file.isFile()) throw Error('Expected a regular file at ' + path)
    return { path, exists: Boolean(file) }
  }

  return {
    async get(id) {
      const { path, exists } = objectPath(id)
      if (!exists) throw Error('Missing asset sha256:' + id.sha256)
      return createReadStream(path)
    },
    async add(id, open) {
      const { path, exists } = objectPath(id)
      if (exists) return verify(path, id)
      mkdirSync(folder, { recursive: true })
      const stage = mkdtempSync(join(folder, '.upload-'))
      try {
        const file = join(stage, 'media')
        await copyVerified(open(), file, id)
        // Publish only complete objects. A second writer may have finished first.
        try {
          linkSync(file, path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          await verify(objectPath(id).path, id)
        }
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    },
  }
}
