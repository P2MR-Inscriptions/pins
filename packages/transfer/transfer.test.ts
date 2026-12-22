// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { verify } from "@qbit-oss/pqc";
import type { Problem } from "./types.ts";
import { addressToScriptPubKey, createP2mrPsbt, finalizeP2mrPsbt, serializePsbt } from "@qbit-oss/protocol";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MAX_FEE, DEFAULT_MAX_FEE_RATE_MILLI, EMPTY_LEDGER_VIEW, SEQUENCE, TRANSFER_MAX_ITEMS, blocking, buildTransferPsbt, capFromText, checkHolderPass,
  feeFor, finishSingleAccountTransfer, finishTransfer, indexedInputs, isSingleAccountRequest, itemCap, maxFeeRateQbtPerKvb, parseOutpoint, planTransfer, preflight,
  readPsbt, recordKindOf, resolveCaps, transferWeight, txidBytes, verifySingleAccountPsbt, verifyTransferPsbt, weight, checkSignedTransaction, printout,
} from "./index.ts";
import { FUNDING_OUT, ITEM, facts, fundingPair, holder, holderKey, holderPair, otherPair, policy, recipientA, recipientB, request, signInputs, funding } from "./test/fixture.ts";

const C_ID = `${"c".repeat(64)}i0`;
const C_OP = `${"c".repeat(64)}:0`;
const codes = (problems: Problem[]) => blocking(problems).map((p) => p.code);

test("weights and the derived item cap", () => {
  assert.equal(transferWeight(1), 7_622);
  assert.equal(transferWeight(4), 19_037);
  assert.equal(transferWeight(10), 41_867);
  assert.equal(weight(1, 1), 3_817);
  assert.equal(TRANSFER_MAX_ITEMS, 104);
  assert.equal(itemCap(resolveCaps(), 250_000n, 1000n), 63);
  assert.equal(itemCap(resolveCaps(), 250_000n, 5000n), 11);
  assert.equal(itemCap(resolveCaps({ maxFee: "disabled" }), 1_000_000n, 1000n), 104);
});

test("fee caps: defaults, explicit opt-out only, maxfeerate follows", () => {
  assert.deepEqual(resolveCaps(), { maxFee: DEFAULT_MAX_FEE, maxFeeRateMilli: DEFAULT_MAX_FEE_RATE_MILLI });
  assert.equal(DEFAULT_MAX_FEE, 250_000n);
  assert.equal(DEFAULT_MAX_FEE_RATE_MILLI, 5_000n);
  assert.deepEqual(resolveCaps({ maxFee: 400_000n }), { maxFee: 400_000n, maxFeeRateMilli: 5_000n });
  assert.equal(resolveCaps({ maxFeeRateMilli: "disabled" }).maxFeeRateMilli, "disabled");
  assert.throws(() => resolveCaps({ maxFee: 0n }));
  assert.equal(capFromText("", "x"), undefined);
  assert.equal(capFromText("disabled", "x"), "disabled");
  assert.equal(capFromText("300000", "x"), 300_000n);
  assert.throws(() => capFromText("0", "x"));
  assert.throws(() => capFromText("off", "x"));
  assert.equal(maxFeeRateQbtPerKvb(resolveCaps()), 0.00005);
  assert.equal(maxFeeRateQbtPerKvb(resolveCaps({ maxFeeRateMilli: 10_000n })), 0.0001);
  assert.equal(maxFeeRateQbtPerKvb(resolveCaps({ maxFeeRateMilli: "disabled" })), null);
  assert.equal(feeFor(7_622, 1000n), 7_622n);
  assert.equal(feeFor(7_622, 1500n), 11_433n);
});

test("preflight passes on good facts", () => {
  assert.deepEqual(codes(preflight(request(), facts(), policy(), { ledger: EMPTY_LEDGER_VIEW })), []);
});

