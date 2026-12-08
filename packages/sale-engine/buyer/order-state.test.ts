// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildCommitted, fromHex, minimumF1, minimumRefundFee, p2mr, parseTx, refundTx, toHex, txHex, type SaleTerms, type Template } from "../../sale/committed.ts";
import { feedTemplateOf, feedTermsOf } from "../../sale/feed.ts";
import { etaText, orderState, refundReason, type OrderAnswer } from "./order-state.ts";
import { isOrderId, orderIdFromSearch, orderLink, readOrders } from "./orders.ts";
import { pinnedTermsProblems } from "./pinned-terms.ts";
import { selfRefund } from "./self-refund.ts";

const TX = "ab".repeat(32);
const base: OrderAnswer = {
  txid: TX, state: "assigned", reason: null, delivery: null, refund: null, h_c: 1_000, items: [],
  queue: null, sent: false, deliveryDeadline: 1_000 + 1_440 - 12 - 2, refundLaterFrom: 2_440,
};
const at = (patch: Partial<OrderAnswer> | null, tip: number | null = 1_010) => orderState(patch === null ? null : { ...base, ...patch }, tip);

test("order state: every answer maps to one state, with its step and the transaction to show", () => {
  assert.deepEqual(at(null), { kind: "unseen", tx: null, refundLaterFrom: null, selfRefund: false, step: 1, items: [], reason: null });
  assert.deepEqual([at({ state: "waiting" }).kind, at({ state: "waiting" }).step], ["waiting", 2]);
  const queued = at({ queue: { position: 4, ahead: 3, etaSeconds: 600 } });
  assert.deepEqual([queued.kind, queued.step, queued.tx], ["queued", 2, { kind: "commitment", txid: TX }]);
  assert.equal(at({ queue: { position: 1, ahead: 0, etaSeconds: null } }).step, 3, "next in line is step 3");
  assert.deepEqual([at({ sent: true }).kind, at({ sent: true }).step], ["sending", 3]);
  const delivered = at({ state: "delivered", delivery: "cd".repeat(32), items: [7, 9] });
  assert.deepEqual([delivered.kind, delivered.step, delivered.items, delivered.tx], ["delivered", 4, [7, 9], { kind: "delivery", txid: "cd".repeat(32) }]);
  const refunding = at({ state: "refund-now", reason: "sold out" });
  assert.deepEqual([refunding.kind, refunding.step, refunding.reason], ["refunding", null, { kind: "sold-out" }]);
  for (const state of ["refunded", "dead"] as const) {
    const done = at({ state, refund: "ef".repeat(32), reason: "the sale stopped" });
    assert.deepEqual([done.kind, done.tx, done.reason], ["refunded", { kind: "refund", txid: "ef".repeat(32) }, { kind: "stopped" }]);
  }
  assert.equal(at({ state: "refunded" }).tx, null, "no refund txid known: nothing to show");
});

test("order state: the refund later opens at h_c + N for anything not settled, and only then", () => {
  assert.equal(at({}, 2_438).selfRefund, false);
  const open = at({}, 2_439);
  assert.deepEqual([open.kind, open.selfRefund, open.refundLaterFrom], ["refund-later", true, 2_440]);
  assert.equal(at({ state: "refund-now" }, 2_439).kind, "refund-later");
  assert.equal(at({ state: "delivered", items: [1] }, 5_000).selfRefund, false, "settled: never");
  assert.equal(at({ state: "refunded" }, 5_000).selfRefund, false);
  assert.equal(at({}, null).selfRefund, false, "unknown tip: never");
});

test("refund reasons are classified from the signer's words", () => {
  assert.deepEqual(refundReason("sold out"), { kind: "sold-out" });
  assert.deepEqual(refundReason("the order would pass the cap of 21"), { kind: "cap", cap: 21 });
  assert.deepEqual(refundReason("cap reached"), { kind: "cap", cap: null });
  assert.deepEqual(refundReason("the sale stopped"), { kind: "stopped" });
  assert.deepEqual(refundReason("the template already has a commitment"), { kind: "second-payment" });
  assert.deepEqual(refundReason("confirmed after h_issue + E"), { kind: "expired" });
  assert.deepEqual(refundReason("too late for D_1"), { kind: "late" });
  assert.deepEqual(refundReason(null), { kind: "other" });
});

test("ETA text is rounded up and readable", () => {
  assert.equal(etaText(30), "a minute or two");
  assert.equal(etaText(121), "about 5 minutes");
  assert.equal(etaText(14 * 60), "about 15 minutes");
  assert.equal(etaText(3_600), "about 1 hour");
  assert.equal(etaText(100 * 60), "about 2 hours");
});

