// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { TipCache } from "./tip-cache.ts";

test("an entry is computed once for a tip, and again for the next tip", async () => {
  let tip = "tip1";
  const cache = new TipCache(() => tip);
  let runs = 0;
  const compute = () => { runs += 1; return runs; };
  assert.equal(await cache.get("a", compute), 1);
  assert.equal(await cache.get("a", compute), 1);
  assert.equal(await cache.get("b", compute), 2);
  assert.deepEqual([cache.hits, cache.misses], [1, 2]);
  // A new tip drops every entry, and so does going back to an older one (a reorg).
  tip = "tip2";
  assert.equal(await cache.get("a", compute), 3);
  tip = "tip1";
  assert.equal(await cache.get("a", compute), 4);
});

test("the computation reads the state of the tip it is kept for, even when the tip moves right after the request", async () => {
  let tip = "tip1";
  const cache = new TipCache(() => tip);
  const first = cache.get("a", () => tip);
  tip = "tip2";
  assert.equal(await first, "tip1");
  assert.equal(await cache.get("a", () => tip), "tip2");
});

test("an overlapping computation that fails after the tip moved does not drop the entry of the new tip", async () => {
  let tip = "tip1";
  const cache = new TipCache(() => tip);
  let fail: (error: Error) => void = () => undefined;
  const first = cache.get("a", () => new Promise<string>((_, reject) => { fail = reject; }));
  tip = "tip2";
  assert.equal(await cache.get("a", () => "new"), "new");
  fail(new Error("too late"));
  await assert.rejects(first, /too late/);
  assert.equal(await cache.get("a", () => "again"), "new");
});

test("requests for one entry that overlap share one computation", async () => {
  const cache = new TipCache(() => "t");
  let runs = 0;
  const slow = async () => { runs += 1; await new Promise((resolve) => setTimeout(resolve, 10)); return "done"; };
  const results = await Promise.all([cache.get("a", slow), cache.get("a", slow), cache.get("a", slow)]);
  assert.deepEqual(results, ["done", "done", "done"]);
  assert.equal(runs, 1);
});

test("a computation that fails is not kept", async () => {
  const cache = new TipCache(() => "t");
  let runs = 0;
  const flaky = () => { runs += 1; if (runs === 1) throw new Error("first run fails"); return "ok"; };
  await assert.rejects(cache.get("a", flaky), /first run fails/);
  assert.equal(await cache.get("a", flaky), "ok");
  assert.equal(runs, 2);
});

test("past the number of entries, the one used least recently is dropped first", async () => {
  const cache = new TipCache(() => "t", { entries: 3, size: 1_000 });
  const computed: string[] = [];
  const ask = (name: string) => cache.get(name, () => { computed.push(name); return name; });
  for (const name of ["a", "b", "c", "a", "d"]) assert.equal(await ask(name), name);
  assert.deepEqual(computed, ["a", "b", "c", "d"]);
  assert.equal(cache.held().entries, 3);
  // "b" went, and "a" stayed because it was used after it.
  for (const name of ["a", "c", "d"]) await ask(name);
  assert.deepEqual(computed, ["a", "b", "c", "d"]);
  await ask("b");
  await ask("a");
  assert.deepEqual(computed, ["a", "b", "c", "d", "b", "a"]);
});

test("past the size, entries are dropped until the rest fits, and one that is too large alone is not kept", async () => {
  let tip = "tip1";
  const cache = new TipCache(() => tip, { entries: 100, size: 20 });
  const computed: string[] = [];
  const ask = (name: string, size: number) => cache.get(name, () => { computed.push(name); return size; }, (value) => value);
  await ask("a", 9);
  await ask("b", 9);
  assert.deepEqual(cache.held(), { entries: 2, size: 20 });
  // The name counts: 19 and its own character fill the limit alone.
  await ask("c", 19);
  assert.deepEqual(cache.held(), { entries: 1, size: 20 });
  assert.equal(await ask("d", 20), 20, "an answer that is not kept is still given");
  assert.equal(cache.held().size <= 20, true);
  await ask("d", 20);
  assert.deepEqual(computed, ["a", "b", "c", "d", "d"]);
  tip = "tip2";
  await ask("e", 1);
  await ask("f", 30);
  assert.deepEqual(cache.held(), { entries: 1, size: 2 }, "an entry that is too large takes no other one with it");
});

test("an entry that is dropped, or whose tip has gone, before its computation ends does not count when it ends", async () => {
  let tip = "tip1";
  const cache = new TipCache(() => tip, { entries: 1, size: 100 });
  const ends: ((size: number) => void)[] = [];
  const slow = (name: string) => cache.get(name, () => new Promise<number>((resolve) => ends.push(resolve)), (size) => size);
  const dropped = slow("a");
  const old = slow("b");
  tip = "tip2";
  assert.equal(await cache.get("c", () => 5, (size) => size), 5);
  ends[0](50);
  ends[1](60);
  assert.deepEqual(await Promise.all([dropped, old]), [50, 60], "whoever asked still gets the answer");
  assert.deepEqual(cache.held(), { entries: 1, size: 6 });
  await assert.rejects(cache.get("f", () => { throw new Error("no"); }), /no/);
  assert.deepEqual(cache.held(), { entries: 0, size: 0 });
});
