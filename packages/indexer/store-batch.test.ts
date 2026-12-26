// SPDX-License-Identifier: Apache-2.0

/**
 * A batch of blocks is written in one SQLite transaction. When it is dropped (a write fails, or a reorg reaches into
 * it), the store in memory must be what the database holds: the same tip, P2MR Inscriptions, numbers and state hash
 * as a store that opens the file again, and the same state hash for every block that follows.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { follow, type Rpc } from "./follow.ts";
import { stateHash } from "./hash.ts";
import type { ChainBlock, ChainTx, Location } from "./pins.ts";
import { Store } from "./store.ts";

const T = (name: string): string => createHash("sha256").update(name).digest("hex");
const KEY = new Uint8Array(32).fill(9);
const owner = (fill: number): Uint8Array => Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(fill));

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
const send = (name: string, from: string, to: number): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(from), prevVout: 0, value: 10_000n, p2mr: true, witnessItems: 3 }],
  outputs: [{ value: 10_000n, script: owner(to) }],
});

const IDS = ["first", "second", "third", "other"].map((name) => `${T(name)}i0`);
const OUTPUTS = ["first", "moved", "second", "third", "other"].map(T);

/** Two blocks that are written before the batch. The second one creates the first P2MR Inscription. */
const written = [block(1, "a"), block(2, "a", reveal("first", 1))];
/** The batch: one more is created, the first one moves, and then a third one is created. */
const batch = [block(3, "a", reveal("second", 2)), block(4, "a", send("moved", "first", 5)), block(5, "a", reveal("third", 3))];
/** What replaces the batch: an empty block first, then a new one and a move of the first one. */
const replacing = [block(3, "b"), block(4, "b", reveal("other", 7)), block(5, "b", send("moved", "first", 6))];

/** A location with its script as text: one that was read from the database holds the same bytes in a Buffer. */
const place = (location: Location) => location.state === "located" ? { ...location, script: Buffer.from(location.script).toString("hex") } : location;

/** All the state a caller can see, with the state hash computed again from memory. */
function snapshot(store: Store) {
  const tip = store.tip();
  assert.ok(tip);
  return {
    tip,
    computed: stateHash(store.indexer, tip),
    size: store.indexer.size,
    undo: store.indexer.lastUndo()?.hash,
    undoBlocks: store.undoCount(),
    items: IDS.map((id) => {
      const item = store.indexer.get(id);
      return item && { id, number: item.number, location: place(item.location), locationHeight: item.locationHeight, owner: item.ownerAddress, flags: item.flags };
    }),
    listed: store.indexer.select().map((item) => item.id),
    held: OUTPUTS.map((locTxid) => store.indexer.select({ locTxid, locVout: 0 }).length),
    outputs: OUTPUTS.map((txid) => store.outputState(txid, 0)),
    bodies: IDS.map((id) => store.indexer.bodyOf(id)),
  };
}

function withFile(run: (path: string, control: (blocks: ChainBlock[]) => string[]) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "store-batch-"));
  /** The state hashes of a store that applies these blocks one by one, with nothing dropped. */
  const control = (blocks: ChainBlock[]): string[] => {
    const store = new Store(join(dir, "control.sqlite"));
    try {
      return blocks.map((item) => store.commit(item));
    } finally {
      store.close();
    }
  };
  try {
    run(join(dir, "index.sqlite"), control);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sql(path: string, text: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(text);
  } finally {
    db.close();
  }
}

/** What a second handle, opened on the same file, says. */
function reopened(path: string) {
  const store = new Store(path);
  try {
    return snapshot(store);
  } finally {
    store.close();
  }
}

