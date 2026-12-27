// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { codePoints, fromCodePoints, isWhiteSpace, keyHash, lowerPoints, nameKey, nameKeyPoints, nfkc } from "./name-key.ts";
import { WHITE_SPACE } from "./name-key-tables.ts";

const vectors = JSON.parse(readFileSync(new URL("../../docs/specs/vectors/name-key.json", import.meta.url), "utf8")) as {
  vectors: { input: string[]; key: string[] }[];
  differentFromFlatbits: string[][];
  scalarDigest: { sha256: string; count: number };
  keyHash: { sha256: string };
};
const fromHex = (list: string[]) => fromCodePoints(list.map((x) => parseInt(x, 16)));
const hex = (list: readonly number[]) => list.map((x) => x.toString(16).toUpperCase()).join(" ");

test("every name key vector of docs/specs/vectors/name-key.json holds", () => {
  assert.equal(vectors.vectors.length, 82);
  for (const row of vectors.vectors) {
    assert.equal(hex(nameKeyPoints(fromHex(row.input))), hex(row.key.map((x) => parseInt(x, 16))), row.input.join(" "));
  }
  for (const other of vectors.differentFromFlatbits) assert.notEqual(nameKey(fromHex(other)), "flatbits");
  assert.equal(keyHash("flatbits"), "4f2a5faf0bf7fdfa79ea88923ba9330011e69918af8c97cb7644227fd7ecd5d8");
  assert.equal(vectors.keyHash.sha256, keyHash("flatbits"));
});

test("the key is idempotent, ignores spaces, and keeps invisible characters", () => {
  for (const row of vectors.vectors) {
    const key = nameKey(fromHex(row.input));
    assert.equal(nameKey(key), key);
    const noSpaces = fromCodePoints(codePoints(fromHex(row.input)).filter((cp) => !isWhiteSpace(cp)));
    assert.equal(nameKey(noSpaces), key);
  }
  assert.equal(WHITE_SPACE.length, 25);
  assert.equal(isWhiteSpace(0xfeff), false);
});

test("NFKC from the pinned tables passes the official NormalizationTest-17.0.0.txt", () => {
  const lines = readFileSync(new URL("./fixtures/NormalizationTest-17.0.0.txt", import.meta.url), "utf8").split("\n");
  const cps = (text: string) => (text.trim() ? text.trim().split(/\s+/).map((x) => parseInt(x, 16)) : []);
  const listed = new Set<number>();
  let rows = 0;
  for (const line of lines) {
    if (line.startsWith("@")) continue;
    const body = line.split("#")[0];
    if (!body.includes(";")) continue;
    const cols = body.split(";").map(cps);
    listed.add(cols[0][0]);
    const want = fromCodePoints(cols[3]);
    for (const source of [cols[0], cols[1], cols[2], cols[3], cols[4]]) assert.equal(fromCodePoints(nfkc(source)), want, body);
    rows += 1;
  }
  assert.ok(rows > 19000);
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if ((cp >= 0xd800 && cp <= 0xdfff) || listed.has(cp)) continue;
    const result = nfkc([cp]);
    assert.ok(result.length === 1 && result[0] === cp, cp.toString(16));
  }
});

function scalarDigest(): { count: number; sha256: string } {
  const hash = createHash("sha256");
  let count = 0;
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const bytes = Buffer.from(fromCodePoints(nameKeyPoints(String.fromCodePoint(cp))), "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length);
    hash.update(bytes);
    count += 1;
  }
  return { count, sha256: hash.digest("hex") };
}

test("the SHA-256 over the keys of every Unicode scalar value matches the vector file", () => {
  const digest = scalarDigest();
  assert.equal(digest.count, 1112064);
  assert.equal(digest.sha256, "f157ed34ed4cb2e88c76ae798e87c9e5e93405beec99edaf99ca47ba41af7d26");
  assert.equal(vectors.scalarDigest.sha256, digest.sha256);
});

