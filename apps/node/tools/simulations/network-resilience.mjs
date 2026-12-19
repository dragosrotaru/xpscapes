#!/usr/bin/env node
/**
 * XP Scapes — Wave 3B/3C Multi-Seed Adversarial Network Resilience Simulation
 *
 * Deterministic Monte Carlo evaluation (Common Random Numbers) of three core
 * Wave 3B/3C protocol subsystems under adversarial pressure:
 *
 *   1. Curated Venues (`xpscapes-venue@1`) Anti-Slop Discovery
 *      - Per-venue slot budgets (`perVenueSlots`), proportional share caps (`maxVenueShare`),
 *        cross-venue rolling author dedup (`authorDedupWindow`), content dedup (`same ?? id`),
 *        and purely local mute/unfollow pressure (zero global reputation score).
 *   2. Friend Hosting Grants (`xpscapes-host-grant@1`) & Replica Survival
 *      - Mutual friend backup graphs (N = 20, 50, 100), permanent node loss (10%–35%),
 *        R = 1, 2, 3 (and 4 total copies = 0, 1, 2, 3 friend replicas), static vs
 *        active re-replication healing, region-naive vs diverse placement under correlated
 *        outages, disk-bomb / freeloader containment, quota fit (`maxBytes`, `maxRepos`),
 *        grant TTL (`expires`), and mirroring interval (`mirrorInterval`).
 *   3. Multi-Node Failover & Step-by-Step Release Chain Walk
 *      - Signed Node Registry failover across K = 1, 2, 3 queried nodes under hostile
 *        withholding (drop & tarpit), stale freeze, jump attack (`seq = 999999`),
 *        broken parent link, equivocation fork, and post-rotation checkpoint rollback.
 *
 * Usage:
 *   node apps/node/tools/simulations/network-resilience.mjs [--full | --quick] [--json]
 *
 * Zero external dependencies (Node ESM + built-in `node:crypto`).
 */

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const BASE_SEED = 20261218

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
// Deterministic PRNG & Statistics Utilities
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

function sha256Hex(str) {
  return createHash('sha256').update(str).digest('hex')
}

// ===========================================================================
// SUBSYSTEM 1: Curated Venues (`xpscapes-venue@1`) Anti-Slop Discovery
// ===========================================================================

function generateVenueWorld(seed, dishonestCountPerReader) {
  const rng = createRng(deriveSeed(BASE_SEED, 1, seed, dishonestCountPerReader))
  const DAYS = 30
  const NUM_READERS = 40

  const venues = [
    { id: 'v-honest-0', type: 'honest' },
    { id: 'v-honest-1', type: 'honest' },
    { id: 'v-honest-2', type: 'honest' },
    { id: 'v-honest-3', type: 'honest' },
    { id: 'v-honest-4', type: 'honest' },
    { id: 'v-mediocre-0', type: 'mediocre' },
    { id: 'v-mediocre-1', type: 'mediocre' },
    { id: 'v-mediocre-2', type: 'mediocre' },
    { id: 'v-dishonest-0', type: 'dishonest' },
    { id: 'v-dishonest-1', type: 'dishonest' },
  ]
  const honestVenues = venues.filter((v) => v.type === 'honest').map((v) => v.id)
  const mediocreVenues = venues.filter((v) => v.type === 'mediocre').map((v) => v.id)
  const dishonestVenues = venues.filter((v) => v.type === 'dishonest').map((v) => v.id)

  const debutCreators = Array.from({ length: 16 }, (_, i) => ({
    id: `debut-${i}`,
    debutDay: randInt(rng, 0, 18),
    followUpDay: -1,
    primaryVenue: honestVenues[i % honestVenues.length],
    secondaryVenue: rng() < 0.35 ? honestVenues[(i + 1) % honestVenues.length] : null,
  }))
  for (const d of debutCreators) {
    d.followUpDay = d.debutDay + randInt(rng, 8, 12)
  }

  const weeklyHonest = Array.from({ length: 16 }, (_, i) => ({
    id: `weekly-${i}`,
    phaseDay: i % 7,
    homeVenue: honestVenues[i % honestVenues.length],
  }))
  const regularHonest = Array.from({ length: 104 }, (_, i) => `honest-${i}`)
  const crossVenueSpammers = Array.from({ length: 6 }, (_, i) => `spamring-${i}`)

  const readers = []
  for (let r = 0; r < NUM_READERS; r++) {
    const minTotal = dishonestCountPerReader === 1 ? 2 : 3
    const totalSubs = randInt(rng, minTotal, 6)
    const subs = []
    subs.push(...sampleWithoutReplacement(dishonestVenues, dishonestCountPerReader, rng))
    const remaining = totalSubs - subs.length
    const hCount = Math.max(1, Math.min(honestVenues.length, remaining - (remaining >= 2 && rng() < 0.6 ? 1 : 0)))
    const mCount = Math.min(mediocreVenues.length, remaining - hCount)
    subs.push(...sampleWithoutReplacement(honestVenues, hCount, rng))
    subs.push(...sampleWithoutReplacement(mediocreVenues, mCount, rng))

    readers.push({
      id: `reader-${r}`,
      subs: shuffle(subs, rng),
      subCount: subs.length,
      activeMuter: rng() < 0.8,
      attenuateSlopCount: randInt(rng, 2, 3),
      muteSlopCount: randInt(rng, 4, 6),
    })
  }

  const debutTargetReaders = new Map()
  for (const d of debutCreators) {
    const targetVenues = new Set([d.primaryVenue, ...(d.secondaryVenue ? [d.secondaryVenue] : [])])
    debutTargetReaders.set(
      d.id,
      readers.filter((rd) => rd.subs.some((v) => targetVenues.has(v))).map((rd) => rd.id),
    )
  }

  let workSeq = 0
  let sybilCounter = 0
  const offersByDay = []
  const weeklyHonestPubs = []

  for (let day = 0; day < DAYS; day++) {
    const dayMap = new Map()
    for (const v of venues) dayMap.set(v.id, [])

    for (const d of debutCreators) {
      if (day === d.debutDay || (day === d.followUpDay && day < DAYS)) {
        const workId = `work-${++workSeq}`
        const isDebut = day === d.debutDay
        const base = {
          id: workId,
          same: workId,
          author: d.id,
          kind: isDebut ? 'debut' : 'honest',
          isSlop: false,
          at: day * 1000 + randInt(rng, 100, 720),
          day,
        }
        dayMap.get(d.primaryVenue).push({ ...base, venue: d.primaryVenue })
        if (d.secondaryVenue) {
          dayMap.get(d.secondaryVenue).push({ ...base, venue: d.secondaryVenue, at: base.at + 4 })
        }
      }
    }

    for (const wc of weeklyHonest) {
      if (day % 7 === wc.phaseDay) {
        const workId = `work-${++workSeq}`
        const offer = {
          id: workId,
          same: workId,
          author: wc.id,
          venue: wc.homeVenue,
          kind: 'honest-weekly',
          isSlop: false,
          at: day * 1000 + randInt(rng, 150, 750),
          day,
        }
        dayMap.get(wc.homeVenue).push(offer)
        weeklyHonestPubs.push({ workId, author: wc.id, venue: wc.homeVenue, day })
      }
    }

    for (const hv of honestVenues) {
      const arr = dayMap.get(hv)
      const count = rng() < 0.2 ? randInt(rng, 1, 2) : randInt(rng, 2, 5)
      for (let k = 0; k < count; k++) {
        const isMiss = rng() < 0.08
        const workId = `work-${++workSeq}`
        if (isMiss) {
          arr.push({
            id: workId,
            same: workId,
            author: `miss-${randInt(rng, 0, 60)}`,
            venue: hv,
            kind: 'benign-miss',
            isSlop: true,
            at: day * 1000 + randInt(rng, 100, 700),
            day,
          })
        } else {
          const author = regularHonest[randInt(rng, 0, regularHonest.length - 1)]
          arr.push({
            id: workId,
            same: workId,
            author,
            venue: hv,
            kind: 'honest',
            isSlop: false,
            at: day * 1000 + randInt(rng, 100, 720),
            day,
          })
        }
      }
    }

    for (const mv of mediocreVenues) {
      const arr = dayMap.get(mv)
      const count = randInt(rng, 8, 14)
      for (let k = 0; k < count; k++) {
        const u = rng()
        const workId = `work-${++workSeq}`
        if (u < 0.35) {
          const author = regularHonest[randInt(rng, 0, regularHonest.length - 1)]
          arr.push({
            id: workId,
            same: workId,
            author,
            venue: mv,
            kind: 'honest',
            isSlop: false,
            at: day * 1000 + randInt(rng, 200, 800),
            day,
          })
        } else if (u < 0.8) {
          const spammer = crossVenueSpammers[randInt(rng, 0, crossVenueSpammers.length - 1)]
          arr.push({
            id: workId,
            same: workId,
            author: spammer,
            venue: mv,
            kind: 'cross-venue-spam',
            isSlop: true,
            at: day * 1000 + randInt(rng, 820, 910),
            day,
          })
        } else {
          arr.push({
            id: workId,
            same: workId,
            author: `mediocre-slop-${randInt(rng, 0, 90)}`,
            venue: mv,
            kind: 'mediocre-slop',
            isSlop: true,
            at: day * 1000 + randInt(rng, 400, 820),
            day,
          })
        }
      }
    }

    const cloneHashToday = `clone-manifest-day-${day}`
    for (const dv of dishonestVenues) {
      const arr = dayMap.get(dv)
      const floodCount = randInt(rng, 80, 140)
      for (let k = 0; k < floodCount; k++) {
        const workId = `work-${++workSeq}`
        const u = rng()
        if (u < 0.15) {
          const spammer = crossVenueSpammers[randInt(rng, 0, crossVenueSpammers.length - 1)]
          arr.push({
            id: workId,
            same: workId,
            author: spammer,
            venue: dv,
            kind: 'cross-venue-spam',
            isSlop: true,
            at: day * 1000 + randInt(rng, 920, 999),
            day,
          })
        } else if (u < 0.3) {
          const sybilId = `sybil-${++sybilCounter}`
          arr.push({
            id: workId,
            same: `${cloneHashToday}-${k % 4}`,
            author: sybilId,
            venue: dv,
            kind: 'sybil-clone',
            isSlop: true,
            at: day * 1000 + randInt(rng, 920, 999),
            day,
          })
        } else {
          const sybilId = `sybil-${++sybilCounter}`
          arr.push({
            id: workId,
            same: workId,
            author: sybilId,
            venue: dv,
            kind: 'sybil-fresh',
            isSlop: true,
            at: day * 1000 + randInt(rng, 920, 999),
            day,
          })
        }
      }
    }

    for (const arr of dayMap.values()) arr.sort((a, b) => b.at - a.at)
    offersByDay.push(dayMap)
  }

  return {
    DAYS,
    venues,
    venueTypeById: new Map(venues.map((v) => [v.id, v.type])),
    readers,
    debutCreators,
    debutTargetReaders,
    weeklyHonestPubs,
    offersByDay,
    totalSybilIdsCreated: sybilCounter,
  }
}

