// SPDX-License-Identifier: Apache-2.0

/**
 * Activity history: what is recorded, how it is ordered, undone, migrated and served.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { startApi } from "./api.ts";
import { parseRawBlock, rawBlockHex, rpcBlockFromRaw } from "./chain.ts";
import { addressOf } from "./address.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";
import { Store } from "./store.ts";

const PUBKEY = new Uint8Array(32).fill(7);
const script = (fill: number) => new Uint8Array([0x52, 0x20, ...new Uint8Array(32).fill(fill)]);
const A = script(1);
const B = script(2);
const C = script(3);
const BURN = new Uint8Array([0x6a, 0x01, 0x00]);
const OTHER = new Uint8Array([0x51, 0x02, 0xaa, 0xbb]);
const addr = (s: Uint8Array) => addressOf(s, "regtest");
const txid = (tag: string) => tag.repeat(64).slice(0, 64);
const hex = (n: number) => n.toString(16);

type Item = { body: number; pointer?: bigint };
function reveal(id: string, items: Item[], outputs: { value: bigint; script: Uint8Array }[], value = 20_000n): ChainTx {
  return {
    txid: id,
    inputs: [{ prevTxid: txid("0"), prevVout: 0, value, leafScript: itemsLeaf(PUBKEY, items.map((item) => ({ body: Uint8Array.of(item.body), contentType: "text/plain", pointer: item.pointer ?? null }))) }],
    outputs,
  };
}
function spend(id: string, prev: string, vout: number, value: bigint, outputs: { value: bigint; script: Uint8Array }[]): ChainTx {
  return { txid: id, inputs: [{ prevTxid: prev, prevVout: vout, value }], outputs };
}
function block(height: number, txs: ChainTx[], coinbaseOutputs = [{ value: 50n, script: A }], time: number | null = 1_700_000_000 + height): ChainBlock {
  return {
    hash: hex(height).padStart(64, "0"),
    height,
    subsidy: 50n,
    time,
    txs: [{ txid: txid("c") .slice(0, 60) + hex(height).padStart(4, "0"), inputs: [{ coinbase: true, value: 50n }], outputs: coinbaseOutputs }, ...txs],
  };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pins-activity-"));
}

type Row = Record<string, unknown>;
function rows(path: string, sql: string): Row[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(sql).all() as Row[]).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}
function exec(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** Activity rows without seq, in chain order. */
function history(path: string): Row[] {
  return rows(path, "SELECT height, event_index, inscription_id, number, kind, txid, tx_index, vin, from_state, from_address, to_state, to_txid, to_vout, to_offset, to_address, via_fee, coinbase_txid, tx_fee_offset, coinbase_offset, from_direction, to_direction FROM activity ORDER BY height, event_index");
}

async function serve(path: string, run: (get: (p: string) => Promise<{ status: number; headers: Headers; body: any }>) => Promise<void>): Promise<void> {
  const store = new Store(path, { network: "regtest", readOnly: true });
  const api = await startApi(store, 0, "regtest");
  try {
    await run(async (p) => {
      const response = await fetch(api.url + p);
      return { status: response.status, headers: response.headers, body: await response.json() };
    });
  } finally {
    await api.close();
    store.close();
  }
}

const R1 = txid("a");
const T1 = txid("b");
const ID0 = R1 + "i0";

/** Reveal of one item to A at height 1, transfer to B at height 2. */
function simple(path: string): void {
  const store = new Store(path, { network: "regtest" });
  store.bindActivation(1);
  store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
  store.commit(block(2, [spend(T1, R1, 0, 10_000n, [{ value: 10_000n, script: B }])]));
  store.close();
}

