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
