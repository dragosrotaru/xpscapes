import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { readTree } from './tree.ts'

let t: TestEnv
let root: string
beforeEach(() => {
  t = testEnv()
  root = join(t.dir, 'player')
  mkdirSync(join(root, 'assets'), { recursive: true })
  writeFileSync(join(root, 'index.html'), '<p>')
  writeFileSync(join(root, 'assets', 'a.js'), '1')
})
afterEach(() => t.cleanup())

describe('readTree', () => {
  it('gives each plain file with a path from the folder', () => {
    expect(readTree(root).map((file) => file.path)).toEqual(['assets/a.js', 'index.html'])
  })

  it('refuses a link, so the walk never leaves the folder', () => {
    writeFileSync(join(t.dir, 'secret'), 'private')
    symlinkSync(join(t.dir, 'secret'), join(root, 'assets', 'linked.js'))
    expect(() => readTree(root)).toThrow('is not a plain file or a folder')
  })
})
