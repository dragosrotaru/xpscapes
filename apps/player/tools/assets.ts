/** Copy a private content folder. Keep author files even when the player does not read them. */
import {
  identify,
  localStorageBackend,
  copyVerified,
  type FileID,
  type StorageBackend,
} from '@xpscapes/scape-core/scape/assets'
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { readContent } from '@xpscapes/scape-core/scape/content'

// Only the three required Git LFS v1 fields. The pointer never selects a host or a storage path.
const VERSION = 'version https://git-lfs.github.com/spec/v1\n'

function pointer({ sha256, bytes }: FileID) {
  return VERSION + 'oid sha256:' + sha256 + '\nsize ' + bytes + '\n'
}

function readPointer(path: string): FileID | undefined {
  const size = lstatSync(path).size
  if (size >= 1024 || !size) return
  const text = readFileSync(path, 'utf8')
  if (!text.startsWith(VERSION.trimEnd())) return
  const match = /^oid sha256:([0-9a-f]{64})\nsize ([0-9]+)\n$/.exec(text.slice(VERSION.length))
  const asset = { sha256: match?.[1] ?? '', bytes: Number(match?.[2]) }
  if (!match || !Number.isSafeInteger(asset.bytes) || asset.bytes < 1 || text !== pointer(asset))
    throw Error('Invalid or unsupported asset pointer in ' + path)
  return asset
}

function separate(a: string, b: string) {
  if (a === b || a.startsWith(b + sep) || b.startsWith(a + sep))
    throw Error('Use separate folders for input, output and storage.')
}

export async function transfer(
  mode: 'pack' | 'restore',
  input: string,
  output: string,
  store: string | StorageBackend,
) {
  if (!lstatSync(input).isDirectory()) throw Error('Choose a content folder without a symbolic link.')
  const source = realpathSync(input)
  const target = join(realpathSync(dirname(output)), basename(output))
  separate(source, target)
  let backend: StorageBackend
  if (typeof store === 'string') {
    const storage = lstatSync(store, { throwIfNoEntry: false })
      ? realpathSync(store)
      : join(realpathSync(dirname(store)), basename(store))
    separate(source, storage)
    separate(storage, target)
    backend = localStorageBackend(storage)
  } else backend = store
  const { files, assets } = readContent(source)
  if (!files.size) throw Error('No Scape entries in ' + source)
  const media = new Map(assets.map((name) => [files.get(name)!, name]))
  if (media.size !== assets.length) throw Error('Two media entries use the same file.')
  const items = readdirSync(source, { recursive: true, withFileTypes: true })
  for (const item of items)
    if (!item.isDirectory() && !item.isFile()) throw Error('Cannot copy a link or special file. Check ' + item.name)
  const objects = new Set<string>()
  let bytes = 0
  mkdirSync(target, { mode: 0o700 })
  try {
    for (const item of items) {
      const path = join(item.parentPath, item.name)
      const dest = join(target, relative(source, path))
      if (item.isDirectory()) {
        mkdirSync(dest, { recursive: true })
        continue
      }
      mkdirSync(dirname(dest), { recursive: true })
      const stat = lstatSync(path)
      const name = media.get(path)
      if (name) media.delete(path)
      if (!name || !stat.size) {
        copyFileSync(path, dest, constants.COPYFILE_EXCL)
        continue
      }
      const ref = readPointer(path)
      if (mode === 'pack' && ref) throw Error('Already packed. Restore ' + name + ' first.')
      if (mode === 'restore' && !ref) throw Error('Expected a pointer for ' + name)
      const asset = ref ?? (await identify(createReadStream(path)))
      if (ref) {
        try {
          await copyVerified(await backend.get(ref), dest, ref)
          chmodSync(dest, stat.mode & 0o777)
        } catch (error) {
          throw Error('Cannot restore ' + name + '. ' + String(error), { cause: error })
        }
      } else {
        await backend.add(asset, () => createReadStream(path))
        writeFileSync(dest, pointer(asset), { flag: 'wx', mode: stat.mode & 0o777 })
      }
      objects.add(asset.sha256)
      bytes += asset.bytes
    }
    if (media.size) throw Error('Missing media entry ' + media.values().next().value)
    return { entries: files.size, media: assets.length, objects: objects.size, bytes }
  } catch (error) {
    // The target did not exist before this call. Never leave a partial copy for the player.
    rmSync(target, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { store: { type: 'string' } } })
  const [mode, input, output] = positionals
  if ((mode !== 'pack' && mode !== 'restore') || !input || !output || !values.store || positionals.length !== 3)
    throw Error('Usage: node apps/player/tools/assets.ts pack|restore <input> <new-folder> --store <folder>')
  const result = await transfer(mode, resolve(input), resolve(output), resolve(values.store))
  process.stdout.write(JSON.stringify(result) + '\n')
}
