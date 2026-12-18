import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { MAX_BYTES, inspect, pack, playback, readContent, readIdeas, unpack } from '../../deps.ts'
import { readArgs } from '../shared/args.ts'
import { own, sameBytes, type Bytes } from '../shared/_domain/bytes.ts'
import type { Command, Env } from '../shared/_domain/env.ts'
import { Failure, reason } from '../shared/_domain/failure.ts'
import { readLimited, writeNew } from '../shared/_services/files.ts'
import { report } from '../shared/_services/io.ts'
import { findScape, readFiles, readHeader, selectionPaths } from '../scape/_repo/folder.ts'
import { slug } from '../scape/_schemas/project.ts'

const USAGE = `xpscapes pack [folder] [--out <file>] [--json]

Writes the package of the Scape in this folder: scape.pal, the entries and media in content/ and the public
records in statements/. Nothing else travels. The command prints the manifest digest, which names these exact
files. The default file is releases/<name>-<digest>.scape. A file that is there already is never replaced.`

export type Packed = {
  root: string
  title: string
  /** The manifest digest: `sha256:` and 64 hex digits. */
  id: string
  data: Bytes
  paths: string[]
  /** The rows `[path, digest, size]` of the manifest, as `unpack` checked them against the bytes of the package. */
  rows: Awaited<ReturnType<typeof unpack>>['rows']
  /** Faults of entries, as `name: reason`. The package still plays its other entries. */
  faults: string[]
}

/** Packs a Scape folder in memory and reads the result back, as a reader will. */
export async function packFolder(root: string): Promise<Packed> {
  const { title } = readHeader(root)
  const paths = selectionPaths(root)
  const files = readFiles(root, paths)
  try {
    const packed = await pack(files)
    const data = own(packed.data)
    const item = await unpack(data, packed.id)
    await readIdeas(item.files)
    playback(item).close()
    const { texts, assets } = readContent(join(root, 'content'))
    const faults = Object.values(inspect(texts, {}, assets).entries)
      .filter((entry) => entry.fault !== undefined || entry.missing.length > 0)
      .map((entry) => `${entry.name}: ${entry.fault ?? 'it reads ' + entry.missing.join(', ') + ', which is not here'}`)
    return { root, title, id: packed.id, data, paths, rows: item.rows, faults }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The Scape cannot be packed: ${reason(error)}`)
  }
}

/** The first link on the way from the root of the Scape to a folder inside it, with the root itself. */
function linkOnTheWay(root: string, folder: string): string | undefined {
  let path = root
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path
  for (const part of relative(root, folder).split(sep).filter(Boolean)) {
    path = join(path, part)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path
  }
  return undefined
}

function isInside(root: string, path: string): boolean {
  const rest = relative(root, path)
  return rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest)
}

/** Refuses a link and a file in place of the folder of a package. The folder can be absent. */
function checkFolder(folder: string, link: string | undefined): void {
  if (link !== undefined)
    throw new Failure(
      `${link} is a link. The tool never writes through a link in the Scape. Replace the link with a plain folder.`,
    )
  const stat = lstatSync(folder, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new Failure(`${folder} is not a folder. Move the file away.`)
}

/**
 * The default place of a package: `releases/<name>-<12 digits of the digest>.scape` in the Scape folder. A link
 * at `releases` is refused, so that the command stops before any signature.
 */
export function packagePath(root: string, title: string, id: string): string {
  const folder = join(root, 'releases')
  checkFolder(folder, linkOnTheWay(root, folder))
  return join(folder, `${slug(title)}-${id.slice('sha256:'.length, 'sha256:'.length + 12)}.scape`)
}

/**
 * Writes a package. The same bytes at the same place are no fault: the work was done already. A folder inside
 * the Scape `root` must have no link on its way. With no `root`, the folder itself must not be a link.
 */
export function writePackage(path: string, data: Bytes, root?: string): 'written' | 'unchanged' {
  const folder = dirname(path)
  if (root !== undefined) {
    if (isInside(root, folder)) checkFolder(folder, linkOnTheWay(root, folder))
  } else checkFolder(folder, lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() ? folder : undefined)
  if (existsSync(path)) {
    if (sameBytes(readLimited(path, MAX_BYTES, 'package'), data)) return 'unchanged'
    throw new Failure(`${path} is there already with other content. Choose a new name with --out.`)
  }
  if (!existsSync(folder)) mkdirSync(folder, { recursive: true })
  writeNew(path, data)
  return 'written'
}

export const run: Command = async (argv: readonly string[], env: Env) => {
  const args = readArgs(argv, env.io, USAGE, { out: { type: 'string' } }, { max: 1 })
  if (!args) return 0
  const root = findScape(resolve(env.cwd, args.positionals[0] ?? '.'))
  const packed = await packFolder(root)
  const chosen = args.text('out')
  const file = chosen
    ? isAbsolute(chosen)
      ? chosen
      : resolve(env.cwd, chosen)
    : packagePath(root, packed.title, packed.id)
  const state = writePackage(file, packed.data, root)
  for (const fault of packed.faults) env.io.err('Check ' + fault)
  report(
    env.io,
    args.flag('json'),
    { title: packed.title, manifest: packed.id, file, bytes: packed.data.byteLength, files: packed.paths, state },
    [
      `${packed.title}: ${packed.paths.length} files, ${packed.data.byteLength} bytes`,
      ...packed.paths.map((path) => '  ' + path),
      `Manifest ${packed.id}`,
      `${state === 'written' ? 'Wrote' : 'Already there:'} ${relative(env.cwd, file) || file}`,
    ],
  )
  return 0
}
