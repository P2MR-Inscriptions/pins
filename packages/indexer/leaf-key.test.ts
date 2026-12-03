// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { encodeCbor } from "../collection/canonical.mjs";
import { buildEnvelope, concatBytes, contentTypeField, leafSigningKey, metadataField, pushBytes } from "../inscriber/script.ts";
import { VECTOR_DIR } from "../../scripts/vectors.ts";
import { collectionView } from "./collection.ts";
import { Indexer, type ChainBlock, type ChainTx } from "./pins.ts";

const KEY = new Uint8Array(32).fill(7);
const KEY_HEX = "07".repeat(32);
const SCRIPT = new Uint8Array([0x52, 0x20, ...new Uint8Array(32).fill(1)]);
const ROOT = "cd".repeat(32);

// A second reading of PINS-1 §4.5, written for this test and sharing no code with the repository.
function referenceKey(script: Buffer): string {
  if (script.length < 34 || script[0] !== 0x20 || script[33] !== 0xb3) return "";
  let at = 34;
  while (at < script.length) {
    if (script[at] !== 0x00 || script[at + 1] !== 0x63) return "";
    at += 2;
    for (;;) {
      if (at >= script.length) return "";
      const op = script[at];
      at += 1;
      if (op === 0x68) break;
      let size: number;
      if (op <= 0x4b) size = op;
      else if (op === 0x4c || op === 0x4d || op === 0x4e) {
        const width = op === 0x4c ? 1 : op === 0x4d ? 2 : 4;
        if (at + width > script.length) return "";
        size = script.readUIntLE(at, width);
        at += width;
      } else if (op === 0x4f || (op >= 0x51 && op <= 0x60)) size = 0;
      else return "";
      if (at + size > script.length) return "";
      at += size;
    }
  }
  return script.subarray(1, 33).toString("hex");
}

test("leaf-key.json: the reference reader and a second reading agree on every case", () => {
  const file = JSON.parse(readFileSync(join(VECTOR_DIR, "leaf-key.json"), "utf8"));
  assert.ok(file.cases.length >= 10);
  for (const entry of file.cases) {
    const script = Buffer.from(entry.script_hex, "hex");
    assert.equal(leafSigningKey(script), entry.signing_key, entry.name);
    assert.equal(referenceKey(script), entry.signing_key, entry.name);
  }
});

function genesisEnvelope(): Uint8Array {
  const field = encodeCbor({ schema: "pins-collection/1", name: "Example", supply: 1, first: 1, name_prefix: "Item#", root: ROOT, issuer: KEY_HEX, item_type: "image/png" });
  return buildEnvelope([contentTypeField("application/json"), metadataField(field)], new TextEncoder().encode("{}"));
}

function revealBlock(leaf: Uint8Array): ChainBlock {
  const reveal: ChainTx = { txid: "aa", inputs: [{ prevTxid: "00", prevVout: 0, value: 10_000n, leafScript: leaf }], outputs: [{ value: 10_000n, script: SCRIPT }] };
  return { hash: "h1", height: 1, subsidy: 50n, txs: [{ txid: "coin1", inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: SCRIPT }] }, reveal] };
}

const head = concatBytes([pushBytes(KEY), Uint8Array.of(0xb3)]);
const spoofs: [string, Uint8Array][] = [
  ["OP_DROP OP_1 after the key check", concatBytes([head, Uint8Array.of(0x75, 0x51), genesisEnvelope()])],
  ["OP_DROP OP_1 after the envelope", concatBytes([head, genesisEnvelope(), Uint8Array.of(0x75, 0x51)])],
  ["OP_NOT after the key check", concatBytes([head, Uint8Array.of(0x91), genesisEnvelope()])],
  ["an OP_SUCCESS opcode", concatBytes([head, genesisEnvelope(), Uint8Array.of(0x50)])],
];

test("a genesis in a leaf that binds the key is the issuer's", async () => {
  const indexer = new Indexer();
  indexer.applyBlock(revealBlock(concatBytes([head, genesisEnvelope()])));
  assert.equal(indexer.get("aai0")?.leafIssuer, KEY_HEX);
  const view = await collectionView(indexer, { tipHeight: 1, blockHash: () => null });
  assert.equal(view.status, "present");
});

for (const [name, leaf] of spoofs) {
  test(`a leaf spendable without the key's signature has no issuer: ${name}`, async () => {
    const indexer = new Indexer();
    indexer.applyBlock(revealBlock(leaf));
    const item = indexer.get("aai0");
    assert.ok(item, "the envelope is still a P2MR Inscription");
    assert.equal(item.leafIssuer, "");
    assert.equal(indexer.select({ leafIssuer: KEY_HEX }).length, 0);
    const view = await collectionView(indexer, { tipHeight: 1, blockHash: () => null });
    assert.equal(view.status, "absent");
  });
}
