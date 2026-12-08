// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { encodeP2mrAddress } from "@qbit-oss/protocol";
import { changeOutputProblems, checkCommittedPurchase, checkPayments, type BuyerCheckInput } from "./committed-buyer.ts";
import { buildCommitted, itemScript, minimumF1, minimumRefundFee, p2mr, toHex, type SaleTerms, type Template, type Tx } from "./committed.ts";
import { appendEntry, emptyFeed, entryHash, feedTemplateOf, feedTermsOf, type Feed } from "./feed.ts";

const program = (): Uint8Array => Uint8Array.from(randomBytes(32));
const terms: SaleTerms = { price_bits: 50_000n, v_U: 10_000n, R_v: Uint8Array.from([0x52, 0x20, ...program()]), K_hot: program(), K_cold: program(), PAD: 3_000n, q_max: 21, cap: 21, d: 2, N: 144, M: 12, B: 3, E: 30 };
const root = program();
const receiveProgram = program();
const receiveAddress = encodeP2mrAddress(receiveProgram, "regtest");
const R_r = Uint8Array.from([0x52, 0x20, ...receiveProgram]);
const R_b = Uint8Array.from([0x52, 0x20, ...program()]);

function template(q = 2): Template {
  const F_1 = minimumF1(terms, q);
  const fee = minimumRefundFee(terms, q, F_1);
  return { template_id: program(), q, R_r, R_b, h_issue: 1_000, F_1, f_P: fee, f_F: fee, H_r: program() };
}

function setup(q = 2): { feed: Feed; t: Template; input: BuyerCheckInput; commitment: Tx } {
  const feed = emptyFeed();
  appendEntry(feed, { kind: "terms", terms: feedTermsOf(terms, "regtest", root) });
  appendEntry(feed, { kind: "template", template: feedTemplateOf(template(1)) });
  const t = template(q);
  appendEntry(feed, { kind: "template", template: feedTemplateOf(t) });
  const built = buildCommitted(terms, t);
  const commitment: Tx = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: "aa".repeat(32), vout: 3, sequence: 0xfffffffd, witness: [] }],
    outputs: [...built.commitmentOutputs, { value: 12_345n, script: R_b }],
  };
  const input: BuyerCheckInput = {
    feed: JSON.parse(JSON.stringify(feed)),
    templateId: toHex(t.template_id),
    network: "regtest",
    requested: { q, receiveAddress, returnScript: toHex(R_b) },
    expected: { collection_root: toHex(root), K_hot: toHex(terms.K_hot), K_cold: toHex(terms.K_cold), R_v: toHex(terms.R_v), N: 144, price_bits: "50000" },
    tip: 1_010,
    commitment,
    heldAt: () => [],
  };
  return { feed, t, input, commitment };
}

const codes = (input: BuyerCheckInput): string[] => checkCommittedPurchase(input).problems.map((problem) => problem.code);

test("a correct template and commitment pass, with the amounts §6.2.7 says to show and what to keep", () => {
  const { input, t, feed } = setup(2);
  const report = checkCommittedPurchase(input);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.notChecked, []);
  assert.ok(report.ok);
  const F_1 = t.F_1;
  assert.equal(report.amounts!.locked, 2n * 50_000n + 3_000n + 4n * F_1);
  assert.deepEqual(report.amounts!.deliveryFee, { 1: F_1, 2: 2n * F_1, 4: 4n * F_1 });
  assert.equal(report.amounts!.returnedOnDelivery[1], 3_000n + 3n * F_1);
  assert.equal(report.amounts!.returnedOnDelivery[4], 3_000n);
  assert.equal(report.amounts!.returnedOnRefund, report.amounts!.locked - t.f_P - t.f_F);
  assert.equal(report.amounts!.confirmBy, 1_030);
  assert.equal(report.keep!.template.template_id, toHex(t.template_id));
  assert.equal(report.keep!.feedHead, feed.entries[2].hash);
});

test("a template not in the feed, or a feed with sale stopped, is refused", () => {
  const { input, feed } = setup();
  assert.ok(codes({ ...input, templateId: toHex(program()) }).includes("not-in-feed"));
  appendEntry(feed, { kind: "sale stopped", height: 1_005 });
  assert.ok(codes({ ...input, feed: JSON.parse(JSON.stringify(feed)) }).includes("sale-stopped"));
});

test("a feed that is not valid or that rewrote what the buyer read before is refused", () => {
  const { input, feed } = setup();
  const broken = JSON.parse(JSON.stringify(feed));
  broken.entries[1].template.F_1 = "1";
  assert.ok(codes({ ...input, feed: broken }).includes("feed"));
  const earlier = { length: 2, head: "00".repeat(32) };
  assert.ok(codes({ ...input, previous: earlier }).includes("rewritten"));
  assert.deepEqual(codes({ ...input, previous: { length: 2, head: feed.entries[1].hash } }), []);
});

test("terms different from the values held elsewhere are refused (§6.2.13 item 3)", () => {
  const { input } = setup();
  assert.ok(codes({ ...input, expected: { K_hot: toHex(program()) } }).includes("terms"));
  assert.ok(codes({ ...input, expected: { R_v: toHex(R_b) } }).includes("terms"));
  assert.ok(codes({ ...input, expected: { N: 145 } }).includes("terms"));
  assert.ok(codes({ ...input, expected: { collection_root: "00".repeat(32) } }).includes("terms"));
});

