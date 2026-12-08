// SPDX-License-Identifier: Apache-2.0

/**
 * The site's per-caller limit for the sale calls that cost the node or the feed: a sliding
 * window per caller, keyed like the scan share (an IPv4 address, or the /64 of an IPv6 address, so one host cannot
 * spread its requests over its own /64). The table is bounded: the least recently seen callers are evicted one by
 * one, never the whole table at once.
 */
import { clientKey } from "./client-key.ts";

export class CallerLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly perWindow: number;
  private readonly windowMs: number;
  private readonly maxCallers: number;
  constructor(perWindow = 10, windowMs = 60_000, maxCallers = 10_000) {
    this.perWindow = perWindow;
    this.windowMs = windowMs;
    this.maxCallers = maxCallers;
  }

  /** True if `ip` may make one more call now (and counts it). */
  allow(ip: string, now = Date.now()): boolean {
    const key = clientKey(ip);
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    // Re-inserted at the end: Map order is least recently seen first.
    this.hits.delete(key);
    if (recent.length >= this.perWindow) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    while (this.hits.size > this.maxCallers) {
      const oldest = this.hits.keys().next().value as string;
      this.hits.delete(oldest);
    }
    return true;
  }

  get size(): number {
    return this.hits.size;
  }
}
