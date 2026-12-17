type Bucket = {
  tokens: number
  lastRefillMs: number
}

/** Simple per-IP token-bucket rate limiter for write endpoints (POST/PUT). */
export class WriteRateLimiter {
  private readonly capacity: number
  private readonly refillPerMs: number
  private readonly buckets = new Map<string, Bucket>()

  constructor(maxPerMinute: number) {
    this.capacity = Math.max(0, Math.floor(maxPerMinute))
    this.refillPerMs = this.capacity / 60_000
  }

  check(ip: string, nowMs = Date.now()): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    if (this.capacity === 0) return { allowed: true }
    const key = ip || 'unknown'
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefillMs: nowMs }
      this.buckets.set(key, bucket)
    } else {
      const elapsed = Math.max(0, nowMs - bucket.lastRefillMs)
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs)
      bucket.lastRefillMs = nowMs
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
