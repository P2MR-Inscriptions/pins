// SPDX-License-Identifier: Apache-2.0

/**
 * A database written before 1.5.0 may hold wrong state hashes, and nothing in its rows shows it. It is refused when
 * it holds blocks, on every way to open it, and it is not changed. The fixture is what the older indexers wrote.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ChainBlock } from "./pins.ts";
import { INCOMPLETE_DATABASE_ERROR, LEAF_ISSUER_RULE, LEAF_ISSUER_RULE_ERROR, STATE_HASH_RULE, STATE_HASH_RULE_ERROR, Store, UNPREPARED_DATABASE_ERROR } from "./store.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const OLD = readFileSync(join(import.meta.dirname, "fixtures", "index-1.4.0.sql"), "utf8");
const OLD_BLOCKS = readFileSync(join(import.meta.dirname, "fixtures", "index-1.4.0-regtest-blocks.sql"), "utf8");
const NO_LEAF_RULE = "DELETE FROM meta WHERE key = 'leaf_issuer_rule';";
const NO_CHAIN = "DELETE FROM blocks; DELETE FROM undo; DELETE FROM outputs; DELETE FROM inscriptions;";
const NO_ITEMS = "DELETE FROM inscriptions; DELETE FROM outputs;";

const block = (height: number): ChainBlock => ({
  hash: height.toString(16).padStart(64, "0"),
  height,
  subsidy: 50n,
  txs: [{ txid: height.toString(16).padStart(64, "c"), inputs: [{ coinbase: true, value: 0n }], outputs: [] }],
});

function withFile(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "store-old-"));
  try {
    run(join(dir, "index.sqlite"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run SQL in a file the way the older indexers left it: in WAL mode, closed cleanly. */
function sql(path: string, text: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(text);
  } finally {
    db.close();
  }
}

function dump(path: string): Record<string, unknown[]> {
  const db = new DatabaseSync(path);
  try {
    return Object.fromEntries(["meta", "blocks", "undo", "outputs", "inscriptions"].map((name) => [name, db.prepare(`SELECT * FROM ${name}`).all()]));
  } finally {
    db.close();
  }
}

function meta(path: string): Record<string, string> {
  return Object.fromEntries((dump(path).meta as { key: string; value: string }[]).map((row) => [row.key, row.value]));
}

/** Every file in the folder, by name, with its bytes. The shared-memory file is an index of the WAL, not data. */
function files(path: string): Record<string, string> {
  const dir = dirname(path);
  return Object.fromEntries(readdirSync(dir).filter((name) => !name.endsWith("-shm")).map((name) => [name, readFileSync(join(dir, name)).toString("base64")]));
}

/** The file is refused with the same message each time, by a store that writes and by a read-only one. It keeps every byte, and no file appears beside it. */
function refused(path: string, message: string | RegExp): void {
  const before = files(path);
  const names = readdirSync(dirname(path));
  for (const readOnly of [true, false, true, false]) {
    assert.throws(() => new Store(path, { readOnly }), typeof message === "string" ? { message } : message);
    assert.deepEqual(files(path), before);
    assert.deepEqual(readdirSync(dirname(path)), names);
  }
}

test("a database that 1.3.0, 1.3.1, 1.4.0 or an unmarked 1.5.0 build wrote is refused and not changed", () => {
  withFile((path) => {
    sql(path, OLD);
    assert.equal(meta(path).leaf_issuer_rule, LEAF_ISSUER_RULE);
    refused(path, STATE_HASH_RULE_ERROR);
  });
  assert.match(STATE_HASH_RULE_ERROR, /a new database file \(--db <new file>\)/);
  assert.match(STATE_HASH_RULE_ERROR, /keep the old file/i);
});

test("a database that 1.4.0 wrote from a regtest node, 121 blocks and no P2MR Inscription, is refused", () => {
  withFile((path) => {
    sql(path, OLD_BLOCKS);
    const rows = dump(path);
    assert.equal(rows.blocks.length, 121);
    assert.equal(rows.inscriptions.length, 0);
    refused(path, STATE_HASH_RULE_ERROR);
    assert.deepEqual(dump(path), rows);
  });
});