/** Each way makes the write of block 5, the last of the batch, fail. `heal` takes the fault away. */
const FAULTS = [
  {
    name: "a statement fails",
    error: /injected failure/,
    inject: "CREATE TRIGGER fault BEFORE INSERT ON blocks WHEN NEW.height = 5 BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
  },
  {
    name: "a statement fails and SQLite ends the transaction itself, as on a full disk",
    error: /injected failure/,
    inject: "CREATE TRIGGER fault BEFORE INSERT ON blocks WHEN NEW.height = 5 BEGIN SELECT RAISE(ROLLBACK, 'injected failure'); END",
  },
  {
    name: "the COMMIT fails",
    error: /FOREIGN KEY constraint failed/,
    inject: `CREATE TABLE fault_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fault_child (id INTEGER REFERENCES fault_parent (id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fault AFTER INSERT ON blocks WHEN NEW.height = 5 BEGIN INSERT INTO fault_child VALUES (1); END`,
  },
];

for (const fault of FAULTS) {
  test(`a batch that fails leaves the store at the last written block, in memory and on disk: ${fault.name}`, () => {
    withFile((path, control) => {
      const store = new Store(path);
      try {
        for (const item of written) store.commit(item);
        const before = snapshot(store);
        assert.equal(before.tip.height, 2);
        sql(path, fault.inject);
        store.startCommitBatch(batch.length);
        store.commit(batch[0]);
        store.commit(batch[1]);
        assert.equal(store.tip()?.height, 4);
        assert.throws(() => store.commit(batch[2]), fault.error);

        assert.deepEqual(snapshot(store), before);
        assert.deepEqual(snapshot(store), reopened(path));

        // The same store goes on, with another branch, as if the batch had never been applied.
        sql(path, "DROP TRIGGER fault");
        const hashes = replacing.map((item) => store.commit(item));
        assert.deepEqual(hashes, control([...written, ...replacing]).slice(written.length));
        assert.equal(store.tip()?.height, 5);
        assert.equal(store.indexer.get(`${T("other")}i0`)?.number, 1);
        assert.deepEqual(snapshot(store), reopened(path));
      } finally {
        store.close();
      }
    });
  });
}

for (const fault of [
  { name: "a statement fails", error: /injected failure/, inject: "CREATE TRIGGER fault BEFORE DELETE ON inscriptions BEGIN SELECT RAISE(ABORT, 'injected failure'); END" },
  { name: "SQLite ends the transaction itself", error: /injected failure/, inject: "CREATE TRIGGER fault BEFORE DELETE ON inscriptions BEGIN SELECT RAISE(ROLLBACK, 'injected failure'); END" },
  {
    name: "the last statement fails",
    error: /injected failure/,
    inject: "CREATE TRIGGER fault BEFORE UPDATE ON inscriptions BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
  },
  {
    name: "the COMMIT fails",
    error: /FOREIGN KEY constraint failed/,
    inject: `CREATE TABLE fault_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fault_child (id INTEGER REFERENCES fault_parent (id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fault AFTER DELETE ON blocks BEGIN INSERT INTO fault_child VALUES (1); END`,
  },
]) {
  test(`a disconnect that fails leaves the block as the tip, in memory and on disk: ${fault.name}`, () => {
    withFile((path, control) => {
      const store = new Store(path);
      try {
        // The tip creates a P2MR Inscription and moves another one, so its disconnect deletes a row and updates one.
        const tip = block(3, "a", reveal("second", 2), send("moved", "first", 5));
        for (const item of [...written, tip]) store.commit(item);
        const before = snapshot(store);
        sql(path, fault.inject);
        assert.throws(() => store.disconnect(), fault.error);
        assert.deepEqual(snapshot(store), before);
        assert.deepEqual(snapshot(store), reopened(path));

        // The same store can go on from the block, or disconnect it once the fault is gone.
        sql(path, "DROP TRIGGER fault");
        const next = block(4, "a", reveal("third", 3));
        store.commit(next);
        assert.deepEqual(snapshot(store), reopened(path));
        store.disconnect();
        store.disconnect();
        assert.equal(store.tip()?.height, 2);
        const hashes = replacing.map((item) => store.commit(item));
        assert.deepEqual(hashes, control([...written, ...replacing]).slice(written.length));
        assert.deepEqual(snapshot(store), reopened(path));
      } finally {
        store.close();
      }
    });
  });
}

