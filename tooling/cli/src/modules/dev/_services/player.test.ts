import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ROOT } from '../../../deps.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { Failure } from '../../shared/_domain/failure.ts'
import { ensurePlayer, findPlayer } from './player.ts'

// The build belongs to another module. Here it only records its folder, so the test writes nothing in the checkout.
const built = vi.hoisted(() => ({ folders: [] as string[] }))
vi.mock('../../distribution/_services/player.ts', () => ({
  buildPlayer: async (outDir: string) => {
    built.folders.push(outDir)
  },
}))

let t: TestEnv
let player: string

beforeEach(() => {
  t = testEnv()
  built.folders = []
  player = join(t.dir, 'player')
  mkdirSync(player)
  writeFileSync(join(player, 'index.html'), '<!doctype html>')
})
afterEach(() => t.cleanup())

const checkoutPlayer = join(ROOT, 'tooling', 'cli', 'dist', 'player')

describe('the player pages', () => {
  it('takes XPSCAPES_PLAYER when it is a full path with index.html', () => {
    expect(findPlayer({ XPSCAPES_PLAYER: player })).toBe(player)
  })

  it('refuses a bad XPSCAPES_PLAYER', () => {
    for (const value of ['player', join(t.dir, 'nothing'), t.dir, ''])
      expect(() => findPlayer({ XPSCAPES_PLAYER: value })).toThrow(Failure)
    expect(() => findPlayer({ XPSCAPES_PLAYER: 'player' })).toThrow(/full path of a folder with index.html/)
  })

  it('uses the build folder of the checkout when nothing else is set', () => {
    expect(findPlayer({})).toBe(checkoutPlayer)
  })

  it('builds the pages of a checkout on --rebuild', async () => {
    const outcome = await ensurePlayer({}, t.io, true).then(
      (folder) => folder,
      (error: Error) => error.message,
    )
    // The fake build writes nothing. With no earlier build the command stops and says so.
    if (existsSync(join(checkoutPlayer, 'index.html'))) expect(outcome).toBe(checkoutPlayer)
    else expect(outcome).toMatch(/wrote no index.html/)
    expect(built.folders).toEqual([checkoutPlayer])
    expect(t.io.stderr.join('\n')).toContain('Building the player pages')
  })

  it('takes the player folder beside bin/ of an install', () => {
    // The bundle runs as bin/xpscapes.mjs. Its player folder is bin/../player.
    expect(findPlayer({}, join(t.dir, 'bin', 'xpscapes.mjs'))).toBe(player)
  })

  it('never looks for a checkout above an install', async () => {
    // A damaged install with no player folder. A checkout above it must not build or run its Vite.
    const bundle = join(t.dir, 'lib', 'node_modules', 'xpscapes-cli', 'bin', 'xpscapes.mjs')
    expect(findPlayer({}, bundle)).toBeUndefined()
    await expect(ensurePlayer({}, t.io, false, bundle)).rejects.toThrow(/missing from this install/)
    await expect(ensurePlayer({}, t.io, true, bundle)).rejects.toThrow(/missing from this install/)
    expect(built.folders).toEqual([])
  })

  it('never builds over a folder that XPSCAPES_PLAYER names', async () => {
    expect(await ensurePlayer({ XPSCAPES_PLAYER: player }, t.io, false)).toBe(player)
    await expect(ensurePlayer({ XPSCAPES_PLAYER: player }, t.io, true)).rejects.toThrow(/Only a checkout/)
    expect(built.folders).toEqual([])
  })
})
