/**
 * Bundles the XP SCAPES Vault local companion daemon into a self-contained single-file ESM
 * for Node 24, copies the static Vault UI assets, and (unless `--no-node-binary` is passed)
 * stages the host Node 24+ binary as a Tauri v2 `externalBin` sidecar.
 *
 * Usage:
 *   pnpm --dir apps/vault build:daemon
 *   node apps/vault/build-daemon.ts [--out <dir>] [--no-node-binary] [--target <triple>]
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build as viteBuild, type Logger } from 'vite'
import { injectViewerHandoff } from './src/lib/viewer-handoff.ts'

export const VAULT_DIR = import.meta.dirname
export const REPO_ROOT = resolve(VAULT_DIR, '..', '..')
export const DEFAULT_OUT_DIR = join(VAULT_DIR, 'desktop', 'src-tauri')
export const DAEMON_FILENAME = 'vault-daemon.mjs'
export const MANIFEST_FILENAME = 'daemon-manifest.json'
export const REQUIRED_UI_FILES = ['index.html', 'app.js', 'qr.js', 'styles.css'] as const
export const VIEWER_FILENAME = 'viewer.html'
export const SHEBANG = '#!/usr/bin/env node'

const MAX_BUNDLE_BYTES = 32 * 1024 * 1024
const TARGET_TRIPLE_RE = /^[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_-]+$/

export type BundleImportScan = {
  readonly names: string[]
  readonly computed: string[]
  readonly loaders: string[]
}

export type DaemonManifest = {
  readonly version: string
  readonly targetTriple: string
  readonly daemonSha256: string
  readonly nodeSha256: string | null
  readonly uiFiles: readonly string[]
}

export type BuildVaultDaemonOptions = {
  readonly outDir?: string
  readonly includeNodeBinary?: boolean
  readonly targetTriple?: string
  readonly nodeExecPath?: string
  readonly logger?: Logger
}

export type BuildVaultDaemonResult = {
  readonly outDir: string
  readonly daemonPath: string
  readonly uiDir: string
  readonly manifestPath: string
  readonly nodeBinaryPath: string | null
  readonly daemonBytes: number
  readonly manifest: DaemonManifest
}

const STATIC_IMPORT = /^[ \t]*(?:import|export)\b[^;'"`]*?\bfrom\s*(["'])([^"'\n]*)\1/gm
const BARE_IMPORT = /^[ \t]*import\s*(["'])([^"'\n]*)\1/gm
const REQUIRE_CALL = /(?<![.\w$])(?:__)?require\s*\(\s*(?:(["'`])([^"'`\n]*)\1\s*\)|([^)]*)\))/g
const DYNAMIC_IMPORT = /(?<![.\w$])import\s*\(\s*(?:(["'`])([^"'`\n]*)\1\s*[,)]|([^)]*)\))/g
const CJS_LOADER = /(?<![\w$])(?:__require|createRequire)\b/g

/**
 * Scans a bundled ESM file for static imports, dynamic imports, CommonJS `require` calls,
 * and CommonJS loaders (`__require`, `createRequire`).
 */
export function scanBundleImports(code: string): BundleImportScan {
  const names = new Set<string>()
  const computed: string[] = []
  for (const pattern of [STATIC_IMPORT, BARE_IMPORT]) {
    for (const match of code.matchAll(pattern)) {
      if (match[2] !== undefined) names.add(match[2])
    }
  }
  for (const pattern of [REQUIRE_CALL, DYNAMIC_IMPORT]) {
    for (const match of code.matchAll(pattern)) {
      const [, quote, name, expression] = match
      if (name !== undefined && !(quote === '`' && name.includes('${'))) {
        names.add(name)
      } else if (name !== undefined) {
        computed.push('`' + name + '`')
      } else if (expression?.trim()) {
        computed.push(expression.trim())
      }
    }
  }
  const loaders = [...code.matchAll(CJS_LOADER)].map((match) => match[0])
  return { names: [...names].toSorted(), computed, loaders }
}

