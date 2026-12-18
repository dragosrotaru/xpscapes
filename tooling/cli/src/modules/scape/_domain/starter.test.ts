import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONTENT, header, inspect } from '../../../deps.ts'
import { STARTER, scapeText, starterFaults, starterTexts, titleFromName, titleProblem } from './starter.ts'

/** Every file under a folder, as sorted paths with `/`. */
function filesUnder(root: string): string[] {
  const out: string[] = []
  const visit = (dir: string) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) visit(path)
      else out.push(relative(root, path).split(sep).join('/'))
    }
  }
  visit(root)
  return out.toSorted()
}

describe('the starter entries', () => {
  it('are the exact files in content/ of the repository', () => {
    const paths = filesUnder(CONTENT)
    expect(Object.keys(STARTER).toSorted()).toEqual(paths)
    for (const path of paths) expect(STARTER[path], path).toBe(readFileSync(join(CONTENT, path), 'utf8'))
  })

  it('play with no fault and no missing name', () => {
    const entries = Object.values(inspect(starterTexts(), {}, []).entries)
    expect(entries.map((entry) => entry.name).toSorted()).toEqual(Object.keys(starterTexts()).toSorted())
    for (const entry of entries) {
      expect(entry.fault, entry.name).toBeUndefined()
      expect(entry.missing, entry.name).toEqual([])
    }
    expect(starterFaults()).toEqual([])
  })
})

describe('the title', () => {
  it('comes from the folder name with each word in capitals', () => {
    expect(titleFromName('my-first-scape')).toBe('My First Scape')
    expect(titleFromName('night_walk  2')).toBe('Night Walk 2')
    expect(titleFromName('---')).toBe('')
  })

  it('goes into scape.pal and the header reader gives it back', () => {
    expect(scapeText('First Light')).toBe('(scape "First Light" :language 2)\n')
    expect(header(scapeText('Água (Dawn); 2'))).toMatchObject({ title: 'Água (Dawn); 2', language: 2 })
    expect(titleProblem('x'.repeat(100))).toBeUndefined()
  })

  it('refuses each text that cannot go into the header with no escape', () => {
    for (const bad of [
      '',
      '   ',
      'Say "hi"',
      'back\\slash',
      'two\nlines',
      'cr\rhere',
      'tab\there',
      'nul\u0000',
      'x'.repeat(101),
      ' padded',
    ])
      expect(() => scapeText(bad), JSON.stringify(bad)).toThrow()
  })
})
