import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { joinBytes, recordId } from '../../../deps.ts'
import { Person, WORLD_BRANCH, WORLD_PROJECT, change, firstPolicy, firstStep, resolve } from '../../../deps.testing.ts'
import { testEnv, type TestEnv } from '../../../testing.ts'
import { jsonText } from '../../shared/_services/files.ts'
import { ownersFileToJson } from '../_schemas/owners-file.ts'
import {
  OWNERS_NAME,
  conflictText,
  historyRecords,
  offeredLogs,
  ownersFileName,
  readHistory,
  writeOwnersFile,
} from './history.ts'

let t: TestEnv
let root: string
beforeEach(() => {
  t = testEnv()
  root = join(t.dir, 'scape')
  mkdirSync(join(root, 'releases'), { recursive: true })
})
afterEach(() => t.cleanup())

const read = () => readHistory(root, WORLD_PROJECT, WORLD_BRANCH)

/** A (1 of 1) adds C with the change X; A anchors it. */
async function world() {
  const A = await Person.make('A')
  const C = await Person.make('C')
  const s1 = firstStep(await firstPolicy([A], 1))
  const X = await change({ before: s1, owners: [A, C], threshold: 1, from: 0 })
  await A.anchor(X)
  return { A, C, s1, X }
}

describe('the names of the owners files', () => {
  it('name the version and the proposal of a change, and the ID of a resolve', async () => {
    const { s1, X } = await world()
    expect(X.record.joins.length).toBeGreaterThan(0)
    const proposal = joinBytes(X.record)
    const name = await ownersFileName(X.bytes)
    expect(name).toMatch(OWNERS_NAME)
    // The name comes from the change with no joins, so it stays when the joins come.
    expect(name).toBe(`owners-v2-${(await recordId('stmt1', proposal)).slice(6, 18)}.json`)
    expect(await ownersFileName(proposal)).toBe(name)
    const R = await resolve({ before: s1, keep: null, drop: [X.id] })
    expect(await ownersFileName(R.bytes)).toBe(`owners-v2-resolve-${R.id.slice(6, 18)}.json`)
    await expect(ownersFileName(new Uint8Array([1, 2, 3]))).rejects.toThrow('not a change of owners')
  })
})

