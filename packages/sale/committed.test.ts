// SPDX-License-Identifier: Apache-2.0
// The committed-purchase builders against the regtest record of PINS-6 §6.2 (docs/specs/vectors/regtest/committed-purchase.json):
// every leaf, root, template hash, delivery, refund, migration and sweep they build must be the bytes the node accepted,
// and every signature in the record must verify over the message they compute.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fifoLanding as indexerFifo } from "./checks.ts";
import { init, verify } from "@qbit-oss/pqc";
import {
  COLD_SIGHASH,
  CommittedError,
  DUST_BITS,
  MAX_TX_BYTES,
  SEQUENCE,
  TIERS,
  assembleDelivery,
  buildCommitted,
  checkCommitment,
  checkDeliveryFifo,
  checkTemplate,
  checkTerms,
  checkTransfer,
  coldMessage,
  ctvHash,
  deliverySize,
  deliverySpent,
  deliveryTierOf,
  deliveryTx,
  feeF1,
  fifoLanding,
  fromHex,
  hotMessages,
  isCommitmentOf,
  itemScript,
  largestQ,
  migrationMessages,
  minimumF1,
  minimumRefundFee,
  parseTx,
  refundKindOf,
  refundSecret,
  refundSizes,
  refundTx,
  scriptNum,
  serializeTx,
  signatureMessage,
  sweepMessages,
  toHex,
  transferTx,
  txHex,
  txidOf,
  type Coin,
  type ItemTransfer,
  type OutputFacts,
  type SaleTerms,
  type Template,
  type Tier,
  type Tx,
} from "./committed.ts";

const record = JSON.parse(readFileSync(new URL("../../docs/specs/vectors/regtest/committed-purchase.json", import.meta.url), "utf8"));
await init();

const terms: SaleTerms = {
  price_bits: BigInt(record.terms.price_bits),
  v_U: BigInt(record.terms.v_U),
  R_v: fromHex(record.scripts.R_v),
  K_hot: fromHex(record.item_script.K_hot),
  K_cold: fromHex(record.item_script.K_cold),
  PAD: BigInt(record.terms.PAD),
  q_max: 21,
  cap: 21,
  d: record.terms.d,
  N: record.terms.N,
  M: record.terms.M,
  B: record.terms.B,
  E: record.terms.E,
};
const R_b = fromHex(record.scripts.R_b);
const R_r = fromHex(record.scripts.R_r);

function templateOf(entry: { template_id: string; q: number; F_1: number; f_P: number; f_F: number; H_r: string }): Template {
  return { template_id: fromHex(entry.template_id), q: entry.q, R_r, R_b, h_issue: 0, F_1: BigInt(entry.F_1), f_P: BigInt(entry.f_P), f_F: BigInt(entry.f_F), H_r: fromHex(entry.H_r) };
}
const unsigned = (tx: Tx): Tx => ({ ...tx, inputs: tx.inputs.map((input) => ({ ...input, witness: [], scriptSig: undefined })) });

test("transactions parse and serialize to the same bytes, and the txid is the double SHA-256 without witnesses", () => {
  for (const hex of [record.tv6_5.commitment_hex, record.tv6_5.deliveries["1"].hex, record.tv6_9.sweep_hex, ...record.tv6_4.migration_hex]) {
    const tx = parseTx(hex);
    assert.equal(txHex(tx), hex);
    const legacy = serializeTx(tx, false);
    assert.equal(txidOf(tx), Buffer.from(createHash("sha256").update(createHash("sha256").update(legacy).digest()).digest()).reverse().toString("hex"));
  }
  assert.throws(() => parseTx(record.tv6_5.commitment_hex + "00"), /after the end/);
  assert.throws(() => parseTx(record.tv6_5.commitment_hex.slice(0, 100)), /truncated/);
});