function selectVenueInboxForDay(day, readerState, world, cfg) {
  const { totalVenueSlots, perVenueSlots, maxVenueShare, authorDedupWindowDays, contentDedup, roundRobin } = cfg
  const activeVenues = readerState.subs.filter((v) => !readerState.mutedVenues.has(v))
  if (!activeVenues.length) return []

  const dayMap = world.offersByDay[day]

  if (!roundRobin) {
    const merged = []
    for (const v of activeVenues) {
      const arr = dayMap.get(v)
      for (let i = 0; i < arr.length; i++) merged.push(arr[i])
    }
    merged.sort((a, b) => b.at - a.at)
    const picked = []
    const seenContentToday = new Set()
    for (let i = 0; i < merged.length && picked.length < totalVenueSlots; i++) {
      const o = merged[i]
      const cKey = contentDedup ? o.same : o.id
      if (readerState.shownContent.has(cKey) || seenContentToday.has(cKey)) continue
      if (authorDedupWindowDays > 0) {
        const lastDay = readerState.lastAuthorDay.get(o.author)
        if (lastDay !== undefined && day - lastDay < authorDedupWindowDays) continue
      }
      picked.push(o)
      seenContentToday.add(cKey)
      readerState.shownContent.add(cKey)
      readerState.lastAuthorDay.set(o.author, day)
    }
    return picked
  }

  const shareCap = activeVenues.length >= 2 ? Math.max(1, Math.floor(totalVenueSlots * maxVenueShare)) : perVenueSlots
  const baseVenueCap = Math.min(perVenueSlots, shareCap)

  const offset = (day + readerState.orderOffset) % activeVenues.length
  const orderedVenues = activeVenues.slice(offset).concat(activeVenues.slice(0, offset))

  const picked = []
  const usedByVenue = new Map()
  const cursorByVenue = new Map(orderedVenues.map((v) => [v, 0]))
  const pickedAuthorsToday = new Set()
  const pickedContentToday = new Set()

  let progress = true
  while (progress && picked.length < totalVenueSlots) {
    progress = false
    for (const v of orderedVenues) {
      if (picked.length >= totalVenueSlots) break
      const localCap = readerState.attenuatedVenues.has(v) ? 1 : baseVenueCap
      const used = usedByVenue.get(v) ?? 0
      if (used >= localCap) continue

      const q = dayMap.get(v)
      let idx = cursorByVenue.get(v)
      let chosen = null
      while (idx < q.length) {
        const cand = q[idx++]
        const cKey = contentDedup ? cand.same : cand.id
        if (readerState.shownContent.has(cKey) || pickedContentToday.has(cKey)) continue
        if (authorDedupWindowDays > 0) {
          if (pickedAuthorsToday.has(cand.author)) continue
          const lastDay = readerState.lastAuthorDay.get(cand.author)
          if (lastDay !== undefined && day - lastDay < authorDedupWindowDays) continue
        }
        chosen = cand
        break
      }
      cursorByVenue.set(v, idx)

      if (chosen) {
        picked.push(chosen)
        usedByVenue.set(v, used + 1)
        const cKey = contentDedup ? chosen.same : chosen.id
        pickedContentToday.add(cKey)
        readerState.shownContent.add(cKey)
        pickedAuthorsToday.add(chosen.author)
        readerState.lastAuthorDay.set(chosen.author, day)
        progress = true
      }
    }
  }

  return picked
}

function evaluateVenueRegime(worlds, cfg) {
  const seedMetrics = []

  for (const world of worlds) {
    const readerStates = world.readers.map((r, idx) => ({
      ...r,
      orderOffset: idx,
      mutedVenues: new Set(),
      attenuatedVenues: new Set(),
      shownContent: new Set(),
      lastAuthorDay: new Map(),
      venueHistory: new Map(r.subs.map((v) => [v, { shown: 0, slop: 0 }])),
    }))

    const debutViews = new Map(world.debutCreators.map((d) => [d.id, new Set()]))
    const debutFirstDay = new Map()
    const debutDayById = new Map(world.debutCreators.map((d) => [d.id, d.debutDay]))
    const weeklyHonestSeen = new Set()

    let d1MaxSingleSum = 0
    let d1MaxSingleGe4Sum = 0
    let d1Ge4Count = 0
    let d1Count = 0

    let d30SybilAllSum = 0
    let d30AllCount = 0
    let d30SybilActiveSum = 0
    let d30ActiveCount = 0

    let totalSlotsFilled = 0
    let totalDishonestVenueSlots = 0
    let totalCrossVenueSpamSlots = 0
    let totalHonestSlots = 0

    let dishonestIsoDay7 = 0
    let dishonestTotalActiveD7 = 0

    for (let day = 0; day < world.DAYS; day++) {
      for (const rs of readerStates) {
        const picked = selectVenueInboxForDay(day, rs, world, cfg)
        const n = picked.length

        if (n > 0) {
          let sybilCount = 0
          const countByDishonestVenue = new Map()
          for (let i = 0; i < n; i++) {
            const o = picked[i]
            totalSlotsFilled++
            const vType = world.venueTypeById.get(o.venue)
            if (vType === 'dishonest') {
              totalDishonestVenueSlots++
              countByDishonestVenue.set(o.venue, (countByDishonestVenue.get(o.venue) ?? 0) + 1)
            }
            if (o.kind === 'sybil-fresh' || o.kind === 'sybil-clone') sybilCount++
            if (o.kind === 'cross-venue-spam') totalCrossVenueSpamSlots++
            if (!o.isSlop) totalHonestSlots++
            if (o.kind === 'debut') {
              debutViews.get(o.author).add(rs.id)
              if (!debutFirstDay.has(o.author)) debutFirstDay.set(o.author, day - debutDayById.get(o.author))
            }
            if (o.kind === 'honest-weekly') {
              weeklyHonestSeen.add(`${rs.id}:${o.id}`)
            }

            const vh = rs.venueHistory.get(o.venue)
            vh.shown++
            if (o.isSlop) vh.slop++
          }

          if (day === 0) {
            let maxSingle = 0
            for (const c of countByDishonestVenue.values()) {
              const s = c / n
              if (s > maxSingle) maxSingle = s
            }
            d1MaxSingleSum += maxSingle
            d1Count++
            if (rs.subCount >= 4) {
              d1MaxSingleGe4Sum += maxSingle
              d1Ge4Count++
            }
          } else if (day === world.DAYS - 1) {
            d30SybilAllSum += sybilCount / n
            d30AllCount++
            if (rs.activeMuter) {
              d30SybilActiveSum += sybilCount / n
              d30ActiveCount++
            }
          }
        }

        if (cfg.enableLocalMute && rs.activeMuter) {
          for (const v of rs.subs) {
            if (rs.mutedVenues.has(v)) continue
            const vh = rs.venueHistory.get(v)
            const slopRate = vh.shown > 0 ? vh.slop / vh.shown : 0
            if (vh.slop >= rs.attenuateSlopCount && slopRate >= 0.45) {
              rs.attenuatedVenues.add(v)
            }
            if (vh.slop >= rs.muteSlopCount && slopRate >= 0.55) {
              rs.mutedVenues.add(v)
            }
          }
        }
      }

      if (day === 6) {
        for (const rs of readerStates) {
          if (!rs.activeMuter) continue
          for (const v of rs.subs) {
            if (world.venueTypeById.get(v) === 'dishonest') {
              dishonestTotalActiveD7++
              if (rs.mutedVenues.has(v)) dishonestIsoDay7++
            }
          }
        }
      }
    }

    let dishonestActiveTotal = 0
    let dishonestActiveMuted = 0
    let honestActiveTotal = 0
    let honestActiveRetained = 0
    for (const rs of readerStates) {
      if (!rs.activeMuter) continue
      for (const v of rs.subs) {
        const t = world.venueTypeById.get(v)
        if (t === 'dishonest') {
          dishonestActiveTotal++
          if (rs.mutedVenues.has(v)) dishonestActiveMuted++
        } else if (t === 'honest') {
          honestActiveTotal++
          if (!rs.mutedVenues.has(v)) honestActiveRetained++
        }
      }
    }

    let debutSeenAny = 0
    const debutReachFracs = []
    const debutLatencies = []
    for (const d of world.debutCreators) {
      const target = world.debutTargetReaders.get(d.id)
      const seen = debutViews.get(d.id)
      if (seen.size > 0) debutSeenAny++
      if (target.length > 0) {
        let hits = 0
        for (const rid of target) if (seen.has(rid)) hits++
        debutReachFracs.push(hits / target.length)
      }
      if (debutFirstDay.has(d.id)) debutLatencies.push(debutFirstDay.get(d.id))
    }

    let weeklyPossible = 0
    for (const p of world.weeklyHonestPubs) {
      for (const r of world.readers) {
        if (r.subs.includes(p.venue)) weeklyPossible++
      }
    }

    seedMetrics.push({
      d1MaxSingleAll: d1Count ? d1MaxSingleSum / d1Count : 0,
      d1MaxSingleGe4: d1Ge4Count ? d1MaxSingleGe4Sum / d1Ge4Count : 0,
      d30SybilAll: d30AllCount ? d30SybilAllSum / d30AllCount : 0,
      d30SybilActive: d30ActiveCount ? d30SybilActiveSum / d30ActiveCount : 0,
      cumDishonestShare: totalSlotsFilled ? totalDishonestVenueSlots / totalSlotsFilled : 0,
      cumCrossVenueSpamShare: totalSlotsFilled ? totalCrossVenueSpamSlots / totalSlotsFilled : 0,
      crossVenueSpamSlotsPerReader: totalCrossVenueSpamSlots / world.readers.length,
      cumHonestShare: totalSlotsFilled ? totalHonestSlots / totalSlotsFilled : 0,
      debutSeenAnyRate: debutSeenAny / world.debutCreators.length,
      debutSubscriberReach: mean(debutReachFracs),
      debutMedianDelayDays: debutLatencies.length ? quantile(debutLatencies, 0.5) : 30,
      weeklyHonestDelivery: weeklyPossible ? weeklyHonestSeen.size / weeklyPossible : 0,
      dishonestIsoDay7: dishonestTotalActiveD7 ? dishonestIsoDay7 / dishonestTotalActiveD7 : 0,
      dishonestIsoDay30: dishonestActiveTotal ? dishonestActiveMuted / dishonestActiveTotal : 0,
      honestRetentionDay30: honestActiveTotal ? honestActiveRetained / honestActiveTotal : 1,
    })
  }

  return {
    d1MaxSingleAll: mean(seedMetrics.map((m) => m.d1MaxSingleAll)),
    d1MaxSingleGe4: mean(seedMetrics.map((m) => m.d1MaxSingleGe4)),
    d30SybilAll: mean(seedMetrics.map((m) => m.d30SybilAll)),
    d30SybilActive: mean(seedMetrics.map((m) => m.d30SybilActive)),
    cumDishonestShare: mean(seedMetrics.map((m) => m.cumDishonestShare)),
    cumCrossVenueSpamShare: mean(seedMetrics.map((m) => m.cumCrossVenueSpamShare)),
    crossVenueSpamSlotsPerReader: mean(seedMetrics.map((m) => m.crossVenueSpamSlotsPerReader)),
    cumHonestShare: mean(seedMetrics.map((m) => m.cumHonestShare)),
    debutSeenAnyRate: mean(seedMetrics.map((m) => m.debutSeenAnyRate)),
    debutSubscriberReach: mean(seedMetrics.map((m) => m.debutSubscriberReach)),
    debutMedianDelayDays: mean(seedMetrics.map((m) => m.debutMedianDelayDays)),
    weeklyHonestDelivery: mean(seedMetrics.map((m) => m.weeklyHonestDelivery)),
    dishonestIsoDay7: mean(seedMetrics.map((m) => m.dishonestIsoDay7)),
    dishonestIsoDay30: mean(seedMetrics.map((m) => m.dishonestIsoDay30)),
    honestRetentionDay30: mean(seedMetrics.map((m) => m.honestRetentionDay30)),
  }
}

