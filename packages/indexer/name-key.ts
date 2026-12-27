// SPDX-License-Identifier: Apache-2.0

/**
 * The name key pins-name-key/1 of a collection name.
 *
 * Pipeline: NFKC, the lower case of each code point with no context rule, NFKC, remove every White_Space code point,
 * NFKC, then replace every U+03C2 by U+03C3. Every table is the pinned Unicode 17.0.0 data of name-key-tables.ts.
 * No platform normalization or case function is used (String.prototype.normalize, toLowerCase, ICU).
 *
 * The key is for comparison only. It is never displayed, inscribed or used as an identifier.
 */
import { createHash } from "node:crypto";
import { COMBINING_CLASSES, COMPOSITIONS, DECOMPOSITIONS, LOWER_CASE, UNICODE_SOURCE_SHA256, WHITE_SPACE } from "./name-key-tables.ts";

export const NAME_KEY_VERSION = "pins-name-key/1";
export const NAME_RULE = "pins-name-fcfs/1";
export const UNICODE_VERSION = "17.0.0";

const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT;
const S_COUNT = L_COUNT * N_COUNT;

function pairs(text: string): [number, number[]][] {
  if (text.length === 0) return [];
  return text.split(";").map((row) => {
    const [left, right] = row.split(":");
    return [parseInt(left, 16), right.split(" ").map((part) => parseInt(part, 16))];
  });
}

const decompositions = new Map<number, number[]>(pairs(DECOMPOSITIONS));
const combining = new Map<number, number>(pairs(COMBINING_CLASSES).map(([cp, [cls]]) => [cp, cls]));
const compositions = new Map<string, number>();
for (const row of COMPOSITIONS.split(";")) {
  const [left, right] = row.split(":");
  compositions.set(left, parseInt(right, 16));
}
const lowerCase = new Map<number, number[]>(pairs(LOWER_CASE));
const whiteSpace = new Set<number>(WHITE_SPACE);

/** Whether a code point has the White_Space property, from the pinned table. */
export function isWhiteSpace(cp: number): boolean {
  return whiteSpace.has(cp);
}

const HEX = "0123456789ABCDEF";

/** Uppercase hex of a code point, without a host case function. */
function hex(cp: number): string {
  let out = "";
  let n = cp;
  do {
    out = HEX[n % 16] + out;
    n = Math.floor(n / 16);
  } while (n > 0);
  return out;
}

function combiningClass(cp: number): number {
  return combining.get(cp) ?? 0;
}

function decomposeOne(cp: number, out: number[]): void {
  const index = cp - S_BASE;
  if (index >= 0 && index < S_COUNT) {
    out.push(L_BASE + Math.floor(index / N_COUNT), V_BASE + Math.floor((index % N_COUNT) / T_COUNT));
    const t = index % T_COUNT;
    if (t !== 0) out.push(T_BASE + t);
    return;
  }
  const mapping = decompositions.get(cp);
  if (!mapping) {
    out.push(cp);
    return;
  }
  for (const part of mapping) decomposeOne(part, out);
}

/** Canonical ordering: a stable sort of each run of non-starters by combining class. */
function canonicalOrder(seq: number[]): void {
  let i = 0;
  while (i < seq.length) {
    if (combiningClass(seq[i]) === 0) {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < seq.length && combiningClass(seq[end]) !== 0) end += 1;
    if (end - i > 1) sortRun(seq, i, end);
    i = end;
  }
}

const MAX_COMBINING_CLASS = Math.max(...combining.values());

/**
 * Stable counting sort of seq[start, end) by combining class. Combining classes are 0 to 254, so the sort is linear
 * in the length of the run, whatever the order of the marks. Marks of one class keep their order.
 */
