# Adversarial network simulations

This report records the empirical results from three deterministic adversarial network simulators for XP Scapes. Each simulator uses a seeded PRNG and Common Random Numbers across policies. All three scripts use zero external dependencies on Node ESM.

Related documents: [Phase 3 Master Plan](phase3-plan.md), [Post-quantum crypto-agility](crypto-agility.md), and [Policy change contract](packages/protocol/policy-change.md).

---

## Reproduction commands

Run the fast regression suite (under 3 seconds):

```bash
node --test apps/node/tools/simulations/simulations.test.mjs
```

Run each simulator in full multi-seed mode, quick CI mode, or machine-readable JSON mode:

```bash
node apps/node/tools/simulations/discovery-sybil.mjs --full
node apps/node/tools/simulations/network-resilience.mjs --full
node apps/node/tools/simulations/upgrade-rollout.mjs --full

# Fast CI sweep with JSON summary output
node apps/node/tools/simulations/discovery-sybil.mjs --quick --json
node apps/node/tools/simulations/network-resilience.mjs --quick --json
node apps/node/tools/simulations/upgrade-rollout.mjs --quick --json
```

Source scripts:

- [discovery-sybil.mjs](../apps/node/tools/simulations/discovery-sybil.mjs) — social discovery, slop containment, abuse brigades, echo chambers, and graph privacy (seed `20261217`).
- [network-resilience.mjs](../apps/node/tools/simulations/network-resilience.mjs) — Curated Venues (`xpscapes-venue@1`), Friend Hosting Grants (`xpscapes-host-grant@1`), and Multi-Node Failover chain walks (seed `20261218`).
- [upgrade-rollout.mjs](../apps/node/tools/simulations/upgrade-rollout.mjs) — post-quantum suite migration, hostile downgrade defenses, delegation head rollouts (`xpscapes-delegation@1`), and `closure2:` / `pal` capability bumps (seed `20261219`).
- [simulations.test.mjs](../apps/node/tools/simulations/simulations.test.mjs) — automated `node --test` invariant verifier for all three suites.

---

## Recommended protocol and client constants

This table lists the verified default parameters across all three simulation suites.

