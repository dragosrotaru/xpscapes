import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT } from '../../deps.ts'
import { VERSION } from '../../version.ts'
import { sha256Hex, utf8 } from '../shared/_domain/bytes.ts'
import { Failure, reason } from '../shared/_domain/failure.ts'
import { jsonText, readLimited } from '../shared/_services/files.ts'
import { INDEX_FILE, archiveName, digestLine, downloadIndex, packageJson } from './_domain/layout.ts'
import { checkOutFolder, placeFiles } from './_repo/out-folder.ts'
import { readTree } from './_repo/tree.ts'
import { bundle } from './_services/bundle.ts'
import { buildPages } from './_services/player.ts'
import { tarGzip, type TarEntry } from './_services/tar.ts'
import { keepingLogger } from './_services/logger.ts'

/**
 * The download of the tool: one archive that a person installs with `npm install -g`, and that runs with no
 * other file of this repository. It holds one bundled program, the built pages of the player and a README.
 */

export type Download = {
  /** The archive, its digest file and the description for the website, in this order. */
  files: string[]
  sha256: string
  bytes: number
  /** The warnings of Vite. The build gives them only on success, so a failure prints one line. */
  warnings: string[]
}

const README = join(ROOT, 'tooling', 'cli', 'README.md')
const MAX_README = 64 * 1024
const MAX_BUNDLE = 32 * 1024 * 1024

/** Builds the download in a temporary folder, then puts its three files into `outDir`. */
export async function makeDownload(outDir: string): Promise<Download> {
  checkOutFolder(outDir)
  const work = mkdtempSync(join(tmpdir(), 'xpscapes-download-'))
  const logger = keepingLogger()
  try {
    const program = join(work, 'xpscapes.mjs')
    await bundle(program, logger)
    const player = join(work, 'player')
    await buildPages(player, { logger, forDownload: true })
    const entries: TarEntry[] = [
      { path: 'package/package.json', data: utf8(jsonText(packageJson(VERSION))), mode: 0o644 },
      { path: 'package/README.md', data: readLimited(README, MAX_README, 'README'), mode: 0o644 },
      { path: 'package/bin/xpscapes.mjs', data: readLimited(program, MAX_BUNDLE, 'bundle'), mode: 0o755 },
      ...readTree(player).map((file) => ({
        path: 'package/player/' + file.path,
        data: file.data,
        mode: 0o644 as const,
      })),
    ]
    const archive = tarGzip(entries)
    const sha256 = sha256Hex(archive)
    const name = archiveName(VERSION)
    const files = placeFiles(outDir, [
      { name, data: archive },
      { name: name + '.sha256', data: utf8(digestLine(sha256, name)) },
      { name: INDEX_FILE, data: utf8(jsonText(downloadIndex(VERSION, sha256, archive.byteLength))) },
    ])
    return { files, sha256, bytes: archive.byteLength, warnings: logger.lines }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(`The download was not made: ${reason(error)}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
