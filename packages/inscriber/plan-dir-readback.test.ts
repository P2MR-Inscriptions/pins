// SPDX-License-Identifier: Apache-2.0
// The read-back of a plan folder reports an item it cannot read as a failed check, with the reveal named.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadCollectionV2 } from "./collection-v2.ts";
import { readBackV2 } from "./plan-dir.ts";
import { itemEnvelope } from "./reveal.ts";

const GIF = Buffer.from("47494638376102000200810000dc282828b4500000000000002c00000000020002000008060001080c1010003b", "hex");

function collection() {
  const dir = mkdtempSync(join(tmpdir(), "pins-readback-"));
  writeFileSync(join(dir, "1.gif"), GIF);
  return loadCollectionV2(dir, { schema: "pins-collection/2", name: "Mixed", namePrefix: "Mixed #", supply: 1, first: 1, root: "00".repeat(32), sale: false }, {}, false);
}

for (const [label, metadata] of [["cut off", Uint8Array.from([0xa1])], ["null", Uint8Array.from([0xf6])], ["not CBOR", Uint8Array.from([0xff, 0x00])]] as const) {
  test(`an item whose metadata is ${label} is a failed read-back, not a crash`, () => {
    const readBack = readBackV2(collection());
    const leaf = itemEnvelope({ body: GIF, contentType: "image/gif", metadata }, 0);
    assert.doesNotThrow(() => readBack.reveal("reveal-000001", leaf));
    const check = readBack.check();
    assert.equal(check.pass, false);
    assert.match(check.detail, /^reveal-000001: an item/);
  });
}
