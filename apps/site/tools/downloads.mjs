import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { cliFilename, cliRelease } from '../src/modules/downloads/_domain/downloads.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const folder = join(root, 'apps/site/public/cli')
const build = join(root, 'tooling/cli/build.ts')
const manifest = 'xpscapes-cli.json'
// This directory is exclusively generated. Never reuse a bundle from a previous branch.
rmSync(folder, { recursive: true, force: true })
if (existsSync(build)) {
  const tmp = mkdtempSync(join(tmpdir(), 'xpscapes-build-'))
  try {
    execFileSync(process.execPath, [build, '--out', tmp], { cwd: root, stdio: 'inherit' })
    const metadata = JSON.parse(readFileSync(join(tmp, manifest), 'utf8'))
    const file = cliFilename(metadata)
    const bytes = readFileSync(join(tmp, file))
    const sum = readFileSync(join(tmp, file + '.sha256'), 'utf8')
    const checked = cliRelease(metadata, bytes, sum)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, file), bytes)
    writeFileSync(join(folder, file + '.sha256'), sum)
    writeFileSync(join(folder, manifest), JSON.stringify(checked))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
