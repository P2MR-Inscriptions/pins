// SPDX-License-Identifier: Apache-2.0

// The offline sale order: TV5-7, the commitment check, the block hash byte order, and the digest the signer checks.
import assert from "node:assert/strict";
import { collectionConfig } from "../collection.ts";
const TEST_COLLECTION = collectionConfig({ itemName: "Example Items", orderDigestTag: "example-items/sale-order/1" });
const TAG = TEST_COLLECTION.orderDigestTag;
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { saleOrder, saleSeed } from "../../protocol/reserve.mjs";
import { toHex } from "../../sale/committed.ts";
import { sha256 } from "../../sale/sha256.ts";
import { loadItems, orderDigest } from "../signer/store.ts";
import { orderItems, selfTest } from "./order.ts";

const secret = Buffer.alloc(32, 0x11);
const commitment = toHex(sha256(secret));
const items = [5, 1, 4, 2, 3].map((number) => ({ number, outpoint: `${"ab".repeat(32)}:${number}` }));

test("TV5-7 holds, and the block hash is taken in the node's display order", () => {
  selfTest();
  const internal = Buffer.alloc(32, 0x22);
  internal[0] = 0x01;
  const rpc = Buffer.from(internal).reverse().toString("hex");
  const { items: ordered, digest } = orderItems(secret, commitment, rpc, items, TAG);
  const expected = saleOrder([1, 2, 3, 4, 5], saleSeed(secret, internal));
  assert.deepEqual(ordered.map((i) => i.number), expected);
  assert.equal(digest, orderDigest(expected.map((number) => items.find((i) => i.number === number) as { number: number; outpoint: string }), TAG));
});

test("a wrong secret, a malformed block hash or a duplicate item is refused", () => {
  assert.throws(() => orderItems(Buffer.alloc(32, 0x12), commitment, "22".repeat(32), items, TAG), /sale_commitment/);
  assert.throws(() => orderItems(secret, commitment, "22".repeat(31), items, TAG), /block-hash/);
  assert.throws(() => orderItems(secret, commitment, "22".repeat(32), [...items, items[0]], TAG), /twice/);
});

test("the signer loads what the tool writes only with the digest the tool printed", (t) => {
  const { items: ordered, digest } = orderItems(secret, commitment, "22".repeat(32), items, TAG);
  const dir = mkdtempSync(join(tmpdir(), "order-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items: ordered }));
  assert.deepEqual(loadItems(dir, digest, false, TAG).map((i) => i.number), ordered.map((i) => i.number));
  assert.throws(() => loadItems(dir, orderDigest([...items].sort((a, b) => a.number - b.number), TAG), false, TAG), /does not match/);
  // the same numbers in the same order, with two outpoints swapped, no longer match.
  const swapped = ordered.map((i) => ({ ...i }));
  [swapped[0].outpoint, swapped[1].outpoint] = [swapped[1].outpoint, swapped[0].outpoint];
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items: swapped }));
  assert.throws(() => loadItems(dir, digest, false, TAG), /does not match/);
});
