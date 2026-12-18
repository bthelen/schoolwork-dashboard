export interface RateLimiterOptions {
  windowMs: number;
  max: number;
  maxKeys?: number;
  now?: () => number;
}

/** Bounded in-memory sliding-window rate limiter keyed by client IP. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private now: () => number;
  private maxKeys: number;

  constructor(private opts: RateLimiterOptions) {
    this.now = opts.now ?? Date.now;
    this.maxKeys = opts.maxKeys ?? 10_000;
  }

  /** Record an attempt and return true if allowed, false if rate-limited. */
  allow(key: string): boolean {
    const t = this.now();
    const cutoff = t - this.opts.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.opts.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.delete(key); // refresh insertion order for simple LRU eviction
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest !== undefined) this.hits.delete(oldest);
    }
    return true;
  }
}
