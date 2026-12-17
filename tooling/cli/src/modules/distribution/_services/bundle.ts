import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Logger, Plugin } from 'vite'
import { ROOT } from '../../../deps.ts'
import { text, utf8 } from '../../shared/_domain/bytes.ts'
import { Failure, reason } from '../../shared/_domain/failure.ts'
import { readLimited, writeNew } from '../../shared/_services/files.ts'
import { foreignImports, scanImports, withShebang } from '../_domain/imports.ts'
import { firstLine } from './logger.ts'
import { loadVite } from './vite.ts'

/** The largest bundle that the tool accepts. The bundle is near 1 MB. */
const MAX_BUNDLE = 32 * 1024 * 1024
const OUTPUT = 'xpscapes.mjs'

const VITE_LOADER = join(import.meta.dirname, 'vite.ts')
const NO_VITE = join(import.meta.dirname, 'no-vite.ts')

/**
 * A plugin that puts [[no-vite.ts]] in place of [[vite.ts]]. The loader of Vite needs an import with a computed
 * name and `createRequire`, and the bundle must hold neither. An installed tool has no Vite anyway.
 */
const withoutVite: Plugin = {
  name: 'xpscapes-without-vite',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    const found = await this.resolve(source, importer, { ...options, skipSelf: true })
    return found?.id === VITE_LOADER ? NO_VITE : null
  },
}

/**
 * Checks the code of the bundle and gives the program with its first line. The program can import only the
 * built-in modules of Node, each by its name. An import with a computed name, a `require` of the bundler and
 * `createRequire` can load any file, for example from a `node_modules` folder above the install folder of the
 * tool, so each one is refused.
 */
export function checkProgram(code: string, root: string): string {
  const scan = scanImports(code)
  const foreign = foreignImports(scan)
  if (foreign.length)
    throw new Failure(`The bundle imports ${foreign.join(', ')}. The tool can import only the modules of Node.`)
  if (scan.computed.length)
    throw new Failure(
      `The bundle imports a module with a computed name: ${scan.computed.join(', ')}. Give each module by its name.`,
    )
  if (scan.loaders.length)
    throw new Failure(
      `The bundle makes a CommonJS loader: ${[...new Set(scan.loaders)].join(', ')}. Remove the CommonJS module that needs it.`,
    )
  // The installed tool must not find this checkout through a path in its code.
  if (code.includes(root))
    throw new Failure(`The bundle holds the path ${root}. Find each path from import.meta.dirname instead.`)
  try {
    return withShebang(code)
  } catch (error) {
    throw new Failure(reason(error))
  }
}

/**
 * Bundles the command-line tool into one ES module for Node 24 at `outFile` (a new file, mode 0755). The bundle
 * holds the code of every command and of the shared code. It imports only the built-in modules of Node, each by
 * its name: see `checkProgram`.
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
        plugins: [withoutVite],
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
    writeNew(outFile, utf8(checkProgram(code, ROOT)), 0o755)
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}
