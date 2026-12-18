/**
 * Offered records never stop a reader (docs/packages/protocol/policy-change.md, `mergeTrust`), also in the trust
 * builder of the CLI: a node or an owners file can name any person in the next policy of a junk change, so these names
 * must not decide how many TRUSTED logs (own log, contacts) go into the trust.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Signed } from '../../../deps.ts'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep } from '../../../deps.testing.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { contactFile } from '../../identity/_repo/contacts.ts'
import { logToJson } from '../../identity/_schemas/keylog.ts'
import { jsonText } from '../../shared/_services/files.ts'
import { folderTrust } from './trust.ts'

let t: TestEnv
beforeEach(() => {
  t = testEnv()
})
afterEach(() => t.cleanup())

function addContact(person: Person, log: readonly Signed[]): void {
  const file = contactFile(t.env.home, person.id)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(
    file,
    jsonText({ person: person.id, personHex: person.id.slice(8), displayName: person.label, log: logToJson(log) }),
  )
}

describe('junk changes that name many contacts (T3)', () => {
  it('does not stop the reader when a node names 80 contacts in the next policies of junk changes', async () => {
    const A = await Person.make('A')
    const first = await firstPolicy([A], 1)
    addContact(A, A.snap())
    const contacts: Person[] = []
    for (let i = 0; i < 80; i++) {
      const p = await Person.make('K' + i)
      contacts.push(p)
      addContact(p, p.snap())
    }
    // Five junk changes of the branch that no owner approved. Each one names 16 contacts as owners.
    const changes: Uint8Array[] = []
    for (let i = 0; i < 5; i++)
      changes.push(
        (
          await change({
            before: firstStep(first),
            owners: contacts.slice(16 * i, 16 * i + 16),
            threshold: 1,
            from: i + 1,
          })
        ).bytes,
      )
    const alone = await folderTrust({
      home: t.env.home,
      identity: undefined,
      project: WORLD_PROJECT,
      branch: WORLD_BRANCH,
      first,
    })
    const folder = await folderTrust({
      home: t.env.home,
      identity: undefined,
      project: WORLD_PROJECT,
      branch: WORLD_BRANCH,
      first,
      node: { source: 'the node https://node.example', changes, logs: [] },
    })
    expect(folder.walk.status).toBe('valid')
    if (folder.walk.status === 'valid' && alone.walk.status === 'valid')
      expect(folder.walk.steps).toEqual(alone.walk.steps)
  }, 240_000)
})
