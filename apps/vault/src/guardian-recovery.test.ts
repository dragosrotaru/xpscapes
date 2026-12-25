import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { guardianRotation, inception, rotation, testKey } from '@xpscapes/protocol/testing'
import type { Signed } from '@xpscapes/protocol/keylog'
import { encodeB64 } from './lib/store.ts'
import { recordId } from '@xpscapes/protocol/record'
import { decodeWireLog } from './modules/identity/_domain/identity.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'

type History = { bytesBase64: string; signatures: string[] }[]
type Scenario = { id: string; log: History; guardianLogs: Record<string, History>; expected: { status: string } }
const vectorFile = new URL('../../../packages/protocol/test-vectors/guardian-rotation-v1.json', import.meta.url)
const { cases }: { cases: Scenario[] } = JSON.parse(readFileSync(vectorFile, 'utf8'))
const wire = (log: History) => log.map(({ bytesBase64: bytes, signatures }) => ({ bytes, signatures }))
const valid = cases.filter((c) => c.expected.status === 'valid')
const sign = vi.fn(async () => {
  throw new Error('No signing during a read.')
})
let home: string
let repo: IdentityRepo
let service: IdentityService
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xp-recovered-'))
  repo = new IdentityRepo(home)
  service = new IdentityService({ repo, signer: { sign } })
})
afterEach(() => rmSync(home, { force: true, recursive: true }))

function saveHistories(scenario: Scenario) {
  mkdirSync(join(home, 'contacts'), { recursive: true })
  return Object.entries(scenario.guardianLogs).map(([person, entries]) => {
    const path = join(home, 'contacts', person.slice('keylog1:'.length) + '.json')
    writeFileSync(path, JSON.stringify({ person, displayName: 'Guardian', log: wire(entries) }))
    return path
  })
}

const toWire = (log: Signed[]) => log.map(({ bytes, signatures }) => ({ bytes: encodeB64(bytes), signatures }))

async function competingCopies() {
  mkdirSync(join(home, 'contacts'))
  async function guardian() {
    const key = testKey()
    const entry = await inception([key], [testKey()])
    const person = await recordId('keylog1', entry.bytes)
    writeFileSync(
      join(home, 'contacts', person.slice('keylog1:'.length) + '.json'),
      JSON.stringify({ person, log: toWire([entry]) }),
    )
    return { person, keylog: person, keys: [key] }
  }
  const group = [await guardian(), await guardian()]
  const old = testKey()
  const next = testKey()
  const recovery = testKey()
  const first = await inception([old], [recovery], undefined, {
    guardians: { threshold: 2, members: group.map((g) => g.person).toSorted() },
  })
  const kept = await rotation(first, 1, recovery, [testKey()], [testKey()])
  const changed = await guardianRotation(first, 1, group, [next], [testKey()])
  const initial = toWire([first])
  const recovered = toWire([first, changed])
  const owner = toWire([first, kept])
  const path = join(home, 'test-device')
  await service.saveIdentity({ log: initial, primaryKeyPath: path })
  return { owner, recovered, initial, old, next, path }
}

it('preserves a completed recovery when an earlier or competing copy is imported', async () => {
  const { initial, owner, recovered } = await competingCopies()
  const saved = await service.saveIdentity({ log: recovered })
  for (const log of [initial, owner]) {
    await expect(service.saveIdentity({ log })).rejects.toMatchObject({ status: 409 })
    expect((await service.status()).head).toBe(saved.head)
  }
})

it('rechecks the saved copy when a competing writer moves it during verification', async () => {
  const { owner, recovered } = await competingCopies()
  const read = repo.readKeylog.bind(repo)
  vi.spyOn(repo, 'readKeylog').mockImplementationOnce(() => {
    const current = read()
    repo.saveKeylog(owner)
    return current
  })
  await expect(service.saveIdentity({ log: recovered })).rejects.toMatchObject({ status: 409 })
  expect(JSON.stringify(repo.readKeylog()) === JSON.stringify(owner)).toBe(true)
})

it('does not accept both competing imports starting at the same head', async () => {
  const { owner, recovered } = await competingCopies()
  const results = await Promise.allSettled([owner, recovered].map((log) => service.saveIdentity({ log })))
  expect(results.filter((result) => result.status === 'fulfilled').length).toBe(1)
  const refused = results.find((result) => result.status === 'rejected')
  expect(refused).toMatchObject({ reason: { status: 409 } })
})

it('refuses a removed device of the same type both before signing and on signer return', async () => {
  const { recovered, old, next, path } = await competingCopies()
  await service.saveIdentity({ log: recovered })
  const signer = vi.fn(async () => ({ key: old.publicKey, signature: 'unused' }))
  const local = new IdentityService({ repo, signer: { sign: signer } })
  const attempt = () => local.signAsSelf(new Uint8Array([1]), 'test')
  writeFileSync(path + '.pub', old.publicKey)
  await expect(attempt()).rejects.toMatchObject({ status: 403 })
  expect(signer).not.toHaveBeenCalled()
  writeFileSync(path + '.pub', next.publicKey)
  await expect(attempt()).rejects.toMatchObject({ status: 403 })
  expect(signer).toHaveBeenCalledTimes(1)
  signer.mockResolvedValue({ key: next.publicKey, signature: 'unused' })
  expect((await attempt()).key === next.publicKey).toBe(true)
})

it('does not return a signature if a recovery completes during the device prompt', async () => {
  const { old, recovered } = await competingCopies()
  const local = new IdentityService({
    repo,
    signer: {
      sign: async () => {
        repo.saveKeylog(recovered)
        return { key: old.publicKey, signature: 'unused' }
      },
    },
  })
  await expect(local.signAsSelf(new Uint8Array([1]), 'test')).rejects.toMatchObject({ status: 409 })
})

it.each(valid)('can reopen a recovered CLI identity with local guardian records: $id', async (scenario) => {
  const log = wire(scenario.log)
  const decoded = decodeWireLog(log)
  const person = await recordId('keylog1', decoded[0]!.bytes)
  const head = await recordId('keylog1', decoded.at(-1)!.bytes)
  repo.saveKeylog(log)
  repo.saveConfig({ version: 1, person, primaryKeyPath: join(home, 'unused') })
  const path = join(home, 'identity', 'keylog.json')
  const before = readFileSync(path)
  const paths = saveHistories(scenario)
  const result = await service.status()
  expect(result.person).toBe(person)
  expect(result.head).toBe(head)
  expect(sign).not.toHaveBeenCalled()
  for (const file of paths) rmSync(file)
  await expect(service.status()).rejects.toMatchObject({ status: 409 })
  expect(readFileSync(path).equals(before)).toBe(true)
})

it('requires local evidence on import even if the caller supplies guardian logs', async () => {
  const scenario = valid[0]!
  const input = { log: wire(scenario.log), guardianLogs: scenario.guardianLogs }
  await expect(service.saveIdentity(input)).rejects.toMatchObject({ status: 409 })
  expect(repo.readKeylog()).toBeNull()
  saveHistories(scenario)
  const saved = await service.saveIdentity(input)
  expect(saved.head).toBe((await service.status()).head)
})