test("every preflight failure path", () => {
  function run(r: ReturnType<typeof request> = request(), x: ReturnType<typeof facts> = facts(), p: ReturnType<typeof policy> = policy(), ledger: typeof EMPTY_LEDGER_VIEW = EMPTY_LEDGER_VIEW): string[] {
    return codes(preflight(r, x, p, { ledger }));
  }
  assert.ok(run(request(), facts({ nodeChain: "main" })).includes("P1"));
  assert.ok(run(request(), facts({ nodeSyncing: true })).includes("P1"));
  assert.ok(run(request(), facts({ indexerNetwork: "testnet4" })).includes("P1"));
  assert.ok(run(request(), facts({ standards: ["PINS-1"] })).includes("P1"));
  assert.ok(run(request(), { ...facts(), walletNetwork: "testnet4" }).includes("P1"));
  assert.ok(run(request(), facts({ tipProblem: "the indexer is at block 1, behind the node's tip 2" })).includes("P2"));
  assert.ok(run(request(), facts({ oneTip: false })).includes("P2"));
  assert.ok(run(request(), facts({ holderHeld: [] })).includes("P3"));
  assert.ok(run(request(), facts({ holderHeld: null })).includes("P3"));
  assert.ok(run(request(), facts(), policy({ canaries: [{ inscription: C_ID, outpoint: C_OP }] })).includes("P3"));
  assert.ok(run(request(), facts({ collection: { root: "x", supply: 1, authentic: 1 } }), policy({ collection: { root: "y", supply: 1, authentic: 1 } })).includes("P3"));
  // Extra P2MR Inscriptions at the holder only warn.
  const extra = facts({ holderHeld: [...facts().holderHeld!, { inscription: "e".repeat(64) + "i0", outpoint: "e".repeat(64) + ":0" }] });
  assert.deepEqual(run(request(), extra), []);
  assert.ok(run(request(), facts(), policy({ allow: [] })).includes("P4"));
  const record = facts();
  record.inscriptions[ITEM[0].inscription].fields.push({ tag: 5, value: Buffer.from('{"schema":"pins-collection/1"}').toString("hex") });
  assert.ok(run(request(), record).includes("P5"));
  assert.ok(run(request(), facts(), policy({ recordTxids: [ITEM[1].inscription.slice(0, 64)] })).includes("P5"));
  const spent = facts();
  spent.items[ITEM[0].outpoint] = { ...spent.items[ITEM[0].outpoint], mempoolSpent: true };
  assert.ok(run(request(), spent).includes("P6"));
  const young = facts();
  young.items[ITEM[0].outpoint] = { ...young.items[ITEM[0].outpoint], confirmations: 5 };
  assert.ok(run(request(), young).includes("P6"));
  const other = facts();
  other.items[ITEM[0].outpoint] = { ...other.items[ITEM[0].outpoint], scriptHex: funding.scriptHex };
  assert.ok(run(request(), other).includes("P6"));
  const offset = facts();
  offset.itemsIndexed[ITEM[0].outpoint] = { outpoint: ITEM[0].outpoint, known: true, rows: [{ id: ITEM[0].inscription, offset: "5", state: "located" }] };
  assert.ok(run(request(), offset).includes("P7"));
  const two = facts();
  two.itemsIndexed[ITEM[0].outpoint].rows.push({ id: "f".repeat(64) + "i0", offset: "1", state: "located" });
  assert.ok(run(request(), two).includes("P7"));
  const ledger = { ...EMPTY_LEDGER_VIEW, liveItem: (o: string) => (o === ITEM[0].outpoint ? { sendId: "s", state: "signed" } : null) };
  assert.ok(run(request(), facts(), policy(), ledger).includes("P8"));
  const sent = { ...EMPTY_LEDGER_VIEW, sentItem: (o: string) => (o === ITEM[0].outpoint ? "t".repeat(64) : null) };
  assert.ok(run(request(), facts(), policy(), sent).includes("P8"));
  const dup = request();
  dup.items[1] = { ...dup.items[0] };
  assert.ok(run(dup).includes("P9"));
  const badAddress = request();
  badAddress.items[0].recipient = "qbrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080";
  assert.ok(run(badAddress).includes("P10"));
  const upper = request();
  upper.items[0].recipient = recipientA.toUpperCase();
  assert.ok(run(upper).includes("P10"));
  const toHolder = request();
  toHolder.items[0].recipient = holder.address;
  assert.ok(run(toHolder).includes("P11"));
  const toFunding = request();
  toFunding.items[0].recipient = funding.address;
  assert.ok(run(toFunding).includes("P11"));
  const sameRecipient = request();
  sameRecipient.items[1].recipient = recipientA;
  assert.ok(run(sameRecipient).includes("P12"));
  assert.deepEqual(run({ ...sameRecipient, acceptDuplicateRecipients: true }), []);
  assert.ok(run(request(), facts({ funding: { ...facts().funding, value: 5_000n } })).includes("P13"));
  assert.ok(run(request(), facts({ funding: { ...facts().funding, confirmations: 0 } })).includes("P13"));
  assert.ok(run(request(), facts({ funding: { ...facts().funding, scriptHex: holder.scriptHex } })).includes("P13"));
  assert.ok(run(request(), facts({ funding: { ...facts().funding, spent: true } })).includes("P13"));
  assert.ok(run(request(), facts({ fundingIndexed: { outpoint: FUNDING_OUT, known: true, rows: [{ id: "a".repeat(64) + "i0", offset: "0", state: "located" }] } })).includes("P14"));
  assert.ok(run(request(), facts({ fundingIndexed: { outpoint: FUNDING_OUT, known: false, rows: [] } })).includes("P14"));
  assert.deepEqual(run(request(), facts({ fundingAddressTotal: 3 })), []);
  const reserved = { ...EMPTY_LEDGER_VIEW, liveFunding: () => ({ sendId: "s", state: "planned" }) };
  assert.ok(run(request(), facts(), policy(), reserved).includes("P15"));
  assert.ok(run(request({ feeRateMilli: 6000n })).includes("P16"));
  assert.ok(run(request({ feeRateMilli: 500n })).includes("P16"));
  assert.ok(run(request(), facts(), policy({ caps: resolveCaps({ maxFee: 1_000n }) })).includes("P16"));
  // Move: only the cold address, only the listed record.
  const move = request({ kind: "move", items: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, recipient: recipientA }] });
  assert.ok(run(move, facts(), policy({ coldAddress: recipientB })).includes("P11"));
  assert.ok(run(move, facts(), policy({ coldAddress: recipientA })).includes("P5"));
});

test("record kinds come from the schema texts in the fields", () => {
  const schemas = { collection: "pins-collection/1", leafList: "pins-leaflist/1", price: "pins-price/1" };
  const hex = (s: string) => Buffer.from(s).toString("hex");
  assert.equal(recordKindOf({ id: "x", contentType: "", flags: [], fields: [{ tag: 5, value: "a1" + hex("pins-collection/1") }] }, schemas), "genesis");
  assert.equal(recordKindOf({ id: "x", contentType: "", flags: [], fields: [{ tag: 5, value: hex("pins-leaflist/1") }] }, schemas), "leaf-list");
  assert.equal(recordKindOf({ id: "x", contentType: "", flags: [], fields: [{ tag: 5, value: hex("pins-price/1") }] }, schemas), "record");
  assert.equal(recordKindOf({ id: "x", contentType: "image/png", flags: [], fields: [{ tag: 1, value: hex("image/png") }] }, schemas), null);
  // The reference leaf list has no field 5: it is a record because it shares the genesis reveal.
  const g = "7".repeat(64);
  const leafList = { id: `${g}i1`, contentType: "application/octet-stream", flags: [], fields: [{ tag: 1, value: hex("application/octet-stream") }, { tag: 2, value: "01" }] };
  assert.equal(recordKindOf(leafList, schemas), null);
  assert.equal(recordKindOf(leafList, schemas, [g]), "leaf-list");
  assert.equal(recordKindOf({ ...leafList, contentType: "image/png" }, schemas, [g]), "record");
});

