import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordId } from '@xpscapes/protocol/record'
import { Person } from '@xpscapes/protocol/rotation/testing'
import type { Signed } from '@xpscapes/protocol/keylog'
import { afterEach, expect, it } from 'vitest'
import { encodeB64 } from './lib/store.ts'
import { ContactsRepo } from './modules/contacts/_repo/contacts-repo.ts'
import { replaceContactLog } from './modules/contacts/_services/replace-contact-log.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
function wire(entry: Signed) {
  return { bytes: encodeB64(entry.bytes), signatures: entry.signatures }
}
async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'xp-contact-history-'))
  homes.push(home)
  const repo = new ContactsRepo(home)
  const jane = await Person.make('Jane')
  const ben = await Person.make('Ben')
  await jane.append()
  const old = jane.snap().map(wire)
  const other = ben.snap().map(wire)
  const candidate = await jane.entryAfter(1, {
    anchors: [{ id: 'stmt1:' + '0'.repeat(64), slot: 'slot1:' + '1'.repeat(64) }],
  })
  const head = await recordId('keylog1', candidate.bytes)
  const input = { person: jane.id, log: [old[0]!, wire(candidate)] }
  const personHex = jane.id.slice(8)
  const saved = {
    person: jane.id,
    personHex,
    displayName: 'Jane',
    head: await jane.head(),
    seq: 1,
    devices: [],
    suites: [],
    log: old,
    trustNote: 'known',
    addedAt: new Date().toISOString(),
  }
  repo.saveContact(saved)
  const branches = ['one', 'two', 'three'].map((branch, i) => {
    const dir = join(home, 'releases', 'iris', branch)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'logs.json')
    writeFileSync(file, JSON.stringify({ logs: i === 2 ? [other] : [other, old] }))
    return file
  })
  return { home, repo, saved, other, input, head, branches }
}

it('requires the exact independently confirmed head and updates each matching branch even without a checkpoint', async () => {
  const { home, repo, saved, other, input, head, branches } = await setup()
  const preview = await replaceContactLog(home, input)
  expect(preview).toMatchObject({
    applied: false,
    at: 1,
    branches: 2,
    old: { entries: [saved.head] },
    next: { entries: [head] },
  })
  expect(repo.getContact(saved.personHex)).toEqual(saved)
  const request = { ...input, confirm: true, review: preview.review }
  await expect(replaceContactLog(home, { ...request, head: saved.head })).rejects.toThrow('full head')
  await expect(replaceContactLog(home, { ...request, head: head.slice(0, -1) })).rejects.toThrow('full head')
  await expect(replaceContactLog(home, { ...input, log: other })).rejects.toThrow('different person')
  expect(repo.getContact(saved.personHex)).toEqual(saved)
  const result = await replaceContactLog(home, { ...request, head })
  expect(result.applied).toBe(true)
  expect(repo.getContact(saved.personHex)).toMatchObject({
    head,
    log: input.log,
    displayName: 'Jane',
    trustNote: 'known',
  })
  for (const [i, file] of branches.entries()) {
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ logs: i === 2 ? [other] : [other, input.log] })
  }
  const archive = readdirSync(repo.contactsDir).find((name) => name.includes('before-replacement'))!
  expect(JSON.parse(readFileSync(join(repo.contactsDir, archive), 'utf8'))).toEqual(saved)
  await expect(replaceContactLog(home, { ...request, head })).rejects.toThrow('histories agree')
})

it('checks every existing file and refuses a changed preview or corrupt copy before any write', async () => {
  const { home, repo, saved, other, input, head, branches } = await setup()
  const preview = await replaceContactLog(home, input)
  const request = { ...input, confirm: true, review: preview.review, head }
  writeFileSync(branches[1]!, JSON.stringify({ logs: [saved.log, other] }))
  await expect(replaceContactLog(home, request)).rejects.toThrow('records changed')
  writeFileSync(branches[2]!, JSON.stringify({ logs: [other, other] }))
  await expect(replaceContactLog(home, request)).rejects.toThrow('two histories')
  expect(repo.getContact(saved.personHex)).toEqual(saved)
  expect(JSON.parse(readFileSync(branches[0]!, 'utf8'))).toEqual({ logs: [other, saved.log] })
  expect(readdirSync(repo.contactsDir)).toHaveLength(1)
})

it('requires a signed history, refuses self and previews a deliberately shorter copy', async () => {
  const { home, saved, input } = await setup()
  const shorter = { ...input, log: saved.log.slice(0, 1) }
  expect(await replaceContactLog(home, shorter)).toMatchObject({ at: 1, next: { count: 1, entries: [] } })
  await expect(
    replaceContactLog(home, { ...input, log: [input.log[0], { ...input.log[1], signatures: [] }] }),
  ).rejects.toThrow()
  new IdentityRepo(home).saveKeylog(saved.log)
  await expect(replaceContactLog(home, input)).rejects.toThrow('own key history')
})
