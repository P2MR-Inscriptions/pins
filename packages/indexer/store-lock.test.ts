// SPDX-License-Identifier: Apache-2.0

/**
 * A start that meets a lock of another connection waits for it and does not fail with "database is locked", and a
 * check that another start disturbs is made again. What is refused does not change. No test measures time: a wait ends
 * when the lock is released.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";
import type { ChainBlock } from "./pins.ts";
import { LEAF_ISSUER_RULE, OTHER_WRITER_ERROR, STATE_HASH_RULE, STATE_HASH_RULE_ERROR, Store } from "./store.ts";

const OLD = readFileSync(join(import.meta.dirname, "fixtures", "index-1.4.0.sql"), "utf8");
const NO_CHAIN = "DELETE FROM blocks; DELETE FROM undo; DELETE FROM outputs; DELETE FROM inscriptions;";

const block: ChainBlock = {
  hash: "1".padStart(64, "0"),
  height: 1,
  subsidy: 50n,
  txs: [{ txid: "1".padStart(64, "c"), inputs: [{ coinbase: true, value: 0n }], outputs: [] }],
};

async function withFolder(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "store-start-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sql(path: string, text: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(text);
  } finally {
    db.close();
  }
}

function marked(path: string): void {
  const store = new Store(path);
  store.commit(block);
  store.close();
}

function marks(path: string): unknown {
  const db = new DatabaseSync(path);
  try {
    return db.prepare("SELECT key, value FROM meta WHERE key IN ('leaf_issuer_rule', 'schema', 'state_hash_rule') ORDER BY key").all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

const ONE_MARK = [
  { key: "leaf_issuer_rule", value: LEAF_ISSUER_RULE },
  { key: "schema", value: "1" },
  { key: "state_hash_rule", value: STATE_HASH_RULE },
];

/** Holds a lock in another thread, says so, and gives it back a moment later. */
const HOLDER = `
  const { parentPort, workerData } = require("node:worker_threads");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(workerData.path);
  db.exec(workerData.take);
  parentPort.postMessage("held");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  db.exec(workerData.release);
  db.close();
`;

/** Runs `start` while another connection holds a lock. The start blocks this thread, so the other one releases it. */
async function whileHeld(path: string, take: string, release: string, start: () => void): Promise<void> {
  const holder = new Worker(HOLDER, { eval: true, workerData: { path, take, release } });
  const ended = new Promise<void>((resolve, reject) => { holder.once("exit", () => { resolve(); }); holder.once("error", reject); });
  await Promise.race([new Promise((resolve) => { holder.once("message", resolve); }), ended]);
  try {
    start();
  } finally {
    await ended;
  }
}

test("a start waits for the write lock of another start, on a file in WAL mode and on one that is not yet", async () => {
  for (const make of [null, (path: string) => { sql(path, OLD + NO_CHAIN); }, marked]) {
    await withFolder(async (dir) => {
      const path = join(dir, "index.sqlite");
      make?.(path);
      await whileHeld(path, "BEGIN IMMEDIATE", "ROLLBACK", () => { new Store(path).close(); });
      assert.deepEqual(marks(path), ONE_MARK);
    });
  }
});

// In this mode a connection keeps every other one out of a WAL database, readers too.
const EXCLUSIVE = "PRAGMA locking_mode = EXCLUSIVE; PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; INSERT INTO meta (key, value) VALUES ('held', '1'); COMMIT;";
const SHARED = "PRAGMA locking_mode = NORMAL; DELETE FROM meta WHERE key = 'held';";

test("the check that only reads waits for a lock too, and refuses an old database as it does without one", async () => {
  await withFolder(async (dir) => {
    const path = join(dir, "index.sqlite");
    sql(path, OLD);
    for (const readOnly of [false, true]) {
      await whileHeld(path, EXCLUSIVE, SHARED, () => { assert.throws(() => new Store(path, { readOnly }), { message: STATE_HASH_RULE_ERROR }); });
    }
  });
});