test("the item script, its leaves and control blocks are the record's (§6.2.4)", () => {
  const item = itemScript(terms.K_hot, terms.K_cold);
  assert.equal(toHex(item.L_sale), record.item_script.leaf_2of2);
  assert.equal(item.L_sale.length, 70);
  assert.equal(toHex(item.L_sweep), record.item_script.leaf_sweep);
  assert.equal(toHex(item.root), record.item_script.root);
  assert.equal(toHex(item.script), record.item_script.script);
  assert.equal(toHex(item.cbSale), record.item_script.cb_2of2);
  assert.equal(toHex(item.cbSweep), record.item_script.cb_sweep);
  assert.throws(() => itemScript(terms.K_hot, terms.K_hot), /different keys/);
});

test("num(N) is the minimal push of §6.2.3", () => {
  assert.equal(toHex(scriptNum(1)), "51");
  assert.equal(toHex(scriptNum(16)), "60");
  assert.equal(toHex(scriptNum(17)), "0111");
  assert.equal(toHex(scriptNum(127)), "017f");
  assert.equal(toHex(scriptNum(128)), "028000");
  assert.equal(toHex(scriptNum(144)), "029000");
  assert.equal(toHex(scriptNum(32_767)), "02ff7f");
  assert.equal(toHex(scriptNum(32_768)), "03008000");
  assert.equal(toHex(scriptNum(65_535)), "03ffff00");
  assert.throws(() => scriptNum(0));
  assert.throws(() => scriptNum(65_536));
});

test("sizes and fees are the measured ones of §6.2.7 (TV6-5, TV6-6)", () => {
  assert.equal(deliverySize(terms, 1, 1), 15_484);
  assert.equal(deliverySize(terms, 1, 2), 15_484);
  assert.equal(deliverySize(terms, 1, 4), 15_441);
  assert.equal(deliverySize(terms, 2, 1), 23_084);
  assert.equal(deliverySize(terms, 2, 4), 23_041);
  assert.equal(deliverySize(terms, 3, 1) - deliverySize(terms, 2, 1), 7_600);
  assert.equal(minimumF1(terms, 1), 3_871n);
  assert.equal(minimumF1(terms, 2), 5_771n);
  assert.deepEqual(refundSizes(144), { now: 298, later: 171 });
  assert.equal(minimumRefundFee(terms, 1, 3_871n), 299n);
  assert.equal(minimumRefundFee(terms, 2, 5_771n), 299n);
  assert.equal(feeF1(terms, 1, null), 3_871n);
  assert.equal(feeF1(terms, 1, 100n), 3_871n, "an estimate under the relay minimum is raised to it");
  assert.equal(feeF1(terms, 1, 1_000n), 15_484n);
  // q_max = 21 fits: a 21-item delivery is far under 400,000 bytes.
  assert.ok(deliverySize(terms, 21, 1) < MAX_TX_BYTES);
  assert.equal(deliverySize(terms, 21, 1), 15_484 + 20 * 7_600);
  assert.ok(largestQ(terms) >= 21 && deliverySize(terms, largestQ(terms) + 1, 1) > MAX_TX_BYTES);
});

