import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readContent } from '../../../deps.ts'
import { sourceCommit } from '../../release/_services/source.ts'
import { reason } from '../../shared/_domain/failure.ts'
import { findScape, readHeader, readProjectFile, selectionPaths } from '../../scape/_repo/folder.ts'
import type { Read, RepoFact, ScapeFacts } from '../_domain/checks.ts'
import { findProgram, start } from './probe.ts'

type Vars = Readonly<Record<string, string | undefined>>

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

const firstLine = (text: string) => text.split(/\r?\n/, 1)[0] ?? ''

const real = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * The Git repository of the Scape, with the same questions that `xpscapes sign` asks: is there a repository, is
 * the Scape folder its top, is there a commit, and which packed files differ from that commit. The last question
 * goes to the function of `xpscapes sign` itself: `git status` does not show a file that Git ignores or a file
 * that Git assumes unchanged, and it shows files that a package leaves out.
 */
async function readRepository(root: string, vars: Vars): Promise<RepoFact> {
  const program = findProgram('git', vars)
  const git = (...args: string[]) => start(program, ['-C', root, ...args], vars)
  const top = git('rev-parse', '--show-toplevel')
  if (!top) return { state: 'missing' }
  const folder = top.stdout.trim()
  if (top.status !== 0 || !folder) return { state: 'none' }
  if (real(folder) !== real(root)) return { state: 'nested', top: folder }
  if (git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}')?.status !== 0) return { state: 'empty' }
  try {
    const { changed } = await sourceCommit(root, vars, selectionPaths(root))
    return { state: 'ok', changed }
  } catch (error) {
    return { state: 'error', reason: firstLine(reason(error)) }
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
export async function readScapeFacts(root: string, vars: Vars): Promise<ScapeFacts> {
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
    git: await readRepository(root, vars),
  }
}
