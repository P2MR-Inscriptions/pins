// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalMetadataCbor, encodeCbor } from "../collection/canonical.mjs";
import { COLLECTION_SCHEMA_V2, LAUNCH_COLLECTION_SCHEMA, LAUNCH_PRICE_SCHEMA, priceSchemaFor } from "../inscriber/price.ts";
import { leafHashV2, leafListRoot } from "../protocol/merkle.mjs";
import { collectionView } from "./collection.ts";
import { Indexer, bodyFacts, type Inscription } from "./pins.ts";

const ISSUER = "ab".repeat(32);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const idOf = (label: string): string => `${createHash("sha256").update(label).digest("hex")}i0`;

function row(label: string, height: number, contentType: string, body: Uint8Array, metadata: Uint8Array | null, txid?: string, n = 0): Inscription {
  return {
    id: txid ? `${txid}i${n}` : idOf(label), txid: txid ?? idOf(label).slice(0, 64), n, number: 0,
    location: { state: "unbound" }, flags: [], contentType, ...bodyFacts(body), metadata,
    fields: [{ tag: 1, value: hex(text(contentType)) }, ...(metadata ? [{ tag: 5, value: hex(metadata) }] : [])],
    createdHeight: height, createdIndex: 0, locationHeight: height, leafIssuer: ISSUER, ownerScript: "", ownerAddress: "",
  };
}

function chain(schema: string, names: string[] = ["Item#1", "Item#2"]) {
  const types = ["image/webp", "text/plain;charset=utf-8"];
  const bodies = [text("RIFF....WEBP"), text("two\n")];
  const metas = [1, 2].map((n) => canonicalMetadataCbor({ meta: { name: `Item#${n}`, attributes: [] } }));
  const leafList = Buffer.concat([0, 1].map((i) => leafHashV2(i + 1, text(types[i]), bodies[i], metas[i])));
  const root = leafListRoot(leafList) as string;
  const indexer = new Indexer("mainnet", { schema });
  const tx = "aa".repeat(32);
  const items = [
    row("genesis", 10, "application/json", text("{}\n"), encodeCbor({ schema: COLLECTION_SCHEMA_V2, name: "Example", supply: 2, first: 1, name_prefix: "Item#", root, issuer: ISSUER }), tx, 0),
    row("leaf list", 10, "application/octet-stream", leafList, null, tx, 1),
    ...names.map((name, i) => row(name, 11, types[i] ?? "text/plain", bodies[i] ?? text("x"), canonicalMetadataCbor({ meta: { name, attributes: [] } }))),
  ];
  items.forEach((item, number) => indexer.inscriptions.set(item.id, { ...item, number }));
  return indexer;
}

test("a pins-collection/2 genesis is read on mainnet, priced with the launch price schema", () => {
  assert.equal(priceSchemaFor(COLLECTION_SCHEMA_V2), LAUNCH_PRICE_SCHEMA);
  assert.equal(new Indexer("mainnet", { schema: COLLECTION_SCHEMA_V2 }).priceSchema, LAUNCH_PRICE_SCHEMA);
  assert.throws(() => new Indexer("mainnet", { schema: "pins-collection/3" }));
});

test("pieces of a pins-collection/2 genesis carry their own content type", async () => {
  const view = await collectionView(chain(COLLECTION_SCHEMA_V2), { tipHeight: 20, blockHash: () => null });
  assert.equal(view.status, "present");
  assert.equal(view.schema, COLLECTION_SCHEMA_V2);
  assert.equal(view.itemType, undefined);
  assert.deepEqual(view.pieces?.map((piece) => [piece.authentic, piece.contentType]), [[true, "image/webp"], [true, "text/plain;charset=utf-8"]]);
});

test("a pins-collection/1 reader does not see a pins-collection/2 genesis", async () => {
  const view = await collectionView(chain(LAUNCH_COLLECTION_SCHEMA), { tipHeight: 20, blockHash: () => null });
  assert.equal(view.status, "absent");
});

test("an issuer item numbered outside the leaf list is not authentic and does not stop the view", async () => {
  const view = await collectionView(chain(COLLECTION_SCHEMA_V2, ["Item#1", "Item#2", "Item#99999999999", "Item#4294967296"]), { tipHeight: 20, blockHash: () => null });
  assert.equal(view.status, "present");
  assert.equal(view.pieces?.filter((piece) => piece.authentic).length, 2);
});

test("a pins-collection/2 item with an empty or repeated field 1, or with content_encoding, is not authentic", async () => {
  const firstPiece = async (mutate: (item: Inscription) => void) => {
    const indexer = chain(COLLECTION_SCHEMA_V2);
    const item = [...indexer.inscriptions.values()].find((row) => row.contentType === "image/webp");
    assert.ok(item);
    mutate(item);
    const view = await collectionView(indexer, { tipHeight: 20, blockHash: () => null });
    return view.pieces?.find((piece) => piece.number === 1);
  };
  assert.equal((await firstPiece((item) => {
    item.fields = item.fields.map((field) => (field.tag === 1 ? { tag: 1, value: "" } : field));
    item.contentType = "";
  }))?.authentic, false);
  assert.equal((await firstPiece((item) => {
    const type = item.fields.find((field) => field.tag === 1)!;
    item.flags = ["duplicate_field"];
    item.fields = [type, { tag: 1, value: type.value }, ...item.fields.filter((field) => field.tag !== 1)];
  }))?.authentic, false);
  assert.equal((await firstPiece((item) => {
    item.fields = [...item.fields, { tag: 9, value: Buffer.from("br").toString("hex") }];
  }))?.authentic, false);
});
