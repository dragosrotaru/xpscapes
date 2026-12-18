import {
  treeId,
  TREE_ID,
  TreeFault,
  showPath,
  type TreeEntry,
} from '../../../../../../packages/protocol/src/modules/release/_domain/tree.ts'
import {
  packageAgainstSource,
  type unpack,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/package.ts'
import { ArchiveFault } from '../_domain/tar-fault.ts'
import { comparisonText } from '../_domain/report.ts'
import { archiveEntries } from './git-archive.ts'

function commonPrefix(entries: TreeEntry[]) {
  const first = entries[0]?.path
  if (!first) return
  const n = first.indexOf(47)
  if (n <= 0) return
  const prefix = first.subarray(0, n + 1)
  if (entries.every(({ path }) => prefix.every((b, i) => path[i] === b))) return showPath(first.subarray(0, n))
}

// Only the verified release supplies the expected ID. An archive comment is information only.
export async function compareArchive(
  file: File,
  expected: string,
  commit: string,
  signal?: AbortSignal,
  progress?: (percent: number) => void,
  rows?: Awaited<ReturnType<typeof unpack>>['rows'],
) {
  if (!TREE_ID.test(expected)) throw Error('Check a release with a signed source tree ID first.')
  let dot = false
  try {
    const { entries, comment } = await archiveEntries(file, signal, progress)
    dot = entries.some(({ path }) => path[0] === 46 && path[1] === 47)
    const actual = await treeId(entries)
    signal?.throwIfAborted()
    const message = comparisonText(
      actual,
      expected,
      commit,
      comment,
      actual === expected ? undefined : commonPrefix(entries),
    )
    const matches = actual === expected
    const packageCheck = matches && rows ? packageAgainstSource(rows, entries) : null
    return { matches, message, packageCheck }
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof ArchiveFault || error instanceof TreeFault))
      throw Error('The browser could not read the source archive. Select the file again.', { cause: error })
    const prefix =
      error.code === 'dot-part' && dot ? ' Use git archive to make a copy without ./ at the start of the paths.' : ''
    const format =
      error.code === 'unicode'
        ? ' Try a browser with Unicode 16 support.'
        : error instanceof TreeFault
          ? ' The release format cannot contain these entries.'
          : ''
    throw Error('This archive cannot be checked. ' + error.text + format + prefix, { cause: error })
  }
}