test("plan, both passes, finish; tampering is caught", () => {
  const r = request();
  const plan = planTransfer(r, facts(), policy(), EMPTY_LEDGER_VIEW);
  assert.ok(plan.ok, JSON.stringify(plan.problems));
  if (!plan.ok) return;
  assert.equal(plan.built.fee, feeFor(transferWeight(2), 1000n));
  // The printout names every input, every output, the digests, the caps and any override.
  const lines = printout(plan.built.psbt, { ...r, acceptDuplicateRecipients: true }, plan.built.fee, { caps: policy().caps, policyDigest: "a".repeat(64), requestDigest: "b".repeat(64) });
  assert.equal(lines[0], "!!! OVERRIDE: DUPLICATE RECIPIENTS ALLOWED !!!");
  for (const text of [`input 0  ${ITEM[0].outpoint}  item Item 1`, `input 2  ${FUNDING_OUT}  funding`, `output 0  Item 1  ->  ${recipientA}`, "policy digest  " + "a".repeat(64), "caps: fee 250000 bits, rate 5 bits/WU"]) {
    assert.ok(lines.some((l) => l.startsWith(text)), `${text} in ${lines.join(" | ")}`);
  }
  const expect = { request: r, values: plan.values, caps: policy().caps, changeFloor: 2_855n, indexed: "not-checked-here" as const };
  // P18 fails closed without index data.
  assert.ok(verifyTransferPsbt(plan.built.psbt, { ...expect, indexed: {} }).some((p) => p.code === "fifo-no-data"));
  assert.deepEqual(verifyTransferPsbt(plan.built.psbt, expect), []);
  // A different request does not match.
  const swapped = request();
  swapped.items[0].recipient = recipientA === swapped.items[1].recipient ? recipientA : swapped.items[1].recipient;
  swapped.items[1].recipient = recipientA;
  assert.ok(verifyTransferPsbt(plan.built.psbt, { ...expect, request: swapped }).some((p) => p.code === "psbt-mismatch"));
  assert.ok(verifyTransferPsbt(plan.built.psbt, { ...expect, values: { ...plan.values, funding: 260_000n } }).length > 0);
  // FIFO: another P2MR Inscription in an input.
  const indexed = { [ITEM[0].outpoint]: { outpoint: ITEM[0].outpoint, known: true, rows: [{ id: ITEM[0].inscription, offset: "0", state: "located" }, { id: "9".repeat(64) + "i0", offset: "100", state: "located" }] } };
  assert.ok(verifyTransferPsbt(plan.built.psbt, { ...expect, indexed }).some((p) => p.code === "fifo-other"));

  const psbt = readPsbt(plan.built.psbt);
  const pass1 = signInputs(psbt, [0, 1], holderPair, holder);
  assert.deepEqual(checkHolderPass(serializePsbt(pass1), r, plan.built.unsignedTxid, verify), []);
  // Signed by the wrong key.
  const wrong = signInputs(psbt, [0, 1], holderPair, holder, otherPair.secretKey);
  assert.ok(checkHolderPass(serializePsbt(wrong), r, plan.built.unsignedTxid, verify).length > 0);
  // Funding signed in the holder pass.
  const early = signInputs(pass1, [2], fundingPair, funding);
  assert.ok(checkHolderPass(serializePsbt(early), r, plan.built.unsignedTxid, verify).some((p) => p.code === "P19"));
  // Missing the funding signature.
  assert.equal(finishTransfer(serializePsbt(pass1), r, plan.built.unsignedTxid, plan.built.fee, 1000n, verify).ok, false);
  const done = finishTransfer(serializePsbt(early), r, plan.built.unsignedTxid, plan.built.fee, 1000n, verify);
  assert.ok(done.ok, done.ok ? "" : JSON.stringify(done.problems));
  if (!done.ok) return;
  assert.equal(done.txid, plan.built.unsignedTxid);
  assert.ok(done.rawtx.length <= transferWeight(2));
  // Stage B: the raw transaction, and a wallet-finalized PSBT, both pass; the finalized PSBT gives the same bytes.
  const stageB = checkSignedTransaction(done.rawtx, r, plan.values, 1000n, verify);
  assert.ok(stageB.ok, stageB.ok ? "" : JSON.stringify(stageB.problems));
  const finalized = serializePsbt(finalizeP2mrPsbt(early));
  const again = finishTransfer(finalized, r, plan.built.unsignedTxid, plan.built.fee, 1000n, verify);
  assert.ok(again.ok && again.rawtxSha256 === done.rawtxSha256);
  // A changed output after signing: another transaction.
  const changed = Uint8Array.from(done.rawtx);
  const at = changed.length - 4 - 40;
  changed[at] ^= 1;
  const tampered = checkSignedTransaction(changed, r, plan.values, 1000n, verify);
  assert.equal(tampered.ok, false);
  // A swapped signature (input 0's on input 1): the leaf matches, the signature does not.
  const swappedSig = checkSignedTransaction(done.rawtx, { ...r, items: [r.items[1], r.items[0]] }, { ...plan.values, items: [plan.values.items[1], plan.values.items[0]] }, 1000n, verify);
  assert.equal(swappedSig.ok, false);
  // An output changed after pass 1 is a different transaction: pass 2 refuses it.
  const after = readPsbt(serializePsbt(pass1));
  const edited = buildTransferPsbt({ ...r, items: [{ ...r.items[0], recipient: recipientB }, r.items[1]] }, plan.values);
  assert.notEqual(edited.unsignedTxid, plan.built.unsignedTxid);
  assert.deepEqual(codes(checkHolderPass(edited.psbt, r, plan.built.unsignedTxid, verify)), ["P19"]);
  assert.ok(after);
});

test("move: one record to a P2MR cold address that is neither holder nor funding", () => {
  const leaf = `${"7".repeat(64)}i1`;
  const leafOut = `${"7".repeat(64)}:1`;
  const row = { inscription: leaf, outpoint: leafOut, contentType: "application/octet-stream", value: 10_000n, recordKind: "leaf-list" as const };
  const f = facts();
  f.items[leafOut] = { ...f.items[ITEM[0].outpoint], outpoint: leafOut };
  f.itemsIndexed[leafOut] = { outpoint: leafOut, known: true, rows: [{ id: leaf, offset: "0", state: "located" }] };
  f.inscriptions[leaf] = { id: leaf, contentType: "application/octet-stream", fields: [{ tag: 1, value: "6170706c69636174696f6e2f6f637465742d73747265616d" }], flags: [] };
  f.holderHeld = [...(f.holderHeld ?? []), { inscription: leaf, outpoint: leafOut }];
  const pol = policy({ allow: [...policy().allow, row], coldAddress: recipientB, recordTxids: ["7".repeat(64)] });
  const move = request({ kind: "move", requestId: "mv", items: [{ inscription: leaf, outpoint: leafOut, recipient: recipientB }] });
  const moveCodes = (r: typeof move, x: typeof f, p: typeof pol) => codes(preflight(r, x, p, { ledger: EMPTY_LEDGER_VIEW }));
  const plan = planTransfer(move, f, pol, EMPTY_LEDGER_VIEW);
  assert.ok(plan.ok, JSON.stringify(plan.ok ? [] : plan.problems));
  if (!plan.ok) return;
  const signed = signInputs(signInputs(readPsbt(plan.built.psbt), [0], holderPair, holder), [1], fundingPair, funding);
  const done = finishTransfer(serializePsbt(signed), move, plan.built.unsignedTxid, plan.built.fee, 1000n, verify);
  assert.ok(done.ok);
  // Two records in one move, or a cold address that is the holder or the funding address: refused.
  assert.ok(moveCodes({ ...move, items: [...move.items, { inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, recipient: recipientB }] }, f, pol).includes("kind"));
  assert.ok(moveCodes(move, f, { ...pol, coldAddress: holder.address }).includes("kind"));
  assert.ok(moveCodes(move, f, { ...pol, coldAddress: funding.address }).includes("kind"));
});

