/** A file-only client of the same inspection and edit functions as the board. */
import { parseArgs } from 'node:util'
import { existsSync, readFileSync, readdirSync, copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { inspect, related } from '../src/core/inspect.ts'
import { propose } from '../src/core/edit.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    entry: { type: 'string' },
    control: { type: 'string' },
    value: { type: 'string' },
    shared: { type: 'boolean' },
    bars: { type: 'string' },
    export: { type: 'string' },
  },
})
if (values.export && (values.control || values.value !== undefined))
  throw Error('Use export separately from an edit preview.')
const [folder] = positionals
if (!folder || positionals.length !== 1) throw Error('Give one folder, for example shows/aurora.')
const root = resolve(folder)
const texts: Record<string, string> = Object.create(null)
const files = new Map<string, string>()
const assets: string[] = []
for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!item.isFile()) continue
  const path = join(item.parentPath, item.name)
  const extension = extname(path).toLowerCase()
  if (!/^\.(pal|jpg|png|webp|svg|gif|flac|ogg|mp3|wav|m4a|glb|obj|stl|mp4|webm)$/.test(extension)) continue
  const name = relative(root, path).split(sep).join('/').slice(0, -extension.length)
  if (!/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/.test(name)) continue
  if (files.has(name)) throw Error('Two files use the name ' + name)
  files.set(name, path)
  if (extension === '.pal') texts[name] = readFileSync(path, 'utf8')
  else assets.push(name)
}
if (!Object.keys(texts).length) throw Error('No Scape entries in ' + folder)
const bars = Number(values.bars ?? 0)
if (!Number.isFinite(bars) || bars < 0) throw Error('Give a non-negative bar position.')
const signals = { bars, bar: bars % 1, beat: (bars * 4) % 1, step: Math.floor(bars * 16) % 16 }
const inventory = inspect(texts, signals, assets)
const name = values.entry
if (name && !inventory.entries[name]) throw Error('Unknown entry ' + name)
if (values.export && !name) throw Error('Select an --entry to export.')
let result: unknown = inventory
if (name) {
  const reads = related(inventory, name, 'reads')
  result = {
    version: inventory.version,
    ...inventory.entries[name],
    dependencies: reads,
    consumers: related(inventory, name, 'usedBy'),
  }
  if (values.export) {
    const dir = resolve(values.export)
    if (existsSync(dir)) throw Error('Choose a new folder. The destination already exists.')
    const parts = [name, ...reads].map((key) => {
      const path = files.get(key)
      if (!path) throw Error('No file for ' + key)
      if (inventory.entries[key]?.fault) throw Error(key + ' needs repair.')
      return { path, file: relative(root, path), sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
    })
    mkdirSync(dir)
    for (const part of parts) {
      const target = join(dir, part.file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(part.path, target)
    }
    result = { version: inventory.version, entry: name, files: parts.map(({ file, sha256 }) => ({ file, sha256 })) }
  }
}
if (values.control || values.value !== undefined) {
  if (name || !values.control || values.value === undefined)
    throw Error('Use --control and --value together without --entry.')
  result = propose(texts, values.control, Number(values.value), values.shared ? 'shared' : 'local', signals)
}
process.stdout.write(JSON.stringify(result, null, 2) + '\n')
