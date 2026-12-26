// SPDX-License-Identifier: Apache-2.0

/**
 * Starts that meet on one database file. Two processes start at once, round after round, and every outcome is fixed
 * whichever one is first: a new file gets one mark, a marked one opens, an old one is refused and keeps its bytes.
 * No start fails with "database is locked". The locks one by one are in `store-lock.test.ts`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { ChainBlock } from "./pins.ts";
import { LEAF_ISSUER_RULE, STATE_HASH_RULE, STATE_HASH_RULE_ERROR, Store } from "./store.ts";

const OLD = readFileSync(join(import.meta.dirname, "fixtures", "index-1.4.0.sql"), "utf8");
const NO_CHAIN = "DELETE FROM blocks; DELETE FROM undo; DELETE FROM outputs; DELETE FROM inscriptions;";
const NO_COLUMNS = "DROP INDEX outputs_spent; ALTER TABLE outputs DROP COLUMN spent_height; ALTER TABLE outputs DROP COLUMN p2mr;";
const ROUNDS = 25;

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

/** An old database whose block is in the WAL only, as after a stop without a checkpoint. */
function withWal(path: string): void {
  const live = `${path}.live`;
  const db = new DatabaseSync(live);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    db.exec(OLD + NO_CHAIN);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("INSERT INTO blocks (height, hash, prev_hash, state_hash) VALUES (1, 'aa', NULL, 'bb')");
    for (const end of ["", "-wal"]) copyFileSync(live + end, path + end);
  } finally {
    db.close();
    rmSync(live);
  }
}

function marked(path: string): void {
  const store = new Store(path);
  store.commit(block);
  store.close();
}

/** The files of one database by name, with their bytes. The shared-memory file is an index of the WAL, not data. */
function files(path: string): Record<string, string> {
  const names = readdirSync(dirname(path)).filter((name) => name.startsWith(basename(path)) && !name.endsWith("-shm"));
  return Object.fromEntries(names.map((name) => [name, readFileSync(join(dirname(path), name)).toString("base64")]));
}

type Outcome = { error: string | null; height: number | null };

/** Opens each database file it is told to, as an indexer does when it starts, and answers with what happened. */
const STARTER = `
  import { Store } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "store.ts")).href)};
  process.on("message", (path) => {
    let outcome;
    try {
      const store = new Store(path);
      outcome = { error: null, height: store.tip()?.height ?? null };
      store.close();
    } catch (error) {
      outcome = { error: error.message, height: null };
    }
    process.send(outcome);
  });
  process.send("ready");
`;

function answer<T>(child: ChildProcess): Promise<T> {
  return new Promise((resolve, reject) => {
    const ended = (code: number | null) => { reject(new Error(`the starting process ended with ${code}`)); };
    child.once("exit", ended);
    child.once("message", (message) => { child.off("exit", ended); resolve(message as T); });
  });
}

/** Two processes that are up and wait. The call makes both open the same file, and gives the two outcomes. */
async function withTwoProcesses(run: (start: (path: string) => Promise<Outcome[]>) => Promise<void>): Promise<void> {
  const children = [0, 1].map(() => spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", STARTER], { stdio: ["ignore", "inherit", "inherit", "ipc"] }));
  try {
    await Promise.all(children.map((child) => answer<string>(child)));
    await run((path) => Promise.all(children.map((child) => {
      const outcome = answer<Outcome>(child);
      child.send(path);
      return outcome;
    })));
  } finally {
    for (const child of children) child.kill();
  }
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

const usable: [string, ((path: string) => void) | null, number | null][] = [
  ["a new database", null, null],
  ["an empty file", (path) => { writeFileSync(path, ""); }, null],
  ["an old database without blocks", (path) => { sql(path, OLD + NO_CHAIN); }, null],
  ["an old database without blocks and without the later columns", (path) => { sql(path, OLD + NO_CHAIN + NO_COLUMNS); }, null],
  ["a marked database", marked, 1],
];
for (const [name, make, height] of usable) {
  test(`two processes that start at once on ${name} both open it, and it has one mark`, async () => {
    await withFolder((dir) => withTwoProcesses(async (start) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const path = join(dir, `${round}.sqlite`);
        make?.(path);
        assert.deepEqual(await start(path), [{ error: null, height }, { error: null, height }], `round ${round}`);
        assert.deepEqual(marks(path), ONE_MARK);
        const again = new Store(path);
        assert.equal(again.tip()?.height ?? null, height);
        again.close();
      }
    }));
  });
}

const old: [string, (path: string) => void][] = [
  ["an old database", (path) => { sql(path, OLD); }],
  ["an old database with blocks in its WAL", withWal],
];
for (const [name, make] of old) {
  test(`two processes that start at once on ${name} are both refused, and it keeps its bytes`, async () => {
    await withFolder((dir) => withTwoProcesses(async (start) => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const path = join(dir, `${round}.sqlite`);
        make(path);
        const before = files(path);
        const refusal = { error: STATE_HASH_RULE_ERROR, height: null };
        assert.deepEqual(await start(path), [refusal, refusal], `round ${round}`);
        assert.deepEqual(files(path), before);
      }
    }));
  });
}
