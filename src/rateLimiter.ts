/** Outbound request throttling, ported from python-snap7's snap7/rate_limiter.py. */

import { S7RateLimitError } from "./errors.js";

export type RateLimitAlgorithm = "fixed" | "token_bucket";
export type RateLimitBehavior = "block" | "raise";

/**
 * Limits requests per second. `fixed` spaces requests evenly; `token_bucket` allows bursts of up to
 * `burstCapacity`. With behavior `block` a request waits for its slot; with `raise` it is refused with
 * S7RateLimitError.
 */
export class RequestRateLimiter {
  readonly rate: number;
  readonly algorithm: RateLimitAlgorithm;
  readonly behavior: RateLimitBehavior;
  readonly burstCapacity: number;
  private nextRequest: number;
  private tokens: number;
  private lastRefill: number;
  private readonly clock: () => number;

  constructor(
    maxRequestsPerSecond = 0,
    options: {
      algorithm?: RateLimitAlgorithm;
      behavior?: RateLimitBehavior;
      burstCapacity?: number;
      /** The current time in milliseconds, for tests. */
      clock?: () => number;
    } = {},
  ) {
    if (!Number.isFinite(maxRequestsPerSecond) || maxRequestsPerSecond < 0)
      throw new RangeError("max_requests_per_second must be a finite non-negative number");
    const algorithm = options.algorithm ?? "fixed";
    const behavior = options.behavior ?? "block";
    if (algorithm !== "fixed" && algorithm !== "token_bucket")
      throw new RangeError("rate_limit_algorithm must be 'fixed' or 'token_bucket'");
    if (behavior !== "block" && behavior !== "raise")
      throw new RangeError("rate_limit_behavior must be 'block' or 'raise'");
    if (options.burstCapacity !== undefined && options.burstCapacity < 1)
      throw new RangeError("rate_limit_burst must be at least 1");
    this.rate = maxRequestsPerSecond;
    this.algorithm = algorithm;
    this.behavior = behavior;
    this.burstCapacity = options.burstCapacity || Math.max(1, Math.ceil(this.rate));
    this.clock = options.clock ?? (() => performance.now());
    const now = this.clock() / 1000;
    this.nextRequest = now;
    this.tokens = this.burstCapacity;
    this.lastRefill = now;
  }

  get enabled(): boolean {
    return this.rate > 0;
  }

  /** Reserve the next slot: the milliseconds to wait for it. */
  reserve(): number {
    return this.reserveSeconds() * 1000;
  }

  private reserveSeconds(): number {
    if (!this.enabled) return 0;
    const now = this.clock() / 1000;
    if (this.algorithm === "fixed") {
      const delay = Math.max(0, this.nextRequest - now);
      if (delay > 0 && this.behavior !== "block") this.reject();
      this.nextRequest = now + delay + 1 / this.rate;
      return delay;
    }
    if (now > this.lastRefill) {
      this.tokens = Math.min(this.burstCapacity, this.tokens + (now - this.lastRefill) * this.rate);
      this.lastRefill = now;
    }
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    const delay = this.lastRefill - now + (1 - this.tokens) / this.rate;
    if (this.behavior !== "block") this.reject();
    this.tokens = 0;
    this.lastRefill = now + delay;
    return delay;
  }

  private reject(): never {
    throw new S7RateLimitError(`Request rejected: rate limit of ${this.rate} requests/second exceeded`);
  }

  /** Wait for the next slot (or throw S7RateLimitError with behavior `raise`). */
  async acquire(): Promise<void> {
    const delay = this.reserve();
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
