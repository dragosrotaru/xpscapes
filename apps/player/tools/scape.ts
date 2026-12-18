/** A file-only client of the same inspection and edit functions as the board. */
import { parseArgs } from 'node:util'
import { existsSync, readFileSync, copyFileSync, mkdirSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { CONTENT, ROOT, readContent, readScape } from '@xpscapes/scape-core/scape/content'
import { inventoryDirectory } from '@xpscapes/scape-core/scape/inventory'
import { closure, inspect, related } from '@xpscapes/scape-core/scape/inspect'
import { closureId, WRITE_VERSION } from '@xpscapes/scape-core/closure'
import { usage } from '@xpscapes/scape-core/scape/capabilities'
import { propose } from '@xpscapes/scape-core/scape/edit'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    entry: { type: 'string' },
    control: { type: 'string' },
    value: { type: 'string' },
    shared: { type: 'boolean' },
    bars: { type: 'string' },
    export: { type: 'string' },
    inventory: { type: 'boolean' },
  },
})
if (values.inventory) {
  if (values.entry || values.control || values.value !== undefined || values.export)
    throw Error('Use --inventory by itself.')
  const [folder = ROOT] = positionals
  if (positionals.length > 1) throw Error('Give at most one checkout folder.')
  const checkout = resolve(folder)
  process.stdout.write(JSON.stringify({ root: checkout, ...inventoryDirectory(checkout) }, null, 2) + '\n')
  process.exit(0)
}
if (values.export && (values.control || values.value !== undefined))
  throw Error('Use export separately from an edit preview.')
const [folder = CONTENT] = positionals
if (positionals.length > 1) throw Error('Give at most one content folder.')
const root = resolve(folder)
const { texts, files, assets, media } = readContent(root)
const manifest = existsSync(join(dirname(root), 'scape.pal')) ? readScape(dirname(root)) : undefined
const language = manifest?.language ?? 1
const detected = usage(texts, language, media.values())
if (!Object.keys(texts).length) throw Error('No Scape entries in ' + folder)
const bars = Number(values.bars ?? 0)
if (!Number.isFinite(bars) || bars < 0) throw Error('Give a non-negative bar position.')
const signals = { bars, bar: bars % 1, beat: (bars * 4) % 1, step: Math.floor(bars * 16) % 16 }
const inventory = inspect(texts, signals, assets, language)
const name = values.entry
if (name && !inventory.entries[name]) throw Error('Unknown entry ' + name)
if (values.export && !name) throw Error('Select an --entry to export.')
let result: unknown = { ...manifest, language, detected, ...inventory }
if (name) {
  const reads = related(inventory, name, 'reads')
  const needs = closure(inventory, name, assets)
  const records = Object.fromEntries(
    needs.files.map((file) => {
      const path = files.get(file)!
      const digest = 'sha256:' + createHash('sha256').update(readFileSync(path)).digest('hex')
      return [file, { digest, extension: extname(path) }]
    }),
  )
  // Both versions of the part ID. `closure` is the version that a new record holds. Version 2 gives no ID to
  // a part with a text that does not read: this tool also shows an entry with a fault, so it prints null then.
  const selected = { root: name, closure: needs, texts, language, files: records }
  const closures = { 1: await closureId(1, selected), 2: await closureId(2, selected).catch(() => null) }
  // `context` and `signals` are what the receiving Scape must give: the export does not copy them.
  const receiver = { closure: closures[WRITE_VERSION], closures, context: needs.context, signals: needs.signals }
  result = {
    language,
    version: inventory.version,
    ...inventory.entries[name],
    dependencies: reads,
    consumers: related(inventory, name, 'usedBy'),
    ...receiver,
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
    result = {
      language,
      requires: manifest?.requires ?? [],
      version: inventory.version,
      entry: name,
      files: parts.map(({ file, sha256 }) => ({ file, sha256 })),
      ...receiver,
    }
  }
}
if (values.control || values.value !== undefined) {
  if (name || !values.control || values.value === undefined)
    throw Error('Use --control and --value together without --entry.')
  result = propose(texts, values.control, Number(values.value), values.shared ? 'shared' : 'local', signals, language)
}
process.stdout.write(JSON.stringify(result, null, 2) + '\n')
