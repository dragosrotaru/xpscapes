import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { verifyLog, type LogState, type Signed } from '@xpscapes/protocol/keylog'
import { recordId } from '@xpscapes/protocol/record'
import {
  guardianRotation,
  inception,
  rotation,
  testKey,
  type TestGuardianSigner,
  type TestKey,
} from '@xpscapes/protocol/testing'
import { startNode } from './app.ts'
import { encodeBase64 } from './lib/http.ts'
import { IdentitiesRepo } from './modules/identities/_repo/identities-repo.ts'
import { IdentitiesService } from './modules/identities/_services/identities-service.ts'

const roots: string[] = []
const hour = 3_600_000
const wire = (...entries: Signed[]) =>
  entries.map(({ bytes, signatures }) => ({ bytes: encodeBase64(bytes), signatures }))
const id = (entry: Signed) => recordId('keylog1', entry.bytes)
const recoveryKey = () => testKey('sk-ed25519')

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(hours?: number) {
  const dataDir = mkdtempSync(join(tmpdir(), 'guardian-publication-'))
  roots.push(dataDir)
  const repo = new IdentitiesRepo(dataDir)
  const updated = vi.fn()
  const open = () =>
    new IdentitiesService({
      repo: new IdentitiesRepo(dataDir),
      requireHardware: false,
      onUpdated: updated,
      guardianHoldHours: hours,
    })
  const service = open()
  const guardianLogs = new Map<string, LogState>()
  const signers: TestGuardianSigner[] = []
  const guardians: { entry: Signed; person: string; recovery: TestKey }[] = []
  for (let i = 0; i < 2; i++) {
    const key = testKey()
    const recovery = recoveryKey()
    const entry = await inception([key], [recovery])
    const person = await id(entry)
    const checked = await verifyLog([entry])
    if (checked.status !== 'valid') throw new Error('Invalid test guardian')
    guardianLogs.set(person, checked.state)
    guardians.push({ entry, person, recovery })
    signers.push({ person, keylog: person, keys: [key] })
  }
  const roster = { threshold: 2, members: signers.map((s) => s.person).toSorted() }
  const ownerKey = recoveryKey()
  const first = await inception([testKey()], [ownerKey], undefined, { guardians: roster })
  const nextKey = recoveryKey()
  const recover = () => guardianRotation(first, 1, signers, [testKey()], [nextKey], { guardians: roster })
  const recovered = await recover()
  const tail = await rotation(recovered, 2, nextKey, [testKey()], [recoveryKey()])
  const second = await guardianRotation(recovered, 2, signers, [testKey()], [recoveryKey()])
  const owner = await rotation(first, 1, ownerKey, [testKey()], [recoveryKey()], { guardians: roster })
  const afterOwner = await guardianRotation(owner, 2, signers, [testKey()], [recoveryKey()])
  const registerGuardians = async () => {
    for (const { entry } of guardians) await service.register({ log: wire(entry) })
    updated.mockClear()
  }
  return {
    dataDir,
    service,
    repo,
    open,
    updated,
    person: await id(first),
    first,
    recovered,
    tail,
    second,
    owner,
    afterOwner,
    guardians,
    registerGuardians,
    guardianLogs,
    recover,
  }
}

