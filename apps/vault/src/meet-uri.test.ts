import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { deflateRawSync } from 'node:zlib'
import { verifyLog, type Signed } from '@xpscapes/protocol/keylog'
import { encodeRecord } from '@xpscapes/protocol/record'
import { inception, rotation, testKey, type TestKey } from '@xpscapes/protocol/testing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startNode, type RunningNode } from '../../node/src/app.ts'
import { startVaultApp, type RunningVaultApp } from './app.ts'
import type { SignerAdapter } from './lib/signer.ts'
import { encodeB64 } from './lib/store.ts'
import {
  computeMeetPinHash,
  computeVaultKeyBindingId,
  encodeBase32NoPad,
  encodeMeetUri,
  encodeReceiptUri,
  parseMeetUri,
  parseReceiptUri,
  RECEIPT_URI_PREFIX,
} from './modules/contacts/_domain/meet-uri.ts'
import type { VaultKeyBinding } from './modules/vault/_domain/key-binding.ts'

vi.setConfig({ testTimeout: 20_000 })

const toWire = (log: readonly Signed[]) => log.map((e) => ({ bytes: encodeB64(e.bytes), signatures: e.signatures }))

function makeSigner(key: TestKey): SignerAdapter {
  return {
    async sign({ bytes, namespace }) {
      return { key: key.publicKey, signature: key.sign(bytes, namespace) }
    },
  }
}

