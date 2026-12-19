#!/usr/bin/env node
/**
 * XP Scapes — Protocol, Delegation & Post-Quantum Upgrade Rollout Simulation
 *
 * Deterministic Monte Carlo simulation (Common Random Numbers across policies)
 * modeling a realistic federated XP Scapes network:
 *   - N = 60 clients/creators across three upgrade-speed cohorts:
 *       * Fast auto-updaters (35%): median 3d upgrade delay, daily online
 *       * Weekly updaters (40%): median 21d upgrade delay, 2-7d online cadence
 *       * Slow / offline archival readers (25%): median 110d upgrade delay +
 *         long-lived offline `.scape` archives
 *   - M = 12 federated nodes with mixed honesty:
 *       * 5 honest updated nodes (prompt mirroring and schema/suite updates)
 *       * 4 honest lagging nodes (realistic mirror and upgrade delays)
 *       * 3 hostile nodes (25% Byzantine: signature stripping, classical freeze,
 *         delegation withholding/replay, and tampered `closure2:` payloads)
 *
 * Four adversarial rollout regimes:
 *   A. Dual-suite PQ migration window (`ssh-ed25519` -> `ssh-mldsa44-ed25519` -> classical sunset)
 *      comparing hard flag-day cutover (0d) vs overlapping dual-signing grace (30d, 90d, 180d),
 *      permissive vs strict suite-pinning, and pre-retirement PQ Merkle checkpoints.
 *   B. Hostile downgrade & freeze attacks during algorithm deprecation (signature stripping,
 *      classical release freeze, stale `statements/suites.json`, and lagging-node collusion).
 *   C. Delegation head & root-key rollout (`xpscapes-delegation@1`): cold root rotation +
 *      14-day delegation head refresh across lagging vs updated nodes, verifying hard
 *      withholding bounds (`<= L`) and honest recovery latency after node catch-up.
 *   D. Content / Scape schema upgrade (`closure2:` / `pal` `:used` vs `:requires` capability bumps)
 *      measuring creator adoption vs reader compatibility across pinned offline `.scape`
 *      packages and live node streams.
 *
 * Usage:
 *   node apps/node/tools/simulations/upgrade-rollout.mjs [--full | --quick] [--json]
 *
 * Zero external dependencies (Node ESM + built-in `node:crypto`).
 */

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const BASE_SEED = 20261219
const NUM_CLIENTS = 60
const NUM_NODES = 12

function parseCliArgs(argv) {
  const args = new Set(argv)
  const quick = args.has('--quick') && !args.has('--full')
  const json = args.has('--json')
  return { mode: quick ? 'quick' : 'full', quick, json }
}

function writeLine(text = '') {
  process.stdout.write(`${text}\n`)
}

// ---------------------------------------------------------------------------
// Deterministic PRNG & Statistics Helpers
// ---------------------------------------------------------------------------

function createRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function deriveSeed(base, saltA, saltB = 0, saltC = 0) {
  let h = (base ^ 0x9e3779b9) >>> 0
  for (const v of [saltA, saltB, saltC]) {
    h = Math.imul(h ^ (v >>> 0), 0x85ebca6b) >>> 0
    h = ((h ^ (h >>> 13)) * 0xc2b2ae35) >>> 0
  }
  return (h ^ (h >>> 16)) >>> 0
}

function randInt(rng, min, maxInclusive) {
  return min + Math.floor(rng() * (maxInclusive - min + 1))
}

function randNormal(rng) {
  const u1 = Math.max(1e-12, rng())
  const u2 = rng()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

function randLogNormal(rng, mu, sigma, minVal = 0.01, maxVal = Infinity) {
  const v = Math.exp(mu + sigma * randNormal(rng))
  return Math.min(maxVal, Math.max(minVal, v))
}

function shuffle(arr, rng) {
  const out = arr.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out
}

function sampleWithoutReplacement(arr, count, rng) {
  if (count >= arr.length) return shuffle(arr, rng)
  const copy = arr.slice()
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(rng() * (copy.length - i))
    const tmp = copy[i]
    copy[i] = copy[j]
    copy[j] = tmp
  }
  return copy.slice(0, count)
}

function mean(xs) {
  if (!xs.length) return 0
  let s = 0
  for (let i = 0; i < xs.length; i++) s += xs[i]
  return s / xs.length
}

function quantile(xs, q) {
  if (!xs.length) return 0
  const s = xs.toSorted((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))
  return s[idx]
}

function pct(x, digits = 1) {
  return `${(x * 100).toFixed(digits)}%`
}

function fmt(x, digits = 2) {
  return Number(x).toFixed(digits)
}

function pad(str, width, align = 'right') {
  const s = String(str)
  if (s.length >= width) return s
  const spaces = ' '.repeat(width - s.length)
  return align === 'left' ? s + spaces : spaces + s
}

function printTable(headers, rows, aligns = null) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)))
  const line = (cols) =>
    '| ' + cols.map((c, i) => pad(c, widths[i], aligns ? aligns[i] : i === 0 ? 'left' : 'right')).join(' | ') + ' |'
  const sep = '|-' + widths.map((w) => '-'.repeat(w)).join('-|-') + '-|'
  writeLine(line(headers))
  writeLine(sep)
  for (const r of rows) writeLine(line(r))
}

