import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import type { Env } from '../shared/_domain/env.ts'
import { startPlaying, type Playing } from './dev.ts'

let t: TestEnv
let env: Env
let scape: string
let player: string
let playing: Playing | undefined

beforeEach(() => {
  t = testEnv()
  player = join(t.dir, 'player')
  mkdirSync(player)
  writeFileSync(join(player, 'index.html'), '<!doctype html>')
  scape = join(t.dir, 'night')
  mkdirSync(join(scape, 'content'), { recursive: true })
  writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
  writeFileSync(join(scape, 'content', 'tempo.pal'), '96\n')
  env = { ...t.env, cwd: scape, vars: { ...t.env.vars, XPSCAPES_PLAYER: player } }
})
afterEach(async () => {
  await playing?.close()
  playing = undefined
  t.cleanup()
})

describe('xpscapes dev', () => {
  it('prints one object when the server is up', async () => {
    playing = await startPlaying(['--json', '--no-open', '--port', '0'], env)
    expect(playing).toBeDefined()
    const result = JSON.parse(t.io.stdout.join('\n'))
    expect(result).toEqual({ title: 'Night Walk', url: playing!.url, port: playing!.port, root: scape, player })
    expect(result.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${result.port}/#k=[A-Za-z0-9_-]{32}$`))
    // The tool prints the key one time only, inside the address.
    const key = result.url.slice(result.url.indexOf('#k=') + 3)
    expect([...t.io.stdout, ...t.io.stderr].join('\n').split(key).length - 1).toBe(1)
    const page = await fetch(result.url)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
  })

  it('takes the folder as a name and prints a line for a person', async () => {
    playing = await startPlaying([scape, '--no-open', '--port', '0'], { ...env, cwd: t.dir })
    expect(t.io.stdout).toEqual([`Playing Night Walk at ${playing!.url}`])
    expect(playing!.url).toContain('/#k=')
  })

  it('warns that the operations in plugins/ do not play', async () => {
    mkdirSync(join(scape, 'plugins'))
    playing = await startPlaying(['--no-open', '--port', '0'], env)
    expect(t.io.stderr.join('\n')).toContain('This player has the stock operations only.')
  })

  it('prints its usage', async () => {
    expect(await start(['dev', '--help'], env)).toBe(0)
    const usage = t.io.stdout.join('\n').replace(/\s+/g, ' ')
    expect(usage).toContain('xpscapes dev [folder]')
    expect(usage).toContain('The address that the command prints holds a key for this run.')
    expect(usage).toContain('A page that opens without the key cannot read or change the Scape.')
    // Without the key the usage must not promise more than the header check gives.
    expect(usage).toContain(
      'With --lan, the server has no key, and each program on this computer can connect and change the files of the Scape.',
    )
    expect(usage).toContain('With --lan, each device on this network can do this too.')
  })

  it('says first that only a page with the key can change the Scape', async () => {
    playing = await startPlaying(['--no-open', '--port', '0'], env)
    expect(t.io.stderr[0]).toBe(
      'The address holds a key for this run. Only a page or a program with the key can read or change this Scape.',
    )
    expect(t.io.stderr.join('\n')).not.toContain('each program on this computer')
  })

  it('prints the title of the Scape as plain text', async () => {
    writeFileSync(join(scape, 'scape.pal'), '(scape "Night\u001b[2JWalk")\n')
    playing = await startPlaying(['--no-open', '--port', '0'], env)
    expect(t.io.stdout).toEqual([`Playing Night?[2JWalk at ${playing!.url}`])
  })

  it('refuses a folder with no Scape, a bad header, a bad port and a bad player', async () => {
    expect(await start(['dev', '--no-open'], { ...env, cwd: t.dir })).toBe(1)
    expect(t.io.stderr.join('\n')).toContain('No Scape here')
    writeFileSync(join(scape, 'scape.pal'), '(scape)\n')
    expect(await start(['dev', '--no-open'], env)).toBe(1)
    expect(t.io.stderr.join('\n')).toContain('Check scape.pal')
    writeFileSync(join(scape, 'scape.pal'), '(scape "Night Walk")\n')
    expect(await start(['dev', '--port', 'many'], env)).toBe(2)
    expect(await start(['dev', '--port', '70000'], env)).toBe(2)
    expect(await start(['dev', 'a', 'b'], env)).toBe(2)
    const bad = { ...env, vars: { ...env.vars, XPSCAPES_PLAYER: 'player' } }
    expect(await start(['dev', '--no-open', '--port', '0'], bad)).toBe(1)
    expect(t.io.stderr.join('\n')).toContain('XPSCAPES_PLAYER')
  })
})
