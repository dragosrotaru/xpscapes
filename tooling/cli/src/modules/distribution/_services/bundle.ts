import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Logger } from 'vite'
import { ROOT } from '../../../deps.ts'
import { text, utf8 } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { readLimited, writeNew } from '../../shared/_services/files.ts'
import { foreignImports, scanImports, withShebang } from '../_domain/imports.ts'
import { firstLine, loadVite } from './vite.ts'

/** The largest bundle that the tool accepts. The bundle is near 1 MB. */
const MAX_BUNDLE = 32 * 1024 * 1024
const OUTPUT = 'xpscapes.mjs'

/**
 * Bundles the command-line tool into one ES module for Node 24 at `outFile` (a new file, mode 0755). The bundle
 * holds the code of every command and of the shared code. It imports only the built-in modules of Node.
 *
 * A dynamic import with an expression in place of a module name stays as it is: Node finds its module when the
 * program runs. The tool uses one to load Vite in a checkout.
 */
export async function bundle(outFile: string, logger?: Logger): Promise<void> {
  const tool = join(ROOT, 'tooling', 'cli')
  const entry = join(tool, 'src', 'bin.ts')
  if (!existsSync(entry)) throw new Failure('Only a checkout of the project can bundle the tool.')
  const vite = await loadVite(join(ROOT, 'apps', 'player'))
  if (!vite) throw new Failure('Vite is not installed. Run pnpm install in the project folder.')
  const outDir = mkdtempSync(join(tmpdir(), 'xpscapes-bundle-'))
  try {
    try {
      await vite.build({
        root: tool,
        configFile: false,
        publicDir: false,
        logLevel: 'warn',
        ...(logger ? { customLogger: logger } : {}),
        ssr: { noExternal: true, target: 'node' },
        build: {
          ssr: entry,
          outDir,
          emptyOutDir: true,
          target: 'node24',
          minify: false,
          copyPublicDir: false,
          rolldownOptions: {
            // The bundler names each module in a comment, relative to this folder. A fixed folder gives the same
            // bytes from any working folder.
            cwd: tool,
            output: { format: 'es', entryFileNames: OUTPUT, codeSplitting: false },
          },
        },
      })
    } catch (error) {
      throw new Failure(`The tool cannot be bundled: ${firstLine(reason(error))}`)
    }
    const files = readdirSync(outDir, { recursive: true })
    if (files.length !== 1 || files[0] !== OUTPUT)
      throw new Failure(`The bundle is more than one file: ${files.join(', ')}. Load each command with import().`)
    const code = text(readLimited(join(outDir, OUTPUT), MAX_BUNDLE, 'bundle'))
    const foreign = foreignImports(scanImports(code))
    if (foreign.length)
      throw new Failure(`The bundle imports ${foreign.join(', ')}. The tool can import only the modules of Node.`)
    // The installed tool must not find this checkout through a path in its code.
    if (code.includes(ROOT))
      throw new Failure(`The bundle holds the path ${ROOT}. Find each path from import.meta.dirname instead.`)
    let program: string
    try {
      program = withShebang(code)
    } catch (error) {
      throw new Failure(reason(error))
    }
    writeNew(outFile, utf8(program), 0o755)
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}