| Area | Parameter | Recommended default | Empirical basis |
| --- | --- | --- | --- |
| **2-Hop Discovery** | Shared contact surface | Work-First creators shelf (`cap = 6–8` + 1 newcomer slot); never export private `know` lists | Keeps 100% of newcomer 2-hop reach while holding hidden private non-creator exposure at `0.0%`. |
| | Introducer ordering | Per-introducer round-robin rotation | Stops hub starvation and lowers discovery Gini (`0.30–0.35`). |
| | Sync fetch limit | Per-peer transport pull cap (`10` manifests/round) + author burst stack | Cuts sync fetches `8×–51×` globally and `100×` for 1-hop victims under a `1,000`/round cannon. |
| | Local attenuation | Decaying local weight + key-rotation restore prompt | Rebounds honest bridge delivery after temporary compromise (`14.0%` to `99.3%–100.0%`). |
| **Curated Venues** (`xpscapes-venue@1`) | `totalVenueSlots` / `perVenueSlots` / `maxVenueShare` | `12` / day (compact `8`), `perVenueSlots = 3`, `maxVenueShare = 0.25` | Caps Day-1 single-venue share at `21.2%` (`V >= 4`) while delivering `75.3%` debut reach. |
| | `authorDedupWindow` / `contentDedup` | `7 days` (isolated per venue in production) + permanent `(release, manifest)` dedup | Cuts cross-venue spam slots by `55%` and peaks weekly honest creator delivery at `84.7%`. |
| | Local venue mute | Client-local attenuation (`>= 2–3` slop, `>= 45%`) and mute (`>= 4–6` slop, `>= 55%`) | Reaches `0.0%` active-reader Day-30 Sybil share and `100.0%` honest venue retention. |
| **Friend Hosting** (`xpscapes-host-grant@1`) | `targetReplicas (R)` | `3` total copies (`owner + 2 friends`; archival `4`), region-diverse | Survives `95.89%–96.86%` at `35%` simultaneous loss and `99.89%–99.94%` at `35%` churn with active repair. |
| | `maxBytes` / `maxRepos` | `512 MiB` / `16` repos (close-friend tier `1024 MiB` / `24`) | Fits `99.9%` of honest creator portfolios with `0.0%` host exhaustion under `18 GiB` disk bombers. |
| | `expires` / `mirrorInterval` | `90d` TTL (`30d` renew lead, `14d` grace); `6 h` friend poll (`1 h` primary) | Holds live false eviction at `0.00%`, caps zombie quota at `4.05%`, and holds RPO loss at `0.016%`. |
| **Multi-Node Failover** | `fanoutK` / `hedgeDelayMs` / `perNodeTimeoutMs` | `K = 3` distinct-operator nodes, `hedge = 300 ms`, `timeout = 1500 ms`, full-pool replace | Detects `100.00%` of all 7 attacks under `H = 1` (`0.0%` jump lockout) and cuts tarpit `p50` latency `4.1×`. |
| **PQ Migration** | Dual-signing grace window | `90 days` dual-sign (`ssh-ed25519` + `ssh-mldsa44-ed25519`) + pre-sunset PQ Merkle checkpoint | Reaches `99.5%` 365-day continuity (`100.0%` 90-day rollout, `90.9%` archival) and `100.0%` offline archive survival. |
| | Verifier strictness | Strict suite-pinning (`head.entry.suites ∪ policy.requiredSuites`) + monotonic checkpoints + `K = 3` failover | Holds downgrade success at `0.00%` across all 4 deprecation attacks with `100.0%` fresh PQ recovery. |
| **Delegation Rollout** (`xpscapes-delegation@1`) | Head lifetime `L` / refresh | `L = 14 days`, refresh every `7 days`, strict expiry (halt past `expires`) | Hard-bounds eclipsed withholding to `<= 14.0 d`, yields `0.0%` post-expiry replay, `0.01%` false expiry, and `3.2 d` mean recovery. |
| **Schema Upgrades** (`closure2:` / `pal`) | Capability rollout | `:used` fallback during `60+ day` reader lead + pinned `.scape` + local `closure2:` check + layered `K = 3` lookup | Holds tampered blob acceptance at `0.00%` and reaches `99.5%–100.0%` reader compatibility. |

---

## Suite 1 · Social discovery, anti-slop, and privacy (`discovery-sybil.mjs`)

**Setup:** Clustered small-world graphs of `N = 20, 200, 500` humans run for `20` rounds under Common Random Numbers (seed `20261217`). The suite tests 2-hop friend-of-friend (FoF) discovery, compromised human keys, 50-account downvote brigades, 2-cluster echo chambers, and passive graph scrapers.

### Emergent failure modes and verified mitigations