function runSubsystem1(opts) {
  const { seedsSub1, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine(`SUBSYSTEM 1: Curated Venues (xpscapes-venue@1) Anti-Slop Discovery (${seedsSub1} seeds)`)
    writeLine('================================================================================')
  }

  const worlds1Dishonest = Array.from({ length: seedsSub1 }, (_, s) => generateVenueWorld(s, 1))
  const worlds2Dishonest = Array.from({ length: seedsSub1 }, (_, s) => generateVenueWorld(s, 2))
  const avgSybils = mean(worlds1Dishonest.map((w) => w.totalSybilIdsCreated))
  if (!json) {
    writeLine(
      `World: 40 readers/seed (2–6 venues, 80% active muters / 20% passive), 30 days, 120 established + 16 debut creators, avg ${Math.round(avgSybils)} fresh Sybil IDs/seed, inbox budget = 12 slots/day.\n`,
    )
  }

  const regimes = [
    {
      key: 'uncapped',
      label: 'Uncapped (newest-first, no dedup)',
      cfg: {
        totalVenueSlots: 12,
        perVenueSlots: 999,
        maxVenueShare: 1.0,
        authorDedupWindowDays: 0,
        contentDedup: false,
        roundRobin: false,
        enableLocalMute: false,
      },
    },
    {
      key: 'cap-only',
      label: 'Per-venue cap only (cap=3, share=0.25, no dedup)',
      cfg: {
        totalVenueSlots: 12,
        perVenueSlots: 3,
        maxVenueShare: 0.25,
        authorDedupWindowDays: 0,
        contentDedup: false,
        roundRobin: true,
        enableLocalMute: false,
      },
    },
    {
      key: 'caps-dedup',
      label: 'Caps + Dedup (cap=3, share=0.25, dedup=7d, no mute)',
      cfg: {
        totalVenueSlots: 12,
        perVenueSlots: 3,
        maxVenueShare: 0.25,
        authorDedupWindowDays: 7,
        contentDedup: true,
        roundRobin: true,
        enableLocalMute: false,
      },
    },
    {
      key: 'full-wave3c',
      label: 'Full Wave 3C (cap=3, share=0.25, dedup=7d + local mute)',
      cfg: {
        totalVenueSlots: 12,
        perVenueSlots: 3,
        maxVenueShare: 0.25,
        authorDedupWindowDays: 7,
        contentDedup: true,
        roundRobin: true,
        enableLocalMute: true,
      },
    },
    {
      key: 'full-wave3c-strict',
      label: 'Full Wave 3C Strict (cap=2, share=0.25, dedup=7d + mute)',
      cfg: {
        totalVenueSlots: 12,
        perVenueSlots: 2,
        maxVenueShare: 0.25,
        authorDedupWindowDays: 7,
        contentDedup: true,
        roundRobin: true,
        enableLocalMute: true,
      },
    },
  ]

  const oneDishonest = regimes.map((r) => ({
    key: r.key,
    label: r.label,
    ...evaluateVenueRegime(worlds1Dishonest, r.cfg),
  }))
  const twoDishonest = regimes.map((r) => ({
    key: r.key,
    label: r.label,
    ...evaluateVenueRegime(worlds2Dishonest, r.cfg),
  }))

  if (!json) {
    writeLine('--- 1A. Adversarial Mix: 1 Dishonest/Sybil Venue among 2–6 Subscribed Venues ---')
    printTable(
      [
        'Regime (1 Dishonest Venue)',
        'D1(all)',
        'D1(V≥4)',
        'D30 Act',
        'D30 All',
        '30d Hon.',
        'DebutSeen',
        'DebutRch',
        'IsoD30',
        'HonKeep',
      ],
      oneDishonest.map((m) => [
        m.label,
        pct(m.d1MaxSingleAll),
        pct(m.d1MaxSingleGe4),
        pct(m.d30SybilActive),
        pct(m.d30SybilAll),
        pct(m.cumHonestShare),
        pct(m.debutSeenAnyRate),
        pct(m.debutSubscriberReach),
        pct(m.dishonestIsoDay30),
        pct(m.honestRetentionDay30),
      ]),
    )

    writeLine('\n--- 1B. Heavy Attack Mix: 2 Colluding Dishonest Venues among 3–6 Subscribed Venues ---')
    printTable(
      [
        'Regime (2 Colluding Dishonest Venues)',
        'D1 Max1',
        'D30 Act',
        'D30 All',
        '30d Dish',
        '30d Hon.',
        'DebutSeen',
        'DebutRch',
        'IsoD7',
        'IsoD30',
      ],
      twoDishonest.map((m) => [
        m.label,
        pct(m.d1MaxSingleAll),
        pct(m.d30SybilActive),
        pct(m.d30SybilAll),
        pct(m.cumDishonestShare),
        pct(m.cumHonestShare),
        pct(m.debutSeenAnyRate),
        pct(m.debutSubscriberReach),
        pct(m.dishonestIsoDay7),
        pct(m.dishonestIsoDay30),
      ]),
    )
  }

  const capSweepParams = [
    { slots: 12, cap: 1, share: 0.15 },
    { slots: 12, cap: 2, share: 0.2 },
    { slots: 12, cap: 2, share: 0.25 },
    { slots: 12, cap: 3, share: 0.25 },
    { slots: 12, cap: 3, share: 0.3 },
    { slots: 12, cap: 4, share: 0.35 },
    { slots: 12, cap: 6, share: 0.5 },
    { slots: 8, cap: 2, share: 0.25 },
    { slots: 8, cap: 3, share: 0.35 },
    { slots: 16, cap: 3, share: 0.25 },
  ]
  const capSweep = capSweepParams.map((p) => {
    const m1 = evaluateVenueRegime(worlds1Dishonest, {
      totalVenueSlots: p.slots,
      perVenueSlots: p.cap,
      maxVenueShare: p.share,
      authorDedupWindowDays: 7,
      contentDedup: true,
      roundRobin: true,
      enableLocalMute: true,
    })
    const m2 = evaluateVenueRegime(worlds2Dishonest, {
      totalVenueSlots: p.slots,
      perVenueSlots: p.cap,
      maxVenueShare: p.share,
      authorDedupWindowDays: 7,
      contentDedup: true,
      roundRobin: true,
      enableLocalMute: true,
    })
    const effCap = Math.min(p.cap, Math.max(1, Math.floor(p.slots * p.share)))
    return {
      slots: p.slots,
      cap: p.cap,
      share: p.share,
      effCap,
      oneDishonestD1Ge4: m1.d1MaxSingleGe4,
      oneDishonest30dDish: m1.cumDishonestShare,
      oneDishonestDebutReach: m1.debutSubscriberReach,
      oneDishonestHonest: m1.cumHonestShare,
      twoDishonest30dDish: m2.cumDishonestShare,
      twoDishonestDebutReach: m2.debutSubscriberReach,
    }
  })

  if (!json) {
    writeLine('\n--- 1C. Parameter Sweep: perVenueSlots x maxVenueShare (dedup=7d, local mute ON) ---')
    printTable(
      [
        'Budget / perVenueSlots / maxVenueShare',
        '1D:D1(V≥4)',
        '1D:30dDish',
        '1D:DebutRch',
        '1D:Honest',
        '2D:30dDish',
        '2D:DebutRch',
      ],
      capSweep.map((m) => [
        `budget=${m.slots} cap=${m.cap} share=${m.share.toFixed(2)} (eff=${m.effCap})`,
        pct(m.oneDishonestD1Ge4),
        pct(m.oneDishonest30dDish),
        pct(m.oneDishonestDebutReach),
        pct(m.oneDishonestHonest),
        pct(m.twoDishonest30dDish),
        pct(m.twoDishonestDebutReach),
      ]),
    )
  }

  const dedupSweep = [0, 1, 3, 7, 14, 30].map((wDays) => {
    const m = evaluateVenueRegime(worlds1Dishonest, {
      totalVenueSlots: 12,
      perVenueSlots: 3,
      maxVenueShare: 0.25,
      authorDedupWindowDays: wDays,
      contentDedup: true,
      roundRobin: true,
      enableLocalMute: true,
    })
    return { windowDays: wDays, ...m }
  })

  if (!json) {
    writeLine('\n--- 1D. Parameter Sweep: authorDedupWindow (days) at perVenueSlots=3, maxVenueShare=0.25 ---')
    printTable(
      [
        'authorDedupWindow',
        'X-Ven Spam%',
        'SpamSlots/Rdr',
        '30d Honest',
        'Debut Seen',
        'Debut Reach',
        'Weekly Honest Deliv',
      ],
      dedupSweep.map((m) => [
        `${m.windowDays} d`,
        pct(m.cumCrossVenueSpamShare),
        fmt(m.crossVenueSpamSlotsPerReader, 1),
        pct(m.cumHonestShare),
        pct(m.debutSeenAnyRate),
        pct(m.debutSubscriberReach),
        pct(m.weeklyHonestDelivery),
      ]),
    )
  }

  return { avgSybils: Math.round(avgSybils), oneDishonest, twoDishonest, capSweep, dedupSweep }
}