async function authedPost(app: RunningVaultApp, path: string, body: unknown, vaultSession?: string) {
  return fetch(`${app.url}${path}`, {
    method: 'POST',
    headers: {
      Origin: app.url,
      'X-XP-Token': app.csrfToken,
      ...(vaultSession ? { 'X-XP-Vault-Session': vaultSession } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

function qrMaskBit(m: number, x: number, y: number): boolean {
  switch (m) {
    case 0:
      return (x + y) % 2 === 0
    case 1:
      return y % 2 === 0
    case 2:
      return x % 3 === 0
    case 3:
      return (x + y) % 3 === 0
    case 4:
      return ((y >>> 1) + Math.floor(x / 3)) % 2 === 0
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  }
}

function qrGfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

// Independent ISO/IEC 18004 QR matrix decoder & Reed-Solomon zero-syndrome verifier for test proof.
function verifyAndDecodeQrMatrix(qr: { version: number; size: number; mask: number; modules: Uint8Array }): string {
  const { version: ver, size, mask, modules } = qr
  const EC_M = [
    0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ]
  const NB_M = [
    0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33,
    35, 37, 38, 40, 43, 45, 47, 49,
  ]
  const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

  // 1. Check dark module, format bits (BCH(15,5) ^ 0x5412), and version bits (BCH(18,6) when ver >= 7)
  expect(modules[(size - 8) * size + 8]).toBe(1)
  let rem = mask
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  const expectedFmt = ((mask << 10) | rem) ^ 0x5412
  let readFmt1 = 0
  for (let i = 0; i <= 5; i++) readFmt1 |= modules[i * size + 8]! << i
  readFmt1 |= modules[7 * size + 8]! << 6
  readFmt1 |= modules[8 * size + 8]! << 7
  readFmt1 |= modules[8 * size + 7]! << 8
  for (let i = 9; i < 15; i++) readFmt1 |= modules[8 * size + (14 - i)]! << i
  expect(readFmt1).toBe(expectedFmt)
  if (ver >= 7) {
    let vrem = ver
    for (let i = 0; i < 12; i++) vrem = (vrem << 1) ^ ((vrem >>> 11) * 0x1f25)
    const expectedVerBits = (ver << 12) | vrem
    let readVerBl = 0
    let readVerTr = 0
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      readVerBl |= modules[a * size + b]! << i
      readVerTr |= modules[b * size + a]! << i
    }
    expect(readVerBl).toBe(expectedVerBits)
    expect(readVerTr).toBe(expectedVerBits)
  }

  // 2. Reconstruct function module bitmap
  const isFunc = new Uint8Array(size * size)
  const mark = (x: number, y: number) => {
    if (x >= 0 && y >= 0 && x < size && y < size) isFunc[y * size + x] = 1
  }
  for (let i = 0; i < size; i++) {
    mark(6, i)
    mark(i, 6)
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) mark(cx + dx, cy + dy)
  }
  if (ver >= 2) {
    const count = Math.floor(ver / 7) + 2
    const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2
    const coords = [6]
    for (let p = size - 7; coords.length < count; p -= step) coords.splice(1, 0, p)
    for (let i = 0; i < coords.length; i++) {
      for (let j = 0; j < coords.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === coords.length - 1) || (i === coords.length - 1 && j === 0)) {
          continue
        }
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(coords[i]! + dx, coords[j]! + dy)
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    mark(8, i)
    mark(i, 8)
  }
  for (let i = 0; i < 8; i++) {
    mark(size - 1 - i, 8)
    mark(8, size - 1 - i)
  }
  if (ver >= 7) {
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      mark(b, a)
      mark(a, b)
    }
  }

  // 3. Unmask & extract zigzag codewords
  const rawBits: number[] = []
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const x = right - j
        if (!isFunc[y * size + x]) {
          const bit = modules[y * size + x]! ^ (qrMaskBit(mask, x, y) ? 1 : 0)
          rawBits.push(bit)
        }
      }
    }
  }
  const totalCw = rawBits.length >>> 3
  const cw = new Uint8Array(totalCw)
  for (let i = 0; i < totalCw; i++) {
    let b = 0
    for (let k = 0; k < 8; k++) b = (b << 1) | rawBits[i * 8 + k]!
    cw[i] = b
  }

  // 4. De-interleave & verify GF(256) Reed-Solomon syndromes === 0 for every block
  const ecLen = EC_M[ver]!
  const numBlocks = NB_M[ver]!
  const numLong = totalCw % numBlocks
  const numShort = numBlocks - numLong
  const shortData = Math.floor(totalCw / numBlocks) - ecLen
  const dataBlocks: number[][] = Array.from({ length: numBlocks }, () => [])
  const eccBlocks: number[][] = Array.from({ length: numBlocks }, () => [])
  let idx = 0
  for (let i = 0; i <= shortData; i++) {
    for (let b = 0; b < numBlocks; b++) {
      if (i < shortData || b >= numShort) dataBlocks[b]!.push(cw[idx++]!)
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (let b = 0; b < numBlocks; b++) eccBlocks[b]!.push(cw[idx++]!)
  }
  for (let b = 0; b < numBlocks; b++) {
    const poly = [...dataBlocks[b]!, ...eccBlocks[b]!]
    let root = 1
    for (let r = 0; r < ecLen; r++) {
      let acc = 0
      for (const coeff of poly) acc = qrGfMul(acc, root) ^ coeff
      expect(acc).toBe(0)
      root = qrGfMul(root, 0x02)
    }
  }

  // 5. Decode data bit stream
  const dataBytes = Uint8Array.from(dataBlocks.flat())
  let bitPos = 0
  const readBits = (n: number): number => {
    let val = 0
    for (let i = 0; i < n; i++) {
      val = (val << 1) | ((dataBytes[bitPos >>> 3]! >>> (7 - (bitPos & 7))) & 1)
      bitPos++
    }
    return val
  }
  const mode = readBits(4)
  if (mode === 2) {
    const count = readBits(ver <= 9 ? 9 : ver <= 26 ? 11 : 13)
    let out = ''
    for (let i = 0; i + 1 < count; i += 2) {
      const pair = readBits(11)
      out += ALNUM[Math.floor(pair / 45)]! + ALNUM[pair % 45]!
    }
    if (count % 2 === 1) out += ALNUM[readBits(6)]!
    return out
  }
  if (mode === 4) {
    const count = readBits(ver <= 9 ? 8 : 16)
    const out = new Uint8Array(count)
    for (let i = 0; i < count; i++) out[i] = readBits(8)
    return new TextDecoder('utf-8', { fatal: true }).decode(out)
  }
  throw new Error(`Unexpected QR mode ${mode}`)
}