/** Returns every imported module specifier that is not a `node:*` built-in. */
export function foreignBundleImports(scan: BundleImportScan): string[] {
  return scan.names.filter((name) => !name.startsWith('node:'))
}

/** Prepends a single `#!/usr/bin/env node` shebang line. */
export function withShebang(code: string): string {
  const body = code.replace(/^(?:#![^\n]*\n)+/, '')
  const out = `${SHEBANG}\n${body}`
  if (out.split(SHEBANG).length !== 2) {
    throw new Error(`Bundle contains ${SHEBANG} more than once.`)
  }
  return out
}

/**
 * Verifies that the bundled Vault daemon imports ONLY built-in `node:*` modules, contains no
 * computed imports or CommonJS loaders, and leaks no absolute checkout path.
 */
export function checkDaemonBundle(code: string, forbiddenRoots: readonly string[] = [REPO_ROOT, VAULT_DIR]): string {
  const scan = scanBundleImports(code)
  const foreign = foreignBundleImports(scan)
  if (foreign.length > 0) {
    throw new Error(
      `Vault daemon bundle imports non-builtin modules: ${foreign.join(', ')}. Only node:* built-ins are allowed.`,
    )
  }
  if (scan.computed.length > 0) {
    throw new Error(`Vault daemon bundle contains computed imports: ${scan.computed.join(', ')}.`)
  }
  if (scan.loaders.length > 0) {
    throw new Error(`Vault daemon bundle contains CommonJS loaders: ${[...new Set(scan.loaders)].join(', ')}.`)
  }
  for (const root of forbiddenRoots) {
    const normalized = root.replace(/\\/g, '/')
    if (code.includes(root) || code.includes(normalized)) {
      throw new Error(`Vault daemon bundle leaks checkout path ${root}. Resolve paths via import.meta.dirname or env.`)
    }
  }
  return withShebang(code)
}

/** Detects the Tauri v2 target triple for the given Node platform and architecture. */
export function detectTargetTriple(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin'
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin'
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-gnu'
  if (platform === 'linux' && arch === 'arm64') return 'aarch64-unknown-linux-gnu'
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc'
  if (platform === 'win32' && arch === 'arm64') return 'aarch64-pc-windows-msvc'
  throw new Error(`Unsupported host platform/arch for Tauri target triple: ${platform}/${arch}`)
}

function validateTargetTriple(triple: string): string {
  const clean = triple.trim()
  if (!TARGET_TRIPLE_RE.test(clean)) {
    throw new Error(`Invalid Tauri target triple: "${triple}".`)
  }
  return clean
}

function assertNode24(): void {
  const major = Number(process.versions.node.split('.')[0])
  if (!Number.isSafeInteger(major) || major < 24) {
    throw new Error(`Node 24+ is required to bundle the Vault daemon (found Node ${process.versions.node}).`)
  }
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', rejectHash)
    stream.on('end', () => resolveHash(hash.digest('hex')))
  })
}

function readVaultVersion(): string {
  const pkgPath = join(VAULT_DIR, 'package.json')
  const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error(`Missing version in ${pkgPath}.`)
  }
  return parsed.version.trim()
}