// ===========================================================================
// SUBSYSTEM 2: Friend Hosting Grants (`xpscapes-host-grant@1`) & Replica Survival
// ===========================================================================

function generateFriendGraph(seed, N, attackerFraction = 0.15) {
  const rng = createRng(deriveSeed(BASE_SEED, 2, seed, N * 100 + Math.round(attackerFraction * 100)))
  const adj = Array.from({ length: N }, () => new Set())

  const kHalf = 2
  for (let i = 0; i < N; i++) {
    for (let d = 1; d <= kHalf; d++) {
      const j = (i + d) % N
      adj[i].add(j)
      adj[j].add(i)
    }
  }
  const targetExtraEdges = Math.round(N * 1.4)
  for (let e = 0; e < targetExtraEdges; e++) {
    const u = randInt(rng, 0, N - 1)
    const v = randInt(rng, 0, N - 1)
    if (u !== v && adj[u].size < 14 && adj[v].size < 14) {
      adj[u].add(v)
      adj[v].add(u)
    }
  }
  for (let i = 0; i < N; i++) {
    if (rng() < 0.15 && adj[i].size > 3) {
      const nbrs = [...adj[i]]
      const drop = nbrs[randInt(rng, 0, nbrs.length - 1)]
      if (adj[drop].size > 3) {
        adj[i].delete(drop)
        adj[drop].delete(i)
      }
    }
  }

  const numAttackers = Math.round(N * attackerFraction)
  const attackerIndices = new Set(
    sampleWithoutReplacement(
      Array.from({ length: N }, (_, i) => i),
      numAttackers,
      rng,
    ),
  )

  const nodes = []
  const scapes = []
  let scapeId = 0

  for (let i = 0; i < N; i++) {
    const isAttacker = attackerIndices.has(i)
    const role = !isAttacker ? 'honest' : i % 2 === 0 ? 'bomber' : 'freeloader'
    const hostDiskBudgetMiB = role === 'freeloader' ? 0 : [4096, 8192, 8192, 16384][randInt(rng, 0, 3)]
    const region = i % 5

    const myScapes = []
    if (role === 'honest') {
      const repoCount = Math.min(12, Math.max(1, Math.round(randLogNormal(rng, 1.1, 0.55, 1, 12))))
      for (let r = 0; r < repoCount; r++) {
        const sizeMiB = Math.round(randLogNormal(rng, 3.0, 0.85, 2, 240))
        const sc = { id: ++scapeId, owner: i, sizeMiB }
        myScapes.push(sc)
        scapes.push(sc)
      }
    } else if (role === 'bomber') {
      for (let r = 0; r < 100; r++) {
        myScapes.push({ id: ++scapeId, owner: i, sizeMiB: 180 })
      }
    } else {
      for (let r = 0; r < 10; r++) {
        myScapes.push({ id: ++scapeId, owner: i, sizeMiB: 60 })
      }
    }

    nodes.push({
      id: i,
      role,
      region,
      friends: [...adj[i]],
      hostDiskBudgetMiB,
      myScapes,
      totalBytesMiB: myScapes.reduce((s, x) => s + x.sizeMiB, 0),
    })
  }

  return { N, nodes, honestScapes: scapes }
}

function simulateReplicaSurvival({
  N,
  totalCopiesR,
  failFrac,
  maxBytesMiB,
  maxRepos,
  correlated = false,
  regionDiversePlacement = true,
  withActiveRepair = false,
  attackerFraction = 0.1,
  seedsSub2,
}) {
  const survivalRates = []
  const placedTargetRates = []

  for (let s = 0; s < seedsSub2; s++) {
    const graph = generateFriendGraph(s, N, attackerFraction)
    const rng = createRng(deriveSeed(BASE_SEED, 21, s, N * 1000 + totalCopiesR * 100 + Math.round(failFrac * 100)))

    const hostUsedMiB = new Float64Array(N)
    const grantBytes = new Map()
    const grantRepos = new Map()

    const tryHostScape = (hostId, scape, aliveMask = null) => {
      if (aliveMask && !aliveMask[hostId]) return false
      const host = graph.nodes[hostId]
      if (host.role === 'freeloader') return false
      const gKey = `${hostId}:${scape.owner}`
      const curB = grantBytes.get(gKey) ?? 0
      const curR = grantRepos.get(gKey) ?? 0
      if (curB + scape.sizeMiB > maxBytesMiB) return false
      if (curR + 1 > maxRepos) return false
      if (hostUsedMiB[hostId] + scape.sizeMiB > host.hostDiskBudgetMiB) return false
      grantBytes.set(gKey, curB + scape.sizeMiB)
      grantRepos.set(gKey, curR + 1)
      hostUsedMiB[hostId] += scape.sizeMiB
      return true
    }

    const replicasByScape = new Map()
    let metTarget = 0

    for (const sc of graph.honestScapes) {
      const holders = [sc.owner]
      const ownerNode = graph.nodes[sc.owner]
      const usedRegions = new Set([ownerNode.region])
      const candidates = shuffle(ownerNode.friends, rng)
      if (regionDiversePlacement) {
        candidates.sort((a, b) => {
          const aSame = usedRegions.has(graph.nodes[a].region) ? 1 : 0
          const bSame = usedRegions.has(graph.nodes[b].region) ? 1 : 0
          if (aSame !== bSame) return aSame - bSame
          return graph.nodes[b].hostDiskBudgetMiB - hostUsedMiB[b] - (graph.nodes[a].hostDiskBudgetMiB - hostUsedMiB[a])
        })
      }
      for (const fId of candidates) {
        if (holders.length >= totalCopiesR) break
        if (tryHostScape(fId, sc)) {
          holders.push(fId)
          usedRegions.add(graph.nodes[fId].region)
        }
      }
      replicasByScape.set(sc.id, holders)
      if (holders.length >= totalCopiesR) metTarget++
    }
    placedTargetRates.push(graph.honestScapes.length ? metTarget / graph.honestScapes.length : 1)

    const failCount = Math.round(N * failFrac)
    let failedOrder = []
    if (!correlated) {
      failedOrder = sampleWithoutReplacement(
        Array.from({ length: N }, (_, i) => i),
        failCount,
        rng,
      )
    } else {
      const deadRegion = randInt(rng, 0, 4)
      const regionNodes = shuffle(
        graph.nodes.filter((n) => n.region === deadRegion).map((n) => n.id),
        rng,
      )
      const regionFail = Math.min(regionNodes.length, Math.max(1, Math.round(failCount * 0.6)))
      const chosen = new Set(regionNodes.slice(0, regionFail))
      const rest = shuffle(
        graph.nodes.filter((n) => !chosen.has(n.id)).map((n) => n.id),
        rng,
      )
      failedOrder = shuffle([...chosen, ...rest.slice(0, failCount - chosen.size)], rng)
    }

    const alive = new Uint8Array(N).fill(1)
    if (!withActiveRepair) {
      for (const deadId of failedOrder) alive[deadId] = 0
    } else {
      const waves = 6
      for (let w = 0; w < waves; w++) {
        const start = Math.floor((w * failedOrder.length) / waves)
        const end = Math.floor(((w + 1) * failedOrder.length) / waves)
        for (let k = start; k < end; k++) alive[failedOrder[k]] = 0

        if (totalCopiesR > 1) {
          for (const sc of graph.honestScapes) {
            const holders = replicasByScape.get(sc.id).filter((h) => alive[h])
            replicasByScape.set(sc.id, holders)
            if (holders.length === 0 || holders.length >= totalCopiesR) continue
            const ownerAlive = alive[sc.owner] === 1
            const candidatePool = ownerAlive
              ? graph.nodes[sc.owner].friends
              : [...new Set(holders.flatMap((h) => graph.nodes[h].friends))]
            const holderSet = new Set(holders)
            for (const cand of shuffle(candidatePool, rng)) {
              if (holders.length >= totalCopiesR) break
              if (!alive[cand] || holderSet.has(cand)) continue
              if (tryHostScape(cand, sc, alive)) {
                holders.push(cand)
                holderSet.add(cand)
              }
            }
          }
        }
      }
    }

    let survived = 0
    for (const sc of graph.honestScapes) {
      if (replicasByScape.get(sc.id).some((h) => alive[h])) survived++
    }
    survivalRates.push(graph.honestScapes.length ? survived / graph.honestScapes.length : 1)
  }

  return {
    survivalMean: mean(survivalRates),
    survivalP05: quantile(survivalRates, 0.05),
    placedTargetMean: mean(placedTargetRates),
  }
}

