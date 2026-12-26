// SPDX-License-Identifier: Apache-2.0

/**
 * Two writers on one database file. The numbers and the state hash lines are in the memory of each store, so a store
 * whose memory is not of the block at the tip of the file would write a wrong state hash. It is refused instead, before
 * it changes anything, and every state hash in the file stays the one a single writer gives.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { itemsLeaf } from "../inscriber/reveal.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";
import { OTHER_WRITER_ERROR, Store } from "./store.ts";

const REFUSED = { message: OTHER_WRITER_ERROR };
const KEY = new Uint8Array(32).fill(9);
const T = (name: string): string => createHash("sha256").update(name).digest("hex");
const owner = (tag: number): Uint8Array => Uint8Array.from([0x52, 0x20, ...new Uint8Array(32).fill(tag)]);
const block = (height: number, branch: string, ...txs: ChainTx[]): ChainBlock => ({
  hash: T(`block ${height} ${branch}`),
  height,
  subsidy: 50n,
  txs: [{ txid: T(`coinbase ${height} ${branch}`), inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: owner(1) }] }, ...txs],
});
const reveal = (name: string, tag: number): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(`funding ${name}`), prevVout: 0, value: 20_000n, leafScript: itemsLeaf(KEY, [{ body: Uint8Array.of(tag), contentType: "application/octet-stream" }]) }],
  outputs: [{ value: 10_000n, script: owner(4) }],
});

const start = [block(1, "a"), block(2, "a", reveal("first", 1))];
const third = block(3, "a", reveal("second", 2));
const fourth = block(4, "a");

function withFolder(run: (path: string, control: (blocks: ChainBlock[]) => string[]) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "store-writers-"));
  let n = 0;
  try {
    run(join(dir, "index.sqlite"), (blocks) => {
      const store = new Store(join(dir, `control-${n += 1}.sqlite`));
      const hashes = blocks.map((item) => store.commit(item));
      store.close();
      return hashes;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Two stores on one file that holds `blocks`, both opened after they were written. */
function withTwo(path: string, blocks: ChainBlock[], run: (one: Store, two: Store) => void): void {
  const first = new Store(path);
  for (const item of blocks) first.commit(item);
  first.close();
  const one = new Store(path);
  const two = new Store(path);
  try {
    run(one, two);
  } finally {
    two.close();
    one.close();
  }
}

/** Fails at once when a store still holds the write lock. */
function unlocked(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE; ROLLBACK;");
  } finally {
    db.close();
  }
}

