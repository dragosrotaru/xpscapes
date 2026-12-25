import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { recordId } from '../../deps.ts'
import { guardianRotation, inception, testKey } from '../../deps.testing.ts'
import { logToJson } from '../identity/_schemas/keylog.ts'
import { start } from '../../main.ts'
import { testEnv } from '../../testing.ts'
import { contactFile } from '../identity/_repo/contacts.ts'

type History = { bytesBase64: string; signatures: string[] }[]
type Case = { id: string; log: History; guardianLogs: Record<string, History>; expected: { status: string } }
const path = new URL('../../../../../packages/protocol/test-vectors/guardian-rotation-v1.json', import.meta.url)
const { cases }: { cases: Case[] } = JSON.parse(readFileSync(path, 'utf8'))
const wire = (entries: History) => entries.map(({ bytesBase64: bytes, signatures }) => ({ bytes, signatures }))

const next = () => [testKey('sk-ed25519')]
const roster = (people: { person: string }[]) => ({
  guardians: { threshold: 2, members: people.map((g) => g.person).toSorted() },
})
async function make(guardians?: { person: string }[]) {
  const key = testKey()
  const first = await inception([key], next(), undefined, guardians ? roster(guardians) : {})
  const person = await recordId('keylog1', first.bytes)
  return { first, person, keylog: person, keys: [key] }
}

describe('checking a recovered contact with local guardian histories', () => {
  it('checks the latest pin across approvals and ignores later changes to a guardian', async () => {
    const t = testEnv()
    const { env } = t
    try {
      const others = [await make(), await make()]
      const jane = await make(others)
      const guardians = [jane, await make()]
      const owner = await make(guardians)
      const approval = await guardianRotation(owner.first, 1, guardians, [testKey()], next(), roster(guardians))
      const newDevice = testKey()
      const later = await guardianRotation(jane.first, 1, others, [newDevice], next())
      mkdirSync(join(env.home, 'contacts'), { recursive: true })
      for (const g of [...guardians, ...others]) {
        const log = logToJson(g === jane ? [g.first, later] : [g.first])
        writeFileSync(contactFile(env.home, g.person), JSON.stringify({ displayName: 'Guardian', log }))
      }
      const source = join(t.dir, 'history.json')
      writeFileSync(source, JSON.stringify(logToJson([owner.first, approval])))
      const add = ['contact', 'add', source, '--person', owner.person, '--name', 'Ben']
      expect(await start(add, env)).toBe(0)
      expect(await start(['contact', 'show', owner.person], env)).toBe(0)

      // A second approval needs Jane's recovered device. The pinned prefix itself now needs guardians.
      // Even with those contacts on disk the reader must not start another lookup.
      const newer = [
        { person: jane.person, keylog: await recordId('keylog1', later.bytes), keys: [newDevice] },
        guardians[1]!,
      ]
      const second = await guardianRotation(approval, 2, newer, [testKey()], next())
      const saved = contactFile(env.home, owner.person)
      const before = readFileSync(saved)
      writeFileSync(source, JSON.stringify(logToJson([owner.first, approval, second])))
      expect(await start(add, env)).toBe(3)
      expect(t.takeErr()).toContain('cannot check')
      expect(readFileSync(saved).equals(before)).toBe(true)
    } finally {
      t.cleanup()
    }
  })
  it.each(cases.filter((item) => item.expected.status === 'valid'))('$id', async (item) => {
    const t = testEnv()
    const { env } = t
    const person = await recordId('keylog1', Buffer.from(item.log[0]!.bytesBase64, 'base64'))
    const file = contactFile(env.home, person)
    try {
      const source = join(t.dir, 'history.json')
      writeFileSync(source, JSON.stringify(wire(item.log)))
      const add = ['contact', 'add', source, '--person', person, '--name', 'Jane']
      expect(await start(add, env)).toBe(3)
      expect(t.takeErr()).toContain('cannot check')
      expect(existsSync(file)).toBe(false)
      mkdirSync(join(env.home, 'contacts'), { recursive: true })
      for (const [guardian, entries] of Object.entries(item.guardianLogs)) {
        writeFileSync(
          contactFile(env.home, guardian),
          JSON.stringify({ person: guardian, displayName: 'Guardian', log: wire(entries) }),
        )
      }
      expect(await start(add, env)).toBe(0)
      expect(await start(['contact', 'show', person], env)).toBe(0)
      expect(await start(['contact', 'list'], env)).toBe(0)
      const saved = readFileSync(file)
      const files = Object.keys(item.guardianLogs).map((id) => contactFile(env.home, id))
      // A correctly signed history in another person's file cannot count for that guardian.
      const other = readFileSync(files[0]!)
      for (const f of files) writeFileSync(f, other)
      expect(await start(['contact', 'show', person], env)).toBe(3)
      for (const f of files) rmSync(f)
      expect(await start(['contact', 'list'], env)).toBe(1)
      expect(t.takeOut()).toContain('cannot check')
      expect(readFileSync(file).equals(saved)).toBe(true)
    } finally {
      t.cleanup()
    }
  })
})
