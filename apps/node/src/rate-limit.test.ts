import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startNode, type RunningNode } from './app.ts'
import { parseTrustProxyMode, resolveNodeConfig } from './lib/config.ts'
import { resolveClientIp, WriteRateLimiter } from './lib/rate-limit.ts'

function fakeReq(
  remoteAddress: string | undefined,
  headers: Record<string, string | string[] | undefined> = {},
): IncomingMessage {
  return {
    headers,
    socket: { remoteAddress },
  } as unknown as IncomingMessage
}

describe('WriteRateLimiter and proxy-aware client IP resolution', () => {
  const dirs: string[] = []
  const nodes: RunningNode[] = []

  afterEach(async () => {
    for (const node of nodes.splice(0)) {
      await node.stop()
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds WriteRateLimiter memory under distinct-IP floods while retaining active throttled IPs', () => {
    const limiter = new WriteRateLimiter(2, 4)
    const t0 = 1_000_000

    // Exhaust abuser bucket at t0
    expect(limiter.check('203.0.113.99', t0).allowed).toBe(true)
    expect(limiter.check('203.0.113.99', t0).allowed).toBe(true)
    expect(limiter.check('203.0.113.99', t0).allowed).toBe(false)

    // Fill remaining 3 slots with benign IPs at t0
    expect(limiter.check('198.51.100.1', t0).allowed).toBe(true)
    expect(limiter.check('198.51.100.2', t0).allowed).toBe(true)
    expect(limiter.check('198.51.100.3', t0).allowed).toBe(true)
    expect(limiter.bucketCount).toBe(4)

    // Touch abuser again at t0 + 1000 so it moves to MRU position (still rate-limited)
    expect(limiter.check('203.0.113.99', t0 + 1_000).allowed).toBe(false)

    // Insert 2 new IPs; map stays capped at 4 and evicts oldest idle IPs rather than active abuser
    expect(limiter.check('198.51.100.4', t0 + 2_000).allowed).toBe(true)
    expect(limiter.check('198.51.100.5', t0 + 2_000).allowed).toBe(true)
    expect(limiter.bucketCount).toBe(4)
    expect(limiter.check('203.0.113.99', t0 + 2_500).allowed).toBe(false)

    // After 61s idle, old buckets sweep cleanly on next new IP
    expect(limiter.check('198.51.100.6', t0 + 70_000).allowed).toBe(true)
    expect(limiter.bucketCount).toBe(1)
  })

  it('resolves client IP strictly according to trustProxy mode and resists spoofing', () => {
    const req = fakeReq('172.18.0.2', {
      'x-forwarded-for': '1.2.3.4, 203.0.113.10',
      'cf-connecting-ip': '198.51.100.77',
    })
    expect(resolveClientIp(req, 'none')).toBe('172.18.0.2')
    expect(resolveClientIp(req, 'forwarded')).toBe('203.0.113.10')
    expect(resolveClientIp(req, 'cloudflare')).toBe('198.51.100.77')

    // Rejects malformed / oversized / whitespace-injected header tokens and falls back to peer
    const dirty = fakeReq('172.18.0.2', {
      'x-forwarded-for': 'bad ip with spaces\r\n',
      'cf-connecting-ip': 'a'.repeat(100),
    })
    expect(resolveClientIp(dirty, 'forwarded')).toBe('172.18.0.2')
    expect(resolveClientIp(dirty, 'cloudflare')).toBe('172.18.0.2')

    // Cloudflare mode falls back to rightmost X-Forwarded-For if CF-Connecting-IP is absent
    const cfFallback = fakeReq('172.18.0.2', {
      'x-forwarded-for': '10.0.0.1, 2001:db8::42',
    })
    expect(resolveClientIp(cfFallback, 'cloudflare')).toBe('2001:db8::42')
  })

  it('validates trustProxy, rateLimitPerMinute, and port configuration loudly', () => {
    expect(parseTrustProxyMode(undefined)).toBe('none')
    expect(parseTrustProxyMode('')).toBe('none')
    expect(parseTrustProxyMode('forwarded')).toBe('forwarded')
    expect(parseTrustProxyMode('CLOUDFLARE')).toBe('cloudflare')
    expect(() => parseTrustProxyMode('cloudflared')).toThrow(/Invalid XPS_NODE_TRUST_PROXY/)
    expect(() => resolveNodeConfig({ rateLimitPerMinute: Number.NaN })).toThrow(/Invalid XPS_NODE_RATE_LIMIT/)
    expect(() => resolveNodeConfig({ rateLimitPerMinute: -5 })).toThrow(/Invalid XPS_NODE_RATE_LIMIT/)
    expect(() => resolveNodeConfig({ port: 70_000 })).toThrow(/Invalid XPS_NODE_PORT/)
  })

  it('ignores spoofed forwarded headers in default trustProxy=none mode over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xps-node-rl-none-'))
    const keyDir = mkdtempSync(join(tmpdir(), 'xps-node-rl-keys-'))
    dirs.push(dir, keyDir)
    const node = await startNode({
      dataDir: dir,
      nodeKeyPath: join(keyDir, 'node-key.pem'),
      port: 0,
      requireHardware: false,
      rateLimitPerMinute: 2,
      trustProxy: 'none',
    })
    nodes.push(node)

    const hit = (ip: string) =>
      fetch(`${node.url}/api/v1/challenge`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': ip,
          'cf-connecting-ip': ip,
        },
        body: JSON.stringify({ nonce: 'a'.repeat(32) }),
      })

    expect((await hit('203.0.113.1')).status).toBe(200)
    expect((await hit('203.0.113.2')).status).toBe(200)
    // 3rd request from a different spoofed header still shares the real peer bucket and gets 429
    expect((await hit('203.0.113.3')).status).toBe(429)
  })

  it('isolates clients behind Caddy (forwarded) and Cloudflare Tunnel (cloudflare) over HTTP', async () => {
    const dirFwd = mkdtempSync(join(tmpdir(), 'xps-node-rl-fwd-'))
    const keyDirFwd = mkdtempSync(join(tmpdir(), 'xps-node-rl-keys-'))
    dirs.push(dirFwd, keyDirFwd)
    const fwdNode = await startNode({
      dataDir: dirFwd,
      nodeKeyPath: join(keyDirFwd, 'node-key.pem'),
      port: 0,
      requireHardware: false,
      rateLimitPerMinute: 1,
      trustProxy: 'forwarded',
    })
    nodes.push(fwdNode)

    const hitFwd = (xff: string) =>
      fetch(`${fwdNode.url}/api/v1/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
        body: JSON.stringify({ nonce: 'b'.repeat(32) }),
      })

    // Client A exhausts its bucket; changing spoofed leftmost IP still hits Client A's rightmost bucket
    expect((await hitFwd('10.0.0.1, 203.0.113.10')).status).toBe(200)
    expect((await hitFwd('10.0.0.99, 203.0.113.10')).status).toBe(429)
    // Client B behind the same reverse proxy is unaffected
    expect((await hitFwd('203.0.113.20')).status).toBe(200)

    const dirCf = mkdtempSync(join(tmpdir(), 'xps-node-rl-cf-'))
    const keyDirCf = mkdtempSync(join(tmpdir(), 'xps-node-rl-keys-'))
    dirs.push(dirCf, keyDirCf)
    const cfNode = await startNode({
      dataDir: dirCf,
      nodeKeyPath: join(keyDirCf, 'node-key.pem'),
      port: 0,
      requireHardware: false,
      rateLimitPerMinute: 1,
      trustProxy: 'cloudflare',
    })
    nodes.push(cfNode)

    const hitCf = (cfIp: string, xff: string) =>
      fetch(`${cfNode.url}/api/v1/challenge`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'cf-connecting-ip': cfIp,
          'x-forwarded-for': xff,
        },
        body: JSON.stringify({ nonce: 'c'.repeat(32) }),
      })

    expect((await hitCf('198.51.100.10', '1.1.1.1')).status).toBe(200)
    expect((await hitCf('198.51.100.10', '2.2.2.2')).status).toBe(429)
    expect((await hitCf('198.51.100.20', '1.1.1.1')).status).toBe(200)
  })
})