test("a read-only store waits for a lock when it opens a marked database", async () => {
  await withFolder(async (dir) => {
    const path = join(dir, "index.sqlite");
    marked(path);
    await whileHeld(path, EXCLUSIVE, SHARED, () => {
      const store = new Store(path, { readOnly: true });
      assert.equal(store.tip()?.height, 1);
      store.close();
    });
  });
});

test("a commit waits for the write lock of another connection, and is then made on the same tip", async () => {
  await withFolder(async (dir) => {
    const path = join(dir, "index.sqlite");
    marked(path);
    const store = new Store(path);
    try {
      await whileHeld(path, "BEGIN IMMEDIATE", "ROLLBACK", () => { store.commit({ ...block, height: 2, hash: "2".padStart(64, "0"), txs: [] }); });
      await whileHeld(path, "BEGIN IMMEDIATE", "ROLLBACK", () => { store.disconnect(); });
      assert.equal(store.tip()?.height, 1);
    } finally {
      store.close();
    }
  });
});

// The block of another process, as it is in the file after its commit.
const FOREIGN = `INSERT INTO blocks (height, hash, prev_hash, state_hash) VALUES (2, '${"f".repeat(64)}', '${block.hash}', '${"e".repeat(64)}'); COMMIT;`;

test("a write that waits while another process commits a block is refused: the tip is read under the lock", async () => {
  await withFolder(async (dir) => {
    const writes: [string, (store: Store) => void][] = [
      ["commit", (store) => { store.commit({ ...block, height: 2, hash: "2".padStart(64, "0"), txs: [] }); }],
      ["disconnect", (store) => { store.disconnect(); }],
      ["resync", (store) => { store.resync(); }],
    ];
    for (const [name, write] of writes) {
      const path = join(dir, `${name}.sqlite`);
      marked(path);
      const store = new Store(path);
      try {
        await whileHeld(path, "BEGIN IMMEDIATE", FOREIGN, () => { assert.throws(() => { write(store); }, { message: OTHER_WRITER_ERROR }, name); });
        assert.deepEqual([store.tip()?.height, store.tip()?.hash], [2, "f".repeat(64)], name);
      } finally {
        store.close();
      }
    }
  });
});

test("the memory of a store is loaded from one tip, also when another process commits a block meanwhile", async () => {
  await withFolder(async (dir) => {
    const path = join(dir, "index.sqlite");
    marked(path);
    const prepare = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "prepare") as PropertyDescriptor;
    const real = prepare.value as DatabaseSync["prepare"];
    let written = false;
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, text: string) {
      // The undo entries are read last. The tip has been read by then.
      if (!written && text.startsWith("SELECT payload FROM undo ORDER BY height")) {
        written = true;
        sql(path, `BEGIN IMMEDIATE; INSERT INTO undo (height, payload) VALUES (2, '{"hash":"${"f".repeat(64)}","created":[],"prior":[]}'); ${FOREIGN}`);
      }
      return real.call(this, text);
    };
    try {
      const store = new Store(path);
      try {
        assert.equal(written, true);
        assert.equal(store.indexer.lastUndo()?.hash, block.hash);
      } finally {
        store.close();
      }
    } finally {
      Object.defineProperty(DatabaseSync.prototype, "prepare", prepare);
    }
  });
});

test("a check that another start disturbed is made again; the same error on a file nobody wrote to is final", async () => {
  await withFolder(async (dir) => {
    const prepare = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "prepare") as PropertyDescriptor;
    // The first statement of the check meets pages of two states, as when another start folds its log into the file.
    const disturb = (meanwhile: () => void) => {
      Object.defineProperty(DatabaseSync.prototype, "prepare", {
        ...prepare,
        value: () => {
          Object.defineProperty(DatabaseSync.prototype, "prepare", prepare);
          meanwhile();
          throw new Error("database disk image is malformed");
        },
      });
    };
    const path = join(dir, "index.sqlite");
    writeFileSync(path, "");
    try {
      disturb(() => { marked(path); });
      const store = new Store(path);
      assert.equal(store.tip()?.height, 1);
      store.close();
      disturb(() => undefined);
      assert.throws(() => new Store(path), { message: "database disk image is malformed" });
    } finally {
      Object.defineProperty(DatabaseSync.prototype, "prepare", prepare);
    }
  });
});