test("the name key does not use host normalization or case functions", () => {
  const normalize = String.prototype.normalize;
  const lower = String.prototype.toLowerCase;
  const upper = String.prototype.toUpperCase;
  const locale = String.prototype.toLocaleLowerCase;
  const boom = () => { throw new Error("host data used"); };
  try {
    String.prototype.normalize = boom;
    String.prototype.toLowerCase = boom;
    String.prototype.toUpperCase = boom;
    String.prototype.toLocaleLowerCase = boom;
    for (const row of vectors.vectors) nameKey(fromHex(row.input));
    assert.equal(nameKeyPoints("\u0130").length, 2);
  } finally {
    String.prototype.normalize = normalize;
    String.prototype.toLowerCase = lower;
    String.prototype.toUpperCase = upper;
    String.prototype.toLocaleLowerCase = locale;
  }
});

// Broken implementations of the pipeline. Each must fail at least one vector.
type Pipeline = (name: string) => number[];
const sigma = (s: number[]) => s.map((cp) => (cp === 0x03c2 ? 0x03c3 : cp));
const noSpace = (s: number[]) => s.filter((cp) => !isWhiteSpace(cp));
const fewSpaces = (s: number[]) => s.filter((cp) => cp !== 0x20 && cp !== 0xa0 && cp !== 0x3000);

function nfc(seq: readonly number[]): number[] {
  // Canonical composition only: compatibility characters stay. Built from the host NFC, used only to model a broken implementation.
  return codePoints(fromCodePoints(seq).normalize("NFC"));
}

const broken: Record<string, Pipeline> = {
  "first NFKC skipped": (name) => {
    let s = lowerPoints(codePoints(name));
    s = nfkc(s);
    s = noSpace(s);
    return sigma(nfkc(s));
  },
  "NFC instead of NFKC": (name) => {
    let s = nfc(codePoints(name));
    s = lowerPoints(s);
    s = nfc(s);
    s = noSpace(s);
    return sigma(nfc(s));
  },
  "NFKC steps after lower case skipped": (name) => sigma(noSpace(lowerPoints(nfkc(codePoints(name))))),
  "only three spaces removed": (name) => {
    let s = nfkc(codePoints(name));
    s = lowerPoints(s);
    s = nfkc(s);
    s = fewSpaces(s);
    return sigma(nfkc(s));
  },
  "supplementary letters not lowercased": (name) => {
    const partial: number[] = [];
    for (const cp of nfkc(codePoints(name))) {
      if (cp > 0xffff) partial.push(cp);
      else partial.push(...lowerPoints([cp]));
    }
    let s = nfkc(partial);
    s = noSpace(s);
    return sigma(nfkc(s));
  },
  "spaces removed before the first NFKC": (name) => {
    // The removal of White_Space moved before the first NFKC, and not done at step 4.
    let s = nfkc(noSpace(codePoints(name)));
    s = lowerPoints(s);
    s = nfkc(s);
    return sigma(nfkc(s));
  },
  "final NFKC skipped": (name) => {
    let s = nfkc(codePoints(name));
    s = lowerPoints(s);
    s = nfkc(s);
    return sigma(noSpace(s));
  },
  "sigma mapped only at the end": (name) => {
    const s = nameKeyPoints(name).map((cp) => cp);
    // undo step 6 then map only the last code point
    const before = (() => {
      let t = nfkc(codePoints(name));
      t = lowerPoints(t);
      t = nfkc(t);
      t = noSpace(t);
      return nfkc(t);
    })();
    if (before.length > 0 && before[before.length - 1] === 0x03c2) before[before.length - 1] = 0x03c3;
    void s;
    return before;
  },
  "sigma map skipped": (name) => {
    let s = nfkc(codePoints(name));
    s = lowerPoints(s);
    s = nfkc(s);
    s = noSpace(s);
    return nfkc(s);
  },
};

test("each of the nine broken implementations fails at least one vector", () => {
  assert.equal(Object.keys(broken).length, 9);
  for (const [label, pipeline] of Object.entries(broken)) {
    const failed = vectors.vectors.some((row) => hex(pipeline(fromHex(row.input))) !== hex(row.key.map((x) => parseInt(x, 16))));
    assert.equal(failed, true, label);
  }
});

