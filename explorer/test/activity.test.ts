// SPDX-License-Identifier: Apache-2.0
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startApi } from "../../packages/indexer/api.ts";
import { addressOf } from "../../packages/indexer/address.ts";
import type { ChainBlock, ChainTx } from "../../packages/indexer/pins.ts";
import { Store } from "../../packages/indexer/store.ts";
import { itemsLeaf } from "../../packages/inscriber/reveal.ts";

/** The explorer relays the activity routes to the indexer in packages/, and keeps the bulk route off its surface. */

const PUBKEY = new Uint8Array(32).fill(7);
const script = (fill: number) => new Uint8Array([0x52, 0x20, ...new Uint8Array(32).fill(fill)]);
const A = script(1);
const B = script(2);
const OTHER = new Uint8Array([0x51, 0x02, 0xaa, 0xbb]);
const txid = (tag: string) => tag.repeat(64).slice(0, 64);
const R1 = txid("a");
const T1 = txid("b");
const ID0 = R1 + "i0";
const addr = (s: Uint8Array) => addressOf(s, "regtest");

function block(height: number, txs: ChainTx[]): ChainBlock {
  return {
    hash: height.toString(16).padStart(64, "0"),
    height,
    subsidy: 50n,
    time: 1_700_000_000 + height,
    txs: [{ txid: "c" + height, inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: A }] }, ...txs],
  };
}

const reveal: ChainTx = {
  txid: R1,
  inputs: [{ prevTxid: txid("0"), prevVout: 0, value: 20_000n, leafScript: itemsLeaf(PUBKEY, [{ body: Uint8Array.of(1), contentType: "text/plain", pointer: null }]) }],
  outputs: [{ value: 10_000n, script: A }],
};
const transfer: ChainTx = { txid: T1, inputs: [{ prevTxid: R1, prevVout: 0, value: 10_000n }], outputs: [{ value: 10_000n, script: B }] };

let dir = "";
let dbPath = "";
let store: Store;
let indexer: { url: string; close: () => Promise<void> };
let server: Server;
let base = "";

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "explorer-activity-"));
  dbPath = join(dir, "index.sqlite");
  store = new Store(dbPath, { network: "regtest" });
  store.bindActivation(1);
  store.commit(block(1, [reveal]));
  store.commit(block(2, [transfer]));
  indexer = await startApi(store, 0, "regtest");
  process.env.INDEXER_URL = indexer.url;
  process.env.MANIFEST = "config/manifest.mock.json";
  process.env.RATE_PER_MINUTE = "1000";
  process.env.HOST = "127.0.0.1";
  delete process.env.QBIT_RPC_URL;
  delete process.env.QBIT_RPC_USER;
  delete process.env.QBIT_RPC_PASSWORD;
  delete process.env.QBIT_CONF;
  const { cache } = await import("../server/index-cache.ts");
  const { createExplorer } = await import("../server/index.ts");
  await cache.tick();
  server = createExplorer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server?.close();
  await indexer?.close().catch(() => undefined);
  store?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Answer = { status: number; headers: Headers; text: string; body: any };
async function get(url: string): Promise<Answer> {
  const response = await fetch(url);
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status: response.status, headers: response.headers, text, body };
}

/** The explorer answer equals the indexer answer: status, body bytes, cache-control and X-Indexed-Tip. */
async function same(path: string): Promise<Answer> {
  const viaExplorer = await get(base + "/api" + path);
  const direct = await get(indexer.url + path);
  assert.equal(viaExplorer.status, direct.status, path);
  assert.equal(viaExplorer.text, direct.text, path);
  assert.equal(viaExplorer.headers.get("cache-control"), "no-store", path);
  assert.equal(viaExplorer.headers.get("cache-control"), direct.headers.get("cache-control"), path);
  assert.equal(viaExplorer.headers.get("x-indexed-tip"), direct.headers.get("x-indexed-tip"), path);
  assert.equal(viaExplorer.headers.get("content-type"), direct.headers.get("content-type"), path);
  return viaExplorer;
}

