/**
 * The process of `xpscapes rotate` stops between its two writes: the identity file and the key log. The person
 * must then get to the new keys with the same command again, and must not need the next recovery key for it.
 */
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { start } from '../../main.ts'
import { makeIdentity, testEnv, type TestEnv } from '../../testing.ts'
import { loadIdentity } from './_repo/home.ts'

/** When set, the write with this number fails, as if the process stopped there. */
const crash: { after?: number; count: number } = { count: 0 }

vi.mock('../shared/_services/files.ts', async (load) => {
  const real = await load<typeof import('../shared/_services/files.ts')>()
  return {
    ...real,
    writeWhole: (...args: Parameters<typeof real.writeWhole>) => {
      if (crash.after !== undefined && crash.count++ >= crash.after) throw Error('The process stopped here.')
      real.writeWhole(...args)
    },
  }
})

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => {
  crash.after = undefined
  crash.count = 0
  t.cleanup()
})

describe('xpscapes rotate, stopped between its two writes', () => {
  it('reaches the new keys with the same command again', async () => {
    const me = await makeIdentity(t)
    const key = (name: string) => join(t.dir, 'keys', name)
    const c = t.hardware('c')
    const spare = t.software('spare')
    const pq = me.hybrid ? ['--pq', me.hybrid.path] : []
    const argv = ['rotate', '--with', key('paper'), '--key', c.path, ...pq, '--recovery', spare.path + '.pub']
    // The first write passes. The second one does not happen.
    crash.after = 1
    expect(await start([...argv, '--keep-nothing'], { ...t.env, cwd: t.dir })).toBe(1)
    crash.after = undefined
    t.takeErr()
    // The identity still loads.
    await loadIdentity(t.env.home)
    // The same command again finishes the change.
    expect(await start([...argv, '--keep-nothing', '--json'], { ...t.env, cwd: t.dir }), t.io.stderr.join('\n')).toBe(0)
    const after = await loadIdentity(t.env.home)
    expect(after.state.entries).toHaveLength(2)
    expect(after.state.entries[1]!.entry.devices[0]).toBe(c.line)
    expect(after.config.primaryKeyPath).toBe(c.path)
  })
})