test("Hangul composition and decomposition stay inside the Unicode ranges at every boundary", () => {
  const points = (list: number[]) => fromCodePoints(list);
  const n = (list: number[]) => nfkc(list);
  // U+AC00 is the first Hangul syllable: it decomposes to L U+1100 and V U+1161, and composes back.
  assert.deepEqual(n([0xac00]), [0xac00]);
  assert.deepEqual(n([0xac00, 0x11a8]), [0xac01]);
  // One past the last L (U+1112), V (U+1175), LV syllable and T (U+11C2): no Hangul composition.
  assert.deepEqual(n([0x1113, 0x1161]), [0x1113, 0x1161]);
  assert.deepEqual(n([0x1100, 0x1176]), [0x1100, 0x1176]);
  assert.deepEqual(n([0xd7a4, 0x11a8]), [0xd7a4, 0x11a8]);
  assert.deepEqual(n([0xac00, 0x11c3]), [0xac00, 0x11c3]);
  // U+11A7 is just before the first T (U+11A8): an LV syllable followed by it does not compose, and keeps it.
  assert.deepEqual(n([0xac00, 0x11a7]), [0xac00, 0x11a7]);
  // The last values inside each range still compose.
  assert.deepEqual(n([0x1112, 0x1175]), [0xd788]);
  assert.deepEqual(n([0xac00, 0x11c2]), [0xac1b]);
  assert.deepEqual(n([0xd7a3]), [0xd7a3]);
  assert.equal(points([0xac00]), "\uac00");
});

test("fromCodePoints joins sequences longer than one chunk", () => {
  const seq = Array.from({ length: 2500 }, (_, i) => 0x61 + (i % 26));
  const text = fromCodePoints(seq);
  assert.equal(text.length, 2500);
  assert.deepEqual(codePoints(text), seq);
  assert.equal(fromCodePoints([]), "");
  assert.equal(fromCodePoints(Array.from({ length: 1000 }, () => 0x62)).length, 1000);
});

test("a long run of combining marks in descending class order is ordered canonically, in linear time", () => {
  // U+0300 has combining class 230, U+0316 has class 220: the worst order for the canonical ordering.
  const marks = 97000;
  const input = "a" + "\u0300".repeat(marks) + "\u0316".repeat(marks);
  const started = performance.now();
  const key = nameKey(input);
  const elapsed = performance.now() - started;
  console.log("# name key of " + input.length + " code points in descending class order: " + elapsed.toFixed(1) + " ms");
  assert.ok(elapsed < 2000, "nameKey took " + elapsed.toFixed(1) + " ms");
  // Canonical order puts the class 220 marks first; U+0316 does not compose, U+0300 does not compose with it.
  // Canonical order puts the class 220 marks first; then the first U+0300 composes with "a" to U+00E0.
  const expected = "\u00e0" + "\u0316".repeat(marks) + "\u0300".repeat(marks - 1);
  assert.equal(key, expected);
  assert.equal(nameKey(expected), expected);
  // Stability: marks of one class keep their order. U+0301 and U+0300 are both class 230.
  assert.equal(hex(nfkc(codePoints("x\u0301\u0300\u0316\u0301"))), "78 316 301 300 301");
});

test("the shipped table hashes and the Unicode license notice are recorded", () => {
  const tables = readFileSync(new URL("./name-key-tables.ts", import.meta.url), "utf8");
  assert.match(tables, /Unicode License v3/);
  const notice = readFileSync(new URL("../../NOTICE", import.meta.url), "utf8");
  assert.match(notice, /UNICODE LICENSE V3/);
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  const recorded = Object.fromEntries([...tables.matchAll(/^ {2}(DECOMPOSITIONS|COMBINING_CLASSES|COMPOSITIONS|LOWER_CASE|WHITE_SPACE): "([0-9a-f]{64})",$/gm)].map((m) => [m[1], m[2]]));
  const value = (name: string) => (tables.match(new RegExp("\\nexport const " + name + " = \"([^\"]*)\"")) as RegExpMatchArray)[1];
  for (const name of ["DECOMPOSITIONS", "COMBINING_CLASSES", "COMPOSITIONS", "LOWER_CASE"]) assert.equal(recorded[name], sha(value(name)), name);
  const ws = (tables.match(/WHITE_SPACE: readonly number\[\] = \[([^\]]*)\]/) as RegExpMatchArray)[1];
  assert.equal(recorded.WHITE_SPACE, sha(ws.split(",").map((x) => parseInt(x.trim(), 16)).join(",")));
});