| # | Failure mode | Measured severity (`--full`) | Required protocol or UX mitigation | Verified result |
| --- | --- | --- | --- | --- |
| 1 | Exporting full `know` lists leaks private social graphs | At `50%–80%` opt-in, a `5%` scraper coalition reconstructs `45.8%–71.2%` of hidden edges and exposes `73.0%–92.8%` of private non-creators (`95.5%–99.7%` if transitive). Pass-on only (`0%`) stalls `22.5%–28.0%` of newcomers. | Never export private `know` lists. Use a Work-First, double-consent, topic-scoped Recommended Creators shelf (`cap = 6–8` + 1 rotating newcomer slot) with no transitive re-export. | Preserves newcomer reach (`30.1%` vs `29.7%` at `N = 200`; `13.1%` vs `12.7%` at `N = 500`), drops hidden private non-creator leak to `0.0%`, and cuts hidden-edge leak from `92.1%` to `25.6%`. |
| 2 | Degree-based sorting inside 2-hop slots starves newcomers | At `80%` opt-in, hub-biased sorting cuts newcomer reach (`29.7%` to `25.1%` at `N = 200`; `12.7%` to `10.9%` at `N = 500`) and raises Gini (`0.35` to `0.39`). | Use fair per-introducer round-robin rotation inside each friend's 1-slot budget. | Restores full newcomer reach and lowers Gini (`0.30–0.35`). |
| 3 | Permanent local attenuation breaks bridges after brief compromise | After a 3-round compromise of a bridge friend, permanent silent attenuation keeps `86.0%–88.4%` of honest future intros shadow-muted through Round 20. | Use time-decaying local attenuation unless the reader sets an explicit Mute/Block, plus a key-rotation restore prompt. | Honest post-recovery delivery rises from `14.0%` to `85.2%` (decay alone) and `99.3%–100.0%` (with rotation restore and hardened Tell-Bob). |
| 4 | UI slot caps alone leave a transport bandwidth DoS | Delegated AI agent keys produce `0.0%` pollution, but a compromised human key pumping `1,000` works/round still causes `363–2,373` sync fetches per honest node without pull caps. | Enforce per-peer transport pull budgets (`10` items/window), per-author burst stacks in `Following`, and hardware touch on human signing keys. | Cuts sync fetches `8×–51×` globally (`46–94` items) and `100×` for 1-hop victims; reduces 20-round net slop from `94%–100%` to `0.1%–0.4%`. |
| 5 | Open "Tell Bob" alerts enable brigade censorship | A 50-account brigade silences `100.0%` of introducers and collapses niche 2-hop reach (`42.8%` to `4.3%`) under naive open alerts or global scores. | Restrict "Tell Bob" to 1-to-1 mutual `know` contacts, human-only review (zero auto-throttle), rate limits, and signed abuse evidence. | Cuts introducer suppression from `100.0%` to `0.8%–10.0%`, keeping `100.0%` direct follower visibility and `30.7%–65.9%` niche reach. |
| 6 | Sparse social bridges fail to carry debuts across echo chambers | Under `98%` homophily and 6 intro slots/round, FoF-only gives `0.0%` reach and a single-cluster venue gives `0.1%–0.5%` Cluster B reach (`0.0%` dual breakout) even at `8%` bridges. | Support moderated cross-cluster venues and transparent cross-venue guest picks (`guestPicks`) with submission rate caps. | Cluster B reach rises from `0.1%` to `12.6%–19.8%`; dual breakout rises from `0.0%` to `40%` (`N = 20`), `80%` (`N = 200`), and `100%` (`N = 500`). |
| 7 | Pass-on headers leak residual creator edges at `0%` opt-in | Passive logging of `"via: friend"` pass-ons over 20 rounds infers `11.1%` of hidden creator edges (`0.0%` private non-creators). | Support direct unattributed links, keep pass-on lists ephemeral, and state this tradeoff clearly in opt-in UI. | Gives privacy-sensitive readers a zero-trail sharing mode. |

---

## Suite 2 · Venues, friend hosting, and multi-node failover (`network-resilience.mjs`)

**Setup:** Multi-seed Monte Carlo evaluation under Common Random Numbers (seed `20261218`): `120` seeds for Subsystems 1 and 2, and `150` seeds × `10` syncs (`1,500` trials per attack per policy) for Subsystem 3.

### Subsystem 1 · Curated Venues (`xpscapes-venue@1`)

Forty readers per seed subscribe to `2–6` venues (`80%` active local muters, `20%` passive readers) over `30` days with `12` daily slots. Dishonest venues flood an average of `5,605` fresh Sybil keys per seed plus content clones (`same`).

