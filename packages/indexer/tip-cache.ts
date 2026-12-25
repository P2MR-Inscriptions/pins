// SPDX-License-Identifier: Apache-2.0

export type TipCacheLimits = { entries: number; size: number };

/** 1,000 entries, and 32 Mi characters of text. */
export const TIP_CACHE_LIMITS: TipCacheLimits = { entries: 1_000, size: 32 * 1024 * 1024 };

type Entry = { value: Promise<unknown>; size: number };

/**
 * Results that depend only on the indexed state, kept until the tip changes.
 *
 * The cache reads the tip itself, on every `get`, from the function it is made with. A caller names an entry and
 * never passes a tip, so it cannot keep an answer under anything else. The tip text names the height, the block
 * hash and the state hash. The state of the indexer changes only when a block is committed or disconnected, and
 * either one changes the tip, so a new block or a reorg drops every entry. Concurrent requests for one entry share
 * one computation. A computation that fails is not kept.
 *
 * What a client can name has no end, so the entries of one tip have two limits: their number, and their size, which
 * the caller measures with `sizeOf` (the name counts too). Past a limit the entry used least recently is dropped
 * first. An entry larger than the size limit is not kept. A dropped entry is computed again when it is asked for.
 *
 * `compute` is called before `get` returns, so what it reads synchronously is the state of the tip just read.
 */
export class TipCache {
  private readonly readTip: () => string;
  private tip: string | null = null;
  private readonly limits: TipCacheLimits;
  /** In the order of their last use, oldest first. */
  private readonly entries = new Map<string, Entry>();
  private size = 0;
  hits = 0;
  misses = 0;

  constructor(readTip: () => string, limits: TipCacheLimits = TIP_CACHE_LIMITS) {
    this.readTip = readTip;
    this.limits = limits;
  }

  /** What is kept now. */
  held(): { entries: number; size: number } {
    return { entries: this.entries.size, size: this.size };
  }

  get<T>(name: string, compute: () => T | Promise<T>, sizeOf: (value: T) => number = () => 0): Promise<T> {
    const tip = this.readTip();
    if (tip !== this.tip) {
      this.tip = tip;
      this.entries.clear();
      this.size = 0;
    }
    const kept = this.entries.get(name);
    if (kept) {
      this.hits += 1;
      this.entries.delete(name);
      this.entries.set(name, kept);
      return kept.value as Promise<T>;
    }
    this.misses += 1;
    const created = new Promise<T>((resolve) => resolve(compute()));
    const entry: Entry = { value: created, size: name.length };
    this.entries.set(name, entry);
    this.size += entry.size;
    this.trim();
    created.then((value) => {
      if (this.entries.get(name) !== entry) return;
      const size = sizeOf(value);
      if (entry.size + size > this.limits.size) return this.drop(name, entry);
      entry.size += size;
      this.size += size;
      this.trim();
    }).catch(() => {
      if (this.entries.get(name) === entry) this.drop(name, entry);
    });
    return created;
  }

  private trim(): void {
    for (const [name, entry] of this.entries) {
      if (this.entries.size <= this.limits.entries && this.size <= this.limits.size) return;
      this.drop(name, entry);
    }
  }

  private drop(name: string, entry: Entry): void {
    this.entries.delete(name);
    this.size -= entry.size;
  }
}