test("the item and address activity routes answer 200 through the explorer, as the indexer does", async () => {
  const item = await same(`/inscription/${ID0}/activity`);
  assert.equal(item.status, 200);
  assert.equal(item.body.id, ID0);
  assert.deepEqual(item.body.events.map((e: any) => e.height), [2, 1]);
  assert.match(item.headers.get("x-indexed-tip") ?? "", /^2:/);
  const from = await same(`/address/${addr(A)}/activity`);
  assert.equal(from.status, 200);
  assert.deepEqual(from.body.events.map((e: any) => e.direction), ["sent", "inscribed"]);
  const query = await same(`/address/activity?address=${addr(B)}`);
  assert.equal(query.status, 200);
  assert.deepEqual(query.body.events.map((e: any) => e.direction), ["received"]);
  // A script holder uses the query form, because its colon is not in the explorer's address route.
  const holder = "script:" + Buffer.from(OTHER).toString("hex");
  const scripted = await same(`/address/activity?address=${encodeURIComponent(holder)}`);
  assert.equal(scripted.status, 200);
  assert.equal(scripted.body.address, holder);
  const inPath = await same(`/address/${encodeURIComponent(holder)}/activity`);
  assert.equal(inPath.status, 200);
});

test("the query string is forwarded: limit, page token and direction change the answer", async () => {
  const first = await same(`/inscription/${ID0}/activity?limit=1`);
  assert.equal(first.body.limit, 1);
  assert.equal(first.body.events.length, 1);
  assert.equal(first.body.next, "2.0");
  const second = await same(`/inscription/${ID0}/activity?limit=1&before=${first.body.next}`);
  assert.deepEqual(second.body.events.map((e: any) => e.height), [1]);
  const sent = await same(`/address/${addr(A)}/activity?direction=sent`);
  assert.equal(sent.body.direction, "sent");
  assert.deepEqual(sent.body.events.map((e: any) => e.direction), ["sent"]);
  const received = await same(`/address/activity?address=${addr(A)}&direction=received&limit=5`);
  assert.equal(received.body.limit, 5);
  assert.deepEqual(received.body.events.map((e: any) => e.direction), ["inscribed"]);
});

test("400 and 404 of the indexer pass through the explorer unchanged", async () => {
  for (const path of [
    `/inscription/${ID0}/activity?limit=0`,
    `/inscription/${ID0}/activity?foo=1`,
    `/inscription/${ID0}/activity?limit=1&limit=2`,
    `/address/${addr(A)}/activity?direction=up`,
    `/address/${addr(A)}/activity?address=${addr(A)}`,
    "/address/activity",
    `/address/activity?address=script:5220${"01".repeat(32)}`,
  ]) {
    const answer = await same(path);
    assert.equal(answer.status, 400, path);
  }
  const missing = await same(`/inscription/${txid("7")}i0/activity`);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: "not found" });
});

test("the bulk route /activity is not relayed: the explorer answers 404", async () => {
  assert.equal((await get(indexer.url + "/activity")).status, 200);
  for (const path of ["/api/activity", "/api/activity?limit=1", "/api/activity/"]) {
    const answer = await get(base + path);
    assert.equal(answer.status, 404, path);
    assert.deepEqual(answer.body, { error: "unknown API route" }, path);
  }
});

test("a history the indexer cannot serve is a 503 through the explorer, with no-store", async () => {
  const db = new DatabaseSync(dbPath);
  db.exec("UPDATE meta SET value = 'pins-activity/9' WHERE key = 'activity_rule'");
  db.close();
  try {
    const answer = await same(`/inscription/${ID0}/activity`);
    assert.equal(answer.status, 503);
    assert.deepEqual(answer.body, { error: "history not available" });
    assert.equal((await same(`/address/${addr(A)}/activity`)).status, 503);
    assert.equal((await same(`/address/activity?address=${addr(A)}`)).status, 503);
  } finally {
    const back = new DatabaseSync(dbPath);
    back.exec("UPDATE meta SET value = 'pins-activity/1' WHERE key = 'activity_rule'");
    back.close();
  }
  assert.equal((await same(`/inscription/${ID0}/activity`)).status, 200);
});

test("an indexer that does not answer is a 503 of the explorer on the activity routes", async () => {
  await indexer.close();
  for (const path of [`/api/inscription/${ID0}/activity`, `/api/address/${addr(A)}/activity`, `/api/address/activity?address=${addr(A)}`]) {
    const answer = await get(base + path);
    assert.equal(answer.status, 503, path);
    assert.equal(answer.headers.get("cache-control"), "no-store", path);
    assert.equal(answer.headers.get("retry-after"), "5", path);
  }
});
