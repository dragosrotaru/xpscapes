import { execFileSync } from 'node:child_process'
import { pack, fileRole } from '../packages/scape-core/src/modules/package/_domain/package.ts'
import { examine, packageFile, selection, change } from '../apps/site/src/modules/explore/_services/inspect.ts'
// Run from the project root. Never execute code taken from a Scape branch.
const git = (args, more = {}) => execFileSync('git', args, { maxBuffer: 128 * 1024 * 1024, ...more })
const refs = git(['for-each-ref', '--format=%(refname:strip=4) %(objectname)', 'refs/remotes/origin/scape/'])
  .toString()
  .trim()
  .split('\n')
  .filter(Boolean)
if (!refs.length) throw Error('No Scape branches found. Fetch the origin/scape branches first.')
for (const line of refs) {
  const [name, head] = line.split(' ')
  const rows = git([
    'ls-tree',
    '-rlz',
    head,
    '--',
    'content',
    'scape.pal',
    'harness/screens',
    'apps/player/screens',
    'public/screens',
  ])
    .toString()
    .split('\0')
    .filter(Boolean)
    .map((r) => {
      const [info, path] = r.split('\t')
      const [, type, id, size] = info.split(/ +/)
      return { path, type, id, size: Number(size) }
    })
  const report = {
    name,
    head: head.slice(0, 10),
    custom: rows.filter((r) => r.path.includes('screens/')).length,
    omitted: [],
  }
  try {
    const inc = rows.filter((r) => {
      if (!r.path.startsWith('content/') && r.path !== 'scape.pal') return false
      try {
        fileRole(r.path)
        return r.type === 'blob'
      } catch {
        report.omitted.push(r.path)
        return false
      }
    })
    if (inc.reduce((n, r) => n + r.size, 0) > 110 * 1024 * 1024) throw Error('large')
    const data = git(['cat-file', '--batch'], { input: inc.map((r) => r.id + '\n').join('') })
    let pos = 0
    const files = new Map(
      inc.map((r) => {
        const start = data.indexOf(10, pos) + 1
        pos = start + r.size + 1
        return [r.path, data.subarray(start, pos - 1)]
      }),
    )
    const pkg = await pack(files)
    const source = { file: packageFile(pkg.data), pin: pkg.id }
    const view = await examine(source)
    const entries = view.content.entries
    report.entries = entries.length
    report.assets = view.content.assets.length
    report.faults = entries
      .filter((e) => e.fault || e.missing.length)
      .map((e) => [e.name, e.fault, e.missing])
      .slice(0, 2)
    const controls = entries.flatMap((e) => e.controls).filter((c) => Number.isFinite(c.current))
    report.controls = controls.length
    report.shared = controls.filter((c) => c.shared).length
    const c = controls.find((c) => c.shared) ?? controls.find((c) => c.max > c.min)
    if (c) {
      const part = await selection(source, c.entry)
      report.reuse = part.paths.length
      const value = c.current > c.min ? c.min : c.max
      const edit = { kind: 'control', id: c.id, mode: 'local', value }
      const update = await change(source, edit)
      report.edited = update.detail.path
    }
  } catch (e) {
    report.problem = e.message.slice(0, 150)
  }
  console.log(JSON.stringify(report))
}