for (const [name, entry] of [
  ["TV6-5", record.tv6_5],
  ["TV6-6", record.tv6_6],
] as const) {
  test(`${name}: the template rebuilds the record's trees, commitment outputs and every tier of the delivery`, () => {
    const built = buildCommitted(terms, templateOf(entry.template));
    assert.deepEqual(built.Cp.leaves.map(toHex), entry.template.Cp.leaves);
    assert.deepEqual(built.Cp.controlBlocks.map(toHex), entry.template.Cp.control_blocks);
    assert.equal(toHex(built.Cp.root), entry.template.Cp.root);
    assert.deepEqual(built.Cf.leaves.map(toHex), entry.template.Cf.leaves);
    assert.deepEqual(built.Cf.controlBlocks.map(toHex), entry.template.Cf.control_blocks);
    assert.equal(toHex(built.Cf.root), entry.template.Cf.root);
    assert.equal(built.sizes.S_1, entry.template.tier1_size);
    assert.equal(built.sizes.S_4, entry.template.tier4_size);
    for (const leaf of built.Cp.leaves.slice(0, 4)) assert.equal(leaf.length, 69);
    assert.equal(built.Cp.leaves[4].length, 36 + 3);
    const commitment = parseTx(entry.commitment_hex);
    assert.ok(isCommitmentOf(built, commitment));
    assert.deepEqual(checkCommitment(built, commitment), []);
    const commitmentTxid = txidOf(commitment);
    const items: Coin[] = entry.items.map((n: number) => itemCoin(n));
    for (const tier of TIERS) {
      const signed = parseTx(entry.deliveries[String(tier)].hex);
      assert.equal(deliveryTierOf(built, signed), tier);
      const ours = deliveryTx(built, commitmentTxid, items, tier);
      assert.equal(txHex(ours), txHex(unsigned(signed)), `tier ${tier} unsigned bytes`);
      assert.equal(serializeTx(signed).length, tier === 4 ? built.sizes.S_4 : built.sizes.S_1);
      assert.deepEqual(checkDeliveryFifo(built, tier), []);
      const messages = hotMessages(built, ours, tier);
      assert.equal(toHex(messages[0]), entry.deliveries[String(tier)].sigma_message);
      assert.equal(toHex(messages[messages.length - 1]), entry.deliveries[String(tier)].sigma_f_message);
      // Every hot signature in the record verifies over our message; every cold one over the cold message.
      for (let j = 0; j < messages.length; j += 1) {
        const hot = j === 0 || j === messages.length - 1 ? signed.inputs[j].witness[0] : signed.inputs[j].witness[1];
        assert.ok(verify(terms.K_hot, messages[j], hot), `hot signature of input ${j}, tier ${tier}`);
      }
      for (let i = 0; i < items.length; i += 1) {
        const cold = signed.inputs[1 + i].witness[0];
        assert.equal(cold[cold.length - 1], COLD_SIGHASH);
        assert.ok(verify(terms.K_cold, coldMessage(terms, items[i]), cold.subarray(0, cold.length - 1)));
      }
      // Reassembling the delivery from its signatures gives the record's bytes.
      const hot = signed.inputs.map((input, j) => (j === 0 || j === signed.inputs.length - 1 ? input.witness[0] : input.witness[1]));
      const cold = signed.inputs.slice(1, -1).map((input) => input.witness[0]);
      assert.equal(txHex(assembleDelivery(built, ours, tier, { hot, cold })), entry.deliveries[String(tier)].hex);
    }
  });
}

/** The items of the record: the migration outputs, item n at output n % 4 of migration n / 4. */
function itemCoin(n: number): Coin {
  const migration = parseTx(record.tv6_4.migration_hex[Math.floor(n / 4)]);
  return { txid: txidOf(migration), vout: n % 4, value: terms.v_U, script: itemScript(terms.K_hot, terms.K_cold).script };
}

test("TV6-7: the refunds now, with s_r, are the record's bytes, and nothing else opens them", () => {
  const entry = record.tv6_7;
  const built = buildCommitted(terms, templateOf(entry.template));
  const commitmentTxid = txidOf(parseTx(entry.commitment_hex));
  const s_r = fromHex(entry.s_r);
  for (const kind of ["P_now", "F_now"] as const) {
    const tx = refundTx(built, commitmentTxid, kind, s_r);
    assert.equal(txHex(tx), entry.refunds[kind]);
    assert.equal(serializeTx(tx).length, 298);
    assert.equal(refundKindOf(built, tx), kind);
  }
  assert.throws(() => refundTx(built, commitmentTxid, "P_now", randomBytes(32)), /s_r/);
  assert.throws(() => refundTx(built, commitmentTxid, "F_now"), /s_r/);
});

test("TV6-8: the refunds later are rebuilt from the public template alone", () => {
  const entry = record.tv6_8;
  const built = buildCommitted(terms, templateOf(entry.template));
  const commitmentTxid = txidOf(parseTx(entry.commitment_hex));
  for (const kind of ["P_later", "F_later"] as const) {
    const tx = refundTx(built, commitmentTxid, kind);
    assert.equal(txHex(tx), entry.refunds[kind]);
    assert.equal(serializeTx(tx).length, 171);
    assert.equal(tx.inputs[0].sequence, 144);
    assert.equal(refundKindOf(built, tx), kind);
  }
});

