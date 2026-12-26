// SPDX-License-Identifier: Apache-2.0

/**
 * A read-only store answers each request in one read transaction. These tests put a commit in the middle of a request,
 * from another connection, and hold a batch open: no answer may mix two tips or show a block that is not committed.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeGenesisField } from "../inscriber/preflight.ts";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { createAnswerer, needsCollectionView, startApi, type ApiAnswer } from "./api.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";
import { READ_ONLY_ERROR, Store } from "./store.ts";

const T = (name: string): string => createHash("sha256").update(name).digest("hex");
const KEY = new Uint8Array(32).fill(9);
const owner = (fill: number): Uint8Array => Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(fill));
const TYPE = "application/octet-stream";
const BODY = Uint8Array.of(9, 8, 7);
/** CBOR { meta: { name: "#1", attributes: [] } }. */
const METADATA = Buffer.from("a1646d657461a2646e616d656223316a6174747269627574657380", "hex");
const LEAF = (() => {
  const preimage = Buffer.alloc(68);
  preimage.writeUInt32BE(1, 0);
  createHash("sha256").update(BODY).digest().copy(preimage, 4);
  createHash("sha256").update(METADATA).digest().copy(preimage, 36);
  return createHash("sha256").update(preimage).digest();
})();

const block = (height: number, ...txs: ChainTx[]): ChainBlock => ({
  hash: T(`block ${height}`),
  height,
  subsidy: 50n,
  txs: [{ txid: T(`coinbase ${height}`), inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: owner(1) }] }, ...txs],
});
const reveal = (name: string, items: Parameters<typeof itemsLeaf>[1]): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(`funding ${name}`), prevVout: 0, value: 40_000n, leafScript: itemsLeaf(KEY, items) }],
  outputs: items.map(() => ({ value: 10_000n, script: owner(4) })),
});
const send = (name: string, from: string, to: number): ChainTx => ({
  txid: T(name),
  inputs: [{ prevTxid: T(from), prevVout: 0, value: 10_000n, p2mr: true, witnessItems: 3 }],
  outputs: [{ value: 10_000n, script: owner(to) }],
});

const PIECE = `${T("piece")}i0`;

/** Block 1 inscribes a collection of one item. Block 2 inscribes the item. Block 3 sends it, and adds another P2MR Inscription. */
async function chain(): Promise<ChainBlock[]> {
  const field5 = await encodeGenesisField({
    schema: "pins-collection/1", name: "Set", supply: 1, first: 1, namePrefix: "#", itemType: TYPE,
    root: LEAF.toString("hex"), issuer: Buffer.from(KEY).toString("hex"), saleCommitment: "11".repeat(32),
  });
  return [
    block(1, reveal("genesis", [
      { body: new TextEncoder().encode('{"name":"Set"}'), contentType: "application/json", metadata: field5 },
      { body: new Uint8Array(LEAF), contentType: TYPE },
    ])),
    block(2, reveal("piece", [{ body: BODY, contentType: TYPE, metadata: METADATA }])),
    block(3, send("sent", "piece", 5), reveal("other", [{ body: Uint8Array.of(1), contentType: TYPE }])),
  ];
}

/** Routes whose answer differs between any two of the tips 1, 2 and 3. */
const CHANGING = ["/status", `/output/${T("piece")}:0`, "/inscriptions", "/inscriptions?sort=latest&limit=1", "/pieces/1", "/pieces"];
const ROUTES = [...CHANGING, "/collection", `/inscription/${PIECE}`, `/content/${PIECE}`, `/output/${T("sent")}:0`, "/nothing", "/output/x"];