| Regime (1 Dishonest Venue) | D1 Max1 (all) | D1 Max1 (`V >= 4`) | D30 Sybil (Active) | D30 Sybil (All) | 30d Honest Share | Debut Seen | Debut Reach | Iso D30 | Honest Retained |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Uncapped (newest-first, no dedup) | 100.0% | 100.0% | 85.0% | 85.0% | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% |
| Per-venue cap only (`cap=3, share=0.25`) | 29.7% | 21.1% | 25.3% | 25.2% | 56.5% | 73.2% | 59.8% | 0.0% | 100.0% |
| Caps + Dedup (`cap=3, share=0.25, dedup=7d`, no mute) | 29.8% | 21.2% | 29.8% | 29.8% | 58.3% | 87.7% | 70.4% | 0.0% | 100.0% |
| **Full Wave 3C (`cap=3, share=0.25, dedup=7d` + mute)** | **29.8%** | **21.2%** | **0.0%** | **5.8%** | **80.6%** | **87.1%** | **75.3%** | **100.0%** | **100.0%** |
| Full Wave 3C Strict (`cap=2, share=0.25, dedup=7d` + mute) | 28.9% | 20.7% | 0.0% | 5.4% | 80.8% | 66.7% | 55.5% | 100.0% | 100.0% |

Under 2 colluding dishonest venues, **Full Wave 3C** still holds active-reader Day-30 Sybil share at `0.0%` (`10.0%` across all readers including passive readers), isolates `100.0%` of dishonest venues by Day 7, and keeps `70.7%` honest share (`73.8%` debut reach).

**Author dedup knee (`perVenueSlots = 3, maxVenueShare = 0.25`, local mute ON):**

| `authorDedupWindow` | Cross-venue spam % | Spam slots / reader (30d) | 30d honest share | Debut reach | Weekly honest delivery |
| --- | ---: | ---: | ---: | ---: | ---: |
| `0 d` | 5.4% | 12.4 | 81.7% | 65.8% | 74.6% |
| `3 d` | 3.7% | 8.2 | 81.5% | 69.9% | 79.3% |
| **`7 d` (Recommended)** | **2.7%** | **5.6** | **80.6%** | **75.3%** | **84.7%** |
| `14 d` | 2.5% | 4.4 | 76.3% | 82.7% | 50.7% |
| `30 d` | 2.4% | 3.4 | 70.4% | 84.5% | 22.9% |

**Finding:** All three controls (per-venue caps, 7-day author + content dedup, and local mute) must work together. Dedup without local mute slightly raises Sybil share (`25.3%` to `29.8%`) because fresh Sybil keys bypass author dedup while honest pools hit dedup limits. Local mute eliminates that asymmetry without any global reputation score.

### Subsystem 2 · Friend Hosting Grants (`xpscapes-host-grant@1`)

Clustered mutual-friend graphs (`N = 20, 50, 100`, 5 regions, `4–16 GiB` host slices, `10%–15%` attackers acting as `18 GiB` disk bombers or zero-reciprocity freeloaders). `R` counts total copies (`owner + (R - 1)` friends).

| Graph / Replicas (`512 MiB / 16 repos`) | 10% off | 20% off | 30% off | 35% off | Full-`R` placement |
| --- | ---: | ---: | ---: | ---: | ---: |
| `N=20, R=1` (owner only) | 89.87% | 79.78% | 70.26% | 66.03% | 100.0% |
| `N=20, R=2` (owner + 1 friend) | 99.46% | 97.12% | 91.96% | 88.52% | 100.0% |
| **`N=20, R=3` (owner + 2 friends)** | **100.00%** | **99.51%** | **98.17%** | **96.86%** | **99.9%** |
| `N=50, R=2` (owner + 1 friend) | 99.23% | 96.65% | 90.85% | 87.04% | 100.0% |
| **`N=50, R=3` (owner + 2 friends)** | **99.95%** | **99.12%** | **98.10%** | **95.89%** | **100.0%** |
| **`N=100, R=3` (owner + 2 friends)** | **99.91%** | **99.28%** | **97.33%** | **96.22%** | **100.0%** |
| Active repair, independent churn (`N=50, R=3`) | 100.00% | 100.00% | 99.98% | 99.89% | 100.0% |
| Active repair, correlated 60% provider loss (`N=50, R=3`) | 100.00% | 100.00% | 99.98% | 99.94% | 100.0% |

