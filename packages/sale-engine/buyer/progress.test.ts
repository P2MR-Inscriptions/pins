// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { leftOf, maxQuantity, saleProgress } from "./progress.ts";

test("sale progress: items outside the sale, plus delivered and held, out of the supply; full only when sold out", () => {
  assert.deepEqual(saleProgress(null, 10_000), { sold: 0, total: 10_000, left: 10_000, percent: 0, soldOut: false, reserved: false, almostSoldOut: false });
  // A 9,500-item sale of a 10,000 supply: the 500 never in the sale count as sold from the start.
  const start = saleProgress({ sold: 0, salePieces: 9_500, soldOut: false }, 10_000);
  assert.deepEqual([start.sold, start.left, start.percent], [500, 9_500, 5]);
  const busy = saleProgress({ sold: 3_627, salePieces: 9_500, soldOut: false }, 10_000);
  assert.deepEqual([busy.sold, busy.left, busy.percent, busy.almostSoldOut], [4_127, 5_873, 41.2, false]);
  const almost = saleProgress({ sold: 9_380, salePieces: 9_500, soldOut: false }, 10_000);
  assert.deepEqual([almost.sold, almost.left, almost.almostSoldOut], [9_880, 120, true]);
  // Every item of the sale delivered or held, but the server does not say sold out: reserved, not sold out.
  const held = saleProgress({ sold: 9_500, salePieces: 9_500, soldOut: false }, 10_000);
  assert.deepEqual([held.sold, held.left, held.percent, held.soldOut, held.reserved], [10_000, 0, 100, false, true]);
  const out = saleProgress({ sold: 9_490, salePieces: 9_500, soldOut: true }, 10_000);
  assert.deepEqual([out.sold, out.left, out.percent, out.soldOut, out.almostSoldOut], [10_000, 0, 100, true, false]);
  // A sale of the whole supply; unknown pool; junk counts clamped.
  assert.equal(saleProgress({ sold: 4_127, salePieces: 10_000, soldOut: false }, 10_000).sold, 4_127);
  assert.equal(saleProgress({ sold: -5, salePieces: 0, soldOut: false }, 10_000).sold, 0);
  assert.equal(saleProgress({ sold: 20_000, salePieces: 9_500, soldOut: false }, 10_000).sold, 10_000);
});

test("quantity picker: 1 up to the order limit, the buyer limit and what is left", () => {
  assert.equal(maxQuantity(21, 21, 9_500), 21);
  assert.equal(maxQuantity(21, 10, 9_500), 10);
  assert.equal(maxQuantity(21, 21, 3), 3);
  assert.equal(maxQuantity(21, 21, 0), 1);
});

test("the signer's remaining is the one count for left, the bar, the picker and sold out", () => {
  // 9,000 delivered or held and 300 withdrawn (a dead delivery): the signer can still promise 198, not 500.
  const withdrawn = { sold: 9_000, salePieces: 9_500, soldOut: false, remaining: 198 };
  const p = saleProgress(withdrawn, 10_000);
  assert.deepEqual([p.left, p.sold, p.soldOut, p.almostSoldOut], [198, 9_802, false, true]);
  assert.equal(p.sold + p.left, 10_000, "sold = supply − remaining");
  // Only 2 left: the picker stops at 2, and the page agrees with the signer's own refusal ("Only 2 ... left").
  const two = { ...withdrawn, remaining: 2 };
  assert.equal(leftOf(two), 2);
  assert.equal(maxQuantity(21, 21, leftOf(two)), 2);
  assert.equal(saleProgress(two, 10_000).left, 2);
  // Nothing more can be promised (open requests hold the rest) while items are still free: reserved, full bar, not sold out.
  const none = saleProgress({ ...withdrawn, remaining: 0 }, 10_000);
  assert.deepEqual([none.left, none.sold, none.percent, none.soldOut, none.reserved], [0, 10_000, 100, false, true]);
  // An older status without the signer's count falls back to the pool less sold; junk is clamped.
  assert.equal(leftOf({ sold: 9_000, salePieces: 9_500, soldOut: false }), 500);
  assert.equal(leftOf({ ...withdrawn, remaining: 99_999 }), 9_500);
  assert.equal(leftOf({ ...withdrawn, remaining: -3 }), 0);
});

test("held but not free is reserved; only the server's sold out (no free item) is sold out", () => {
  // remaining 0, free > 0: the server's soldOut is false.
  const heldNotFree = saleProgress({ sold: 9_300, salePieces: 9_500, soldOut: false, remaining: 0 }, 10_000);
  assert.deepEqual([heldNotFree.soldOut, heldNotFree.reserved, heldNotFree.percent, heldNotFree.sold], [false, true, 100, 10_000]);
  // free 0: truly sold out, never reserved.
  const free0 = saleProgress({ sold: 9_500, salePieces: 9_500, soldOut: true, remaining: 0 }, 10_000);
  assert.deepEqual([free0.soldOut, free0.reserved, free0.percent], [true, false, 100]);
  // A released reservation: remaining > 0 again, the page is live again with that count.
  const released = saleProgress({ sold: 9_300, salePieces: 9_500, soldOut: false, remaining: 2 }, 10_000);
  assert.deepEqual([released.soldOut, released.reserved, released.left], [false, false, 2]);
});
