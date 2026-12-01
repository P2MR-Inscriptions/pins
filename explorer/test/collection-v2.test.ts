// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the collection grid shows a piece of a pins-collection/2 collection by its own content type", () => {
  const js = readFileSync("public/app.js", "utf8");
  const start = js.indexOf("async function collectionPage");
  const end = js.indexOf("function table(", start);
  const page = js.slice(start, end);
  // A piece that reports a content type goes through the same frame as any P2MR Inscription, which picks
  // an image, a text block or a click-to-run frame from the type.
  assert.match(page, /typeof p\.contentType === "string"\) return h\("a", \{ class: "cell"[^\n]*contentFrame\(\{ id: p\.inscriptionId, contentType: p\.contentType \}, index\)/);
  // The pins-collection/1 path stays: an image from /api/content for every piece.
  assert.match(page, /const url = `\/api\/content\/\$\{p\.inscriptionId\}`;\n\s+const img = picture\(url,/);
  assert.ok(page.indexOf("typeof p.contentType") < page.indexOf("const url = `/api/content/"));
  // The genesis facts say one type per item, and name no item type, for a pins-collection/2 genesis.
  assert.match(page, /c\.schema === "pins-collection\/2" \? "one per item" : c\.itemType/);
});

test("the frame of a typed piece never runs a P2MR Inscription in the grid", () => {
  const js = readFileSync("public/app.js", "utf8");
  const frame = js.slice(js.indexOf("function contentFrame"), js.indexOf("function cell("));
  assert.match(frame, /kind === "audio" \|\| kind === "video" \|\| kind === "html"\) return gatedFrame/);
});