test("an error after the COMMIT keeps the blocks that were written", () => {
  withFile((path, control) => {
    const store = new Store(path);
    try {
      for (const item of written) store.commit(item);
      store.startCommitBatch(batch.length);
      store.commit(batch[0]);
      store.commit(batch[1]);
      const trimUndo = store.indexer.trimUndo;
      store.indexer.trimUndo = () => { throw new Error("injected failure"); };
      assert.throws(() => store.commit(batch[2]), /injected failure/);
      store.indexer.trimUndo = trimUndo;
      assert.equal(store.tip()?.height, 5);
      assert.deepEqual(snapshot(store), reopened(path));
      const next = block(6, "a", reveal("other", 7));
      assert.equal(store.commit(next), control([...written, ...batch, next]).at(-1));
    } finally {
      store.close();
    }
  });
});

test("a reorg that reaches into an open batch goes back to the last written block, and the next state hashes are right", () => {
  withFile((path, control) => {
    const store = new Store(path);
    try {
      for (const item of written) store.commit(item);
      const before = snapshot(store);
      store.startCommitBatch(64);
      for (const item of batch) store.commit(item);
      store.disconnect();
      assert.deepEqual(snapshot(store), before);
      const hashes = replacing.map((item) => store.commit(item));
      assert.deepEqual(hashes, control([...written, ...replacing]).slice(written.length));
      store.endCommitBatch();
      assert.deepEqual(snapshot(store), reopened(path));
    } finally {
      store.close();
    }
  });
});

test("a batch dropped before anything was written leaves an empty store", () => {
  withFile((path, control) => {
    const store = new Store(path);
    try {
      store.startCommitBatch(64);
      for (const item of [...written, ...batch]) store.commit(item);
      store.abortCommitBatch();
      assert.equal(store.tip(), null);
      assert.equal(store.indexer.size, 0);
      assert.equal(store.indexer.lastUndo(), undefined);
      const blocks = [block(1, "a"), block(2, "b"), block(3, "b", reveal("other", 7))];
      assert.deepEqual(blocks.map((item) => store.commit(item)), control(blocks));
      assert.equal(store.indexer.get(`${T("other")}i0`)?.number, 0);
    } finally {
      store.close();
    }
  });
});

const REFUSED = /could not be rolled back.*The reason: disk I\/O error/;

/** Make every ROLLBACK of this store fail and leave its transaction open. SQLite is not known to do it: this is a guard. */
function breakRollback(store: Store): void {
  const db = Reflect.get(store, "db") as DatabaseSync;
  const exec = db.exec.bind(db);
  db.exec = (text: string) => {
    if (text === "ROLLBACK") throw new Error("disk I/O error");
    exec(text);
  };
}

/** Every write of a store, and what else could end its open transaction with a COMMIT. */
function refusesEverything(store: Store): void {
  const refused: [string, () => unknown][] = [
    ["commit", () => store.commit(block(5, "a"))],
    ["commit of the next block", () => store.commit(block(3, "c"))],
    ["disconnect", () => store.disconnect()],
    ["flushCommitBatch", () => store.flushCommitBatch()],
    ["endCommitBatch", () => store.endCommitBatch()],
    ["startCommitBatch", () => store.startCommitBatch(8)],
    ["saveOutput", () => store.saveOutput(T("late"), 0, 1n, true)],
    ["bindActivation", () => store.bindActivation(1)],
    ["resync", () => store.resync()],
    // A read would come from the memory of blocks that were never written.
    ["tip", () => store.tip()],
    ["count", () => store.inscriptionCount()],
  ];
  for (const [name, call] of refused) assert.throws(call, REFUSED, name);
  store.abortCommitBatch();
}