describe('Milestone 2: Casual UX Meet URI (UX-13/UX-14), Offline Compact Receipt, and Zero-CDN SVG QR', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xps-meet-uri-'))
  let node: RunningNode
  let aliceVault: RunningVaultApp
  let bobVault: RunningVaultApp
  let aliceSk: TestKey
  let aliceNextSk: TestKey
  let bobSk: TestKey
  let aliceLog: Signed[]
  let bobLog: Signed[]
  let alicePerson: string
  let aliceHead: string
  let bobPerson: string

  beforeAll(async () => {
    node = await startNode({
      dataDir: join(workDir, 'node-data'),
      host: '127.0.0.1',
      port: 0,
      requireHardware: true,
    })

    aliceSk = testKey('sk-ed25519')
    aliceNextSk = testKey('sk-ed25519')
    bobSk = testKey('sk-ed25519')

    aliceLog = [await inception([aliceSk], [aliceNextSk], ['sk-ssh-ed25519@openssh.com'])]
    bobLog = [await inception([bobSk], [testKey('sk-ed25519')], ['sk-ssh-ed25519@openssh.com'])]

    const va = await verifyLog(aliceLog)
    const vb = await verifyLog(bobLog)
    if (va.status !== 'valid' || vb.status !== 'valid') throw new Error('Test logs invalid.')
    alicePerson = va.state.person
    aliceHead = va.state.head
    bobPerson = vb.state.person

    aliceVault = await startVaultApp({
      homeDir: join(workDir, 'alice-home'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(aliceSk),
      scryptN: 1024,
    })
    bobVault = await startVaultApp({
      homeDir: join(workDir, 'bob-home'),
      host: '127.0.0.1',
      port: 0,
      signer: makeSigner(bobSk),
      scryptN: 1024,
    })

    expect(
      (
        await authedPost(aliceVault, '/api/identity/import', {
          log: toWire(aliceLog),
          displayName: 'Alice',
          defaultNode: node.url,
          primaryKeyPath: '/virtual/alice_sk',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await authedPost(bobVault, '/api/identity/import', {
          log: toWire(bobLog),
          displayName: 'Bob',
          defaultNode: node.url,
          primaryKeyPath: '/virtual/bob_sk',
        })
      ).status,
    ).toBe(200)

    // Initialize Alice's PQ vault and hardware-sign her vaultKeyBinding card before registering on the node
    expect(
      (
        await authedPost(aliceVault, '/api/vault/setup', {
          primarySecret: 'alice-primary-pass-1',
          recoverySecret: 'alice-recovery-pass-2',
        })
      ).status,
    ).toBe(201)
    expect((await authedPost(aliceVault, '/api/identity/card/sign', {})).status).toBe(200)
    expect((await authedPost(aliceVault, '/api/identity/register-node', { nodeUrl: node.url })).status).toBe(200)
    expect((await authedPost(bobVault, '/api/identity/register-node', { nodeUrl: node.url })).status).toBe(200)
  })

  afterAll(async () => {
    await Promise.all([node?.stop(), aliceVault?.stop(), bobVault?.stop()])
    rmSync(workDir, { recursive: true, force: true })
  })

  it('computes canonical UX-13 pin hash, round-trips Tier 1 Meet URI, and validates bounds', () => {
    const expectedNull = createHash('sha256')
      .update('xpscapes:meet-pin@1\0', 'utf8')
      .update(
        encodeRecord({
          v: 1,
          kind: 'meet-pin',
          person: alicePerson,
          head: aliceHead,
          vaultKeyId: null,
          bindingId: null,
        }),
      )
      .digest('base64url')
    expect(computeMeetPinHash({ person: alicePerson, head: aliceHead })).toBe(expectedNull)
    expect(expectedNull).toHaveLength(43)

    const vaultKeyId = 'vaultkey1:0123456789abcdef0123456789abcdef'
    const bindingId = 'stmt1:' + 'ab'.repeat(32)
    const expectedBound = createHash('sha256')
      .update('xpscapes:meet-pin@1\0', 'utf8')
      .update(
        encodeRecord({
          v: 1,
          kind: 'meet-pin',
          person: alicePerson,
          head: aliceHead,
          vaultKeyId,
          bindingId,
        }),
      )
      .digest('base64url')
    expect(computeMeetPinHash({ person: alicePerson, head: aliceHead, vaultKeyId, bindingId })).toBe(expectedBound)
    expect(expectedBound).not.toBe(expectedNull)

    const uri = encodeMeetUri({
      person: alicePerson,
      pinHash: expectedBound,
      nodeOrigin: 'https://node.example.org/',
      displayName: 'Alice Studio',
    })
    expect(uri.startsWith('xpscapes://meet?p=')).toBe(true)

    const parsed = parseMeetUri(uri)
    expect(parsed).toEqual({
      kind: 'meet',
      person: alicePerson,
      personHex: alicePerson.slice('keylog1:'.length),
      pinHash: expectedBound,
      nodeOrigin: 'https://node.example.org',
      displayName: 'Alice Studio',
    })

    // Exact 64 UTF-8 byte boundary succeeds; 65 UTF-8 bytes fails
    const exact64 = 'a'.repeat(64)
    expect(
      parseMeetUri(
        encodeMeetUri({
          person: alicePerson,
          pinHash: expectedBound,
          nodeOrigin: 'https://node.example.org',
          displayName: exact64,
        }),
      ).displayName,
    ).toBe(exact64)

    expect(() =>
      encodeMeetUri({
        person: alicePerson,
        pinHash: expectedBound,
        nodeOrigin: 'https://node.example.org',
        displayName: 'a'.repeat(65),
      }),
    ).toThrow(/64 UTF-8 bytes/)

    // Multi-byte UTF-8 > 64 bytes (22 x 3-byte chars = 66 bytes) must be rejected
    expect(() =>
      parseMeetUri(
        `xpscapes://meet?p=${Buffer.from(alicePerson.slice(8), 'hex').toString('base64url')}&h=${expectedBound}&n=${encodeURIComponent('https://node.example.org')}&d=${encodeURIComponent('あ'.repeat(22))}`,
      ),
    ).toThrow(/64 UTF-8 bytes/)

    // Non-https non-loopback node origin, wrong p length, wrong h length must be rejected
    expect(() =>
      parseMeetUri(
        `xpscapes://meet?p=${Buffer.from(alicePerson.slice(8), 'hex').toString('base64url')}&h=${expectedBound}&n=${encodeURIComponent('http://evil.example')}`,
      ),
    ).toThrow()
    expect(() =>
      parseMeetUri(`xpscapes://meet?p=short&h=${expectedBound}&n=${encodeURIComponent('https://node.example.org')}`),
    ).toThrow()
    expect(() =>
      parseMeetUri(
        `xpscapes://meet?p=${Buffer.from(alicePerson.slice(8), 'hex').toString('base64url')}&h=short&n=${encodeURIComponent('https://node.example.org')}`,
      ),
    ).toThrow()
  })

  it('enforces UX-13 canonical pin verification on import-meet-uri and returns 409 on vaultKeyId, bindingId, or head tampering', async () => {
    const meetRes = await fetch(`${aliceVault.url}/api/identity/meet-uri`)
    expect(meetRes.status).toBe(200)
    const meet = (await meetRes.json()) as {
      uri: string
      person: string
      head: string
      pinHash: string
      nodeOrigin: string
      displayName: string
      vaultKeyId: string | null
      bindingId: string | null
    }
    expect(meet.person).toBe(alicePerson)
    expect(meet.head).toBe(aliceHead)
    expect(meet.nodeOrigin).toBe(node.url)
    expect(meet.displayName).toBe('Alice')
    expect(meet.vaultKeyId).toMatch(/^vaultkey1:[0-9a-f]{32}$/)
    expect(meet.bindingId).toMatch(/^stmt1:[0-9a-f]{64}$/)
    expect(meet.pinHash).toBe(
      computeMeetPinHash({
        person: meet.person,
        head: meet.head,
        vaultKeyId: meet.vaultKeyId,
        bindingId: meet.bindingId,
      }),
    )

    // 1. Tampering vaultKeyId -> 409 Conflict (and contact is NOT saved!)
    const tamperedVaultKeyUri = encodeMeetUri({
      person: meet.person,
      pinHash: computeMeetPinHash({
        person: meet.person,
        head: meet.head,
        vaultKeyId: 'vaultkey1:' + '0'.repeat(32),
        bindingId: meet.bindingId,
      }),
      nodeOrigin: meet.nodeOrigin,
      displayName: 'Alice',
    })
    const resBadVk = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
      uri: tamperedVaultKeyUri,
      confirmed: true,
    })
    expect(resBadVk.status).toBe(409)

    // 2. Tampering bindingId -> 409 Conflict
    const tamperedBindingUri = encodeMeetUri({
      person: meet.person,
      pinHash: computeMeetPinHash({
        person: meet.person,
        head: meet.head,
        vaultKeyId: meet.vaultKeyId,
        bindingId: 'stmt1:' + 'f'.repeat(64),
      }),
      nodeOrigin: meet.nodeOrigin,
      displayName: 'Alice',
    })
    const resBadBind = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
      uri: tamperedBindingUri,
      confirmed: true,
    })
    expect(resBadBind.status).toBe(409)

    // 3. Tampering head -> 409 Conflict
    const tamperedHeadUri = encodeMeetUri({
      person: meet.person,
      pinHash: computeMeetPinHash({
        person: meet.person,
        head: 'keylog1:' + '1'.repeat(64),
        vaultKeyId: meet.vaultKeyId,
        bindingId: meet.bindingId,
      }),
      nodeOrigin: meet.nodeOrigin,
      displayName: 'Alice',
    })
    const resBadHead = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
      uri: tamperedHeadUri,
      confirmed: true,
    })
    expect(resBadHead.status).toBe(409)

    // 4. Rogue node stripping Alice's signed PQ vaultKeyBinding (downgrade attack) -> 409 Conflict
    const rogueServer = createServer((_req, res) => {
      const payload = Buffer.from(JSON.stringify({ log: toWire(aliceLog) }), 'utf8')
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.byteLength })
      res.end(payload)
    })
    await new Promise<void>((resolve) => rogueServer.listen(0, '127.0.0.1', resolve))
    const roguePort = (rogueServer.address() as AddressInfo).port
    try {
      const rogueUri = encodeMeetUri({
        person: meet.person,
        pinHash: meet.pinHash,
        nodeOrigin: `http://127.0.0.1:${roguePort}`,
        displayName: 'Alice',
      })
      const downgradeRes = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
        uri: rogueUri,
        confirmed: true,
      })
      expect(downgradeRes.status).toBe(409)
    } finally {
      await new Promise<void>((resolve, reject) => rogueServer.close((err) => (err ? reject(err) : resolve())))
    }

    // Confirm Bob still has 0 saved contacts after all failed pin attempts
    const beforeContacts = (await (await fetch(`${bobVault.url}/api/contacts`)).json()) as { contacts: unknown[] }
    expect(beforeContacts.contacts).toHaveLength(0)

    // 5. Genuine Meet URI import after confirmation -> 201 and pins Alice's PQ vault key!
    const okRes = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
      uri: meet.uri,
      confirmed: true,
    })
    expect(okRes.status).toBe(201)
    const okData = (await okRes.json()) as {
      kind: string
      pinVerified: boolean
      contact: { person: string; displayName: string; vaultPublicKey?: { id: string } }
    }
    expect(okData.kind).toBe('meet')
    expect(okData.pinVerified).toBe(true)
    expect(okData.contact.person).toBe(alicePerson)
    expect(okData.contact.displayName).toBe('Alice')
    expect(okData.contact.vaultPublicKey?.id).toBe(meet.vaultKeyId)

    // 6. Rollback attack after rotation: URI pins seq-1 rotated head, rogue node serves only seq-0 -> 409
    const rotatedEntry = await rotation(aliceLog[0]!, 1, aliceNextSk, [aliceSk], [testKey('sk-ed25519')], {
      suites: ['sk-ssh-ed25519@openssh.com'],
    })
    const rotatedCheck = await verifyLog([...aliceLog, rotatedEntry])
    expect(rotatedCheck.status).toBe('valid')
    if (rotatedCheck.status !== 'valid') throw new Error('Expected rotated log valid')
    const rollbackServer = createServer((_req, res) => {
      const payload = Buffer.from(JSON.stringify({ log: toWire(aliceLog) }), 'utf8')
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.byteLength })
      res.end(payload)
    })
    await new Promise<void>((resolve) => rollbackServer.listen(0, '127.0.0.1', resolve))
    const rollbackPort = (rollbackServer.address() as AddressInfo).port
    try {
      const rotatedUri = encodeMeetUri({
        person: alicePerson,
        pinHash: computeMeetPinHash({ person: alicePerson, head: rotatedCheck.state.head }),
        nodeOrigin: `http://127.0.0.1:${rollbackPort}`,
        displayName: 'Alice',
      })
      const rollbackRes = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
        uri: rotatedUri,
        confirmed: true,
      })
      expect(rollbackRes.status).toBe(409)
    } finally {
      await new Promise<void>((resolve, reject) => rollbackServer.close((err) => (err ? reject(err) : resolve())))
    }
  })

  it('enforces UX-14: /api/contacts/inspect-meet-uri performs ZERO network calls even for unreachable or trap nodes', async () => {
    // 1. Unreachable HTTPS node URL returns 200 preview immediately without any network call
    const pinHash = computeMeetPinHash({ person: alicePerson, head: aliceHead })
    const unreachableUri = encodeMeetUri({
      person: alicePerson,
      pinHash,
      nodeOrigin: 'https://unreachable.invalid',
      displayName: 'Alice Unreachable',
    })
    const inspectUnreachable = await authedPost(bobVault, '/api/contacts/inspect-meet-uri', {
      uri: unreachableUri,
    })
    expect(inspectUnreachable.status).toBe(200)
    const preview1 = (await inspectUnreachable.json()) as {
      kind: string
      person: string
      nodeOrigin: string
      displayName: string
      pinHash: string
      warning: string
      requiresNetwork: boolean
    }
    expect(preview1.kind).toBe('meet')
    expect(preview1.person).toBe(alicePerson)
    expect(preview1.nodeOrigin).toBe('https://unreachable.invalid')
    expect(preview1.displayName).toBe('Alice Unreachable')
    expect(preview1.pinHash).toBe(pinHash)
    expect(preview1.requiresNetwork).toBe(true)
    expect(preview1.warning).toContain('https://unreachable.invalid')

    // 2. Live HTTP trap server proves zero packets touch the network during inspect-meet-uri
    let trapHits = 0
    const trapServer = createServer((_req, res) => {
      trapHits++
      res.writeHead(500)
      res.end('should never be contacted')
    })
    await new Promise<void>((resolve) => trapServer.listen(0, '127.0.0.1', resolve))
    const trapPort = (trapServer.address() as AddressInfo).port
    try {
      const trapUri = encodeMeetUri({
        person: alicePerson,
        pinHash,
        nodeOrigin: `http://127.0.0.1:${trapPort}`,
        displayName: 'Trap Node',
      })
      const res = await authedPost(bobVault, '/api/contacts/inspect-meet-uri', { uri: trapUri })
      expect(res.status).toBe(200)
      expect(trapHits).toBe(0)

      // Refusing explicit confirmation on import-meet-uri also returns 400 with zero network calls
      const unconfirmedRes = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
        uri: trapUri,
        confirmed: false,
      })
      expect(unconfirmedRes.status).toBe(400)
      expect(trapHits).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) => trapServer.close((err) => (err ? reject(err) : resolve())))
    }
  })

  it('round-trips offline XPSCAPES://R/1/... compact receipts (met, discovery, withdraw), checks Alphanumeric charset, and blocks zip bombs', async () => {
    // Make sure Alice has Bob saved as a contact so she can issue met, discovery, and withdraw receipts
    const bobMeet = (await (await fetch(`${bobVault.url}/api/identity/meet-uri`)).json()) as { uri: string }
    expect(
      (await authedPost(aliceVault, '/api/contacts/import-meet-uri', { uri: bobMeet.uri, confirmed: true })).status,
    ).toBe(201)

    // 1. Issue signed met, discovery, and withdraw receipts on Alice's device
    const metRes = await authedPost(aliceVault, '/api/contacts/met', {
      subject: bobPerson,
      channel: 'in-person',
      days: 90,
    })
    expect(metRes.status).toBe(201)
    const metRecord = (await metRes.json()) as {
      id: string
      bytesBase64: string
      signer: { key: string; keylog: string; signature: string }
    }

    const discRes = await authedPost(aliceVault, '/api/contacts/discovery', {
      peer: bobPerson,
      exclude: [],
      days: 90,
    })
    expect(discRes.status).toBe(201)
    const discRecord = (await discRes.json()) as {
      id: string
      bytesBase64: string
      signer: { key: string; keylog: string; signature: string }
    }

    const withdrawRes = await authedPost(aliceVault, '/api/contacts/withdraw', {
      metIds: [metRecord.id],
    })
    expect(withdrawRes.status).toBe(201)
    const withdrawRecord = (await withdrawRes.json()) as {
      id: string
      bytesBase64: string
      signer: { key: string; keylog: string; signature: string }
    }

    const QR_ALNUM_RE = /^[0-9A-Z $%*+\-./:]+$/
    const BASE32_NO_PAD_RE = /^[A-Z2-7]+$/

    const encodedUris: Record<'met' | 'discovery' | 'withdraw', string> = { met: '', discovery: '', withdraw: '' }

    for (const [kind, rec] of [
      ['met', metRecord],
      ['discovery', discRecord],
      ['withdraw', withdrawRecord],
    ] as const) {
      const encRes = await authedPost(aliceVault, '/api/contacts/encode-receipt-uri', {
        kind,
        bytesBase64: rec.bytesBase64,
        signer: rec.signer,
      })
      expect(encRes.status).toBe(200)
      const encoded = (await encRes.json()) as { uri: string; kind: string; chars: number; alphanumeric: boolean }
      expect(encoded.kind).toBe(kind)
      expect(encoded.alphanumeric).toBe(true)
      expect(encoded.uri.startsWith(RECEIPT_URI_PREFIX)).toBe(true)
      // Strictly uppercase QR Alphanumeric mode charset & unpadded RFC 4648 Base32
      expect(encoded.uri).toMatch(QR_ALNUM_RE)
      expect(encoded.uri.slice(RECEIPT_URI_PREFIX.length)).toMatch(BASE32_NO_PAD_RE)
      encodedUris[kind] = encoded.uri

      // Domain round-trip preserves exact csexp bytes & signer key/keylog
      const decoded = parseReceiptUri(encoded.uri)
      expect(decoded.kind).toBe(kind)
      expect(decoded.bytesBase64).toBe(rec.bytesBase64)
      expect(decoded.signer.key).toBe(rec.signer.key)
      expect(decoded.signer.keylog).toBe(rec.signer.keylog)

      // Bob inspects offline (zero network) and imports via unified import-meet-uri
      const inspectRes = await authedPost(bobVault, '/api/contacts/inspect-meet-uri', { uri: encoded.uri })
      expect(inspectRes.status).toBe(200)
      const preview = (await inspectRes.json()) as {
        kind: string
        person: string
        nodeOrigin: string | null
        pinHash: string | null
        requiresNetwork: boolean
      }
      expect(preview.kind).toBe(kind)
      expect(preview.person).toBe(alicePerson)
      expect(preview.nodeOrigin).toBeNull()
      expect(preview.pinHash).toBeNull()
      expect(preview.requiresNetwork).toBe(false)

      const importRes = await authedPost(bobVault, '/api/contacts/import-meet-uri', {
        uri: encoded.uri,
        confirmed: true,
      })
      expect(importRes.status).toBe(201)
      const imported = (await importRes.json()) as { kind: string; record: { id: string } }
      expect(imported.kind).toBe(kind)
      expect(imported.record.id).toBe(rec.id)
    }

    // 2. Anti-zip-bomb check #1: refuse Base32 strings > 4096 chars
    const oversizedBase32Uri = `${RECEIPT_URI_PREFIX}${'A'.repeat(4097)}`
    expect(() => parseReceiptUri(oversizedBase32Uri)).toThrow(/4096/)
    const oversizedRes = await authedPost(bobVault, '/api/contacts/inspect-meet-uri', { uri: oversizedBase32Uri })
    expect(oversizedRes.status).toBe(400)

    // 3. Anti-zip-bomb check #2: small compressed payload (< 4096 Base32 chars) inflating to > 64 KiB (256 KiB of zeros)
    const zipBombCompressed = deflateRawSync(Buffer.alloc(256 * 1024, 0), { level: 9 })
    const zipBombBase32 = encodeBase32NoPad(zipBombCompressed)
    expect(zipBombBase32.length).toBeLessThan(1024)
    const zipBombUri = `${RECEIPT_URI_PREFIX}${zipBombBase32}`
    expect(() => parseReceiptUri(zipBombUri)).toThrow(/65536|zip-bomb/i)
    const bombRes = await authedPost(bobVault, '/api/contacts/inspect-meet-uri', { uri: zipBombUri })
    expect(bombRes.status).toBe(400)

    // Sanity check: encodeReceiptUri matches route output deterministically (both direct & by stored ID)
    expect(encodeReceiptUri({ kind: 'met', bytesBase64: metRecord.bytesBase64, signer: metRecord.signer })).toBe(
      encodedUris.met,
    )
    const encByIdRes = await authedPost(aliceVault, '/api/contacts/encode-receipt-uri', {
      kind: 'met',
      id: metRecord.id,
    })
    expect(encByIdRes.status).toBe(200)
    expect(((await encByIdRes.json()) as { uri: string }).uri).toBe(encodedUris.met)

    // Verify bindingId helper matches Alice's signed card binding
    const aliceCard = (await (await fetch(`${aliceVault.url}/api/identity/card`)).json()) as {
      vaultKeyBinding: VaultKeyBinding
    }
    expect(computeVaultKeyBindingId(aliceCard.vaultKeyBinding)).toMatch(/^stmt1:[0-9a-f]{64}$/)
  })

  it('serves strict-CSP /qr.js and renders valid single-path inline SVG QR codes for Tier 1 (~180 chars) and Tier 2 (~820 chars) URIs', async () => {
    // 1. Verify /qr.js is served with strict CSP & zero inline style= across UI assets
    const qrRes = await fetch(`${aliceVault.url}/qr.js`)
    expect(qrRes.status).toBe(200)
    expect(qrRes.headers.get('content-security-policy')).toContain("script-src 'self'")
    expect(qrRes.headers.get('content-security-policy')).toContain("style-src 'self'")
    const qrSource = await qrRes.text()
    expect(qrSource).not.toMatch(/\bstyle=/i)

    const htmlRes = await fetch(`${aliceVault.url}/`)
    const html = await htmlRes.text()
    expect(html).toContain('<script src="/qr.js"></script>')
    expect(html).toContain('show-meet-qr-btn')
    expect(html).toContain('import-meet-uri-form')
    expect(html).toContain('meet-confirm-modal')
    expect(html).not.toMatch(/\bstyle=/i)
    expect(html).not.toMatch(/\sonclick=/i)

    const appJsSource = readFileSync(join(import.meta.dirname, '..', 'ui', 'app.js'), 'utf8')
    expect(appJsSource).not.toMatch(/\.style\./)

    // 2. Execute /qr.js inside a clean VM context with minimal DOM createElementNS mock
    type MockEl = {
      tag: string
      ns: string
      attrs: Record<string, string>
      children: MockEl[]
      setAttribute(k: string, v: string): void
      append(...nodes: MockEl[]): void
      toSvg(): string
    }
    const makeEl = (ns: string, tag: string): MockEl => {
      const el: MockEl = {
        tag,
        ns,
        attrs: {},
        children: [],
        setAttribute(k: string, v: string) {
          this.attrs[k] = v
        },
        append(...nodes: MockEl[]) {
          this.children.push(...nodes)
        },
        toSvg() {
          const attrs = Object.entries(this.attrs)
            .map(([k, v]) => ` ${k}="${v}"`)
            .join('')
          if (!this.children.length) return `<${this.tag}${attrs}/>`
          return `<${this.tag}${attrs}>${this.children.map((c) => c.toSvg()).join('')}</${this.tag}>`
        },
      }
      return el
    }
    const sandbox: Record<string, unknown> = {
      TextEncoder,
      Uint8Array,
      document: {
        createElementNS(ns: string, tag: string) {
          return makeEl(ns, tag)
        },
      },
    }
    sandbox.globalThis = sandbox
    vm.runInNewContext(qrSource, sandbox)
    const XpQr = sandbox.XpQr as {
      encodeQr(text: string): { version: number; size: number; mode: string; mask: number; modules: Uint8Array }
      renderQrSvg(text: string, options?: { label?: string }): MockEl
      renderQrSvgString(text: string, options?: { label?: string }): string
    }

    // Tier 1 URI (~180 chars) -> Byte mode
    const tier1Uri = encodeMeetUri({
      person: alicePerson,
      pinHash: computeMeetPinHash({ person: alicePerson, head: aliceHead }),
      nodeOrigin: 'https://relay.example.xpscapes.org',
      displayName: 'Alice Studio',
    })
    expect(tier1Uri.length).toBeGreaterThanOrEqual(140)
    expect(tier1Uri.length).toBeLessThanOrEqual(220)

    const qr1 = XpQr.encodeQr(tier1Uri)
    expect(qr1.mode).toBe('byte')
    expect(verifyAndDecodeQrMatrix(qr1)).toBe(tier1Uri)

    const svgEl1 = XpQr.renderQrSvg(tier1Uri, { label: 'Tier 1 Meet QR' })
    expect(svgEl1.ns).toBe('http://www.w3.org/2000/svg')
    expect(svgEl1.tag).toBe('svg')
    expect(svgEl1.children.filter((c) => c.tag === 'path')).toHaveLength(1)
    const svgStr1 = svgEl1.toSvg()
    expect(svgStr1).toMatch(/^<svg[^>]*><rect[^>]*\/><path d="M[^"]+"[^>]*\/><\/svg>$/)
    expect(svgStr1).not.toMatch(/\bstyle=/i)
    expect(XpQr.renderQrSvgString(tier1Uri, { label: 'Tier 1 Meet QR' })).toBe(svgStr1)

    // Tier 2 Offline Compact Receipt URI (~820 chars) + real signed met receipt URI -> Alphanumeric mode!
    const tier2Uri = `${RECEIPT_URI_PREFIX}${'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.repeat(25)}ABCD`
    expect(tier2Uri.length).toBe(15 + 804)

    const qr2 = XpQr.encodeQr(tier2Uri)
    expect(qr2.mode).toBe('alphanumeric')
    expect(verifyAndDecodeQrMatrix(qr2)).toBe(tier2Uri)

    const svgEl2 = XpQr.renderQrSvg(tier2Uri, { label: 'Tier 2 Offline Receipt QR' })
    expect(svgEl2.ns).toBe('http://www.w3.org/2000/svg')
    expect(svgEl2.tag).toBe('svg')
    expect(svgEl2.children.filter((c) => c.tag === 'path')).toHaveLength(1)
    const svgStr2 = svgEl2.toSvg()
    expect(svgStr2).toMatch(/^<svg[^>]*><rect[^>]*\/><path d="M[^"]+"[^>]*\/><\/svg>$/)
    expect(svgStr2).not.toMatch(/\bstyle=/i)
    expect(XpQr.renderQrSvgString(tier2Uri, { label: 'Tier 2 Offline Receipt QR' })).toBe(svgStr2)

    // Real encoded offline met receipt URI from Alice's vault also encodes in Alphanumeric mode and decodes cleanly
    const aliceContacts = (await (await fetch(`${aliceVault.url}/api/contacts`)).json()) as {
      mets: { id: string }[]
    }
    const realMetQrRes = await authedPost(aliceVault, '/api/contacts/encode-receipt-uri', {
      kind: 'met',
      id: aliceContacts.mets[0]!.id,
    })
    expect(realMetQrRes.status).toBe(200)
    const realMetUri = ((await realMetQrRes.json()) as { uri: string }).uri
    const qrReal = XpQr.encodeQr(realMetUri)
    expect(qrReal.mode).toBe('alphanumeric')
    expect(verifyAndDecodeQrMatrix(qrReal)).toBe(realMetUri)
  })
})