test("release and cpfp are self-spends of one funding coin", () => {
  const release = request({ kind: "release", items: [], requestId: "rel" });
  const plan = planTransfer(release, facts(), policy(), EMPTY_LEDGER_VIEW);
  assert.ok(plan.ok, JSON.stringify(plan.ok ? [] : plan.problems));
  if (!plan.ok) return;
  assert.equal(plan.built.fee, feeFor(3_817, 1000n));
  const signed = signInputs(readPsbt(plan.built.psbt), [0], fundingPair, funding);
  assert.ok(finishTransfer(serializePsbt(signed), release, plan.built.unsignedTxid, plan.built.fee, 1000n, verify).ok);
  // cpfp spends an unconfirmed change and refuses a confirmed one.
  const cpfp = request({ kind: "cpfp", items: [], requestId: "cp" });
  assert.deepEqual(codes(preflight(cpfp, facts({ funding: { ...facts().funding, confirmations: 0 } }), policy(), { ledger: EMPTY_LEDGER_VIEW })), []);
  assert.ok(codes(preflight(cpfp, facts(), policy(), { ledger: EMPTY_LEDGER_VIEW })).includes("P13"));
  assert.throws(() => buildTransferPsbt(release, { items: [], funding: 5_000n }));
});

test("P14: a cpfp may spend the unindexed change of a send waiting in the mempool, and nothing else unindexed", () => {
  const cpfp = request({ kind: "cpfp", items: [] });
  const unindexed = facts({ fundingIndexed: { outpoint: FUNDING_OUT, known: false, rows: [] } });
  const view = { sentItem: () => null, liveItem: () => null, liveFunding: () => null, pendingChange: (o: string) => (o === FUNDING_OUT ? { sendId: "parent", state: "broadcast" } : null) };
  const p14 = (problems: Problem[]) => problems.filter((p) => p.code === "P14" && /indexer|unconfirmed change/.test(p.message));
  assert.ok(p14(preflight(cpfp, unindexed, policy(), { ledger: null })).some((p) => !p.warning), "no ledger: refused");
  assert.ok(p14(preflight(cpfp, unindexed, policy(), { ledger: view })).some((p) => !p.warning), "ledger only, not checked on the node: refused");
  const checked = { ...unindexed, fundingPendingChange: { indexed: { outpoint: FUNDING_OUT, known: true, rows: [] }, parent: "parent", value: 250_000n } };
  const withParent = p14(preflight(cpfp, checked, policy(), { ledger: view }));
  assert.ok(withParent.length === 1 && withParent[0].warning, JSON.stringify(withParent));
  assert.ok(p14(preflight(request({ items: request().items }), unindexed, policy(), { ledger: view })).some((p) => !p.warning), "a gift: still refused");
  const otherValue = preflight(cpfp, { ...checked, fundingPendingChange: { ...checked.fundingPendingChange, value: 250_001n } }, policy(), { ledger: view });
  assert.ok(otherValue.some((p) => p.code === "P14" && !p.warning && /250000 bits on the node, but 250001/.test(p.message)), "node value differs from the verified bytes: refused");
  const other = { ...view, pendingChange: () => null };
  assert.ok(p14(preflight(cpfp, unindexed, policy(), { ledger: other })).some((p) => !p.warning), "not a pending change: refused");
});

test("single-account mode: happy path (single-item and multi-item, one-pass unfinalized and finalized)", () => {
  const singleFacts = () => facts({
    funding: { ...facts().funding, scriptHex: holder.scriptHex },
    fundingAddressTotal: 3,
  });
  const singlePolicy = () => policy({ allowSameAccountFunding: true });

  // Single-item transfer
  const r1 = request({
    requestId: "single-1",
    holderKey,
    fundingKey: holderKey,
    items: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, recipient: recipientA, label: "Item 1" }],
  });
  assert.equal(isSingleAccountRequest(r1), true);
  const f1 = singleFacts();
  const p1 = singlePolicy();
  const plan1 = planTransfer(r1, f1, p1, EMPTY_LEDGER_VIEW);
  assert.ok(plan1.ok, JSON.stringify(plan1.ok ? [] : plan1.problems));
  if (!plan1.ok) return;
  // fundingAddressTotal > 0 is warning-only, not blocking.
  assert.ok(plan1.problems.some((p) => p.code === "P14" && p.warning));
  assert.ok(printout(plan1.built.psbt, r1, plan1.built.fee, { caps: p1.caps }).some((l) => /SINGLE-ACCOUNT MODE/.test(l)));

  const signed1 = signInputs(readPsbt(plan1.built.psbt), [0, 1], holderPair, holder);
  const signedBytes1 = serializePsbt(signed1);
  assert.deepEqual(checkHolderPass(signedBytes1, r1, plan1.built.unsignedTxid, verify, { singleAccount: true }), []);
  const expect1 = {
    request: r1,
    values: plan1.values,
    caps: p1.caps,
    changeFloor: p1.changeFloor,
    indexed: indexedInputs(r1, f1, EMPTY_LEDGER_VIEW),
    unsignedTxid: plan1.built.unsignedTxid,
  };
  assert.deepEqual(verifySingleAccountPsbt(signedBytes1, expect1, verify), []);
  const done1 = finishSingleAccountTransfer(signedBytes1, expect1, plan1.built.fee, p1.minFeeRateMilli, verify);
  assert.ok(done1.ok, done1.ok ? "" : JSON.stringify(done1.problems));
  if (!done1.ok) return;
  assert.equal(done1.txid, plan1.built.unsignedTxid);
  const stageB1 = checkSignedTransaction(done1.rawtx, r1, plan1.values, p1.minFeeRateMilli, verify);
  assert.ok(stageB1.ok, stageB1.ok ? "" : JSON.stringify(stageB1.problems));

  // Pre-finalized PSBT returned by a wallet also passes single-account verification and produces identical rawtx.
  const preFinalized1 = serializePsbt(finalizeP2mrPsbt(signed1));
  assert.deepEqual(verifySingleAccountPsbt(preFinalized1, expect1, verify), []);
  const donePre1 = finishSingleAccountTransfer(preFinalized1, expect1, plan1.built.fee, p1.minFeeRateMilli, verify);
  assert.ok(donePre1.ok && donePre1.rawtxSha256 === done1.rawtxSha256);

  // Multi-item transfer (2 items + 1 separate ordinary funding UTXO)
  const r2 = request({ requestId: "single-2", holderKey, fundingKey: holderKey });
  const f2 = singleFacts();
  const p2 = singlePolicy();
  const plan2 = planTransfer(r2, f2, p2, EMPTY_LEDGER_VIEW);
  assert.ok(plan2.ok, JSON.stringify(plan2.ok ? [] : plan2.problems));
  if (!plan2.ok) return;
  const signed2 = signInputs(readPsbt(plan2.built.psbt), [0, 1, 2], holderPair, holder);
  const signedBytes2 = serializePsbt(signed2);
  const expect2 = {
    request: r2,
    values: plan2.values,
    caps: p2.caps,
    changeFloor: p2.changeFloor,
    indexed: indexedInputs(r2, f2, EMPTY_LEDGER_VIEW),
    unsignedTxid: plan2.built.unsignedTxid,
  };
  assert.deepEqual(verifySingleAccountPsbt(signedBytes2, expect2, verify), []);
  const done2 = finishSingleAccountTransfer(signedBytes2, expect2, plan2.built.fee, p2.minFeeRateMilli, verify);
  assert.ok(done2.ok, done2.ok ? "" : JSON.stringify(done2.problems));
  if (!done2.ok) return;
  assert.equal(done2.txid, plan2.built.unsignedTxid);
  assert.ok(checkSignedTransaction(done2.rawtx, r2, plan2.values, p2.minFeeRateMilli, verify).ok);
});

