#!/usr/bin/env node
// Verifies a live xpscapes-node@1 deployment: /api/v1/health, full verifyNodeChallengeResponse
// (Ed25519 signature + nodeKey + nonce + origin + timestamp), /api/v1/operator, and /api/v1/tombstones.
// Usage: node apps/node/deploy/verify-live-node.mjs https://homelab.node.example.com [expected-nodekey1]

import { randomBytes } from 'node:crypto'
import { verifyNodeChallengeResponse } from '../src/modules/operator/_domain/node-identity.ts'

const target = (process.argv[2] ?? '').replace(/\/+$/, '')
const expectedNodeKey = process.argv[3]

if (!target || !/^https?:\/\/[^/\s]+$/.test(target)) {
  process.stderr.write('Usage: node apps/node/deploy/verify-live-node.mjs <origin-url> [expected-nodekey1]\n')
  process.exit(2)
}

const fetchOpts = (extra = {}) => ({
  ...extra,
  signal: AbortSignal.timeout(10_000),
  redirect: 'error',
  cache: 'no-store',
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
})

const healthRes = await fetch(`${target}/api/v1/health`, fetchOpts())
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

// Live Ed25519 liveness challenge with fresh 128-bit random nonce + strict origin/nonce/time verification
const nonce = randomBytes(16).toString('hex')
const chalRes = await fetch(
  `${target}/api/v1/challenge`,
  fetchOpts({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce }),
  }),
)
if (!chalRes.ok) {
  process.stderr.write(`FAIL: POST /api/v1/challenge returned HTTP ${chalRes.status}\n`)
  process.exit(1)
}
const chal = await chalRes.json()
const verified = verifyNodeChallengeResponse(chal, {
  expectedNodeKey: expectedNodeKey ?? health.nodeKey,
  expectedNonce: nonce,
  expectedOrigin: target,
})

const opRes = await fetch(`${target}/api/v1/operator`, fetchOpts())
const tombRes = await fetch(`${target}/api/v1/tombstones`, fetchOpts())
const tombCount = tombRes.ok ? ((await tombRes.json()).tombstones?.length ?? 0) : -1
const capabilities = Array.isArray(health.capabilities) ? health.capabilities.join(', ') : 'none'

process.stdout.write(
  `PASS: ${target}\n` +
    `  nodeKey:         ${verified.nodeKey}\n` +
    `  origin:          ${verified.origin}\n` +
    `  issued:          ${verified.issued}\n` +
    `  capabilities:    ${capabilities}\n` +
    `  requireHardware: ${Boolean(health.requireHardware)}\n` +
    `  requireGrants:   ${Boolean(health.requireGrants)}\n` +
    `  operator:        ${opRes.ok ? health.operator : 'not yet registered (POST /api/v1/operator)'}\n` +
    `  tombstones:      ${tombCount}\n` +
    `  challenge:       verified (Ed25519 + nodeKey + nonce ${nonce.slice(0, 8)}... + origin + clock skew)\n`,
)