/** Every stored row of the chain, read by a connection of its own. */
function rows(path: string): { height: number; hash: string; state_hash: string }[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT height, hash, state_hash FROM blocks ORDER BY height").all() as ReturnType<typeof rows>).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

const expected = (blocks: ChainBlock[], hashes: string[]) => blocks.map((item, i) => ({ height: item.height, hash: item.hash, state_hash: hashes[i] }));

test("a second writer that missed a block is refused each time, and the stored state hashes stay right", () => {
  withFolder((path, control) => {
    const chain = [...start, third, fourth];
    const hashes = control(chain);
    withTwo(path, start, (one, two) => {
      one.commit(third);
      // The height fits the file. The state hash would lack the P2MR Inscription of block 3.
      for (let i = 0; i < 2; i += 1) assert.throws(() => two.commit(fourth), REFUSED);
      unlocked(path);
      assert.deepEqual(rows(path), expected(chain.slice(0, 3), hashes));
      // The first writer is not disturbed.
      assert.equal(one.commit(fourth), hashes[3]);
      assert.throws(() => two.commit(block(5, "a")), REFUSED);
    });
    assert.deepEqual(rows(path), expected(chain, hashes));
  });
});

test("nobody can write between the check of the tip and the end of the write", () => {
  withFolder((path, control) => {
    const hashes = control([...start, third]);
    withTwo(path, start, (one) => {
      const other = new DatabaseSync(path);
      const apply = one.indexer.applyBlock.bind(one.indexer);
      let tried = 0;
      // The tip is checked and the block is not applied yet: a write of another connection has to fail here.
      one.indexer.applyBlock = (item) => {
        tried += 1;
        assert.throws(() => other.exec("INSERT INTO blocks (height, hash, state_hash) VALUES (3, 'x', 'y')"), /database is locked/);
        apply(item);
      };
      try {
        assert.equal(one.commit(third), hashes[2]);
        assert.equal(tried, 1);
      } finally {
        other.close();
      }
    });
    assert.deepEqual(rows(path), expected([...start, third], hashes));
  });
});

test("a second writer opened again goes on from the file, with the right state hash", () => {
  withFolder((path, control) => {
    const hashes = control([...start, third, fourth]);
    withTwo(path, start, (one, two) => {
      one.commit(third);
      assert.throws(() => two.commit(fourth), REFUSED);
    });
    const again = new Store(path);
    assert.equal(again.commit(fourth), hashes[3]);
    again.close();
  });
});

test("a second writer is refused inside a batch before any block of it is applied, and the batch leaves no lock", () => {
  withFolder((path, control) => {
    const hashes = control([...start, third, fourth]);
    withTwo(path, start, (one, two) => {
      one.commit(third);
      two.startCommitBatch(8);
      assert.throws(() => two.commit(fourth), REFUSED);
      two.endCommitBatch();
      assert.equal(one.commit(fourth), hashes[3]);
    });
    assert.deepEqual(rows(path), expected([...start, third, fourth], hashes));
  });
});

test("two writers on an empty file: the one that comes second is refused", () => {
  withFolder((path, control) => {
    const hashes = control(start);
    withTwo(path, [], (one, two) => {
      one.commit(start[0]);
      assert.throws(() => two.commit(start[0]), REFUSED);
      assert.throws(() => two.commit(start[1]), REFUSED);
      assert.equal(one.commit(start[1]), hashes[1]);
    });
    assert.deepEqual(rows(path), expected(start, hashes));
  });
});

test("a second writer may not take back a block it did not write, nor empty the file", () => {
  withFolder((path, control) => {
    const chain = [...start, third];
    const hashes = control(chain);
    withTwo(path, start, (one, two) => {
      one.commit(third);
      assert.throws(() => two.disconnect(), REFUSED);
      assert.throws(() => two.resync(), REFUSED);
      assert.deepEqual(rows(path), expected(chain, hashes));
      one.disconnect();
      assert.deepEqual(rows(path), expected(start, hashes));
    });
  });
});

test("a tip replaced at the same height, or stored with another state hash, is noticed too", () => {
  withFolder((path, control) => {
    const replaced = [start[0], block(2, "b"), block(3, "b")];
    const hashes = control(replaced);
    withTwo(path, start, (one, two) => {
      one.disconnect();
      one.commit(replaced[1]);
      assert.throws(() => two.commit(replaced[2]), REFUSED);
      assert.equal(one.commit(replaced[2]), hashes[2]);
      const db = new DatabaseSync(path);
      db.exec("UPDATE blocks SET state_hash = 'other' WHERE height = 3");
      db.close();
      assert.throws(() => one.commit(block(4, "b")), REFUSED);
    });
  });
});

test("a store follows its own writes: commits, batches, a dropped batch, a reorg and a resync are never refused", () => {
  withFolder((path, control) => {
    const store = new Store(path);
    for (const item of start) store.commit(item);
    store.startCommitBatch(2);
    for (const item of [third, fourth, block(5, "a")]) store.commit(item);
    store.disconnect();
    store.endCommitBatch();
    assert.equal(store.tip()?.height, 4);
    store.disconnect();
    store.disconnect();
    const branch = [block(3, "b", reveal("other", 7)), block(4, "b")];
    assert.deepEqual(branch.map((item) => store.commit(item)), control([...start, ...branch]).slice(2));
    assert.throws(() => store.commit(block(9, "b")), { message: "refusing block 9; tip is 4" });
    unlocked(path);
    assert.equal(store.commit(block(5, "b")), control([...start, ...branch, block(5, "b")])[4]);
    store.resync();
    assert.throws(() => store.disconnect(), { message: "no tip to disconnect" });
    unlocked(path);
    assert.deepEqual(start.map((item) => store.commit(item)), control(start));
    // Another start that writes no block, and an output saved by one, are not another chain.
    const other = new Store(path);
    other.saveOutput(T("old"), 0, 1n, true);
    other.close();
    store.commit(third);
    store.close();
  });
});
