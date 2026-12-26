// SPDX-License-Identifier: Apache-2.0

/**
 * The items of the collection are read once per view, and read again only when a P2MR Inscription may have changed. Each
 * answer is compared with the one of a store that keeps nothing, so an answer from kept items that is wrong fails here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeGenesisField } from "../inscriber/preflight.ts";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { leafFromDigests, leafListRoot } from "../protocol/merkle.mjs";
import { createAnswerer, type Answerer } from "./api.ts";
import { traitsFromMetadata, type CollectionProfile } from "./collection.ts";
import type { ChainBlock, ChainTx, InscriptionQuery } from "./pins.ts";
import { Store } from "./store.ts";

const KEY = new Uint8Array(32).fill(9);
const TYPE = "application/octet-stream";
const SECRET = Buffer.alloc(32, 0x11);
const sha = (value: Uint8Array | string): Buffer => createHash("sha256").update(value).digest();
const T = (name: string): string => sha(name).toString("hex");
const owner = (tag: number): Uint8Array => Uint8Array.from([0x52, 0x20, ...new Uint8Array(32).fill(tag)]);
const text = (value: string): Buffer => Buffer.concat([value.length < 24 ? Buffer.of(0x60 | value.length) : Buffer.of(0x78, value.length), Buffer.from(value)]);
const bytes = (value: Uint8Array): Buffer => Buffer.concat([Buffer.of(0x58, value.length), value]);

const trait = (type: string, value: Buffer): Buffer => Buffer.concat([Buffer.of(0xa2), text("trait_type"), text(type), text("value"), value]);
/** CBOR { meta: { name, attributes } }. */
const metadataWith = (name: string, attributes: Buffer): Buffer => Buffer.concat([
  Buffer.of(0xa1), text("meta"), Buffer.of(0xa2), text("name"), text(name), text("attributes"), attributes,
]);
/** Its attributes are [{ trait_type: "Kind", value: "K<number>" }]. */
const metadata = (number: number, name = `#${number}`): Buffer =>
  metadataWith(name, Buffer.concat([Buffer.of(0x81), trait("Kind", text(`K${number}`))]));
const LEAF_LIST = Buffer.concat([1, 2].map((number) => leafFromDigests(number, sha(Uint8Array.of(number)), sha(metadata(number)))));
const ROOT = leafListRoot(LEAF_LIST) as string;

/** A reserve of one item: the one whose Kind is K1. */
const PROFILE: CollectionProfile = {
  name: "Set", namePrefix: "#", supply: 2, first: 1, itemType: TYPE, root: ROOT,
  reserveGroups: [{ trait_type: "Kind", value: "K1", count: 1 }], reserveExtra: 0, reserveCount: 1,
};

const block = (height: number, branch = "a", ...txs: ChainTx[]): ChainBlock => ({
  hash: T(`block ${height} ${branch}`),
  height,
  subsidy: 50n,
  txs: [{ txid: T(`coinbase ${height} ${branch}`), inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: owner(1) }] }, ...txs],
});
const reveal = (name: string, items: Parameters<typeof itemsLeaf>[1]): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(`funding ${name}`), prevVout: 0, value: 20_000n, leafScript: itemsLeaf(KEY, items) }],
  outputs: items.map(() => ({ value: 10_000n, script: owner(4) })),
});
const piece = (number: number): ChainTx => reveal(`piece ${number}`, [{ body: Uint8Array.of(number), contentType: TYPE, metadata: metadata(number) }]);
const move = (from: string, name: string, tag: number): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(from), prevVout: 0, value: 10_000n }],
  outputs: [{ value: 10_000n, script: owner(tag) }],
});
const saleReveal = reveal("sale reveal", [{
  body: new Uint8Array(),
  contentType: TYPE,
  metadata: Buffer.concat([Buffer.of(0xa3), text("schema"), text("pins-sale-reveal/1"), text("root"), bytes(Buffer.from(ROOT, "hex")), text("sale_secret"), bytes(SECRET)]),
}]);

async function genesis(sale: boolean, list: Buffer = LEAF_LIST): Promise<ChainTx> {
  const field5 = await encodeGenesisField({
    schema: "pins-collection/1", name: "Set", supply: 2, first: 1, namePrefix: "#", itemType: TYPE,
    root: leafListRoot(list) as string, issuer: Buffer.from(KEY).toString("hex"), ...(sale ? { saleCommitment: sha(SECRET).toString("hex") } : {}),
  });
  return reveal("genesis", [
    { body: new TextEncoder().encode('{"name":"Set"}'), contentType: "application/json", metadata: field5 },
    { body: new Uint8Array(list), contentType: TYPE },
  ]);
}

