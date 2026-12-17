import { existsSync, readFileSync } from 'node:fs'
import { cliFilename } from './downloads'

// tools/downloads.mjs writes this only after it checks the archive and checksum.
export function cliDownload() {
  const path = 'public/cli/xpscapes-cli.json'
  if (!existsSync(path)) return null
  const { file, version, sha256 } = JSON.parse(readFileSync(path, 'utf8'))
  return {
    file: cliFilename({ name: 'xpscapes-cli', file, version }),
    version: String(version),
    sha256: String(sha256),
  }
}