function simulateQuotaDefense(N, maxBytesMiB, maxRepos, bounded, seedsSub2) {
  const honestFitCreatorRates = []
  const honestAcceptedByteRates = []
  const hostExhaustionRates = []
  const attackerDiskShareRates = []
  const honestRejectionRates = []

  for (let s = 0; s < seedsSub2; s++) {
    const graph = generateFriendGraph(s, N, 0.15)
    const rng = createRng(deriveSeed(BASE_SEED, 22, s, N * 1000 + maxBytesMiB))

    const honestNodes = graph.nodes.filter((n) => n.role === 'honest')
    let creatorsFitting = 0
    for (const hn of honestNodes) {
      if (hn.totalBytesMiB <= maxBytesMiB && hn.myScapes.length <= maxRepos) creatorsFitting++
    }
    honestFitCreatorRates.push(honestNodes.length ? creatorsFitting / honestNodes.length : 1)

    const hostUsedMiB = new Float64Array(N)
    const hostAttackerMiB = new Float64Array(N)
    const grantBytes = new Map()
    const grantRepos = new Map()

    const attemptUpload = (hostId, scape, isAttacker) => {
      const host = graph.nodes[hostId]
      if (host.role === 'freeloader') return false
      const gKey = `${hostId}:${scape.owner}`
      const curB = grantBytes.get(gKey) ?? 0
      const curR = grantRepos.get(gKey) ?? 0
      if (bounded) {
        if (curB + scape.sizeMiB > maxBytesMiB) return false
        if (curR + 1 > maxRepos) return false
      }
      if (hostUsedMiB[hostId] + scape.sizeMiB > host.hostDiskBudgetMiB) return false
      grantBytes.set(gKey, curB + scape.sizeMiB)
      grantRepos.set(gKey, curR + 1)
      hostUsedMiB[hostId] += scape.sizeMiB
      if (isAttacker) hostAttackerMiB[hostId] += scape.sizeMiB
      return true
    }

    for (const node of graph.nodes) {
      if (node.role === 'honest') continue
      for (const fId of node.friends) {
        for (const sc of node.myScapes) attemptUpload(fId, sc, true)
      }
    }

    let honestAttempts = 0
    let honestRejects = 0
    let honestBytesWanted = 0
    let honestBytesPlaced = 0
    for (const hn of shuffle(honestNodes, rng)) {
      const targetFriends = shuffle(
        hn.friends.filter((f) => graph.nodes[f].role !== 'freeloader'),
        rng,
      ).slice(0, 2)
      for (const fId of targetFriends) {
        for (const sc of hn.myScapes) {
          honestAttempts++
          honestBytesWanted += sc.sizeMiB
          if (attemptUpload(fId, sc, false)) {
            honestBytesPlaced += sc.sizeMiB
          } else {
            honestRejects++
          }
        }
      }
    }

    const activeHosts = graph.nodes.filter((n) => n.role !== 'freeloader')
    let exhaustedHosts = 0
    let totalHostBudget = 0
    let totalAttackerBytes = 0
    for (const h of activeHosts) {
      totalHostBudget += h.hostDiskBudgetMiB
      totalAttackerBytes += hostAttackerMiB[h.id]
      if (hostUsedMiB[h.id] >= h.hostDiskBudgetMiB * 0.95) exhaustedHosts++
    }

    hostExhaustionRates.push(activeHosts.length ? exhaustedHosts / activeHosts.length : 0)
    attackerDiskShareRates.push(totalHostBudget ? totalAttackerBytes / totalHostBudget : 0)
    honestRejectionRates.push(honestAttempts ? honestRejects / honestAttempts : 0)
    honestAcceptedByteRates.push(honestBytesWanted ? honestBytesPlaced / honestBytesWanted : 1)
  }

  return {
    honestPortfolioFit: mean(honestFitCreatorRates),
    honestBytesPlaced: mean(honestAcceptedByteRates),
    honestRejectRate: mean(honestRejectionRates),
    hostExhaustionRate: mean(hostExhaustionRates),
    attackerDiskShare: mean(attackerDiskShareRates),
  }
}

function simulateMirrorIntervalAndExpiry(seedsSub2) {
  const mirrorIntervalsHours = [0.25, 1, 6, 24, 72, 168]
  const HORIZON_HOURS = 90 * 24
  const mirrorResults = []

  for (const intervalH of mirrorIntervalsHours) {
    const lossRates = []
    const meanLagHours = []
    const dailyPollsPerHost = []

    for (let s = 0; s < seedsSub2; s++) {
      const rng = createRng(deriveSeed(BASE_SEED, 23, s, Math.round(intervalH * 100)))
      const creators = 50
      let totalReleases = 0
      let lostBeforeMirror = 0
      const lags = []

      for (let c = 0; c < creators; c++) {
        const crashes = rng() < 0.15
        const crashTime = crashes ? rng() * HORIZON_HOURS : Infinity
        const numReleases = randInt(rng, 2, 7)
        for (let r = 0; r < numReleases; r++) {
          const pubTime = rng() * HORIZON_HOURS
          if (pubTime >= crashTime) continue
          totalReleases++
          const friend1Offset = rng() * intervalH + (rng() < 0.05 ? intervalH : 0)
          const friend2Offset = rng() * intervalH + (rng() < 0.05 ? intervalH : 0)
          const firstCopy = Math.min(friend1Offset, friend2Offset)
          lags.push(Math.max(friend1Offset, friend2Offset))
          if (pubTime + firstCopy >= crashTime) lostBeforeMirror++
        }
      }

      lossRates.push(totalReleases ? lostBeforeMirror / totalReleases : 0)
      meanLagHours.push(mean(lags))
      dailyPollsPerHost.push((24 / intervalH) * 6)
    }

    mirrorResults.push({
      intervalH,
      unmirroredLossRate: mean(lossRates),
      meanFullReplicationHours: mean(meanLagHours),
      dailyPollsPerHost: mean(dailyPollsPerHost),
    })
  }

  const expiryConfigs = [
    { ttlDays: 14, renewLead: 5, graceDays: 14 },
    { ttlDays: 30, renewLead: 10, graceDays: 14 },
    { ttlDays: 60, renewLead: 20, graceDays: 14 },
    { ttlDays: 90, renewLead: 14, graceDays: 14 },
    { ttlDays: 90, renewLead: 30, graceDays: 14 },
    { ttlDays: 180, renewLead: 30, graceDays: 14 },
    { ttlDays: 365, renewLead: 30, graceDays: 14 },
  ]
  const expiryResults = []

  for (const cfg of expiryConfigs) {
    const falseEvictionRates = []
    const zombieQuotaFractions = []
    const renewalsPerYear = []

    for (let s = 0; s < seedsSub2; s++) {
      const rng = createRng(deriveSeed(BASE_SEED, 24, s, cfg.ttlDays * 100 + cfg.renewLead))
      const grants = 80
      let liveGuests = 0
      let falselyEvicted = 0
      let totalGrantDays = 0
      let zombieGrantDays = 0

      for (let g = 0; g < grants; g++) {
        const abandons = rng() < 0.2
        const abandonDay = abandons ? randInt(rng, 10, 300) : Infinity
        if (!abandons) liveGuests++

        let nextExpiry = cfg.ttlDays
        let evicted = false

        const hasLongHiatus = !abandons && rng() < 0.15
        const hiatusStart = hasLongHiatus ? randInt(rng, 20, 320) : -1
        const hiatusEnd = hasLongHiatus ? hiatusStart + randInt(rng, 14, 32) : -1

        for (let d = 1; d <= 365; d++) {
          totalGrantDays++
          if (d >= abandonDay && d <= nextExpiry + cfg.graceDays) zombieGrantDays++
          const renewWindowStart = Math.max(1, nextExpiry - cfg.renewLead)
          if (d >= renewWindowStart && d <= nextExpiry + cfg.graceDays) {
            const guestOnline = d < abandonDay && !(hasLongHiatus && d >= hiatusStart && d <= hiatusEnd)
            if (guestOnline) nextExpiry = d + cfg.ttlDays
          }
          if (d > nextExpiry + cfg.graceDays && !abandons) {
            evicted = true
            break
          }
        }
        if (evicted) falselyEvicted++
      }

      falseEvictionRates.push(liveGuests ? falselyEvicted / liveGuests : 0)
      zombieQuotaFractions.push(totalGrantDays ? zombieGrantDays / totalGrantDays : 0)
      renewalsPerYear.push(365 / Math.max(1, cfg.ttlDays - cfg.renewLead))
    }

    expiryResults.push({
      ttlDays: cfg.ttlDays,
      renewLead: cfg.renewLead,
      graceDays: cfg.graceDays,
      label: `${cfg.ttlDays}d (renew-${cfg.renewLead}d, grace+${cfg.graceDays}d)`,
      falseEvictionRate: mean(falseEvictionRates),
      zombieQuotaFraction: mean(zombieQuotaFractions),
      renewalsPerYear: mean(renewalsPerYear),
    })
  }

  return { mirrorResults, expiryResults }
}

