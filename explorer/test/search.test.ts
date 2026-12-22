// SPDX-License-Identifier: Apache-2.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { ADDRESS, MAX_QUERY_LENGTH, classifyQuery } from "../server/search.ts";

/**
 * The search patterns as they were before they were rewritten to be linear. They are kept here only to prove
 * that the new ones accept and refuse exactly the same text, and take the same number from it.
 */
function before(q: string): { type: string; path: string } | null {
  const s = q.trim();
  if (!s || s.length > MAX_QUERY_LENGTH) return null;
  const lower = s.toLowerCase();
  if (/^[0-9a-f]{64}i\d+$/.test(lower)) return { type: "inscription", path: `/inscription/${lower}` };
  if (/^[0-9a-f]{64}$/.test(lower)) return { type: "transaction", path: `/tx/${lower}` };
  if (/^(qb|tq|qbrt)1[0-9a-z]{6,120}$/.test(lower)) return { type: "address", path: `/address/${lower}` };
  const block = /^block\s*#?\s*(\d+)$/i.exec(s);
  if (block) return { type: "block", path: `/block/${Number(block[1])}` };
  const numbered = /^(?:(?:no\.?|n°|inscription|pins|p2mr\s+inscription)\s*)?#?\s*(\d{1,3}(?:,\d{3})+|\d+)$/i.exec(s);
  if (numbered && Number.isSafeInteger(Number(numbered[1].replaceAll(",", "")))) return { type: "inscription number", path: `/number/${Number(numbered[1].replaceAll(",", ""))}` };
  return null;
}

const ACCEPTED: [string, string, string][] = [
  ["#12", "inscription number", "/number/12"],
  ["# 12", "inscription number", "/number/12"],
  ["  #12  ", "inscription number", "/number/12"],
  ["10001", "inscription number", "/number/10001"],
  ["10,001", "inscription number", "/number/10001"],
  ["#10,001", "inscription number", "/number/10001"],
  ["1,000,000", "inscription number", "/number/1000000"],
  ["Pins #10,001", "inscription number", "/number/10001"],
  ["pins #7", "inscription number", "/number/7"],
  ["PINS7", "inscription number", "/number/7"],
  ["P2MR Inscription #10,002", "inscription number", "/number/10002"],
  ["p2mr inscription 10002", "inscription number", "/number/10002"],
  ["P2MR   Inscription#7", "inscription number", "/number/7"],
  ["0", "inscription number", "/number/0"],
  ["block 5", "block", "/block/5"],
  ["block #5", "block", "/block/5"],
  ["block5", "block", "/block/5"],
  ["Block#5", "block", "/block/5"],
  ["block   #   5", "block", "/block/5"],
  ["no. 7", "inscription number", "/number/7"],
  ["no 7", "inscription number", "/number/7"],
  ["No.#7", "inscription number", "/number/7"],
  ["n° 7", "inscription number", "/number/7"],
  ["n°7", "inscription number", "/number/7"],
  ["inscription #7", "inscription number", "/number/7"],
  ["inscription 7", "inscription number", "/number/7"],
  ["7", "inscription number", "/number/7"],
  ["007", "inscription number", "/number/7"],
  ["ab".repeat(32), "transaction", `/tx/${"ab".repeat(32)}`],
  [`${"AB".repeat(32)}i3`, "inscription", `/inscription/${"ab".repeat(32)}i3`],
  ["qb1" + "q".repeat(40), "address", `/address/qb1${"q".repeat(40)}`],
];

// A collection's own item numbers are not searched, so these words no longer name a page.
const REFUSED = ["", "   ", "hello", "item", "block", "block #", "item #", "#", "no.", "pins", "pins #", "p2mr inscription", "p2mr", "item #x", "item #12", "piece #12", "item 12", "piece 12", "Flatbit #12", "12 item", "block 5 5", "block ## 5", "# #12", "pins ## 7", "piece-12", "block-5", "no..7", "n° ° 7", "1.5", "-5", "5x", "x5", "item\n\n", "1,00", "1,0000", ",100", "10,00,0", "1,000,", "10,001,5", "1 000", "p2mrinscription 7", "9".repeat(17)];

test("the search box accepts these texts and sends each to the page it names", () => {
  for (const [text, type, path] of ACCEPTED) assert.deepEqual(classifyQuery(text), { type, path }, JSON.stringify(text));
});

test("the search box refuses these texts", () => {
  for (const text of REFUSED) assert.equal(classifyQuery(text), null, JSON.stringify(text));
});

test("the rewritten patterns accept and refuse exactly the texts the earlier patterns did", () => {
  const tokens = ["", "item", "Pins", "p2mr", "block", "BLOCK", "no", "no.", "N°", "n°", "inscription", "#", ",", " ", "  ", "\t", "\u00a0", "\n", "7", "123", "x"];
  let count = 0;
  const walk = (prefix: string, depth: number) => {
    for (const token of tokens) {
      const text = prefix + token;
      count += 1;
      assert.deepEqual(classifyQuery(text), before(text), JSON.stringify(text));
      if (depth > 1) walk(text, depth - 1);
    }
  };
  walk("", 4);
  assert.ok(count > 100_000);
});