test("TV6-7 next and TV6-10: the deliveries of later templates rebuild too", () => {
  for (const entry of [record.tv6_7.next, record.tv6_10]) {
    const built = buildCommitted(terms, templateOf(entry.template));
    const signed = parseTx(entry.delivery_hex);
    const ours = deliveryTx(built, txidOf(parseTx(entry.commitment_hex)), entry.items.map((n: number) => itemCoin(n)), 1);
    assert.equal(txHex(ours), txHex(unsigned(signed)));
  }
});

test("TV6-4: each migration is item i at input i to S_item at output i, signed by K_sale over the whole transaction", () => {
  const saleLeaf = fromHex(record.scripts.K_sale_leaf);
  const saleKey = saleLeaf.subarray(1, 33);
  const funding = parseTx(record.tv6_4.funding_hex);
  const fanout = parseTx(record.tv6_4.fanout_hex);
  for (const [g, hex] of record.tv6_4.migration_hex.entries()) {
    const signed = parseTx(hex);
    const items: Coin[] = signed.inputs.slice(0, -1).map((input) => ({ txid: input.txid, vout: input.vout, value: terms.v_U, script: funding.outputs[input.vout].script }));
    const fundIn = signed.inputs[signed.inputs.length - 1];
    assert.equal(fundIn.txid, txidOf(fanout));
    assert.equal(fundIn.vout, g);
    const fundCoin: Coin = { txid: fundIn.txid, vout: fundIn.vout, ...fanout.outputs[fundIn.vout] };
    const transfer = { items, funding: fundCoin, itemOutputScript: itemScript(terms.K_hot, terms.K_cold).script, changeScript: signed.outputs[signed.outputs.length - 1].script, fee: fundCoin.value - signed.outputs[signed.outputs.length - 1].value, v_U: terms.v_U };
    const ours = transferTx(transfer);
    assert.equal(txHex(ours), txHex(unsigned(signed)));
    const spent = [...items.map((item) => ({ value: item.value, script: item.script })), { value: fundCoin.value, script: fundCoin.script }];
    const messages = migrationMessages(ours, spent, saleKey, items.length);
    for (let i = 0; i < items.length; i += 1) {
      assert.equal(signed.inputs[i].witness[0].length, 3_680, "K_sale signs SIGHASH_DEFAULT, never 0x83");
      assert.ok(verify(saleKey, messages[i], signed.inputs[i].witness[0]));
    }
  }
});

test("TV6-9: the sweep moves item i at input i to the unsold script at output i, signed by K_cold through L_sweep", () => {
  const signed = parseTx(record.tv6_9.sweep_hex);
  const item = itemScript(terms.K_hot, terms.K_cold);
  const fundTx = parseTx(record.tv6_9.funding_hex);
  const n = signed.inputs.length - 1;
  const items: Coin[] = signed.inputs.slice(0, n).map((input) => ({ txid: input.txid, vout: input.vout, value: terms.v_U, script: item.script }));
  const fundIn = signed.inputs[n];
  const fundCoin: Coin = { txid: fundIn.txid, vout: fundIn.vout, ...fundTx.outputs[fundIn.vout] };
  const transfer = { items, funding: fundCoin, itemOutputScript: fromHex(record.scripts.unsold), changeScript: signed.outputs[n].script, fee: fundCoin.value - signed.outputs[n].value, v_U: terms.v_U };
  const ours = transferTx(transfer);
  assert.equal(txHex(ours), txHex(unsigned(signed)));
  const spent = [...items.map((coin) => ({ value: coin.value, script: coin.script })), { value: fundCoin.value, script: fundCoin.script }];
  const messages = sweepMessages(ours, spent, item, n);
  for (let i = 0; i < n; i += 1) {
    assert.equal(signed.inputs[i].witness[0].length, 3_680, "the sweep is SIGHASH_DEFAULT, never 0x83");
    assert.ok(verify(terms.K_cold, messages[i], signed.inputs[i].witness[0]));
    assert.equal(toHex(signed.inputs[i].witness[1]), toHex(item.L_sweep));
  }
});