**Quota containment (`N = 50`, `15%` attackers flooding first) and lifecycle sweeps:**

| Quota policy | Honest portfolio fit | Honest bytes placed | Honest reject % | Host disk full (`>= 95%`) | Attacker disk share |
| --- | ---: | ---: | ---: | ---: | ---: |
| Unbounded (no `xpscapes-host-grant@1`) | 100.0% | 72.1% | 23.2% | 40.7% | 42.5% |
| Grant: `256 MiB / 12 repos` | 95.2% | 94.9% | 2.5% | 0.0% | 2.3% |
| **Grant: `512 MiB / 16 repos` (Default)** | **99.9%** | **99.9%** | **0.0%** | **0.0%** | **4.6%** |
| Grant: `1024 MiB / 24 repos` (Close-friend) | 100.0% | 100.0% | 0.0% | 0.0% | 8.1% |
| Grant: `2048 MiB / 32 repos` | 100.0% | 99.2% | 0.6% | 2.1% | 13.8% |

A `90d` grant TTL with a `30d` renewal lead and `14d` read-only grace achieves `0.00%` false eviction across 2–4 week offline hiatuses and holds dead-guest zombie quota at `4.05%` (vs `11.32%` at `365d`). A `6 h` friend mirroring interval (`1 h` primary) holds unmirrored crash loss (RPO) at `0.016%` (`0.004%` at `1 h`) with `24` metadata polls per day per host.

### Subsystem 3 · Multi-Node Failover and Step-by-Step Chain Walk

Signed Node Registry of `M = 5` nodes, `5%` honest transient outage, log-normal honest RTT (`p50 = 85 ms`, `p95 = 260 ms`), and `H = 1` or `H = 2` worst-case hostile primaries across 7 attack vectors using SHA-256 `stmt1:` release chains (`1,500` trials per cell).

| Client policy (`H = 1` hostile primary) | Drop | Tarpit | Stale | Jump `999k` | Jump lockout | Bad prev | Equivoc | Revoke RB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Pre-3B Naive `K=1` (highest-seq) | 0.0% | 0.0% | 0.0% | 0.0% | 100.0% | 0.0% | 0.0% | 0.0% |
| Naive Highest-Seq Parallel `K=3` (no step walk) | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 83.9% | 0.0% | 0.0% |
| Wave 3B Sequential `K=2` (stop-first-OK) | 94.7% | 95.9% | 0.0% | 100.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| Wave 3B Parallel `K=2` (full-pool replace) | 100.0% | 100.0% | 100.0% | 100.0% | 0.0% | 100.0% | 100.0% | 100.0% |
| **Wave 3B Hedged `K=3` (`hedge=300ms, to=1500ms`)** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **0.0%** | **100.0%** | **100.0%** | **100.0%** |

Under `H = 2` colluding hostile primaries, Parallel `K=2` collapses to `0.00%` detection on `STALE_FREEZE`, `BROKEN_PARENT_LINK`, `EQUIVOCATION_FORK`, and `REVOCATION_ROLLBACK`, while **Hedged `K=3`** keeps `100.00%` detection on those four attacks (`99.93%` on `WITHHOLD_TARPIT`, where the single `1 / 1,500` miss occurs when all 3 honest nodes suffer simultaneous `5%` transient outage). Setting `hedgeDelayMs = 300 ms` cuts `WITHHOLD_TARPIT` `p50` latency by `4.1×` (`1594 ms` to `393 ms`) and cuts `STALE_FREEZE` / `EQUIVOCATION_FORK` `p95` latency by `4.1×` (`1575–1581 ms` to `383–385 ms`).