function copyUiDir(srcDir: string, destDir: string): string[] {
  if (!existsSync(srcDir) || !lstatSync(srcDir).isDirectory()) {
    throw new Error(`Vault UI directory not found at ${srcDir}.`)
  }
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })

  const copied: string[] = []
  const walk = (srcCurrent: string, destCurrent: string, relPrefix: string) => {
    for (const entry of readdirSync(srcCurrent, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      const srcPath = join(srcCurrent, entry.name)
      const destPath = join(destCurrent, entry.name)
      const relPath = relPrefix ? posix.join(relPrefix, entry.name) : entry.name
      const st = lstatSync(srcPath)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to copy symbolic link in Vault UI: ${relPath}`)
      }
      if (st.isDirectory()) {
        mkdirSync(destPath, { recursive: true })
        walk(srcPath, destPath, relPath)
      } else if (st.isFile()) {
        copyFileSync(srcPath, destPath)
        copied.push(relPath)
      }
    }
  }
  walk(srcDir, destDir, '')
  copied.sort()

  for (const required of REQUIRED_UI_FILES) {
    if (!copied.includes(required)) {
      throw new Error(`Required Vault UI asset missing: ${required}`)
    }
  }
  return copied
}

async function stageOfflineViewer(uiDir: string): Promise<boolean> {
  const viewerBuilderPath = join(VAULT_DIR, '..', 'player', 'tools', 'viewer.ts')
  if (!existsSync(viewerBuilderPath)) {
    return false
  }
  const mod = (await import(pathToFileURL(viewerBuilderPath).href)) as {
    readonly viewerHtml?: () => Promise<string>
  }
  if (typeof mod.viewerHtml !== 'function') {
    throw new Error(`Expected viewerHtml() export in ${viewerBuilderPath}.`)
  }
  const html = await mod.viewerHtml()
  if (!html.includes('<!doctype html>') || !html.endsWith('</body></html>')) {
    throw new Error('Generated offline viewer.html is empty or malformed.')
  }
  writeFileSync(join(uiDir, VIEWER_FILENAME), injectViewerHandoff(html), 'utf8')
  return true
}

/**
 * Bundles `apps/vault/src/server.ts` into `<outDir>/resources/vault-daemon.mjs`, copies
 * `apps/vault/ui/` into `<outDir>/resources/ui/` (and stages `viewer.html` when
 * `apps/player/tools/viewer.ts` is present), optionally copies the host Node 24+ binary
 * into `<outDir>/binaries/xpscapes-node-<triple>`, and writes `<outDir>/resources/daemon-manifest.json`.
 */
export async function buildVaultDaemon(options: BuildVaultDaemonOptions = {}): Promise<BuildVaultDaemonResult> {
  assertNode24()

  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR)
  const includeNodeBinary = options.includeNodeBinary ?? true
  const rawTriple = options.targetTriple ?? process.env.TAURI_ENV_TARGET_TRIPLE?.trim() ?? detectTargetTriple()
  const targetTriple = validateTargetTriple(rawTriple)
  const version = readVaultVersion()

  const entry = join(VAULT_DIR, 'src', 'server.ts')
  if (!existsSync(entry)) {
    throw new Error(`Vault server entrypoint not found at ${entry}.`)
  }

  const tempOutDir = mkdtempSync(join(tmpdir(), 'xpscapes-vault-daemon-'))
  try {
    await viteBuild({
      root: VAULT_DIR,
      configFile: false,
      publicDir: false,
      logLevel: 'warn',
      ...(options.logger ? { customLogger: options.logger } : {}),
      ssr: { noExternal: true, target: 'node' },
      build: {
        ssr: entry,
        outDir: tempOutDir,
        emptyOutDir: true,
        target: 'node24',
        minify: false,
        copyPublicDir: false,
        rolldownOptions: {
          // Fixed folder keeps module comments deterministic and prevents leaking absolute checkout paths.
          cwd: VAULT_DIR,
          output: { format: 'es', entryFileNames: DAEMON_FILENAME, codeSplitting: false },
        },
      },
    })

    const builtFiles = readdirSync(tempOutDir, { recursive: true }).map((f) => String(f))
    if (builtFiles.length !== 1 || builtFiles[0] !== DAEMON_FILENAME) {
      throw new Error(
        `Vault daemon bundle produced unexpected files: ${builtFiles.join(', ')}. Expected a single ${DAEMON_FILENAME}.`,
      )
    }

    const builtFilePath = join(tempOutDir, DAEMON_FILENAME)
    const builtStat = statSync(builtFilePath)
    if (builtStat.size > MAX_BUNDLE_BYTES) {
      throw new Error(`Vault daemon bundle (${builtStat.size} bytes) exceeds limit (${MAX_BUNDLE_BYTES} bytes).`)
    }

    const rawCode = readFileSync(builtFilePath, 'utf8')
    const checkedCode = checkDaemonBundle(rawCode, [REPO_ROOT, VAULT_DIR])
    const daemonBytes = Buffer.from(checkedCode, 'utf8')
    const daemonSha256 = sha256Buffer(daemonBytes)

    const resourcesDir = join(outDir, 'resources')
    mkdirSync(resourcesDir, { recursive: true })

    const daemonPath = join(resourcesDir, DAEMON_FILENAME)
    writeFileSync(daemonPath, daemonBytes, { mode: 0o755 })
    chmodSync(daemonPath, 0o755)

    const uiDir = join(resourcesDir, 'ui')
    const uiFiles = copyUiDir(join(VAULT_DIR, 'ui'), uiDir)
    if (await stageOfflineViewer(uiDir)) {
      if (!uiFiles.includes(VIEWER_FILENAME)) {
        uiFiles.push(VIEWER_FILENAME)
        uiFiles.sort()
      }
    }

    let nodeBinaryPath: string | null = null
    let nodeSha256: string | null = null
    if (includeNodeBinary) {
      const sourceNode = realpathSync(options.nodeExecPath ?? process.execPath)
      const binariesDir = join(outDir, 'binaries')
      mkdirSync(binariesDir, { recursive: true })
      const ext = targetTriple.includes('windows') ? '.exe' : ''
      nodeBinaryPath = join(binariesDir, `xpscapes-node-${targetTriple}${ext}`)
      copyFileSync(sourceNode, nodeBinaryPath)
      chmodSync(nodeBinaryPath, 0o755)
      nodeSha256 = await sha256File(nodeBinaryPath)
    }

    const manifest: DaemonManifest = {
      version,
      targetTriple,
      daemonSha256,
      nodeSha256,
      uiFiles,
    }
    const manifestPath = join(resourcesDir, MANIFEST_FILENAME)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

    return {
      outDir,
      daemonPath,
      uiDir,
      manifestPath,
      nodeBinaryPath,
      daemonBytes: daemonBytes.byteLength,
      manifest,
    }
  } finally {
    rmSync(tempOutDir, { recursive: true, force: true })
  }
}

const USAGE = `node apps/vault/build-daemon.ts [--out <dir>] [--no-node-binary] [--target <triple>]

Bundles apps/vault/src/server.ts into <dir>/resources/vault-daemon.mjs (default
apps/vault/desktop/src-tauri), copies apps/vault/ui/ into <dir>/resources/ui/,
stages the host Node 24+ binary into <dir>/binaries/xpscapes-node-<triple>
(unless --no-node-binary is given), and writes <dir>/resources/daemon-manifest.json.`

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'no-node-binary': { type: 'boolean' },
      target: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
    strict: true,
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  if (values.out === '') {
    throw new Error('Provide a non-empty directory path for --out.')
  }
  if (values.target === '') {
    throw new Error('Provide a non-empty triple for --target.')
  }
  const result = await buildVaultDaemon({
    outDir: values.out === undefined ? DEFAULT_OUT_DIR : resolve(values.out),
    includeNodeBinary: !values['no-node-binary'],
    targetTriple: values.target,
  })
  const lines = [
    `daemon: ${result.daemonPath} (${result.daemonBytes} bytes, sha256 ${result.manifest.daemonSha256})`,
    `ui: ${result.uiDir} (${result.manifest.uiFiles.length} files)`,
    result.nodeBinaryPath
      ? `node: ${result.nodeBinaryPath} (sha256 ${result.manifest.nodeSha256})`
      : `node: skipped (--no-node-binary, target ${result.manifest.targetTriple})`,
    `manifest: ${result.manifestPath}`,
  ]
  process.stdout.write(`${lines.join('\n')}\n`)
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  runCli().catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${msg.replace(/\s*\n\s*/g, ' ').trim()}\n`)
    process.exitCode = 1
  })
}
