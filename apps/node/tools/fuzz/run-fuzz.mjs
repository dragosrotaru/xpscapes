#!/usr/bin/env node
/**
 * XP Scapes Weird Machines & Parser Differential Fuzzing Suite CLI.
 *
 * Usage:
 *   node apps/node/tools/fuzz/run-fuzz.mjs [--seed 1337] [--iterations 500] [--target all] [--json]
 *
 * Exits with code 0 ONLY when ALL targets report 0 crashes, 0 differentials, and 0 bypasses.
 * Exits with code 1 whenever ANY crash, parser differential, or security bypass is found.
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runActionMonitorFuzz } from './fuzz-action-monitor.mjs'
import { runCsexpFuzz } from './fuzz-csexp.mjs'
import { runMediaCodecsFuzz } from './fuzz-media-codecs.mjs'
import { runPalDifferentialFuzz } from './fuzz-pal-differential.mjs'
import { runScapeContainerFuzz } from './fuzz-scape-container.mjs'
import { runSshsigFuzz } from './fuzz-sshsig.mjs'

export const TARGETS = [
  { name: 'csexp', run: runCsexpFuzz },
  { name: 'sshsig', run: runSshsigFuzz },
  { name: 'scape-container', run: runScapeContainerFuzz },
  { name: 'pal-differential', run: runPalDifferentialFuzz },
  { name: 'action-monitor', run: runActionMonitorFuzz },
  { name: 'media-codecs', run: runMediaCodecsFuzz },
]

export async function runAllTargets({ seed = 1337, iterations = 500, target = 'all' } = {}) {
  let selected
  if (target === 'all') {
    selected = TARGETS
  } else {
    const requested = target
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    const known = new Map(TARGETS.map((t) => [t.name, t]))
    const unknown = requested.filter((name) => !known.has(name))
    if (requested.length === 0 || unknown.length > 0) {
      throw new Error(
        `Unknown target "${unknown.join(', ') || target}". Valid targets: all, ${TARGETS.map((t) => t.name).join(', ')}`,
      )
    }
    const seen = new Set()
    selected = []
    for (const name of requested) {
      if (!seen.has(name)) {
        seen.add(name)
        selected.push(known.get(name))
      }
    }
  }
  const started = performance.now()
  const results = []
  for (const entry of selected) {
    results.push(await entry.run({ seed, iterations }))
  }
  const totals = results.reduce(
    (acc, r) => ({
      cases: acc.cases + r.cases,
      accepted: acc.accepted + r.accepted,
      rejected: acc.rejected + r.rejected,
      crashes: acc.crashes + r.crashes,
      differentials: acc.differentials + r.differentials,
      bypasses: acc.bypasses + r.bypasses,
    }),
    { cases: 0, accepted: 0, rejected: 0, crashes: 0, differentials: 0, bypasses: 0 },
  )
  const durationMs = Math.round((performance.now() - started) * 100) / 100
  return { seed: seed >>> 0, iterations, durationMs, totals, results }
}

function formatTable(report) {
  const cols = [
    ['target', 18],
    ['cases', 8],
    ['accepted', 10],
    ['rejected', 10],
    ['crashes', 9],
    ['differentials', 14],
    ['bypasses', 10],
    ['durationMs', 11],
  ]
  const pad = (val, width, left = false) => {
    const s = String(val)
    return left ? s.padEnd(width) : s.padStart(width)
  }
  const header = cols.map(([k, w], idx) => pad(k, w, idx === 0)).join('  ')
  const sep = cols.map(([, w]) => '-'.repeat(w)).join('  ')
  const rows = report.results.map((r) =>
    cols.map(([k, w], idx) => pad(k === 'durationMs' ? r[k].toFixed(1) : r[k], w, idx === 0)).join('  '),
  )
  const totalRow = cols
    .map(([k, w], idx) => {
      if (k === 'target') return pad('TOTAL', w, true)
      if (k === 'durationMs') return pad(report.durationMs.toFixed(1), w, false)
      return pad(report.totals[k], w, false)
    })
    .join('  ')

  const lines = [
    `XP Scapes Weird-Machines & Parser Differential Fuzz Suite (seed=${report.seed}, iterations=${report.iterations})`,
    '',
    header,
    sep,
    ...rows,
    sep,
    totalRow,
  ]

  const allFindings = report.results.flatMap((r) => r.findings.map((f) => ({ target: r.target, ...f })))
  if (allFindings.length > 0) {
    lines.push('', `FINDINGS (${allFindings.length} unique):`)
    for (const f of allFindings) {
      lines.push(`  [${f.kind.toUpperCase()}] ${f.target} :: ${f.id} (case #${f.caseIndex})`)
      lines.push(`    summary: ${f.summary}`)
      lines.push(`    repro:   ${JSON.stringify(f.reproducer)}`)
      lines.push(
        `    replay:  node apps/node/tools/fuzz/run-fuzz.mjs --seed ${report.seed} --iterations ${report.iterations} --target ${f.target}`,
      )
    }
  }
  return lines.join('\n')
}

async function main() {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string', default: '1337' },
      iterations: { type: 'string', default: '500' },
      target: { type: 'string', default: 'all' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  })

  const seed = Number.parseInt(values.seed, 10)
  const iterations = Number.parseInt(values.iterations, 10)
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error(`Invalid --seed "${values.seed}": expected uint32 integer (0..4294967295).`)
  }
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 1_000_000) {
    throw new Error(`Invalid --iterations "${values.iterations}": expected integer 1..1000000.`)
  }

  const report = await runAllTargets({ seed, iterations, target: values.target })
  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    process.stdout.write(formatTable(report) + '\n')
  }

  const failures = report.totals.crashes + report.totals.differentials + report.totals.bypasses
  if (failures > 0) {
    process.exitCode = 1
  }
}

const isCli = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  await main()
}