---

## Suite 3 · Protocol, delegation, and post-quantum upgrade rollouts (`upgrade-rollout.mjs`)

**Setup:** Federated network of `N = 60` clients and creators across three upgrade-speed cohorts (`35%` fast auto-updaters with `3 d` median delay, `40%` weekly updaters with `21 d` median delay, and `25%` slow/archival readers with `110 d` median delay) plus `M = 12` federated nodes (`5` honest updated, `4` honest lagging, `3` hostile). Master seed `20261219`, Common Random Numbers across all regimes (`100` seeds for Regimes A, C, and D; `120` seeds × `15` syncs = `1,800` trials per attack for Regime B; full sweep wall time `2.24 s`).

### Regime A · Dual-suite post-quantum migration window (`100` seeds)

Migration from classical `ssh-ed25519` to hybrid `ssh-mldsa44-ed25519` over `365` days (rollout begins Day 30).

| Migration policy | Continuity (`365d`) | Continuity (`90d` rollout) | Continuity (archival) | `cannot-verify` rate | Downgrade success | Offline `.scape` archive survival |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Hard flag-day (`0d` grace, strict, no checkpoint) | 97.1% | 91.4% | 67.3% | 2.9% | 0.00% | 0.0% |
| `30d` dual-sign (permissive fallback, no checkpoint) | 98.6% | 97.0% | 75.7% | 1.4% | 11.55% | 0.0% |
| `30d` dual-sign (strict pin + PQ checkpoint) | 98.6% | 97.0% | 75.7% | 1.4% | 0.00% | 100.0% |
| `90d` dual-sign (permissive fallback + checkpoint) | 99.5% | 100.0% | 90.9% | 0.5% | 28.04% | 100.0% |
| **`90d` dual-sign (strict pin + PQ checkpoint)** | **99.5%** | **100.0%** | **90.9%** | **0.5%** | **0.00%** | **100.0%** |
| `180d` dual-sign (strict pin + PQ checkpoint) | 99.9% | 100.0% | 99.0% | 0.1% | 0.00% | 100.0% |

**Findings:**

1. **Recommended PQ grace window (`90 days`):** A hard flag-day (`0d`) drops archival continuity to `67.3%` and breaks `8.6%` of rollout reads during the first 90 days. A `90d` dual-signing window reaches `100.0%` 90-day rollout continuity and `90.9%` archival continuity while keeping classical exposure half as long as `180d`.
2. **Dual-signing requires strict pinning:** Under permissive fallback, extending the grace window from `30d` to `90d` *increases* downgrade attack success from `11.55%` to `28.04%` because hostile nodes have more days with valid classical signatures to strip and replay. Strict suite-pinning holds downgrade success at `0.00%` across every window.
3. **Pre-retirement PQ checkpoints protect offline `.scape` archives:** Re-anchoring pre-sunset `stmt1:` IDs into a PQ-signed SHA-256 Merkle checkpoint raises post-sunset archive survival from `0.0%` to `100.0%`.

### Regime B · Hostile downgrade and freeze during deprecation (`1,800` trials/attack)

Attacks tested across `M = 12` nodes (`5` honest updated, `4` honest lagging, `3` hostile): hybrid signature stripping (`STRIP_HYBRID_SIG`), classical release freeze (`FREEZE_CLASSICAL_RELEASE`), stale `statements/suites.json` (`STALE_SUITES_POLICY`), and hostile collusion with 4 lagging honest mirrors (`LAGGING_COLLUSION_FREEZE`, `7 / 12` stale/hostile nodes).