function sortRun(seq: number[], start: number, end: number): void {
  // The table stores each class as its decimal digits read as hex (class 230 is 0x230), so the range is sized from the table.
  const counts = new Uint32Array(MAX_COMBINING_CLASS + 2);
  let sorted = true;
  let previous = 0;
  for (let k = start; k < end; k += 1) {
    const cls = combiningClass(seq[k]);
    if (cls < previous) sorted = false;
    previous = cls;
    counts[cls + 1] += 1;
  }
  if (sorted) return;
  for (let cls = 1; cls < counts.length; cls += 1) counts[cls] += counts[cls - 1];
  const run = seq.slice(start, end);
  for (const cp of run) {
    const cls = combiningClass(cp);
    seq[start + counts[cls]] = cp;
    counts[cls] += 1;
  }
}

function composePair(a: number, b: number): number | undefined {
  const lIndex = a - L_BASE;
  if (lIndex >= 0 && lIndex < L_COUNT) {
    const vIndex = b - V_BASE;
    if (vIndex >= 0 && vIndex < V_COUNT) return S_BASE + (lIndex * V_COUNT + vIndex) * T_COUNT;
  }
  const sIndex = a - S_BASE;
  if (sIndex >= 0 && sIndex < S_COUNT && sIndex % T_COUNT === 0) {
    const tIndex = b - T_BASE;
    if (tIndex > 0 && tIndex < T_COUNT) return a + tIndex;
  }
  return compositions.get(`${hex(a)} ${hex(b)}`);
}

function compose(seq: number[]): number[] {
  if (seq.length === 0) return seq;
  const out: number[] = [seq[0]];
  let starterPos = combiningClass(seq[0]) === 0 ? 0 : -1;
  let lastClass = combiningClass(seq[0]);
  if (lastClass !== 0) lastClass = 256;
  for (let i = 1; i < seq.length; i += 1) {
    const ch = seq[i];
    const cls = combiningClass(ch);
    if (starterPos >= 0 && (lastClass < cls || lastClass === 0)) {
      const composite = composePair(out[starterPos], ch);
      if (composite !== undefined) {
        out[starterPos] = composite;
        continue;
      }
    }
    if (cls === 0) starterPos = out.length;
    lastClass = cls;
    out.push(ch);
  }
  return out;
}

/** NFKC of a sequence of code points, from the pinned tables. */
export function nfkc(seq: readonly number[]): number[] {
  const decomposed: number[] = [];
  for (const cp of seq) decomposeOne(cp, decomposed);
  canonicalOrder(decomposed);
  return compose(decomposed);
}

/** The lower case of each code point, from the pinned table, with no context rule. */
export function lowerPoints(seq: readonly number[]): number[] {
  const out: number[] = [];
  for (const cp of seq) {
    const mapped = lowerCase.get(cp);
    if (mapped) out.push(...mapped);
    else out.push(cp);
  }
  return out;
}

/** Code points of a string. A lone surrogate is kept as its own value, as a code unit. */
export function codePoints(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) out.push(ch.codePointAt(0) as number);
  return out;
}

export function fromCodePoints(seq: readonly number[]): string {
  let out = "";
  for (let i = 0; i < seq.length; i += 1000) out += String.fromCodePoint(...seq.slice(i, i + 1000));
  return out;
}

/** The name key of a name, as code points. Empty means the name has no key (unkeyed). */
export function nameKeyPoints(name: string): number[] {
  let s = nfkc(codePoints(name));
  s = lowerPoints(s);
  s = nfkc(s);
  s = s.filter((cp) => !isWhiteSpace(cp));
  s = nfkc(s);
  return s.map((cp) => (cp === 0x03c2 ? 0x03c3 : cp));
}

/** The name key of a name, as a string. Empty means the name has no key (unkeyed). */
export function nameKey(name: string): string {
  return fromCodePoints(nameKeyPoints(name));
}

/** SHA-256 of the ASCII label `pins-name-key/1`, one zero byte, and the key in UTF-8, as 64 lowercase hex digits. */
export function keyHash(key: string): string {
  return createHash("sha256").update(NAME_KEY_VERSION, "ascii").update(Buffer.from([0])).update(key, "utf8").digest("hex");
}

/** The SHA-256 of each Unicode 17.0.0 source file the tables were generated from. */
export const TABLE_SOURCES = UNICODE_SOURCE_SHA256;
