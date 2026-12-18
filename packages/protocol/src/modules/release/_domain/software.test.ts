import { describe, expect, it } from 'vitest'
import { cliArtifact, readSoftwareFile } from './software.ts'

const now = new Date('2026-12-01T12:00:00.000Z')
const encoder = new TextEncoder()
const index = {
  name: 'xpscapes-cli',
  version: '0.3.0',
  file: 'xpscapes-cli-0.3.0.tgz',
  bytes: 1234,
  sha256: 'b'.repeat(64),
  install: 'ignored',
}
const release = { project: 'software:xpscapes-cli', sequence: 3 }
const artifact = cliArtifact(index)
const document = {
  v: 1,
  kind: 'software-release',
  product: index.name,
  version: index.version,
  sequence: 3,
  issued: now.toISOString(),
  artifacts: [artifact],
}
const read = (values: Record<string, unknown> = {}, date = now) =>
  readSoftwareFile(encoder.encode(JSON.stringify({ ...document, ...values })), release, date)

describe('Software statements inside signed packages', () => {
  it('binds the existing CLI download index and drops commands', () => {
    expect(artifact).toEqual({
      id: 'cli',
      platform: 'node',
      filename: index.file,
      bytes: index.bytes,
      sha256: 'sha256:' + index.sha256,
    })
    expect(read()).toEqual(document)
    for (const patch of [
      { version: '1.0.0' },
      { file: 'other.tgz' },
      { name: 'other' },
      { sha256: 'sha256:' + index.sha256 },
      { bytes: 0 },
    ])
      expect(() => cliArtifact({ ...index, ...patch })).toThrow()
  })
  it('rejects wrong roles, mismatched statements and a future issue time', () => {
    for (const bad of [
      { v: 2 },
      { kind: 'release' },
      { sequence: 4 },
      { product: 'xpscapes-vault' },
      { version: '0.4.0' },
      { issued: 'yesterday' },
      { issued: '2026-11-31T00:00:00.000Z' },
      { issued: '2026-12-01T12:15:00.001Z' },
      { install: 'run' },
    ])
      expect(() => read(bad)).toThrow()
    expect(() => read({}, new Date(NaN))).toThrow()
    expect(() =>
      readSoftwareFile(encoder.encode(JSON.stringify(document)), { ...release, project: index.name }, now),
    ).toThrow()
    expect(read({ issued: '2026-12-01T12:15:00.000Z' }).sequence).toBe(3)
  })
  it('refuses ambiguous files, wrong digests, sizes, paths, extra fields and URLs', () => {
    for (const patch of [
      { filename: '../bad' },
      { id: 'installer' },
      { platform: 'wrong' },
      { sha256: index.sha256 },
      { sha256: artifact.sha256.toUpperCase() },
      { bytes: 0 },
      { bytes: '1234' },
      { bytes: 1.5 },
      { bytes: Number.MAX_SAFE_INTEGER + 1 },
      { url: 'https://example.org' },
    ])
      expect(() => read({ artifacts: [{ ...artifact, ...patch }] })).toThrow()
    for (const artifacts of [
      [],
      Array(65).fill(artifact),
      [artifact, { ...artifact, filename: 'other.tgz' }],
      [artifact, { ...artifact, id: 'second', filename: index.file.toUpperCase() }],
    ])
      expect(() => read({ artifacts })).toThrow()
  })
  it('bounds input and rejects malformed UTF-8', () => {
    for (const file of [undefined, new Uint8Array(65537), new Uint8Array([255]), encoder.encode('[')])
      expect(() => readSoftwareFile(file, release, now)).toThrow()
  })
})
