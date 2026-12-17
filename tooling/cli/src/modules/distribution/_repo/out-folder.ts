import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Failure, reason } from '../../shared/_domain/failure.ts'

/** The folder that receives the download. A build writes the files of one version here, and only these. */

/** Refuses a folder that cannot be made: the path or a folder above it is a file. Nothing is written. */
export function checkOutFolder(dir: string): void {
  for (let path = dir; ; path = dirname(path)) {
    const stat = statSync(path, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isDirectory()) throw new Failure(`${path} is not a folder. Give --out a folder.`)
      return
    }
    if (dirname(path) === path) return
  }
}

export type OutFile = { name: string; data: Uint8Array }

/**
 * Puts the files into the folder. Each file replaces an older file of the same name: this is the one place where
 * the tools replace a result, because a new build of the same version replaces the old set.
 *
 * All the files are written first under hidden names. Then each older file moves to a backup name, and the new
 * files go in, the first file of the list last. On any error the backups go back, so the folder holds the whole
 * older set again and no part of the new set. On success the backups are removed.
 */
export function placeFiles(dir: string, files: readonly OutFile[]): string[] {
  checkOutFolder(dir)
  mkdirSync(dir, { recursive: true })
  const targets = files.map((file) => join(dir, file.name))
  for (const target of targets) {
    const stat = lstatSync(target, { throwIfNoEntry: false })
    if (stat && !stat.isFile() && !stat.isSymbolicLink())
      throw new Failure(`${target} is not a plain file. Move it away and build again.`)
  }
  const hidden = (name: string, kind: string) => join(dir, `.${name}.${randomBytes(8).toString('hex')}.${kind}`)
  const parts: string[] = []
  const backups = new Map<string, string>()
  const placed: string[] = []
  try {
    for (const file of files) {
      const part = hidden(file.name, 'part')
      writeFileSync(part, file.data, { flag: 'wx', mode: 0o644 })
      parts.push(part)
      chmodSync(part, 0o644)
    }
    // A rename moves a link itself and never writes through it.
    for (const [at, target] of targets.entries()) {
      if (!lstatSync(target, { throwIfNoEntry: false })) continue
      const backup = hidden(files[at]!.name, 'old')
      renameSync(target, backup)
      backups.set(target, backup)
    }
    for (let at = targets.length - 1; at >= 0; at--) {
      renameSync(parts[at]!, targets[at]!)
      placed.push(targets[at]!)
    }
  } catch (error) {
    for (const target of placed) if (!backups.has(target)) rmSync(target, { force: true })
    const stuck: string[] = []
    for (const [target, backup] of backups) {
      try {
        renameSync(backup, target)
      } catch {
        stuck.push(`${backup} (the older ${target})`)
      }
    }
    for (const part of parts) rmSync(part, { force: true })
    if (stuck.length)
      throw new Failure(`${reason(error)} The older files did not go back. Move them back: ${stuck.join(', ')}.`)
    throw error
  }
  for (const backup of backups.values()) rmSync(backup, { force: true })
  return targets
}