| Client verification and failover policy | Strip DG | Freeze DG | Suites DG | Lag-collusion DG | Overall downgrade | Fresh PQ recovery |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Permissive `K=1` (accept any valid sig) | 100.0% | 100.0% | 100.0% | 100.0% | 100.00% | 0.0% |
| Permissive `K=3` (random nodes, no suite pin) | 24.1% | 0.6% | 26.0% | 16.6% | 16.82% | 83.2% |
| Strict suite-pin + checkpoint `K=1` (no failover) | 0.0% | 0.0% | 0.0% | 0.0% | 0.00% | 0.0% |
| Strict suite-pin + checkpoint `K=3` (no pool replace) | 0.0% | 0.0% | 0.0% | 0.0% | 0.00% | 95.1% |
| **Strict suite-pin + checkpoint + failover `K=3`** | **0.0%** | **0.0%** | **0.0%** | **0.0%** | **0.00%** | **100.0%** |

**Finding:** Strict suite-pinning (`head.entry.suites ∪ policy.requiredSuites`) plus monotonic key-log and `suites.json` checkpoints holds downgrade acceptance at `0.00%` across all `7,200` attack trials. Pairing strict rejection with full-pool registry failover lifts fresh PQ recovery from `95.1%` to `100.0%` even when `7 / 12` nodes are lagging or hostile.

### Regime C · Delegation head and root-key rollout (`xpscapes-delegation@1`, `100` seeds)

Cold root rotates delegate `D1` to `D2` on a randomized phase day (`Days 28–42`). Honest lagging nodes trail by `3–10 d`. Hostile nodes withhold the root rotation and replay old `D1` heads indefinitely.

| Delegation policy | Max withholding observed | Mean federated recovery | `p95` federated recovery | Post-expiry replay accepted | False expiry outage | Refreshes / year |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `L = 7d` (refresh `3d`, strict expiry, `K=3`) | `7.0 d` | `2.9 d` | `8.9 d` | 0.0% | 0.39% | 121.7 |
| **`L = 14d` (refresh `7d`, strict expiry, `K=3`)** | **`14.0 d`** | **`3.2 d`** | **`10.0 d`** | **0.0%** | **0.01%** | **52.1** |
| `L = 14d` (refresh `7d`, strict expiry, eclipsed `K=1`) | `14.0 d` | eclipsed | eclipsed | 0.0% | 0.00% | 52.1 |
| `L = 14d` (refresh `7d`, permissive grace, eclipsed `K=1`) | `151.0 d` | eclipsed | eclipsed | 100.0% | 0.00% | 52.1 |
| `L = 30d` (refresh `15d`, strict expiry, `K=3`) | `30.0 d` | `3.2 d` | `10.0 d` | 0.0% | 0.00% | 24.3 |
| `L = 90d` (refresh `45d`, strict expiry, `K=3`) | `62.0 d` | `3.2 d` | `10.0 d` | 0.0% | 0.00% | 8.1 |

**Finding:** Every strict-expiry configuration obeys the hard ceiling `maxWithholding <= L`, even for a fully eclipsed reader talking only to a hostile node (`14.0 d <= 14 d`, `0.0%` post-expiry replay). Permissive grace-past-expiry breaks that bound (`151.0 d`, `100.0%` replay acceptance). A `14d` lifetime refreshed every `7d` hits the operational knee: `7d` triggers `0.39%` false-expiry alarms on lagging honest mirrors (`121.7` refreshes/year), whereas `14d` drops false expiry to `0.01%` with `3.2 d` mean recovery (`10.0 d` `p95`) after node catch-up.

### Regime D · Content and Scape schema upgrade (`closure2:` / `pal` capability bumps, `100` seeds)

Rollout of a new Pal capability (`cap@2`) over `180` days across pinned offline `.scape` bundles and live federated node streams (`M = 12`, including `4` lagging indexers and `3` hostile nodes serving tampered `closure2:` payloads).

