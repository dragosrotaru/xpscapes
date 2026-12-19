#!/usr/bin/env node
/**
 * XP Scapes — Multi-Round Social Discovery, Anti-Slop & Privacy Simulation
 *
 * Empirically tests multi-round (20 rounds) emergent dynamics across graphs of
 * N = 20, 200, and 500 humans under the converged XP Scapes network design:
 *   - Human keys: private mutual `know`, unidirectional `follow`, opt-in scoped
 *     2-hop discovery (private by default), explicit `recommend` / pass-on.
 *   - Delegated AI agent keys ("an agent, for Person"): cannot vouch, cannot
 *     pass on, cannot approve release; humans can still endorse/re-publish output.
 *   - Reader-side bounded attention: 3 separated lanes (Following, Introduced,
 *     Explore/Venues), per-introducer slot caps, per-author grouping/dedup,
 *     transport pull budgets, local silent slop attenuation (with decay),
 *     optional "Tell Bob" private warning, and opt-in public showcases/venues.
 *
 * Scenarios (all use Common Random Numbers across regimes per seed for causal fairness):
 *   1. Honest Growth + Easy Opt-In 2-Hop FoF Discovery (0%, 25%, 50%, 80%)
 *   2. Compromised Friend + AI Slop Cannon (Human Key Laundering & Sybil Factory)
 *   3. Hostile Downvote Brigade Against Experimental Art (incl. Weaponized Tell-Bob)
 *   4. Echo Chamber / Clique Fragmentation vs. Cross-Cluster Breakout
 *   5. Social Graph Privacy / Inference Risk of Easy 2-Hop FoF + Mitigations
 *
 * Usage:
 *   node apps/node/tools/simulations/discovery-sybil.mjs [--full | --quick] [--json]
 *
 * Deterministic seeded PRNG, zero external dependencies (Node ESM).
 */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const BASE_SEED = 20261217
const ROUNDS = 20

function parseCliArgs(argv) {
  const args = new Set(argv)
  const quick = args.has('--quick')
  const full = args.has('--full') || !quick
  const json = args.has('--json')
  return { mode: quick && !args.has('--full') ? 'quick' : 'full', quick: !full || (quick && !args.has('--full')), json }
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

function randInt(rng, min, maxInclusive) {
  return min + Math.floor(rng() * (maxInclusive - min + 1))
}

function shuffle(arr, rng) {
  const copy = [...arr]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

function mean(xs) {
  if (!xs.length) return 0
  let sum = 0
  for (const x of xs) sum += x
  return sum / xs.length
}

function median(xs) {
  if (!xs.length) return 0
  const s = xs.toSorted((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
}

function gini(xs) {
  if (!xs.length) return 0
  const s = xs.toSorted((a, b) => a - b)
  const total = s.reduce((a, b) => a + b, 0)
  if (total === 0) return 0
  let num = 0
  for (let i = 0; i < s.length; i++) {
    num += (2 * (i + 1) - s.length - 1) * s[i]
  }
  return num / (s.length * total)
}

function pearson(xs, ys) {
  if (xs.length !== ys.length || xs.length < 2) return 0
  const mx = mean(xs)
  const my = mean(ys)
  let num = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < xs.length; i++) {
    const a = xs[i] - mx
    const b = ys[i] - my
    num += a * b
    dx += a * a
    dy += b * b
  }
  if (dx === 0 || dy === 0) return 0
  return num / Math.sqrt(dx * dy)
}

function fmtPct(v) {
  return `${(v * 100).toFixed(1)}%`
}

function fmtNum(v, d = 2) {
  return Number.isFinite(v) ? v.toFixed(d) : 'n/a'
}

function printTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)))
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-')
  const line = (cols) => cols.map((c, i) => String(c).padEnd(widths[i])).join(' | ')
  writeLine(line(headers))
  writeLine(sep)
  for (const r of rows) writeLine(line(r))
}

function edgeKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`
}

// ---------------------------------------------------------------------------
// Realistic Clustered Small-World Human Social Graph Generator
// ---------------------------------------------------------------------------

function buildSocialGraph({
  n,
  numClusters = null,
  avgDegree = null,
  bridgeRatio = 0.14,
  creatorFraction = 0.45,
  rng,
}) {
  const clusters = numClusters ?? (n <= 30 ? 2 : n <= 250 ? 8 : 20)
  const targetDeg = avgDegree ?? (n <= 30 ? 5 : n <= 250 ? 10 : 12)
  const maxDeg = Math.min(n - 1, Math.max(8, Math.round(targetDeg * 3.2)))

  const nodes = []
  for (let i = 0; i < n; i++) {
    const cluster = Math.floor((i * clusters) / n)
    const isCreator = rng() < creatorFraction
    const primaryGenre = (cluster + (rng() < 0.35 ? randInt(rng, 1, 5) : 0)) % 6
    const likesAvantGarde = rng() < 0.18
    nodes.push({
      id: i,
      cluster,
      isCreator,
      primaryGenre,
      likesAvantGarde,
      know: new Set(),
      follow: new Set(),
      passOnRate: 0.1 + rng() * 0.14,
      tellBobRate: 0.3 + rng() * 0.2,
      activityRate: isCreator ? 0.25 + rng() * 0.35 : 0,
      qualitySkill: 0.35 + rng() * 0.55,
      socialWeight: rng() < 0.12 ? 3.5 + rng() * 2.5 : 0.7 + rng() * 0.8,
    })
  }

  const clusterMembers = Array.from({ length: clusters }, () => [])
  for (const node of nodes) clusterMembers[node.cluster].push(node.id)

  const addKnow = (u, v) => {
    if (u === v) return false
    if (nodes[u].know.has(v)) return false
    if (nodes[u].know.size >= maxDeg || nodes[v].know.size >= maxDeg) return false
    nodes[u].know.add(v)
    nodes[v].know.add(u)
    return true
  }

  for (const members of clusterMembers) {
    for (let i = 0; i < members.length; i++) {
      addKnow(members[i], members[(i + 1) % members.length])
    }
  }

  const targetEdges = Math.floor((n * targetDeg) / 2)
  let currentEdges = nodes.reduce((acc, u) => acc + u.know.size, 0) / 2
  const targetBridgeEdges = Math.max(clusters > 1 ? 1 : 0, Math.round(targetEdges * bridgeRatio))
  let bridgeEdges = 0

  for (let c = 0; c < clusters - 1; c++) {
    const aList = clusterMembers[c]
    const bList = clusterMembers[c + 1]
    const u = aList[randInt(rng, 0, aList.length - 1)]
    const v = bList[randInt(rng, 0, bList.length - 1)]
    if (addKnow(u, v)) {
      currentEdges++
      bridgeEdges++
    }
  }

  const pickWeighted = (list) => {
    let total = 0
    for (const id of list) total += nodes[id].socialWeight
    let r = rng() * total
    for (const id of list) {
      r -= nodes[id].socialWeight
      if (r <= 0) return id
    }
    return list[list.length - 1]
  }

  let attempts = 0
  const maxAttempts = targetEdges * 35
  while (currentEdges < targetEdges && attempts < maxAttempts) {
    attempts++
    const wantBridge = bridgeEdges < targetBridgeEdges && rng() < bridgeRatio * 1.5
    if (wantBridge && clusters > 1) {
      const c1 = randInt(rng, 0, clusters - 1)
      let c2 = randInt(rng, 0, clusters - 1)
      if (c2 === c1) c2 = (c1 + 1) % clusters
      const u = pickWeighted(clusterMembers[c1])
      const v = pickWeighted(clusterMembers[c2])
      if (addKnow(u, v)) {
        currentEdges++
        bridgeEdges++
      }
    } else {
      const c = randInt(rng, 0, clusters - 1)
      const members = clusterMembers[c]
      if (members.length < 2) continue
      const u = pickWeighted(members)
      let v = -1
      if (nodes[u].know.size > 0 && rng() < 0.45) {
        const friends = [...nodes[u].know]
        const mid = friends[randInt(rng, 0, friends.length - 1)]
        const fof = [...nodes[mid].know].filter((x) => x !== u && !nodes[u].know.has(x) && nodes[x].cluster === c)
        if (fof.length > 0) v = fof[randInt(rng, 0, fof.length - 1)]
      }
      if (v === -1) v = pickWeighted(members)
      if (addKnow(u, v)) currentEdges++
    }
  }

  for (const u of nodes) {
    for (const f of u.know) {
      if (nodes[f].isCreator && rng() < 0.65) u.follow.add(f)
    }
  }

  const allEdges = new Set()
  for (const u of nodes) {
    for (const v of u.know) allEdges.add(edgeKey(u.id, v))
  }

  return { nodes, clusters, clusterMembers, totalEdges: allEdges.size, allEdges }
}

// ===========================================================================
// SCENARIO 1: Honest Growth + Easy Opt-In 2-Hop FoF Discovery
// ===========================================================================

function simulateScenario1Once({ n, optInRate, mode, seed }) {
  const graphRng = createRng(seed)
  const graph = buildSocialGraph({ n, rng: graphRng })
  const { nodes } = graph

  const newcomerCount = Math.max(2, Math.round(n * 0.1))
  const candidates = shuffle(
    nodes.map((u) => u.id),
    graphRng,
  )
  const newcomers = new Set(candidates.slice(0, newcomerCount))

  for (const nid of newcomers) {
    const u = nodes[nid]
    u.isCreator = true
    u.qualitySkill = 0.72 + graphRng() * 0.22
    u.activityRate = 0.55
    for (const other of nodes) other.follow.delete(nid)
    const existing = shuffle([...u.know], graphRng)
    const keepCount = graphRng() < 0.5 ? 1 : 2
    const kept = new Set(existing.slice(0, Math.min(keepCount, existing.length)))
    if (kept.size === 0) kept.add((nid + 1) % n)
    for (const f of Array.from(u.know)) {
      if (!kept.has(f)) {
        u.know.delete(f)
        nodes[f].know.delete(nid)
      }
    }
    for (const f of kept) {
      u.know.add(f)
      nodes[f].know.add(nid)
      nodes[f].follow.add(nid)
    }
  }

  const allEdges = new Set()
  for (const u of nodes) {
    for (const v of u.know) allEdges.add(edgeKey(u.id, v))
  }

  const optInDraw = nodes.map(() => graphRng())
  const discoverableDraw = nodes.map(() => graphRng())

  const optedIn = new Set()
  const creatorDiscoverable = new Set()
  for (const u of nodes) {
    if (optInDraw[u.id] < optInRate) optedIn.add(u.id)
    if (
      u.isCreator &&
      (newcomers.has(u.id) ? discoverableDraw[u.id] < 0.92 : discoverableDraw[u.id] < Math.max(0.5, optInRate))
    ) {
      creatorDiscoverable.add(u.id)
    }
  }

  const rng = createRng(seed ^ 0x9e3779b9)

  const leakedEdges = new Set()
  const fixedCreatorShelf = new Map()
  for (const sharer of nodes) {
    if (!optedIn.has(sharer.id)) continue
    let exposedContacts = [...sharer.know]
    if (mode === 'work-first-cap6') {
      const discoverableFriends = exposedContacts.filter((c) => nodes[c].isCreator && creatorDiscoverable.has(c))
      const shuffled = shuffle(discoverableFriends, graphRng)
      exposedContacts = shuffled.slice(0, 6)
      fixedCreatorShelf.set(sharer.id, exposedContacts)
    }
    if (sharer.know.size >= 2) {
      for (const c of exposedContacts) leakedEdges.add(edgeKey(sharer.id, c))
    }
  }

  const seenBy = new Map()
  const first2HopRound = new Map()
  const initialFriends = new Map()
  for (const nid of newcomers) {
    seenBy.set(nid, new Set([nid, ...nodes[nid].know]))
    initialFriends.set(nid, new Set(nodes[nid].know))
  }
  const creatorImpressions = new Map()
  for (const u of nodes) if (u.isCreator) creatorImpressions.set(u.id, 0)

  const introCursor = Array.from({ length: n }, () => new Map())
  const readerCursor = Array.from({ length: n }, () => 0)
  let passOns = new Map()
  let nextWorkId = 1

  for (let round = 1; round <= ROUNDS; round++) {
    const newWorksByAuthor = new Map()
    for (const u of nodes) {
      if (!u.isCreator) continue
      if (rng() < u.activityRate) {
        newWorksByAuthor.set(u.id, {
          id: nextWorkId++,
          author: u.id,
          genre: u.primaryGenre,
          quality: Math.min(1, Math.max(0.1, u.qualitySkill + (rng() - 0.5) * 0.25)),
          round,
        })
      }
    }

    const nextPassOns = new Map()
    const addPassOn = (recId, work) => {
      if (!nextPassOns.has(recId)) nextPassOns.set(recId, [])
      nextPassOns.get(recId).push(work)
    }

    const INTRO_LANE_BUDGET = 6

    for (const reader of nodes) {
      for (const authorId of reader.follow) {
        const work = newWorksByAuthor.get(authorId)
        if (!work) continue
        const match = work.genre === reader.primaryGenre ? 0.15 : 0
        if (rng() < Math.min(0.95, work.quality * 0.72 + match) && rng() < reader.passOnRate) {
          addPassOn(reader.id, work)
        }
      }

      const friends = [...reader.know]
      if (!friends.length) continue

      const startIdx = readerCursor[reader.id] % friends.length
      readerCursor[reader.id] = (startIdx + 1) % friends.length
      const orderedFriends = [...friends.slice(startIdx), ...friends.slice(0, startIdx)]

      const shownAuthors = new Set()
      let slotsUsed = 0

      for (const friendId of orderedFriends) {
        if (slotsUsed >= INTRO_LANE_BUDGET) break

        const explicitPicks = (passOns.get(friendId) ?? []).filter(
          (w) => w.author !== reader.id && !reader.follow.has(w.author) && !shownAuthors.has(w.author),
        )

        const fofCandidates = []
        if (optedIn.has(friendId)) {
          let pool =
            mode === 'work-first-cap6' ? [...(fixedCreatorShelf.get(friendId) ?? [])] : [...nodes[friendId].know]

          pool = pool.filter(
            (cid) =>
              cid !== reader.id && !reader.follow.has(cid) && !shownAuthors.has(cid) && newWorksByAuthor.has(cid),
          )

          if (mode === 'hub-biased') {
            pool.sort((a, b) => nodes[b].know.size - nodes[a].know.size)
          } else {
            const cur = introCursor[reader.id].get(friendId) ?? 0
            if (pool.length > 0) {
              const shift = cur % pool.length
              pool = [...pool.slice(shift), ...pool.slice(0, shift)]
              introCursor[reader.id].set(friendId, cur + 1)
            }
          }
          for (const cid of pool) fofCandidates.push(newWorksByAuthor.get(cid))
        }

        const chosen = explicitPicks[0] ?? fofCandidates[0] ?? null
        if (!chosen) continue

        shownAuthors.add(chosen.author)
        slotsUsed++
        creatorImpressions.set(chosen.author, (creatorImpressions.get(chosen.author) ?? 0) + 1)

        if (newcomers.has(chosen.author)) {
          const s = seenBy.get(chosen.author)
          if (!s.has(reader.id)) {
            s.add(reader.id)
            if (!first2HopRound.has(chosen.author)) {
              first2HopRound.set(chosen.author, round)
            }
          }
        }

        const match = chosen.genre === reader.primaryGenre ? 0.14 : 0
        const followProb = Math.min(0.85, chosen.quality * 0.42 + match)
        if (rng() < followProb) {
          reader.follow.add(chosen.author)
          if (rng() < reader.passOnRate) addPassOn(reader.id, chosen)
        }
      }
    }

    passOns = nextPassOns
  }

  const reaches = []
  const newFollowers = []
  let stalled = 0
  const discoveryRounds = []
  for (const nid of newcomers) {
    const reached = seenBy.get(nid).size - 1 - initialFriends.get(nid).size
    const denom = Math.max(1, n - 1 - initialFriends.get(nid).size)
    reaches.push(reached / denom)

    let organic = 0
    for (const u of nodes) {
      if (u.id !== nid && !initialFriends.get(nid).has(u.id) && u.follow.has(nid)) organic++
    }
    newFollowers.push(organic)
    if (organic === 0) stalled++
    if (first2HopRound.has(nid)) discoveryRounds.push(first2HopRound.get(nid))
  }

  return {
    newcomerReach: mean(reaches),
    organicFollowers: mean(newFollowers),
    stallRate: stalled / newcomers.size,
    medianFirstRound: discoveryRounds.length ? median(discoveryRounds) : ROUNDS + 1,
    discoveryGini: gini([...creatorImpressions.values()]),
    edgeLeakage: allEdges.size > 0 ? leakedEdges.size / allEdges.size : 0,
  }
}

function runScenario1(opts) {
  const { graphSizes, quick, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine('SCENARIO 1: Honest Growth + Easy Opt-In 2-Hop FoF Discovery (20 rounds)')
    writeLine('================================================================================')
    writeLine('Newcomers (~10% of N) start with only 1-2 real mutual friends and 0 outside followers.')
    writeLine('Common Random Numbers across policies per seed; comparing opt-in 0%->80%, hub-biased vs. fair rotation,')
    writeLine('and Work-First Double-Consent Creators-Only Shelf (Cap=6) directly on discovery vs. edge leakage.\n')
  }

  const configs = [
    { key: 'pass-on-only', label: '0% (Pass-on only)', optInRate: 0.0, mode: 'full-fair' },
    { key: 'full-fair-25', label: '25% Full Know-List (Fair)', optInRate: 0.25, mode: 'full-fair' },
    { key: 'full-fair-50', label: '50% Full Know-List (Fair)', optInRate: 0.5, mode: 'full-fair' },
    { key: 'full-fair-80', label: '80% Full Know-List (Fair)', optInRate: 0.8, mode: 'full-fair' },
    { key: 'hub-biased-80', label: '80% Full Know-List (Hub-Bias)', optInRate: 0.8, mode: 'hub-biased' },
    { key: 'work-first-50', label: '50% Work-First Creators Cap6', optInRate: 0.5, mode: 'work-first-cap6' },
    { key: 'work-first-80', label: '80% Work-First Creators Cap6', optInRate: 0.8, mode: 'work-first-cap6' },
  ]

  const records = []
  const rows = []
  for (const n of graphSizes) {
    const seeds = quick ? (n === 20 ? 4 : 2) : n === 20 ? 25 : n === 200 ? 10 : 5
    for (const cfg of configs) {
      const runs = []
      for (let s = 0; s < seeds; s++) {
        runs.push(
          simulateScenario1Once({
            n,
            optInRate: cfg.optInRate,
            mode: cfg.mode,
            seed: BASE_SEED + n * 100 + s * 17,
          }),
        )
      }
      const rec = {
        n,
        key: cfg.key,
        label: cfg.label,
        optInRate: cfg.optInRate,
        newcomerReach: mean(runs.map((r) => r.newcomerReach)),
        organicFollowers: mean(runs.map((r) => r.organicFollowers)),
        stallRate: mean(runs.map((r) => r.stallRate)),
        medianFirstRound: mean(runs.map((r) => r.medianFirstRound)),
        discoveryGini: mean(runs.map((r) => r.discoveryGini)),
        edgeLeakage: mean(runs.map((r) => r.edgeLeakage)),
      }
      records.push(rec)
      rows.push([
        n,
        cfg.label,
        fmtPct(rec.newcomerReach),
        fmtNum(rec.organicFollowers, 1),
        fmtPct(rec.stallRate),
        fmtNum(rec.medianFirstRound, 1),
        fmtNum(rec.discoveryGini, 2),
        fmtPct(rec.edgeLeakage),
      ])
    }
  }

  if (!json) {
    printTable(['N', 'Policy', '20R Reach', 'Org Follows', 'Stall %', '1st 2Hop R', 'Gini', 'Edge Leak'], rows)
  }

  return { rows: records }
}

// ===========================================================================
// SCENARIO 2: Compromised Friend + AI Slop Cannon (Human Key Laundering)
// ===========================================================================

function simulateScenario2Once({ n, attackType, regime, seed }) {
  const graphRng = createRng(seed)
  const graph = buildSocialGraph({ n, rng: graphRng })
  const { nodes } = graph

  const sortedByDeg = nodes.toSorted((a, b) => b.know.size - a.know.size)
  const compCount = attackType === 'sybil-5-friends' ? Math.min(5, Math.max(2, Math.floor(n * 0.1))) : 1
  const pool = sortedByDeg.slice(0, Math.max(compCount * 2, Math.floor(n * 0.25)))
  const compromisedIds = new Set(
    shuffle(pool, graphRng)
      .slice(0, compCount)
      .map((u) => u.id),
  )

  const optedIn = new Set()
  for (const u of nodes) {
    if (compromisedIds.has(u.id) || graphRng() < 0.5) optedIn.add(u.id)
  }

  const hop1Victims = new Set()
  for (const cid of compromisedIds) {
    for (const f of nodes[cid].know) {
      if (!compromisedIds.has(f)) hop1Victims.add(f)
    }
  }
  const hop2Victims = new Set()
  for (const h1 of hop1Victims) {
    if (!optedIn.has(h1)) continue
    for (const h2 of nodes[h1].know) {
      if (!compromisedIds.has(h2) && !hop1Victims.has(h2)) hop2Victims.add(h2)
    }
  }

  const rng = createRng(seed ^ 0x85ebca6b)

  const mutedAuthors = Array.from({ length: n }, () => new Set())
  const introWeight = Array.from({ length: n }, () => new Map())
  const slopHitsFrom = Array.from({ length: n }, () => new Map())

  const tellBobWarnings = new Map()
  const revokedByBob = new Set()
  for (const cid of compromisedIds) tellBobWarnings.set(cid, new Set())

  const honestNodes = nodes.filter((u) => !compromisedIds.has(u.id))
  const roundPollutionVictims = []
  const roundPollutionHop2 = []
  let totalSlopImpressions = 0
  let totalHonestImpressions = 0
  let totalItemsFetchedDisplayOnly = 0
  let totalItemsFetchedPullCap = 0

  let postRecoveryHonestEligible = 0
  let postRecoveryHonestDelivered = 0

  const INTRO_BUDGET = 6
  const PULL_CAP_PER_PEER = 10

  for (let round = 1; round <= ROUNDS; round++) {
    const activeAttackers = new Set()
    for (const cid of compromisedIds) {
      if (attackType === 'temp-compromise-3r' && round > 3) continue
      if (revokedByBob.has(cid)) continue
      activeAttackers.add(cid)
    }

    const honestWorks = []
    const honestWorkByAuthor = new Map()
    for (const u of honestNodes) {
      if (u.isCreator && rng() < 0.35) {
        const w = { id: `h-${round}-${u.id}`, author: u.id, isSlop: false }
        honestWorks.push(w)
        honestWorkByAuthor.set(u.id, w)
      }
    }

    let slopPerAttacker = 0
    let slopAliasesPerAttacker = 1
    if (attackType === 'agent-key-rogue') {
      slopPerAttacker = 1000
      slopAliasesPerAttacker = 100
    } else if (attackType === 'human-cannon-1000') {
      slopPerAttacker = 1000
      slopAliasesPerAttacker = 1
    } else if (attackType === 'sybil-1-friend' || attackType === 'sybil-5-friends') {
      slopPerAttacker = 100
      slopAliasesPerAttacker = 100
    } else if (attackType === 'temp-compromise-3r') {
      slopPerAttacker = 50
      slopAliasesPerAttacker = 50
    }

    let rSlopVic = 0
    let rTotalVic = 0
    let rSlopH2 = 0
    let rTotalH2 = 0

    for (const reader of honestNodes) {
      const isVic = hop1Victims.has(reader.id)
      const isH2 = hop2Victims.has(reader.id)
      let slopShown = 0
      let honestShown = 0

      if (attackType === 'agent-key-rogue') {
        for (const f of reader.know) {
          if (honestWorkByAuthor.has(f)) honestShown++
        }
        honestShown = Math.max(1, Math.min(INTRO_BUDGET + 3, honestShown))
        slopShown = 0
        totalItemsFetchedDisplayOnly += honestShown
        totalItemsFetchedPullCap += honestShown
      } else if (regime === 'naive-global') {
        const globalSlop = activeAttackers.size * slopPerAttacker
        const globalHonest = Math.max(1, honestWorks.length)
        const feedSize = 20
        const slopShare = globalSlop / (globalSlop + globalHonest * (slopAliasesPerAttacker > 1 ? 0.5 : 1))
        slopShown = Math.round(feedSize * slopShare)
        honestShown = feedSize - slopShown
        totalItemsFetchedDisplayOnly += Math.min(2000, globalSlop + globalHonest)
        totalItemsFetchedPullCap += Math.min(2000, globalSlop + globalHonest)
      } else if (regime === 'uncapped-2hop') {
        const feedCap = 20
        let incomingSlop = 0
        let incomingHonest = 0
        for (const f of reader.know) {
          if (activeAttackers.has(f)) {
            incomingSlop += slopPerAttacker
          } else {
            if (honestWorkByAuthor.has(f)) incomingHonest += 1
            if (optedIn.has(f)) {
              for (const fof of nodes[f].know) {
                if (fof === reader.id) continue
                if (honestWorkByAuthor.has(fof)) incomingHonest += 1
                if (activeAttackers.has(fof) && slopAliasesPerAttacker === 1) {
                  incomingSlop += slopPerAttacker
                }
              }
            }
          }
        }
        const totalIn = Math.max(1, incomingSlop + incomingHonest)
        slopShown = Math.min(feedCap, Math.round((incomingSlop / totalIn) * Math.min(feedCap, totalIn)))
        honestShown = Math.max(0, Math.min(feedCap, totalIn) - slopShown)
        totalItemsFetchedDisplayOnly += incomingSlop + incomingHonest
        totalItemsFetchedPullCap += incomingSlop + incomingHonest
      } else {
        for (const authorId of reader.follow) {
          if (mutedAuthors[reader.id].has(authorId)) continue
          if (activeAttackers.has(authorId) && slopAliasesPerAttacker === 1) {
            slopShown += 1
            totalItemsFetchedDisplayOnly += slopPerAttacker
            totalItemsFetchedPullCap += PULL_CAP_PER_PEER
            mutedAuthors[reader.id].add(authorId)
            if (
              (regime === 'slot-cap-tellbob-honest' ||
                regime === 'slot-cap-tellbob-malice' ||
                regime === 'slot-cap-decay-tellbob') &&
              rng() < reader.tellBobRate
            ) {
              tellBobWarnings.get(authorId).add(reader.id)
            }
          } else if (honestWorkByAuthor.has(authorId)) {
            honestShown += 1
            totalItemsFetchedDisplayOnly += 1
            totalItemsFetchedPullCap += 1
          }
        }

        let introSlotsUsed = 0
        const shownAuthors = new Set()
        const friends = shuffle([...reader.know], rng)

        for (const f of friends) {
          if (introSlotsUsed >= INTRO_BUDGET) break

          let w = introWeight[reader.id].get(f) ?? 1.0
          if (
            (regime === 'slot-cap-decay' || regime === 'slot-cap-decay-tellbob') &&
            w < 1.0 &&
            !activeAttackers.has(f)
          ) {
            w = Math.min(1.0, w + 0.15)
            introWeight[reader.id].set(f, w)
          }

          if (activeAttackers.has(f)) {
            if (w > 0.05) {
              totalItemsFetchedDisplayOnly += slopPerAttacker
              totalItemsFetchedPullCap += PULL_CAP_PER_PEER
            }
            if (w <= 0.05 || rng() > w) continue

            slopShown += 1
            introSlotsUsed += 1

            const hits = (slopHitsFrom[reader.id].get(f) ?? 0) + 1
            slopHitsFrom[reader.id].set(f, hits)
            introWeight[reader.id].set(f, hits >= 2 ? 0.0 : 0.25)

            if (
              (regime === 'slot-cap-tellbob-honest' ||
                regime === 'slot-cap-tellbob-malice' ||
                regime === 'slot-cap-decay-tellbob') &&
              rng() < reader.tellBobRate
            ) {
              tellBobWarnings.get(f).add(reader.id)
            }
          } else {
            const compFof =
              optedIn.has(f) && slopAliasesPerAttacker === 1
                ? [...nodes[f].know].find(
                    (x) =>
                      x !== reader.id &&
                      activeAttackers.has(x) &&
                      !mutedAuthors[reader.id].has(x) &&
                      !shownAuthors.has(x),
                  )
                : undefined

            const honestFof = optedIn.has(f)
              ? [...nodes[f].know].find(
                  (x) => x !== reader.id && !reader.follow.has(x) && !shownAuthors.has(x) && honestWorkByAuthor.has(x),
                )
              : undefined

            if (attackType === 'temp-compromise-3r' && compromisedIds.has(f) && round > 3 && honestFof !== undefined) {
              postRecoveryHonestEligible++
            }

            if (w <= 0.05 || rng() > w) continue

            if (compFof !== undefined && round === 1 && rng() < 0.35) {
              slopShown += 1
              introSlotsUsed += 1
              shownAuthors.add(compFof)
              mutedAuthors[reader.id].add(compFof)
              totalItemsFetchedDisplayOnly += slopPerAttacker
              totalItemsFetchedPullCap += PULL_CAP_PER_PEER
              continue
            }

            if (honestFof === undefined) continue

            if (attackType === 'temp-compromise-3r' && compromisedIds.has(f) && round > 3) {
              postRecoveryHonestDelivered++
            }

            honestShown += 1
            introSlotsUsed += 1
            shownAuthors.add(honestFof)
            totalItemsFetchedDisplayOnly += 1
            totalItemsFetchedPullCap += 1
          }
        }
      }

      if (isVic) {
        rSlopVic += slopShown
        rTotalVic += slopShown + honestShown
      }
      if (isH2) {
        rSlopH2 += slopShown
        rTotalH2 += slopShown + honestShown
      }
      totalSlopImpressions += slopShown
      totalHonestImpressions += honestShown
    }

    if (regime === 'slot-cap-tellbob-honest' || regime === 'slot-cap-decay-tellbob') {
      for (const cid of activeAttackers) {
        const threshold = nodes[cid].know.size <= 5 ? 1 : 2
        if (tellBobWarnings.get(cid).size >= threshold) {
          revokedByBob.add(cid)
          for (const f of nodes[cid].know) {
            if (!compromisedIds.has(f)) {
              introWeight[f].set(cid, 0.85)
              mutedAuthors[f].delete(cid)
            }
          }
        }
      }
    }

    roundPollutionVictims.push(rTotalVic > 0 ? rSlopVic / rTotalVic : 0)
    roundPollutionHop2.push(rTotalH2 > 0 ? rSlopH2 / rTotalH2 : 0)
  }

  let recoveryRound = ROUNDS + 1
  for (let r = 0; r < ROUNDS; r++) {
    if (roundPollutionVictims[r] < 0.01) {
      recoveryRound = r + 1
      break
    }
  }

  return {
    r1VictimPoll: roundPollutionVictims[0],
    r1Hop2Poll: roundPollutionHop2[0],
    r20VictimPoll: roundPollutionVictims[ROUNDS - 1],
    cumAllPoll:
      totalSlopImpressions + totalHonestImpressions > 0
        ? totalSlopImpressions / (totalSlopImpressions + totalHonestImpressions)
        : 0,
    recoveryRound,
    fetchDisplayOnlyPerNode: totalItemsFetchedDisplayOnly / Math.max(1, honestNodes.length),
    fetchPullCapPerNode: totalItemsFetchedPullCap / Math.max(1, honestNodes.length),
    postRecoveryDeliveryRate:
      postRecoveryHonestEligible > 0 ? postRecoveryHonestDelivered / postRecoveryHonestEligible : 1.0,
  }
}

function runScenario2(opts) {
  const { graphSizes, quick, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine('SCENARIO 2: Compromised Friend + AI Slop Cannon (Human Key Laundering & Sybils)')
    writeLine('================================================================================')
    writeLine('Common Random Numbers per seed. Measuring 1-hop & 2-hop victim pollution, 20-round net pollution,')
    writeLine('rounds to <1% recovery, and UI-only vs. Transport Pull-Cap sync fetches per honest node.\n')
  }

  const cases = [
    {
      key: 'agent-block',
      label: '2A: Rogue AI Agent Key (Protocol Block)',
      attack: 'agent-key-rogue',
      regime: 'slot-cap-silent',
    },
    {
      key: 'human-naive',
      label: '2B: Human 1000/r -> Naive Global',
      attack: 'human-cannon-1000',
      regime: 'naive-global',
    },
    {
      key: 'human-uncapped',
      label: '2B: Human 1000/r -> Uncapped 2-Hop',
      attack: 'human-cannon-1000',
      regime: 'uncapped-2hop',
    },
    {
      key: 'human-slotcap',
      label: '2B: Human 1000/r -> SlotCap+Silent',
      attack: 'human-cannon-1000',
      regime: 'slot-cap-silent',
    },
    {
      key: 'human-tellbob',
      label: '2B: Human 1000/r -> SlotCap+TellBob',
      attack: 'human-cannon-1000',
      regime: 'slot-cap-tellbob-honest',
    },
    {
      key: 'sybil1-uncapped',
      label: '2C: 100 Sybils/1Fr -> Uncapped 2-Hop',
      attack: 'sybil-1-friend',
      regime: 'uncapped-2hop',
    },
    {
      key: 'sybil1-slotcap',
      label: '2C: 100 Sybils/1Fr -> SlotCap+Silent',
      attack: 'sybil-1-friend',
      regime: 'slot-cap-silent',
    },
    {
      key: 'sybil5-slotcap',
      label: '2C: 100 Sybils/5Fr -> SlotCap+Silent',
      attack: 'sybil-5-friends',
      regime: 'slot-cap-silent',
    },
    {
      key: 'sybil5-tellbob',
      label: '2C: 100 Sybils/5Fr -> TellBob(Careless)',
      attack: 'sybil-5-friends',
      regime: 'slot-cap-tellbob-honest',
    },
    {
      key: 'sybil5-malice',
      label: '2C: 100 Sybils/5Fr -> TellBob(Malice)',
      attack: 'sybil-5-friends',
      regime: 'slot-cap-tellbob-malice',
    },
  ]

  const records = []
  const rows = []
  for (const n of graphSizes) {
    const seeds = quick ? (n === 20 ? 3 : 2) : n === 20 ? 15 : n === 200 ? 6 : 4
    for (const c of cases) {
      const runs = []
      for (let s = 0; s < seeds; s++) {
        runs.push(
          simulateScenario2Once({
            n,
            attackType: c.attack,
            regime: c.regime,
            seed: BASE_SEED + 2000 + n * 53 + s * 13,
          }),
        )
      }
      const rec = {
        n,
        key: c.key,
        label: c.label,
        r1VictimPoll: mean(runs.map((r) => r.r1VictimPoll)),
        r1Hop2Poll: mean(runs.map((r) => r.r1Hop2Poll)),
        r20VictimPoll: mean(runs.map((r) => r.r20VictimPoll)),
        cumAllPoll: mean(runs.map((r) => r.cumAllPoll)),
        recoveryRound: mean(runs.map((r) => r.recoveryRound)),
        fetchDisplayOnlyPerNode: mean(runs.map((r) => r.fetchDisplayOnlyPerNode)),
        fetchPullCapPerNode: mean(runs.map((r) => r.fetchPullCapPerNode)),
      }
      records.push(rec)
      rows.push([
        n,
        c.label,
        fmtPct(rec.r1VictimPoll),
        fmtPct(rec.r1Hop2Poll),
        fmtPct(rec.r20VictimPoll),
        fmtPct(rec.cumAllPoll),
        fmtNum(rec.recoveryRound, 1),
        fmtNum(rec.fetchDisplayOnlyPerNode, 0),
        fmtNum(rec.fetchPullCapPerNode, 0),
      ])
    }
  }

  if (!json) {
    printTable(
      ['N', 'Attack & Defense Regime', 'R1 1H%', 'R1 2H%', 'R20 1H%', '20R Net%', '<1% Rnd', 'Fetch(UI)', 'Fetch(Cap)'],
      rows,
    )
    writeLine('\nSub-test 2D: Emergent Collateral Damage — Temporary 3-Round Compromise of Bridge Friend Bob')
    writeLine("(Bob recovers on Round 4. How much of Bob's HONEST 2-hop intros survive in Rounds 4..20?)\n")
  }

  const recoveryRecords = []
  const colRows = []
  for (const n of graphSizes) {
    const seeds = quick ? (n === 20 ? 3 : 2) : n === 20 ? 15 : 6
    for (const reg of [
      { key: 'permanent', label: 'Permanent Silent Attenuation (No Decay)', r: 'slot-cap-silent' },
      { key: 'decay', label: 'Decaying Silent Attenuation (No TellBob)', r: 'slot-cap-decay' },
      { key: 'decay-tellbob', label: 'Decaying Attenuation + TellBob + Restore', r: 'slot-cap-decay-tellbob' },
    ]) {
      const runs = []
      for (let s = 0; s < seeds; s++) {
        runs.push(
          simulateScenario2Once({
            n,
            attackType: 'temp-compromise-3r',
            regime: reg.r,
            seed: BASE_SEED + 2900 + n * 31 + s * 7,
          }),
        )
      }
      const delivery = mean(runs.map((x) => x.postRecoveryDeliveryRate))
      const netSlop = mean(runs.map((x) => x.cumAllPoll))
      recoveryRecords.push({
        n,
        key: reg.key,
        label: reg.label,
        postRecoveryDeliveryRate: delivery,
        shadowMutedRate: 1 - delivery,
        cumAllPoll: netSlop,
      })
      colRows.push([n, reg.label, fmtPct(delivery), fmtPct(1 - delivery), fmtPct(netSlop)])
    }
  }
  if (!json) {
    printTable(['N', 'Recovery Policy', 'Honest Delivered', 'Shadow-Muted %', '20R Net Slop'], colRows)
  }

  return { rows: records, recoveryRows: recoveryRecords }
}

// ===========================================================================
// SCENARIO 3: Hostile Downvote Brigade Against Experimental Art
// ===========================================================================

function simulateScenario3Once({ n, regime, seed }) {
  const graphRng = createRng(seed)
  const graph = buildSocialGraph({ n, rng: graphRng })
  const { nodes } = graph

  const sorted = nodes.toSorted((a, b) => a.know.size - b.know.size)
  const artist = sorted[Math.floor(sorted.length * 0.5)]
  artist.isCreator = true
  artist.likesAvantGarde = true

  const initialDirectFollowers = new Set()
  for (const f of artist.know) {
    nodes[f].follow.add(artist.id)
    initialDirectFollowers.add(f)
  }
  for (const u of nodes) {
    if (initialDirectFollowers.size >= Math.min(4, Math.floor(n / 4))) break
    if (u.id !== artist.id && u.likesAvantGarde) {
      u.follow.add(artist.id)
      initialDirectFollowers.add(u.id)
    }
  }

  const BRIGADE_SIZE = 50
  const infiltratedCount = n === 20 ? 1 : 4
  const artistFriends = [...artist.know]
  const infiltratedIntroducers = new Set(
    shuffle(artistFriends, graphRng).slice(0, Math.min(infiltratedCount, artistFriends.length)),
  )

  const rng = createRng(seed ^ 0xc2b2ae35)

  let directDeliveriesPossible = 0
  let directDeliveriesActual = 0
  const nicheNodes = nodes.filter((u) => u.id !== artist.id && u.likesAvantGarde)
  const nicheReached = new Set([...initialDirectFollowers].filter((id) => nodes[id].likesAvantGarde))
  const revokedIntroducers = new Set()

  let globalScore = 0

  for (let round = 1; round <= ROUNDS; round++) {
    if (round % 2 !== 1) continue

    if (regime === 'global-social-credit') {
      const organicUpvotes = nodes.filter((u) => u.follow.has(artist.id) && u.likesAvantGarde).length
      globalScore += organicUpvotes - BRIGADE_SIZE
    } else if (regime === 'weaponized-tellbob-naive') {
      for (const f of artist.know) revokedIntroducers.add(f)
    } else if (regime === 'weaponized-tellbob-hardened') {
      for (const f of infiltratedIntroducers) {
        if (rng() < 0.02) revokedIntroducers.add(f)
      }
    }

    for (const u of nodes) {
      if (u.id === artist.id || !u.follow.has(artist.id)) continue
      directDeliveriesPossible++
      if (regime === 'global-social-credit') {
        if (globalScore > -10) directDeliveriesActual++
        else if (rng() < 0.05) directDeliveriesActual++
      } else {
        directDeliveriesActual++
      }
    }

    const activeRecommenders = nodes.filter(
      (u) =>
        u.id !== artist.id &&
        u.follow.has(artist.id) &&
        !revokedIntroducers.has(u.id) &&
        (u.know.has(artist.id) || u.likesAvantGarde),
    )

    for (const rec of activeRecommenders) {
      if (regime === 'global-social-credit' && globalScore <= -10) continue
      if (rng() < rec.passOnRate + 0.15) {
        for (const friendId of rec.know) {
          if (friendId === artist.id) continue
          const listener = nodes[friendId]
          if (listener.likesAvantGarde) {
            nicheReached.add(friendId)
            if (!listener.follow.has(artist.id) && rng() < 0.55) {
              listener.follow.add(artist.id)
            }
          }
        }
      }
    }
  }

  const finalNicheFollowers = nicheNodes.filter((u) => u.follow.has(artist.id)).length
  const introducerSuppression =
    regime === 'global-social-credit' ? 1.0 : artist.know.size > 0 ? revokedIntroducers.size / artist.know.size : 0

  return {
    directVisibility: directDeliveriesPossible > 0 ? directDeliveriesActual / directDeliveriesPossible : 1,
    nicheReach: nicheNodes.length > 0 ? nicheReached.size / nicheNodes.length : 0,
    nicheFollowRate: nicheNodes.length > 0 ? finalNicheFollowers / nicheNodes.length : 0,
    introducerSuppressed: introducerSuppression,
  }
}

function runScenario3(opts) {
  const { graphSizes, quick, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine('SCENARIO 3: Hostile 50-Account Downvote Brigade Against Experimental Art')
    writeLine('================================================================================')
    writeLine('Avant-garde artist resonates with ~18% niche audience; 50 coordinated accounts attack every release.')
    writeLine('Common Random Numbers per seed; tests Global Score vs. Subjective Local vs. Weaponized Tell-Bob.\n')
  }

  const regimes = [
    { key: 'global-score', label: '(a) Global Social-Credit Score', r: 'global-social-credit' },
    { key: 'subjective-local', label: '(b) XP Scapes Subjective Local', r: 'subjective-local' },
    { key: 'tellbob-naive', label: '(c1) Weaponized Tell-Bob (Naive)', r: 'weaponized-tellbob-naive' },
    { key: 'tellbob-hardened', label: '(c2) Weaponized Tell-Bob (Hardened)', r: 'weaponized-tellbob-hardened' },
  ]

  const records = []
  const rows = []
  for (const n of graphSizes) {
    const seeds = quick ? (n === 20 ? 5 : 3) : n === 20 ? 25 : n === 200 ? 10 : 5
    for (const reg of regimes) {
      const runs = []
      for (let s = 0; s < seeds; s++) {
        runs.push(
          simulateScenario3Once({
            n,
            regime: reg.r,
            seed: BASE_SEED + 3000 + n * 41 + s * 19,
          }),
        )
      }
      const rec = {
        n,
        key: reg.key,
        label: reg.label,
        directVisibility: mean(runs.map((x) => x.directVisibility)),
        nicheReach: mean(runs.map((x) => x.nicheReach)),
        nicheFollowRate: mean(runs.map((x) => x.nicheFollowRate)),
        introducerSuppressed: mean(runs.map((x) => x.introducerSuppressed)),
      }
      records.push(rec)
      rows.push([
        n,
        reg.label,
        fmtPct(rec.directVisibility),
        fmtPct(rec.nicheReach),
        fmtPct(rec.nicheFollowRate),
        fmtPct(rec.introducerSuppressed),
      ])
    }
  }

  if (!json) {
    printTable(['N', 'Defense Model', 'Direct Vis%', 'Niche 2H Reach', 'Niche Follows', 'Intro Silenced'], rows)
  }

  return { rows: records }
}

// ===========================================================================
// SCENARIO 4: Echo Chamber / Clique Fragmentation vs. Cross-Cluster Breakout
// ===========================================================================

function simulateScenario4Once({ n, venueMode, bridgeRatio, venueAdoption, bridgePassOnRate, seed }) {
  const graphRng = createRng(seed)
  const graph = buildSocialGraph({
    n,
    numClusters: 2,
    bridgeRatio,
    rng: graphRng,
  })
  const { nodes } = graph
  const rng = createRng(seed ^ 0x27d4eb2d)

  const DEBUT_QUALITY = 0.92
  const clusterA = nodes.filter((u) => u.cluster === 0)
  const clusterB = nodes.filter((u) => u.cluster === 1)

  const isBridge = new Set()
  for (const u of nodes) {
    for (const f of u.know) {
      if (nodes[f].cluster !== u.cluster) {
        isBridge.add(u.id)
        break
      }
    }
  }

  const venueListeners = new Set()
  for (const u of nodes) {
    if (graphRng() < venueAdoption) venueListeners.add(u.id)
  }

  const seenDebut = new Set()
  const followsDebut = new Set()
  const alreadyPassedOn = new Set()
  let activeRecs = new Set()

  let ownClusterImpressions = 0
  let crossClusterImpressions = 0

  const INTRO_BUDGET = 6
  const activeVenueListeners = new Set(venueListeners)

  for (let round = 1; round <= ROUNDS; round++) {
    const nextRecs = new Set()

    if (venueMode !== 'no-venue') {
      let debutSlotProb = 0
      if (venueMode === 'sybil-flooded') {
        debutSlotProb = round <= 4 ? 1 / 501 : 0
      } else if (venueMode === 'curated-cluster-a-only' || venueMode === 'curated-shared-venue') {
        debutSlotProb = round <= 4 ? 0.12 : 0
      }

      for (const uid of Array.from(activeVenueListeners)) {
        if (venueMode === 'curated-cluster-a-only' && nodes[uid].cluster !== 0) continue
        if (followsDebut.has(uid)) continue
        if (rng() < debutSlotProb) {
          seenDebut.add(uid)
          const tasteFit = nodes[uid].cluster === 0 ? 0.55 : 0.38
          if (rng() < DEBUT_QUALITY * tasteFit) {
            followsDebut.add(uid)
            const pRate = isBridge.has(uid) ? bridgePassOnRate : nodes[uid].passOnRate
            if (!alreadyPassedOn.has(uid) && rng() < pRate) {
              alreadyPassedOn.add(uid)
              nextRecs.add(uid)
            }
          }
        } else if (venueMode === 'sybil-flooded' && rng() < 0.35) {
          activeVenueListeners.delete(uid)
        }
      }
    }

    if (round === 9) {
      for (const uid of followsDebut) {
        if (alreadyPassedOn.has(uid)) continue
        const pRate = isBridge.has(uid) ? bridgePassOnRate : nodes[uid].passOnRate
        if (rng() < pRate * 0.6) {
          alreadyPassedOn.add(uid)
          nextRecs.add(uid)
        }
      }
    }

    for (const reader of nodes) {
      const friends = [...reader.know]
      if (!friends.length) continue

      const chosenFriends = shuffle(friends, rng).slice(0, INTRO_BUDGET)
      for (const f of chosenFriends) {
        if (nodes[f].cluster === reader.cluster) ownClusterImpressions++
        else crossClusterImpressions++

        if (followsDebut.has(reader.id)) continue
        if (!activeRecs.has(f)) continue

        if (rng() < 0.75) {
          seenDebut.add(reader.id)
          const tasteFit = reader.cluster === 0 ? 0.5 : 0.35
          if (rng() < DEBUT_QUALITY * tasteFit) {
            followsDebut.add(reader.id)
            const pRate = isBridge.has(reader.id) ? bridgePassOnRate : reader.passOnRate
            if (!alreadyPassedOn.has(reader.id) && rng() < pRate) {
              alreadyPassedOn.add(reader.id)
              nextRecs.add(reader.id)
            }
          }
        }
      }
    }

    activeRecs = nextRecs
  }

  const reachA = clusterA.filter((u) => seenDebut.has(u.id)).length / clusterA.length
  const reachB = clusterB.filter((u) => seenDebut.has(u.id)).length / clusterB.length
  const dualBreakout = reachA >= 0.1 && reachB >= 0.1 ? 1 : 0
  const isolation =
    ownClusterImpressions + crossClusterImpressions > 0
      ? ownClusterImpressions / (ownClusterImpressions + crossClusterImpressions)
      : 1

  return { reachA, reachB, dualBreakout, isolation }
}

function runScenario4(opts) {
  const { graphSizes, quick, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine('SCENARIO 4: Echo Chamber / Clique Fragmentation vs. Cross-Cluster Breakout')
    writeLine('================================================================================')
    writeLine('Two equal clusters (A & B) with sparse bridges (2% bridge ratio) + unknown 0-friend debut (q=0.92).')
    writeLine(
      'Includes REAL bounded-slot competition (6 intro slots/round), finite 1x pass-on budget, and taste divergence.\n',
    )
  }

  const modes = [
    { key: 'fof-only', label: '(a) FoF-Only (No Venues)', venueMode: 'no-venue', adopt: 0 },
    { key: 'sybil-venue', label: '(b) Sybil-Flooded Venue (500 spam)', venueMode: 'sybil-flooded', adopt: 0.25 },
    {
      key: 'curated-a',
      label: '(c1) Curated Venue (Cluster A only)',
      venueMode: 'curated-cluster-a-only',
      adopt: 0.25,
    },
    {
      key: 'curated-shared',
      label: '(c2) Curated Shared Venue (A + B)',
      venueMode: 'curated-shared-venue',
      adopt: 0.25,
    },
  ]

  const records = []
  const rows = []
  for (const n of graphSizes) {
    const seeds = quick ? (n === 20 ? 5 : 3) : n === 20 ? 30 : n === 200 ? 15 : 8
    for (const m of modes) {
      const runs = []
      for (let s = 0; s < seeds; s++) {
        runs.push(
          simulateScenario4Once({
            n,
            venueMode: m.venueMode,
            bridgeRatio: 0.02,
            venueAdoption: m.adopt,
            bridgePassOnRate: 0.2,
            seed: BASE_SEED + 4000 + n * 59 + s * 23,
          }),
        )
      }
      const rec = {
        n,
        key: m.key,
        label: m.label,
        reachA: mean(runs.map((x) => x.reachA)),
        reachB: mean(runs.map((x) => x.reachB)),
        dualBreakout: mean(runs.map((x) => x.dualBreakout)),
        isolation: mean(runs.map((x) => x.isolation)),
      }
      records.push(rec)
      rows.push([n, m.label, fmtPct(rec.reachA), fmtPct(rec.reachB), fmtPct(rec.dualBreakout), fmtPct(rec.isolation)])
    }
  }

  if (!json) {
    printTable(['N', 'Discovery Regime', 'Clus A Reach', 'Clus B Reach', 'Breakout%', 'Echo Isol%'], rows)
    writeLine('\nBottleneck Sweep at N=200 (Curated Cluster-A Venue -> isolating exact cross-cluster bottleneck):')
  }

  const sweepCases = [
    { key: 'baseline', label: 'Baseline (Adopt 25%, Br 2%, Pass 20%)', adopt: 0.25, br: 0.02, pass: 0.2 },
    { key: 'low-adopt', label: 'Low Venue Adopt (5%, Br 2%, Pass 20%)', adopt: 0.05, br: 0.02, pass: 0.2 },
    { key: 'ultra-sparse', label: 'Ultra-Sparse Bridge (25%, Br 1%, Pass 20%)', adopt: 0.25, br: 0.01, pass: 0.2 },
    { key: 'rich-bridges', label: 'Richer Bridges (25%, Br 8%, Pass 20%)', adopt: 0.25, br: 0.08, pass: 0.2 },
    { key: 'passive-bridges', label: 'Passive Bridges (25%, Br 2%, Pass 5%)', adopt: 0.25, br: 0.02, pass: 0.05 },
    { key: 'active-bridges', label: 'Active Bridges (25%, Br 2%, Pass 45%)', adopt: 0.25, br: 0.02, pass: 0.45 },
    {
      key: 'shared-venue',
      label: 'Cross-Cluster Shared Venue (25%, Br 2%, Pass 20%)',
      adopt: 0.25,
      br: 0.02,
      pass: 0.2,
      shared: true,
    },
  ]

  const sweepSeeds = quick ? 4 : 20
  const bottleneckRecords = []
  const sweepRows = []
  for (const sc of sweepCases) {
    const runs = []
    for (let s = 0; s < sweepSeeds; s++) {
      runs.push(
        simulateScenario4Once({
          n: 200,
          venueMode: sc.shared ? 'curated-shared-venue' : 'curated-cluster-a-only',
          bridgeRatio: sc.br,
          venueAdoption: sc.adopt,
          bridgePassOnRate: sc.pass,
          seed: BASE_SEED + 4800 + s * 29,
        }),
      )
    }
    const rec = {
      key: sc.key,
      label: sc.label,
      reachA: mean(runs.map((x) => x.reachA)),
      reachB: mean(runs.map((x) => x.reachB)),
      dualBreakout: mean(runs.map((x) => x.dualBreakout)),
    }
    bottleneckRecords.push(rec)
    sweepRows.push([sc.label, fmtPct(rec.reachA), fmtPct(rec.reachB), fmtPct(rec.dualBreakout)])
  }

  if (!json) {
    printTable(['Parameter Combination (N=200)', 'Clus A Reach', 'Clus B Reach', 'Dual Breakout%'], sweepRows)
  }

  return { rows: records, bottleneckRows: bottleneckRecords }
}

// ===========================================================================
// SCENARIO 5: Social Graph Privacy / Inference Risk of Easy 2-Hop FoF
// ===========================================================================

function simulateScenario5Once({ n, optInRate, policy, seed }) {
  const graphRng = createRng(seed)
  const graph = buildSocialGraph({ n, creatorFraction: 0.45, rng: graphRng })
  const { nodes, allEdges } = graph

  const privateNonCreators = new Set(nodes.filter((u) => !u.isCreator).map((u) => u.id))

  const optDraw = nodes.map(() => graphRng())
  const consentDraw = nodes.map(() => graphRng())

  const optedIn = new Set()
  const discoverableConsent = new Set()
  for (const u of nodes) {
    if (optDraw[u.id] < optInRate) optedIn.add(u.id)
    if (u.isCreator && consentDraw[u.id] < Math.min(0.9, optInRate + 0.25)) {
      discoverableConsent.add(u.id)
    } else if (!u.isCreator && consentDraw[u.id] < optInRate * 0.15) {
      discoverableConsent.add(u.id)
    }
  }

  const byDeg = nodes.toSorted((a, b) => a.know.size - b.know.size)
  const singleCurious = new Set([byDeg[Math.floor(byDeg.length / 2)].id])

  const coalitionSize = Math.max(2, Math.round(n * 0.05))
  const coalition = new Set([byDeg[byDeg.length - 1].id])
  for (const id of shuffle(
    byDeg.slice(0, byDeg.length - 1).map((u) => u.id),
    graphRng,
  )) {
    if (coalition.size >= coalitionSize) break
    coalition.add(id)
  }

  const curatedShelf = new Map()
  for (const u of nodes) {
    const friends = shuffle([...u.know], graphRng)
    if (policy === 'double-consent-cap8') {
      curatedShelf.set(u.id, friends.filter((f) => discoverableConsent.has(f)).slice(0, 8))
    } else if (policy === 'work-first-creators-cap6') {
      curatedShelf.set(u.id, friends.filter((f) => nodes[f].isCreator && discoverableConsent.has(f)).slice(0, 6))
    }
  }

  const rng = createRng(seed ^ 0x165667b1)

  const observeGraph = (adversarySet) => {
    const directKnown = new Set(adversarySet)
    for (const adv of adversarySet) {
      for (const f of nodes[adv].know) directKnown.add(f)
    }

    const inferredEdges = new Set()
    const exposedHiddenPrivNodes = new Set()
    const inferredAdj = Array.from({ length: n }, () => new Set())

    const recordHiddenEdge = (a, b, isTrueKnowEdge = true) => {
      if (a === b) return
      inferredAdj[a].add(b)
      inferredAdj[b].add(a)
      if (isTrueKnowEdge && !adversarySet.has(a) && !adversarySet.has(b)) {
        inferredEdges.add(edgeKey(a, b))
      }
      if (privateNonCreators.has(b) && !directKnown.has(b)) {
        exposedHiddenPrivNodes.add(b)
      }
      if (privateNonCreators.has(a) && !directKnown.has(a)) {
        exposedHiddenPrivNodes.add(a)
      }
    }

    for (const adv of adversarySet) {
      for (const f of nodes[adv].know) {
        inferredAdj[adv].add(f)
        inferredAdj[f].add(adv)
      }
    }

    for (let round = 1; round <= ROUNDS; round++) {
      for (const adv of adversarySet) {
        for (const friendId of nodes[adv].know) {
          if (!optedIn.has(friendId)) continue
          let visible = []
          if (policy === 'naive-full-transitive' || policy === 'scoped-mutual-full') {
            visible = [...nodes[friendId].know]
          } else {
            visible = curatedShelf.get(friendId) ?? []
          }
          for (const target of visible) recordHiddenEdge(friendId, target, true)

          if (policy === 'naive-full-transitive') {
            for (const fof of visible) {
              if (!optedIn.has(fof)) continue
              for (const hop3 of nodes[fof].know) {
                recordHiddenEdge(fof, hop3, true)
              }
            }
          }
        }
      }

      for (const adv of adversarySet) {
        for (const friendId of nodes[adv].know) {
          if (rng() < 0.12) {
            const creatorFriends = [...nodes[friendId].know].filter((x) => nodes[x].isCreator && x !== adv)
            if (creatorFriends.length > 0 && rng() < 0.5) {
              const chosen = creatorFriends[randInt(rng, 0, creatorFriends.length - 1)]
              recordHiddenEdge(friendId, chosen, true)
            }
          }
        }
      }
    }

    let nonIncidentTotal = 0
    for (const ek of allEdges) {
      const [aStr, bStr] = ek.split(':')
      const a = Number(aStr)
      const b = Number(bStr)
      if (!adversarySet.has(a) && !adversarySet.has(b)) nonIncidentTotal++
    }

    const hiddenPrivTotal = [...privateNonCreators].filter((id) => !directKnown.has(id)).length

    const trueDegs = []
    const obsDegs = []
    let clusterEval = 0
    for (const u of nodes) {
      if (adversarySet.has(u.id)) continue
      trueDegs.push(u.know.size)
      obsDegs.push(inferredAdj[u.id].size)
      if (inferredAdj[u.id].size > 0) clusterEval++
    }

    return {
      hiddenEdgeRecon: nonIncidentTotal > 0 ? inferredEdges.size / nonIncidentTotal : 0,
      hiddenPrivNodeLeak: hiddenPrivTotal > 0 ? exposedHiddenPrivNodes.size / hiddenPrivTotal : 0,
      degreeCorr: pearson(trueDegs, obsDegs),
      clusterCov: clusterEval / Math.max(1, n - adversarySet.size),
    }
  }

  return {
    single: observeGraph(singleCurious),
    coalition: observeGraph(coalition),
  }
}

function runScenario5(opts) {
  const { graphSizes, quick, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine('SCENARIO 5: Social Graph Privacy / Inference Risk of Easy 2-Hop FoF (20 rounds)')
    writeLine('================================================================================')
    writeLine('Common Random Numbers per seed. Measuring ONLY hidden (non-1-hop) edge reconstruction,')
    writeLine('hidden private non-creator exposure (family/quiet listeners NOT directly connected to scraper!),')
    writeLine('degree correlation r, and cluster coverage.\n')
  }

  const policies = [
    { key: 'naive-transitive', label: '(a) Naive Full + Transitive', p: 'naive-full-transitive' },
    { key: 'scoped-full', label: '(b) Scoped Mutual Full List', p: 'scoped-mutual-full' },
    { key: 'double-consent-8', label: '(c) Double-Consent Cap=8', p: 'double-consent-cap8' },
    { key: 'work-first-6', label: '(d) Work-First Creators Cap=6', p: 'work-first-creators-cap6' },
  ]

  if (!json) {
    writeLine('Part 5A: Opt-In Rate Sweep (0% -> 80%) at N=200 (Single Curious vs. 5% Scraper Coalition):')
  }

  const sweepSeeds = quick ? 2 : 8
  const optInSweep = []
  const sweepRows = []
  for (const pol of policies) {
    for (const rate of [0.0, 0.25, 0.5, 0.8]) {
      const runs = []
      for (let s = 0; s < sweepSeeds; s++) {
        runs.push(
          simulateScenario5Once({
            n: 200,
            optInRate: rate,
            policy: pol.p,
            seed: BASE_SEED + 5000 + s * 37,
          }),
        )
      }
      const rec = {
        key: pol.key,
        label: pol.label,
        optInRate: rate,
        singleEdgeLeak: mean(runs.map((r) => r.single.hiddenEdgeRecon)),
        coalitionEdgeLeak: mean(runs.map((r) => r.coalition.hiddenEdgeRecon)),
        hiddenPrivNodeLeak: mean(runs.map((r) => r.coalition.hiddenPrivNodeLeak)),
        degreeCorr: mean(runs.map((r) => r.coalition.degreeCorr)),
        clusterCov: mean(runs.map((r) => r.coalition.clusterCov)),
      }
      optInSweep.push(rec)
      sweepRows.push([
        pol.label,
        fmtPct(rate),
        fmtPct(rec.singleEdgeLeak),
        fmtPct(rec.coalitionEdgeLeak),
        fmtPct(rec.hiddenPrivNodeLeak),
        fmtNum(rec.degreeCorr, 2),
        fmtPct(rec.clusterCov),
      ])
    }
  }

  if (!json) {
    printTable(
      ['Sharing Policy (N=200)', 'Opt-In', '1-Node Leak', '5%-Coal Leak', 'HidPriv Leak', 'Deg Corr r', 'Clus Cov%'],
      sweepRows,
    )
    writeLine('\nPart 5B: Scale Comparison (N = 20, 200, 500) at 80% High Opt-In (5% Scraper Coalition):')
  }

  const scaleComparison = []
  const scaleRows = []
  for (const n of graphSizes) {
    const seeds = quick ? (n === 20 ? 4 : 2) : n === 20 ? 20 : n === 200 ? 8 : 5
    for (const pol of policies) {
      const runs = []
      for (let s = 0; s < seeds; s++) {
        runs.push(
          simulateScenario5Once({
            n,
            optInRate: 0.8,
            policy: pol.p,
            seed: BASE_SEED + 5900 + n * 43 + s * 11,
          }),
        )
      }
      const rec = {
        n,
        key: pol.key,
        label: pol.label,
        singleEdgeLeak: mean(runs.map((r) => r.single.hiddenEdgeRecon)),
        coalitionEdgeLeak: mean(runs.map((r) => r.coalition.hiddenEdgeRecon)),
        hiddenPrivNodeLeak: mean(runs.map((r) => r.coalition.hiddenPrivNodeLeak)),
        degreeCorr: mean(runs.map((r) => r.coalition.degreeCorr)),
      }
      scaleComparison.push(rec)
      scaleRows.push([
        n,
        pol.label,
        fmtPct(rec.singleEdgeLeak),
        fmtPct(rec.coalitionEdgeLeak),
        fmtPct(rec.hiddenPrivNodeLeak),
        fmtNum(rec.degreeCorr, 2),
      ])
    }
  }

  if (!json) {
    printTable(['N', 'Sharing Policy (80% Opt-In)', '1-Node Leak', '5%-Coal Leak', 'HidPriv Leak', 'Deg r'], scaleRows)
  }

  return { optInSweep, scaleComparison }
}

// ===========================================================================
// Main Entrypoint
// ===========================================================================

export function runDiscoverySybilSimulation(options = {}) {
  const quick = Boolean(options.quick)
  const json = Boolean(options.json)
  const graphSizes = quick ? [20, 200] : [20, 200, 500]
  const opts = { graphSizes, quick, json }

  const t0 = performance.now()
  if (!json) {
    writeLine('XP Scapes — Multi-Round Social Discovery, Anti-Slop & Privacy Simulation')
    writeLine(
      `Mode: ${quick ? 'quick' : 'full'} | Graphs: N = ${graphSizes.join(', ')} | Rounds: ${ROUNDS} | Seed: ${BASE_SEED}`,
    )
  }

  const scenario1 = runScenario1(opts)
  const scenario2 = runScenario2(opts)
  const scenario3 = runScenario3(opts)
  const scenario4 = runScenario4(opts)
  const scenario5 = runScenario5(opts)

  const elapsedMs = Math.round(performance.now() - t0)
  const result = {
    suite: 'discovery-sybil',
    mode: quick ? 'quick' : 'full',
    masterSeed: BASE_SEED,
    rounds: ROUNDS,
    graphSizes,
    elapsedMs,
    scenario1,
    scenario2,
    scenario3,
    scenario4,
    scenario5,
  }

  if (json) {
    writeLine(JSON.stringify(result, null, 2))
  } else {
    writeLine(`\nSimulation complete in ${(elapsedMs / 1000).toFixed(2)}s.`)
  }

  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2))
  runDiscoverySybilSimulation(cli)
}