async function withStores(run: (context: { path: string; writer: Store; reader: Store; blocks: ChainBlock[] }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pins-snapshot-"));
  const path = join(dir, "index.sqlite");
  const writer = new Store(path);
  const reader = new Store(path, { readOnly: true });
  try {
    await run({ path, writer, reader, blocks: await chain() });
  } finally {
    reader.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function all(store: Store): Promise<Map<string, ApiAnswer>> {
  const { answer } = createAnswerer(store, "regtest");
  const answers = new Map<string, ApiAnswer>();
  for (const url of ROUTES) answers.set(url, await answer({ method: "GET", url }));
  return answers;
}

test("an answer is of one tip when a block is committed, or disconnected, in the middle of the request", async () => {
  await withStores(async ({ path, writer, reader, blocks }) => {
    writer.commit(blocks[0]);
    writer.commit(blocks[1]);
    const at2 = await all(reader);
    writer.commit(blocks[2]);
    const at3 = await all(reader);
    for (const url of CHANGING) assert.notDeepEqual(at2.get(url), at3.get(url), `${url} must differ between the tips, or it proves nothing`);

    // As soon as the request has read its tip, the other connection moves the chain.
    let move: (() => void) | null = null;
    const moving = new Store(path, { readOnly: true });
    const readTip = moving.tip.bind(moving);
    moving.tip = () => {
      const tip = readTip();
      const now = move;
      move = null;
      now?.();
      return tip;
    };
    try {
      for (const url of ROUTES) {
        // A new answerer each time: nothing is kept from an earlier request.
        move = () => writer.disconnect();
        assert.deepEqual(await createAnswerer(moving, "regtest").answer({ method: "GET", url }), at3.get(url), `${url} across a disconnect`);
        assert.equal(move, null, "the chain moved during the request");
        assert.deepEqual(await createAnswerer(moving, "regtest").answer({ method: "GET", url }), at2.get(url), `${url} after the disconnect`);
        move = () => { writer.commit(blocks[2]); };
        assert.deepEqual(await createAnswerer(moving, "regtest").answer({ method: "GET", url }), at2.get(url), `${url} across a commit`);
        assert.equal(move, null, "the chain moved during the request");
        assert.deepEqual(await createAnswerer(moving, "regtest").answer({ method: "GET", url }), at3.get(url), `${url} after the commit`);
      }
    } finally {
      moving.close();
    }
  });
});

test("one answerer that is asked while the chain moves never keeps an answer or a row past its tip", async () => {
  await withStores(async ({ writer, reader, blocks }) => {
    const { answer, cacheStats } = createAnswerer(reader, "regtest");
    const ask = async () => {
      const answers = new Map<string, ApiAnswer>();
      for (const url of ROUTES) answers.set(url, await answer({ method: "GET", url }));
      return answers;
    };
    const fresh: Map<string, ApiAnswer>[] = [];
    for (const item of blocks) {
      writer.commit(item);
      fresh.push(await all(reader));
      assert.deepEqual(await ask(), fresh.at(-1));
      const { misses } = cacheStats();
      assert.deepEqual(await ask(), fresh.at(-1));
      assert.equal(cacheStats().misses, misses, "a second round at one tip computes nothing again");
    }
    writer.disconnect();
    assert.deepEqual(await ask(), fresh[1]);
  });
});

test("requests asked at once are answered one snapshot after another", async () => {
  await withStores(async ({ writer, reader, blocks }) => {
    for (const item of blocks) writer.commit(item);
    const expected = await all(reader);
    const { answer } = createAnswerer(reader, "regtest");
    const answers = await Promise.all(ROUTES.map((url) => answer({ method: "GET", url })));
    assert.deepEqual(answers, ROUTES.map((url) => expected.get(url)));
  });
});

test("no route shows a block of an open batch, and all of them do after its COMMIT", async () => {
  await withStores(async ({ writer, reader, blocks }) => {
    writer.commit(blocks[0]);
    const committed = await all(reader);
    writer.startCommitBatch(64);
    for (const item of blocks.slice(1)) {
      writer.commit(item);
      assert.equal(writer.tip()?.height, item.height, "the writer itself is at the new block");
      assert.deepEqual(await all(reader), committed);
    }
    writer.abortCommitBatch();
    assert.deepEqual(await all(reader), committed, "a dropped batch was never shown");
    for (const item of blocks.slice(1)) writer.commit(item);
    writer.flushCommitBatch();
    const status = JSON.parse(String((await all(reader)).get("/status")?.body)) as { height: number; stateHash: string };
    assert.deepEqual({ height: status.height, stateHash: status.stateHash }, { height: 3, stateHash: writer.tip()?.stateHash });
  });
});

test("a snapshot that fails is closed, and the next one reads the newest tip", async () => {
  await withStores(async ({ writer, reader, blocks }) => {
    writer.commit(blocks[0]);
    await assert.rejects(reader.snapshot(() => {
      reader.tip();
      throw new Error("read failed");
    }), /read failed/);
    writer.commit(blocks[1]);
    assert.equal(await reader.snapshot(() => reader.tip()?.height), 2);
  });
});

test("a read-only store writes nothing", async () => {
  await withStores(async ({ writer, reader, blocks }) => {
    writer.commit(blocks[0]);
    const refused = { message: READ_ONLY_ERROR };
    assert.throws(() => reader.commit(blocks[1]), refused);
    assert.throws(() => reader.disconnect(), refused);
    assert.throws(() => reader.resync(), refused);
    assert.throws(() => reader.startCommitBatch(), refused);
    assert.throws(() => reader.saveOutput(T("x"), 0, 1n), refused);
    assert.throws(() => reader.bindActivation(1), refused);
    assert.equal(reader.tip()?.height, 1);
    assert.equal(writer.commit(blocks[1]), reader.tip()?.stateHash);
  });
});

test("a read-only store opens only a database that was written with the same options", () => {
  const dir = mkdtempSync(join(tmpdir(), "pins-snapshot-"));
  const path = join(dir, "index.sqlite");
  try {
    assert.throws(() => new Store(path, { readOnly: true }));
    assert.throws(() => new Store(":memory:", { readOnly: true }), /already opened for writing/);
    new Store(path, { genesisId: PIECE }).close();
    assert.throws(() => new Store(path, { readOnly: true }), /built with --genesis/);
    assert.throws(() => new Store(path, { readOnly: true, genesisId: PIECE, network: "testnet4" }), /built for network regtest/);
    new Store(path, { readOnly: true, genesisId: PIECE }).close();
    new Store(join(dir, "none.sqlite")).close();
    // A writing store may add a genesis to a database that has none. A read-only one cannot.
    assert.throws(() => new Store(join(dir, "none.sqlite"), { readOnly: true, genesisId: PIECE }), { message: READ_ONLY_ERROR });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a separate collection view is refused for a store that writes", async () => {
  await withStores(async ({ writer }) => {
    assert.throws(() => startApi(writer, 0, "regtest", { collection: () => Promise.reject(new Error("unused")) }), /needs a read-only store/);
  });
});

test("the routes that need the collection view are the ones that read it", () => {
  for (const url of ["/collection", "/collection?x=1", "/pieces", "/pieces?offset=1", "/pieces/1", "/pieces/", "/x/../pieces", "http://other/collection"]) {
    assert.equal(needsCollectionView({ method: "GET", url }), true, url);
  }
  for (const url of ["/", "/status", "/collections", "/pieces2", "/inscriptions", "/output/collection", "//"]) {
    assert.equal(needsCollectionView({ method: "GET", url }), false, url);
  }
  assert.equal(needsCollectionView({ method: "POST", url: "/collection" }), false);
});