| Schema rollout policy | Creator adoption (`180d`) | `cap@2` reader compat | Offline `.scape` compat | Live stream compat | Archival compat | Tampered `closure2:` accepted |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Hard `:requires [cap@2]` (`0d` lead, `K=1`, unverified) | 97.4% | 96.6% | 98.1% | 58.7% | 43.7% | 100.00% |
| Hard `:requires [cap@2]` (`0d` lead, `closure2:` verified, `K=3`) | 97.4% | 96.6% | 98.1% | 98.0% | 71.6% | 0.00% |
| Graceful `:used [cap@2]` fallback (`closure2:` verified, `K=1`) | 97.4% | 100.0% | 100.0% | 59.7% | 59.6% | 0.00% |
| Staged `60d` lead + `:used` fallback + layered verifying `K=3` | 97.4% | 99.1% | 99.5% | 99.4% | 90.5% | 0.00% |
| **Pinned `.scape` + `:used` fallback + layered verifying `K=3`** | **97.4%** | **100.0%** | **100.0%** | **99.9%** | **99.9%** | **0.00%** |

**Finding:** Local `closure2:` and SHA-256 manifest verification drops hostile tampered-blob acceptance from `100.00%` to `0.00%`. Single-node (`K=1`) live streams lose `~40%` of requests to lagging indexers and hostile nodes even when offline `.scape` bundles remain `100.0%` compatible. Combining `:used` capability fallbacks with a `60+ day` reader-first lead, pinned offline `.scape` packages, and layered `K=3` verifying lookup lifts live-stream and archival compatibility to `99.4%–99.9%`.

---

## Observed limits and model scope

Every simulation simplifies parts of the real world. Keep these limits in mind when tuning production defaults:

1. **Slop classification accuracy (`network-resilience.mjs` Subsystem 1):** The venue model assumes active muters (`80%`) classify slop accurately, with an `8%` benign taste-mismatch rate on honest venues. Real readers disagree on subtle AI output, so attenuation and mute thresholds stay local UI defaults rather than protocol rules.
2. **Sleeper or turncoat venues:** Subsystem 1 models static dishonest venues from Day 1. A sleeper venue that builds trust for months before flooding requires a sliding recent window (for example, the last 14 days or 20 items) so old honest items do not dilute recent slop.
3. **Per-venue author dedup isolation:** `network-resilience.mjs` models one cross-venue `lastAuthorDay` map. Production clients MUST isolate author dedup per venue (while keeping `(release, manifest)` content dedup global) so a hostile venue cannot pre-empt an honest creator's slot in another venue.
4. **Simplified disk and pack model (`network-resilience.mjs` Subsystem 2):** Friend hosting models logical MiB quotas and independent or single-region correlated loss. It does not simulate Git pack zip bombs (blocked separately by `transfer.unpackLimit=1` and physical disk usage checks) or external operator takedowns.
5. **Failover quorum boundary (`network-resilience.mjs` Subsystem 3 & `upgrade-rollout.mjs` Regime B):** The `100.0%` detection and recovery rates hold when at least one honest, up-to-date node is reachable among the queried registry candidates. Under `H >= K` deterministic ordering or total network eclipse, silent withholding detection drops to `0%` until a strict expiry fires (`<= L`). Production clients MUST sample distinct operators and hosting providers without replacement.
6. **Equivocation halt vs. automatic recovery:** On `EQUIVOCATION_FORK`, halting cleanly at the pre-fork checkpoint counts as verified detection (`100.0%`) and safe non-advance (`0.0%` automatic forward progress). Resuming requires an explicit threshold-approved `policy-resolve` record naming the dropped releases.
7. **Upgrade speed and hardware-token assumptions (`upgrade-rollout.mjs`):** Client upgrade delays follow synthetic log-normal cohorts (`3d`, `21d`, `110d` medians) and assume software verifiers update over the signed root channel. Production FIDO2 hardware tokens currently sign classical ECC only; split custody (classical hardware FIDO2 + local software PQ key) bridges the gap until PQ hardware tokens ship, with the hardware-presence limit documented in [crypto-agility.md](crypto-agility.md).