test("checkTerms enforces §6.2.2", () => {
  assert.deepEqual(checkTerms(terms), []);
  const bad = (change: Partial<SaleTerms>, code: string): void => {
    assert.ok(checkTerms({ ...terms, ...change }).some((problem) => problem.code === code), code);
  };
  bad({ PAD: 2_854n }, "PAD");
  bad({ v_U: 100n }, "v_U");
  bad({ N: 0 }, "N");
  bad({ N: 65_536 }, "N");
  bad({ N: 20, d: 2, B: 3, M: 12 }, "deadline");
  bad({ q_max: 0 }, "q_max");
  bad({ q_max: 60 }, "q_max");
  bad({ cap: 0 }, "cap");
  bad({ R_v: new Uint8Array(22) }, "R_v");
  bad({ K_cold: terms.K_hot }, "keys");
  assert.deepEqual(checkTerms({ ...terms, N: 21, d: 2, B: 3, M: 12 }), [], "d + 2B + M = 20 < 21");
});

test("checkTemplate refuses fees under the minimums, a wrong q and scripts that are not P2MR", () => {
  const base = templateOf(record.tv6_5.template);
  assert.deepEqual(checkTemplate(terms, base), []);
  const codes = (change: Partial<Template>): string[] => checkTemplate(terms, { ...base, ...change }).map((problem) => problem.code);
  assert.ok(codes({ F_1: 3_870n }).includes("F_1"));
  assert.ok(codes({ f_P: 298n }).includes("f_P"));
  assert.ok(codes({ f_F: 298n }).includes("f_F"));
  assert.ok(codes({ q: 0 }).includes("q"));
  assert.ok(codes({ q: 22 }).includes("q"));
  assert.ok(codes({ R_r: new Uint8Array(22) }).includes("R_r"));
  assert.ok(codes({ R_b: new Uint8Array(34) }).includes("R_b"));
  assert.ok(codes({ R_r: itemScript(terms.K_hot, terms.K_cold).script }).includes("item-script"));
  assert.ok(codes({ R_r: terms.R_v }).includes("R_r"));
  assert.ok(codes({ f_F: 4n * 3_871n - 2_854n }).includes("refund-output"));
  assert.throws(() => buildCommitted(terms, { ...base, F_1: 1n }), CommittedError);
});

test("the delivery puts every item at offset 0 of its receive output for every q up to q_max and every tier", () => {
  for (let q = 1; q <= 21; q += 1) {
    const template: Template = { ...templateOf(record.tv6_5.template), q, F_1: minimumF1(terms, q) };
    template.f_P = minimumRefundFee(terms, q, template.F_1);
    template.f_F = template.f_P;
    const built = buildCommitted(terms, template);
    for (const tier of TIERS) {
      assert.deepEqual(checkDeliveryFifo(built, tier), []);
      const fee = deliverySpent(built).reduce((sum, output) => sum + output.value, 0n) - built.D[tier].outputs.reduce((sum, output) => sum + output.value, 0n);
      assert.equal(fee, BigInt(tier) * template.F_1, "the fee of tier t is t·F_1");
      if (tier !== 4) assert.ok(built.D[tier].outputs[2 * q + 1].value >= DUST_BITS);
    }
    assert.ok(built.V_p - template.f_P >= DUST_BITS && built.V_f - template.f_F >= DUST_BITS);
  }
});

