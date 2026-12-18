import type { IncomingMessage } from 'node:http'
import type { TrustProxyMode } from './config.ts'

type Bucket = {
  tokens: number
  lastRefillMs: number
}

const DEFAULT_MAX_BUCKETS = 16_384
const IDLE_SWEEP_MS = 60_000
const SAFE_IP_TOKEN_RE = /^[0-9A-Za-z:._-]{1,64}$/

function readHeaderString(req: IncomingMessage, name: string): string {
  const raw = req.headers[name]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw) && raw.length > 0) return raw.join(',')
  return ''
}

function sanitizeIpToken(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || !SAFE_IP_TOKEN_RE.test(trimmed)) return null
  return trimmed
}

function rightmostForwardedIp(headerValue: string): string | null {
  if (!headerValue) return null
  const parts = headerValue.split(',')
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const candidate = sanitizeIpToken(parts[i] ?? '')
    if (candidate) return candidate
  }
  return null
}

/**
 * Resolve the client IP used for per-IP write rate limiting.
 *
 * - `'none'` (default): always uses the TCP peer (`req.socket.remoteAddress`) and ignores forwarded headers.
 * - `'forwarded'`: single trusted reverse proxy (e.g. Caddy) that appends the true peer IP as the rightmost
 *   `X-Forwarded-For` entry. Spoofed leftmost entries sent by clients are ignored.
 * - `'cloudflare'`: Cloudflare Tunnel (`cloudflared`) on an internal bridge; prefers `CF-Connecting-IP`, then
 *   rightmost `X-Forwarded-For`, then TCP peer.
 */
export function resolveClientIp(req: IncomingMessage, trustProxy: TrustProxyMode): string {
  const peer = req.socket.remoteAddress ?? 'unknown'
  if (trustProxy === 'none') return peer
  if (trustProxy === 'cloudflare') {
    const cfIp = sanitizeIpToken(readHeaderString(req, 'cf-connecting-ip'))
    if (cfIp) return cfIp
  }
  const forwarded = rightmostForwardedIp(readHeaderString(req, 'x-forwarded-for'))
  return forwarded ?? peer
}

/** Bounded per-IP token-bucket rate limiter for write endpoints (POST/PUT). */
export class WriteRateLimiter {
  private readonly capacity: number
  private readonly refillPerMs: number
  private readonly maxBuckets: number
  private readonly buckets = new Map<string, Bucket>()

  constructor(maxPerMinute: number, maxBuckets = DEFAULT_MAX_BUCKETS) {
    const normalized = Number.isFinite(maxPerMinute) ? Math.max(0, Math.floor(maxPerMinute)) : 0
    this.capacity = normalized
    this.refillPerMs = this.capacity / 60_000
    this.maxBuckets = Math.max(1, Math.floor(maxBuckets))
  }

  get bucketCount(): number {
    return this.buckets.size
  }

  private evictIfNeeded(nowMs: number): void {
    if (this.buckets.size < this.maxBuckets) return
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.lastRefillMs >= IDLE_SWEEP_MS) {
        this.buckets.delete(key)
      }
    }
    while (this.buckets.size >= this.maxBuckets) {
      const oldest = this.buckets.keys().next()
      if (oldest.done) break
      this.buckets.delete(oldest.value)
    }
  }

  check(ip: string, nowMs = Date.now()): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    if (this.capacity === 0) return { allowed: true }
    const key = ip || 'unknown'
    let bucket = this.buckets.get(key)
    if (!bucket) {
      this.evictIfNeeded(nowMs)
      bucket = { tokens: this.capacity, lastRefillMs: nowMs }
      this.buckets.set(key, bucket)
    } else {
      const elapsed = Math.max(0, nowMs - bucket.lastRefillMs)
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs)
      bucket.lastRefillMs = nowMs
      // Refresh insertion order so active rate-limited clients are not evicted ahead of idle IPs.
      this.buckets.delete(key)
      this.buckets.set(key, bucket)
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return { allowed: true }
    }
    const missing = 1 - bucket.tokens
    const retryAfterSeconds = Math.max(1, Math.ceil(missing / this.refillPerMs / 1000))
    return { allowed: false, retryAfterSeconds }
  }
}