test("one block is enough to refuse an old database, and it needs no other row", () => {
  withFile((path) => {
    sql(path, `${OLD}${NO_ITEMS} DELETE FROM undo; DELETE FROM blocks WHERE height > 1;`);
    refused(path, STATE_HASH_RULE_ERROR);
  });
});

test("an old database that was not closed cleanly is refused for the blocks in its WAL, which stays", () => {
  withFile((path) => {
    // The main file holds no block; the blocks are in the WAL only, as after a stop without a checkpoint.
    const live = `${path}.live`;
    const db = new DatabaseSync(live);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      db.exec(OLD + NO_CHAIN);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.exec("INSERT INTO blocks (height, hash, prev_hash, state_hash) VALUES (1, 'aa', NULL, 'bb')");
      for (const end of ["", "-wal", "-shm"]) copyFileSync(live + end, path + end);
    } finally {
      db.close();
      rmSync(live);
    }
    assert.ok(readFileSync(`${path}-wal`).length > 0);
    refused(path, STATE_HASH_RULE_ERROR);
  });
});

test("a refused start may add the shared-memory file of a WAL that was left there, and changes no byte of the database or the WAL", () => {
  for (const readOnly of [false, true]) {
    withFile((path) => {
      const live = `${path}.live`;
      const db = new DatabaseSync(live);
      try {
        db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        db.exec(OLD);
        for (const end of ["", "-wal"]) copyFileSync(live + end, path + end);
      } finally {
        db.close();
        rmSync(live);
      }
      const before = files(path);
      assert.deepEqual(Object.keys(before), ["index.sqlite", "index.sqlite-wal"]);
      for (let start = 0; start < 2; start += 1) {
        assert.throws(() => new Store(path, { readOnly }), { message: STATE_HASH_RULE_ERROR });
        assert.deepEqual(files(path), before);
      }
      assert.deepEqual(readdirSync(dirname(path)).filter((name) => !(name in before) && name !== "index.sqlite-shm"), []);
    });
  }
});

test("an old database outside WAL mode is refused and is not switched to WAL", () => {
  withFile((path) => {
    sql(path, OLD);
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = DELETE");
    db.close();
    refused(path, STATE_HASH_RULE_ERROR);
  });
});

test("an old database without the later columns is refused before any of them is added", () => {
  withFile((path) => {
    sql(path, `${OLD} DROP INDEX outputs_spent; ALTER TABLE outputs DROP COLUMN spent_height; ALTER TABLE outputs DROP COLUMN p2mr;`);
    refused(path, STATE_HASH_RULE_ERROR);
  });
});

test("a database of another schema is refused with the schema, whether it holds blocks or not", () => {
  for (const change of ["", NO_CHAIN]) {
    withFile((path) => {
      sql(path, `${OLD}${change} UPDATE meta SET value = '2' WHERE key = 'schema';`);
      refused(path, /^Error: unknown indexer schema 2$/);
    });
    withFile((path) => {
      sql(path, `${OLD}${change} DELETE FROM meta WHERE key = 'schema';`);
      refused(path, /^Error: unknown indexer schema undefined$/);
    });
  }
});

test("a file that lacks a table of the indexer is refused, never completed or adopted", () => {
  // No meta table, with and without blocks; then a meta table and each other table missing in turn.
  for (const change of ["DROP TABLE meta;", `${NO_CHAIN} DROP TABLE meta;`]) {
    withFile((path) => {
      sql(path, OLD + change);
      refused(path, INCOMPLETE_DATABASE_ERROR);
    });
  }
  for (const table of ["blocks", "undo", "outputs", "inscriptions"]) {
    for (const change of ["", NO_CHAIN]) {
      withFile((path) => {
        sql(path, `${OLD}${change} DROP TABLE ${table};`);
        refused(path, INCOMPLETE_DATABASE_ERROR);
      });
    }
  }
  withFile((path) => {
    sql(path, "CREATE TABLE notes (text TEXT);");
    refused(path, INCOMPLETE_DATABASE_ERROR);
  });
  // The mark does not make an incomplete file acceptable.
  withFile((path) => {
    sql(path, `${OLD} INSERT INTO meta (key, value) VALUES ('state_hash_rule', '${STATE_HASH_RULE}'); DROP TABLE blocks;`);
    refused(path, INCOMPLETE_DATABASE_ERROR);
  });
});