test("a delivery refuses the wrong number of items, a repeated item and malformed signatures", () => {
  const built = buildCommitted(terms, templateOf(record.tv6_6.template));
  const a = itemCoin(1);
  assert.throws(() => deliveryTx(built, "11".repeat(32), [a], 1), /takes 2 items/);
  assert.throws(() => deliveryTx(built, "11".repeat(32), [a, a], 1), /twice/);
  const tx = deliveryTx(built, "11".repeat(32), [a, itemCoin(2)], 1);
  const hot = Array.from({ length: 4 }, () => new Uint8Array(3_680));
  const cold = Array.from({ length: 2 }, () => Uint8Array.from([...new Uint8Array(3_680), 0x83]));
  assert.throws(() => assembleDelivery(built, tx, 1, { hot: hot.slice(1), cold }), /4 hot/);
  assert.throws(() => assembleDelivery(built, tx, 1, { hot, cold: cold.map((c) => c.subarray(0, 3_680)) }), /0x83/);
  assert.throws(() => assembleDelivery(built, tx, 1, { hot: hot.map(() => new Uint8Array(3_681)), cold }), /no type byte/);
  const cold81 = cold.map((c) => Uint8Array.from([...c.subarray(0, 3_680), 0x81]));
  assert.throws(() => assembleDelivery(built, tx, 1, { hot, cold: cold81 }), /0x83/);
});

test("the cold message does not depend on the tier, the input index or the other inputs and outputs", () => {
  const built = buildCommitted(terms, templateOf(record.tv6_6.template));
  const a = itemCoin(1);
  const b = itemCoin(2);
  const message = coldMessage(terms, a);
  // Item a at index 1 of D_1 and at index 2 of another delivery with the items swapped: the 0x83 message is the same.
  const one = deliveryTx(built, "11".repeat(32), [a, b], 1);
  const swapped = deliveryTx(built, "22".repeat(32), [b, a], 4);
  const spent = [...built.commitmentOutputs.slice(0, 1), { value: terms.v_U, script: built.item.script }, { value: terms.v_U, script: built.item.script }, built.commitmentOutputs[1]];
  const at = (tx: Tx, index: number): string => toHex(signatureMessageOf(tx, index, spent));
  assert.equal(at(one, 1), toHex(message));
  assert.equal(at(swapped, 2), toHex(message));
  assert.notEqual(toHex(coldMessage(terms, b)), toHex(message));
});

function signatureMessageOf(tx: Tx, index: number, spent: { value: bigint; script: Uint8Array }[]): Uint8Array {
  return signatureMessage(tx, index, spent, itemScript(terms.K_hot, terms.K_cold).L_sale, COLD_SIGHASH);
}

test("refundSecret is HMAC-SHA256(server_secret, 'pins-6/refund' || template_id)", () => {
  for (let i = 0; i < 20; i += 1) {
    const secret = randomBytes(32);
    const id = randomBytes(32);
    const expected = createHmac("sha256", secret).update(Buffer.concat([Buffer.from("pins-6/refund"), id])).digest("hex");
    assert.equal(toHex(refundSecret(secret, id)), expected);
  }
  assert.throws(() => refundSecret(randomBytes(31), randomBytes(32)));
});

test("ctvHash commits to the outputs, the sequences, the input count and the index", () => {
  const built = buildCommitted(terms, templateOf(record.tv6_5.template));
  const base = toHex(ctvHash(built.D[1], 0));
  assert.notEqual(toHex(ctvHash(built.D[1], 2)), base);
  const moreInputs = { ...built.D[1], inputs: [...built.D[1].inputs, built.D[1].inputs[0]] };
  assert.notEqual(toHex(ctvHash(moreInputs, 0)), base);
  const otherSequence = { ...built.D[1], inputs: built.D[1].inputs.map((input, i) => ({ ...input, sequence: i === 0 ? 0 : SEQUENCE })) };
  assert.notEqual(toHex(ctvHash(otherSequence, 0)), base);
  const otherOutpoint = { ...built.D[1], inputs: built.D[1].inputs.map((input) => ({ ...input, txid: "33".repeat(32) })) };
  assert.equal(toHex(ctvHash(otherOutpoint, 0)), base, "outpoints are not committed");
  assert.throws(() => ctvHash({ ...built.D[1], inputs: [{ ...built.D[1].inputs[0], scriptSig: Uint8Array.of(1) }] }, 0), /scriptSig/);
});

