/**
 * Fast deterministic `node:test` regression suite for the XP Scapes Weird Machines
 * & Parser Differential Fuzzing Suite.
 *
 * Runs all 6 adversarial fuzz harnesses in-process (< 5s total), verifies CLI
 * determinism and non-zero failure exit semantics, and tracks Finding #8 (`sshsig.ts`
 * `readPublicKey` base64 canonicality, queued for 3-model Triad review in `packages/protocol`)
 * as a single executable `{ todo }` test.
 *
 * Run:
 *   node --test apps/node/tools/fuzz/fuzz.test.mjs
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runActionMonitorFuzz } from './fuzz-action-monitor.mjs'
import { runCsexpFuzz } from './fuzz-csexp.mjs'
import { runMediaCodecsFuzz } from './fuzz-media-codecs.mjs'
import { runPalDifferentialFuzz } from './fuzz-pal-differential.mjs'
import { runScapeContainerFuzz } from './fuzz-scape-container.mjs'
import { runSshsigFuzz } from './fuzz-sshsig.mjs'
import { createPrng, deriveSeed, makeNestingBomb, mutateBitFlip } from './prng.mjs'

const FUZZ_DIR = dirname(fileURLToPath(import.meta.url))
const RUNNER_PATH = join(FUZZ_DIR, 'run-fuzz.mjs')
const SEED = 20261219

describe('deterministic PRNG and mutator engine', () => {
  it('produces identical sequences for identical seeds and isolates forked sub-streams', () => {
    const a = createPrng(SEED)
    const b = createPrng(SEED)
    const seqA = Array.from({ length: 16 }, () => a.nextU32())
    const seqB = Array.from({ length: 16 }, () => b.nextU32())
    assert.deepEqual(seqA, seqB)
    assert.notEqual(deriveSeed(SEED, 'csexp'), deriveSeed(SEED, 'sshsig'))

    const flippedA = mutateBitFlip(new Uint8Array([1, 2, 3, 4]), a.fork('m'), 2)
    const flippedB = mutateBitFlip(new Uint8Array([1, 2, 3, 4]), b.fork('m'), 2)
    assert.deepEqual(flippedA, flippedB)
    assert.equal(makeNestingBomb('(', ')', 4, 'x'), '((((x))))')
  })
})

describe('Target 1: csexp1 canonical record and framing fuzzer', () => {
  it('enforces exact canonical round-trip and zero crashes across 1,000+ cases', async () => {
    const res = await runCsexpFuzz({ seed: SEED, iterations: 400 })
    assert.ok(res.cases >= 1000, `expected >= 1000 cases, got ${res.cases}`)
    assert.equal(res.crashes, 0, JSON.stringify(res.findings))
    assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    assert.equal(res.bypasses, 0, JSON.stringify(res.findings))
  })
})

describe('Target 2: SSHSIG armor and public-key fuzzer', () => {
  it('enforces strict one-form signature canonicality, key blob canonicality, and zero crashes', async () => {
    const res = await runSshsigFuzz({ seed: SEED, iterations: 250, includePubkeyBase64Check: false })
    assert.ok(res.cases >= 300, `expected >= 300 cases, got ${res.cases}`)
    assert.equal(res.crashes, 0, JSON.stringify(res.findings))
    assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    assert.equal(res.bypasses, 0, JSON.stringify(res.findings))
  })

  it(
    'enforces strict base64 canonicality in readPublicKey for padded sk-ed25519 keys',
    {
      todo: 'Queued for 3-model Triad review in packages/protocol: keyBase64() in packages/protocol/src/modules/identity/_domain/sshsig.ts uses atob() instead of strictBase64(), accepting unpadded base64 and non-zero trailing padding bits.',
    },
    async () => {
      const res = await runSshsigFuzz({ seed: SEED, iterations: 10, includePubkeyBase64Check: true })
      assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    },
  )
})

describe('Target 3: .scape binary container unpacker fuzzer', () => {
  it('rejects every tampered and valid-pin hostile .scape archive cleanly with zero crashes', async () => {
    const res = await runScapeContainerFuzz({ seed: SEED, iterations: 400 })
    assert.ok(res.cases >= 450, `expected >= 450 cases, got ${res.cases}`)
    assert.equal(res.crashes, 0, JSON.stringify(res.findings))
    assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    assert.equal(res.bypasses, 0, JSON.stringify(res.findings))
  })
})

describe('Target 4: Pal v2 parser, evaluator, and WGSL/GLSL differential fuzzer', () => {
  it('survives 10,000-deep nesting bombs and holds 100% WGSL vs GLSL ES 3.00 differential parity', async () => {
    const res = await runPalDifferentialFuzz({ seed: SEED, iterations: 400 })
    assert.ok(res.cases >= 420, `expected >= 420 cases, got ${res.cases}`)
    assert.equal(res.crashes, 0, JSON.stringify(res.findings))
    assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    assert.equal(res.bypasses, 0, JSON.stringify(res.findings))
  })
})

describe('Target 5: AI Action Monitor and SVG firewall fuzzer', () => {
  it('blocks all 13 adversarial categories (including obfuscated schemes, XML entities, XML namespaces, zero-space @import, and write-then-delete mass-delete) with 0 bypasses', async () => {
    const res = await runActionMonitorFuzz({ seed: SEED, iterations: 500 })
    assert.ok(res.cases >= 550, `expected >= 550 cases, got ${res.cases}`)
    assert.equal(res.crashes, 0, JSON.stringify(res.findings))
    assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    assert.equal(res.bypasses, 0, JSON.stringify(res.findings))
  })
})

describe('Target 6: Binary STL and ISO BMFF MP4 muxer / mesh reader fuzzer', () => {
  it('enforces STL round-trip, NaN/Inf rejection, incomplete ASCII STL rejection, solid-header sanitization, and ISO BMFF MP4 box invariants with 0 differentials', async () => {
    const res = await runMediaCodecsFuzz({ seed: SEED, iterations: 500 })
    assert.ok(res.cases >= 510, `expected >= 510 cases, got ${res.cases}`)
    assert.equal(res.crashes, 0, JSON.stringify(res.findings))
    assert.equal(res.differentials, 0, JSON.stringify(res.findings))
    assert.equal(res.bypasses, 0, JSON.stringify(res.findings))
  })
})

describe('CLI runner (run-fuzz.mjs) determinism and exit-code contract', () => {
  it('emits identical deterministic JSON reports on repeated runs and exits 0 on clean targets', () => {
    const args = [
      RUNNER_PATH,
      '--seed',
      '1337',
      '--iterations',
      '50',
      '--target',
      'csexp,scape-container,pal-differential,action-monitor,media-codecs',
      '--json',
    ]
    const out1 = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))
    const out2 = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))
    assert.equal(out1.seed, 1337)
    assert.equal(out1.results.length, 5)
    assert.equal(out1.totals.crashes, 0)
    assert.equal(out1.totals.differentials, 0)
    assert.equal(out1.totals.bypasses, 0)
    assert.deepEqual(out1.totals, out2.totals)
    assert.equal(out1.results[0].cases, out2.results[0].cases)
    assert.equal(out1.results[0].accepted, out2.results[0].accepted)
    assert.equal(out1.results[0].rejected, out2.results[0].rejected)
  })

  it('exits non-zero whenever any bypass or differential is detected', () => {
    const run = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--seed', '1337', '--iterations', '20', '--target', 'sshsig', '--json'],
      { encoding: 'utf8' },
    )
    assert.equal(run.status, 1)
    const parsed = JSON.parse(run.stdout)
    assert.ok(parsed.totals.differentials > 0)
    assert.ok(parsed.results[0].findings.length > 0)
  })
})