test("single-account mode: fail-closed refusals and default two-account isolation", () => {
  const singleReq = (over: Partial<ReturnType<typeof request>> = {}) =>
    request({ requestId: "single-refuse", holderKey, fundingKey: holderKey, ...over });
  const singleFacts = (over: Partial<ReturnType<typeof facts>> = {}) =>
    facts({ funding: { ...facts().funding, scriptHex: holder.scriptHex }, fundingAddressTotal: 3, ...over });
  const singlePol = (over: Partial<ReturnType<typeof policy>> = {}) =>
    policy({ allowSameAccountFunding: true, ...over });

  // 1. Default 2-account mode STILL rejects holderKey === fundingKey when allowSameAccountFunding is omitted or false.
  assert.ok(codes(preflight(singleReq(), singleFacts(), policy(), { ledger: EMPTY_LEDGER_VIEW })).includes("P13"));
  assert.ok(codes(preflight(singleReq(), singleFacts(), policy({ allowSameAccountFunding: false }), { ledger: EMPTY_LEDGER_VIEW })).includes("P13"));
  // And 2-account mode still rejects a funding input signed during pass 1 (P19 intact).
  const twoAcct = request();
  const twoPlan = planTransfer(twoAcct, facts(), policy(), EMPTY_LEDGER_VIEW);
  assert.ok(twoPlan.ok);
  if (!twoPlan.ok) return;
  const bothSignedTwo = signInputs(signInputs(readPsbt(twoPlan.built.psbt), [0, 1], holderPair, holder), [2], fundingPair, funding);
  assert.ok(checkHolderPass(serializePsbt(bothSignedTwo), twoAcct, twoPlan.built.unsignedTxid, verify).some((p) => p.code === "P19"));
  // Single-account verification helpers fail closed when called on a 2-account request.
  assert.ok(checkHolderPass(serializePsbt(bothSignedTwo), twoAcct, twoPlan.built.unsignedTxid, verify, { singleAccount: true }).some((p) => p.code === "P19"));
  assert.ok(verifySingleAccountPsbt(serializePsbt(bothSignedTwo), {
    request: twoAcct, values: twoPlan.values, caps: policy().caps, changeFloor: 2_855n, indexed: "not-checked-here", unsignedTxid: twoPlan.built.unsignedTxid,
  }, verify).some((p) => p.code === "P19"));

  // 2. Funding coin holds a P2MR Inscription (P14 + P18 FIFO).
  const insFund = singleFacts({ fundingIndexed: { outpoint: FUNDING_OUT, known: true, rows: [{ id: "8".repeat(64) + "i0", offset: "0", state: "located" }] } });
  assert.ok(codes(preflight(singleReq(), insFund, singlePol(), { ledger: EMPTY_LEDGER_VIEW })).includes("P14"));

  // 3. Funding coin equals an item coin (P13 disjointness + buildTransferPsbt throw).
  const sameCoin = singleReq({ funding: ITEM[0].outpoint });
  assert.ok(codes(preflight(sameCoin, singleFacts(), singlePol(), { ledger: EMPTY_LEDGER_VIEW })).includes("P13"));
  assert.throws(() => buildTransferPsbt(sameCoin, { items: [10_000n, 10_000n], funding: 250_000n }), /distinct/);

  // 4. Change below dust (< 2855 bits), even if changeFloor is misconfigured below dust.
  const plannedFee = feeFor(transferWeight(2), 1000n);
  const dustFund = singleFacts({ funding: { ...singleFacts().funding, value: plannedFee + 2_854n } });
  assert.ok(codes(preflight(singleReq(), dustFund, singlePol(), { ledger: EMPTY_LEDGER_VIEW })).includes("P13"));
  assert.ok(codes(preflight(singleReq(), dustFund, singlePol({ changeFloor: 0n }), { ledger: EMPTY_LEDGER_VIEW })).includes("P13"));
  assert.throws(() => buildTransferPsbt(singleReq(), { items: [10_000n, 10_000n], funding: plannedFee + 2_854n }), /below 2855/);

  // 5. Fee over cap (P16 + verifyTransferPsbt fee-cap).
  const lowCap = singlePol({ caps: resolveCaps({ maxFee: 1_000n }) });
  assert.ok(codes(preflight(singleReq(), singleFacts(), lowCap, { ledger: EMPTY_LEDGER_VIEW })).includes("P16"));

  // 6. Self-transfer (P11) rejected in single-account mode (exactly one P11, not duplicated), and neutral forbidRecipients wording.
  const selfTx = singleReq({ items: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, recipient: holder.address }] });
  const selfProblems = preflight(selfTx, singleFacts(), singlePol(), { ledger: EMPTY_LEDGER_VIEW }).filter((p) => p.code === "P11");
  assert.equal(selfProblems.length, 1);
  const forbidProblems = preflight(singleReq(), singleFacts(), singlePol({ forbidRecipients: [recipientA] }), { ledger: EMPTY_LEDGER_VIEW }).filter((p) => p.code === "P11");
  assert.equal(forbidProblems.length, 1);
  assert.ok(!/gifts/i.test(forbidProblems[0].message), forbidProblems[0].message);

  // Build a valid single-account plan for PSBT & signature tampering checks.
  const r = singleReq();
  const f = singleFacts();
  const p = singlePol();
  const plan = planTransfer(r, f, p, EMPTY_LEDGER_VIEW);
  assert.ok(plan.ok);
  if (!plan.ok) return;
  const baseExpect = {
    request: r,
    values: plan.values,
    caps: p.caps,
    changeFloor: p.changeFloor,
    indexed: indexedInputs(r, f, EMPTY_LEDGER_VIEW),
    unsignedTxid: plan.built.unsignedTxid,
  };
  const fullySigned = signInputs(readPsbt(plan.built.psbt), [0, 1, 2], holderPair, holder);
  const fullySignedBytes = serializePsbt(fullySigned);

  // 7. Inscription bit in fee or change (value/output mismatch + FIFO).
  assert.ok(verifySingleAccountPsbt(fullySignedBytes, { ...baseExpect, values: { items: [10_001n, 10_000n], funding: 250_000n } }, verify).some((x) => x.code === "psbt-mismatch"));
  assert.ok(verifySingleAccountPsbt(fullySignedBytes, { ...baseExpect, indexed: { ...baseExpect.indexed, [FUNDING_OUT]: { outpoint: FUNDING_OUT, known: true, rows: [{ id: "8".repeat(64) + "i0", offset: "0", state: "located" }] } } }, verify).some((x) => x.code === "fifo-other"));
  assert.ok(verifySingleAccountPsbt(fullySignedBytes, { ...baseExpect, caps: resolveCaps({ maxFee: 1_000n }) }, verify).some((x) => x.code === "fee-cap"));

  // 8. Tampered PSBT (recipient mutation -> unsignedTxid mismatch).
  const mutated = buildTransferPsbt({ ...r, items: [{ ...r.items[0], recipient: recipientB }, r.items[1]] }, plan.values);
  const mutatedSigned = serializePsbt(signInputs(readPsbt(mutated.psbt), [0, 1, 2], holderPair, holder));
  assert.ok(verifySingleAccountPsbt(mutatedSigned, baseExpect, verify).some((x) => x.code === "P19"));
  assert.equal(finishSingleAccountTransfer(mutatedSigned, baseExpect, plan.built.fee, p.minFeeRateMilli, verify).ok, false);

  // 9. Missing or invalid signature (missing on funding input, missing on item input, wrong key on item, wrong key on funding).
  const onlyItems = serializePsbt(signInputs(readPsbt(plan.built.psbt), [0, 1], holderPair, holder));
  assert.ok(verifySingleAccountPsbt(onlyItems, baseExpect, verify).some((x) => x.code === "signature" && x.index === 2));
  assert.equal(finishSingleAccountTransfer(onlyItems, baseExpect, plan.built.fee, p.minFeeRateMilli, verify).ok, false);

  const onlyFunding = serializePsbt(signInputs(readPsbt(plan.built.psbt), [2], holderPair, holder));
  assert.ok(verifySingleAccountPsbt(onlyFunding, baseExpect, verify).some((x) => x.code === "signature" && x.index === 0));

  const badItemSig = serializePsbt(signInputs(signInputs(readPsbt(plan.built.psbt), [0], holderPair, holder, otherPair.secretKey), [1, 2], holderPair, holder));
  assert.ok(verifySingleAccountPsbt(badItemSig, baseExpect, verify).some((x) => x.code === "signature" && x.index === 0));

  const badFundingSig = serializePsbt(signInputs(signInputs(readPsbt(plan.built.psbt), [0, 1], holderPair, holder), [2], holderPair, holder, otherPair.secretKey));
  assert.ok(verifySingleAccountPsbt(badFundingSig, baseExpect, verify).some((x) => x.code === "signature" && x.index === 2));
});