describe('publishing a guardian recovery', () => {
  it('checks local pins, never a submitted map, and can still verify a pin after a guardian rotates', async () => {
    const { service, first, recovered, guardianLogs, guardians, registerGuardians, person } = await setup()
    const body = { log: wire(first, recovered), guardianLogs }
    await expect(service.register(body)).rejects.toMatchObject({ status: 400 })
    expect(service.guardianNotice(person)).toBeNull()
    await registerGuardians()
    const g = guardians[0]!
    const changed = await rotation(g.entry, 1, g.recovery, [testKey()], [recoveryKey()])
    await service.register({ log: wire(g.entry, changed) })
    await expect(service.register(body)).rejects.toMatchObject({ status: 423 })
    expect(service.get(person)).toBeNull()
    expect(service.list()).toHaveLength(2)
  })

  it('holds the signed prefix through recovery, survives a restart, then rechecks before changing signers', async () => {
    const { service, open, updated, person, first, recovered, tail, registerGuardians } = await setup(72)
    await registerGuardians()
    await service.register({ log: wire(first) })
    updated.mockClear()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const body = { log: wire(first, recovered, tail) }
    const head = await id(recovered)
    const finalAt = new Date(now + 72 * hour).toISOString()
    await expect(service.register(body)).rejects.toMatchObject({
      status: 423,
      details: { pendingGuardianRotation: { head, finalAt } },
    })
    expect((await service.verifyOffered([first, recovered, tail])).status).toBe('cannot-verify')
    const restarted = open()
    expect(restarted.guardianNotice(person)?.pending?.log).toEqual(wire(first, recovered))
    clock.mockReturnValue(now + 72 * hour - 1)
    await expect(restarted.register({ log: wire(first, recovered) })).rejects.toMatchObject({
      status: 423,
      details: { pendingGuardianRotation: { head, finalAt } },
    })
    expect(restarted.get(person)?.head).toBe(person)
    expect(updated).not.toHaveBeenCalled()
    clock.mockReturnValue(now + 72 * hour)
    const bad = wire(first, recovered, tail)
    bad[1]!.signatures = []
    await expect(restarted.register({ log: bad })).rejects.toMatchObject({ status: 400 })
    expect(restarted.get(person)?.head).toBe(person)
    await expect(restarted.register(body)).resolves.toMatchObject({ status: 200 })
    expect((await restarted.verifyStored(person))?.state.head).toBe(await id(tail))
    expect(restarted.guardianNotice(person)).toBeNull()
    expect((await restarted.verifyOffered([first, recovered, tail])).status).toBe('valid')
    await restarted.register(body)
    expect(updated).toHaveBeenCalledExactlyOnceWith(person)
  })

  it('gives a later recovery its own wait even when the first has expired', async () => {
    const { service, person, first, recovered, second, registerGuardians } = await setup()
    await registerGuardians()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    await expect(service.register({ log: wire(first, recovered) })).rejects.toMatchObject({ status: 423 })
    clock.mockReturnValue(now + 48 * hour)
    await expect(service.register({ log: wire(first, recovered, second) })).rejects.toMatchObject({
      status: 423,
      details: { pendingGuardianRotation: { head: await id(second) } },
    })
    expect(service.get(person)).toBeNull()
    clock.mockReturnValue(now + 96 * hour)
    await expect(service.register({ log: wire(first, recovered, second) })).resolves.toMatchObject({ status: 201 })
  })

  it('accepts an ordinary branch after the common recovery has waited, even during a second hold', async () => {
    const { service, person, first, recovered, second, tail, registerGuardians } = await setup()
    await registerGuardians()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    await expect(service.register({ log: wire(first, recovered) })).rejects.toMatchObject({ status: 423 })
    clock.mockReturnValue(now + hour)
    await expect(service.register({ log: wire(first, recovered, second) })).rejects.toMatchObject({ status: 423 })
    await expect(service.register({ log: wire(first, recovered, tail) })).rejects.toMatchObject({ status: 423 })
    clock.mockReturnValue(now + 48 * hour)
    await service.register({ log: wire(first, recovered, tail) })
    expect(service.get(person)?.head).toBe(await id(tail))
    expect(service.guardianNotice(person)?.conflict?.at).toBe(2)
    expect(service.guardianNotice(person)?.pending).toBeNull()
  })

  it('keeps an old fork visible without blocking a later recovery on the owner branch', async () => {
    const { service, person, first, recovered, owner, afterOwner, registerGuardians } = await setup()
    await registerGuardians()
    await service.register({ log: wire(first) })
    await expect(service.register({ log: wire(first, recovered) })).rejects.toMatchObject({ status: 423 })
    await service.register({ log: wire(first, owner) })
    const next = { log: wire(first, owner, afterOwner) }
    await expect(service.register(next)).rejects.toMatchObject({ status: 423 })
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 48 * hour)
    await service.register(next)
    expect(service.get(person)?.head).toBe(await id(afterOwner))
    expect(service.guardianNotice(person)?.conflict?.at).toBe(1)
  })

  it('applies the configured interval when an operator first proposes a conflicting recovery', async () => {
    const { service, first, owner, recovered, person, registerGuardians } = await setup(72)
    await registerGuardians()
    await service.register({ log: wire(first, owner) })
    await expect(service.register({ log: wire(first, recovered) })).rejects.toMatchObject({ status: 409 })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const head = await id(recovered)
    await expect(service.replaceStoredLogFromEvidence(person, head)).rejects.toMatchObject({ status: 423 })
    clock.mockReturnValue(now + 48 * hour)
    await expect(service.replaceStoredLogFromEvidence(person, head)).rejects.toMatchObject({ status: 423 })
    expect(service.get(person)?.head).toBe(await id(owner))
    clock.mockReturnValue(now + 72 * hour)
    await expect(service.replaceStoredLogFromEvidence(person, head)).resolves.toMatchObject({ newHead: head })
    await expect(service.register({ log: wire(first, owner) })).rejects.toMatchObject({ status: 409 })
    expect(service.guardianNotice(person)?.conflict?.at).toBe(1)
  })

  it.each([true, false])(
    'serves a valid owner change and both signed histories, recovery first = %s',
    async (pendingFirst) => {
      const { service, person, first, recovered, tail, owner, registerGuardians } = await setup()
      await registerGuardians()
      await service.register({ log: wire(first) })
      const recovery = { log: wire(first, recovered, tail) }
      if (pendingFirst) await expect(service.register(recovery)).rejects.toMatchObject({ status: 423 })
      await service.register({ log: wire(first, owner) })
      await expect(service.register(recovery)).rejects.toMatchObject({ status: 409 })
      expect(service.get(person)?.head).toBe(await id(owner))
      const notice = service.guardianNotice(person)
      expect(notice?.conflict?.at).toBe(1)
      const copies = [notice?.conflict?.left, notice?.conflict?.right]
      expect(copies).toContainEqual(wire(first, owner))
      expect(copies).toContainEqual(wire(first, recovered))
      expect(notice?.pending).toBeNull()
    },
  )

  it('holds imported histories and operator replacements and refuses a second guardian branch', async () => {
    const { service, first, recovered, tail, person, guardianLogs, registerGuardians, recover } = await setup()
    await registerGuardians()
    const checked = await verifyLog([first, recovered, tail], { guardianLogs })
    if (checked.status !== 'valid') throw new Error('Invalid test recovery')
    await expect(
      service.advanceIfAhead(checked.state, wire(first, recovered, tail), { allowNew: true }),
    ).rejects.toMatchObject({ status: 423 })
    const alternate = await recover()
    await expect(service.register({ log: wire(first, alternate) })).rejects.toMatchObject({ status: 409 })
    expect(service.guardianNotice(person)?.pending?.head).toBe(await id(recovered))
    await expect(service.replaceStoredLogFromEvidence(person, await id(recovered))).rejects.toMatchObject({
      status: 423,
    })
    expect(service.get(person)).toBeNull()
  })

  it('makes a pending recovery discoverable over HTTP without advertising the new devices as active', async () => {
    const { dataDir, service, person, first, recovered, tail, registerGuardians } = await setup()
    await registerGuardians()
    await service.register({ log: wire(first) })
    const node = await startNode({ dataDir, host: '127.0.0.1', port: 0, requireHardware: false, guardianHoldHours: 60 })
    try {
      const path = '/api/v1/identities'
      const read = async (suffix: string) => (await fetch(node.url + suffix)).json()
      const url = path + '/' + encodeURIComponent(person)
      const response = await fetch(node.url + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ log: wire(first, recovered, tail) }),
      })
      expect(response.status).toBe(423)
      const head = await id(recovered)
      expect(await response.json()).toMatchObject({ pendingGuardianRotation: { head, holdHours: 60 } })
      expect(await read(url)).toMatchObject({
        head: person,
        guardianHold: { url: url + '/guardian-hold', pendingHead: head },
      })
      const notice = await read(url + '/guardian-hold')
      expect(notice.pending.log).toEqual(wire(first, recovered))
      expect(notice.pending).not.toHaveProperty('vaultKeyBinding')
    } finally {
      await node.stop()
    }
  })
})