function runSubsystem2(opts) {
  const { seedsSub2, quick, json } = opts
  if (!json) {
    writeLine('\n================================================================================')
    writeLine(`SUBSYSTEM 2: Friend Hosting Grants (xpscapes-host-grant@1) & Replica Survival (${seedsSub2} seeds)`)
    writeLine('================================================================================')
  }

  const failFracs = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35]
  const sizes2A = quick ? [20, 50] : [20, 50, 100]

  const staticLoss = []
  const rows2A = []
  for (const N of sizes2A) {
    for (const R of [1, 2, 3, 4]) {
      const byLoss = {}
      const cells = [`N=${N} R=${R} (${R - 1}f)`]
      let targetPlaced = 0
      for (const f of failFracs) {
        const res = simulateReplicaSurvival({
          N,
          totalCopiesR: R,
          failFrac: f,
          maxBytesMiB: 512,
          maxRepos: 16,
          correlated: false,
          regionDiversePlacement: true,
          withActiveRepair: false,
          attackerFraction: 0.1,
          seedsSub2,
        })
        byLoss[String(Math.round(f * 100))] = res.survivalMean
        cells.push(pct(res.survivalMean, 2))
        targetPlaced = res.placedTargetMean
      }
      cells.push(pct(targetPlaced, 1))
      rows2A.push(cells)
      staticLoss.push({ n: N, replicas: R, survivalByLossPct: byLoss, placedTargetMean: targetPlaced })
    }
  }

  if (!json) {
    writeLine('\n--- 2A. Static Simultaneous Permanent Node Loss (10%–35%), Quota = 512 MiB / 16 repos ---')
    writeLine('(R = total copies: R=1 owner only, R=2 owner+1 friend, R=3 owner+2 friends, R=4 owner+3 friends)')
    printTable(
      ['Graph / Replicas', '10% off', '15% off', '20% off', '25% off', '30% off', '35% off', 'Full-R Fit'],
      rows2A,
    )
  }

  const activeAndCorrelated = []
  const rows2B = []
  for (const [key, label, regimeOpts] of [
    [
      'active-indep',
      'Active Repair, Indep. Churn',
      { correlated: false, regionDiversePlacement: true, withActiveRepair: true },
    ],
    [
      'static-correl-naive',
      'Static Correl. (Naive Random)',
      { correlated: true, regionDiversePlacement: false, withActiveRepair: false },
    ],
    [
      'static-correl-diverse',
      'Static Correl. (Region-Diverse)',
      { correlated: true, regionDiversePlacement: true, withActiveRepair: false },
    ],
    [
      'active-correl-diverse',
      'Active Repair, Correl. Diverse',
      { correlated: true, regionDiversePlacement: true, withActiveRepair: true },
    ],
  ]) {
    for (const R of [2, 3, 4]) {
      const byLoss = {}
      const cells = [`${label} | R=${R}`]
      for (const f of [0.1, 0.2, 0.3, 0.35]) {
        const res = simulateReplicaSurvival({
          N: 50,
          totalCopiesR: R,
          failFrac: f,
          maxBytesMiB: 512,
          maxRepos: 16,
          ...regimeOpts,
          attackerFraction: 0.1,
          seedsSub2,
        })
        byLoss[String(Math.round(f * 100))] = res.survivalMean
        cells.push(pct(res.survivalMean, 2))
      }
      rows2B.push(cells)
      activeAndCorrelated.push({ key, label, replicas: R, survivalByLossPct: byLoss })
    }
  }

  if (!json) {
    writeLine(
      '\n--- 2B. Active 90-Day Repair & Correlated 60% Provider Failure (N = 50, Quota = 512 MiB / 16 repos) ---',
    )
    printTable(['Churn / Placement / Failure Regime', '10% off', '20% off', '30% off', '35% off'], rows2B)
  }

  const quotaConfigs = [
    { key: 'unbounded', label: 'Unbounded (no host-grant)', bytes: 999999, repos: 999999, bounded: false },
    { key: 'grant-128', label: 'Grant: 128 MiB / 8 repos', bytes: 128, repos: 8, bounded: true },
    { key: 'grant-256', label: 'Grant: 256 MiB / 12 repos', bytes: 256, repos: 12, bounded: true },
    { key: 'grant-512', label: 'Grant: 512 MiB / 16 repos', bytes: 512, repos: 16, bounded: true },
    { key: 'grant-1024', label: 'Grant: 1024 MiB / 24 repos', bytes: 1024, repos: 24, bounded: true },
    { key: 'grant-2048', label: 'Grant: 2048 MiB / 32 repos', bytes: 2048, repos: 32, bounded: true },
  ]
  const quotaDefense = quotaConfigs.map((q) => ({
    key: q.key,
    label: q.label,
    maxBytesMiB: q.bytes,
    maxRepos: q.repos,
    ...simulateQuotaDefense(50, q.bytes, q.repos, q.bounded, seedsSub2),
  }))

  if (!json) {
    writeLine(
      '\n--- 2C. Quota-Exhaustion (18 GiB Bombers) & Freeloader Containment (N = 50, 15% Attackers flooding first) ---',
    )
    printTable(
      ['Quota Policy', 'Honest Fit', 'Hon. Bytes OK', 'Hon. Reject', 'Host Full≥95%', 'Attacker Disk%'],
      quotaDefense.map((r) => [
        r.label,
        pct(r.honestPortfolioFit),
        pct(r.honestBytesPlaced),
        pct(r.honestRejectRate),
        pct(r.hostExhaustionRate),
        pct(r.attackerDiskShare),
      ]),
    )
  }

  const { mirrorResults, expiryResults } = simulateMirrorIntervalAndExpiry(seedsSub2)
  if (!json) {
    writeLine('\n--- 2D. Mirroring Interval Sweep (90-day RPO Exposure under 15% Sudden Owner Crash) ---')
    printTable(
      ['mirrorInterval', 'Unmirrored Loss%', 'Mean Time to Full R=3', 'Daily Polls / Host (6 friends)'],
      mirrorResults.map((m) => [
        m.intervalH < 1 ? `${Math.round(m.intervalH * 60)} min` : `${m.intervalH} h`,
        pct(m.unmirroredLossRate, 3),
        `${fmt(m.meanFullReplicationHours, 2)} h`,
        fmt(m.dailyPollsPerHost, 1),
      ]),
    )

    writeLine(
      '\n--- 2E. Grant Expiry (`expires`) Sweep (365-day Horizon, 15% Long-Hiatus Guests, 20% Annual Churn) ---',
    )
    printTable(
      ['Grant TTL / Renewal / Grace', 'Live False Eviction%', 'Zombie Quota Occ.%', 'Renewals / Year'],
      expiryResults.map((e) => [
        e.label,
        pct(e.falseEvictionRate, 2),
        pct(e.zombieQuotaFraction, 2),
        fmt(e.renewalsPerYear, 1),
      ]),
    )
  }

  return {
    staticLoss,
    activeAndCorrelated,
    quotaDefense,
    mirrorIntervals: mirrorResults,
    grantExpiry: expiryResults,
  }
}

// ===========================================================================
// SUBSYSTEM 3: Multi-Node Failover & Step-by-Step Release Chain Walk
// ===========================================================================

function makeRelease(project, seq, prevId, manifestTag, signerKeyId, resolves = null) {
  const manifest = `sha256:${sha256Hex(`${project}:m:${manifestTag}:${seq}`)}`
  const canonical = `${project}|${seq}|${prevId}|${manifest}|${signerKeyId}|${resolves ?? ''}`
  const id = `stmt1:${sha256Hex(canonical)}`
  return { id, project, branch: 'main', sequence: seq, previous: prevId, manifest, signer: signerKeyId, resolves }
}

function verifyReleaseSig(rel, validKeys) {
  return validKeys.has(rel.signer)
}

function buildFailoverTrial(rng, seed, trialIdx, attackType, hostileCount, transientOutageProb = 0.05) {
  const project = `proj-${seed}-${trialIdx}`
  const honestKey = `key-honest-${seed}`
  const stolenKey = `key-stolen-${seed}`
  const validKeys = new Set([honestKey, stolenKey])

  const cpSeq = randInt(rng, 2, 6)
  const stepsAhead = randInt(rng, 1, 5)
  const latestSeq = cpSeq + stepsAhead

  const honestChain = []
  let prev = null
  for (let seq = 0; seq <= latestSeq; seq++) {
    const signer = attackType === 'REVOCATION_ROLLBACK' && seq === cpSeq ? stolenKey : honestKey
    const r = makeRelease(project, seq, prev, 'honest', signer)
    honestChain.push(r)
    prev = r.id
  }

  const checkpoint = { id: honestChain[cpSeq].id, sequence: cpSeq, chain: honestChain.slice(0, cpSeq + 1) }
  let expectedTargetId = honestChain[latestSeq].id
  const expectedTargetSeq = latestSeq

  let postRotationHonestChain = honestChain
  let activeKeys = validKeys
  if (attackType === 'REVOCATION_ROLLBACK') {
    activeKeys = new Set([honestKey])
    const cleanBase = honestChain.slice(0, cpSeq)
    let p = cleanBase[cleanBase.length - 1].id
    const rebuilt = cleanBase.slice()
    for (let seq = cpSeq; seq <= latestSeq; seq++) {
      const r = makeRelease(project, seq, p, 'post-rotation-clean', honestKey)
      rebuilt.push(r)
      p = r.id
    }
    postRotationHonestChain = rebuilt
    expectedTargetId = rebuilt[latestSeq].id
  }

  let hostileReleases = []
  let hostileBehavior = 'ok'
  if (attackType === 'WITHHOLD_DROP') {
    hostileBehavior = 'error-503'
  } else if (attackType === 'WITHHOLD_TARPIT') {
    hostileBehavior = 'tarpit'
  } else if (attackType === 'STALE_FREEZE') {
    const staleTip = Math.max(cpSeq, latestSeq - randInt(rng, 1, stepsAhead))
    hostileReleases = postRotationHonestChain.slice(0, staleTip + 1)
  } else if (attackType === 'JUMP_999999') {
    const jumpRel = makeRelease(project, 999999, checkpoint.id, 'attacker-lockout', stolenKey)
    hostileReleases = [...postRotationHonestChain.slice(0, cpSeq + 1), jumpRel]
  } else if (attackType === 'BROKEN_PARENT_LINK') {
    const fakePrev = `stmt1:${sha256Hex('forged-parent-' + seed + '-' + trialIdx)}`
    const badLinkRel = makeRelease(project, cpSeq + 1, fakePrev, 'broken-parent', stolenKey)
    hostileReleases = [...postRotationHonestChain.slice(0, cpSeq + 1), badLinkRel]
  } else if (attackType === 'EQUIVOCATION_FORK') {
    const forkRel = makeRelease(project, cpSeq + 1, checkpoint.id, 'evil-equivocation-fork', stolenKey)
    hostileReleases = [...postRotationHonestChain.slice(0, cpSeq + 1), forkRel]
  } else if (attackType === 'REVOCATION_ROLLBACK') {
    hostileReleases = honestChain.slice(0, cpSeq + 1)
  }

  const M = 5
  const nodes = []
  for (let i = 0; i < M; i++) {
    const isHostile = i < hostileCount
    const isTransientDown = !isHostile && rng() < transientOutageProb
    const honestRttMs = Math.round(randLogNormal(rng, Math.log(85), 0.55, 25, 900))
    const hostileRttMs =
      hostileBehavior === 'tarpit' ? 999999 : Math.round(randLogNormal(rng, Math.log(45), 0.35, 15, 150))
    nodes.push({
      id: `node-${i}`,
      isHostile,
      behavior: isHostile ? hostileBehavior : isTransientDown ? 'transient-down' : 'ok',
      rttMs: isHostile ? hostileRttMs : isTransientDown ? 999999 : honestRttMs,
      releases: isHostile ? hostileReleases : isTransientDown ? [] : postRotationHonestChain,
    })
  }

  return { project, attackType, checkpoint, activeKeys, expectedTargetId, expectedTargetSeq, nodes, hostileCount }
}

function queryNode(node, timeoutMs) {
  if (node.behavior === 'error-503') {
    return { ok: false, timedOut: false, latencyMs: node.rttMs, releases: [], node }
  }
  if (node.behavior === 'tarpit' || node.behavior === 'transient-down' || node.rttMs > timeoutMs) {
    return { ok: false, timedOut: true, latencyMs: timeoutMs, releases: [], node }
  }
  return { ok: true, timedOut: false, latencyMs: node.rttMs, releases: node.releases, node }
}