test("fifoLanding follows PINS-3: an offset past every output is in the fee", () => {
  assert.deepEqual(fifoLanding([10n, 5n], [12n, 2n], 1, 1n), { output: 0, offset: 11n });
  assert.deepEqual(fifoLanding([10n, 5n], [12n, 2n], 1, 2n), { output: 1, offset: 0n });
  assert.equal(fifoLanding([10n, 5n], [12n, 2n], 1, 4n), null);
});

// ---- preflight of a migration and a sweep
const saleScript = Uint8Array.from([0x52, 0x20, ...randomBytes(32)]);
const plainScript = Uint8Array.from([0x52, 0x20, ...randomBytes(32)]);
const coin = (vout: number, value: bigint, script: Uint8Array): Coin => ({ txid: "ab".repeat(32), vout, value, script });

function transferFixture(count: number) {
  const items = Array.from({ length: count }, (_, i) => coin(i, terms.v_U, saleScript));
  const funding = coin(count, 1_000_000n, plainScript);
  const facts = new Map<string, OutputFacts>();
  for (const item of items) facts.set(`${item.txid}:${item.vout}`, { unspent: true, value: terms.v_U, script: saleScript, offsets: [0n], confirmations: 6 });
  facts.set(`${funding.txid}:${funding.vout}`, { unspent: true, value: funding.value, script: plainScript, offsets: [], confirmations: 6 });
  const transfer: ItemTransfer = { items, funding, itemOutputScript: itemScript(terms.K_hot, terms.K_cold).script, changeScript: plainScript, fee: 50_000n, v_U: terms.v_U };
  const expected = { itemScript: saleScript, itemWitnessBytes: [3_680, 34, 1], fundingWitnessBytes: [3_680, 34, 1] };
  return { transfer, facts, expected, lookup: (outpoint: { txid: string; vout: number }) => facts.get(`${outpoint.txid}:${outpoint.vout}`) };
}

test("the transfer preflight passes 100 items and refuses 105 (size)", () => {
  const ok = transferFixture(100);
  assert.deepEqual(checkTransfer(ok.transfer, ok.expected, ok.lookup), []);
  const big = transferFixture(105);
  assert.ok(checkTransfer(big.transfer, big.expected, big.lookup).some((problem) => problem.code === "size"));
});

test("the transfer preflight refuses every way an inscribed bit could reach the fee or the change", () => {
  const codes = (mutate: (fixture: ReturnType<typeof transferFixture>) => void): string[] => {
    const fixture = transferFixture(4);
    mutate(fixture);
    return checkTransfer(fixture.transfer, fixture.expected, fixture.lookup).map((problem) => problem.code);
  };
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:4`, { unspent: true, value: 1_000_000n, script: plainScript, offsets: [77n], confirmations: 6 })).includes("funding-inscribed"));
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:4`, { unspent: true, value: 1_000_000n, script: plainScript, offsets: undefined, confirmations: 6 })).includes("indexer"));
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:1`, { unspent: true, value: terms.v_U, script: saleScript, offsets: [5n], confirmations: 6 })).includes("item-offset"));
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:1`, { unspent: true, value: terms.v_U, script: saleScript, offsets: [0n, 9n], confirmations: 6 })).includes("item-offset"));
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:1`, { unspent: true, value: terms.v_U, script: saleScript, offsets: [], confirmations: 6 })).includes("item-offset"));
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:2`, { unspent: true, value: terms.v_U + 1n, script: saleScript, offsets: [0n], confirmations: 6 })).includes("value"));
  assert.ok(codes((f) => f.facts.set(`${"ab".repeat(32)}:2`, { unspent: false, value: terms.v_U, script: saleScript, offsets: [0n], confirmations: 6 })).includes("spent"));
  assert.ok(codes((f) => f.facts.delete(`${"ab".repeat(32)}:3`)).includes("unknown"));
  assert.ok(codes((f) => (f.transfer = { ...f.transfer, fee: 1_000_000n - 2_854n })).includes("change"));
  assert.ok(codes((f) => (f.transfer = { ...f.transfer, changeScript: f.transfer.itemOutputScript })).includes("change-script"));
  assert.ok(codes((f) => (f.transfer = { ...f.transfer, items: [...f.transfer.items, f.transfer.items[0]] })).includes("duplicate"));
  assert.ok(codes((f) => (f.transfer = { ...f.transfer, items: [...f.transfer.items, f.transfer.funding] })).length > 0);
});

