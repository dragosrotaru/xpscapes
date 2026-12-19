/**
 * Fast deterministic regression suite for all three XP Scapes adversarial
 * network simulations (`discovery-sybil`, `network-resilience`, `upgrade-rollout`).
 *
 * Invokes each simulator in `--quick --json` mode and asserts core protocol
 * invariants without external test dependencies.
 *
 * Run:
 *   node --test apps/node/tools/simulations/simulations.test.mjs
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SIM_DIR = dirname(fileURLToPath(import.meta.url))

function runSimulatorJson(filename) {
  const scriptPath = join(SIM_DIR, filename)
  const started = performance.now()
  const stdout = execFileSync(process.execPath, [scriptPath, '--quick', '--json'], {
    encoding: 'utf8',
    maxBuffer: 1 << 24,
  })
  const wallMs = Math.round(performance.now() - started)
  const data = JSON.parse(stdout)
  return { data, wallMs }
}

describe('adversarial network simulation suite (--quick --json)', () => {
  it('verifies discovery-sybil invariants (Work-First privacy, agent block, pull caps, Tell-Bob, echo chambers)', () => {
    const { data } = runSimulatorJson('discovery-sybil.mjs')
    assert.equal(data.suite, 'discovery-sybil')
    assert.equal(data.mode, 'quick')
    assert.equal(data.masterSeed, 20261217)

    // Scenario 1: Work-First Creators Cap6 keeps strong reach while slashing edge leakage vs full know-list
    const s1Full80 = data.scenario1.rows.find((r) => r.n === 200 && r.key === 'full-fair-80')
    const s1Work80 = data.scenario1.rows.find((r) => r.n === 200 && r.key === 'work-first-80')
    assert.ok(s1Full80 && s1Work80)
    assert.ok(s1Work80.newcomerReach >= 0.25, `expected Work-First reach >= 25%, got ${s1Work80.newcomerReach}`)
    assert.ok(
      s1Work80.edgeLeakage < s1Full80.edgeLeakage * 0.6,
      `expected Work-First edge leak (${s1Work80.edgeLeakage}) < 60% of full list (${s1Full80.edgeLeakage})`,
    )

    // Scenario 2: Rogue AI agent key produces strictly 0.0% pollution
    for (const row of data.scenario2.rows.filter((r) => r.key === 'agent-block')) {
      assert.equal(row.r1VictimPoll, 0)
      assert.equal(row.cumAllPoll, 0)
    }

    // Scenario 2: Slot caps + pull caps crush 1000/r human slop cannon and cut fetch volume >= 5x
    const s2Naive = data.scenario2.rows.find((r) => r.n === 200 && r.key === 'human-naive')
    const s2SlotCap = data.scenario2.rows.find((r) => r.n === 200 && r.key === 'human-slotcap')
    assert.ok(s2Naive && s2SlotCap)
    assert.ok(s2Naive.cumAllPoll > 0.9)
    assert.ok(s2SlotCap.cumAllPoll < 0.02, `expected 20R net slop < 2%, got ${s2SlotCap.cumAllPoll}`)
    assert.ok(
      s2SlotCap.fetchPullCapPerNode * 5 < s2SlotCap.fetchDisplayOnlyPerNode,
      'expected transport pull cap to cut fetches by > 5x',
    )

    // Scenario 2D: Decaying attenuation + Tell-Bob restores honest bridge delivery after temporary compromise
    const s2Perm = data.scenario2.recoveryRows.find((r) => r.n === 200 && r.key === 'permanent')
    const s2Restore = data.scenario2.recoveryRows.find((r) => r.n === 200 && r.key === 'decay-tellbob')
    assert.ok(s2Perm && s2Restore)
    assert.ok(s2Perm.postRecoveryDeliveryRate < 0.3)
    assert.ok(s2Restore.postRecoveryDeliveryRate >= 0.9)

    // Scenario 3: Subjective local & hardened Tell-Bob hold 100% direct visibility under 50-account brigade
    const s3Naive = data.scenario3.rows.find((r) => r.n === 200 && r.key === 'tellbob-naive')
    const s3Hard = data.scenario3.rows.find((r) => r.n === 200 && r.key === 'tellbob-hardened')
    const s3Local = data.scenario3.rows.find((r) => r.n === 200 && r.key === 'subjective-local')
    assert.ok(s3Naive && s3Hard && s3Local)
    assert.equal(s3Naive.introducerSuppressed, 1)
    assert.equal(s3Local.directVisibility, 1)
    assert.equal(s3Hard.directVisibility, 1)
    assert.ok(s3Hard.introducerSuppressed < 0.15)

    // Scenario 4: Shared cross-cluster venue achieves dual breakout where FoF-only & single-cluster venues stall
    const s4Fof = data.scenario4.rows.find((r) => r.n === 200 && r.key === 'fof-only')
    const s4ClusterA = data.scenario4.rows.find((r) => r.n === 200 && r.key === 'curated-a')
    const s4Shared = data.scenario4.rows.find((r) => r.n === 200 && r.key === 'curated-shared')
    assert.ok(s4Fof && s4ClusterA && s4Shared)
    assert.equal(s4Fof.dualBreakout, 0)
    assert.equal(s4ClusterA.dualBreakout, 0)
    assert.ok(s4Shared.reachB >= 0.1)
    assert.ok(s4Shared.dualBreakout >= 0.5)

    // Scenario 5: Work-First Creators Cap6 keeps hidden private non-creator exposure strictly at 0.0%
    const s5WorkRows = data.scenario5.optInSweep.filter((r) => r.key === 'work-first-6')
    assert.equal(s5WorkRows.length, 4)
    for (const row of s5WorkRows) {
      assert.equal(row.hiddenPrivNodeLeak, 0)
    }
    const s5Naive80 = data.scenario5.optInSweep.find((r) => r.key === 'naive-transitive' && r.optInRate === 0.8)
    assert.ok(s5Naive80 && s5Naive80.hiddenPrivNodeLeak > 0.8)
  })

  it('verifies network-resilience invariants (Venues 0% active D30 Sybil, R=3 >=95% survival, H=1 100% hedged failover)', () => {
    const { data } = runSimulatorJson('network-resilience.mjs')
    assert.equal(data.suite, 'network-resilience')
    assert.equal(data.mode, 'quick')
    assert.equal(data.masterSeed, 20261218)

    // Subsystem 1: Full Wave 3C holds active-reader Day-30 Sybil at strictly 0.0% with 100% honest retention
    const sub1Uncapped = data.subsystem1.oneDishonest.find((r) => r.key === 'uncapped')
    const sub1Wave3c1D = data.subsystem1.oneDishonest.find((r) => r.key === 'full-wave3c')
    const sub1Wave3c2D = data.subsystem1.twoDishonest.find((r) => r.key === 'full-wave3c')
    assert.ok(sub1Uncapped && sub1Wave3c1D && sub1Wave3c2D)
    assert.equal(sub1Uncapped.cumHonestShare, 0)
    assert.equal(sub1Wave3c1D.d30SybilActive, 0)
    assert.equal(sub1Wave3c2D.d30SybilActive, 0)
    assert.equal(sub1Wave3c1D.dishonestIsoDay30, 1)
    assert.equal(sub1Wave3c1D.honestRetentionDay30, 1)
    assert.ok(sub1Wave3c1D.cumHonestShare >= 0.75)
    assert.ok(sub1Wave3c1D.debutSubscriberReach >= 0.65)

    // Subsystem 1D: 7-day author dedup preserves weekly honest creator delivery far better than 30-day dedup
    const dedup7 = data.subsystem1.dedupSweep.find((r) => r.windowDays === 7)
    const dedup30 = data.subsystem1.dedupSweep.find((r) => r.windowDays === 30)
    assert.ok(dedup7 && dedup30)
    assert.ok(dedup7.weeklyHonestDelivery >= 0.75)
    assert.ok(dedup30.weeklyHonestDelivery < 0.35)

    // Subsystem 2: R=3 achieves >= 95% survival under 35% simultaneous permanent node loss
    for (const n of [20, 50]) {
      const r3 = data.subsystem2.staticLoss.find((r) => r.n === n && r.replicas === 3)
      assert.ok(r3)
      assert.ok(
        r3.survivalByLossPct['35'] >= 0.95,
        `expected N=${n} R=3 survival at 35% loss >= 95%, got ${r3.survivalByLossPct['35']}`,
      )
    }

    // Subsystem 2B: Active repair at R=3 maintains >= 99% survival at 35% churn
    const activeR3 = data.subsystem2.activeAndCorrelated.find((r) => r.key === 'active-indep' && r.replicas === 3)
    assert.ok(activeR3 && activeR3.survivalByLossPct['35'] >= 0.99)

    // Subsystem 2C: 512 MiB / 16 repos quota blocks 18 GiB disk bombers (0% host full) while fitting >= 98% honest creators
    const qUnbounded = data.subsystem2.quotaDefense.find((r) => r.key === 'unbounded')
    const q512 = data.subsystem2.quotaDefense.find((r) => r.key === 'grant-512')
    assert.ok(qUnbounded && q512)
    assert.ok(qUnbounded.hostExhaustionRate > 0.2)
    assert.equal(q512.hostExhaustionRate, 0)
    assert.ok(q512.honestPortfolioFit >= 0.98)
    assert.ok(q512.honestRejectRate < 0.01)

    // Subsystem 2E: 90d TTL with 30d renew lead + 14d grace has 0% live false eviction
    const ttl90 = data.subsystem2.grantExpiry.find((r) => r.ttlDays === 90 && r.renewLead === 30)
    assert.ok(ttl90)
    assert.equal(ttl90.falseEvictionRate, 0)

    // Subsystem 3A: Under H=1, Hedged K=3 detects 100% of all 7 attacks with 0% jump lockout
    const naiveK1 = data.subsystem3.h1Detection.find((r) => r.key === 'naive-k1')
    const hedgedK3 = data.subsystem3.h1Detection.find((r) => r.key === 'hedged-k3')
    assert.ok(naiveK1 && hedgedK3)
    assert.equal(naiveK1.jumpLockout, 1)
    assert.equal(hedgedK3.jumpLockout, 0)
    for (const [atk, rate] of Object.entries(hedgedK3.byAttack)) {
      assert.equal(rate, 1, `expected 100% H=1 detection for ${atk}, got ${rate}`)
    }

    // Subsystem 3B: Hedged K=3 cuts WITHHOLD_TARPIT p50 latency >= 3x vs unhedged Parallel K=3
    const parTarpit = data.subsystem3.h1Latency.find(
      (r) => r.policyKey === 'par-k3-rep' && r.attack === 'WITHHOLD_TARPIT',
    )
    const hedgeTarpit = data.subsystem3.h1Latency.find(
      (r) => r.policyKey === 'hedged-k3' && r.attack === 'WITHHOLD_TARPIT',
    )
    assert.ok(parTarpit && hedgeTarpit)
    assert.ok(
      hedgeTarpit.p50Ms * 3 <= parTarpit.p50Ms,
      `expected hedged tarpit p50 (${hedgeTarpit.p50Ms}ms) <= 1/3 of unhedged (${parTarpit.p50Ms}ms)`,
    )

    // Subsystem 3C: Under H=2 colluding hostiles, Hedged K=3 stays >= 99% while Parallel K=2 collapses to 0% on Stale/Equivoc
    const h2ParK2 = data.subsystem3.h2Detection.find((r) => r.key === 'par-k2-rep')
    const h2HedgedK3 = data.subsystem3.h2Detection.find((r) => r.key === 'hedged-k3')
    assert.ok(h2ParK2 && h2HedgedK3)
    assert.equal(h2ParK2.byAttack.STALE_FREEZE, 0)
    assert.equal(h2ParK2.byAttack.EQUIVOCATION_FORK, 0)
    for (const [atk, rate] of Object.entries(h2HedgedK3.byAttack)) {
      assert.ok(rate >= 0.99, `expected >= 99% H=2 detection for ${atk}, got ${rate}`)
    }
  })

  it('verifies upgrade-rollout invariants (0% downgrade, <= L delegation withholding, PQ archive survival, closure2 safety)', () => {
    const { data } = runSimulatorJson('upgrade-rollout.mjs')
    assert.equal(data.suite, 'upgrade-rollout')
    assert.equal(data.mode, 'quick')
    assert.equal(data.masterSeed, 20261219)

    // Regime A: Strict suite-pinning holds downgrade at 0.0%; 90d grace + PQ checkpoint keeps high continuity & 100% archive survival
    const flagDay = data.regimeA.rows.find((r) => r.key === 'flag-day-0d')
    const perm90 = data.regimeA.rows.find((r) => r.key === 'grace-90d-permissive')
    const strict90 = data.regimeA.rows.find((r) => r.key === 'grace-90d-strict')
    const strict180 = data.regimeA.rows.find((r) => r.key === 'grace-180d-strict')
    assert.ok(flagDay && perm90 && strict90 && strict180)
    assert.equal(flagDay.offlineArchiveSurvival, 0)
    assert.ok(perm90.downgradeSuccessRate > 0.1, 'expected permissive fallback to suffer downgrade attacks')
    assert.equal(strict90.downgradeSuccessRate, 0)
    assert.equal(strict180.downgradeSuccessRate, 0)
    assert.equal(strict90.offlineArchiveSurvival, 1)
    assert.ok(strict90.honestContinuityAll >= 0.99)
    assert.ok(strict90.honestContinuityArchival > flagDay.honestContinuityArchival + 0.15)

    // Regime B: Strict suite-pin + monotonic checkpoint + K=3 failover yields 0.0% downgrade AND 100.0% fresh PQ recovery
    const depPermK1 = data.regimeB.rows.find((r) => r.key === 'permissive-k1')
    const depPermK3 = data.regimeB.rows.find((r) => r.key === 'permissive-k3')
    const depStrictK3 = data.regimeB.rows.find((r) => r.key === 'strict-k3-failover')
    assert.ok(depPermK1 && depPermK3 && depStrictK3)
    assert.equal(depPermK1.overallDowngradeRate, 1)
    assert.ok(depPermK3.overallDowngradeRate > 0.05)
    assert.equal(depStrictK3.overallDowngradeRate, 0)
    assert.equal(depStrictK3.overallFreshRecoveryRate, 1)

    // Regime C: Strict expiry bounds withholding strictly <= L across all lifetimes (even eclipsed K=1)
    for (const row of data.regimeC.rows.filter((r) => r.strictExpiry)) {
      assert.ok(
        row.maxWithholdingDays <= row.lifetimeL,
        `expected max withholding (${row.maxWithholdingDays}d) <= L (${row.lifetimeL}d) for ${row.key}`,
      )
      assert.equal(row.postExpiryReplayAcceptRate, 0)
    }
    const delL14Strict = data.regimeC.rows.find((r) => r.key === 'l14-strict')
    const delL14Perm = data.regimeC.rows.find((r) => r.key === 'l14-permissive')
    assert.ok(delL14Strict && delL14Perm)
    assert.ok(delL14Strict.meanRecoveryDays < 6)
    assert.ok(delL14Strict.falseExpiryOutageRate < 0.005)
    assert.ok(delL14Perm.maxWithholdingDays > 100)
    assert.equal(delL14Perm.postExpiryReplayAcceptRate, 1)

    // Regime D: Local closure2: verification holds tampered acceptance at 0.0%; :used fallback + layered K=3 hits 100% compat
    const schUnver = data.regimeD.rows.find((r) => r.key === 'hard-requires-unverified')
    const schFallbackK1 = data.regimeD.rows.find((r) => r.key === 'used-fallback-k1')
    const schLayered = data.regimeD.rows.find((r) => r.key === 'permanent-fallback-layered')
    assert.ok(schUnver && schFallbackK1 && schLayered)
    assert.equal(schUnver.tamperedClosureAcceptRate, 1)
    assert.equal(schFallbackK1.tamperedClosureAcceptRate, 0)
    assert.equal(schLayered.tamperedClosureAcceptRate, 0)
    assert.equal(schLayered.offlineReaderCompat, 1)
    assert.equal(schLayered.liveStreamCompat, 1)
    assert.equal(schLayered.archivalReaderCompat, 1)
    assert.ok(schLayered.liveStreamCompat > schFallbackK1.liveStreamCompat + 0.25)
  })
})
