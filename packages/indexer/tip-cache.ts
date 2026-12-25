// SPDX-License-Identifier: Apache-2.0

/**
 * Results that depend only on the indexed state, kept until the tip changes.
 *
 * The cache reads the tip itself, on every `get`, from the function it is made with. A caller names an entry and
 * never passes a tip, so it cannot keep an answer under anything else. The tip text names the height, the block
 * hash and the state hash. The state of the indexer changes only when a block is committed or disconnected, and
 * either one changes the tip, so a new block or a reorg drops every entry. Only the entries of the current tip are
 * kept, so the memory is bounded by the entries named by the caller. Concurrent requests for one entry share one
 * computation. A computation that fails is not kept.
 *
 * `compute` is called before `get` returns, so what it reads synchronously is the state of the tip just read.
 */
export class TipCache {
  private readonly readTip: () => string;
  private tip: string | null = null;
  private readonly entries = new Map<string, Promise<unknown>>();
  hits = 0;
  misses = 0;

  constructor(readTip: () => string) {
    this.readTip = readTip;
  }

  get<T>(name: string, compute: () => T | Promise<T>): Promise<T> {
    const tip = this.readTip();
    if (tip !== this.tip) {
      this.tip = tip;
      this.entries.clear();
    }
    const kept = this.entries.get(name);
    if (kept) {
      this.hits += 1;
      return kept as Promise<T>;
    }
    this.misses += 1;
    const created = new Promise<T>((resolve) => resolve(compute()));
    this.entries.set(name, created);
    created.catch(() => {
      if (this.entries.get(name) === created) this.entries.delete(name);
    });
    return created;
  }
}
