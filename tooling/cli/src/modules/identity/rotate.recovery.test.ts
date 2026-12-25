import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { recordId, SUITE_SK_ED25519 } from '../../deps.ts'
import { guardianRotation, inception, rotation, stmt, testKey } from '../../deps.testing.ts'
import { start } from '../../main.ts'
import { testEnv, type TestEnv } from '../../testing.ts'
import { anchorEntry, rotationEntry } from './_domain/entry.ts'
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

async function scenario(keep = true) {
  const { home } = t.env
  const guardians = [await makeGuardian(), await makeGuardian()]
  const prior = key()
  const original = testKey()
  let touches = 0
  const removed = t.addKey('original', original.publicKey, (bytes, namespace) => {
    touches++
    return original.sign(bytes, namespace)
  })
  const roster = { threshold: 2, members: guardians.map((g) => g.person).toSorted() }
  const retired = await makeGuardian()
  const first = await inception([original], [prior], undefined, {
    guardians: { threshold: 2, members: [...roster.members, retired.person].toSorted() },
  })
  const person = await recordId('keylog1', first.bytes)
  saveIdentity(home, { person, label: 'Jane', primaryKeyPath: removed.path, nodes: [] }, [first])
  const next = key()
  const handle = t.addKey('next', next.publicKey, (bytes, namespace) => {
    touches++
    return next.sign(bytes, namespace)
  })
  const recovered = await guardianRotation(
    first,
    1,
    guardians,
    [testKey()],
    [next],
    keep ? { guardians: roster, nextRequiredSuites: [SUITE_SK_ED25519] } : {},
  )
  const owner = await rotation(first, 1, prior, [testKey()], [key()])
  const log = logToJson([first, recovered])
  const requests: string[] = []
  const serve = (body: unknown, left = log) => {
    t.env.fetch = async (input, init) => {
      requests.push(String(input))
      expect(init?.method).toBe('GET')
      const answer = String(input).endsWith('/guardian-hold')
        ? { person, conflict: { left, right: logToJson([first, owner]) } }
        : body
      return new Response(JSON.stringify(answer), { status: 200 })
    }
  }
  const saveGuardians = () => {
    mkdirSync(join(home, 'contacts'), { recursive: true })
    for (const g of guardians)
      writeFileSync(contactFile(home, g.person), JSON.stringify({ displayName: 'Guardian', log: logToJson([g.entry]) }))
  }
  return {
    roster,
    prior,
    guardians,
    removed,
    touches: () => touches,
    person,
    first,
    owner,
    recovered,
    log,
    requests,
    serve,
    saveGuardians,
    handle,
    files: identityFiles(home),
  }
}

it('fetches a completed recovery only with local approvals, then checks the next offline change', async () => {
  const { files, log, saveGuardians, handle, serve, person, requests, roster, guardians } = await scenario()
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
  const head = reopened.state.entries.at(-1)!.entry
  expect(head.guardians).toEqual(roster)
  expect(head.guardianSigners).toBeUndefined()
  expect(head.nextRequiredSuites).toEqual([handle.type])
  expect(t.takeErr()).toContain('Recovery still needs 2 of 2 guardians')
  expect(requests).toEqual(Array(2).fill(node + '/api/v1/identities/' + encodeURIComponent(person)))

  // The retained group really can authorize the next recovery, without the former third guardian.
  const again = await guardianRotation(reopened.log.at(-1)!, 3, guardians, [testKey()], [key()])
  serve({ log: logToJson([...reopened.log, again]) })
  expect(await fetchCopy()).toBe(0)
  expect((await loadIdentity(t.env.home)).state.head).toBe(await recordId('keylog1', again.bytes))
})

it.each([true, false])('owner approvals preserve the current recovery rules (active guardians = %s)', async (keep) => {
  const { files, first, recovered, saveGuardians, handle, roster } = await scenario(keep)
  saveGuardians()
  saveKeyLog(t.env.home, [first, recovered])
  const before = readFileSync(files.keylog)
  const head = (await loadIdentity(t.env.home)).state.entries.at(-1)!
  const entry = await anchorEntry(head, handle.line, [{ id: stmt('record'), slot: 'slot1:' + 'e'.repeat(64) }])
  expect(entry.guardians).toEqual(keep ? roster : undefined)
  expect(entry.nextRequiredSuites).toEqual(head.entry.nextRequiredSuites)
  expect(entry.guardianSigners).toBeUndefined()
  expect(readFileSync(files.keylog).equals(before)).toBe(true)
})

it.each([true, false])('rejects a removed device before any signature (dry run = %s)', async (dry) => {
  const { files, first, recovered, saveGuardians, handle, removed, touches } = await scenario()
  saveGuardians()
  saveKeyLog(t.env.home, [first, recovered])
  const before = readFileSync(files.keylog)
  const reserve = t.hardware('spare')
  expect(
    await start(
      [
        'rotate',
        '--with',
        handle.path,
        '--key',
        removed.path,
        '--software',
        '--recovery',
        reserve.path + '.pub',
        '--keep-nothing',
        '--offline',
        ...(dry ? ['--dry-run'] : []),
      ],
      t.env,
    ),
  ).toBe(1)
  expect(touches()).toBe(0)
  expect(t.takeErr()).toContain('earlier entry removed')
  expect(readFileSync(files.keylog).equals(before)).toBe(true)
})

it('stops before an owner approval or device change that needs multiple recovery keys', async () => {
  const signer = key()
  const first = await inception([testKey()], [signer, key()], undefined, { nextThreshold: 2 })
  const person = await recordId('keylog1', first.bytes)
  saveIdentity(t.env.home, { person, label: 'Jane', primaryKeyPath: join(t.dir, 'first'), nodes: [] }, [first])
  const head = (await loadIdentity(t.env.home)).state.entries[0]!
  const anchors = [{ id: stmt('approval'), slot: 'slot1:' + 'f'.repeat(64) }]
  await expect(anchorEntry(head, signer.publicKey, anchors)).rejects.toThrow('more than one recovery key')
  await expect(rotationEntry(head, signer.publicKey, head.entry.devices, [key().publicKey], [])).rejects.toThrow(
    'more than one recovery key',
  )
})

it('refuses a replacement that would drop the required recovery suite', async () => {
  const { first, recovered, saveGuardians, handle } = await scenario()
  saveGuardians()
  saveKeyLog(t.env.home, [first, recovered])
  const head = (await loadIdentity(t.env.home)).state.entries.at(-1)!
  const other = [testKey().publicKey]
  await expect(rotationEntry(head, handle.line, head.entry.devices, other, [])).rejects.toThrow(
    'required recovery suite',
  )
  await expect(
    anchorEntry(head, handle.line, [{ id: stmt('record'), slot: 'slot1:' + 'e'.repeat(64) }], other),
  ).rejects.toThrow('required recovery suite')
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

it('also stops on a reported split proven by two ordinary signed changes', async () => {
  const { files, first, prior, owner, serve } = await scenario()
  const other = await rotation(first, 1, prior, [testKey()], [key()])
  const before = readFileSync(files.keylog)
  serve({ log: logToJson([first, owner]), guardianHold: { conflictAt: 1 } }, logToJson([first, other]))
  expect(await fetchCopy()).toBe(1)
  expect(t.takeErr()).toContain('disagree at entry 1')
  expect(readFileSync(files.keylog).equals(before)).toBe(true)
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
