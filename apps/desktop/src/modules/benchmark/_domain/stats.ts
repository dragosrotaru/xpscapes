export type LatencyStats = {
  readonly iterations: number
  readonly minMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly maxMs: number
  readonly meanMs: number
  readonly totalMs: number
  readonly opsPerSec: number
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

/** Pure latency percentile & throughput statistics from millisecond samples. */
export function computeLatencyStats(samplesMs: readonly number[]): LatencyStats {
  if (samplesMs.length === 0) {
    return {
      iterations: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
      meanMs: 0,
      totalMs: 0,
      opsPerSec: 0,
    }
  }
  const sorted = samplesMs.toSorted((a, b) => a - b)
  const totalMs = sorted.reduce((sum, x) => sum + x, 0)
  const meanMs = totalMs / sorted.length
  const opsPerSec = totalMs > 0 ? Math.round((sorted.length / (totalMs / 1000)) * 10) / 10 : 0
  return {
    iterations: sorted.length,
    minMs: roundMs(sorted[0]!),
    p50Ms: roundMs(percentile(sorted, 50)),
    p95Ms: roundMs(percentile(sorted, 95)),
    maxMs: roundMs(sorted[sorted.length - 1]!),
    meanMs: roundMs(meanMs),
    totalMs: roundMs(totalMs),
    opsPerSec,
  }
}

export type ParsedRustBenchmark = {
  readonly p50Ms: number | null
  readonly p95Ms: number | null
  readonly opsPerSec: number | null
  readonly manifestDigest: string | null
  readonly raw: Record<string, unknown>
}

function readFiniteNumber(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return null
}

function readDurationMs(
  nested: Record<string, unknown>,
  raw: Record<string, unknown>,
  msKeys: readonly string[],
  usKeys: readonly string[],
): number | null {
  const ms = readFiniteNumber(nested, msKeys) ?? readFiniteNumber(raw, msKeys)
  if (ms !== null) return roundMs(ms)
  const us = readFiniteNumber(nested, usKeys) ?? readFiniteNumber(raw, usKeys)
  if (us !== null) return roundMs(us / 1000)
  return null
}

/** Parses JSON output from `xpscapes-rs bench <path> --frames N --json` (supports ms, us, and fps fields). */
export function parseRustBenchOutput(stdout: string): ParsedRustBenchmark {
  const parsed = JSON.parse(stdout.trim()) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Rust benchmark returned non-object JSON.')
  }
  const raw = parsed as Record<string, unknown>
  const nestedTotal =
    raw.total && typeof raw.total === 'object' && !Array.isArray(raw.total)
      ? (raw.total as Record<string, unknown>)
      : raw

  const p50Ms = readDurationMs(nestedTotal, raw, ['p50Ms', 'p50_ms'], ['p50Us', 'p50_us'])
  const p95Ms = readDurationMs(nestedTotal, raw, ['p95Ms', 'p95_ms'], ['p95Us', 'p95_us'])
  const opsPerSec =
    readFiniteNumber(nestedTotal, ['opsPerSec', 'ops_per_sec', 'fps', 'framesPerSec', 'frames_per_sec']) ??
    readFiniteNumber(raw, ['opsPerSec', 'ops_per_sec', 'fps', 'framesPerSec', 'frames_per_sec'])
  const manifestDigest =
    typeof raw.manifestDigest === 'string'
      ? raw.manifestDigest
      : typeof raw.manifest_digest === 'string'
        ? raw.manifest_digest
        : null
  return { p50Ms, p95Ms, opsPerSec, manifestDigest, raw }
}
