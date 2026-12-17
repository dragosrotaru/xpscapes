import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ROOT } from '../../../deps.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { firstLine, keepingLogger } from './logger.ts'
import { loadVite as noVite } from './no-vite.ts'
import { loadVite } from './vite.ts'

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

describe('loadVite', () => {
  it('gives nothing in a folder with no Vite, as in an installed tool', async () => {
    expect(await loadVite(t.dir)).toBeUndefined()
  })

  it('gives nothing in the bundle of the tool, even in a checkout', async () => {
    expect(await noVite(join(ROOT, 'apps', 'player'))).toBeUndefined()
  })

  it('loads Vite from the player of a checkout', async () => {
    expect(typeof (await loadVite(join(ROOT, 'apps', 'player')))?.build).toBe('function')
  })
})

describe('keepingLogger', () => {
  it('keeps warnings and errors and drops information', () => {
    const logger = keepingLogger()
    const error = new Error('stop')
    logger.info('building')
    logger.warn('first')
    logger.warnOnce('first')
    logger.error('broken', { error })
    expect(logger.lines).toEqual(['first', 'broken'])
    expect(logger.hasWarned).toBe(true)
    expect(logger.hasErrorLogged(error)).toBe(true)
    expect(firstLine('\n  one\ntwo')).toBe('one')
  })
})