test("packages/transfer browser-safe core imports no node:* module", () => {
  const dir = import.meta.dirname;
  const coreFiles = readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  assert.ok(coreFiles.includes("index.ts"));
  for (const file of coreFiles) {
    const src = readFileSync(join(dir, file), "utf8");
    assert.ok(!/from\s+["']node:/.test(src), `${file} must not import a node:* module`);
  }
});

test("single-account mode: M-1 known-inscription funding refused across all 5 sources, L-3 strict boolean, I-4 outpoint mismatch", () => {
  const knownOp = ITEM[2].outpoint;
  const knownId = ITEM[2].inscription;
  const baseReq = request({
    requestId: "m1-probe",
    holderKey,
    fundingKey: holderKey,
    items: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, recipient: recipientA, label: "Item 1" }],
    funding: knownOp,
  });
  // Empty/stale indexer row for knownOp, and clean baseline with no mention of knownOp in any of the 5 sources.
  const cleanBaseFacts = () => facts({
    funding: { outpoint: knownOp, exists: true, spent: false, mempoolSpent: false, value: 250_000n, scriptHex: holder.scriptHex, confirmations: 3, coinbaseImmature: false },
    fundingIndexed: { outpoint: knownOp, known: true, rows: [] },
    holderHeld: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint }],
    canaryAt: {},
    fundingAddressTotal: 1,
  });
  const cleanBasePol = () => policy({
    allow: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint, contentType: "image/png", value: ITEM[0].value }],
    expectedHeld: [{ inscription: ITEM[0].inscription, outpoint: ITEM[0].outpoint }],
    canaries: [],
    allowSameAccountFunding: true,
  });
  // Sanity: when knownOp is absent from all 5 sources, preflight passes.
  assert.deepEqual(codes(preflight(baseReq, cleanBaseFacts(), cleanBasePol(), { ledger: EMPTY_LEDGER_VIEW })), []);

  // Source 1: policy.allow
  const pAllow = cleanBasePol();
  pAllow.allow.push({ inscription: knownId, outpoint: knownOp, contentType: "image/png", value: 250_000n });
  assert.ok(codes(preflight(baseReq, cleanBaseFacts(), pAllow, { ledger: EMPTY_LEDGER_VIEW })).includes("P14"), "policy.allow must trigger blocking P14");

  // Source 2: policy.expectedHeld
  const pExpected = cleanBasePol();
  pExpected.expectedHeld.push({ inscription: knownId, outpoint: knownOp });
  assert.ok(codes(preflight(baseReq, cleanBaseFacts(), pExpected, { ledger: EMPTY_LEDGER_VIEW })).includes("P14"), "policy.expectedHeld must trigger blocking P14");

  // Source 3: policy.canaries
  const pCanaries = cleanBasePol();
  pCanaries.canaries.push({ inscription: knownId, outpoint: knownOp });
  assert.ok(codes(preflight(baseReq, cleanBaseFacts(), pCanaries, { ledger: EMPTY_LEDGER_VIEW })).includes("P14"), "policy.canaries must trigger blocking P14");

  // Source 4: facts.holderHeld
  const fHeld = cleanBaseFacts();
  fHeld.holderHeld = [...(fHeld.holderHeld ?? []), { inscription: knownId, outpoint: knownOp }];
  assert.ok(codes(preflight(baseReq, fHeld, cleanBasePol(), { ledger: EMPTY_LEDGER_VIEW })).includes("P14"), "facts.holderHeld must trigger blocking P14");

  // Source 5: facts.canaryAt
  const fCanaryAt = cleanBaseFacts();
  fCanaryAt.canaryAt = { [knownId]: knownOp };
  assert.ok(codes(preflight(baseReq, fCanaryAt, cleanBasePol(), { ledger: EMPTY_LEDGER_VIEW })).includes("P14"), "facts.canaryAt must trigger blocking P14");

  // I-4: fundingIndexed.outpoint mismatch must trigger blocking P14.
  const fMismatch = cleanBaseFacts();
  fMismatch.fundingIndexed = { outpoint: FUNDING_OUT, known: true, rows: [] };
  assert.ok(codes(preflight(baseReq, fMismatch, cleanBasePol(), { ledger: EMPTY_LEDGER_VIEW })).includes("P14"), "mismatched fundingIndexed.outpoint must trigger blocking P14");

  // L-3: truthy non-boolean values for allowSameAccountFunding must be rejected with P13.
  for (const badVal of ["false", "true", "0", 1, {}]) {
    const pBad = cleanBasePol();
    (pBad as unknown as { allowSameAccountFunding: unknown }).allowSameAccountFunding = badVal;
    assert.ok(codes(preflight(baseReq, cleanBaseFacts(), pBad, { ledger: EMPTY_LEDGER_VIEW })).includes("P13"), `non-boolean ${String(badVal)} must be refused`);
  }
});