const PATHS = ["/collection", "/pieces", "/pieces/1", "/pieces/2", "/pieces?authentic=1"];
const askAll = async (answerer: Answerer): Promise<{ status: number; body: string }[]> => {
  const answers = [];
  for (const url of PATHS) {
    const { status, headers, body } = await answerer.answer({ method: "GET", url });
    answers.push({ status, headers, body: Buffer.from(body).toString() });
  }
  return answers;
};

type Setup = {
  writer: Store;
  /** Asks every route, compares with a store that keeps nothing, and gives how often the collection was read for it. */
  reads: (label: string) => Promise<number>;
  /** How many rows were read by their id for those answers. A leaf list is looked up by its id when the collection is read. */
  rowsById: () => number;
  collection: () => Promise<Record<string, unknown>>;
  piece: (number: number) => Promise<Record<string, unknown>>;
};

/** The answers come from a reader of its own, as in the indexer process, and then from the store that writes. */
async function withStores(run: (setup: Setup) => Promise<void>, options: { undoDepth?: number; profile?: CollectionProfile } = {}): Promise<void> {
  for (const separate of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "collection-items-"));
    const path = join(dir, "index.sqlite");
    const writer = new Store(path, options);
    const asked = separate ? new Store(path, { ...options, readOnly: true }) : writer;
    try {
      let count = 0;
      const select = asked.selectInscriptions.bind(asked);
      asked.selectInscriptions = (query: InscriptionQuery) => {
        if (query.leafIssuer !== undefined && query.txid === undefined) count += 1;
        return select(query);
      };
      let byId = 0;
      const getRow = asked.indexer.get.bind(asked.indexer);
      asked.indexer.get = (id: string) => {
        byId += 1;
        return getRow(id);
      };
      const answerer = createAnswerer(asked, "regtest");
      const get = async (url: string) => JSON.parse(Buffer.from((await answerer.answer({ method: "GET", url })).body).toString()) as Record<string, unknown>;
      await run({
        writer,
        reads: async (label) => {
          count = 0;
          byId = 0;
          const answers = await askAll(answerer);
          const reads = count;
          const fresh = new Store(path, { ...options, readOnly: true });
          try {
            assert.deepEqual(answers, await askAll(createAnswerer(fresh, "regtest")), `${label}, ${separate ? "two stores" : "one store"}`);
          } finally {
            fresh.close();
          }
          return reads;
        },
        rowsById: () => byId,
        collection: () => get("/collection"),
        piece: (number) => get(`/pieces/${number}`),
      });
    } finally {
      if (separate) asked.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

test("the collection is read once for a tip, and not again for blocks that change no P2MR Inscription", async () => {
  const first = await genesis(false);
  await withStores(async ({ writer, reads, piece: ask }) => {
    assert.equal(await reads("no block"), 0);
    writer.commit(block(1));
    assert.equal(await reads("no genesis"), 0);
    writer.commit(block(2, "a", first));
    assert.equal(await reads("genesis"), 1);
    writer.commit(block(3, "a", piece(1)));
    assert.equal(await reads("first item"), 1);
    assert.equal((await ask(1)).confirmations, 1);
    writer.commit(block(4));
    assert.equal(await reads("empty block"), 0);
    assert.equal((await ask(1)).confirmations, 2);
    for (let height = 5; height <= 8; height += 1) writer.commit(block(height));
    assert.equal(await reads("four empty blocks"), 0);
    assert.deepEqual([(await ask(1)).confirmations, (await ask(1)).final], [6, true]);
    writer.commit(block(9, "a", move("piece 1", "sent", 5)));
    assert.equal(await reads("the item moved"), 1);
    assert.equal((await ask(1)).confirmations, 1);
    writer.commit(block(10));
    assert.equal(await reads("empty block after the move"), 0);
    writer.commit(block(11, "a", piece(2)));
    writer.commit(block(12));
    assert.equal(await reads("a new item below the tip"), 1);
    assert.equal((await ask(2)).authentic, true);
  });
});

test("after a reorg the collection is read again, also when the new branch has the same height or changes nothing", async () => {
  const first = await genesis(false);
  await withStores(async ({ writer, reads, piece: ask }) => {
    writer.commit(block(1, "a", first));
    writer.commit(block(2, "a", piece(1)));
    writer.commit(block(3));
    assert.equal(await reads("branch a"), 1);
    // The same height, and one item each: only the branch tells the two apart.
    writer.disconnect();
    writer.disconnect();
    writer.commit(block(2, "b", piece(2)));
    writer.commit(block(3, "b"));
    assert.equal(await reads("branch b"), 1);
    assert.deepEqual([(await ask(1)).authentic, (await ask(2)).authentic], [false, true]);
    writer.commit(block(4, "b", move("piece 2", "sent", 5)));
    assert.equal(await reads("a move"), 1);
    const moved = await ask(2);
    writer.disconnect();
    writer.commit(block(4, "c"));
    writer.commit(block(5, "c"));
    assert.equal(await reads("the move is gone"), 1);
    assert.notDeepEqual((await ask(2)).location, moved.location);
    writer.disconnect();
    assert.equal(await reads("a shorter chain"), 1);
  });
});

test("the collection is read again when the undo entry of a block in between is no longer kept", async () => {
  const first = await genesis(false);
  await withStores(async ({ writer, reads }) => {
    writer.commit(block(1, "a", first));
    writer.commit(block(2, "a", piece(1)));
    assert.equal(await reads("start"), 1);
    writer.commit(block(3));
    writer.commit(block(4));
    assert.equal(await reads("both entries are kept"), 0);
    writer.commit(block(5));
    writer.commit(block(6));
    assert.equal(await reads("both entries since the last answer are kept"), 0);
    writer.commit(block(7, "a", move("piece 1", "sent", 5)));
    writer.commit(block(8));
    writer.commit(block(9));
    assert.equal(await reads("the entry of the move is gone"), 1);
  }, { undoDepth: 2 });
});

test("kept items follow the sale order: its block arrives, becomes final, and is replaced", async () => {
  const first = await genesis(true);
  await withStores(async ({ writer, reads, collection, piece: ask }) => {
    writer.commit(block(1, "a", first, piece(1), piece(2)));
    writer.commit(block(2, "a", saleReveal));
    assert.equal(await reads("the secret is revealed"), 1);
    const seen: unknown[] = [];
    const until = async (from: number, to: number, branch: string, expected: number) => {
      let total = 0;
      for (let height = from; height <= to; height += 1) {
        writer.commit(block(height, branch));
        total += await reads(`block ${height} ${branch}`);
        const { orderStatus, orderPendingReason } = await collection();
        const state = `${String(orderStatus)}: ${String(orderPendingReason)}`;
        if (seen.at(-1) !== state) seen.push(state);
      }
      assert.equal(total, expected);
    };
    await until(3, 12, "a", 0);
    assert.deepEqual(seen, [
      "pending: block 7 (genesis height + 6) is not indexed",
      "pending: block 7 is indexed but not final",
      "ready: undefined",
    ]);
    assert.deepEqual([(await collection()).reserveVerified, (await collection()).order], [true, [2]]);
    assert.deepEqual([(await ask(1)).status, (await ask(2)).status], ["reserve", "sale"]);
    const before = (await collection()).orderBlockHash;
    for (let height = 12; height >= 7; height -= 1) writer.disconnect();
    await until(7, 12, "b", 1);
    const after = await collection();
    assert.equal(after.orderStatus, "ready");
    assert.notEqual(after.orderBlockHash, before);
  }, { profile: PROFILE });
});

test("an item with another spelling of its number is not of the collection, even when the leaf list has it", async () => {
  const odd = metadata(2, "#02");
  const list = Buffer.concat([LEAF_LIST.subarray(0, 32), leafFromDigests(2, sha(Uint8Array.of(2)), sha(odd))]);
  const first = await genesis(false, list);
  await withStores(async ({ writer, reads, piece: ask }) => {
    writer.commit(block(1, "a", first, piece(1), reveal("odd", [{ body: Uint8Array.of(2), contentType: TYPE, metadata: odd }])));
    assert.equal(await reads("both items"), 1);
    assert.deepEqual([(await ask(1)).authentic, (await ask(2)).authentic], [true, false]);
  });
});

test("the attributes of the pieces come with the kept items: no row is read for them", async () => {
  // Item 1 has two good rows among bad ones, and item 2 a text where the list belongs.
  const mixed = metadataWith("#1", Buffer.concat([
    Buffer.of(0x85), trait("Kind", text("K1")), trait("Level", Buffer.of(7)), text("Kind"), Buffer.of(0x80), trait("Color", text("Red")),
  ]));
  const wrong = metadataWith("#2", text("Kind"));
  const list = Buffer.concat([mixed, wrong].map((value, index) => leafFromDigests(index + 1, sha(Uint8Array.of(index + 1)), sha(value))));
  const first = await genesis(false, list);
  const item = (number: number, field5: Buffer): ChainTx => reveal(`listed ${number}`, [{ body: Uint8Array.of(number), contentType: TYPE, metadata: field5 }]);
  const rows = [{ trait_type: "Kind", value: "K1" }, { trait_type: "Color", value: "Red" }];
  await withStores(async ({ writer, reads, rowsById, piece: ask }) => {
    writer.commit(block(1, "a", first));
    await reads("no item");
    assert.deepEqual([(await ask(1)).inscriptionId, (await ask(1)).attributes], [null, []]);
    writer.commit(block(2, "a", item(1, mixed), item(2, wrong)));
    for (let height = 3; height <= 5; height += 1) {
      assert.equal(await reads(`before block ${height}`), height === 3 ? 1 : 0);
      await reads(`again before block ${height}`);
      assert.equal(rowsById(), 0);
      assert.deepEqual([(await ask(1)).authentic, (await ask(1)).attributes], [true, rows]);
      assert.deepEqual([(await ask(2)).authentic, (await ask(2)).attributes], [true, []]);
      writer.commit(block(height));
    }
    // The attributes are of the row that is in the store.
    const id = String((await ask(1)).inscriptionId);
    assert.deepEqual(traitsFromMetadata(writer.indexer.get(id)?.metadata ?? undefined), rows);
  });
});

test("the attributes follow a reorg that takes an item away and puts another one with its number", async () => {
  const first = await genesis(false);
  const again = reveal("piece 1 again", [{ body: Uint8Array.of(1), contentType: TYPE, metadata: metadata(1) }]);
  await withStores(async ({ writer, reads, rowsById, piece: ask }) => {
    const kinds = async () => [(await ask(1)).attributes, (await ask(2)).attributes];
    writer.commit(block(1, "a", first));
    writer.commit(block(2, "a", piece(1), piece(2)));
    await reads("branch a");
    const before = (await ask(1)).inscriptionId;
    assert.deepEqual(await kinds(), [[{ trait_type: "Kind", value: "K1" }], [{ trait_type: "Kind", value: "K2" }]]);
    writer.disconnect();
    await reads("no item");
    assert.deepEqual(await kinds(), [[], []]);
    writer.commit(block(2, "b", again));
    await reads("branch b");
    await reads("branch b again");
    assert.equal(rowsById(), 0);
    assert.notEqual((await ask(1)).inscriptionId, before);
    assert.deepEqual(await kinds(), [[{ trait_type: "Kind", value: "K1" }], []]);
  });
});

test("a piece of the reserve has its attributes too", async () => {
  const first = await genesis(true);
  await withStores(async ({ writer, reads, rowsById, piece: ask }) => {
    writer.commit(block(1, "a", first, piece(1), piece(2)));
    writer.commit(block(2, "a", saleReveal));
    for (let height = 3; height <= 12; height += 1) writer.commit(block(height));
    await reads("the order is ready");
    await reads("the order is ready, again");
    assert.equal(rowsById(), 0);
    assert.deepEqual([(await ask(1)).status, (await ask(1)).attributes], ["reserve", [{ trait_type: "Kind", value: "K1" }]]);
    assert.deepEqual([(await ask(2)).status, (await ask(2)).attributes], ["sale", [{ trait_type: "Kind", value: "K2" }]]);
  }, { profile: PROFILE });
});

test("a store says that its P2MR Inscriptions are the same only for a block of its chain, with the same state hash", () => {
  const store = new Store(":memory:");
  try {
    store.commit(block(1, "a", piece(1)));
    const then = store.tip();
    assert.ok(then);
    assert.equal(store.sameInscriptionsSince(then), true);
    store.commit(block(2));
    assert.equal(store.sameInscriptionsSince(then), true);
    assert.equal(store.sameInscriptionsSince({ ...then, hash: T("other") }), false);
    assert.equal(store.sameInscriptionsSince({ ...then, stateHash: T("other") }), false);
    const later = store.tip();
    assert.ok(later);
    store.disconnect();
    assert.equal(store.sameInscriptionsSince(later), false);
    assert.equal(store.sameInscriptionsSince(then), true);
    store.commit(block(2, "b", move("piece 1", "sent", 5)));
    assert.equal(store.sameInscriptionsSince(then), false, "one moved");
    store.disconnect();
    store.commit(block(2, "c", piece(2)));
    assert.equal(store.sameInscriptionsSince(then), false, "one was made");
  } finally {
    store.close();
  }
});
