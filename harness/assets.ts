/** HyperFS identifies a file by its original bytes. Names belong to each Scape. */
import { createHash } from 'node:crypto'
import fs, {
  constants,
  copyFileSync,
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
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
  await pipeline(data, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
  await verify(path, expected)
}

function publish(file: string, path: string): 'linked' | 'copied' {
  try {
    fs.linkSync(file, path)
    return 'linked'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EPERM' && code !== 'ENOSYS') throw error
    // A volume without hard links still has to refuse an existing destination.
    copyFileSync(file, path, constants.COPYFILE_EXCL)
    return 'copied'
  }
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
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      const stage = mkdtempSync(join(folder, '.upload-'))
      try {
        const file = join(stage, 'media')
        await copyVerified(open(), file, id)
        // A second writer may have finished first. Verify its bytes before reuse.
        try {
          if (publish(file, path) === 'linked') return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        await verify(objectPath(id).path, id)
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    },
  }
}
