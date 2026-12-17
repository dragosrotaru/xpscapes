/**
 * Makes the download of the xpscapes tool. Run it from the root of the repository:
 *
 *   node tooling/cli/build.ts [--out <folder>]
 *
 * The work is in src/modules/distribution/download.ts.
 */
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { makeDownload } from './src/modules/distribution/download.ts'

const USAGE = `node tooling/cli/build.ts [--out <folder>]

Writes three files into the folder (default tooling/cli/dist): xpscapes-cli-<version>.tgz, its SHA-256
digest in xpscapes-cli-<version>.tgz.sha256, and xpscapes-cli.json for the website. A relative folder is
relative to the working folder. An older set of the same version is replaced. After a failure the folder
holds the older set as it was.`

const oneLine = (message: string) => message.replace(/\s*\n\s*/g, ' ').trim()

try {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: false,
    strict: true,
  })
  if (values.help) process.stdout.write(USAGE + '\n')
  else {
    if (values.out === '') throw Error('Give --out a folder.')
    const out = values.out === undefined ? join(import.meta.dirname, 'dist') : resolve(values.out)
    const result = await makeDownload(out)
    for (const warning of result.warnings) process.stderr.write(oneLine(warning) + '\n')
    process.stdout.write([...result.files, `${result.bytes} bytes`, `sha256 ${result.sha256}`].join('\n') + '\n')
  }
} catch (error) {
  process.stderr.write(oneLine(error instanceof Error ? error.message : String(error)) + '\n')
  process.exitCode = 1
}