test("a query over the limit is not a search, and the limit still holds the longest address", () => {
  assert.equal(MAX_QUERY_LENGTH, 128);
  const longest = "qbrt1" + "q".repeat(120);
  assert.equal(longest.length, 125);
  assert.ok(ADDRESS.test(longest));
  assert.equal(classifyQuery(longest)?.type, "address");
  // A number the page cannot name exactly is not sent to a page.
  assert.equal(classifyQuery("1".repeat(MAX_QUERY_LENGTH)), null);
  assert.equal(classifyQuery("9".repeat(15))?.path, `/number/${"9".repeat(15)}`);
  assert.equal(classifyQuery("1".repeat(MAX_QUERY_LENGTH + 1)), null);
  assert.equal(classifyQuery("block " + "1".repeat(MAX_QUERY_LENGTH)), null);
  // The limit counts the trimmed text, so spaces around a short query do not matter.
  assert.equal(classifyQuery(" ".repeat(500) + "block 5" + " ".repeat(500))?.path, "/block/5");
});

test("text built to make a pattern backtrack is answered at once", () => {
  const nasty = [
    "block" + " ".repeat(200_000) + "x",
    "block" + "\t".repeat(200_000) + "#",
    "block" + " #".repeat(100_000) + "x",
    "no." + " ".repeat(200_000) + "x",
    "n°" + "\u00a0".repeat(200_000) + "x",
    "inscription" + " ".repeat(100_000) + "#" + " ".repeat(100_000) + "x",
    "pins" + " ".repeat(200_000) + "x",
    "p2mr" + " ".repeat(200_000) + "inscription" + " ".repeat(200_000) + "x",
    "1" + ",111".repeat(50_000) + "x",
    ",".repeat(200_000),
    "#" + " ".repeat(200_000) + "x",
    " ".repeat(200_000) + "block" + " ".repeat(200_000) + "x",
    "1".repeat(200_000) + "x",
    "\n".repeat(200_000),
  ];
  // Every pattern sees the text it is run on: text over the limit never reaches one.
  const patterns = new Map<string, RegExp>();
  let longest = 0;
  const realExec = RegExp.prototype.exec;
  RegExp.prototype.exec = function (this: RegExp, text: string) {
    patterns.set(`${this.source}/${this.flags}`, this);
    longest = Math.max(longest, String(text).length);
    return realExec.call(this, text);
  };
  try {
    for (const text of nasty) assert.equal(classifyQuery(text), null);
    assert.equal(longest, 0, "text over the limit is refused before any pattern runs");
    // Just under the limit, every pattern runs on the old shape of attack, and is collected for the check below.
    for (const q of ["block" + " ".repeat(MAX_QUERY_LENGTH - 6) + "x", "a".repeat(64) + "i1", "qb1" + "q".repeat(60), "block 5", "no. 7"]) classifyQuery(q);
    assert.ok(longest <= MAX_QUERY_LENGTH, `a pattern saw ${longest} characters`);
  } finally {
    RegExp.prototype.exec = realExec;
  }
  // The patterns are linear by their shape: no quantified group holds an unbounded quantifier, and no two unbounded
  // runs of the same characters follow each other with only optional parts between them.
  assert.ok(patterns.size >= 5, `${patterns.size} patterns seen`);
  for (const [key, pattern] of patterns) assert.deepEqual(backtrackingShapes(pattern.source), [], key);
});

test("the shape check catches a nested quantifier at the very start of a pattern", () => {
  // The first character of the source is part of the check: an unanchored pattern that opens with the risky group is caught.
  const risky = /(block\s+)+(\d+)$/i;
  assert.deepEqual(backtrackingShapes(risky.source), ["nested: (block\\s+)+"]);
  assert.deepEqual(backtrackingShapes(/^(?:block\s+)(\d+)$/i.source), []);
});

/** The shapes that let a backtracking matcher try a character in more than one way, found in a pattern's source. */
function backtrackingShapes(source: string): string[] {
  const found: string[] = [];
  // Atoms with their quantifier, with groups kept whole: [text, quantifier].
  const atoms: [string, string][] = [];
  let i = 0;
  while (i < source.length) {
    let atom: string;
    if (source[i] === "\\") atom = source.slice(i, i + 2);
    else if (source[i] === "[") atom = source.slice(i, source.indexOf("]", i + 1) + 1);
    else if (source[i] === "(") {
      let depth = 0;
      let j = i;
      for (; j < source.length; j += 1) {
        if (source[j] === "\\") { j += 1; continue; }
        if (source[j] === "(") depth += 1;
        if (source[j] === ")" && (depth -= 1) === 0) break;
      }
      atom = source.slice(i, j + 1);
    } else atom = source[i];
    i += atom.length;
    const q = /^(?:[*+?]|\{\d+(?:,\d*)?\})/.exec(source.slice(i))?.[0] ?? "";
    i += q.length;
    atoms.push([atom, q]);
  }
  const unbounded = (q: string) => q === "*" || q === "+" || /^\{\d+,\}$/.test(q);
  const optional = (q: string) => q === "?" || q === "*" || /^\{0(?:,\d*)?\}$/.test(q);
  for (const [atom, q] of atoms) {
    if (atom.startsWith("(")) {
      const inner = atom.replace(/^\((?:\?:)?/, "").slice(0, -1);
      if (unbounded(q) && /(?:[*+]|\{\d+,\})/.test(inner.replace(/\\./g, ""))) found.push(`nested: ${atom}${q}`);
      for (const part of inner.split("|")) found.push(...backtrackingShapes(part));
    }
  }
  for (let a = 0; a < atoms.length; a += 1) {
    if (!unbounded(atoms[a][1]) && atoms[a][1] !== "*") continue;
    for (let b = a + 1; b < atoms.length; b += 1) {
      if (atoms[b][0] === atoms[a][0] && (unbounded(atoms[b][1]) || atoms[b][1] === "*")) { found.push(`adjacent: ${atoms[a][0]}${atoms[a][1]} ... ${atoms[b][0]}${atoms[b][1]}`); break; }
      if (!optional(atoms[b][1])) break;
    }
  }
  return found;
}
