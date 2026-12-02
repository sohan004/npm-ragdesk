export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Milliseconds until the current window resets. */
  resetMs: number;
}

/**
 * Fixed-window in-memory rate limiter keyed by client identifier. Bounded in size so a flood
 * of unique keys cannot exhaust memory. State is per process: for multi-instance deployments
 * also rate limit at the proxy or load balancer.
 */
export class FixedWindowRateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly options: { windowMs: number; max: number; maxKeys?: number },
    private readonly now: () => number = Date.now,
  ) {
    this.timer = setInterval(() => this.sweep(), Math.min(options.windowMs, 60_000));
    this.timer.unref();
  }

  consume(key: string): RateLimitResult {
    const now = this.now();
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.options.windowMs };
      this.hits.delete(key);
      this.hits.set(key, entry);
      this.evictIfNeeded();
    }
    entry.count += 1;
    return this.result(entry.count, entry.resetAt - now);
  }

  /** Reads the current state without consuming a hit. */
  peek(key: string): RateLimitResult {
    const now = this.now();
    const entry = this.hits.get(key);
    const live = entry && entry.resetAt > now;
    // `allowed` here means "another hit would still be allowed".
    const count = live ? entry.count : 0;
    return {
      ...this.result(count + 1, live ? entry.resetAt - now : 0),
      remaining: Math.max(0, this.options.max - count),
    };
  }

  reset(key: string): void {
    this.hits.delete(key);
  }

  dispose(): void {
    clearInterval(this.timer);
    this.hits.clear();
  }

  private result(count: number, resetMs: number): RateLimitResult {
    return {
      allowed: count <= this.options.max,
      limit: this.options.max,
      remaining: Math.max(0, this.options.max - count),
      resetMs,
    };
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.hits) if (entry.resetAt <= now) this.hits.delete(key);
  }

  private evictIfNeeded(): void {
    const maxKeys = this.options.maxKeys ?? 50_000;
    while (this.hits.size > maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
  }
}