test("P2MR Inscriptions without any block are refused: no indexer writes that", () => {
  withFile((path) => {
    sql(path, `${OLD} DELETE FROM blocks;`);
    refused(path, STATE_HASH_RULE_ERROR);
  });
});

test("a truncated database and a file that is no database are refused", () => {
  withFile((path) => {
    sql(path, OLD_BLOCKS);
    truncateSync(path, 8192);
    refused(path, /malformed/);
  });
  withFile((path) => {
    writeFileSync(path, "this is not a database\n".repeat(100));
    refused(path, /not a database/);
  });
});

test("an old database whose blocks hold no P2MR Inscription is refused too, with and without the leaf issuer rule", () => {
  for (const change of [NO_ITEMS, NO_ITEMS + NO_LEAF_RULE]) {
    withFile((path) => {
      sql(path, OLD + change);
      refused(path, STATE_HASH_RULE_ERROR);
    });
  }
});

test("a database with a state hash rule this version does not know is refused, with blocks or without", () => {
  for (const change of ["", NO_CHAIN]) {
    withFile((path) => {
      sql(path, `${OLD}${change} INSERT INTO meta (key, value) VALUES ('state_hash_rule', 'pins-9.0.0');`);
      refused(path, /^Error: unknown state hash rule pins-9\.0\.0$/);
    });
  }
});

test("a database written by 1.2.0 that holds P2MR Inscriptions still gets the refusal of 1.3.0", () => {
  withFile((path) => {
    sql(path, OLD + NO_LEAF_RULE);
    refused(path, LEAF_ISSUER_RULE_ERROR);
  });
});

test("an old database that holds no block takes the mark and is used", () => {
  for (const change of [NO_CHAIN, NO_CHAIN + NO_LEAF_RULE]) {
    withFile((path) => {
      sql(path, OLD + change);
      const store = new Store(path);
      store.commit(block(1));
      store.close();
      assert.equal(meta(path).state_hash_rule, STATE_HASH_RULE);
      assert.equal(meta(path).leaf_issuer_rule, LEAF_ISSUER_RULE);
      const again = new Store(path);
      assert.equal(again.tip()?.height, 1);
      again.close();
    });
  }
});

test("a new database is marked when it is made, and opens again with its blocks and its mark", () => {
  withFile((path) => {
    const store = new Store(path);
    assert.equal(meta(path).state_hash_rule, STATE_HASH_RULE);
    store.commit(block(1));
    store.commit(block(2));
    const tip = store.tip();
    store.close();
    for (let restart = 0; restart < 2; restart += 1) {
      const again = new Store(path);
      assert.deepEqual(again.tip(), tip);
      again.close();
      assert.equal(meta(path).state_hash_rule, STATE_HASH_RULE);
    }
  });
});

test("an empty file is a new database", () => {
  withFile((path) => {
    writeFileSync(path, "");
    new Store(path).close();
    assert.equal(meta(path).state_hash_rule, STATE_HASH_RULE);
  });
});

test("a 1.5.0 database that was not closed cleanly opens again with the blocks of its WAL", () => {
  withFile((path) => {
    const store = new Store(`${path}.live`);
    store.commit(block(1));
    for (const end of ["", "-wal", "-shm"]) copyFileSync(`${path}.live${end}`, path + end);
    store.close();
    assert.ok(readFileSync(`${path}-wal`).length > 0);
    const again = new Store(path);
    assert.equal(again.tip()?.height, 1);
    again.close();
  });
});

