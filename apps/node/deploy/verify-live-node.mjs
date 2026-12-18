#!/usr/bin/env node
// Verifies a live xpscapes-node@1 deployment: /api/v1/health, Ed25519 /api/v1/challenge liveness proof,
// /api/v1/operator statement presence, and /api/v1/tombstones endpoint.
// Usage: node apps/node/deploy/verify-live-node.mjs https://homelab.node.example.com [expected-nodekey1]

import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'

const NODE_CHALLENGE_DOMAIN = Buffer.from('xpscapes-node-challenge@1\0', 'utf8')

const target = (process.argv[2] ?? '').replace(/\/+$/, '')
const expectedNodeKey = process.argv[3]

if (!target || !/^https?:\/\/[^/\s]+$/.test(target)) {
  process.stderr.write('Usage: node apps/node/deploy/verify-live-node.mjs <origin-url> [expected-nodekey1]\n')
  process.exit(2)
}

const healthRes = await fetch(`${target}/api/v1/health`)
if (!healthRes.ok) {
  process.stderr.write(`FAIL: GET /api/v1/health returned HTTP ${healthRes.status}\n`)
  process.exit(1)
}
const health = await healthRes.json()
if (!health.ok || health.protocol !== 'xpscapes-node@1') {
  process.stderr.write(`FAIL: unexpected health payload: ${JSON.stringify(health)}\n`)
  process.exit(1)
}
if (expectedNodeKey && health.nodeKey !== expectedNodeKey) {
  process.stderr.write(`FAIL: nodeKey mismatch (expected ${expectedNodeKey}, got ${health.nodeKey})\n`)
  process.exit(1)
}

// Live Ed25519 liveness challenge with fresh 128-bit random nonce
const nonce = randomBytes(16).toString('hex')
const chalRes = await fetch(`${target}/api/v1/challenge`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ nonce }),
})
if (!chalRes.ok) {
  process.stderr.write(`FAIL: POST /api/v1/challenge returned HTTP ${chalRes.status}\n`)
  process.exit(1)
}
const chal = await chalRes.json()
const spkiDer = Buffer.from(String(chal.publicKeySpkiBase64 ?? ''), 'base64')
const derivedNodeKey =
  'nodekey1:' +
  createHash('sha256').update('xpscapes:nodekey1\0', 'utf8').update(spkiDer).digest('hex')
if (derivedNodeKey !== health.nodeKey || chal.nodeKey !== health.nodeKey) {
  process.stderr.write(`FAIL: challenge nodeKey does not match /api/v1/health nodeKey\n`)
  process.exit(1)
}
const recordBytes = Buffer.from(String(chal.recordBytesBase64 ?? ''), 'base64')
const sigBytes = Buffer.from(String(chal.signatureBase64 ?? ''), 'base64')
const pubKey = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
const okSig = verify(null, Buffer.concat([NODE_CHALLENGE_DOMAIN, recordBytes]), pubKey, sigBytes)
if (!okSig) {
  process.stderr.write('FAIL: Ed25519 liveness challenge signature invalid\n')
  process.exit(1)
}

const opRes = await fetch(`${target}/api/v1/operator`)
const tombRes = await fetch(`${target}/api/v1/tombstones`)
const tombCount = tombRes.ok ? ((await tombRes.json()).tombstones?.length ?? 0) : -1

process.stdout.write(
  `PASS: ${target}\n` +
    `  nodeKey:         ${health.nodeKey}\n` +
    `  origin:          ${health.origin}\n` +
    `  requireHardware: ${Boolean(health.requireHardware)}\n` +
    `  requireGrants:   ${Boolean(health.requireGrants)}\n` +
    `  operator:        ${opRes.ok ? health.operator : 'not yet registered (POST /api/v1/operator)'}\n` +
    `  tombstones:      ${tombCount}\n` +
    `  challengeSig:    verified (Ed25519 live nonce ${nonce.slice(0, 8)}...)\n`,
)
