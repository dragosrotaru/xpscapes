import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadIdentity } from '../_repo/home.ts'
import { nodeAddress, readConfig } from './config.ts'

const PERSON = 'keylog1:' + '1'.repeat(64)

describe('the address of a node', () => {
  it('is the origin of the node', () => {
    expect(nodeAddress('https://Node.Example.org/')).toBe('https://node.example.org')
    expect(nodeAddress('https://node.example.org:443')).toBe('https://node.example.org')
    expect(nodeAddress('http://localhost:4180/')).toBe('http://localhost:4180')
  })

  it('refuses a path and tells the person to give the address with no path', () => {
    expect(() => nodeAddress('https://example.org/node')).toThrow(
      'https://example.org/node: The node address must not have a path. Give the address with no path: ' +
        'https://example.org.',
    )
  })

  it('refuses plain http to another computer, a user name, a query and a value that is not a text', () => {
    expect(() => nodeAddress('http://example.org')).toThrow('must use https')
    expect(() => nodeAddress('https://user@example.org')).toThrow('user name')
    expect(() => nodeAddress('https://example.org/?a=1')).toThrow('query')
    expect(() => nodeAddress(42)).toThrow('A node must be a text.')
    expect(() => nodeAddress('')).toThrow('A node must be a text.')
  })

  it('shows a control character of the address as "?"', () => {
    expect(() => nodeAddress('https://example.org\n')).toThrow('https://example.org?: The node address has')
  })
})

describe('the identity configuration', () => {
  const config = {
    person: PERSON,
    label: 'me',
    primaryKeyPath: '/keys/a',
    nodes: ['https://Node.Example.org/'],
  }

  it('keeps the origin of each node', () => {
    expect(readConfig(config).nodes).toEqual(['https://node.example.org'])
  })

  it('refuses a node with a path', () => {
    expect(() => readConfig({ ...config, nodes: ['https://example.org/node'] })).toThrow('no path')
  })

  it('names the file, the address and the change when a node of the file is not valid', () => {
    expect(() => readConfig({ ...config, nodes: ['https://node.example.org/api'] })).toThrow(
      'The list "nodes" of identity/config.json has the address https://node.example.org/api. ' +
        'The node address must not have a path. Give the address with no path: https://node.example.org. ' +
        'Change the address in that file.',
    )
    expect(() => readConfig({ ...config, nodes: [42] })).toThrow(
      'The list "nodes" of identity/config.json has a value that is not a text. Change it in that file.',
    )
  })
})

describe('an identity file with a node address that has a path', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'xps-config-'))
    mkdirSync(join(home, 'identity'))
    writeFileSync(
      join(home, 'identity', 'config.json'),
      JSON.stringify({
        person: PERSON,
        label: 'me',
        primaryKeyPath: '/keys/a',
        nodes: ['https://node.example.org/api'],
      }),
    )
    writeFileSync(join(home, 'identity', 'keylog.json'), '[]')
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('is not loaded, and the message names the folder, the file, the address and the change', async () => {
    await expect(loadIdentity(home)).rejects.toThrow(
      `The identity in ${home} cannot be read: The list "nodes" of identity/config.json has the address ` +
        'https://node.example.org/api. The node address must not have a path. Give the address with no path: ' +
        'https://node.example.org. Change the address in that file.',
    )
  })
})