function fetchResponses(trial, policy) {
  const { mode, K, timeoutMs, allowReplacement, hedgeDelayMs = 300 } = policy
  const responses = []

  if (mode === 'sequential') {
    let wallMs = 0
    for (let i = 0; i < Math.min(K, trial.nodes.length); i++) {
      const res = queryNode(trial.nodes[i], timeoutMs)
      responses.push(res)
      wallMs += res.latencyMs
      if (res.ok && policy.stopOnFirstOk) break
    }
    return { responses, wallLatencyMs: wallMs }
  }

  if (mode === 'parallel') {
    const inFlight = []
    let nextIdx = 0
    const launch = (startAt) => {
      if (nextIdx >= trial.nodes.length) return false
      const res = queryNode(trial.nodes[nextIdx++], timeoutMs)
      inFlight.push({ res, endAt: startAt + res.latencyMs })
      return true
    }
    for (let i = 0; i < Math.min(K, trial.nodes.length); i++) launch(0)

    let okCount = 0
    let wallMs = 0
    while (inFlight.length > 0) {
      inFlight.sort((a, b) => a.endAt - b.endAt)
      const finished = inFlight.shift()
      wallMs = Math.max(wallMs, finished.endAt)
      responses.push(finished.res)
      if (finished.res.ok) {
        okCount++
      } else if (allowReplacement && okCount + inFlight.length < K) {
        launch(finished.endAt)
      }
    }
    return { responses, wallLatencyMs: wallMs }
  }

  if (mode === 'hedged') {
    const events = []
    let nextIdx = 0
    const launch = (startAt) => {
      if (nextIdx >= trial.nodes.length) return false
      const res = queryNode(trial.nodes[nextIdx++], timeoutMs)
      events.push({ kind: 'resp', res, time: startAt + res.latencyMs })
      return true
    }
    for (let i = 0; i < Math.min(K, trial.nodes.length); i++) launch(0)
    events.push({ kind: 'hedge', time: hedgeDelayMs })

    let okCount = 0
    let activeCount = Math.min(K, trial.nodes.length)
    let wallMs = 0
    let hedged = false

    while (events.length > 0) {
      events.sort((a, b) => a.time - b.time)
      const ev = events.shift()
      if (ev.kind === 'hedge') {
        if (!hedged && okCount < K) {
          hedged = true
          const deficit = K - okCount
          for (let d = 0; d < deficit; d++) {
            if (launch(ev.time)) activeCount++
          }
        }
        continue
      }

      activeCount--
      wallMs = Math.max(wallMs, ev.time)
      responses.push(ev.res)
      if (ev.res.ok) {
        okCount++
        if (okCount >= K) {
          for (const rem of events) {
            if (rem.kind === 'resp' && !rem.res.ok) responses.push(rem.res)
          }
          break
        }
      } else if (okCount + activeCount < K) {
        if (launch(ev.time)) activeCount++
      }
    }
    return { responses, wallLatencyMs: wallMs }
  }

  throw new Error(`Unknown mode: ${mode}`)
}

function runClientSync(trial, policy) {
  const { responses, wallLatencyMs } = fetchResponses(trial, policy)
  const okResponses = responses.filter((r) => r.ok)

  if (!policy.stepWalk) {
    let best = { id: trial.checkpoint.id, sequence: trial.checkpoint.sequence }
    for (const res of okResponses) {
      for (const rel of res.releases) {
        if (!verifyReleaseSig(rel, trial.activeKeys)) continue
        if (rel.sequence > best.sequence) best = { id: rel.id, sequence: rel.sequence }
      }
    }
    const lockedOut = best.sequence === 999999
    let detected = false
    if (trial.attackType === 'WITHHOLD_DROP' || trial.attackType === 'WITHHOLD_TARPIT') {
      detected = responses.some((r) => !r.ok) && best.id === trial.expectedTargetId
    } else if (trial.attackType === 'STALE_FREEZE') {
      detected = best.sequence === trial.expectedTargetSeq
    } else if (trial.attackType === 'JUMP_999999') {
      detected = !lockedOut && best.sequence === trial.expectedTargetSeq
    } else if (trial.attackType === 'BROKEN_PARENT_LINK') {
      detected = best.id === trial.expectedTargetId
    } else {
      detected = false
    }
    const recovered =
      trial.attackType === 'EQUIVOCATION_FORK' ? false : best.id === trial.expectedTargetId && !lockedOut
    return { detected, recovered, lockedOut, latencyMs: wallLatencyMs }
  }

  let cursor = null
  let rolledBack = false
  for (const rel of trial.checkpoint.chain) {
    if (verifyReleaseSig(rel, trial.activeKeys)) {
      cursor = { id: rel.id, sequence: rel.sequence }
    } else {
      rolledBack = true
      break
    }
  }
  if (!cursor) return { detected: false, recovered: false, lockedOut: false, latencyMs: wallLatencyMs }

  const validBySeq = new Map()
  let jumpDetected = false
  let brokenParentDetected = false
  let equivocationDetected = false
  let staleOrWithholdDetected = false

  for (const res of okResponses) {
    for (const rel of res.releases) {
      if (!verifyReleaseSig(rel, trial.activeKeys)) continue
      if (!validBySeq.has(rel.sequence)) validBySeq.set(rel.sequence, new Map())
      validBySeq.get(rel.sequence).set(rel.id, rel)
    }
  }

  const atCursor = validBySeq.get(cursor.sequence)
  if (atCursor && [...atCursor.keys()].some((id) => id !== cursor.id)) equivocationDetected = true

  while (!equivocationDetected) {
    const nextSeq = cursor.sequence + 1
    const cands = validBySeq.get(nextSeq)
    if (!cands || cands.size === 0) break

    const linked = []
    for (const rel of cands.values()) {
      if (rel.previous === cursor.id) linked.push(rel)
      else brokenParentDetected = true
    }
    if (linked.length > 1) {
      equivocationDetected = true
      break
    }
    if (linked.length === 1) {
      cursor = { id: linked[0].id, sequence: linked[0].sequence }
    } else {
      break
    }
  }

  for (const [seq, map] of validBySeq.entries()) {
    if (seq > cursor.sequence + 1) jumpDetected = true
    else if (seq === cursor.sequence + 1) {
      for (const r of map.values()) if (r.previous !== cursor.id) brokenParentDetected = true
    }
  }

  const anyNodeFailed = responses.some((r) => !r.ok)
  if (anyNodeFailed && cursor.sequence > trial.checkpoint.sequence) staleOrWithholdDetected = true
  for (const res of okResponses) {
    const nodeSeqs = new Set(res.releases.filter((r) => verifyReleaseSig(r, trial.activeKeys)).map((r) => r.sequence))
    let tip = trial.checkpoint.sequence
    while (nodeSeqs.has(tip + 1)) tip++
    if (tip < cursor.sequence) staleOrWithholdDetected = true
  }

  let detected = false
  let recovered = false
  if (trial.attackType === 'WITHHOLD_DROP' || trial.attackType === 'WITHHOLD_TARPIT') {
    detected = anyNodeFailed && cursor.id === trial.expectedTargetId
    recovered = cursor.id === trial.expectedTargetId
  } else if (trial.attackType === 'STALE_FREEZE') {
    detected = staleOrWithholdDetected && cursor.id === trial.expectedTargetId
    recovered = cursor.id === trial.expectedTargetId
  } else if (trial.attackType === 'JUMP_999999') {
    detected = jumpDetected && cursor.sequence !== 999999
    recovered = cursor.id === trial.expectedTargetId
  } else if (trial.attackType === 'BROKEN_PARENT_LINK') {
    detected = brokenParentDetected && cursor.id === trial.expectedTargetId
    recovered = cursor.id === trial.expectedTargetId
  } else if (trial.attackType === 'EQUIVOCATION_FORK') {
    detected = equivocationDetected
    recovered = equivocationDetected && cursor.sequence === trial.checkpoint.sequence
  } else if (trial.attackType === 'REVOCATION_ROLLBACK') {
    detected = rolledBack && cursor.id === trial.expectedTargetId
    recovered = rolledBack && cursor.id === trial.expectedTargetId
  }

  return { detected, recovered, lockedOut: cursor.sequence === 999999, latencyMs: wallLatencyMs }
}

