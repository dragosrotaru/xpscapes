import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord, recordId } from '@xpscapes/protocol/record'
import { SUITE_SK_ED25519 } from '@xpscapes/protocol/suites'
import { guardianRotation, inception, rotation, testKey } from '@xpscapes/protocol/testing'
import { VENUE_NAMESPACE } from '@xpscapes/protocol/people/venue'
import { encodeB64 } from './lib/store.ts'
import { IdentityRepo } from './modules/identity/_repo/identity-repo.ts'
import { IdentityService } from './modules/identity/_services/identity-service.ts'
import { ContactsRepo } from './modules/contacts/_repo/contacts-repo.ts'
import { ContactsService } from './modules/contacts/_services/contacts-service.ts'
import { replaceContactLog } from './modules/contacts/_services/replace-contact-log.ts'
import { InboxRepo } from './modules/inbox/_repo/inbox-repo.ts'
import { InboxService } from './modules/inbox/_services/inbox-service.ts'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'xp-recovered-contact-'))
})
afterEach(() => rmSync(home, { force: true, recursive: true }))
const wire = (log: Signed[]) => log.map(({ bytes, signatures }) => ({ bytes: encodeB64(bytes), signatures }))

async function guardian() {
  const key = testKey()
  const entry = await inception([key], [testKey()])
  const person = await recordId('keylog1', entry.bytes)
  return { person, keylog: person, keys: [key], entry }
}

async function scenario() {
  const identity = new IdentityService({
    repo: new IdentityRepo(home),
    signer: {
      sign: async () => {
        throw Error('Unexpected signature request.')
      },
    },
  })
  const repo = new ContactsRepo(home)
  const contacts = new ContactsService({ repo, identity })
  const inbox = new InboxService({ repo: new InboxRepo(home), contacts: repo })
  const guardians = [await guardian(), await guardian()]
  const old = testKey('sk-ed25519')
  const next = testKey('sk-ed25519')
  const recovery = testKey()
  const first = await inception([old], [recovery], [SUITE_SK_ED25519], {
    guardians: { threshold: 2, members: guardians.map((g) => g.person).toSorted() },
  })
  const person = await recordId('keylog1', first.bytes)
  const updated = await guardianRotation(first, 1, guardians, [next], [testKey()], { suites: [SUITE_SK_ED25519] })
  const other = await rotation(first, 1, recovery, [testKey()], [testKey()])
  const original = wire([first])
  const competing = wire([first, other])
  const recovered = wire([first, updated])
  const head = await recordId('keylog1', updated.bytes)
  const path = join(repo.contactsDir, person.slice(8) + '.json')
  const add = (log: typeof original) => contacts.importContact({ displayName: 'Jane', expectedPerson: person, log })
  const saved = await add(original)
  const saveRecovered = () => repo.saveContact({ ...saved, log: recovered, seq: 1, head, devices: [next.publicKey] })
  const saveEvidence = async () => {
    for (const g of guardians) await contacts.importContact({ displayName: 'Guardian', log: wire([g.entry]) })
  }
  const now = new Date()
  const bytes = encodeRecord({
    v: 1,
    kind: 'venue',
    venue: null,
    sequence: 0,
    previous: null,
    curator: person,
    title: 'Weekly picks',
    description: '',
    maxPerAuthor: 1,
    items: [],
    issued: now.toISOString(),
    expires: new Date(now.getTime() + 86400000).toISOString(),
  })
  const statement = {
    recordBytesBase64: encodeB64(bytes),
    signer: { key: next.publicKey, keylog: head, signature: next.sign(bytes, VENUE_NAMESPACE) },
  }
  return { person, path, original, competing, recovered, add, saveRecovered, saveEvidence, head, inbox, statement, now }
}

it('checks a contact with local evidence and refuses a rollback or fork', async () => {
  const { path, original, competing, recovered, add, saveEvidence, head } = await scenario()
  const before = readFileSync(path)
  await expect(add(recovered)).rejects.toMatchObject({ status: 409 })
  expect(readFileSync(path).equals(before)).toBe(true)
  await saveEvidence()
  expect((await add(recovered)).head).toBe(head)
  const accepted = readFileSync(path)
  for (const copy of [original, competing]) {
    await expect(add(copy)).rejects.toMatchObject({ status: 409 })
    expect(readFileSync(path).equals(accepted)).toBe(true)
  }
})

it('keeps a recovered contact when its guardian records are missing', async () => {
  const { path, original, add, saveRecovered } = await scenario()
  saveRecovered()
  const saved = readFileSync(path)
  await expect(add(original)).rejects.toMatchObject({ status: 409 })
  expect(readFileSync(path).equals(saved)).toBe(true)
})

it('checks a curator after recovery and never substitutes a different copy for an unverifiable saved one', async () => {
  const { saveRecovered, saveEvidence, competing, person, inbox, statement, now } = await scenario()
  saveRecovered()
  await expect(inbox.subscribeVenue({ statement, curatorLog: competing, now })).rejects.toMatchObject({ status: 409 })
  await saveEvidence()
  const accepted = await inbox.subscribeVenue({ statement, now })
  expect(accepted.record.curator).toBe(person)
})

it('never replaces an unreadable contact or accepts another curator history in its place', async () => {
  const { path, original, add, inbox, statement, now } = await scenario()
  writeFileSync(path, JSON.stringify({ log: [] }))
  const before = readFileSync(path)
  await expect(add(original)).rejects.toMatchObject({ status: 409 })
  await expect(inbox.subscribeVenue({ statement, curatorLog: original, now })).rejects.toMatchObject({ status: 409 })
  expect(readFileSync(path).equals(before)).toBe(true)
})

it('compares recovered contact and saved branch copies without changing either during a review', async () => {
  const { saveRecovered, saveEvidence, competing, recovered, person, path } = await scenario()
  saveRecovered()
  await saveEvidence()
  const dir = join(home, 'releases', 'iris', 'main')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'logs.json')
  writeFileSync(file, JSON.stringify({ logs: [recovered] }))
  const before = [file, path].map((p) => readFileSync(p))
  const preview = await replaceContactLog(home, { person, log: competing })
  expect(preview).toMatchObject({ applied: false, branches: 1, at: 1 })
  for (const [i, p] of [file, path].entries()) expect(readFileSync(p).equals(before[i]!)).toBe(true)
})
