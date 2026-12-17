/** CLI tool reporting the 4-class Scape file inventory (entry, media, author, program). */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ROOT } from '@xpscapes/scape-core/scape/content'
import { classifyScapeFiles, inventoryDirectory } from '@xpscapes/scape-core/scape/inventory'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    branches: { type: 'boolean' },
  },
})

if (values.branches) {
  const refs = execFileSync(
    'git',
    ['for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/remotes/origin/scape/'],
    { cwd: ROOT, encoding: 'utf8' },
  )
    .trim()
    .split('\n')
    .filter(Boolean)

  const branches = refs.map((line) => {
    const [branch, head] = line.split(' ')
    const files = execFileSync(
      'git',
      [
        'ls-tree',
        '-r',
        '-z',
        '--name-only',
        head!,
        '--',
        'scape.pal',
        'content',
        'author',
        'public/screens',
        'harness/screens',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean)
    const inv = classifyScapeFiles(files)
    return {
      branch,
      head,
      counts: {
        entry: inv.entry.length,
        media: inv.media.length,
        author: inv.author.length,
        program: inv.program.length,
      },
      ...inv,
    }
  })

  process.stdout.write(
    JSON.stringify(
      {
        branches,
        programBranches: branches.filter((b) => b.hasProgram).map((b) => b.branch),
      },
      null,
      2,
    ) + '\n',
  )
} else {
  const [folder = ROOT] = positionals
  if (positionals.length > 1) throw Error('Give at most one checkout folder.')
  const target = resolve(folder)
  const inv = inventoryDirectory(target)
  process.stdout.write(
    JSON.stringify(
      {
        root: target,
        counts: {
          entry: inv.entry.length,
          media: inv.media.length,
          author: inv.author.length,
          program: inv.program.length,
        },
        ...inv,
      },
      null,
      2,
    ) + '\n',
  )
}
