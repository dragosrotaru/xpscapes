import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { watchDeadline } from './watch-deadline.ts'

const day = 86_400_000

function pageClock() {
  let time = 0
  const timers = new Map()
  let next = 0
  const win = Object.assign(new EventTarget(), {
    setTimeout(run, delay) {
      assert.ok(delay > 0 && delay <= 2_147_483_647)
      timers.set(++next, { when: time + delay, run })
      return next
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  })
  const doc = new EventTarget()
  return {
    window: win,
    document: doc,
    now: () => time,
    timers,
    suspendUntil(ms) {
      time = ms
    },
    advance(until) {
      while (timers.size > 0) {
        const [id, { run, when }] = [...timers].toSorted((a, b) => a[1].when - b[1].when)[0]
        if (when > until) break
        time = when
        timers.delete(id)
        run()
      }
      time = until
    },
  }
}

test('a month-long approval expires at the exact deadline and stays expired', () => {
  const page = pageClock()
  let count = 0
  const watch = watchDeadline(30 * day, () => count++, page)
  page.advance(30 * day - 1)
  assert.equal(watch.current(), true)
  assert.equal(page.timers.size, 1)
  page.advance(30 * day)
  assert.equal(count, 1)
  assert.equal(page.timers.size, 0)
  page.suspendUntil(1)
  assert.equal(watch.current(), false)
  page.window.dispatchEvent(new Event('focus'))
  assert.equal(count, 1)
})

for (const event of ['focus', 'pageshow', 'visibilitychange', 'action']) {
  test('a sleeping page rechecks on ' + event, () => {
    const page = pageClock()
    let count = 0
    const watch = watchDeadline(200, () => count++, page)
    page.suspendUntil(201)
    if (event === 'action') assert.equal(watch.current(), false)
    else (event === 'visibilitychange' ? page.document : page.window).dispatchEvent(new Event(event))
    assert.equal(count, 1)
    assert.equal(page.timers.size, 0)
    assert.equal(watch.current(), false)
  })
}

test('changing the selection leaves obsolete callbacks harmless', () => {
  const page = pageClock()
  const old = watchDeadline(10, () => assert.fail(), page)
  const queued = [...page.timers.values()][0].run
  old.close()
  const active = watchDeadline(20, () => assert.fail(), page)
  page.advance(10)
  queued()
  assert.equal(old.current(), false)
  assert.equal(active.current(), true)
  assert.equal(page.timers.size, 1)
  active.close()
  page.advance(30)
  assert.equal(page.timers.size, 0)
})

test('no deadline needs no timer and invalid or elapsed deadlines cannot authorize an action', () => {
  const page = pageClock()
  const timeless = watchDeadline(null, () => assert.fail(), page)
  assert.equal(timeless.current(), true)
  timeless.close()
  assert.equal(timeless.current(), false)
  for (const deadline of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    let count = 0
    const watch = watchDeadline(deadline, () => count++, page)
    assert.equal(watch.current(), false)
    assert.equal(count, 1)
  }
  assert.equal(page.timers.size, 0)
})