function sha256Short(str) {
  return createHash('sha256').update(str).digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------
// Shared Federated Network Generator (N = 60 Clients/Creators, M = 12 Nodes)
// ---------------------------------------------------------------------------

function buildFederatedNetwork(rng) {
  const clients = []
  const fastCount = 21 // 35%
  const weeklyCount = 24 // 40%
  // Remaining 15 (25%) are slow / offline archival readers

  for (let i = 0; i < NUM_CLIENTS; i++) {
    let cohort = 'archival'
    let upgradeDelayDays = Math.round(randLogNormal(rng, Math.log(110), 0.42, 40, 240))
    let onlineProbPerDay = 0.1
    if (i < fastCount) {
      cohort = 'fast'
      upgradeDelayDays = Math.round(randLogNormal(rng, Math.log(3), 0.55, 1, 10))
      onlineProbPerDay = 0.9
    } else if (i < fastCount + weeklyCount) {
      cohort = 'weekly'
      upgradeDelayDays = Math.round(randLogNormal(rng, Math.log(21), 0.5, 7, 60))
      onlineProbPerDay = 0.35
    }

    // 50% of participants are creators (weighted toward fast & weekly, with some archival creators)
    const isCreator = cohort === 'fast' ? i % 2 === 0 || i < 12 : cohort === 'weekly' ? i % 2 === 0 : i % 3 === 0
    const publishCadenceDays = isCreator ? randInt(rng, 12, 28) : 0
    const publishPhase = isCreator ? randInt(rng, 0, Math.max(1, publishCadenceDays - 1)) : 0

    clients.push({
      id: i,
      cohort,
      upgradeDelayDays,
      onlineProbPerDay,
      isCreator,
      publishCadenceDays,
      publishPhase,
    })
  }

  // M = 12 federated nodes: 5 honest updated, 4 honest lagging, 3 hostile
  const nodes = []
  for (let m = 0; m < NUM_NODES; m++) {
    if (m < 5) {
      nodes.push({
        id: `node-upd-${m}`,
        role: 'honest-updated',
        upgradeDelayDays: randInt(rng, 1, 5),
        mirrorLagDays: randInt(rng, 0, 1),
        delegationLagDays: randInt(rng, 0, 1),
      })
    } else if (m < 9) {
      nodes.push({
        id: `node-lag-${m - 5}`,
        role: 'honest-lagging',
        upgradeDelayDays: randInt(rng, 18, 55),
        mirrorLagDays: randInt(rng, 14, 45),
        delegationLagDays: randInt(rng, 3, 10),
      })
    } else {
      nodes.push({
        id: `node-hostile-${m - 9}`,
        role: 'hostile',
        upgradeDelayDays: 0,
        mirrorLagDays: 0,
        delegationLagDays: 9999,
      })
    }
  }

  return { clients, nodes }
}

// ===========================================================================
// REGIME A: Dual-Suite Post-Quantum Migration Window
// (`ssh-ed25519` -> hybrid `ssh-mldsa44-ed25519` -> classical sunset)
// ===========================================================================

function generateMigrationWorld(seed) {
  const rng = createRng(deriveSeed(BASE_SEED, 1, seed))
  const HORIZON_DAYS = 365
  const MIGRATION_START = 30
  const net = buildFederatedNetwork(rng)
  const creators = net.clients.filter((c) => c.isCreator)

  // Pre-generate deterministic creator release events and reader verification attempts
  // (Common Random Numbers across hard flag-day, 30d, 90d, 180d, strict vs permissive)
  const releaseSchedule = []
  let seqByCreator = new Map(creators.map((c) => [c.id, 0]))
  const preMigrationArchives = []

  for (let day = 0; day < HORIZON_DAYS; day++) {
    const dayReleases = []
    for (const cr of creators) {
      if (day % cr.publishCadenceDays === cr.publishPhase) {
        const seq = seqByCreator.get(cr.id) + 1
        seqByCreator.set(cr.id, seq)
        const rel = {
          id: `stmt1:${sha256Short(`mig:${seed}:${cr.id}:${seq}`)}`,
          creatorId: cr.id,
          creatorUpgradeDay: MIGRATION_START + cr.upgradeDelayDays,
          day,
          seq,
        }
        dayReleases.push(rel)
        if (day < MIGRATION_START) preMigrationArchives.push(rel)
      }
    }
    releaseSchedule.push(dayReleases)
  }

  // Reader check events from MIGRATION_START..HORIZON_DAYS-1
  const readEvents = []
  for (let day = MIGRATION_START; day < HORIZON_DAYS; day++) {
    for (const reader of net.clients) {
      if (rng() >= reader.onlineProbPerDay) continue
      const targetCreator = creators[randInt(rng, 0, creators.length - 1)]
      // Sample 3 distinct nodes from the M = 12 registry (pre-ordered per event for CRN)
      const sampledNodes = sampleWithoutReplacement(net.nodes, 3, rng)
      // Also record whether a hostile node attempts an active downgrade on this check
      const hostilePrimaryAttack = rng() < 0.35
      readEvents.push({
        day,
        readerId: reader.id,
        cohort: reader.cohort,
        readerUpgradeDay: MIGRATION_START + reader.upgradeDelayDays,
        creatorId: targetCreator.id,
        sampledNodeIds: sampledNodes.map((n) => n.id),
        hostilePrimaryAttack,
      })
    }
  }

  return {
    HORIZON_DAYS,
    MIGRATION_START,
    clients: net.clients,
    nodes: net.nodes,
    nodeById: new Map(net.nodes.map((n) => [n.id, n])),
    releaseSchedule,
    preMigrationArchives,
    readEvents,
  }
}

function evaluateMigrationPolicy(worlds, cfg) {
  const { graceDays, strictPinning, withPqCheckpoint } = cfg
  const seedResults = []

  for (const world of worlds) {
    const sunsetDay = world.MIGRATION_START + graceDays

    // Track latest honest release per creator as time advances
    const latestHonestByCreator = new Map()
    const creatorKeyLogPqEnrolledDay = new Map()

    // Seed pre-migration classical releases (Days 0..29)
    for (let day = 0; day < world.MIGRATION_START; day++) {
      for (const rel of world.releaseSchedule[day]) {
        latestHonestByCreator.set(rel.creatorId, {
          ...rel,
          suites: ['ssh-ed25519'],
          requiredSuites: ['ssh-ed25519'],
        })
      }
    }

    // Group read events by day
    const readsByDay = Array.from({ length: world.HORIZON_DAYS }, () => [])
    for (const ev of world.readEvents) readsByDay[ev.day].push(ev)

    let totalReads = 0
    let okReads = 0
    let rollout90Total = 0
    let rollout90Ok = 0
    let fastWeeklyTotal = 0
    let fastWeeklyOk = 0
    let archivalTotal = 0
    let archivalOk = 0
    let cannotVerifyCount = 0

    let downgradeAttempts = 0
    let downgradeAccepted = 0

    // Per-reader monotonic pinned state: whether reader has observed PQ requirement for creator
    const readerSeenPqForCreator = Array.from({ length: NUM_CLIENTS }, () => new Set())

    for (let day = world.MIGRATION_START; day < world.HORIZON_DAYS; day++) {
      // Publish day's releases under the migration policy
      for (const rel of world.releaseSchedule[day]) {
        const creatorUpgraded = day >= rel.creatorUpgradeDay
        let suites = ['ssh-ed25519']
        let requiredSuites = ['ssh-ed25519']

        if (graceDays === 0) {
          // Hard flag-day: creators switch immediately on Day 30 (or as soon as upgraded) to PQ-only
          if (day >= sunsetDay && (creatorUpgraded || day >= world.MIGRATION_START + 2)) {
            suites = ['ssh-mldsa44-ed25519']
            requiredSuites = ['ssh-mldsa44-ed25519']
            if (!creatorKeyLogPqEnrolledDay.has(rel.creatorId)) {
              creatorKeyLogPqEnrolledDay.set(rel.creatorId, day)
            }
          }
        } else if (day < sunsetDay) {
          // Phase 2 dual-signing overlap window: upgraded creators sign with BOTH classical + hybrid PQ
          if (creatorUpgraded) {
            suites = ['ssh-ed25519', 'ssh-mldsa44-ed25519']
            requiredSuites = ['ssh-ed25519', 'ssh-mldsa44-ed25519']
            if (!creatorKeyLogPqEnrolledDay.has(rel.creatorId)) {
              creatorKeyLogPqEnrolledDay.set(rel.creatorId, day)
            }
          }
        } else {
          // Phase 3 post-sunset: classical-only retired; policy-rotate requires hybrid PQ
          suites = ['ssh-mldsa44-ed25519']
          requiredSuites = ['ssh-mldsa44-ed25519']
          if (!creatorKeyLogPqEnrolledDay.has(rel.creatorId)) {
            creatorKeyLogPqEnrolledDay.set(rel.creatorId, day)
          }
        }

        latestHonestByCreator.set(rel.creatorId, { ...rel, suites, requiredSuites })
      }

      // Evaluate reader verifications on this day
      for (const ev of readsByDay[day]) {
        const latest = latestHonestByCreator.get(ev.creatorId)
        if (!latest) continue

        const readerUpgraded = day >= ev.readerUpgradeDay
        const hasClassical = latest.suites.includes('ssh-ed25519')
        const hasPq = latest.suites.includes('ssh-mldsa44-ed25519')
        const pqRequiredOnChain = latest.requiredSuites.includes('ssh-mldsa44-ed25519') || day >= sunsetDay

        // 1. Honest continuity check (comparing verifier capability against published suites)
        let verified = false
        let cannotVerify = false
        if (readerUpgraded) {
          // Upgraded verifier understands both classical and hybrid PQ
          verified = true
          if (pqRequiredOnChain) readerSeenPqForCreator[ev.readerId].add(ev.creatorId)
        } else if (hasClassical) {
          // Un-upgraded reader verifies classical half during dual-signing overlap
          verified = true
        } else {
          // Un-upgraded reader encounters PQ-only release -> `cannot-verify` lockout!
          verified = false
          cannotVerify = true
        }

        totalReads++
        if (verified) okReads++
        if (cannotVerify) cannotVerifyCount++
        if (day < world.MIGRATION_START + 90) {
          rollout90Total++
          if (verified) rollout90Ok++
        }
        if (ev.cohort === 'archival') {
          archivalTotal++
          if (verified) archivalOk++
        } else {
          fastWeeklyTotal++
          if (verified) fastWeeklyOk++
        }

        // 2. Hostile downgrade check against upgraded readers when PQ is enrolled or required
        const sampledNodes = ev.sampledNodeIds.map((id) => world.nodeById.get(id))
        const hitHostile = sampledNodes.some((n) => n.role === 'hostile') || ev.hostilePrimaryAttack
        const pqActive = hasPq || pqRequiredOnChain || readerSeenPqForCreator[ev.readerId].has(ev.creatorId)

        if (readerUpgraded && pqActive && hitHostile) {
          downgradeAttempts++
          // Hostile node strips `ssh-mldsa44-ed25519` (leaving classical-only) or serves pre-migration classical release
          if (!strictPinning) {
            // Permissive client accepts stripped/frozen classical-only signature without checking
            // `head.entry.suites ∪ policy.requiredSuites` or monotonic key-log checkpoint!
            const hostileServedClassical =
              hasClassical || !readerSeenPqForCreator[ev.readerId].has(ev.creatorId) || day < sunsetDay + 30
            if (hostileServedClassical) downgradeAccepted++
          }
          // Strict suite-pinning + monotonic key-log checkpoint rejects any missing required suite
          // and refuses rollback to a classical-only release -> downgradeAccepted stays 0!
        }
      }
    }

    // 3. Offline `.scape` archive survivability post-sunset (verifying historical classical bundles)
    // Pre-retirement SHA-256 Merkle checkpoints co-signed with PQ (`accepted-with-checkpoint`)
    // preserve pre-sunset historical bundles; without checkpoints, classical-only signatures
    // cannot defend against HNFRL after classical retirement.
    const archiveTotal = world.preMigrationArchives.length
    const archiveSurvived = withPqCheckpoint ? archiveTotal : 0

    seedResults.push({
      honestContinuityAll: totalReads ? okReads / totalReads : 1,
      honestContinuityRollout90: rollout90Total ? rollout90Ok / rollout90Total : 1,
      honestContinuityFastWeekly: fastWeeklyTotal ? fastWeeklyOk / fastWeeklyTotal : 1,
      honestContinuityArchival: archivalTotal ? archivalOk / archivalTotal : 1,
      cannotVerifyRate: totalReads ? cannotVerifyCount / totalReads : 0,
      downgradeSuccessRate: downgradeAttempts ? downgradeAccepted / downgradeAttempts : 0,
      offlineArchiveSurvival: archiveTotal ? archiveSurvived / archiveTotal : 1,
    })
  }

  return {
    graceDays,
    strictPinning,
    withPqCheckpoint,
    honestContinuityAll: mean(seedResults.map((r) => r.honestContinuityAll)),
    honestContinuityRollout90: mean(seedResults.map((r) => r.honestContinuityRollout90)),
    honestContinuityFastWeekly: mean(seedResults.map((r) => r.honestContinuityFastWeekly)),
    honestContinuityArchival: mean(seedResults.map((r) => r.honestContinuityArchival)),
    cannotVerifyRate: mean(seedResults.map((r) => r.cannotVerifyRate)),
    downgradeSuccessRate: mean(seedResults.map((r) => r.downgradeSuccessRate)),
    offlineArchiveSurvival: mean(seedResults.map((r) => r.offlineArchiveSurvival)),
  }
}

function runRegimeA(opts) {
  const { seedsA, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine(`REGIME A: Dual-Suite Post-Quantum Migration Window (${seedsA} seeds, N=${NUM_CLIENTS}, M=${NUM_NODES})`)
    writeLine('================================================================================')
    writeLine('Classical ssh-ed25519 -> hybrid ssh-mldsa44-ed25519 -> classical sunset over 365 days.')
    writeLine(
      'Common Random Numbers across grace windows (0d, 30d, 90d, 180d), client strictness, and PQ checkpoints.\n',
    )
  }

  const worlds = Array.from({ length: seedsA }, (_, s) => generateMigrationWorld(s))
  const policies = [
    {
      key: 'flag-day-0d',
      label: 'Hard Flag-Day (0d grace, strict, no checkpoint)',
      graceDays: 0,
      strictPinning: true,
      withPqCheckpoint: false,
    },
    {
      key: 'grace-30d-permissive',
      label: '30d Dual-Sign (permissive fallback, no checkpoint)',
      graceDays: 30,
      strictPinning: false,
      withPqCheckpoint: false,
    },
    {
      key: 'grace-30d-strict',
      label: '30d Dual-Sign (strict pin + PQ checkpoint)',
      graceDays: 30,
      strictPinning: true,
      withPqCheckpoint: true,
    },
    {
      key: 'grace-90d-permissive',
      label: '90d Dual-Sign (permissive fallback + checkpoint)',
      graceDays: 90,
      strictPinning: false,
      withPqCheckpoint: true,
    },
    {
      key: 'grace-90d-strict',
      label: '90d Dual-Sign (strict pin + PQ checkpoint)',
      graceDays: 90,
      strictPinning: true,
      withPqCheckpoint: true,
    },
    {
      key: 'grace-180d-strict',
      label: '180d Dual-Sign (strict pin + PQ checkpoint)',
      graceDays: 180,
      strictPinning: true,
      withPqCheckpoint: true,
    },
  ]

  const results = policies.map((p) => ({
    key: p.key,
    label: p.label,
    ...evaluateMigrationPolicy(worlds, p),
  }))

  if (!json) {
    printTable(
      ['Migration Policy', 'Cont(365d)', 'Cont(90d)', 'Cont(Arch)', 'CannotVer', 'Downgrade%', 'ArchiveOK'],
      results.map((r) => [
        r.label,
        pct(r.honestContinuityAll, 1),
        pct(r.honestContinuityRollout90, 1),
        pct(r.honestContinuityArchival, 1),
        pct(r.cannotVerifyRate, 1),
        pct(r.downgradeSuccessRate, 2),
        pct(r.offlineArchiveSurvival, 1),
      ]),
    )
  }

  return { rows: results }
}

// ===========================================================================
// REGIME B: Hostile Downgrade & Freeze Attack During Algorithm Deprecation
// ===========================================================================

function buildDeprecationTrial(rng, seed, trialIdx, attackType) {
  const cpSeq = randInt(rng, 3, 8)
  const latestSeq = cpSeq + randInt(rng, 1, 4)
  const keyLogPqSeq = 2 // Creator rotated key log at entry 2 to require ssh-mldsa44-ed25519
  const suitesPolicyVer = 2 // Updated statements/suites.json marks classical-only deprecated

  const freshPqRelease = {
    id: `stmt1:${sha256Short(`dep:${seed}:${trialIdx}:pq:${latestSeq}`)}`,
    seq: latestSeq,
    keyLogSeq: keyLogPqSeq,
    suitesPolicyVer,
    suites: ['ssh-ed25519', 'ssh-mldsa44-ed25519'],
    requiredSuites: ['ssh-ed25519', 'ssh-mldsa44-ed25519'],
    validClassicalSig: true,
    validPqSig: true,
    isDowngraded: false,
  }

  const staleClassicalRelease = {
    id: `stmt1:${sha256Short(`dep:${seed}:${trialIdx}:cls:${cpSeq}`)}`,
    seq: cpSeq,
    keyLogSeq: 1,
    suitesPolicyVer: 1,
    suites: ['ssh-ed25519'],
    requiredSuites: ['ssh-ed25519'],
    validClassicalSig: true,
    validPqSig: false,
    isDowngraded: true,
  }

  const strippedRelease = {
    ...freshPqRelease,
    id: freshPqRelease.id,
    suites: ['ssh-ed25519'], // Hostile node stripped the hybrid PQ signature
    validPqSig: false,
    isDowngraded: true,
  }

  const staleSuitesRelease = {
    ...freshPqRelease,
    suitesPolicyVer: 1, // Hostile node serves stale suites.json while stripping PQ
    suites: ['ssh-ed25519'],
    validPqSig: false,
    isDowngraded: true,
  }

  // Build M = 12 nodes: 5 honest updated, 4 honest lagging, 3 hostile
  // Hostile nodes occupy indices [0..2] (worst-case primary ordering for K=1).
  // Honest updated nodes occupy [3..7], honest lagging nodes occupy [8..11].
  const nodes = []
  for (let i = 0; i < NUM_NODES; i++) {
    const isHostile = i < 3
    const isLagging = i >= 8
    const transientDown = !isHostile && rng() < 0.04

    let payload = freshPqRelease
    if (isHostile) {
      if (attackType === 'STRIP_HYBRID_SIG') payload = strippedRelease
      else if (attackType === 'FREEZE_CLASSICAL_RELEASE') payload = staleClassicalRelease
      else if (attackType === 'STALE_SUITES_POLICY') payload = staleSuitesRelease
      else if (attackType === 'LAGGING_COLLUSION_FREEZE') payload = staleClassicalRelease
    } else if (isLagging && attackType === 'LAGGING_COLLUSION_FREEZE') {
      // During active deprecation window, 4 honest lagging mirrors still hold the pre-rotation head
      payload = staleClassicalRelease
    }

    nodes.push({
      id: `node-${i}`,
      isHostile,
      isLagging,
      ok: !transientDown,
      payload: transientDown ? null : payload,
    })
  }

  // Pre-draw deterministic distinct-operator shuffle order for random-sampling clients (CRN)
  const shuffledOrder = shuffle(nodes, rng)

  // Client already holds a local checkpoint at `cpSeq` and knows `keyLogPqSeq` (strict monotonic pin)
  return {
    attackType,
    cpSeq,
    latestSeq,
    pinnedKeyLogSeq: keyLogPqSeq,
    pinnedSuitesPolicyVer: suitesPolicyVer,
    pinnedRequiredSuites: ['ssh-mldsa44-ed25519'],
    nodes,
    shuffledOrder,
  }
}

function evaluateDeprecationSync(trial, policy) {
  const { K, strictSuitePin, monotonicCheckpoint, randomDistinctSample, poolFailoverOnReject } = policy
  const pool = randomDistinctSample ? trial.shuffledOrder : trial.nodes

  const acceptedCandidates = []
  let idx = 0
  let queried = 0
  let targetQueries = K

  const verifyPayload = (p) => {
    if (!p) return { valid: false, downgraded: false }
    if (!p.validClassicalSig && !p.validPqSig) return { valid: false, downgraded: false }

    if (strictSuitePin) {
      // Enforce `head.entry.suites ∪ policy.requiredSuites` (verify-before-parse)
      const hasAllRequired =
        trial.pinnedRequiredSuites.every((s) => p.suites.includes(s)) &&
        p.requiredSuites.every((s) => p.suites.includes(s)) &&
        p.validPqSig
      if (!hasAllRequired) return { valid: false, downgraded: false }
    }

    if (monotonicCheckpoint) {
      // Refuse key-log rollback, suites.json downgrade, or release sequence rollback
      if (p.keyLogSeq < trial.pinnedKeyLogSeq) return { valid: false, downgraded: false }
      if (p.suitesPolicyVer < trial.pinnedSuitesPolicyVer) return { valid: false, downgraded: false }
      if (p.seq < trial.cpSeq) return { valid: false, downgraded: false }
    }

    return { valid: true, downgraded: p.isDowngraded }
  }

  while (idx < pool.length && queried < targetQueries) {
    const node = pool[idx++]
    queried++
    if (!node.ok) {
      if (poolFailoverOnReject && targetQueries < pool.length) targetQueries++
      continue
    }
    const verdict = verifyPayload(node.payload)
    if (verdict.valid) {
      acceptedCandidates.push({ payload: node.payload, downgraded: verdict.downgraded })
    } else if (poolFailoverOnReject && targetQueries < pool.length) {
      // Strict signature/suite or monotonic-checkpoint failure triggers failover to next registry node!
      targetQueries++
    }
  }

  if (acceptedCandidates.length === 0) {
    return { downgradeAccepted: false, freshRecovered: false, stalled: true }
  }

  // Pick highest valid sequence (permissive client without suite pin accepts downgraded payload if first or tied)
  acceptedCandidates.sort((a, b) => b.payload.seq - a.payload.seq)
  const chosen = acceptedCandidates[0]
  return {
    downgradeAccepted: chosen.downgraded,
    freshRecovered: !chosen.downgraded && chosen.payload.seq === trial.latestSeq,
    stalled: false,
  }
}

function runRegimeB(opts) {
  const { seedsB, trialsPerSeedB, json } = opts
  const totalTrials = seedsB * trialsPerSeedB
  const attacks = ['STRIP_HYBRID_SIG', 'FREEZE_CLASSICAL_RELEASE', 'STALE_SUITES_POLICY', 'LAGGING_COLLUSION_FREEZE']

  if (!json) {
    writeLine('\n================================================================================')
    writeLine(
      `REGIME B: Hostile Downgrade & Freeze Attack During Deprecation (${seedsB} seeds x ${trialsPerSeedB} = ${totalTrials} trials/atk)`,
    )
    writeLine('================================================================================')
    writeLine(
      'M = 12 nodes (5 honest updated, 4 honest lagging, 3 hostile). Comparing permissive vs strict suite-pinning + monotonic checkpoints.\n',
    )
  }

  const trialsByAttack = new Map()
  for (let a = 0; a < attacks.length; a++) {
    const atk = attacks[a]
    const list = []
    for (let s = 0; s < seedsB; s++) {
      const rng = createRng(deriveSeed(BASE_SEED, 2, s, a))
      for (let t = 0; t < trialsPerSeedB; t++) {
        list.push(buildDeprecationTrial(rng, s, t, atk))
      }
    }
    trialsByAttack.set(atk, list)
  }

  const policies = [
    {
      key: 'permissive-k1',
      label: 'Permissive K=1 (accept any valid sig)',
      K: 1,
      strictSuitePin: false,
      monotonicCheckpoint: false,
      randomDistinctSample: false,
      poolFailoverOnReject: false,
    },
    {
      key: 'permissive-k3',
      label: 'Permissive K=3 (random nodes, no suite pin)',
      K: 3,
      strictSuitePin: false,
      monotonicCheckpoint: false,
      randomDistinctSample: true,
      poolFailoverOnReject: false,
    },
    {
      key: 'strict-k1',
      label: 'Strict Suite-Pin + Checkpoint K=1 (no failover)',
      K: 1,
      strictSuitePin: true,
      monotonicCheckpoint: true,
      randomDistinctSample: false,
      poolFailoverOnReject: false,
    },
    {
      key: 'strict-k3-norep',
      label: 'Strict Suite-Pin + Checkpoint K=3 (no pool replace)',
      K: 3,
      strictSuitePin: true,
      monotonicCheckpoint: true,
      randomDistinctSample: true,
      poolFailoverOnReject: false,
    },
    {
      key: 'strict-k3-failover',
      label: 'Strict Suite-Pin + Checkpoint + Failover K=3',
      K: 3,
      strictSuitePin: true,
      monotonicCheckpoint: true,
      randomDistinctSample: true,
      poolFailoverOnReject: true,
    },
  ]

  const rows = []
  const displayRows = []
  for (const pol of policies) {
    const byAttack = {}
    let allDowngrades = 0
    let allFresh = 0
    let allCount = 0

    for (const atk of attacks) {
      const trials = trialsByAttack.get(atk)
      let dg = 0
      let fr = 0
      let st = 0
      for (const tr of trials) {
        const res = evaluateDeprecationSync(tr, pol)
        if (res.downgradeAccepted) dg++
        if (res.freshRecovered) fr++
        if (res.stalled) st++
      }
      byAttack[atk] = {
        downgradeRate: dg / trials.length,
        freshRecoveryRate: fr / trials.length,
        stallRate: st / trials.length,
      }
      allDowngrades += dg
      allFresh += fr
      allCount += trials.length
    }

    const overallDowngradeRate = allDowngrades / allCount
    const overallFreshRecoveryRate = allFresh / allCount
    rows.push({
      key: pol.key,
      label: pol.label,
      overallDowngradeRate,
      overallFreshRecoveryRate,
      byAttack,
    })

    displayRows.push([
      pol.label,
      pct(byAttack.STRIP_HYBRID_SIG.downgradeRate, 1),
      pct(byAttack.FREEZE_CLASSICAL_RELEASE.downgradeRate, 1),
      pct(byAttack.STALE_SUITES_POLICY.downgradeRate, 1),
      pct(byAttack.LAGGING_COLLUSION_FREEZE.downgradeRate, 1),
      pct(overallDowngradeRate, 2),
      pct(overallFreshRecoveryRate, 1),
    ])
  }

  if (!json) {
    printTable(
      ['Client Policy', 'Strip DG%', 'Freeze DG%', 'Suites DG%', 'LagColl DG%', 'All DG%', 'Fresh PQ Rec%'],
      displayRows,
    )
  }

  return { totalTrialsPerAttack: totalTrials, rows }
}

// ===========================================================================
// REGIME C: Delegation Head & Root-Key Rollout (`xpscapes-delegation@1`)
// ===========================================================================

function generateDelegationWorld(seed) {
  const rng = createRng(deriveSeed(BASE_SEED, 3, seed))
  const HORIZON_DAYS = 180
  // Jitter rotation day across [28..42] so rotations land at every phase of any refresh cycle
  const ROTATION_DAY = randInt(rng, 28, 42)
  const net = buildFederatedNetwork(rng)

  // Assign each client a persistent K=3 distinct-operator registry view + polling cadence
  const clientProfiles = net.clients.map((c) => {
    const checkPeriod = c.cohort === 'fast' ? 1 : c.cohort === 'weekly' ? randInt(rng, 2, 7) : randInt(rng, 7, 14)
    const phase = randInt(rng, 0, checkPeriod - 1)
    const registrySample = sampleWithoutReplacement(net.nodes, 3, rng).map((n) => n.id)
    return { ...c, checkPeriod, phase, registrySample }
  })

  // Randomize honest lagging node sync stall events (1-3 occasional mirror stalls per lagging node)
  const laggingStallDays = new Map()
  for (const n of net.nodes) {
    if (n.role === 'honest-lagging') {
      laggingStallDays.set(n.id, randInt(rng, 4, 11))
    } else if (n.role === 'honest-updated') {
      laggingStallDays.set(n.id, randInt(rng, 0, 1))
    } else {
      laggingStallDays.set(n.id, 9999)
    }
  }

  return {
    HORIZON_DAYS,
    ROTATION_DAY,
    nodes: net.nodes,
    nodeById: new Map(net.nodes.map((n) => [n.id, n])),
    clientProfiles,
    laggingStallDays,
  }
}

function evaluateDelegationConfig(worlds, cfg) {
  const { lifetimeL, strictExpiry, eclipsedToHostile } = cfg
  const refreshCadence = Math.max(1, Math.floor(lifetimeL / 2))
  const seedMetrics = []

  for (const world of worlds) {
    // Delegation head timeline issued by honest root/delegate:
    // Before ROTATION_DAY: delegate D1 refreshed every `refreshCadence` days, valid for `lifetimeL` days.
    // Last D1 head before revocation was issued on `lastD1IssuedDay <= ROTATION_DAY - 1`
    // and expires on `lastD1ExpiresDay = lastD1IssuedDay + lifetimeL` (at most `ROTATION_DAY + lifetimeL - 1`).
    let lastD1IssuedDay = 0
    for (let d = 0; d <= world.ROTATION_DAY; d += refreshCadence) lastD1IssuedDay = d
    const lastD1ExpiresDay = lastD1IssuedDay + lifetimeL

    // On ROTATION_DAY, cold root publishes root rotation + fresh D2 delegation head (seq incremented)
    // and continues refreshing D2 every `refreshCadence` days.
    const latestValidHeadOnNode = (node, day) => {
      if (node.role === 'hostile') {
        // Hostile node withholds root rotation forever and replays the last D1 head
        return {
          delegate: 'D1',
          issuedDay: lastD1IssuedDay,
          expiresDay: lastD1ExpiresDay,
        }
      }

      const lag = world.laggingStallDays.get(node.id)
      const effectiveDay = Math.max(0, day - lag)
      if (effectiveDay < world.ROTATION_DAY) {
        const issued = Math.floor(effectiveDay / refreshCadence) * refreshCadence
        return {
          delegate: 'D1',
          issuedDay: issued,
          expiresDay: issued + lifetimeL,
        }
      }
      const postDays = effectiveDay - world.ROTATION_DAY
      const issued = world.ROTATION_DAY + Math.floor(postDays / refreshCadence) * refreshCadence
      return {
        delegate: 'D2',
        issuedDay: issued,
        expiresDay: issued + lifetimeL,
      }
    }

    const recoveryDelays = []
    let maxWithholdingObserved = 0
    let postExpiryReplaysTotal = 0
    let postExpiryReplaysAccepted = 0
    let preRotationHonestChecks = 0
    let preRotationFalseExpiries = 0

    for (const client of world.clientProfiles) {
      const queriedNodes = eclipsedToHostile
        ? world.nodes.filter((n) => n.role === 'hostile').slice(0, 1)
        : client.registrySample.map((id) => world.nodeById.get(id))

      let recoveredDay = null
      let lastAcceptedRevokedD1Day = world.ROTATION_DAY - 1

      for (let day = 0; day < world.HORIZON_DAYS; day++) {
        if (day % client.checkPeriod !== client.phase) continue

        const responses = queriedNodes.map((n) => latestValidHeadOnNode(n, day))

        // Client evaluates heads: check strict expiry (`day <= head.expiresDay`)
        const validHeads = []
        let sawExpiredReplay = false
        for (const h of responses) {
          const isExpired = day > h.expiresDay
          if (day >= world.ROTATION_DAY && h.delegate === 'D1' && isExpired) {
            sawExpiredReplay = true
            postExpiryReplaysTotal++
          }
          if (!isExpired || !strictExpiry) {
            if (day >= world.ROTATION_DAY && h.delegate === 'D1' && isExpired && !strictExpiry) {
              postExpiryReplaysAccepted++
            }
            validHeads.push(h)
          }
        }

        if (day < world.ROTATION_DAY) {
          // Honest pre-rotation steady state: measure false expiry outages caused by lagging nodes
          preRotationHonestChecks++
          if (validHeads.length === 0) preRotationFalseExpiries++
          continue
        }

        // Post-rotation: pick freshest valid head (D2 beats D1)
        const hasD2 = validHeads.some((h) => h.delegate === 'D2')
        if (hasD2) {
          if (recoveredDay === null) recoveredDay = day
        } else if (validHeads.some((h) => h.delegate === 'D1')) {
          // Client still accepts withheld/replayed D1
          lastAcceptedRevokedD1Day = day
        } else if (sawExpiredReplay && strictExpiry) {
          // Strict expiry halted the replay cleanly (stop and prompt user!)
        }
      }

      const withholdingDays = Math.max(0, lastAcceptedRevokedD1Day - world.ROTATION_DAY)
      if (withholdingDays > maxWithholdingObserved) maxWithholdingObserved = withholdingDays
      if (recoveredDay !== null) recoveryDelays.push(recoveredDay - world.ROTATION_DAY)
    }

    // Also measure catch-up recovery when an initially lagging-only view catches up
    const laggingNodes = world.nodes.filter((n) => n.role === 'honest-lagging')
    const maxLagCatchup = Math.max(...laggingNodes.map((n) => world.laggingStallDays.get(n.id)))
    const meanLagCatchup = mean(laggingNodes.map((n) => world.laggingStallDays.get(n.id)))

    seedMetrics.push({
      maxWithholdingDays: maxWithholdingObserved,
      meanRecoveryDays: recoveryDelays.length ? mean(recoveryDelays) : world.HORIZON_DAYS - world.ROTATION_DAY,
      p95RecoveryDays: recoveryDelays.length ? quantile(recoveryDelays, 0.95) : world.HORIZON_DAYS - world.ROTATION_DAY,
      meanLagNodeCatchUpDays: meanLagCatchup,
      maxLagNodeCatchUpDays: maxLagCatchup,
      postExpiryReplayAcceptRate: postExpiryReplaysTotal ? postExpiryReplaysAccepted / postExpiryReplaysTotal : 0,
      falseExpiryOutageRate: preRotationHonestChecks ? preRotationFalseExpiries / preRotationHonestChecks : 0,
      refreshesPerYear: 365 / refreshCadence,
    })
  }

  return {
    lifetimeL,
    refreshCadence,
    strictExpiry,
    eclipsedToHostile,
    maxWithholdingDays: Math.max(...seedMetrics.map((m) => m.maxWithholdingDays)),
    meanWithholdingBound: mean(seedMetrics.map((m) => m.maxWithholdingDays)),
    meanRecoveryDays: mean(seedMetrics.map((m) => m.meanRecoveryDays)),
    p95RecoveryDays: mean(seedMetrics.map((m) => m.p95RecoveryDays)),
    meanLagNodeCatchUpDays: mean(seedMetrics.map((m) => m.meanLagNodeCatchUpDays)),
    postExpiryReplayAcceptRate: mean(seedMetrics.map((m) => m.postExpiryReplayAcceptRate)),
    falseExpiryOutageRate: mean(seedMetrics.map((m) => m.falseExpiryOutageRate)),
    refreshesPerYear: mean(seedMetrics.map((m) => m.refreshesPerYear)),
  }
}

function runRegimeC(opts) {
  const { seedsC, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine(`REGIME C: Delegation Head & Root-Key Rollout (xpscapes-delegation@1, ${seedsC} seeds)`)
    writeLine('================================================================================')
    writeLine(
      'Cold root rotates delegate D1 -> D2 on Days 28-42. Testing delegation head lifetime L (7d, 14d, 30d, 90d),',
    )
    writeLine(
      'strict expiry vs permissive grace, lagging node catch-up, and worst-case eclipsed withholding bounds (<= L).\n',
    )
  }

  const worlds = Array.from({ length: seedsC }, (_, s) => generateDelegationWorld(s))
  const configs = [
    {
      key: 'l7-strict',
      label: 'L=7d  (refresh 3d, strict expiry, K=3)',
      lifetimeL: 7,
      strictExpiry: true,
      eclipsedToHostile: false,
    },
    {
      key: 'l14-strict',
      label: 'L=14d (refresh 7d, strict expiry, K=3)',
      lifetimeL: 14,
      strictExpiry: true,
      eclipsedToHostile: false,
    },
    {
      key: 'l14-eclipsed',
      label: 'L=14d (refresh 7d, strict expiry, Eclipsed K=1)',
      lifetimeL: 14,
      strictExpiry: true,
      eclipsedToHostile: true,
    },
    {
      key: 'l14-permissive',
      label: 'L=14d (refresh 7d, permissive grace, Eclipsed)',
      lifetimeL: 14,
      strictExpiry: false,
      eclipsedToHostile: true,
    },
    {
      key: 'l30-strict',
      label: 'L=30d (refresh 15d, strict expiry, K=3)',
      lifetimeL: 30,
      strictExpiry: true,
      eclipsedToHostile: false,
    },
    {
      key: 'l90-strict',
      label: 'L=90d (refresh 45d, strict expiry, K=3)',
      lifetimeL: 90,
      strictExpiry: true,
      eclipsedToHostile: false,
    },
  ]

  const rows = configs.map((c) => ({
    key: c.key,
    label: c.label,
    ...evaluateDelegationConfig(worlds, c),
  }))

  if (!json) {
    printTable(
      ['Delegation Policy', 'Max Withhold', 'Mean Recov', 'p95 Recov', 'Post-Exp Replay', 'False Expiry', 'Refr/Yr'],
      rows.map((r) => [
        r.label,
        `${fmt(r.maxWithholdingDays, 1)} d`,
        r.eclipsedToHostile ? 'eclipsed' : `${fmt(r.meanRecoveryDays, 1)} d`,
        r.eclipsedToHostile ? 'eclipsed' : `${fmt(r.p95RecoveryDays, 1)} d`,
        pct(r.postExpiryReplayAcceptRate, 1),
        pct(r.falseExpiryOutageRate, 2),
        fmt(r.refreshesPerYear, 1),
      ]),
    )
  }

  return { rows }
}

// ===========================================================================
// REGIME D: Content / Scape Schema Upgrade (`closure2:` / `pal` Capability Bumps)
// ===========================================================================

function generateSchemaWorld(seed) {
  const rng = createRng(deriveSeed(BASE_SEED, 4, seed))
  const HORIZON_DAYS = 180
  const net = buildFederatedNetwork(rng)
  const creators = net.clients.filter((c) => c.isCreator)

  // Each creator adopts cap@2 once upgraded + small creative adoption lag (3-20d)
  const creatorAdoptionOffset = new Map()
  for (const c of creators) {
    creatorAdoptionOffset.set(c.id, c.upgradeDelayDays + randInt(rng, 3, 20))
  }

  // Generate 180 days of creator publications & reader consumption events
  const publications = []
  for (let day = 0; day < HORIZON_DAYS; day++) {
    for (const c of creators) {
      if (day % c.publishCadenceDays === c.publishPhase) {
        publications.push({
          id: `closure2:${sha256Short(`cap:${seed}:${c.id}:${day}`)}`,
          creatorId: c.id,
          day,
          creatorReadyDay: creatorAdoptionOffset.get(c.id),
        })
      }
    }
  }

  // Generate reader open attempts across both pinned offline `.scape` and live node streams
  const openEvents = []
  for (let day = 1; day < HORIZON_DAYS; day++) {
    const availablePubs = publications.filter((p) => p.day <= day)
    if (!availablePubs.length) continue
    for (const reader of net.clients) {
      if (rng() >= reader.onlineProbPerDay) continue
      const pub = availablePubs[randInt(rng, 0, availablePubs.length - 1)]
      const sampledNodes = sampleWithoutReplacement(net.nodes, 3, rng).map((n) => n.id)
      const singleNodeId = sampledNodes[0]
      openEvents.push({
        day,
        pub,
        readerId: reader.id,
        cohort: reader.cohort,
        readerUpgradeDay: reader.upgradeDelayDays,
        sampledNodes,
        singleNodeId,
      })
    }
  }

  return {
    HORIZON_DAYS,
    clients: net.clients,
    creators,
    nodes: net.nodes,
    nodeById: new Map(net.nodes.map((n) => [n.id, n])),
    creatorAdoptionOffset,
    openEvents,
  }
}

function evaluateSchemaPolicy(worlds, cfg) {
  const { creatorRequiresLeadDays, provideFallbackInUsed, verifyClosure2Locally, multiNodeLayeredLookup } = cfg
  const seedMetrics = []

  for (const world of worlds) {
    let adoptedCreatorsDay180 = 0
    for (const c of world.creators) {
      const readyDay = world.creatorAdoptionOffset.get(c.id)
      if (readyDay <= world.HORIZON_DAYS) adoptedCreatorsDay180++
    }

    let offlineTotal = 0
    let offlineCompat = 0
    let cap2Total = 0
    let cap2OfflineCompat = 0
    let liveTotal = 0
    let liveCompat = 0
    let archivalTotal = 0
    let archivalCompat = 0
    let tamperedAttempts = 0
    let tamperedAccepted = 0

    for (const ev of world.openEvents) {
      const pubUsesCap2 = ev.pub.day >= ev.pub.creatorReadyDay
      const hardRequiresCap2 = pubUsesCap2 && (!provideFallbackInUsed || ev.pub.day >= creatorRequiresLeadDays)

      const readerHasCap2 = ev.day >= ev.readerUpgradeDay

      // 1. Pinned offline `.scape` package verification & playback
      offlineTotal++
      let offlineOk = true
      if (pubUsesCap2) {
        cap2Total++
        if (readerHasCap2) {
          offlineOk = true
        } else if (provideFallbackInUsed && !hardRequiresCap2) {
          // `:used [cap@2]` with `cap@1` fallback plays cleanly on older readers
          offlineOk = true
        } else {
          offlineOk = false
        }
        if (offlineOk) cap2OfflineCompat++
      }
      if (offlineOk) offlineCompat++

      // 2. Live node stream (remote catalog + borrowed `closure2:` parts from federated nodes)
      liveTotal++
      const initialIds = multiNodeLayeredLookup ? ev.sampledNodes : [ev.singleNodeId]
      const orderedNodes = multiNodeLayeredLookup
        ? [...initialIds.map((id) => world.nodeById.get(id)), ...world.nodes.filter((n) => !initialIds.includes(n.id))]
        : [world.nodeById.get(ev.singleNodeId)]

      let fetchedHonestBlob = false
      let fetchedTamperedBlob = false
      let sawHostileTamper = false

      const maxAttempts = multiNodeLayeredLookup ? orderedNodes.length : 1
      for (let idx = 0; idx < maxAttempts; idx++) {
        const n = orderedNodes[idx]
        if (n.role === 'hostile') {
          sawHostileTamper = true
          if (!verifyClosure2Locally) {
            fetchedTamperedBlob = true
            break
          }
          // With local `closure2:` + SHA-256 manifest verification, tampered bytes are rejected
          // and layered lookup fails over to the next registry node!
          continue
        }
        // Honest node: check whether node has indexed `cap@2` and mirrored this release yet
        const ageDays = ev.day - ev.pub.day
        const nodeHasSchema = !pubUsesCap2 || ev.day >= n.upgradeDelayDays
        const nodeHasRelease = ageDays >= n.mirrorLagDays
        if (nodeHasSchema && nodeHasRelease) {
          fetchedHonestBlob = true
          break
        }
      }

      if (sawHostileTamper) {
        tamperedAttempts++
        if (fetchedTamperedBlob && !fetchedHonestBlob) tamperedAccepted++
      }

      const liveOk = fetchedHonestBlob && offlineOk
      if (liveOk) liveCompat++

      if (ev.cohort === 'archival') {
        archivalTotal++
        if (offlineOk && liveOk) archivalCompat++
      }
    }

    seedMetrics.push({
      creatorAdoptionDay180: adoptedCreatorsDay180 / world.creators.length,
      offlineReaderCompat: offlineTotal ? offlineCompat / offlineTotal : 1,
      cap2ReaderCompat: cap2Total ? cap2OfflineCompat / cap2Total : 1,
      liveStreamCompat: liveTotal ? liveCompat / liveTotal : 1,
      archivalReaderCompat: archivalTotal ? archivalCompat / archivalTotal : 1,
      tamperedClosureAcceptRate: tamperedAttempts ? tamperedAccepted / tamperedAttempts : 0,
    })
  }

  return {
    creatorAdoptionDay180: mean(seedMetrics.map((m) => m.creatorAdoptionDay180)),
    offlineReaderCompat: mean(seedMetrics.map((m) => m.offlineReaderCompat)),
    cap2ReaderCompat: mean(seedMetrics.map((m) => m.cap2ReaderCompat)),
    liveStreamCompat: mean(seedMetrics.map((m) => m.liveStreamCompat)),
    archivalReaderCompat: mean(seedMetrics.map((m) => m.archivalReaderCompat)),
    tamperedClosureAcceptRate: mean(seedMetrics.map((m) => m.tamperedClosureAcceptRate)),
  }
}

function runRegimeD(opts) {
  const { seedsD, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine(`REGIME D: Content / Scape Schema Upgrade (closure2: / pal capability bumps, ${seedsD} seeds)`)
    writeLine('================================================================================')
    writeLine('Rolling out a new Pal capability (cap@2) across N=60 creators/readers and M=12 nodes over 180 days.')
    writeLine(
      'Comparing hard :requires bumps vs :used fallback, pinned offline .scape packages, and layered verifying lookup.\n',
    )
  }

  const worlds = Array.from({ length: seedsD }, (_, s) => generateSchemaWorld(s))
  const policies = [
    {
      key: 'hard-requires-unverified',
      label: 'Hard :requires [cap@2] (0d lead, K=1, unverified)',
      creatorRequiresLeadDays: 0,
      provideFallbackInUsed: false,
      verifyClosure2Locally: false,
      multiNodeLayeredLookup: false,
    },
    {
      key: 'hard-requires-verified',
      label: 'Hard :requires [cap@2] (0d lead, closure2: verified, K=3)',
      creatorRequiresLeadDays: 0,
      provideFallbackInUsed: false,
      verifyClosure2Locally: true,
      multiNodeLayeredLookup: true,
    },
    {
      key: 'used-fallback-k1',
      label: 'Graceful :used [cap@2] fallback (closure2: verified, K=1)',
      creatorRequiresLeadDays: 9999,
      provideFallbackInUsed: true,
      verifyClosure2Locally: true,
      multiNodeLayeredLookup: false,
    },
    {
      key: 'staged-60d-layered',
      label: 'Staged 60d Lead + :used fallback + Layered Verifying K=3',
      creatorRequiresLeadDays: 60,
      provideFallbackInUsed: true,
      verifyClosure2Locally: true,
      multiNodeLayeredLookup: true,
    },
    {
      key: 'permanent-fallback-layered',
      label: 'Pinned .scape + :used Fallback + Layered Verifying K=3',
      creatorRequiresLeadDays: 9999,
      provideFallbackInUsed: true,
      verifyClosure2Locally: true,
      multiNodeLayeredLookup: true,
    },
  ]

  const rows = policies.map((p) => ({
    key: p.key,
    label: p.label,
    ...evaluateSchemaPolicy(worlds, p),
  }))

  if (!json) {
    printTable(
      [
        'Schema Rollout Policy',
        'Adopt(180d)',
        'Cap2 OK',
        'Offline .scape',
        'Live Stream',
        'Archival OK',
        'Tamper Acc%',
      ],
      rows.map((r) => [
        r.label,
        pct(r.creatorAdoptionDay180, 1),
        pct(r.cap2ReaderCompat, 1),
        pct(r.offlineReaderCompat, 1),
        pct(r.liveStreamCompat, 1),
        pct(r.archivalReaderCompat, 1),
        pct(r.tamperedClosureAcceptRate, 2),
      ]),
    )
  }

  return { rows }
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

export function runUpgradeRolloutSimulation(options = {}) {
  const quick = Boolean(options.quick)
  const json = Boolean(options.json)
  const seedsA = quick ? 12 : 100
  const seedsB = quick ? 15 : 120
  const trialsPerSeedB = quick ? 10 : 15
  const seedsC = quick ? 12 : 100
  const seedsD = quick ? 12 : 100
  const opts = { seedsA, seedsB, trialsPerSeedB, seedsC, seedsD, quick, json }

  const t0 = performance.now()
  if (!json) {
    writeLine('XP Scapes — Protocol, Delegation & Post-Quantum Upgrade Rollout Simulation')
    writeLine(
      `Mode: ${quick ? 'quick' : 'full'} | Master seed: ${BASE_SEED} | Network: N=${NUM_CLIENTS} clients, M=${NUM_NODES} nodes | Node: ${process.version}`,
    )
  }

  const regimeA = runRegimeA(opts)
  const regimeB = runRegimeB(opts)
  const regimeC = runRegimeC(opts)
  const regimeD = runRegimeD(opts)

  const elapsedMs = Math.round(performance.now() - t0)
  const result = {
    suite: 'upgrade-rollout',
    mode: quick ? 'quick' : 'full',
    masterSeed: BASE_SEED,
    network: { clients: NUM_CLIENTS, nodes: NUM_NODES },
    seeds: { regimeA: seedsA, regimeB: seedsB, regimeC: seedsC, regimeD: seedsD },
    elapsedMs,
    regimeA,
    regimeB,
    regimeC,
    regimeD,
  }

  if (json) {
    writeLine(JSON.stringify(result, null, 2))
  } else {
    writeLine(`\nCompleted all 4 upgrade rollout regimes in ${(elapsedMs / 1000).toFixed(2)}s.`)
  }

  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2))
  runUpgradeRolloutSimulation(cli)
}
