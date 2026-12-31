import test from 'node:test'
import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { NODE_KEY } from './liveness.ts'
import { OFFICIAL_NODES, findOfficialNode } from './official-nodes.ts'

test('OFFICIAL_NODES lists Ulysses and Odysseus with valid HTTPS origins and pinned nodekey1 keys', () => {
  equal(OFFICIAL_NODES.length, 2)
  deepEqual(
    OFFICIAL_NODES.map((node) => node.name),
    ['Ulysses', 'Odysseus'],
  )
  deepEqual(
    OFFICIAL_NODES.map((node) => node.origin),
    ['https://ulysses.xpscapes.net', 'https://odysseus.xpscapes.org'],
  )

  const seenOrigins = new Set()
  const seenKeys = new Set()
  for (const node of OFFICIAL_NODES) {
    ok(node.origin.startsWith('https://'), `${node.name} origin must use HTTPS`)
    match(node.nodeKey, NODE_KEY, `${node.name} nodeKey must match nodekey1:<64 hex>`)
    ok(node.region.length > 0, `${node.name} region must be non-empty`)
    ok(node.description.length > 0, `${node.name} description must be non-empty`)
    equal(seenOrigins.has(node.origin), false, `duplicate origin ${node.origin}`)
    equal(seenKeys.has(node.nodeKey), false, `duplicate nodeKey ${node.nodeKey}`)
    seenOrigins.add(node.origin)
    seenKeys.add(node.nodeKey)
  }
})

test('findOfficialNode matches official origins case-insensitively and ignores trailing slashes', () => {
  equal(findOfficialNode('https://ulysses.xpscapes.net')?.name, 'Ulysses')
  equal(findOfficialNode('https://ODYSSEUS.XPSCAPES.ORG///')?.name, 'Odysseus')
  equal(findOfficialNode('https://node.example.org'), undefined)
})