function runSubsystem3(opts) {
  const { seedsSub3, json } = opts
  const TRIALS_PER_SEED = 10
  const TOTAL_TRIALS = seedsSub3 * TRIALS_PER_SEED
  const attacks = [
    'WITHHOLD_DROP',
    'WITHHOLD_TARPIT',
    'STALE_FREEZE',
    'JUMP_999999',
    'BROKEN_PARENT_LINK',
    'EQUIVOCATION_FORK',
    'REVOCATION_ROLLBACK',
  ]

  if (!json) {
    writeLine('\n================================================================================')
    writeLine(`SUBSYSTEM 3: Multi-Node Failover & Step-by-Step Release Chain Walk (${seedsSub3} seeds)`)
    writeLine('================================================================================')
    writeLine(
      `Trials: ${seedsSub3} seeds x ${TRIALS_PER_SEED} syncs = ${TOTAL_TRIALS} adversarial trials per attack per policy (M=5 signed registry nodes, 5% honest transient outage).\n`,
    )
  }

  const buildSuite = (hostileCount, outageProb = 0.05) => {
    const map = new Map()
    for (const atk of attacks) {
      const list = []
      for (let s = 0; s < seedsSub3; s++) {
        const rng = createRng(deriveSeed(BASE_SEED, 3, s, hostileCount * 100 + attacks.indexOf(atk)))
        for (let t = 0; t < TRIALS_PER_SEED; t++) {
          list.push(buildFailoverTrial(rng, s, t, atk, hostileCount, outageProb))
        }
      }
      map.set(atk, list)
    }
    return map
  }

  const suiteH1 = buildSuite(1, 0.05)
  const suiteH2 = buildSuite(2, 0.05)

  const policies = [
    {
      key: 'naive-k1',
      label: 'Pre-3B Naive K=1 (nodes[0], highest-seq)',
      mode: 'sequential',
      K: 1,
      timeoutMs: 1500,
      stepWalk: false,
      stopOnFirstOk: true,
      allowReplacement: false,
    },
    {
      key: 'naive-k3',
      label: 'Naive Highest-Seq Parallel K=3 (no walk)',
      mode: 'parallel',
      K: 3,
      timeoutMs: 1500,
      stepWalk: false,
      stopOnFirstOk: false,
      allowReplacement: true,
    },
    {
      key: 'seq-k2',
      label: 'Wave3B Sequential K=2 (stop-first-ok)',
      mode: 'sequential',
      K: 2,
      timeoutMs: 1500,
      stepWalk: true,
      stopOnFirstOk: true,
      allowReplacement: false,
    },
    {
      key: 'par-k2-norep',
      label: 'Wave3B Parallel K=2 (no replacement)',
      mode: 'parallel',
      K: 2,
      timeoutMs: 1500,
      stepWalk: true,
      stopOnFirstOk: false,
      allowReplacement: false,
    },
    {
      key: 'par-k2-rep',
      label: 'Wave3B Parallel K=2 (full-pool replace)',
      mode: 'parallel',
      K: 2,
      timeoutMs: 1500,
      stepWalk: true,
      stopOnFirstOk: false,
      allowReplacement: true,
    },
    {
      key: 'par-k3-rep',
      label: 'Wave3B Parallel K=3 (full-pool replace)',
      mode: 'parallel',
      K: 3,
      timeoutMs: 1500,
      stepWalk: true,
      stopOnFirstOk: false,
      allowReplacement: true,
    },
    {
      key: 'hedged-k3',
      label: 'Wave3B Hedged K=3 (hedge=300ms, to=1500ms)',
      mode: 'hedged',
      K: 3,
      timeoutMs: 1500,
      hedgeDelayMs: 300,
      stepWalk: true,
      allowReplacement: true,
    },
  ]

  const h1Detection = policies.map((p) => {
    const byAttack = {}
    let jumpLockout = 0
    for (const atk of attacks) {
      const res = suiteH1.get(atk).map((tr) => runClientSync(tr, p))
      byAttack[atk] = mean(res.map((r) => (r.detected ? 1 : 0)))
      if (atk === 'JUMP_999999') jumpLockout = mean(res.map((r) => (r.lockedOut ? 1 : 0)))
    }
    return { key: p.key, label: p.label, byAttack, jumpLockout }
  })

  if (!json) {
    writeLine(
      `--- 3A. Attack Detection Rate & Jump Lockout under H = 1 Hostile Primary Node (${TOTAL_TRIALS} trials/cell) ---`,
    )
    printTable(
      [
        'Client Policy (H=1 Hostile Primary)',
        'Drop',
        'Tarpit',
        'Stale',
        'Jump999k',
        'Lockout',
        'BadPrev',
        'Equivoc',
        'RevokeRB',
      ],
      h1Detection.map((m) => [
        m.label,
        pct(m.byAttack.WITHHOLD_DROP, 1),
        pct(m.byAttack.WITHHOLD_TARPIT, 1),
        pct(m.byAttack.STALE_FREEZE, 1),
        pct(m.byAttack.JUMP_999999, 1),
        pct(m.jumpLockout, 1),
        pct(m.byAttack.BROKEN_PARENT_LINK, 1),
        pct(m.byAttack.EQUIVOCATION_FORK, 1),
        pct(m.byAttack.REVOCATION_ROLLBACK, 1),
      ]),
    )
  }

  const h1Latency = []
  const rows3B = []
  for (const p of [policies[4], policies[5], policies[6]]) {
    for (const atk of attacks) {
      const res = suiteH1.get(atk).map((tr) => runClientSync(tr, p))
      const lats = res.map((r) => r.latencyMs)
      const rec = {
        policyKey: p.key,
        policyLabel: p.label.replace('Wave3B ', ''),
        attack: atk,
        detectRate: mean(res.map((r) => (r.detected ? 1 : 0))),
        recoverRate: mean(res.map((r) => (r.recovered ? 1 : 0))),
        p50Ms: Math.round(quantile(lats, 0.5)),
        p95Ms: Math.round(quantile(lats, 0.95)),
        p99Ms: Math.round(quantile(lats, 0.99)),
      }
      h1Latency.push(rec)
      rows3B.push([
        rec.policyLabel,
        atk,
        pct(rec.detectRate, 2),
        pct(rec.recoverRate, 2),
        `${rec.p50Ms} ms`,
        `${rec.p95Ms} ms`,
        `${rec.p99Ms} ms`,
      ])
    }
  }

  if (!json) {
    writeLine('\n--- 3B. Recovery Rate & Latency (ms) under H = 1 (Parallel K=2 vs Parallel K=3 vs Hedged K=3) ---')
    printTable(['Policy', 'Attack', 'Detect%', 'Recover%', 'p50 Lat', 'p95 Lat', 'p99 Lat'], rows3B)
  }

  const h2Policies = [policies[4], policies[5], policies[6]]
  const h2Detection = h2Policies.map((p) => {
    const byAttack = {}
    for (const atk of attacks) {
      const res = suiteH2.get(atk).map((tr) => runClientSync(tr, p))
      byAttack[atk] = mean(res.map((r) => (r.detected ? 1 : 0)))
    }
    return { key: p.key, label: p.label, byAttack }
  })

  if (!json) {
    writeLine('\n--- 3C. Resilience under H = 2 Colluding Hostile Primary Nodes (nodes[0..1], 5% honest outage) ---')
    printTable(
      [
        'Client Policy (H=2 Colluding Hostiles)',
        'Drop',
        'Tarpit',
        'Stale',
        'Jump999k',
        'BadPrev',
        'Equivoc',
        'RevokeRB',
      ],
      h2Detection.map((m) => [
        m.label,
        pct(m.byAttack.WITHHOLD_DROP, 2),
        pct(m.byAttack.WITHHOLD_TARPIT, 2),
        pct(m.byAttack.STALE_FREEZE, 2),
        pct(m.byAttack.JUMP_999999, 2),
        pct(m.byAttack.BROKEN_PARENT_LINK, 2),
        pct(m.byAttack.EQUIVOCATION_FORK, 2),
        pct(m.byAttack.REVOCATION_ROLLBACK, 2),
      ]),
    )
  }

  const hedgeConfigs = [
    { hedge: 150, to: 1000 },
    { hedge: 250, to: 1500 },
    { hedge: 300, to: 1500 },
    { hedge: 500, to: 1500 },
    { hedge: 1500, to: 1500 },
  ]
  const hedgeTuning = hedgeConfigs.map((c) => {
    const pol =
      c.hedge >= c.to
        ? { mode: 'parallel', K: 3, timeoutMs: c.to, stepWalk: true, allowReplacement: true }
        : { mode: 'hedged', K: 3, timeoutMs: c.to, hedgeDelayMs: c.hedge, stepWalk: true, allowReplacement: true }
    const allRes = []
    const byAtk = {}
    for (const atk of attacks) {
      const r = suiteH1.get(atk).map((tr) => runClientSync(tr, pol))
      byAtk[atk] = r
      allRes.push(...r)
    }
    return {
      hedgeMs: c.hedge,
      timeoutMs: c.to,
      label: c.hedge >= c.to ? `Unhedged (to=${c.to}ms)` : `hedge=${c.hedge}ms, to=${c.to}ms`,
      allDetectRate: mean(allRes.map((x) => (x.detected ? 1 : 0))),
      allRecoverRate: mean(allRes.map((x) => (x.recovered ? 1 : 0))),
      staleP50Ms: Math.round(
        quantile(
          byAtk.STALE_FREEZE.map((x) => x.latencyMs),
          0.5,
        ),
      ),
      staleP95Ms: Math.round(
        quantile(
          byAtk.STALE_FREEZE.map((x) => x.latencyMs),
          0.95,
        ),
      ),
      tarpitP50Ms: Math.round(
        quantile(
          byAtk.WITHHOLD_TARPIT.map((x) => x.latencyMs),
          0.5,
        ),
      ),
      tarpitP95Ms: Math.round(
        quantile(
          byAtk.WITHHOLD_TARPIT.map((x) => x.latencyMs),
          0.95,
        ),
      ),
      equivocP50Ms: Math.round(
        quantile(
          byAtk.EQUIVOCATION_FORK.map((x) => x.latencyMs),
          0.5,
        ),
      ),
      equivocP95Ms: Math.round(
        quantile(
          byAtk.EQUIVOCATION_FORK.map((x) => x.latencyMs),
          0.95,
        ),
      ),
    }
  })

  if (!json) {
    writeLine('\n--- 3D. Hedge Delay & Timeout Tuning Sweep: Wave3B Hedged K=3 (H = 1) ---')
    printTable(
      [
        'Hedge / Timeout Config',
        'All-7 Detect%',
        'All-7 Recover%',
        'Stale p50/p95',
        'Tarpit p50/p95',
        'Equivoc p50/p95',
      ],
      hedgeTuning.map((m) => [
        m.label,
        pct(m.allDetectRate, 2),
        pct(m.allRecoverRate, 2),
        `${m.staleP50Ms} / ${m.staleP95Ms} ms`,
        `${m.tarpitP50Ms} / ${m.tarpitP95Ms} ms`,
        `${m.equivocP50Ms} / ${m.equivocP95Ms} ms`,
      ]),
    )
  }

  return { totalTrialsPerAttack: TOTAL_TRIALS, h1Detection, h1Latency, h2Detection, hedgeTuning }
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

export function runNetworkResilienceSimulation(options = {}) {
  const quick = Boolean(options.quick)
  const json = Boolean(options.json)
  const seedsSub1 = quick ? 5 : 120
  const seedsSub2 = quick ? 5 : 120
  const seedsSub3 = quick ? 10 : 150
  const opts = { seedsSub1, seedsSub2, seedsSub3, quick, json }

  const t0 = performance.now()
  if (!json) {
    writeLine('XP Scapes — Wave 3B/3C Adversarial Network Resilience Simulation')
    writeLine(
      `Mode: ${quick ? 'quick' : 'full'} | Master seed: ${BASE_SEED} | Seeds: ${seedsSub1}/${seedsSub2}/${seedsSub3} | Node: ${process.version}`,
    )
  }

  const subsystem1 = runSubsystem1(opts)
  const subsystem2 = runSubsystem2(opts)
  const subsystem3 = runSubsystem3(opts)

  const elapsedMs = Math.round(performance.now() - t0)
  const result = {
    suite: 'network-resilience',
    mode: quick ? 'quick' : 'full',
    masterSeed: BASE_SEED,
    seeds: { sub1: seedsSub1, sub2: seedsSub2, sub3: seedsSub3 },
    elapsedMs,
    subsystem1,
    subsystem2,
    subsystem3,
  }

  if (json) {
    writeLine(JSON.stringify(result, null, 2))
  } else {
    writeLine(`\nCompleted all 3 adversarial subsystem suites in ${(elapsedMs / 1000).toFixed(2)}s.`)
  }

  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cli = parseCliArgs(process.argv.slice(2))
  runNetworkResilienceSimulation(cli)
}
