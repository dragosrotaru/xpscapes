import { describe, expect, it } from 'vitest'
import { parseAndCheckNodeRegistry, readRegistryFile } from './registry.ts'

const at = (ms: number) => new Date(Date.UTC(2026, 11, 1) + ms)
const time = (ms: number) => at(ms).toISOString()
const node = {
  nodeKey: 'nodekey1:' + '1'.repeat(64),
  originHint: 'https://ONE.example.org/',
  operator: 'keylog1:' + 'a'.repeat(64),
  roles: ['releases'],
  region: 'ca',
  since: time(100),
  expires: time(300),
}
const next = {
  ...node,
  nodeKey: 'nodekey1:' + '2'.repeat(64),
  originHint: 'https://two.example.org',
  since: time(300),
  expires: time(500),
}
const directory = { v: 1, kind: 'node-registry', sequence: 4, issued: time(0), expires: time(500), nodes: [node, next] }
const bytes = new TextEncoder().encode(JSON.stringify(directory))

describe('signed registry contents', () => {
  it('keeps a future entry in the document but waits until its start and drops it exactly at expiry', () => {
    const early = readRegistryFile(bytes, 4, at(99))
    expect(early.status).toBe('expired')
    expect(early.registry.nodes).toHaveLength(2)
    for (const ms of [100, 299, 300, 499]) {
      const check = readRegistryFile(bytes, 4, at(ms))
      expect(check.status).toBe('active')
      if (check.status !== 'active') throw Error('No active node')
      expect(check.activeNodes.map((n) => n.originHint)).toEqual([
        ms < 300 ? 'https://one.example.org' : next.originHint,
      ])
    }
    expect(readRegistryFile(bytes, 4, at(500)).status).toBe('expired')
  })

  it('rejects a missing file, invalid UTF-8 and a document from another signed sequence', () => {
    expect(() => readRegistryFile(undefined, 4, at(100))).toThrow(/missing/)
    const invalid = bytes.slice()
    invalid[invalid.indexOf(99)] = 255
    expect(() => readRegistryFile(invalid, 4, at(100))).toThrow(/Malformed/)
    expect(() => readRegistryFile(bytes, 5, at(100))).toThrow(/sequence/)
    expect(() => readRegistryFile(bytes, 4, new Date(NaN))).toThrow(/time/)
  })

  it('disallows duplicate keys and invalid lifetimes, even for nodes that have yet to start', () => {
    for (const patch of [
      { nodeKey: node.nodeKey },
      { since: next.expires },
      { expires: time(501) },
      { since: '2026-11-31T00:00:00Z' },
      { since: '2026-12-01T00:00:00' },
      { roles: ['other'] },
      { operator: 'unknown' },
    ])
      expect(() => parseAndCheckNodeRegistry({ ...directory, nodes: [node, { ...next, ...patch }] }, at(100))).toThrow()
    expect(() => parseAndCheckNodeRegistry({ ...directory, expires: time(181 * 86400000) }, at(100))).toThrow(
      /180 days/,
    )
    expect(() => parseAndCheckNodeRegistry({ ...directory, issued: time(1000000) }, at(0))).toThrow(/future/)
  })

  it('uses the common origin rule and keeps server-only HTTP permission explicit', () => {
    const localNetwork = { ...directory, nodes: [{ ...node, originHint: 'http://one.example.org' }] }
    expect(() => parseAndCheckNodeRegistry(localNetwork, at(100))).toThrow(/https/)
    expect(parseAndCheckNodeRegistry(localNetwork, at(100), { allowPlainHttp: true }).status).toBe('active')
    expect(() =>
      parseAndCheckNodeRegistry({ ...directory, nodes: [{ ...node, originHint: 'http://127.1' }] }, at(100)),
    ).toThrow(/IPv4/)
  })
})
