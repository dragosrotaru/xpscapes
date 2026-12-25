import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { recordId } from '../../../deps.ts'
import { WORLD_BRANCH, WORLD_PROJECT } from '../../../deps.testing.ts'
import { testEnv } from '../../../testing.ts'
import { logFromJson, logToJson } from '../_schemas/keylog.ts'
import { contactFile } from './contacts.ts'
import {
  branchLogsFile,
  identityFiles,
  loadIdentity,
  readBranchLogs,
  replaceBranchLogs,
  saveIdentity,
  writeBranchLogs,
} from './home.ts'

type History = { bytesBase64: string; signatures: string[] }[]
type Scenario = { id: string; log: History; guardianLogs: Record<string, History>; expected: { status: string } }
const path = new URL('../../../../../../packages/protocol/test-vectors/guardian-rotation-v1.json', import.meta.url)
const { cases }: { cases: Scenario[] } = JSON.parse(readFileSync(path, 'utf8'))
const decode = (history: History) =>
  logFromJson(history.map(({ bytesBase64: bytes, signatures }) => ({ bytes, signatures })))

it.each(cases.filter((c) => c.expected.status === 'valid'))(
  'reopens the recovered identity and saved branch offline: $id',
  async (scenario) => {
    const t = testEnv()
    const { home } = t.env
    try {
      const log = decode(scenario.log)
      const person = await recordId('keylog1', log[0]!.bytes)
      const head = await recordId('keylog1', log.at(-1)!.bytes)
      saveIdentity(home, { person, label: 'Jane', primaryKeyPath: join(t.dir, 'unused'), nodes: [] }, log)
      writeBranchLogs(home, WORLD_PROJECT, WORLD_BRANCH, [log])
      const identityPath = identityFiles(home).keylog
      const branchPath = branchLogsFile(home, WORLD_PROJECT, WORLD_BRANCH)
      const before = [identityPath, branchPath].map((p) => readFileSync(p))
      const branch = () => readBranchLogs(home, WORLD_PROJECT, WORLD_BRANCH)
      await expect(loadIdentity(home)).rejects.toMatchObject({ exit: 3 })
      await expect(branch()).rejects.toMatchObject({ exit: 3 })

      mkdirSync(join(home, 'contacts'), { recursive: true })
      const contacts = Object.entries(scenario.guardianLogs)
      for (const [id, entries] of contacts) {
        writeFileSync(
          contactFile(home, id),
          JSON.stringify({ person: id, displayName: 'Guardian', log: logToJson(decode(entries)) }),
        )
      }
      expect((await loadIdentity(home)).state.head).toBe(head)
      expect((await branch())[0]!.state.head).toBe(head)
      expect(existsSync(contactFile(home, person))).toBe(false)
      for (const [id] of contacts) rmSync(contactFile(home, id))
      await expect(loadIdentity(home)).rejects.toMatchObject({ exit: 3 })
      await expect(replaceBranchLogs(home, person, log.slice(0, 1))).rejects.toMatchObject({ exit: 3 })
      for (const [i, p] of [identityPath, branchPath].entries()) expect(readFileSync(p).equals(before[i]!)).toBe(true)
    } finally {
      t.cleanup()
    }
  },
)
