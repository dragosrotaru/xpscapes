import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { evalNumber } from '@xpscapes/scape-core/lisp/eval'
import { parse, type Ast } from '@xpscapes/scape-core/lisp/parse'
import { pack } from '@xpscapes/scape-core/package'
import { header } from '@xpscapes/scape-core/scape/header'
import { inventoryDirectory } from '@xpscapes/scape-core/scape/inventory'
import { readSelection } from '@xpscapes/scape-core/selection'
import { DesktopHttpError } from '../../../lib/security.ts'
import { readBoundedScapePal } from '../../studio-bridge/_services/studio-service.ts'
import {
  computeLatencyStats,
  parseRustBenchOutput,
  type LatencyStats,
  type ParsedRustBenchmark,
} from '../_domain/stats.ts'

const execFileAsync = promisify(execFile)
const utf8 = new TextDecoder('utf-8', { fatal: true })
const RUST_BUILD_HINT = 'cargo build --release --manifest-path crates/Cargo.toml'

const BENCHMARK_SIGNALS: Readonly<Record<string, number>> = {
  time: 1.5,
  beat: 2.0,
  bar: 0.5,
  energy: 0.72,
  bass: 0.65,
  mid: 0.5,
  high: 0.4,
  step: 3,
}

export type EngineRuntimeStatus = {
  readonly typescript: {
    readonly available: true
    readonly runtime: string
    readonly package: '@xpscapes/scape-core'
  }
  readonly rust: {
    readonly available: boolean
    readonly binaryPath: string | null
    readonly buildHint: string
  }
}

export type BenchmarkResult = {
  readonly scapePath: string
  readonly scapeTitle: string
  readonly fileCount: number
  readonly palEntryCount: number
  readonly evaluatedEntryCount: number
  readonly packageBytes: number
  readonly manifestDigest: string
  readonly iterations: number
  readonly ranAt: string
  readonly typescript: {
    readonly runtime: string
    readonly pack: LatencyStats
    readonly parseEval: LatencyStats
    readonly total: LatencyStats
  }
  readonly rust:
    | {
        readonly available: true
        readonly binaryPath: string
        readonly parsed: ParsedRustBenchmark
      }
    | {
        readonly available: false
        readonly binaryPath: null
        readonly buildHint: string
        readonly error?: string
      }
  readonly comparison: {
    readonly rustSpeedupVsTsP50: number | null
    readonly digestMatch: boolean | null
  }
}

export type BenchmarkServiceOptions = {
  readonly repoRoot: string
  readonly resolveDefaultScapePath: () => string | null
  readonly rustBinaryPath?: string | null
}