test("stored purchases: newest first, both entry shapes, junk ignored; ids and links", () => {
  const id = "cd".repeat(32);
  const storage = { getItem: () => JSON.stringify([{ txid: TX, templateId: id, q: 2, network: "regtest", at: "t1" }, { template: { template_id: id, q: 3 } }, { txid: "junk" }, null]) };
  const orders = readOrders(storage, "key");
  assert.equal(orders.length, 2);
  assert.deepEqual([orders[0].templateId, orders[0].q, orders[1].txid], [id, 3, TX]);
  assert.deepEqual(readOrders({ getItem: () => "{not json" }, "key"), []);
  assert.deepEqual(readOrders(null, "key"), []);
  assert.equal(orderIdFromSearch(`?order=${TX.toUpperCase()}`), TX);
  assert.equal(orderIdFromSearch("?order=xyz"), null);
  assert.equal(isOrderId(` ${TX} `), true);
  assert.equal(isOrderId("12"), false);
  assert.equal(orderLink("https://example.org", "/sale", TX), `https://example.org/sale?order=${TX}`);
});

test("pinned terms: a release refuses a feed whose terms differ, and a network it pins nothing for", () => {
  const pinned = { regtest: { terms_hash: "11".repeat(32), collection_root: "cc".repeat(32), K_hot: "aa".repeat(32), R_v: "5220" + "bb".repeat(32), N: 1_440, price_bits: "500000000" } };
  const entry = { hash: "11".repeat(32), terms: { collection_root: "cc".repeat(32), K_hot: "aa".repeat(32), R_v: "5220" + "bb".repeat(32), N: 1_440, price_bits: "500000000" } };
  assert.deepEqual(pinnedTermsProblems("regtest", entry, pinned), []);
  assert.deepEqual(pinnedTermsProblems("mainnet", entry, pinned), ["this release pins no sale terms for mainnet"]);
  assert.deepEqual(pinnedTermsProblems("regtest", null, pinned), ["the feed has no terms"]);
  assert.deepEqual(pinnedTermsProblems("regtest", { hash: "22".repeat(32), terms: { ...entry.terms, N: 144 } }, pinned), ["the terms hash is not the pinned one", "N is not the pinned value"]);
});

test("self refund: both refunds later built from the feed equal the library's, and pay only the buyer's scripts", () => {
  const R_r = p2mr(new Uint8Array(32).fill(0xd0));
  const terms: SaleTerms = {
    price_bits: 500_000_000n, v_U: 2_855n, R_v: p2mr(new Uint8Array(32).fill(0xa1)), K_hot: new Uint8Array(32).fill(0x11),
    K_cold: new Uint8Array(32).fill(0x22), PAD: 3_000n, q_max: 21, cap: 21, d: 2, N: 1_440, M: 12, B: 3, E: 30,
  };
  const F_1 = minimumF1(terms, 2);
  const fee = minimumRefundFee(terms, 2, F_1);
  const template: Template = { template_id: new Uint8Array(32).fill(0x5a), q: 2, R_r, R_b: p2mr(new Uint8Array(32).fill(0xc2)), h_issue: 900, F_1, f_P: fee, f_F: fee, H_r: new Uint8Array(32).fill(0x77) };
  const feed = { entries: [{ kind: "terms", terms: feedTermsOf(terms, "regtest", new Uint8Array(32).fill(0xcc)) }, { kind: "template", template: feedTemplateOf(template) }] };
  const result = selfRefund(feed, toHex(template.template_id), TX);
  assert.ok(!("problem" in result));
  const built = buildCommitted(terms, template);
  assert.equal(result.P_later, txHex(refundTx(built, TX, "P_later")));
  assert.equal(result.F_later, txHex(refundTx(built, TX, "F_later")));
  // Every output of both refunds pays one of the buyer's own scripts (R_r or R_b), never anyone else.
  const buyer = new Set([toHex(R_r), toHex(template.R_b)]);
  const paid = new Set<string>();
  for (const hex of [result.P_later, result.F_later]) {
    const tx = parseTx(fromHex(hex));
    assert.equal(tx.inputs[0].txid, TX);
    assert.equal(tx.inputs[0].sequence, 1_440);
    for (const output of tx.outputs) {
      assert.ok(buyer.has(toHex(output.script)), "pays the buyer only");
      paid.add(toHex(output.script));
    }
  }
  assert.ok(paid.size >= 1);
  assert.match(String((selfRefund(feed, "00".repeat(32), TX) as { problem: string }).problem), /not in the sale feed/);
  assert.equal((selfRefund(feed, "00".repeat(32), TX) as { code: string }).code, "no-template");
  assert.match(String((selfRefund({ entries: [] }, toHex(template.template_id), TX) as { problem: string }).problem), /no terms/);
});

