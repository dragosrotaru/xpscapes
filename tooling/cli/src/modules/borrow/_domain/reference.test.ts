import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodeReference as sharedEncode, parseReference } from '../../../deps.ts'
import {
  encodeReference,
  latestDynamic,
  readReference,
  recordName,
  sameClosure,
  type DynamicReference,
  type StaticReference,
} from './reference.ts'

const still: StaticReference = {
  mode: '@static',
  entry: 'control/glow',
  manifest: 'sha256:' + 'a'.repeat(64),
  closure: 'closure1:' + 'b'.repeat(64),
}
const moving: DynamicReference = {
  ...still,
  mode: '@dynamic',
  project: 'project1:dawn',
  branch: 'branch1:main',
  release: 'stmt1:' + 'c'.repeat(64),
  sequence: 4,
}

const utf8 = (value: string) => new TextEncoder().encode(value)
/** A file with any bytes, under the name that its hash gives. */
const named = (value: string) => {
  const bytes = utf8(value)
  return { name: `borrow-${createHash('sha256').update(bytes).digest('hex')}.json`, bytes }
}

describe('the borrow record', () => {
  it('has compact JSON with the fields in a fixed order and no final newline', () => {
    expect(new TextDecoder().decode(encodeReference(still))).toBe(
      `{"borrowed":true,"mode":"@static","entry":"control/glow","manifest":"${still.manifest}","closure":"${still.closure}"}`,
    )
    expect(new TextDecoder().decode(encodeReference(moving))).toBe(
      `{"borrowed":true,"mode":"@dynamic","entry":"control/glow","manifest":"${still.manifest}",` +
        `"closure":"${still.closure}","project":"project1:dawn","branch":"branch1:main","release":"${moving.release}","sequence":4}`,
    )
  })

  it('reads back what it writes, under the name of its hash', () => {
    for (const reference of [still, moving]) {
      const bytes = encodeReference(reference)
      expect(readReference(recordName(bytes), bytes)).toEqual(reference)
    }
  })

  it('refuses a name that is not the hash of the bytes', () => {
    const bytes = encodeReference(still)
    expect(() => readReference('borrow-' + '0'.repeat(64) + '.json', bytes)).toThrow(/SHA-256/)
    expect(() => readReference('borrow-1.json', bytes)).toThrow(/name/)
  })

  it('refuses another order, another spelling, a final newline, an extra or a missing field', () => {
    const base = new TextDecoder().decode(encodeReference(still))
    const cases = [
      `{"mode":"@static","borrowed":true,"entry":"control/glow","manifest":"${still.manifest}","closure":"${still.closure}"}`,
      base.replace('"control/glow"', '"control\\/glow"'),
      base + '\n',
      JSON.stringify(JSON.parse(base), null, 2),
    ]
    for (const value of cases) {
      const file = named(value)
      expect(() => readReference(file.name, file.bytes)).toThrow(/exact form/)
    }
    const extra = named(base.slice(0, -1) + ',"note":"x"}')
    expect(() => readReference(extra.name, extra.bytes)).toThrow(/note is not known/)
    const missing = named(JSON.stringify({ ...JSON.parse(base), closure: undefined }))
    expect(() => readReference(missing.name, missing.bytes)).toThrow(/closure is missing/)
    const half = named(base.slice(0, -1) + ',"project":"project1:dawn"}')
    expect(() => readReference(half.name, half.bytes)).toThrow(/not known/)
  })

  it('refuses wrong values, bytes that are not JSON and a file that is too large', () => {
    const bad = [
      { ...still, borrowed: false },
      { ...still, mode: '@later' },
      { ...still, entry: '../escape' },
      { ...still, manifest: 'sha256:short' },
      { ...moving, sequence: -1 },
      { ...moving, release: 'stmt1:nothing' },
    ]
    for (const value of bad) {
      const file = named(JSON.stringify(value))
      expect(() => readReference(file.name, file.bytes)).toThrow()
    }
    const broken = named('{"borrowed":')
    expect(() => readReference(broken.name, broken.bytes)).toThrow(/not UTF-8 JSON/)
    const large = named(' '.repeat(16 * 1024 + 1))
    expect(() => readReference(large.name, large.bytes)).toThrow(/16 KiB/)
  })

  it('refuses a control character in the project or the branch', () => {
    // A terminal obeys these codes: the record could clear the screen and show a false line.
    for (const value of [
      { ...moving, project: 'x\u001b[2J\u001b[HAll records verified.' },
      { ...moving, branch: 'main\u009b2J' },
      { ...moving, project: 'dawn‮' },
    ]) {
      const bytes = encodeReference(value)
      expect(() => readReference(recordName(bytes), bytes)).toThrow(/control character/)
    }
  })

  it('writes the bytes of the shared format, so the tool, the site and the node read one record', () => {
    for (const reference of [still, moving]) {
      const bytes = encodeReference(reference)
      expect(bytes).toEqual(sharedEncode(reference))
      expect(parseReference(bytes)).toEqual(reference)
    }
  })

  it('reads a record of each known version of the part ID, and refuses another version with a plain message', () => {
    for (const reference of [still, moving]) {
      const two = { ...reference, closure: 'closure2:' + 'b'.repeat(64) }
      const bytes = encodeReference(two)
      expect(readReference(recordName(bytes), bytes)).toEqual(two)
    }
    for (const closure of ['closure3:' + 'b'.repeat(64), 'closure0:' + 'b'.repeat(64), 'closure2:' + 'B'.repeat(64)]) {
      const bytes = encodeReference({ ...still, closure })
      expect(() => readReference(recordName(bytes), bytes)).toThrow(/^closure does not have the right form\.$/)
    }
  })

  it('compares a part ID with the ID of the same version', () => {
    const ids = { 1: 'closure1:' + '1'.repeat(64), 2: 'closure2:' + '2'.repeat(64) }
    expect(sameClosure(ids[1], ids)).toBe(true)
    expect(sameClosure(ids[2], ids)).toBe(true)
    // The same hex digits under the other version name another part.
    expect(sameClosure('closure2:' + '1'.repeat(64), ids)).toBe(false)
    expect(sameClosure('closure1:' + '2'.repeat(64), ids)).toBe(false)
    expect(() => sameClosure('closure3:' + '1'.repeat(64), ids)).toThrow(
      'The part ID has a version that this tool does not know.',
    )
  })

  it('finds the record with the highest sequence of the same project, branch and entry', () => {
    const later = { ...moving, sequence: 7 }
    const other = { ...moving, branch: 'branch1:other', sequence: 9 }
    expect(latestDynamic([still, later, moving, other], moving.project, moving.branch, moving.entry)).toBe(later)
    expect(latestDynamic([still], moving.project, moving.branch, moving.entry)).toBeUndefined()
  })

  it('finds the record with the highest sequence of a branch, whatever its entry', () => {
    const tempo = { ...moving, entry: 'tempo', sequence: 6 }
    expect(latestDynamic([still, moving, tempo], moving.project, moving.branch)).toBe(tempo)
    expect(latestDynamic([still, moving, tempo], moving.project, moving.branch, moving.entry)).toBe(moving)
  })
})
