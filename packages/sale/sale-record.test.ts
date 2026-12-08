// SPDX-License-Identifier: Apache-2.0
// The procedure-2 assignment rule (PINS-5 §8.4) and the sale-record audit (PINS-6 §6.2.14).
import assert from "node:assert/strict";
import test from "node:test";
import { saleOrder } from "../protocol/reserve.mjs";
import { appendEntry, emptyFeed, feedTermsOf } from "./feed.ts";
import { p2mr } from "./committed.ts";
import { assignNext, auditSaleRecord, SALE_RECORD_SCHEMA, type SaleChain, type SaleRecord } from "./sale-record.ts";

const order: number[] = saleOrder(Array.from({ length: 20 }, (_, i) => i + 1), Buffer.alloc(32, 7));
const bytes = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const feed = emptyFeed();
appendEntry(feed, { kind: "terms", terms: feedTermsOf({ price_bits: 50_000n, v_U: 2_855n, R_v: p2mr(bytes(1)), K_hot: bytes(2), K_cold: bytes(3), PAD: 3_000n, q_max: 21, cap: 21, d: 2, N: 144, M: 12, B: 3, E: 30 }, "regtest", bytes(4)) });

test("assignNext takes the first q free items of the order, and an assigned item is never free again", () => {
  const taken = new Set<number>();
  const first = assignNext(order, taken, 3) as number[];
  assert.deepEqual(first, order.slice(0, 3));
  first.forEach((item) => taken.add(item));
  const second = assignNext(order, taken, 2) as number[];
  assert.deepEqual(second, order.slice(3, 5));
  // The first delivery dies: its items stay taken (withdrawn), so the next assignment does not reuse them.
  second.forEach((item) => taken.add(item));
  assert.deepEqual(assignNext(order, taken, 1), [order[5]]);
  assert.equal(assignNext(order, new Set(order.slice(0, 19)), 2), null);
  assert.throws(() => assignNext(order, taken, 0), RangeError);
});

const C1 = "c1".repeat(32);
const C2 = "c2".repeat(32);
const C3 = "c3".repeat(32);
const B1 = "b1".repeat(32);
const B2 = "b2".repeat(32);

function scenario() {
  const a = order.slice(0, 3);
  const b = order.slice(3, 5);
  const record: SaleRecord = {
    schema: SALE_RECORD_SCHEMA,
    feed,
    assignments: [
      { commitment: C1, block: B1, items: a, outcome: "delivered" },
      { commitment: C2, block: B2, items: b, outcome: "freed" },
    ],
    refunded: [{ commitment: C3, reason: "sold out" }],
    unconfirmed: [],
    swept: order.slice(3).map((item) => ({ item, status: b.includes(item) ? ("freed" as const) : ("unsold" as const) })),
  };
  const deliveries = new Map<string, number[]>([[C1, a]]);
  const blocks = new Map<string, string>([
    [C1, B1],
    [C2, B2],
  ]);
  const chain: SaleChain = {
    blockOf: (commitment) => blocks.get(commitment),
    deliveredItems: (commitment) => deliveries.get(commitment),
    exitOf: (item) => (a.includes(item) ? "delivery" : "sweep"),
  };
  return { record, chain, deliveries, a, b };
}

test("a record that matches the chain audits clean", () => {
  const { record, chain } = scenario();
  assert.deepEqual(auditSaleRecord(record, order, chain), []);
});

test("the audit finds an assignment out of order, a wrong delivery, an item left behind and a bad sweep mark", () => {
  const codes = (mutate: (s: ReturnType<typeof scenario>) => void): string[] => {
    const s = scenario();
    mutate(s);
    return auditSaleRecord(s.record, order, s.chain).map((p) => p.code);
  };
  assert.ok(codes((s) => (s.record.assignments[1].items = order.slice(5, 7))).includes("order"));
  assert.ok(codes((s) => s.deliveries.set(C1, [...s.a].reverse())).includes("delivery"));
  assert.ok(codes((s) => s.deliveries.set(C2, s.b)).includes("delivery"));
  assert.ok(
    codes((s) => {
      const exitOf = s.chain.exitOf;
      s.chain = { ...s.chain, exitOf: (item) => (item === order[19] ? undefined : exitOf(item)) };
    }).includes("in-sale-script"),
  );
  assert.ok(codes((s) => (s.record.swept = s.record.swept.map((e) => ({ ...e, status: "freed" as const })))).includes("sweep"));
  assert.ok(codes((s) => (s.record.swept = s.record.swept.filter((e) => e.item !== order[10]))).includes("sweep"));
  assert.ok(codes((s) => s.record.refunded.push({ commitment: C1, reason: "x" })).includes("refunded"));
  assert.ok(codes((s) => (s.record.schema = "other" as typeof SALE_RECORD_SCHEMA)).includes("schema"));
});

test("the audit checks the block of each commitment (blockOf)", () => {
  const s = scenario();
  s.record.assignments[0].block = B2;
  assert.ok(auditSaleRecord(s.record, order, s.chain).some((p) => p.code === "block" && /confirmed in block/.test(p.message)));
  const t = scenario();
  const blockOf = t.chain.blockOf;
  t.chain = { ...t.chain, blockOf: (c) => (c === C2 ? undefined : blockOf(c)) };
  assert.ok(auditSaleRecord(t.record, order, t.chain).some((p) => p.code === "block" && /not on chain/.test(p.message)));
});

test("a malformed record returns shape problems instead of throwing", () => {
  const { chain } = scenario();
  for (const bad of [null, 7, {}, { assignments: "x", refunded: [], unconfirmed: [], swept: [] }, { assignments: [{ commitment: "c1", block: "", items: [], outcome: "kept" }], refunded: [{}], unconfirmed: [{ tier: 3 }], swept: [{ item: -1 }] }]) {
    const problems = auditSaleRecord(bad, order, chain);
    assert.ok(problems.length > 0 && problems.every((p) => p.code === "shape"), JSON.stringify(bad));
  }
  const many = auditSaleRecord({ assignments: [{ commitment: "c1", block: "", items: [], outcome: "kept" }], refunded: [], unconfirmed: [], swept: [] }, order, chain);
  assert.equal(many.length, 4, "every bad member of the assignment is named");
});