test("every tier is distinct and only the template's outputs are recognized", () => {
  const built = buildCommitted(terms, templateOf(record.tv6_5.template));
  const tiers = new Set(TIERS.map((tier) => toHex(ctvHash(built.D[tier as Tier], 0))));
  assert.equal(tiers.size, 3);
  const other = buildCommitted(terms, { ...templateOf(record.tv6_5.template), template_id: randomBytes(32), H_r: randomBytes(32) });
  assert.notEqual(toHex(other.Cp.root), toHex(built.Cp.root), "H_r is in the refund-now leaf");
  assert.equal(deliveryTierOf(built, parseTx(record.tv6_6.deliveries["1"].hex)), null);
  assert.equal(isCommitmentOf(built, parseTx(record.tv6_6.commitment_hex)), false);
});

test("the preflight refuses an unknown or unconfirmed funding coin and a bad item output script (L-1, L-2)", () => {
  const codes = (mutate: (fixture: ReturnType<typeof transferFixture>) => void): string[] => {
    const fixture = transferFixture(2);
    mutate(fixture);
    return checkTransfer(fixture.transfer, fixture.expected, fixture.lookup).map((problem) => problem.code);
  };
  const fundingKey = `${"ab".repeat(32)}:2`;
  assert.ok(codes((f) => f.facts.set(fundingKey, { unspent: true, value: 1_000_000n, script: undefined, offsets: [], confirmations: 6 })).includes("unknown"));
  assert.ok(codes((f) => f.facts.set(fundingKey, { unspent: true, value: 1_000_000n, script: plainScript, offsets: [], confirmations: 0 })).includes("funding-unconfirmed"));
  assert.ok(codes((f) => f.facts.set(fundingKey, { unspent: true, value: 1_000_000n, script: plainScript, offsets: [], confirmations: undefined })).includes("unknown"));
  assert.ok(codes((f) => f.facts.set(fundingKey, { unspent: true, value: 1_000_000n, script: Uint8Array.from([0x52, 0x20, ...randomBytes(32)]), offsets: [], confirmations: 6 })).includes("funding-script"));
  assert.ok(codes((f) => (f.transfer = { ...f.transfer, itemOutputScript: Uint8Array.of(0x00, 0x14, ...new Uint8Array(20)) })).includes("item-output-script"));
  assert.ok(codes((f) => (f.transfer = { ...f.transfer, itemOutputScript: saleScript })).includes("item-output-script"));
});

test("fifoLanding agrees with the indexer-tested FIFO of checks.ts (L-5)", () => {
  let seed = 7;
  const rand = (n: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };
  for (let round = 0; round < 400; round += 1) {
    const inputs = Array.from({ length: 1 + rand(5) }, () => BigInt(1 + rand(5_000)));
    const outputs = Array.from({ length: 1 + rand(5) }, () => BigInt(1 + rand(5_000)));
    const index = rand(inputs.length);
    const offset = BigInt(rand(Number(inputs[index])));
    const ours = fifoLanding(inputs, outputs, index, offset);
    const position = inputs.slice(0, index).reduce((sum, value) => sum + value, 0n) + offset;
    const theirs = indexerFifo(inputs, outputs.map((value) => ({ value, scriptPubKey: Uint8Array.from([0x52, 0x20, ...new Uint8Array(32)]) })), position);
    if (theirs.kind === "output") assert.deepEqual(ours, { output: theirs.output, offset: theirs.offset });
    else assert.equal(ours, null, `round ${round}: ${theirs.kind}`);
  }
});