test("a template that does not echo the request, or pays another receive script, is refused", () => {
  const { input } = setup();
  assert.ok(codes({ ...input, requested: { ...input.requested, q: 3 } }).includes("request"));
  assert.ok(codes({ ...input, requested: { ...input.requested, returnScript: toHex(R_r) } }).includes("request"));
  assert.ok(codes({ ...input, requested: { ...input.requested, receiveAddress: encodeP2mrAddress(program(), "regtest") } }).includes("receive"));
  assert.ok(codes({ ...input, requested: { ...input.requested, receiveAddress: encodeP2mrAddress(receiveProgram, "mainnet") } }).includes("receive"));
  assert.ok(codes({ ...input, network: "testnet4" }).includes("network"));
  assert.ok(codes({ ...input, holdingScripts: [toHex(R_r)] }).includes("receive"));
});

test("a template whose receive script is the item script is refused", () => {
  const { feed, input } = setup();
  const copy = JSON.parse(JSON.stringify(feed));
  copy.entries[2].template.R_r = toHex(itemScript(terms.K_hot, terms.K_cold).script);
  copy.entries[2].hash = entryHash(copy.entries[2]);
  assert.equal(checkCommittedPurchase({ ...input, feed: copy }).ok, false);
});

test("an expired template is refused; without a tip the check is reported as not run", () => {
  const { input } = setup();
  assert.ok(codes({ ...input, tip: 1_030 }).includes("expired"));
  assert.deepEqual(codes({ ...input, tip: 1_029 }), []);
  const report = checkCommittedPurchase({ ...input, tip: undefined });
  assert.equal(report.ok, false);
  assert.deepEqual(report.notChecked.map((entry) => entry.check), ["tip"]);
  assert.equal(checkCommittedPurchase({ ...input, tip: undefined, verifiedElsewhere: ["tip"] }).ok, true);
  assert.equal(checkCommittedPurchase({ ...input, tip: undefined, verifiedElsewhere: ["indexer"] }).ok, false, "only the named check is accepted");
});

test("the commitment must carry the two outputs exactly, and spend no inscribed bit", () => {
  const { input, commitment } = setup();
  const swap: Tx = { ...commitment, outputs: [commitment.outputs[1], commitment.outputs[0], commitment.outputs[2]] };
  assert.ok(codes({ ...input, commitment: swap }).includes("outputs"));
  const less: Tx = { ...commitment, outputs: [{ ...commitment.outputs[0], value: commitment.outputs[0].value - 1n }, commitment.outputs[1]] };
  assert.ok(codes({ ...input, commitment: less }).includes("outputs"));
  assert.ok(codes({ ...input, commitment: { ...commitment, version: 3 } }).includes("version"));
  assert.ok(codes({ ...input, heldAt: () => [0n] }).includes("inscribed-input"));
  const unknown = checkCommittedPurchase({ ...input, heldAt: () => undefined });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.notChecked.some((entry) => entry.check === "indexer" && entry.message.includes("does not know")));
  const twice: Tx = { ...commitment, outputs: [...commitment.outputs, commitment.outputs[0]] };
  assert.ok(codes({ ...input, commitment: twice }).includes("commitment"));
});

test("checkPayments finds a delivery that pays anything else", () => {
  const built = buildCommitted(terms, template(2));
  assert.deepEqual(checkPayments(built), []);
  const tampered = { ...built, D: { ...built.D, 1: { ...built.D[1], outputs: built.D[1].outputs.map((output, i) => (i === 1 ? { ...output, value: output.value + 1n } : output)) } } };
  assert.ok(checkPayments(tampered).some((problem) => problem.code === "delivery"));
  const refund = { ...built, F_later: { ...built.F_later, outputs: [{ value: 1n, script: R_r }] } };
  assert.ok(checkPayments(refund).some((problem) => problem.code === "refund"));
});

test("values not held from elsewhere are reported as not checked, by name (M-1)", () => {
  const { input } = setup();
  const { K_hot: _k, R_v: _r, N: _n, collection_root: _c, ...rest } = input.expected!;
  const report = checkCommittedPurchase({ ...input, expected: rest });
  assert.equal(report.ok, false);
  assert.deepEqual(report.notChecked.map((entry) => entry.check).sort(), ["expected-K_hot", "expected-N", "expected-R_v", "expected-collection_root"]);
  assert.equal(checkCommittedPurchase({ ...input, expected: undefined }).ok, false);
  const named = checkCommittedPurchase({ ...input, expected: rest, verifiedElsewhere: ["expected-K_hot", "expected-R_v", "expected-N", "expected-collection_root"] });
  assert.equal(named.ok, true);
});

test("change outputs follow §4.4 item 4: P2MR and not dust, OP_RETURN or PayToAnchor (L-4)", () => {
  const { input, commitment } = setup();
  const withOutput = (value: bigint, script: Uint8Array): Tx => ({ ...commitment, outputs: [...commitment.outputs, { value, script }] });
  assert.ok(codes({ ...input, commitment: withOutput(2_854n, p2mr(new Uint8Array(32).fill(0x61))) }).includes("dust"));
  assert.deepEqual(codes({ ...input, commitment: withOutput(2_855n, p2mr(new Uint8Array(32).fill(0x61))) }), []);
  assert.ok(codes({ ...input, commitment: withOutput(5_000n, Uint8Array.of(0x00, 0x14, ...new Uint8Array(20))) }).includes("output-script"));
  assert.deepEqual(codes({ ...input, commitment: withOutput(0n, Uint8Array.of(0x51, 0x02, 0x4e, 0x73)) }), []);
  assert.deepEqual(changeOutputProblems({ value: 0n, script: Uint8Array.of(0x6a, 0x01, 0x00) }, 2), []);
});
