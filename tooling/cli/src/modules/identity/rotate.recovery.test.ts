import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { recordId } from '../../deps.ts'
import { guardianRotation, inception, rotation, testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { contactFile } from './_repo/contacts.ts'
import { identityFiles, loadIdentity, saveIdentity, saveKeyLog } from './_repo/home.ts'
import { logToJson } from './_schemas/keylog.ts'

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())
const node = 'https://node.example.org'
const fetchCopy = () => start(['rotate', '--fetch', node], t.env)
const key = () => testKey('sk-ed25519')

async function makeGuardian() {
  const device = testKey()
  const entry = await inception([device], [key()])
  const person = await recordId('keylog1', entry.bytes)
  return { person, keylog: person, keys: [device], entry }
}

async function scenario() {
  const { home } = t.env
  const guardians = [await makeGuardian(), await makeGuardian()]
  const prior = key()
  const first = await inception([testKey()], [prior], undefined, {
    guardians: { threshold: 2, members: guardians.map((g) => g.person).toSorted() },
  })
  const person = await recordId('keylog1', first.bytes)
  saveIdentity(home, { person, label: 'Jane', primaryKeyPath: join(t.dir, 'original'), nodes: [] }, [first])
  const next = key()
  const handle = t.addKey('next', next.publicKey, (bytes, namespace) => next.sign(bytes, namespace))
  const recovered = await guardianRotation(first, 1, guardians, [testKey()], [next])
  const owner = await rotation(first, 1, prior, [testKey()], [key()])
  const log = logToJson([first, recovered])
  const requests: string[] = []
  const serve = (body: unknown) => {
    t.env.fetch = async (input, init) => {
      requests.push(String(input))
      expect(init?.method).toBe('GET')
      const answer = String(input).endsWith('/guardian-hold')
        ? { person, conflict: { left: log, right: logToJson([first, owner]) } }
        : body
      return new Response(JSON.stringify(answer), { status: 200 })
    }
  }
  const saveGuardians = () => {
    mkdirSync(join(home, 'contacts'), { recursive: true })
    for (const g of guardians)
      writeFileSync(contactFile(home, g.person), JSON.stringify({ displayName: 'Guardian', log: logToJson([g.entry]) }))
  }
  return { person, first, owner, recovered, log, requests, serve, saveGuardians, handle, files: identityFiles(home) }
}

it('fetches a completed recovery only with local approvals, then checks the next offline change', async () => {
  const { files, log, saveGuardians, handle, serve, person, requests } = await scenario()
  const config = readFileSync(files.config)
  const original = readFileSync(files.keylog)
  serve({ log })
  expect(await fetchCopy()).toBe(3)
  expect(readFileSync(files.keylog).equals(original)).toBe(true)
  saveGuardians()
  expect(await fetchCopy()).toBe(0)
  expect(readFileSync(files.config).equals(config)).toBe(true)
  const device = t.hardware('new')
  const reserve = t.hardware('next-reserve')
  expect(
    await start(
      [
        'rotate',
        '--with',
        handle.path,
        '--key',
        device.path,
        '--recovery',
        reserve.path + '.pub',
        '--keep-nothing',
        '--offline',
      ],
      t.env,
    ),
  ).toBe(0)
  const reopened = await loadIdentity(t.env.home)
  expect(reopened.state.person).toBe(person)
  expect(reopened.state.entries.map((e) => e.entry.kind)).toEqual(['inception', 'guardian-rotation', 'rotation'])
  expect(requests).toEqual(Array(2).fill(node + '/api/v1/identities/' + encodeURIComponent(person)))
})

it.each([true, false])(
  'preserves both sides when a node omits a split notice (local recovery = %s)',
  async (localRecovery) => {
    const { files, first, owner, recovered, serve, saveGuardians } = await scenario()
    saveGuardians()
    saveKeyLog(t.env.home, [first, localRecovery ? recovered : owner])
    const before = readFileSync(files.keylog)
    serve({ log: logToJson([first, localRecovery ? owner : recovered]) })
    expect(await fetchCopy()).toBe(1)
    expect(t.takeErr()).toContain('guardian recovery')
    expect(readFileSync(files.keylog).equals(before)).toBe(true)
  },
)

it('keeps the active history while a recovery is pending and does not follow a notice link', async () => {
  const { files, first, person, recovered, requests, serve } = await scenario()
  const before = readFileSync(files.keylog)
  serve({
    log: logToJson([first]),
    guardianHold: { pendingHead: await recordId('keylog1', recovered.bytes), url: 'https://invalid.invalid' },
  })
  expect(await fetchCopy()).toBe(0)
  expect(t.takeErr()).toContain('pending guardian recovery')
  expect(readFileSync(files.keylog).equals(before)).toBe(true)
  expect(requests).toEqual([node + '/api/v1/identities/' + encodeURIComponent(person)])
})

it('refuses a verified split before writing either branch', async () => {
  const { files, log, serve, saveGuardians } = await scenario()
  saveGuardians()
  const before = readFileSync(files.keylog)
  serve({ log, guardianHold: { conflictAt: 77 } })
  expect(await fetchCopy()).toBe(1)
  expect(t.takeErr()).toContain('disagree at entry 1')
  expect(readFileSync(files.keylog).equals(before)).toBe(true)
})
