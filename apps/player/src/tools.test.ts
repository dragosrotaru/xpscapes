import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

const tool = join(import.meta.dirname, '../tools/scape.ts')

/** Runs the command-line tool with Node itself, as a person does. Node strips the types: some syntax fails there. */
function scape(entries: Record<string, string>, ...args: string[]) {
  const folder = mkdtempSync(join(tmpdir(), 'scape-tool-'))
  try {
    for (const [name, text] of Object.entries(entries)) {
      const path = join(folder, name + '.pal')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, text + '\n')
    }
    const run = spawnSync(process.execPath, [tool, folder, ...args], { encoding: 'utf8' })
    if (run.status !== 0) throw new Error(run.stderr)
    return JSON.parse(run.stdout) as Record<string, unknown>
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

describe('the scape tool', () => {
  it('runs with Node and gives the closure of an entry', () => {
    const texts = {
      key: 'd',
      'control/light': '0.55',
      'synth/veil': '(synth (osc saw) (filter lowpass :cutoff (+ 300 (* 1800 control/light))))',
      'band/pad': '(synth/veil :notes (0 . 3 .))',
    }
    const here = scape(texts, '--entry', 'band/pad')
    expect(here.dependencies).toEqual(['synth/veil', 'control/light'])
    expect(here.context).toContain('key')
    expect(here.closure).toMatch(/^closure2:[0-9a-f]{64}$/)
    expect(here).not.toHaveProperty('closures')
    expect(scape({ ...texts, key: 'e' }, '--entry', 'band/pad').closure).not.toBe(here.closure)
  })
})
