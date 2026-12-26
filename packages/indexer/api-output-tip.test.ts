// SPDX-License-Identifier: Apache-2.0

/**
 * An answer of the API belongs to one tip. These tests ask for the same thing again and again while the tip moves,
 * and nothing else in between: a request for something else could empty the kept answers and hide a stale one.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { createAnswerer, startApi } from "./api.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";
import { Store } from "./store.ts";

const T = (name: string): string => createHash("sha256").update(name).digest("hex");
const KEY = new Uint8Array(32).fill(9);
const OWNER = Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(4));
const OUTPUT = `${T("reveal")}:0`;

const block = (hash: string, height: number, ...txs: ChainTx[]): ChainBlock => ({
  hash,
  height,
  subsidy: 50n,
  txs: [{ txid: T(`coinbase ${hash}`), inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: OWNER }] }, ...txs],
});
const reveal: ChainTx = {
  txid: T("reveal"),
  inputs: [{ prevTxid: T("funding"), prevVout: 0, value: 20_000n, leafScript: itemsLeaf(KEY, [{ body: Uint8Array.of(1), contentType: "application/octet-stream" }]) }],
  outputs: [{ value: 10_000n, script: OWNER }],
};
const send: ChainTx = {
  txid: T("send"),
  inputs: [{ prevTxid: T("reveal"), prevVout: 0, value: 10_000n, p2mr: true, witnessItems: 3 }],
  outputs: [{ value: 9_000n, script: OWNER }],
};

type Answer = { known: boolean; spent: boolean | null; total: number; inscriptions: { id: string }[] };
type Seen = { tip: string | null; known: boolean; spent: boolean | null; total: number; ids: string[] };

async function poll(url: string, outpoint = OUTPUT): Promise<Seen> {
  const response = await fetch(`${url}/output/${outpoint}`);
  assert.equal(response.status, 200);
  const body = await response.json() as Answer;
  return { tip: response.headers.get("x-indexed-tip"), known: body.known, spent: body.spent, total: body.total, ids: body.inscriptions.map((item) => item.id) };
}

async function withStore(run: (store: Store, url: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "api-output-tip-"));
  const store = new Store(join(dir, "a.sqlite"), { network: "regtest" });
  store.commit(block("a", 1));
  const api = await startApi(store, 0, "regtest");
  try {
    await run(store, api.url);
  } finally {
    await api.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const UNKNOWN = { known: false, spent: null, total: 0, ids: [] };
const HELD = { known: true, spent: false, total: 1, ids: [`${T("reveal")}i0`] };

test("polling one output across the block that reveals a P2MR Inscription into it shows it at once", async () => {
  await withStore(async (store, url) => {
    assert.deepEqual(await poll(url), { tip: "1:a", ...UNKNOWN });
    assert.deepEqual(await poll(url), { tip: "1:a", ...UNKNOWN });
    store.commit(block("b", 2, reveal));
    assert.deepEqual(await poll(url), { tip: "2:b", ...HELD });
    assert.deepEqual(await poll(url), { tip: "2:b", ...HELD });
  });
});

test("polling one output across a reorg that drops its reveal goes back to unknown, and shows it again when it is mined again", async () => {
  await withStore(async (store, url) => {
    store.commit(block("b", 2, reveal));
    assert.deepEqual(await poll(url), { tip: "2:b", ...HELD });
    store.disconnect();
    assert.deepEqual(await poll(url), { tip: "1:a", ...UNKNOWN });
    // The replacing block has the same height, and does not hold the reveal.
    store.commit(block("b2", 2));
    assert.deepEqual(await poll(url), { tip: "2:b2", ...UNKNOWN });
    store.commit(block("c2", 3, reveal));
    assert.deepEqual(await poll(url), { tip: "3:c2", ...HELD });
  });
});

test("polling one output across a reorg that replaces its block between two polls goes back to unknown", async () => {
  await withStore(async (store, url) => {
    store.commit(block("b", 2, reveal));
    assert.deepEqual(await poll(url), { tip: "2:b", ...HELD });
    store.disconnect();
    store.commit(block("b2", 2));
    assert.deepEqual(await poll(url), { tip: "2:b2", ...UNKNOWN });
  });
});

test("polling one output across the block that spends it shows it spent and empty, and the output it moved to holds it", async () => {
  await withStore(async (store, url) => {
    store.commit(block("b", 2, reveal));
    assert.deepEqual(await poll(url), { tip: "2:b", ...HELD });
    store.commit(block("c", 3, send));
    assert.deepEqual(await poll(url), { tip: "3:c", known: true, spent: true, total: 0, ids: [] });
    assert.deepEqual(await poll(url, `${T("send")}:0`), { tip: "3:c", ...HELD });
    store.disconnect();
    assert.deepEqual(await poll(url), { tip: "2:b", ...HELD });
  });
});

test("reading outputs does not drop the collection view or a list that is kept for the same tip", async () => {
  await withStore(async (store) => {
    store.commit(block("b", 2, reveal));
    const api = await startApi(store, 0, "regtest");
    const read = async (path: string) => {
      const response = await fetch(`${api.url}${path}`);
      assert.equal(response.status, 200, path);
      await response.arrayBuffer();
    };
    try {
      await read("/collection");
      await read("/inscriptions");
      assert.deepEqual(api.cacheStats(), { hits: 0, misses: 2 });
      // Each output is computed once. The view and the list are still there after both.
      await read(`/output/${OUTPUT}`);
      await read(`/output/${T("coinbase b")}:0`);
      assert.deepEqual(api.cacheStats(), { hits: 0, misses: 4 });
      for (const path of ["/collection", "/pieces", "/pieces?offset=1&limit=1", "/inscriptions", `/output/${OUTPUT}`, "/collection", `/output/${T("coinbase b")}:0`]) await read(path);
      assert.deepEqual(api.cacheStats(), { hits: 7, misses: 4 });
      // The next tip drops all of them.
      store.commit(block("c", 3, send));
      for (const path of ["/collection", "/inscriptions", `/output/${OUTPUT}`, `/output/${T("coinbase b")}:0`, "/pieces"]) await read(path);
      assert.deepEqual(api.cacheStats(), { hits: 8, misses: 8 });
    } finally {
      await api.close();
    }
  });
});

test("every route whose answer is kept gives, at each tip, the answer a server that kept nothing gives", async () => {
  const routes = [
    `/output/${OUTPUT}`,
    `/output/${OUTPUT}?offset=0&limit=1`,
    "/inscriptions",
    "/inscriptions?sort=latest&limit=1",
    `/inscriptions?txid=${T("reveal")}`,
    `/inscriptions?locTxid=${T("reveal")}`,
    "/inscriptions?createdHeight=2",
    "/inscriptions?number=0",
    "/collection",
    "/pieces",
  ];
  const moves: ((store: Store) => void)[] = [
    (store) => { store.commit(block("b", 2, reveal)); },
    (store) => { store.commit(block("c", 3, send)); },
    (store) => { store.disconnect(); },
    (store) => { store.disconnect(); store.commit(block("b2", 2)); },
  ];
  for (const route of routes) {
    // One server per route, asked for that route only.
    await withStore(async (store, url) => {
      const read = async (base: string) => {
        const response = await fetch(`${base}${route}`);
        return { status: response.status, tip: response.headers.get("x-indexed-tip"), body: await response.json() as unknown };
      };
      await read(url);
      for (const move of moves) {
        move(store);
        const fresh = await startApi(store, 0, "regtest");
        try {
          assert.deepEqual(await read(url), await read(fresh.url), `${route} at ${store.tip()?.height}:${store.tip()?.hash}`);
        } finally {
          await fresh.close();
        }
      }
    });
  }
});

test("the number of kept answers of one tip has a limit, and the collection view is not one of them", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "api-output-tip-"));
  const store = new Store(join(dir, "a.sqlite"), { network: "regtest" });
  try {
    store.commit(block("a", 1, reveal));
    const { answer, cacheStats } = createAnswerer(store, "regtest");
    const output = (n: number) => answer({ method: "GET", url: `/output/${T(`nothing ${n}`)}:0` });
    const first = await answer({ method: "GET", url: `/output/${OUTPUT}` });
    await answer({ method: "GET", url: "/collection" });
    for (let n = 1; n < 1_000; n += 1) assert.equal((await output(n)).status, 200);
    assert.deepEqual(cacheStats(), { hits: 0, misses: 1_001 }, "999 outputs, the first one and the collection view");
    // 1,000 answers are kept: the first one is still there. It is now the one used last.
    assert.deepEqual(await answer({ method: "GET", url: `/output/${OUTPUT}` }), first);
    assert.deepEqual(cacheStats(), { hits: 1, misses: 1_001 });
    // One more drops the one used least recently, output 1. It is computed again, with the same answer.
    await output(1_000);
    await answer({ method: "GET", url: `/output/${OUTPUT}` });
    assert.deepEqual(cacheStats(), { hits: 2, misses: 1_002 });
    assert.equal(JSON.parse(String((await output(1)).body)).total, 0);
    assert.deepEqual(cacheStats(), { hits: 2, misses: 1_003 });
    await answer({ method: "GET", url: "/collection" });
    assert.deepEqual(cacheStats(), { hits: 3, misses: 1_003 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