test("a reveal and a transfer are two events, newest first, with block time and positions", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    const all = history(path);
    assert.equal(all.length, 2);
    assert.equal(all[0].kind, "inscribed");
    assert.equal(all[0].to_address, addr(A));
    assert.equal(all[0].from_direction, null);
    assert.equal(all[0].to_direction, "inscribed");
    assert.equal(all[1].kind, "moved");
    assert.equal(all[1].from_address, addr(A));
    assert.equal(all[1].to_address, addr(B));
    assert.equal(all[1].from_direction, "sent");
    assert.equal(all[1].to_direction, "received");
    assert.deepEqual(rows(path, "SELECT height, time, tx_count FROM blocks ORDER BY height"), [
      { height: 1, time: 1_700_000_001, tx_count: 2 },
      { height: 2, time: 1_700_000_002, tx_count: 2 },
    ]);
    await serve(path, async (get) => {
      const item = await get("/inscription/" + ID0 + "/activity");
      assert.equal(item.status, 200);
      assert.equal(item.headers.get("cache-control"), "no-store");
      assert.equal(item.headers.get("x-indexed-tip"), "2:" + hex(2).padStart(64, "0"));
      assert.equal(item.body.id, ID0);
      assert.equal(item.body.number, 0);
      assert.deepEqual(item.body.history, { complete: true, coveredFrom: 1 });
      assert.equal(item.body.total, 2);
      assert.equal(item.body.limit, 25);
      assert.equal(item.body.next, null);
      assert.deepEqual(item.body.events.map((e: any) => [e.height, e.eventIndex, e.event, e.kind, e.confirmations]), [[2, 0, "transferred", "moved", 1], [1, 0, "inscribed", "inscribed", 2]]);
      assert.equal(item.body.events[0].time, 1_700_000_002);
      assert.equal(item.body.events[0].txIndex, 1);
      assert.equal(item.body.events[0].txCount, 2);
      assert.equal(item.body.events[0].from.address, addr(A));
      assert.equal(item.body.events[1].from, null);
      const status = await get("/status");
      assert.deepEqual(status.body.history, { available: true, complete: true, coveredFrom: 1 });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("address and bulk events name their P2MR Inscription, with direction and other address", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    await serve(path, async (get) => {
      const from = await get("/address/" + addr(A) + "/activity");
      assert.equal(from.status, 200);
      assert.equal(from.body.address, addr(A));
      assert.equal(from.body.direction, "all");
      assert.equal(from.body.total, 2);
      for (const event of from.body.events) {
        assert.equal(event.id, ID0);
        assert.equal(event.number, 0);
      }
      assert.deepEqual(from.body.events.map((e: any) => [e.direction, e.otherAddress]), [["sent", addr(B)], ["inscribed", null]]);
      const upper = await get("/address/" + addr(A).toUpperCase() + "/activity");
      assert.equal(upper.status, 200);
      assert.equal(upper.body.address, addr(A));
      const query = await get("/address/activity?address=" + addr(B));
      assert.equal(query.status, 200);
      assert.deepEqual(query.body.events.map((e: any) => [e.direction, e.otherAddress, e.id]), [["received", addr(A), ID0]]);
      const sent = await get("/address/" + addr(B) + "/activity?direction=sent");
      assert.equal(sent.body.total, 0);
      assert.deepEqual(sent.body.events, []);
      const received = await get("/address/" + addr(A) + "/activity?direction=received");
      assert.deepEqual(received.body.events.map((e: any) => e.direction), ["inscribed"]);
      assert.equal(received.body.total, 1);
      const bulk = await get("/activity");
      assert.equal(bulk.status, 200);
      assert.equal(bulk.body.limit, 1000);
      assert.equal(bulk.body.total, 2);
      assert.deepEqual(bulk.body.events.map((e: any) => [e.height, e.id, e.number]), [[1, ID0, 0], [2, ID0, 0]]);
      const first = await get("/activity?limit=1");
      assert.equal(first.body.next, "1.0");
      const second = await get("/activity?limit=1&after=" + first.body.next);
      assert.deepEqual(second.body.events.map((e: any) => e.height), [2]);
      assert.equal(second.body.next, null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a self-move is listed once for the address, as self, and not as received or sent", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    store.commit(block(2, [spend(T1, R1, 0, 10_000n, [{ value: 10_000n, script: A }])]));
    store.close();
    const all = history(path);
    assert.equal(all[1].from_direction, "self");
    assert.equal(all[1].to_direction, "self");
    await serve(path, async (get) => {
      const item = await get("/inscription/" + ID0 + "/activity");
      assert.equal(item.body.events[0].event, "self");
      const wallet = await get("/address/" + addr(A) + "/activity");
      assert.equal(wallet.body.total, 2);
      assert.deepEqual(wallet.body.events.map((e: any) => e.direction), ["self", "inscribed"]);
      assert.equal(wallet.body.events[0].otherAddress, addr(A));
      assert.equal((await get("/address/" + addr(A) + "/activity?direction=received")).body.total, 1);
      assert.equal((await get("/address/" + addr(A) + "/activity?direction=sent")).body.total, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a burn keeps the OP_RETURN output and offset, and ends burned", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    store.commit(block(2, [spend(T1, R1, 0, 10_000n, [{ value: 4_000n, script: BURN }, { value: 6_000n, script: B }])]));
    store.close();
    const burn = history(path)[1];
    assert.equal(burn.to_state, "burned");
    assert.equal(burn.to_txid, T1);
    assert.equal(burn.to_vout, 0);
    assert.equal(burn.to_offset, "0");
    await serve(path, async (get) => {
      const item = await get("/inscription/" + ID0 + "/activity");
      const event = item.body.events[0];
      assert.equal(event.event, "burned");
      assert.equal(event.endState, "burned");
      assert.deepEqual(event.to, { state: "burned", txid: T1, vout: 0, offset: "0", address: null, script: "6a0100" });
      const wallet = await get("/address/" + addr(A) + "/activity?direction=sent");
      assert.equal(wallet.body.total, 1);
      assert.equal(wallet.body.events[0].direction, "sent");
      assert.equal(wallet.body.events[0].otherAddress, null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bit paid as a fee and placed by the coinbase is one event, with the fee hints", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    const F = txid("f");
    store.commit(block(1, [reveal(F, [{ body: 9 }], [], 10n)], [{ value: 60n, script: B }]));
    store.close();
    const all = history(path);
    assert.equal(all.length, 1);
    assert.equal(all[0].kind, "inscribed");
    assert.equal(all[0].via_fee, 1);
    assert.equal(all[0].tx_index, 1);
    assert.equal(all[0].tx_fee_offset, "0");
    assert.equal(all[0].coinbase_offset, "50");
    assert.equal(all[0].to_address, addr(B));
    await serve(path, async (get) => {
      const item = await get("/inscription/" + F + "i0/activity");
      const event = item.body.events[0];
      assert.equal(event.event, "inscribed");
      assert.equal(event.viaFee, true);
      assert.equal(event.coinbaseTxid, all[0].coinbase_txid);
      assert.equal(event.txFeeOffset, "0");
      assert.equal(event.coinbaseOffset, "50");
      assert.equal(event.to.address, addr(B));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fee bit the coinbase cannot place ends lost, still one event through the fees", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    const F = txid("f");
    // The coinbase claims only the subsidy, so the fee part of the coinbase input space is unclaimed.
    store.commit(block(1, [reveal(F, [{ body: 9 }], [], 10n)], [{ value: 50n, script: B }]));
    store.close();
    const all = history(path);
    assert.equal(all.length, 1);
    assert.equal(all[0].via_fee, 1);
    assert.equal(all[0].to_state, "lost");
    await serve(path, async (get) => {
      const event = (await get("/inscription/" + F + "i0/activity")).body.events[0];
      assert.equal(event.event, "inscribed");
      assert.equal(event.endState, "lost");
      assert.equal(event.viaFee, true);
      assert.equal(typeof event.coinbaseTxid, "string");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("events inside a block follow input index, offset and number, then reveals, then fee events", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    // Two items revealed into one output, the second one first in offset order is not assumed.
    store.commit(block(1, [reveal(R1, [{ body: 1 }, { body: 2 }], [{ value: 20_000n, script: A }])]));
    const M = txid("d");
    const N = txid("e");
    // One transaction spends the output holding both, and reveals a third.
    const move: ChainTx = {
      txid: M,
      inputs: [
        { prevTxid: R1, prevVout: 0, value: 20_000n },
        { prevTxid: txid("0"), prevVout: 1, value: 5_000n, leafScript: itemsLeaf(PUBKEY, [{ body: Uint8Array.of(3), contentType: "text/plain", pointer: null }]) },
      ],
      outputs: [{ value: 25_000n, script: B }],
    };
    store.commit(block(2, [move, reveal(N, [{ body: 4 }], [], 1_000n)], [{ value: 60n, script: C }]));
    store.close();
    const all = history(path);
    const at2 = all.filter((row) => row.height === 2);
    assert.deepEqual(at2.map((row) => [row.event_index, row.kind, row.number, row.via_fee]), [
      [0, "moved", 0, 0],
      [1, "moved", 1, 0],
      [2, "inscribed", 2, 0],
      [3, "inscribed", 3, 1],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second move in the same block records the holder just before that move", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    store.commit(block(2, [
      spend(T1, R1, 0, 10_000n, [{ value: 10_000n, script: B }]),
      spend(txid("d"), T1, 0, 10_000n, [{ value: 10_000n, script: C }]),
    ]));
    store.close();
    const moves = history(path).filter((row) => row.kind === "moved");
    assert.deepEqual(moves.map((row) => [row.event_index, row.from_address, row.to_address]), [[0, addr(A), addr(B)], [1, addr(B), addr(C)]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disconnect removes the events of the tip, and a reorg gives the history of a fresh index", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    const store = new Store(path, { network: "regtest" });
    store.disconnect();
    store.close();
    assert.equal(history(path).length, 1);
    assert.deepEqual(rows(path, "SELECT value FROM meta WHERE key = 'activity_tip'"), [{ value: "1:" + hex(1).padStart(64, "0") }]);
    const again = new Store(path, { network: "regtest" });
    again.commit(block(2, [spend(txid("9"), R1, 0, 10_000n, [{ value: 10_000n, script: C }])]));
    again.close();
    const fresh = join(dir, "fresh.sqlite");
    const other = new Store(fresh, { network: "regtest" });
    other.bindActivation(1);
    other.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    other.commit(block(2, [spend(txid("9"), R1, 0, 10_000n, [{ value: 10_000n, script: C }])]));
    other.close();
    assert.deepEqual(history(path), history(fresh));
    assert.equal(history(path)[1].to_address, addr(C));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an item created and moved in the same block loses both events when that block is disconnected", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }]), spend(T1, R1, 0, 10_000n, [{ value: 10_000n, script: B }])]));
    assert.equal(history(path).length, 2);
    store.disconnect();
    store.close();
    assert.equal(history(path).length, 0);
    assert.deepEqual(rows(path, "SELECT value FROM meta WHERE key = 'activity_tip'"), [{ value: "none" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A chain with several events per block, used for determinism. */
function chain(): ChainBlock[] {
  return [
    block(1, [reveal(R1, [{ body: 1 }, { body: 2 }], [{ value: 20_000n, script: A }])]),
    block(2, [spend(T1, R1, 0, 20_000n, [{ value: 20_000n, script: B }])]),
    block(3, [reveal(txid("f"), [{ body: 9 }], [], 10n), spend(txid("d"), T1, 0, 20_000n, [{ value: 10_000n, script: C }, { value: 10_000n, script: A }])], [{ value: 60n, script: B }]),
    block(4, [spend(txid("e"), txid("d"), 1, 10_000n, [{ value: 10_000n, script: OTHER }])]),
  ];
}

function build(path: string, batch: number, stopAfter?: number): void {
  const store = new Store(path, { network: "regtest" });
  store.bindActivation(1);
  if (batch > 1) store.startCommitBatch(batch);
  const blocks = chain();
  for (const entry of blocks) {
    if (stopAfter !== undefined && entry.height > stopAfter) break;
    store.commit(entry);
  }
  store.endCommitBatch();
  store.close();
}

test("batch size 1 and 64, a restart and a reorg give the same activity rows", () => {
  const dir = tempDir();
  try {
    const one = join(dir, "one.sqlite");
    const many = join(dir, "many.sqlite");
    build(one, 1);
    build(many, 64);
    assert.ok(history(one).length >= 6);
    assert.deepEqual(history(one), history(many));

    const restart = join(dir, "restart.sqlite");
    build(restart, 1, 2);
    const store = new Store(restart, { network: "regtest" });
    for (const entry of chain().slice(2)) store.commit(entry);
    store.close();
    assert.deepEqual(history(restart), history(one));

    const reorg = join(dir, "reorg.sqlite");
    build(reorg, 64);
    const writer = new Store(reorg, { network: "regtest" });
    writer.disconnect();
    writer.commit(chain()[3]);
    writer.close();
    assert.deepEqual(history(reorg), history(one));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pages of an item, an address and the bulk route join without a gap or a repeat, also at a fee event", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "one.sqlite");
    build(path, 1);
    await serve(path, async (get) => {
      const bulk = (await get("/activity")).body.events;
      for (const limit of [1, 2, 3]) {
        const seen: any[] = [];
        let token: string | null = null;
        for (let guard = 0; guard < 50; guard += 1) {
          const page: { status: number; body: any } = await get("/activity?limit=" + limit + (token ? "&after=" + token : ""));
          assert.equal(page.status, 200);
          seen.push(...page.body.events);
          token = page.body.next;
          if (token === null) break;
          assert.equal(token, page.body.events.at(-1).height + "." + page.body.events.at(-1).eventIndex);
        }
        assert.deepEqual(seen, bulk);
      }
      const item = bulk.find((e: any) => e.viaFee);
      assert.ok(item, "a fee event exists");
      const full = (await get("/inscription/" + item.id + "/activity")).body.events;
      const paged: any[] = [];
      let token: string | null = null;
      do {
        const page: { body: any } = await get("/inscription/" + item.id + "/activity?limit=1" + (token ? "&before=" + token : ""));
        paged.push(...page.body.events);
        token = page.body.next;
      } while (token !== null);
      assert.deepEqual(paged, full);
      const holder = bulk.find((e: any) => e.to.address)?.to.address;
      const wallet = (await get("/address/" + holder + "/activity")).body.events;
      const walletPaged: any[] = [];
      token = null;
      do {
        const page: { body: any } = await get("/address/" + holder + "/activity?limit=1" + (token ? "&before=" + token : ""));
        walletPaged.push(...page.body.events);
        token = page.body.next;
      } while (token !== null);
      assert.deepEqual(walletPaged, wallet);
      assert.equal(wallet.length, (await get("/address/" + holder + "/activity")).body.total);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("strict input checks answer 400, never an empty 200", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    await serve(path, async (get) => {
      const base = "/inscription/" + ID0 + "/activity";
      const bad = [
        base + "?limit=101", base + "?limit=0", base + "?limit=x", base + "?limit=", base + "?limit=1&limit=2",
        base + "?before=1", base + "?before=1.", base + "?before=.1", base + "?before=1.2.3", base + "?before=-1.0",
        base + "?before=1234567890123456.0", base + "?foo=1", base + "?after=1.0", base + "?before=1.0&before=2.0",
        "/inscription/" + ID0.toUpperCase() + "/activity",
        "/inscription/" + R1 + "i01/activity",
        "/inscription/abc/activity",
        "/address/activity",
        "/address/activity?address=x",
        "/address/" + addr(A) + "/activity?direction=up",
        "/address/" + addr(A) + "/activity?direction=all&direction=sent",
        "/address/" + addr(A) + "/activity?address=" + addr(A),
        "/address/activity?address=" + addr(A) + "&address=" + addr(A),
        "/address/script:5220" + "01".repeat(32) + "/activity",
        "/address/activity?address=script:5220" + "01".repeat(32),
        "/address/script:6a0100/activity",
        "/address/activity?address=script:6a",
        "/address/script:51AA/activity",
        "/address/script:51a/activity",
        "/address/script:/activity",
        "/address/" + addr(A).slice(0, 10) + addr(A).slice(10).toUpperCase() + "/activity",
        "/address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4/activity",
        "/activity?before=1.0",
        "/activity?limit=1001",
        "/activity?limit=1&limit=1",
      ];
      for (const p of bad) {
        const answer = await get(p);
        assert.equal(answer.status, 400, p + " -> " + answer.status + " " + JSON.stringify(answer.body));
        assert.equal(answer.headers.get("cache-control"), "no-store", p);
      }
      const p2mrScript = await get("/address/activity?address=script:5220" + "01".repeat(32));
      assert.match(p2mrScript.body.error, /P2MR address/);
      // A script holder is answered, in the path (percent-encoded colon) and with ?address=.
      const scriptHolder = "script:" + Buffer.from(OTHER).toString("hex");
      assert.equal((await get("/address/" + encodeURIComponent(scriptHolder) + "/activity")).status, 200);
      assert.equal((await get("/address/activity?address=" + encodeURIComponent(scriptHolder))).status, 200);
      // A well-formed address never seen is 200 and empty, with a complete history.
      const unused = await get("/address/" + addr(C) + "/activity");
      assert.equal(unused.status, 200);
      assert.deepEqual(unused.body.events, []);
      assert.equal(unused.body.history.complete, true);
      // An id that names no P2MR Inscription is 404.
      const missing = await get("/inscription/" + txid("7") + "i0/activity");
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get("cache-control"), "no-store");
      // Leading zeros in a page token are digits and name the same position.
      const zeros = await get(base + "?before=0002.0000");
      assert.equal(zeros.status, 200);
      assert.deepEqual(zeros.body.events.map((e: any) => e.height), [1]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing block time is null", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])], undefined, null));
    store.close();
    await serve(path, async (get) => {
      assert.equal((await get("/inscription/" + ID0 + "/activity")).body.events[0].time, null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Make a file look like one written by 1.6.0 or earlier: no history table, columns or keys. */
function stripHistory(path: string): void {
  exec(path, "DROP TABLE activity; ALTER TABLE blocks DROP COLUMN time; ALTER TABLE blocks DROP COLUMN tx_count; DELETE FROM meta WHERE key LIKE 'activity_%';");
}

test("a file written before the history existed is migrated with a partial history from its tip + 1", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    stripHistory(path);
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(3, [spend(txid("d"), T1, 0, 10_000n, [{ value: 10_000n, script: C }])]));
    store.close();
    assert.deepEqual(history(path).map((row) => row.height), [3]);
    await serve(path, async (get) => {
      const item = await get("/inscription/" + ID0 + "/activity");
      assert.equal(item.status, 200);
      assert.deepEqual(item.body.history, { complete: false, coveredFrom: 3 });
      assert.equal(item.body.total, null);
      assert.deepEqual((await get("/status")).body.history, { available: true, complete: false, coveredFrom: 3 });
    });
    // Right after the migration, before any new block, coveredFrom is above the tip: partial, with no range.
    const again = join(dir, "again.sqlite");
    simple(again);
    stripHistory(again);
    new Store(again, { network: "regtest" }).close();
    await serve(again, async (get) => {
      const item = await get("/inscription/" + ID0 + "/activity");
      assert.deepEqual(item.body.history, { complete: false, coveredFrom: null });
      assert.deepEqual(item.body.events, []);
      assert.equal(item.body.total, null);
    });
    // A resync and a full follow make the history complete again.
    const resync = new Store(path, { network: "regtest" });
    resync.resync();
    resync.bindActivation(1);
    resync.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    resync.close();
    await serve(path, async (get) => {
      assert.deepEqual((await get("/status")).body.history, { available: true, complete: true, coveredFrom: 1 });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reorg below the first covered block of a partial history keeps coveredFrom", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    stripHistory(path);
    const store = new Store(path, { network: "regtest" });
    store.commit(block(3, [spend(txid("d"), T1, 0, 10_000n, [{ value: 10_000n, script: C }])]));
    store.disconnect();
    store.disconnect();
    store.close();
    await serve(path, async (get) => {
      // coveredFrom 3 is above the tip 1, so the answer is partial with no range.
      assert.deepEqual((await get("/status")).body.history, { available: true, complete: false, coveredFrom: null });
    });
    assert.deepEqual(rows(path, "SELECT value FROM meta WHERE key = 'activity_from'"), [{ value: "3" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The file as an older version (1.4.0, 1.5.0 or 1.6.0) left it after it added a block, or replaced the tip, in a
 * database that this indexer wrote with its activity history. The three versions left the same file, byte for byte.
 */
function olderVersion(mode: string, path: string): void {
  const fixture = readFileSync(join(import.meta.dirname, "fixtures", "activity-downgrade-" + mode + ".sql"), "utf8");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(fixture);
  } finally {
    db.close();
  }
}

for (const version of ["1.4.0", "1.5.0", "1.6.0"]) {
  test("a downgrade to " + version + " that adds a block or replaces the tip is detected, and stale rows are cleared", async () => {
    const dir = tempDir();
    try {
      for (const mode of ["add", "reorg"]) {
        const path = join(dir, mode + ".sqlite");
        // The fixture is the whole file, as the older version left it.
        olderVersion(mode, path);
        // The older version left the activity rows and activity_tip as they were.
        assert.equal(history(path).length, 2, version + " " + mode);
        // A read-only reader sees the mismatch and serves no history.
        await serve(path, async (get) => {
          const item = await get("/inscription/" + ID0 + "/activity");
          assert.equal(item.status, 503, version + " " + mode);
          assert.equal(item.headers.get("cache-control"), "no-store");
          assert.equal((await get("/activity")).status, 503);
          assert.equal((await get("/status")).body.history.available, false);
        });
        const store = new Store(path, { network: "regtest" });
        const tip = store.tip()!;
        // Indexing goes on past the stale height.
        store.commit(block(tip.height + 1, []));
        store.close();
        const after = history(path);
        assert.deepEqual(after, [], version + " " + mode);
        await serve(path, async (get) => {
          assert.deepEqual((await get("/status")).body.history, { available: true, complete: false, coveredFrom: tip.height + 1 });
          assert.equal((await get("/activity")).body.history.complete, false);
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a downgrade that ends at the same tip with the tip block rewritten is detected by its missing transaction count", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    exec(path, "UPDATE blocks SET time = NULL, tx_count = NULL WHERE height = 2");
    await serve(path, async (get) => {
      assert.equal((await get("/activity")).status, 503);
    });
    new Store(path, { network: "regtest" }).close();
    assert.equal(history(path).length, 0);
    await serve(path, async (get) => {
      assert.deepEqual((await get("/status")).body.history, { available: true, complete: false, coveredFrom: null });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a changed activity_tip is not served as a complete history", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    exec(path, "UPDATE meta SET value = '1:" + hex(1).padStart(64, "0") + "' WHERE key = 'activity_tip'");
    await serve(path, async (get) => {
      assert.equal((await get("/inscription/" + ID0 + "/activity")).status, 503);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file with no activity table, opened read-only, answers 503 on the history routes", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    stripHistory(path);
    await serve(path, async (get) => {
      const item = await get("/inscription/" + ID0 + "/activity");
      assert.equal(item.status, 503);
      assert.equal(item.headers.get("cache-control"), "no-store");
      assert.deepEqual((await get("/status")).body.history, { available: false, complete: false, coveredFrom: null });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown activity rule is not served", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    exec(path, "UPDATE meta SET value = 'pins-activity/2' WHERE key = 'activity_rule'");
    await serve(path, async (get) => {
      assert.equal((await get("/activity")).status, 503);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the single-writer guard still refuses a second writer, and readers see no uncommitted rows", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    const first = new Store(path, { network: "regtest" });
    const second = new Store(path, { network: "regtest" });
    first.commit(block(3, []));
    assert.throws(() => second.commit(block(3, [])), /another process has written/);
    first.startCommitBatch(64);
    first.commit(block(4, [spend(txid("d"), T1, 0, 10_000n, [{ value: 10_000n, script: C }])]));
    const reader = new Store(path, { network: "regtest", readOnly: true });
    assert.equal(reader.bulkActivity({ limit: 10, before: null, after: null }).total, 2);
    first.endCommitBatch();
    assert.equal(reader.bulkActivity({ limit: 10, before: null, after: null }).total, 3);
    reader.close();
    first.close();
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the last event of each P2MR Inscription agrees with its current location and holder", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "one.sqlite");
    build(path, 1);
    const items = rows(path, "SELECT id, loc_state, loc_txid, loc_vout, loc_offset, owner_address FROM inscriptions");
    for (const item of items) {
      const last = rows(path, "SELECT * FROM activity WHERE inscription_id = '" + item.id + "' ORDER BY height DESC, event_index DESC LIMIT 1")[0];
      assert.ok(last, String(item.id));
      assert.equal(last.to_state, item.loc_state, String(item.id));
      if (item.loc_state === "located") {
        assert.equal(last.to_txid, item.loc_txid);
        assert.equal(last.to_vout, item.loc_vout);
        assert.equal(last.to_offset, item.loc_offset);
        assert.equal(last.to_address, item.owner_address);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changing an activity row or a block time does not change the state hash", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    const before = rows(path, "SELECT state_hash FROM blocks WHERE height = 2")[0].state_hash;
    exec(path, "UPDATE blocks SET time = 5; UPDATE activity SET to_address = 'x'");
    const store = new Store(path, { network: "regtest" });
    assert.equal(store.tip()?.stateHash, before);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a kill during a batch drops its uncommitted activity rows", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    const store = new Store(path, { network: "regtest" });
    store.startCommitBatch(64);
    store.commit(block(3, [spend(txid("d"), T1, 0, 10_000n, [{ value: 10_000n, script: C }])]));
    store.abandon();
    assert.equal(history(path).length, 2);
    const again = new Store(path, { network: "regtest" });
    assert.equal(again.tip()?.height, 2);
    again.close();
    assert.deepEqual(rows(path, "SELECT value FROM meta WHERE key = 'activity_tip'"), [{ value: "2:" + hex(2).padStart(64, "0") }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("the header time of a raw block is read from bytes 68 to 71", () => {
  const hexText = rawBlockHex({ previousblockhash: undefined, tx: [{ txid: "00", hex: coinbaseHexForTime(), vin: [], vout: [] }], time: 1_798_188_250 });
  const raw = parseRawBlock(Buffer.from(hexText, "hex"));
  assert.equal(raw.time, 1_798_188_250);
  assert.equal(rpcBlockFromRaw(raw, "00", 1).time, 1_798_188_250);
});

test("a move paid as a fee comes after the reveals of later transactions", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    // The move of the item is paid as a fee (no outputs), then a later transaction reveals another item.
    store.commit(block(2, [
      spend(T1, R1, 0, 10_000n, []),
      reveal(txid("e"), [{ body: 2 }], [{ value: 5_000n, script: B }], 5_000n),
    ], [{ value: 60n, script: C }]));
    store.close();
    const at2 = history(path).filter((row) => row.height === 2);
    assert.deepEqual(at2.map((row) => [row.event_index, row.kind, row.via_fee]), [[0, "inscribed", 0], [1, "moved", 1]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("moves of items held by one output are ordered by offset, then number, whatever order they arrived in", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    // Item 0 lands at offset 0 of R1:0, item 1 at offset 0 of R1:1.
    store.commit(block(1, [reveal(R1, [{ body: 1 }, { body: 2, pointer: 10_000n }], [{ value: 10_000n, script: A }, { value: 10_000n, script: A }])]));
    // The merge spends R1:1 first, so item 1 arrives first in the merged output, at offset 0; item 0 follows at 10,000.
    const merge: ChainTx = {
      txid: T1,
      inputs: [{ prevTxid: R1, prevVout: 1, value: 10_000n }, { prevTxid: R1, prevVout: 0, value: 10_000n }],
      outputs: [{ value: 20_000n, script: B }],
    };
    store.commit(block(2, [merge]));
    store.close();
    const merged = history(path).filter((row) => row.height === 2);
    assert.deepEqual(merged.map((row) => [row.number, row.to_offset]), [[1, "0"], [0, "10000"]]);
    const again = new Store(path, { network: "regtest" });
    again.commit(block(3, [spend(txid("d"), T1, 0, 20_000n, [{ value: 20_000n, script: C }])]));
    again.close();
    const moved = history(path).filter((row) => row.height === 3);
    assert.deepEqual(moved.map((row) => [row.event_index, row.number, row.from_address]), [[0, 1, addr(B)], [1, 0, addr(B)]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fee events of two paying transactions follow the order of those transactions, not their input indexes", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    const R2 = txid("9");
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }]), reveal(R2, [{ body: 2 }], [{ value: 10_000n, script: A }])]));
    // The first paying transaction spends the item as its input 1; the second spends its item as its input 0.
    const first: ChainTx = { txid: txid("d"), inputs: [{ prevTxid: txid("0"), prevVout: 5, value: 1_000n }, { prevTxid: R1, prevVout: 0, value: 10_000n }], outputs: [] };
    const second: ChainTx = { txid: txid("e"), inputs: [{ prevTxid: R2, prevVout: 0, value: 10_000n }], outputs: [] };
    store.commit(block(2, [first, second], [{ value: 80n, script: C }]));
    store.close();
    const at2 = history(path).filter((row) => row.height === 2);
    assert.deepEqual(at2.map((row) => [row.event_index, row.number, row.tx_index, row.vin, row.via_fee]), [[0, 0, 1, 1, 1], [1, 1, 2, 0, 1]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a burn at a non-zero offset keeps that offset", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    // The item sits at offset 5,000 of its output.
    store.commit(block(1, [reveal(R1, [{ body: 1, pointer: 5_000n }], [{ value: 20_000n, script: A }])]));
    // It lands 2,000 bits into the OP_RETURN output.
    store.commit(block(2, [spend(T1, R1, 0, 20_000n, [{ value: 3_000n, script: B }, { value: 17_000n, script: BURN }])]));
    store.close();
    const burn = history(path)[1];
    assert.equal(burn.to_state, "burned");
    assert.equal(burn.to_txid, T1);
    assert.equal(burn.to_vout, 1);
    assert.equal(burn.to_offset, "2000");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fee bit that the coinbase places in an OP_RETURN output ends burned, with that output", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    const F = txid("f");
    store.commit(block(1, [reveal(F, [{ body: 9 }], [], 10n)], [{ value: 60n, script: BURN }]));
    store.close();
    const all = history(path);
    assert.equal(all.length, 1);
    assert.equal(all[0].via_fee, 1);
    assert.equal(all[0].to_state, "burned");
    assert.equal(all[0].to_vout, 0);
    assert.equal(all[0].to_offset, "50");
    await serve(path, async (get) => {
      const event = (await get("/inscription/" + F + "i0/activity")).body.events[0];
      assert.equal(event.event, "inscribed");
      assert.equal(event.endState, "burned");
      assert.equal(event.viaFee, true);
      assert.deepEqual(event.to, { state: "burned", txid: all[0].coinbase_txid, vout: 0, offset: "50", address: null, script: "6a0100" });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a script:5220 address that is not 32 bytes long is accepted, in the path and with ?address=", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    await serve(path, async (get) => {
      for (const hexText of ["5220", "5220" + "01".repeat(31), "5220" + "01".repeat(33), "5220" + "01".repeat(32) + "00"]) {
        const holder = "script:" + hexText;
        for (const p of ["/address/" + encodeURIComponent(holder) + "/activity", "/address/activity?address=" + encodeURIComponent(holder)]) {
          const answer = await get(p);
          assert.equal(answer.status, 200, p);
          assert.equal(answer.body.address, holder);
          assert.deepEqual(answer.body.events, []);
        }
      }
      // The 32-byte P2MR script itself is still refused.
      assert.equal((await get("/address/activity?address=script:5220" + "01".repeat(32))).status, 400);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direction=received of an address with a self-move lists the received rows only", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    const store = new Store(path, { network: "regtest" });
    store.bindActivation(1);
    store.commit(block(1, [reveal(R1, [{ body: 1 }], [{ value: 10_000n, script: A }])]));
    store.commit(block(2, [spend(T1, R1, 0, 10_000n, [{ value: 10_000n, script: A }])]));
    store.close();
    await serve(path, async (get) => {
      const received = await get("/address/" + addr(A) + "/activity?direction=received");
      assert.equal(received.status, 200);
      assert.equal(received.body.total, 1);
      assert.deepEqual(received.body.events.map((e: any) => [e.height, e.direction, e.event]), [[1, "inscribed", "inscribed"]]);
      const query = await get("/address/activity?address=" + addr(A) + "&direction=received");
      assert.deepEqual(query.body.events.map((e: any) => [e.height, e.direction]), [[1, "inscribed"]]);
      const sent = await get("/address/" + addr(A) + "/activity?direction=sent");
      assert.deepEqual(sent.body.events, []);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a resync removes every activity row", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "i.sqlite");
    simple(path);
    const store = new Store(path, { network: "regtest" });
    store.resync();
    store.close();
    assert.equal(history(path).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function coinbaseHexForTime(): string {
  const script = Buffer.from([0x03, 0x01, 0x00, 0x00]);
  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(50n);
  return Buffer.concat([
    Buffer.from([0x01, 0x00, 0x00, 0x00]), Buffer.from([0x01]), Buffer.alloc(32), Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from([script.length]), script, Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.from([0x01]), value,
    Buffer.from([0x01]), Buffer.from([0x51]), Buffer.alloc(4),
  ]).toString("hex");
}
