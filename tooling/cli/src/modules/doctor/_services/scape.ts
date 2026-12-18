import { createHash } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readContent, runGit } from '../../../deps.ts'
import { SourceFailure, dirtyLines, readSource, type PackedRow } from '../../release/_services/source.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { findScape, readFiles, readHeader, readProjectFile, selectionPaths } from '../../scape/_repo/folder.ts'
import type { Read, RepoFact, ScapeFacts } from '../_domain/checks.ts'

const isDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true

/**
 * The root of the Scape to check. With a folder argument, a folder with no Scape is a fault. With no folder
 * argument and no Scape around the current folder, there is nothing to check.
 */
export function locateScape(cwd: string, folder?: string): Read<string> | undefined {
  if (folder === undefined) {
    try {
      return { value: findScape(cwd) }
    } catch {
      return undefined
    }
  }
  const path = resolve(cwd, folder)
  if (!isDir(path)) return { fault: `There is no folder at ${path}. Give the folder of a Scape.` }
  try {
    return { value: findScape(path) }
  } catch (error) {
    return { fault: reason(error) }
  }
}

/**
 * True when a line `remote.<name>.promisor <value>` of `git config --get-regexp` holds a true value as Git reads it:
 * no value, `true`, `yes` or `on` in any case, or a number that is not 0.
 */
function promisorTrue(line: string): boolean {
  const match = /^remote\..*\.promisor(?: (.*))?$/.exec(line)
  if (!match) return false
  const value = match[1]
  if (value === undefined) return true
  if (/^(true|yes|on)$/i.test(value)) return true
  return /^-?\d+$/.test(value) && Number(value) !== 0
}

/**
 * True when the clone is partial (`git clone --filter`): its config names a promisor remote, or the extension of an
 * older Git. It reads the config of the repository through the reader of the tool; it fetches nothing.
 */
async function isPartial(root: string): Promise<boolean> {
  try {
    const out = await runGit(root, [
      'config',
      '--local',
      '--get-regexp',
      '^(remote\\..*\\.promisor|extensions\\.partialclone)$',
    ])
    return out
      .toString('utf8')
      .split('\n')
      .some((line) => /^extensions\.partialclone \S/.test(line) || promisorTrue(line))
  } catch {
    // Git ends with exit code 1 when no such setting is there.
    return false
  }
}

/**
 * The rows that a package of the folder holds now: path, SHA-256 and size of each selected file. `doctor` makes no
 * package, so it reads the files that `sign` would pack (with the same limits) and gives the same rows to the check.
 */
function folderRows(root: string): PackedRow[] {
  return [...readFiles(root, selectionPaths(root))].map(([path, bytes]) => [
    path,
    'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    bytes.byteLength,
  ])
}

/**
 * The Git repository of the Scape, with the same reader and the same texts as `xpscapes sign`: is there a
 * repository, is the Scape folder its top, is there a commit, can a release hold its tree, and does the folder hold
 * the last commit as it is (S6 in the guide docs/tooling/cli.md, 'What `sign` refuses': the tool compares the bytes
 * itself, as `git status` does not).
 */
async function readRepository(root: string): Promise<RepoFact> {
  try {
    const source = await readSource(root, folderRows(root))
    return {
      state: 'ok',
      sourceTree: source.sourceTree,
      dirty: dirtyLines(source.dirty, Infinity).map((line) => line.trimStart()),
      partial: await isPartial(root),
    }
  } catch (error) {
    if (!(error instanceof SourceFailure)) return { state: 'error', reason: reason(error) }
    const { problem } = error
    switch (problem.state) {
      case 'missing-git':
        return { state: 'missing' }
      case 'none':
      case 'empty':
        return { state: problem.state }
      case 'nested':
        return { state: 'nested', top: problem.top }
      default:
        return { state: 'error', reason: error.message }
    }
  }
}

/** Folders that the count skips: the files of Git and installed programs. A package never holds them. */
const SKIPPED = new Set(['.git', 'node_modules'])

/**
 * Each file in the Scape folder that a package leaves out, as a path from the root. The walk skips `.git`,
 * `node_modules` and `releases/`, and it does not follow a link.
 */
function leftOut(root: string): string[] {
  const selected = new Set(selectionPaths(root))
  const out: string[] = []
  const walk = (folder: string, prefix: string) => {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = prefix + item.name
      if (SKIPPED.has(item.name) || path === 'releases') continue
      if (item.isDirectory()) walk(join(folder, item.name), path + '/')
      else if (!selected.has(path)) out.push(path)
    }
  }
  walk(root, '')
  return out.toSorted()
}

function attempt<T>(read: () => T): Read<T> {
  try {
    return { value: read() }
  } catch (error) {
    return { fault: reason(error) }
  }
}

/** Reads the facts of a Scape folder. It changes nothing. */
export async function readScapeFacts(root: string): Promise<ScapeFacts> {
  return {
    root,
    header: attempt(() => readHeader(root)),
    content: attempt(() => {
      const { texts, assets } = readContent(join(root, 'content'))
      return { texts: { ...texts }, assets }
    }),
    plugins: isDir(join(root, 'plugins')),
    leftOut: attempt(() => leftOut(root)),
    project: attempt(() => readProjectFile(root)),
    git: await readRepository(root),
  }
}