function isExecutableFile(candidate: string): boolean {
  try {
    const lstat = lstatSync(candidate)
    if (lstat.isSymbolicLink()) return false
    const stat = statSync(candidate)
    if (!stat.isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export class BenchmarkService {
  private readonly repoRoot: string
  private readonly resolveDefaultScapePath: () => string | null
  private readonly explicitRustBinaryPath: string | null | undefined

  constructor(options: BenchmarkServiceOptions) {
    this.repoRoot = resolve(options.repoRoot)
    this.resolveDefaultScapePath = options.resolveDefaultScapePath
    this.explicitRustBinaryPath = options.rustBinaryPath
  }

  findRustBinary(): string | null {
    if (this.explicitRustBinaryPath !== undefined) {
      return this.explicitRustBinaryPath && isExecutableFile(this.explicitRustBinaryPath)
        ? this.explicitRustBinaryPath
        : null
    }
    const candidates = [
      join(this.repoRoot, 'crates', 'target', 'release', 'xpscapes-rs'),
      join(this.repoRoot, 'crates', 'target', 'debug', 'xpscapes-rs'),
    ]
    for (const candidate of candidates) {
      if (isExecutableFile(candidate)) return candidate
    }
    return null
  }

  getEngineStatus(): EngineRuntimeStatus {
    const rustBin = this.findRustBinary()
    return {
      typescript: {
        available: true,
        runtime: `node ${process.version}`,
        package: '@xpscapes/scape-core',
      },
      rust: {
        available: rustBin !== null,
        binaryPath: rustBin,
        buildHint: RUST_BUILD_HINT,
      },
    }
  }

  async run(options: { readonly scapePath?: string; readonly iterations?: number } = {}): Promise<BenchmarkResult> {
    if (options.scapePath !== undefined && /[\0\r\n]/.test(options.scapePath)) {
      throw new DesktopHttpError(400, 'Scape path contains invalid control characters.')
    }
    const candidatePath = options.scapePath?.trim()
      ? resolve(options.scapePath.trim())
      : (this.resolveDefaultScapePath() ?? resolve(this.repoRoot, 'examples', 'first-light'))

    const scapePalRead = readBoundedScapePal(candidatePath)
    if (scapePalRead.text === null) {
      throw new DesktopHttpError(400, `Cannot benchmark: ${scapePalRead.error}`)
    }

    const rawIterations = options.iterations ?? 25
    if (
      typeof rawIterations !== 'number' ||
      !Number.isSafeInteger(rawIterations) ||
      rawIterations < 1 ||
      rawIterations > 200
    ) {
      throw new DesktopHttpError(400, 'Benchmark iterations must be an integer between 1 and 200.')
    }
    const iterations = rawIterations

    let parsedHeader: ReturnType<typeof header>
    let files: Map<string, Uint8Array<ArrayBuffer>>
    const palTexts = new Map<string, string>()
    const initialAsts = new Map<string, Ast>()

    try {
      parsedHeader = header(scapePalRead.text)
      const inventory = inventoryDirectory(candidatePath)
      const selection = [...inventory.entry, ...inventory.media].filter((p) => !inventory.unplayable.includes(p))
      files = readSelection(candidatePath, selection)
      for (const [path, bytes] of files) {
        if (path.startsWith('content/') && path.endsWith('.pal')) {
          const entryName = path.slice('content/'.length, -'.pal'.length)
          const text = utf8.decode(bytes).trim()
          palTexts.set(entryName, text)
          initialAsts.set(entryName, parse(text))
        }
      }
    } catch (error) {
      throw new DesktopHttpError(
        400,
        error instanceof Error ? error.message : 'Target folder is not a valid benchmarkable Scape.',
      )
    }

    // Determine which entries are numeric/control expressions once so eval timing is deterministic.
    const numericEntries: string[] = []
    const scope = {
      signals: BENCHMARK_SIGNALS,
      lookup: (name: string) => initialAsts.get(name),
    }
    for (const [name, ast] of initialAsts) {
      try {
        const value = evalNumber(ast, scope)
        if (Number.isFinite(value)) numericEntries.push(name)
      } catch {
        // Visual stack/layer/synth forms are parsed & compiled rather than evalNumber'd.
      }
    }

    const packSamplesMs: number[] = []
    const parseEvalSamplesMs: number[] = []
    const totalSamplesMs: number[] = []
    let manifestDigest = ''
    let packageBytes = 0

    for (let i = 0; i < iterations; i += 1) {
      const iterStart = performance.now()

      const packStart = performance.now()
      const packed = await pack(files)
      const packElapsed = performance.now() - packStart
      manifestDigest = packed.id
      packageBytes = packed.data.byteLength

      const parseStart = performance.now()
      const parsedMap = new Map<string, Ast>()
      for (const [name, source] of palTexts) {
        parsedMap.set(name, parse(source))
      }
      const iterScope = {
        signals: BENCHMARK_SIGNALS,
        lookup: (name: string) => parsedMap.get(name),
      }
      for (const name of numericEntries) {
        const ast = parsedMap.get(name)
        if (ast !== undefined) evalNumber(ast, iterScope)
      }
      const parseEvalElapsed = performance.now() - parseStart

      const totalElapsed = performance.now() - iterStart
      packSamplesMs.push(packElapsed)
      parseEvalSamplesMs.push(parseEvalElapsed)
      totalSamplesMs.push(totalElapsed)
    }

    const tsPack = computeLatencyStats(packSamplesMs)
    const tsParseEval = computeLatencyStats(parseEvalSamplesMs)
    const tsTotal = computeLatencyStats(totalSamplesMs)

    const rustBin = this.findRustBinary()
    let rustResult: BenchmarkResult['rust']
    let rustSpeedupVsTsP50: number | null = null
    let digestMatch: boolean | null = null

    if (rustBin) {
      try {
        const { stdout } = await execFileAsync(
          rustBin,
          ['bench', candidatePath, '--frames', String(iterations), '--json'],
          { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
        )
        const parsed = parseRustBenchOutput(stdout)
        rustResult = {
          available: true,
          binaryPath: rustBin,
          parsed,
        }
        if (parsed.p50Ms !== null && parsed.p50Ms > 0 && tsTotal.p50Ms > 0) {
          rustSpeedupVsTsP50 = Math.round((tsTotal.p50Ms / parsed.p50Ms) * 100) / 100
        }
        if (parsed.manifestDigest !== null) {
          digestMatch = parsed.manifestDigest === manifestDigest
        }
      } catch (error) {
        rustResult = {
          available: false,
          binaryPath: null,
          buildHint: RUST_BUILD_HINT,
          error: error instanceof Error ? error.message : 'Rust benchmark binary failed to execute.',
        }
      }
    } else {
      rustResult = {
        available: false,
        binaryPath: null,
        buildHint: RUST_BUILD_HINT,
      }
    }

    return {
      scapePath: candidatePath,
      scapeTitle: parsedHeader.title,
      fileCount: files.size,
      palEntryCount: palTexts.size,
      evaluatedEntryCount: numericEntries.length,
      packageBytes,
      manifestDigest,
      iterations,
      ranAt: new Date().toISOString(),
      typescript: {
        runtime: `node ${process.version}`,
        pack: tsPack,
        parseEval: tsParseEval,
        total: tsTotal,
      },
      rust: rustResult,
      comparison: {
        rustSpeedupVsTsP50,
        digestMatch,
      },
    }
  }
}