test("a resync keeps the marks, so the database opens again", () => {
  withFile((path) => {
    const store = new Store(path);
    store.commit(block(1));
    store.resync();
    store.commit(block(1));
    store.close();
    const again = new Store(path);
    assert.equal(again.tip()?.height, 1);
    again.close();
  });
});

test("a path with characters that mean something in a URI is checked as the file it names", () => {
  withFile((path) => {
    const odd = join(dirname(path), "a?b#c%20d.sqlite");
    sql(odd, OLD);
    refused(odd, STATE_HASH_RULE_ERROR);
  });
});

test("the indexer command stops on an old database before it calls the node or serves anything", () => {
  withFile((path) => {
    sql(path, OLD);
    const before = files(path);
    // The port of the node is closed: reaching it would give another message.
    const run = spawnSync(process.execPath, [
      "--experimental-strip-types", "--no-warnings", join(ROOT, "scripts", "indexer-run.ts"),
      "--db", path, "--network", "regtest", "--rpc", "http://127.0.0.1:9/", "--rpc-user", "x", "--rpc-password", "x", "--port", "8787", "--no-follow",
    ], { encoding: "utf8", timeout: 120_000 });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.stderr.trim(), STATE_HASH_RULE_ERROR);
    assert.equal(run.stdout, "");
    assert.deepEqual(files(path), before);
  });
});

test("the store is the only source file that opens a database, so nothing goes around its checks", () => {
  const sources = ["packages", "scripts", join("explorer", "server"), join("explorer", "dev")].flatMap((folder) =>
    readdirSync(join(ROOT, folder), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(ts|mjs|js)$/.test(name) && !name.endsWith(".test.ts") && !name.includes("node_modules"))
      .map((name) => join(folder, name)));
  assert.ok(sources.length > 50);
  assert.deepEqual(sources.filter((name) => /node:sqlite/.test(readFileSync(join(ROOT, name), "utf8"))), [join("packages", "indexer", "store.ts")]);
});

/** A read-only store refuses the file with `message`, which it leaves with the same bytes and no file beside it. */
function unread(path: string, message: string | RegExp): void {
  const before = files(path);
  assert.throws(() => new Store(path, { readOnly: true }), typeof message === "string" ? { message } : message);
  assert.deepEqual(files(path), before);
}

test("a read-only store never creates the tables or adds the mark: it refuses a file that a store that writes would take", () => {
  for (const change of [NO_CHAIN, NO_CHAIN + NO_LEAF_RULE]) {
    withFile((path) => {
      sql(path, OLD + change);
      unread(path, UNPREPARED_DATABASE_ERROR);
      assert.equal(meta(path).state_hash_rule, undefined);
      new Store(path).close();
      new Store(path, { readOnly: true }).close();
    });
  }
  withFile((path) => {
    writeFileSync(path, "");
    unread(path, UNPREPARED_DATABASE_ERROR);
  });
  withFile((path) => {
    unread(path, /unable to open database file/);
    assert.deepEqual(readdirSync(dirname(path)), []);
  });
});

test("a read-only store does not change the journal mode, or any byte, of the database it reads", () => {
  withFile((path) => {
    const store = new Store(path);
    store.commit(block(1));
    store.close();
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = DELETE");
    db.close();
    const before = files(path);
    const reader = new Store(path, { readOnly: true });
    assert.equal(reader.tip()?.height, 1);
    reader.close();
    assert.deepEqual(files(path), before);
    const after = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(after.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    } finally {
      after.close();
    }
  });
});

test("a read-only store beside an open writer refuses an old database too, from the rows it sees", () => {
  withFile((path) => {
    // The writer holds the file open in WAL mode, and removes the mark in the way an older release would lack it.
    const store = new Store(path);
    try {
      store.commit(block(1));
      new Store(path, { readOnly: true }).close();
      const db = new DatabaseSync(path);
      db.exec("DELETE FROM meta WHERE key = 'state_hash_rule'");
      db.close();
      unread(path, STATE_HASH_RULE_ERROR);
      assert.equal(meta(path).state_hash_rule, undefined);
    } finally {
      store.close();
    }
  });
});