describe('readHistory and writeOwnersFile', () => {
  it('writes a new file once, replaces it on request, and reads the record and the logs back', async () => {
    const { A, C, X } = await world()
    const name = await writeOwnersFile(root, { record: X.bytes, logs: [A.snap()] }, true)
    await expect(writeOwnersFile(root, { record: X.bytes, logs: [A.snap()] }, true)).rejects.toThrow('there already')
    expect(await writeOwnersFile(root, { record: X.bytes, logs: [A.snap(), C.snap()] }, false)).toBe(name)
    const history = await read()
    expect(history.problems).toEqual([])
    expect(history.entries).toHaveLength(1)
    const [entry] = history.entries
    expect(entry).toMatchObject({ file: name, id: X.id, belongs: true, decoded: { kind: 'change' } })
    expect(entry!.logs.map((item) => item.state.person)).toEqual([A.id, C.id])
    expect(historyRecords(history)).toEqual([X.bytes])
    expect(offeredLogs(history).map((item) => item.source)).toEqual([`releases/${name}`, `releases/${name}`])
  })

  it('offers no log of a file of another branch, of junk or with a name that does not agree, and keeps the record', async () => {
    const { A, C, s1, X } = await world()
    const dev = await change({ before: s1, owners: [A, C], threshold: 1, from: 0, branch: 'dev' })
    const devName = await writeOwnersFile(root, { record: dev.bytes, logs: [C.snap()] }, true)
    const junk = new Uint8Array([0x28, 0x29])
    writeFileSync(
      join(root, 'releases', 'owners-v9-aaaaaaaaaaaa.json'),
      jsonText(ownersFileToJson({ record: junk, logs: [C.snap()] })),
    )
    // The record of X under the name of another proposal.
    writeFileSync(
      join(root, 'releases', 'owners-v2-bbbbbbbbbbbb.json'),
      jsonText(ownersFileToJson({ record: X.bytes, logs: [C.snap()] })),
    )
    const history = await read()
    const byFile = new Map(history.entries.map((entry) => [entry.file, entry]))
    expect(byFile.get(devName)).toMatchObject({ belongs: false, logs: [], problem: 'Its record is for branch dev.' })
    expect(byFile.get('owners-v9-aaaaaaaaaaaa.json')).toMatchObject({
      belongs: false,
      problem: 'Its record is not a change of owners and not a resolve record.',
    })
    expect(byFile.get('owners-v2-bbbbbbbbbbbb.json')).toMatchObject({
      belongs: false,
      problem: 'Its name does not agree with its record.',
    })
    expect(offeredLogs(history)).toEqual([])
    // The walk gets each record: it ignores junk and the records of another branch itself.
    expect(historyRecords(history)).toHaveLength(3)
  })

  it('gives a problem for Git conflict marks, a link, a file over 2 MiB and a file not in the form', async () => {
    const { A, X } = await world()
    const name = await ownersFileName(X.bytes)
    const text = jsonText(ownersFileToJson({ record: X.bytes, logs: [A.snap()] }))
    writeFileSync(join(root, 'releases', name), `<<<<<<< HEAD\n${text}=======\n${text}>>>>>>> theirs\n`)
    writeFileSync(join(t.dir, 'elsewhere.json'), text)
    symlinkSync(join(t.dir, 'elsewhere.json'), join(root, 'releases', 'owners-v3-cccccccccccc.json'))
    writeFileSync(join(root, 'releases', 'owners-v4-dddddddddddd.json'), ' '.repeat(2 * 1024 * 1024 + 1))
    writeFileSync(join(root, 'releases', 'owners-v5-eeeeeeeeeeee.json'), JSON.stringify({ record: 'AAAA' }))
    // A text that is not JSON: the problem names the file, never a word of it (S5).
    writeFileSync(join(root, 'releases', 'owners-v6-ffffffffffff.json'), '{"secret word": nope')
    // Not an owners file name: never read.
    writeFileSync(join(root, 'releases', 'owners-v2.json'), 'junk')
    const history = await read()
    expect(history.entries).toEqual([])
    const problems = new Map(history.problems.map((item) => [item.file, item.reason]))
    expect(problems.get(name)).toBe(conflictText(`releases/${name}`))
    expect(problems.get(name)).toBe(
      `Git could not merge releases/${name}. Take the other side: git checkout --theirs releases/${name}. ` +
        'Then run this command again.',
    )
    expect(problems.get('owners-v3-cccccccccccc.json')).toContain('is not a plain file')
    expect(problems.get('owners-v4-dddddddddddd.json')).toContain('too large')
    expect(problems.get('owners-v5-eeeeeeeeeeee.json')).toContain('The field logs is missing.')
    expect(problems.get('owners-v6-ffffffffffff.json')).toBe(
      'releases/owners-v6-ffffffffffff.json is not an owners file: it is not valid JSON.',
    )
    expect(problems.size).toBe(5)
  })

  it('gives no log of a person with two logs in one file, and no log that is not valid', async () => {
    const { A, C, X } = await world()
    const fork = await C.fork(1)
    await C.append()
    const broken = [{ ...A.snap()[0]!, signatures: [] }]
    await writeOwnersFile(root, { record: X.bytes, logs: [A.snap(), C.snap(), fork, broken] }, true)
    const [entry] = (await read()).entries
    expect(entry!.logs.map((item) => item.state.person)).toEqual([A.id])
    expect(entry!.problem).toContain('A key log of the file is not valid')
  })

  it('refuses a folder with more than 256 owners files before it reads one, and a releases folder that is a link', async () => {
    for (let i = 0; i < 257; i++)
      writeFileSync(join(root, 'releases', `owners-v2-${i.toString(16).padStart(12, '0')}.json`), '{}')
    await expect(read()).rejects.toThrow('more than 256 owners files')
    const other = join(t.dir, 'other')
    mkdirSync(join(other))
    symlinkSync(join(root, 'releases'), join(other, 'releases'))
    await expect(readHistory(other, WORLD_PROJECT, WORLD_BRANCH)).rejects.toThrow('is a symbolic link')
  })
})