test("single-account & verifyTransferPsbt mutant killers: MA-2, MA-3, mi-1, mi-2, mi-3, n-1", () => {
  // MA-2: finishSingleAccountTransfer must propagate verifySingleAccountPsbt refusals (P19, fee-cap, fifo-other).
  const twoAcct = request();
  const twoPlan = planTransfer(twoAcct, facts(), policy(), EMPTY_LEDGER_VIEW);
  assert.ok(twoPlan.ok);
  if (!twoPlan.ok) return;
  const twoSigned = serializePsbt(signInputs(signInputs(readPsbt(twoPlan.built.psbt), [0, 1], holderPair, holder), [2], fundingPair, funding));
  const finTwo = finishSingleAccountTransfer(twoSigned, {
    request: twoAcct, values: twoPlan.values, caps: policy().caps, changeFloor: 2_855n, indexed: "not-checked-here", unsignedTxid: twoPlan.built.unsignedTxid,
  }, twoPlan.built.fee, 1000n, verify);
  assert.equal(finTwo.ok, false);
  if (!finTwo.ok) assert.ok(finTwo.problems.some((p) => p.code === "P19"));

  const r = request({ requestId: "mut-kill", holderKey, fundingKey: holderKey });
  const f = facts({ funding: { ...facts().funding, scriptHex: holder.scriptHex }, fundingAddressTotal: 3 });
  const p = policy({ allowSameAccountFunding: true });
  const plan = planTransfer(r, f, p, EMPTY_LEDGER_VIEW);
  assert.ok(plan.ok);
  if (!plan.ok) return;
  const baseExpect = {
    request: r, values: plan.values, caps: p.caps, changeFloor: p.changeFloor, indexed: indexedInputs(r, f, EMPTY_LEDGER_VIEW), unsignedTxid: plan.built.unsignedTxid,
  };
  const signed = signInputs(readPsbt(plan.built.psbt), [0, 1, 2], holderPair, holder);
  const signedBytes = serializePsbt(signed);

  // MA-2 (b): caps.maxFee below fee -> fee-cap
  const finCap = finishSingleAccountTransfer(signedBytes, { ...baseExpect, caps: resolveCaps({ maxFee: 1_000n }) }, plan.built.fee, 1000n, verify);
  assert.equal(finCap.ok, false);
  if (!finCap.ok) assert.ok(finCap.problems.some((x) => x.code === "fee-cap"));

  // MA-2 (c): indexed P2MR Inscription on funding output -> fifo-other
  const finFifo = finishSingleAccountTransfer(signedBytes, {
    ...baseExpect,
    indexed: { ...baseExpect.indexed, [FUNDING_OUT]: { outpoint: FUNDING_OUT, known: true, rows: [{ id: "8".repeat(64) + "i0", offset: "0", state: "located" }] } },
  }, plan.built.fee, 1000n, verify);
  assert.equal(finFifo.ok, false);
  if (!finFifo.ok) assert.ok(finFifo.problems.some((x) => x.code === "fifo-other"));

  // MA-3: checkHolderPass({ singleAccount: true }) with unsigned funding input -> signature problem at index n (2).
  const onlyItems = serializePsbt(signInputs(readPsbt(plan.built.psbt), [0, 1], holderPair, holder));
  const hpProblems = checkHolderPass(onlyItems, r, plan.built.unsignedTxid, verify, { singleAccount: true });
  assert.ok(hpProblems.some((x) => x.code === "signature" && x.index === 2));

  // mi-1: standalone verifyTransferPsbt on finalized PSBT with wrong leaf script, wrong control block, and unparsable witness.
  const finPsbt = finalizeP2mrPsbt(signed);
  const verifyExpect = { request: r, values: plan.values, caps: p.caps, changeFloor: p.changeFloor, indexed: "not-checked-here" as const };
  assert.deepEqual(verifyTransferPsbt(finPsbt, verifyExpect), []);
  const mutateFinalWitness = (mutate: (w: Uint8Array) => Uint8Array) => {
    const copy = readPsbt(serializePsbt(finPsbt));
    const kv = copy.inputs[0].find((e) => e.key.length === 1 && e.key[0] === 0x08)!;
    kv.value = mutate(Uint8Array.from(kv.value));
    return copy;
  };
  // Wrong leaf script (flip a byte inside stack[1], which sits right before the 2-byte control block entry at the end).
  const badLeaf = mutateFinalWitness((w) => { w[w.length - 5] ^= 0xff; return w; });
  assert.ok(verifyTransferPsbt(badLeaf, verifyExpect).some((x) => x.code === "leaf" && x.index === 0));
  // Wrong control block (flip the last byte, which is stack[2][0]).
  const badCtrl = mutateFinalWitness((w) => { w[w.length - 1] ^= 0xff; return w; });
  assert.ok(verifyTransferPsbt(badCtrl, verifyExpect).some((x) => x.code === "leaf" && x.index === 0));
  // Unparsable FINAL_SCRIPTWITNESS (truncated witness).
  const badRaw = mutateFinalWitness(() => new Uint8Array([0x03, 0x20, 0x01]));
  assert.ok(verifyTransferPsbt(badRaw, verifyExpect).some((x) => x.code === "leaf" && x.index === 0));

  // mi-2: standalone verifyTransferPsbt with repeated outpoint (funding === item[0]) -> psbt-mismatch.
  const dupReq = request({ requestId: "dup-op", holderKey, fundingKey: holderKey, items: [r.items[0]], funding: r.items[0].outpoint });
  const dupFee = feeFor(transferWeight(1), 1000n);
  const { txid: itTxid0, vout: itVout0 } = parseOutpoint(r.items[0].outpoint);
  const { txid: fnTxid0, vout: fnVout0 } = parseOutpoint(FUNDING_OUT);
  const mkInput = (txid: string, vout: number, value: bigint) => ({
    prevout: { txid: txidBytes(txid), vout },
    sequence: SEQUENCE,
    witnessUtxo: { value, scriptPubKey: holder.script },
    leafScript: holder.leafScript,
    controlBlock: holder.controlBlock,
    merkleRoot: holder.leafHash,
  });
  const dupPsbt = createP2mrPsbt({
    version: 2,
    locktime: 0,
    inputs: [mkInput(itTxid0, itVout0, ITEM[0].value), mkInput(fnTxid0, fnVout0, 250_000n)],
    outputs: [
      { value: ITEM[0].value, scriptPubKey: addressToScriptPubKey(r.items[0].recipient, "regtest") },
      { value: 250_000n - dupFee, scriptPubKey: holder.script },
    ],
  });
  // Overwrite input 1's 36-byte prevout in PSBT_GLOBAL_UNSIGNED_TX with input 0's prevout so both inputs spend the same coin.
  const unsignedKv = dupPsbt.global.find((e) => e.key.length === 1 && e.key[0] === 0x00)!;
  const rawUnsigned = Uint8Array.from(unsignedKv.value);
  rawUnsigned.set(rawUnsigned.subarray(5, 41), 46);
  unsignedKv.value = rawUnsigned;
  assert.ok(verifyTransferPsbt(dupPsbt, { request: dupReq, values: { items: [ITEM[0].value], funding: 250_000n }, caps: p.caps, changeFloor: 2_855n, indexed: "not-checked-here" }).some((x) => x.code === "psbt-mismatch" && /repeats outpoint/.test(x.message)));

  // mi-3 (a): standalone verifyTransferPsbt dust clamp at changeFloor: 0n with change === 2_854n -> change-dust.
  const lowChangeFund = dupFee + 2_854n;
  const r1 = request({ requestId: "dust-verify", holderKey, fundingKey: holderKey, items: [r.items[0]] });
  const { txid: itTxid, vout: itVout } = parseOutpoint(r.items[0].outpoint);
  const { txid: fnTxid, vout: fnVout } = parseOutpoint(FUNDING_OUT);
  const dustPsbt = createP2mrPsbt({
    version: 2,
    locktime: 0,
    inputs: [mkInput(itTxid, itVout, ITEM[0].value), mkInput(fnTxid, fnVout, lowChangeFund)],
    outputs: [
      { value: ITEM[0].value, scriptPubKey: addressToScriptPubKey(r.items[0].recipient, "regtest") },
      { value: 2_854n, scriptPubKey: holder.script },
    ],
  });
  assert.ok(verifyTransferPsbt(dustPsbt, { request: r1, values: { items: [ITEM[0].value], funding: lowChangeFund }, caps: p.caps, changeFloor: 0n, indexed: "not-checked-here" }).some((x) => x.code === "change-dust"));

  // mi-3 (b): preflight P16 item-cap dust clamp at changeFloor: 0n (funding fits 2 items at floor 0, only 1 at clamped 2855).
  const fee2 = feeFor(transferWeight(2), 1000n);
  const fCap = facts({ funding: { ...facts().funding, scriptHex: holder.scriptHex, value: fee2 + 2_854n }, fundingAddressTotal: 3 });
  assert.ok(codes(preflight(r, fCap, policy({ allowSameAccountFunding: true, changeFloor: 0n }), { ledger: EMPTY_LEDGER_VIEW })).includes("P16"));

  // n-1: standalone verifyTransferPsbt item 1:1 value check (total fee unchanged, item 0 loses 1 bit to item 1).
  const { txid: it1Txid, vout: it1Vout } = parseOutpoint(r.items[1].outpoint);
  const skewPsbt = createP2mrPsbt({
    version: 2,
    locktime: 0,
    inputs: [mkInput(itTxid, itVout, ITEM[0].value), mkInput(it1Txid, it1Vout, ITEM[1].value), mkInput(fnTxid, fnVout, 250_000n)],
    outputs: [
      { value: ITEM[0].value - 1n, scriptPubKey: addressToScriptPubKey(r.items[0].recipient, "regtest") },
      { value: ITEM[1].value + 1n, scriptPubKey: addressToScriptPubKey(r.items[1].recipient, "regtest") },
      { value: 250_000n - fee2, scriptPubKey: holder.script },
    ],
  });
  assert.ok(verifyTransferPsbt(skewPsbt, verifyExpect).some((x) => x.code === "psbt-mismatch" && x.index === 0));
});
