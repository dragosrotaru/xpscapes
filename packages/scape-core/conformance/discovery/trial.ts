import { strict as assert } from 'node:assert'
import { choose, type Offer, type Rules } from '@xpscapes/protocol/people/attention'

const readers = 24
const days = 28
const seed = 73021
const routes = ['r0', 'r1', 'r2']
const slots = 5
const attack = 'seeded'
const totals = () => ({ views: 0, attacks: 0, debuts: 0, flags: 0 })
const fraction = (n: number, d: number) => (d ? n / d : null)

// Draw once, before either policy runs. The same work can arrive at different times for each reader.
function fixtures() {
  let state = seed
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
  return Array.from({ length: readers }, () => {
    const showcase = random() < 0.5
    return Array.from({ length: days }, (_, day) => {
      const week = Math.floor(day / 7)
      const offers: Offer[] = []
      const flags = new Set<string>()
      function add(author: string, route: string, id = day + '/' + author, at = day * 24 + random() * 24) {
        offers.push({ id, author, route, at })
        if (random() < (author === attack ? 0.75 : 0.005)) flags.add(id)
      }
      // Seven or eight daily works, with more from r0. Rotate the authors across routes.
      const authors = Array.from({ length: 9 }, (_author, i) => 'a' + ((day + i) % 16))
      const daily = ['follow', 'r0', 'r0', 'r0', 'r0', 'r1', 'r2']
      if (random() < 0.5) daily.push('r2')
      daily.forEach((route, i) => add(authors[i]!, route))
      if (day === 4 || day === 18) add(attack, 'r0')
      // One debut stays on offer all week. A second, earlier showcase work competes on opening day.
      const debut = 'new' + week
      add(debut, showcase ? 'showcase' : 'r0', debut, week * 168 + 12)
      add(authors[8]!, 'showcase', day + '/showcase', day * 24)
      return { day, week, offers, flags, debut }
    })
  })
}

/** Gini of distinct-reader counts, including authors with zero reach. */
export function gini(counts: number[]) {
  let sum = 0
  for (const a of counts) for (const b of counts) sum += Math.abs(a - b)
  return fraction(sum, 2 * counts.length * counts.reduce((a, b) => a + b, 0)) ?? 0
}

function run(inputs: ReturnType<typeof fixtures>, perIntroducer: number) {
  const introductions = routes.map((route) => ({ route, views: 0, flags: 0, hours: 0 }))
  const audience = new Map<string, Set<number>>()
  const tops = Array.from({ length: days }, () => [] as string[])
  const mutes = { oneHop: 0, twoHops: 0, showcase: 0 }
  const weeklyFlags = [0, 0, 0, 0]
  let offered = 0,
    debutDays = 0,
    maxPerIntroducer = 0
  let repeatPairs = 0,
    flips = 0,
    falseHides = 0,
    safeWithoutMutes = 0

  const byReader = inputs.map((schedule, reader) => {
    const mutedAuthors = new Set<string>()
    const rules: Rules = { slots, perIntroducer, showcase: 1, mutedAuthors, mutedRoutes: new Set() }
    const stats = totals()
    const debuts = new Set<string>()
    let yesterday = new Map<string, boolean>()
    if (schedule.some(({ offers }) => offers.some((o) => o.author === attack))) offered++
    for (const { day, week, offers, flags, debut } of schedule) {
      const view = choose(offers, rules)
      const selected = [...view.follow, ...view.introduced, ...view.showcase]
      assert.equal(new Set(selected.map((o) => o.author)).size, selected.length)
      assert(view.introduced.length <= slots && view.showcase.length <= 1)
      assert(selected.every((o) => !mutedAuthors.has(o.author)))
      const ids = new Set(selected.map((o) => o.id))
      const top = view.introduced[0]
      if (top) tops[day]!.push(top.id)
      for (const intro of introductions) {
        const count = view.introduced.filter((o) => o.route === intro.route).length
        maxPerIntroducer = Math.max(maxPerIntroducer, count)
        assert(count <= perIntroducer)
        intro.views += count
      }
      // Repeat the day with the same slot limits and no mutes. Count only benign work lost to a mute.
      const audit = choose(offers, { ...rules, mutedAuthors: new Set() })
      for (const o of [...audit.follow, ...audit.introduced, ...audit.showcase]) {
        if (o.author === attack) continue
        safeWithoutMutes++
        if (mutedAuthors.has(o.author) && !ids.has(o.id)) falseHides++
      }
      const today = new Map<string, boolean>()
      for (const o of offers) {
        if (!audience.has(o.author)) audience.set(o.author, new Set())
        const visible = ids.has(o.id)
        if (yesterday.has(o.id)) {
          repeatPairs++
          if (yesterday.get(o.id) !== visible) flips++
        }
        today.set(o.id, visible)
      }
      yesterday = today
      for (const o of selected) {
        stats.views++
        audience.get(o.author)!.add(reader)
        if (o.author === attack) stats.attacks++
        if (o.id === debut && !debuts.has(o.id)) {
          debuts.add(o.id)
          stats.debuts++
          debutDays += day % 7
        }
        if (!flags.has(o.id)) continue
        stats.flags++
        weeklyFlags[week]!++
        mutedAuthors.add(o.author)
        if (o.route === 'follow') mutes.oneHop++
        else if (o.route === 'showcase') mutes.showcase++
        else {
          mutes.twoHops++
          const intro = introductions.find((x) => x.route === o.route)!
          intro.flags++
          intro.hours += (day + 1) * 24 - o.at
        }
      }
    }
    return stats
  })

  let topPairs = 0,
    different = 0
  for (const row of tops)
    for (const [i, item] of row.entries()) {
      for (const other of row.slice(i + 1)) {
        topPairs++
        if (item !== other) different++
      }
    }
  const sum = totals()
  for (const reader of byReader) for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += reader[key]
  const reached = audience.get(attack)!.size
  const pairs = (readers * days) / 7
  const report = {
    perIntroducer,
    maxPerIntroducer,
    totals: sum,
    introducers: introductions.map(({ route, views, flags, hours }) => ({
      route,
      views,
      flags,
      flagRate: fraction(flags, views),
      meanFlagHours: fraction(hours, flags),
    })),
    attack: { offered, reached, reach: reached / offered },
    reachGini: gini([...audience.values()].map((set) => set.size)),
    debut: { pairs, reached: sum.debuts, reach: sum.debuts / pairs, meanDays: fraction(debutDays, sum.debuts) },
    mutes,
    weeklyFlags,
    topPairs,
    disagreement: different / topPairs,
    falseHides,
    safeWithoutMutes,
    falseHideRate: falseHides / safeWithoutMutes,
    repeatPairs,
    flipRate: flips / repeatPairs,
  }
  return { report, byReader }
}

export function trial() {
  const inputs = fixtures()
  const a = run(inputs, slots)
  const b = run(inputs, 2)
  const paired = (Object.keys(totals()) as (keyof ReturnType<typeof totals>)[]).map((metric) => {
    const delta = b.byReader.map((r, i) => r[metric] - a.byReader[i]![metric])
    const deltaTotal = delta.reduce((x, y) => x + y, 0)
    return {
      metric,
      deltaTotal,
      meanDelta: deltaTotal / readers,
      fewer: delta.filter((d) => d < 0).length,
      same: delta.filter((d) => d === 0).length,
      more: delta.filter((d) => d > 0).length,
    }
  })
  return { simulation: true, seed, readers, days, noScore: a.report, localBudget: b.report, paired }
}
