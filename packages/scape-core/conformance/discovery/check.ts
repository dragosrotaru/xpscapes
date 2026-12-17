import { strict as assert } from 'node:assert'
import { gini, trial } from './trial.ts'

assert.equal(gini([1, 1, 1]), 0)
assert.equal(gini([0, 0, 3]), 2 / 3)

const report = trial()
assert.deepEqual(report, trial(), 'The same fixtures must reproduce the report.')
const { noScore, localBudget, readers, days, paired } = report
assert(readers > 1 && readers < 100)
assert.equal(days, 28)
for (const arm of [noScore, localBudget]) {
  assert.equal(arm.introducers.length, 3)
  for (const route of arm.introducers) {
    assert(route.views > 0 && route.flags <= route.views)
    assert.equal(route.flags === 0, route.meanFlagHours === null)
    if (route.meanFlagHours !== null) assert(route.meanFlagHours > 0 && route.meanFlagHours <= 168)
  }
  assert.equal(arm.attack.offered, readers)
  assert.equal(arm.debut.pairs, readers * 4)
  assert(arm.debut.reached > 0 && arm.debut.meanDays !== null && arm.debut.meanDays < 7)
  assert.equal(arm.repeatPairs, readers * 4 * 6)
  assert.equal(arm.topPairs, ((readers * (readers - 1)) / 2) * days)
  assert(arm.safeWithoutMutes > 0 && arm.weeklyFlags.length === 4)
  assert.equal(
    arm.weeklyFlags.reduce((a, b) => a + b, 0),
    arm.mutes.oneHop + arm.mutes.twoHops + arm.mutes.showcase,
  )
  for (const rate of [
    arm.attack.reach,
    arm.debut.reach,
    arm.reachGini,
    arm.disagreement,
    arm.falseHideRate,
    arm.flipRate,
  ])
    assert(rate >= 0 && rate <= 1)
}
assert(noScore.maxPerIntroducer > 2 && localBudget.maxPerIntroducer <= 2)
assert(noScore.attack.reached > 0 && noScore.falseHides > 0)
for (const row of paired) {
  assert.equal(row.fewer + row.same + row.more, readers)
  assert.equal(row.deltaTotal, localBudget.totals[row.metric] - noScore.totals[row.metric])
}

process.stdout.write(JSON.stringify(report, null, 2) + '\n')