for (const kind of ["a commit", "a commit in a batch", "a disconnect", "a resync"]) {
  test(`after ${kind} fails and its ROLLBACK fails too, the store refuses every write and the database stays as it was written`, () => {
    withFile((path, control) => {
      const store = new Store(path);
      let before;
      try {
        const blocks = kind === "a disconnect" ? [...written, batch[0]] : written;
        for (const item of blocks) store.commit(item);
        before = reopened(path);
        // The last statement of each write fails, so everything else is in the open transaction.
        const fault = kind === "a disconnect" ? "DELETE ON inscriptions" : kind === "a resync" ? "DELETE ON meta" : "INSERT ON inscriptions WHEN NEW.number = 1";
        if (kind === "a resync") store.bindActivation(1);
        sql(path, `CREATE TRIGGER fault BEFORE ${fault} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
        breakRollback(store);
        const failing = {
          "a commit": () => store.commit(batch[0]),
          "a commit in a batch": () => { store.startCommitBatch(8); store.commit(block(3, "b")); store.commit(block(4, "b", reveal("other", 7))); },
          "a disconnect": () => store.disconnect(),
          "a resync": () => store.resync(),
        }[kind];
        assert.ok(failing);
        assert.throws(failing, REFUSED);
        refusesEverything(store);
      } finally {
        store.close();
      }
      sql(path, "DROP TRIGGER fault");
      assert.deepEqual(reopened(path), before, "nothing of the failed write is in the file");
      if (kind === "a disconnect") return;
      const next = new Store(path);
      try {
        const hashes = replacing.map((item) => next.commit(item));
        assert.deepEqual(hashes, control([...written, ...replacing]).slice(written.length));
      } finally {
        next.close();
      }
    });
  });
}

test("follow does not write an unfinished block when its ROLLBACK fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-batch-"));
  const path = join(dir, "index.sqlite");
  try {
    const store = new Store(path);
    const names = Array.from({ length: 7 }, (_, height) => T(`raw ${height}`));
    /** Version 2, one coinbase input whose script is the height, one output with the script OP_TRUE. */
    const coinbase = (at: number) => {
      const hex = `0200000001${"00".repeat(32)}ffffffff0151ffffffff0100f2052a01000000015100000000`.replace("0151ff", `01${(0x50 + at).toString(16)}ff`);
      const digest = createHash("sha256").update(createHash("sha256").update(Buffer.from(hex, "hex")).digest()).digest();
      return { txid: Buffer.from(digest).reverse().toString("hex"), hex, vin: [{ coinbase: "00" }], vout: [{ value: 50, n: 0, scriptPubKey: { hex: "51" } }] };
    };
    let height = 2;
    const rpc: Rpc = {
      call: async <R>(method: string, params: unknown[] = []): Promise<R> => {
        const answer = (): unknown => {
          if (method === "getblockchaininfo") return { chain: "regtest", blocks: height, bestblockhash: names[height] };
          if (method === "getblockcount") return height;
          if (method === "getblockhash") return names[Number(params[0])];
          const at = names.indexOf(String(params[0]));
          return { hash: names[at], height: at, previousblockhash: at > 0 ? names[at - 1] : undefined, tx: [coinbase(at)] };
        };
        return answer() as R;
      },
    };
    try {
      await follow(store, rpc, 0, "regtest");
      const before = reopened(path);
      assert.equal(before.tip.height, 2);
      // The block row of height 5 is written before the statement that fails, in the transaction that holds 3 and 4.
      sql(path, "CREATE TRIGGER fault BEFORE INSERT ON outputs WHEN NEW.height = 5 BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
      breakRollback(store);
      height = 6;
      await assert.rejects(follow(store, rpc, 0, "regtest", { commitBatch: 8 }), REFUSED);
      refusesEverything(store);
      store.close();
      assert.deepEqual(reopened(path), before);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
