// SPDX-License-Identifier: Apache-2.0

/**
 * A block that creates a P2MR Inscription can move it too: a later transaction spends the reveal, or its bit is paid as
 * fee and the coinbase places it. When a reorg drops that block, nothing of it may stay (PINS-2 §4.3): the store
 * must be the same as one that never saw the block, in memory, in the database and in every state hash that follows.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { itemsLeaf } from "../inscriber/reveal.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";
import { Store } from "./store.ts";

const T = (name: string): string => createHash("sha256").update(name).digest("hex");
const KEY = new Uint8Array(32).fill(9);
const owner = (fill: number): Uint8Array => Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(fill));

const block = (height: number, branch: string, txs: ChainTx[] = [], fee = 0n): ChainBlock => ({
  hash: T(`block ${height} ${branch}`),
  height,
  subsidy: 50n,
  txs: [
    { txid: T(`coinbase ${height} ${branch}`), inputs: [{ coinbase: true, value: 50n + fee }], outputs: [{ value: 50n + fee, script: owner(1) }] },
    ...txs,
  ],
});
/** One P2MR Inscription in an output of 10,000 bits. With `paid`, there is no such output: its bit is fee. */
const reveal = (name: string, paid = false): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(`funding ${name}`), prevVout: 0, value: 10_000n, leafScript: itemsLeaf(KEY, [{ body: Uint8Array.of(1), contentType: "application/octet-stream" }]) }],
  outputs: paid ? [{ value: 0n, script: Uint8Array.of(0x6a) }] : [{ value: 10_000n, script: owner(4) }],
});
const send = (from: string, name: string, to: number): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(from), prevVout: 0, value: 10_000n }],
  outputs: [{ value: 10_000n, script: owner(to) }],
});

const state = (store: Store) => {
  const seen = (items: ReturnType<Store["selectInscriptions"]>) => items.map(({ id, number, flags, location, locationHeight, ownerAddress }) => ({
    id, number, flags, locationHeight, ownerAddress, place: location.state === "located" ? `${location.txid}:${location.vout}:${location.offset}` : location.state,
  }));
  return { tip: store.tip(), size: store.indexer.size, stored: seen(store.selectInscriptions({})), selected: seen(store.indexer.select()) };
};

type Case = { name: string; dropped: ChainBlock[]; next: ChainBlock[] };
const moved = [reveal("item"), send("item", "moved", 5)];
const CASES: Case[] = [
  { name: "an item that was moved in its block, then empty blocks", dropped: [block(2, "a", moved)], next: [block(2, "b"), block(3, "b"), block(4, "b")] },
  { name: "the same two transactions again", dropped: [block(2, "a", moved)], next: [block(2, "b", moved), block(3, "b", [send("moved", "later", 6)])] },
  { name: "the reveal again, and its move in a later block", dropped: [block(2, "a", moved)], next: [block(2, "b", moved.slice(0, 1)), block(3, "b", moved.slice(1))] },
  { name: "another item, which takes the number", dropped: [block(2, "a", moved)], next: [block(2, "b", [reveal("other")]), block(3, "b", moved)] },
  { name: "an item whose bit was paid as fee", dropped: [block(2, "a", [reveal("item", true)], 10_000n)], next: [block(2, "b"), block(3, "b", [reveal("item", true)], 10_000n)] },
  { name: "an older item that was moved twice in the dropped block", dropped: [block(2, "a", [send("old", "once", 5), send("once", "twice", 6)])], next: [block(2, "b"), block(3, "b", [send("old", "once", 5)])] },
  { name: "two dropped blocks, with a move in the second one", dropped: [block(2, "a", moved), block(3, "a", [send("moved", "later", 6)])], next: [block(2, "b"), block(3, "b", moved), block(4, "b")] },
];

for (const { name, dropped, next } of CASES) {
  test(`a reorg leaves nothing of a dropped block: ${name}`, () => {
    const reorged = new Store(":memory:");
    const clean = new Store(":memory:");
    try {
      for (const store of [reorged, clean]) store.commit(block(1, "a", [reveal("old")]));
      for (const each of dropped) reorged.commit(each);
      for (const each of dropped) {
        assert.equal(reorged.tip()?.height, 1 + dropped.length - dropped.indexOf(each));
        reorged.disconnect();
      }
      assert.deepEqual(state(reorged), state(clean), "after the disconnect");
      for (const each of next) {
        assert.equal(reorged.commit(each), clean.commit(each), `the state hash of block ${each.height}`);
        assert.deepEqual(state(reorged), state(clean), `block ${each.height}`);
      }
    } finally {
      reorged.close();
      clean.close();
    }
  });
}
