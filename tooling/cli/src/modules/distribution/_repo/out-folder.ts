import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Failure } from '../../shared/_domain/failure.ts'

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
 * the tools replace a result, because a new build of the same version replaces the old set. All the files are
 * written first under hidden names and then renamed, so a failure leaves no part of the new set.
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
  const parts: string[] = []
  try {
    for (const file of files) {
      const part = join(dir, `.${file.name}.${randomBytes(8).toString('hex')}.part`)
      writeFileSync(part, file.data, { flag: 'wx', mode: 0o644 })
      parts.push(part)
      chmodSync(part, 0o644)
    }
    // A rename replaces a link itself and never writes through it.
    for (const [at, part] of parts.entries()) renameSync(part, targets[at]!)
  } catch (error) {
    for (const part of parts) rmSync(part, { force: true })
    throw error
  }
  return targets
}
