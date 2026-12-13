import assert from "node:assert/strict";
import { test } from "node:test";
import { addressToScriptPubKey, bytesToHex, hexToBytes } from "@qbit-oss/protocol";
import type { Send } from "./ledger.ts";
import { checkPendingChange, checkReplacedSpend, pendingParent, type MempoolAnswer, type MempoolReads } from "./pending-change.ts";
import { indexedInputs, planTransfer } from "./plan.ts";
import { EMPTY_LEDGER_VIEW } from "./types.ts";
import { serializeTx, txidOfRaw, type RawTx } from "./rawtx.ts";
import { sha256Hex } from "./tx.ts";
import type { TransferRequest } from "./types.ts";
import { FUNDING_OUT, ITEM, facts, funding, holder, policy, request } from "./test/fixture.ts";

const items = request().items;
const pay = (address: string) => addressToScriptPubKey(address, "regtest");
const input = (outpoint: string, witness = 1) => ({ txid: outpoint.slice(0, 64), vout: Number(outpoint.split(":")[1]), script: new Uint8Array(), sequence: 0xfffffffd, witness: [new Uint8Array([witness])] });
type Tx = Omit<RawTx, "txid">;

/** A ledger send of `kind` whose recorded raw transaction is `tx`, with its change at `vout`. */
function sendOf(sendId: string, kind: Send["sendKind"], tx: Tx, vout: number, over: Partial<Send> = {}): Send {
  const rawtx = bytesToHex(serializeTx(tx));
  const txid = txidOfRaw(tx);
  const self = kind === "release" || kind === "cpfp";
  return {
    sendId, requestId: sendId, requestDigest: "00".repeat(32), sendKind: kind, plannedSeq: 1, items: self ? [] : items, funding: `${tx.inputs.at(-1)!.txid}:${tx.inputs.at(-1)!.vout}`,
    change: `${txid}:${vout}`, unsignedTxid: txid, psbtSha256: "11".repeat(32), fee: "1000", feeRateMilli: "1000", state: "broadcast", signingStarted: true, verifiedA: [],
    holderPsbtSha256: self ? undefined : "22".repeat(32), txid, rawtx, rawtxSha256: sha256Hex(hexToBytes(rawtx)), verifiedB: [], events: 6, ...over,
  };
}

// A parent gift of two items: outputs 0 and 1 to the recipients, output 2 the change to the funding address.
const giftTx: Tx = {
  version: 2,
  inputs: [input(ITEM[0].outpoint), input(ITEM[1].outpoint), input(FUNDING_OUT)],
  outputs: [{ value: 10_000n, script: pay(items[0].recipient) }, { value: 10_000n, script: pay(items[1].recipient) }, { value: 500_000n, script: hexToBytes(funding.scriptHex) }],
  locktime: 0,
};
const parent = sendOf("parent", "gift", giftTx, 2);
const change = parent.change;
const cpfpOf = (outpoint: string, over: Partial<TransferRequest> = {}) => request({ kind: "cpfp", items: [], requestId: "cp", funding: outpoint, ...over });
const cpfp = cpfpOf(change);

/** A node that has exactly these sends in its mempool. */
const nodeWith = (...sends: Send[]): MempoolReads => ({
  mempoolTx: async (t): Promise<MempoolAnswer> => {
    const s = sends.find((x) => x.txid === t);
    return s ? { state: "mempool", hex: s.rawtx! } : { state: "absent", why: "the node does not have it" };
  },
  chainValue: async (o) => (items.some((i) => i.outpoint === o) ? 10_000n : null),
});
const answer = (a: MempoolAnswer): MempoolReads => ({ mempoolTx: async () => a, chainValue: async () => 10_000n });

const check = (req: TransferRequest, p: Send | null, n: MempoolReads = nodeWith(parent)) => checkPendingChange(req, p, funding.scriptHex, n);
/** Asserts a refusal and that it is refused for the expected reason. */
async function refused(reason: RegExp, req: TransferRequest, p: Send | null, n?: MempoolReads) {
  const r = await check(req, p, n);
  assert.ok("refused" in r, `accepted, expected ${reason}`);
  assert.match(r.refused, reason);
}
async function accepted(req: TransferRequest, p: Send, n: MempoolReads, value: bigint) {
  const r = await check(req, p, n);
  assert.deepEqual(r, { indexed: { outpoint: req.funding, known: true, rows: [] }, parent: p.sendId, value });
}

test("pending change: the verified parent's change, served from the mempool, is trusted with the value from its bytes", async () => {
  await accepted(cpfp, pendingParent([parent], change)!, nodeWith(parent), 500_000n);
});

test("pending change: the ledger record must hold", async () => {
  await refused(/only a cpfp/, request({ funding: change }), parent);
  await refused(/no send in this ledger waits/, cpfp, null);
  assert.equal(pendingParent([{ ...parent, state: "confirmed" }], change), null, "a confirmed parent is not pending");
  await refused(/is confirmed, not waiting/, cpfp, { ...parent, state: "confirmed" });
  await refused(/has change/, cpfpOf(`${parent.txid}:1`), parent);
  await refused(/no recorded holder pass/, cpfp, { ...parent, holderPsbtSha256: undefined });
  await refused(/no verified raw transaction/, cpfp, { ...parent, rawtx: undefined });
  await refused(/no verified raw transaction/, cpfp, { ...parent, rawtxSha256: "33".repeat(32) });
  await refused(/no verified raw transaction/, cpfp, { ...parent, rawtx: "zz" + parent.rawtx!.slice(2) });
  await refused(/no recorded txid/, cpfp, { ...parent, txid: "44".repeat(32) });
  await refused(/with no items/, cpfp, { ...parent, items: [] });
  assert.equal(pendingParent([parent, { ...parent, sendId: "twin" }], change), null, "two sends claim the change: none");
});

test("pending change: the position guard keeps every item output out, even one that pays the funding address", async () => {
  // Output 0 pays the funding script: only the position check refuses it.
  const atZero: Tx = { ...giftTx, outputs: [{ value: 10_000n, script: hexToBytes(funding.scriptHex) }, giftTx.outputs[1], giftTx.outputs[2]] };
  const p0 = sendOf("p0", "gift", atZero, 0);
  await refused(/is not the change output of send p0/, cpfpOf(p0.change), p0, nodeWith(p0));
  // An extra output after the change.
  const extra: Tx = { ...giftTx, outputs: [...giftTx.outputs, { value: 1_000n, script: hexToBytes(funding.scriptHex) }] };
  const p3 = sendOf("p3", "gift", extra, 2);
  await refused(/is not the change output of send p3/, cpfpOf(p3.change), p3, nodeWith(p3));
  const p3last = sendOf("p3", "gift", extra, 3);
  await refused(/is not the change output of send p3/, cpfpOf(p3last.change), p3last, nodeWith(p3last));
});

test("pending change: the raw bytes must be the planned transaction (inputs, recipients, funding script)", async () => {
  const swapped = sendOf("sw", "gift", { ...giftTx, inputs: [giftTx.inputs[1], giftTx.inputs[0], giftTx.inputs[2]] }, 2);
  await refused(/does not spend its recorded items and funding coin/, cpfpOf(swapped.change), swapped, nodeWith(swapped));
  const extraIn = sendOf("xi", "gift", { ...giftTx, inputs: [...giftTx.inputs, input(`${"77".repeat(32)}:0`)] }, 2, { funding: FUNDING_OUT });
  await refused(/does not spend its recorded items and funding coin/, cpfpOf(extraIn.change), extraIn, nodeWith(extraIn));
  const toHolder = sendOf("th", "gift", { ...giftTx, outputs: [{ value: 10_000n, script: hexToBytes(holder.scriptHex) }, giftTx.outputs[1], giftTx.outputs[2]] }, 2);
  await refused(/output 0 of send th does not pay the recorded recipient/, cpfpOf(toHolder.change), toHolder, nodeWith(toHolder));
  const wrongScript = sendOf("ws", "gift", { ...giftTx, outputs: [giftTx.outputs[0], giftTx.outputs[1], { value: 500_000n, script: hexToBytes(holder.scriptHex) }] }, 2);
  await refused(/does not pay the funding address/, cpfpOf(wrongScript.change), wrongScript, nodeWith(wrongScript));
});

test("pending change: a cpfp or a release parent (one output to the funding address) may be accelerated, a two-output one may not", async () => {
  const selfTx = (spend: string, value: bigint): Tx => ({ version: 2, inputs: [input(spend)], outputs: [{ value, script: hexToBytes(funding.scriptHex) }], locktime: 0 });
  const release = sendOf("rel", "release", selfTx(FUNDING_OUT, 240_000n), 0);
  await accepted(cpfpOf(release.change), release, nodeWith(release), 240_000n);
  // CPFP of a CPFP: the gift, a cpfp on its change, then a cpfp on that one's change. Each link is checked on its own.
  const first = sendOf("cp1", "cpfp", selfTx(change, 490_000n), 0);
  await accepted(cpfpOf(first.change), pendingParent([parent, first], first.change)!, nodeWith(parent, first), 490_000n);
  const two = sendOf("cp2", "cpfp", { ...selfTx(change, 400_000n), outputs: [{ value: 400_000n, script: hexToBytes(funding.scriptHex) }, { value: 1_000n, script: hexToBytes(funding.scriptHex) }] }, 0);
  await refused(/is not the change output of send cp2/, cpfpOf(two.change), two, nodeWith(two));
  await refused(/is a cpfp with items/, cpfpOf(first.change), { ...first, items });
});

test("pending change: on mainnet the parent needs the operator's verified-b for its raw transaction", async () => {
  const tx: Tx = { version: 2, inputs: [input(FUNDING_OUT)], outputs: [{ value: 240_000n, script: hexToBytes(funding.scriptHex) }], locktime: 0 };
  const rel = sendOf("rel", "release", tx, 0, { state: "seen" });
  const main = cpfpOf(rel.change, { network: "mainnet" });
  await refused(/no verified-b verdict/, main, rel, nodeWith(rel));
  await refused(/no verified-b verdict/, main, { ...rel, verifiedB: [{ verdict: "v", txid: rel.txid!, rawtxSha256: "55".repeat(32) }] }, nodeWith(rel));
  await accepted(main, { ...rel, verifiedB: [{ verdict: "v", txid: rel.txid!, rawtxSha256: rel.rawtxSha256! }] }, nodeWith(rel), 240_000n);
});

test("pending change: the node must hold the parent in its mempool under the same txid", async () => {
  await refused(/could not be read for send parent .*connection refused/, cpfp, parent, answer({ state: "error", message: "connection refused" }));
  await refused(/is not in the node's mempool: it is in a block/, cpfp, parent, answer({ state: "absent", why: "it is in a block" }));
  await refused(/is not in the node's mempool/, cpfp, parent, nodeWith());
  await refused(/differs from the transaction this ledger verified/, cpfp, parent, answer({ state: "mempool", hex: parent.rawtx!.slice(0, -2) + "01" }));
  await refused(/differs from the transaction this ledger verified/, cpfp, parent, answer({ state: "mempool", hex: "not hex" }));
  // Same txid, other witness bytes: the outputs are the same, so it is accepted.
  const rewitnessed = bytesToHex(serializeTx({ ...giftTx, inputs: giftTx.inputs.map((i) => ({ ...i, witness: [new Uint8Array([9, 9])] })) }));
  assert.notEqual(rewitnessed, parent.rawtx);
  await accepted(cpfp, parent, answer({ state: "mempool", hex: rewitnessed.toUpperCase() }), 500_000n);
});

const view = { sentItem: () => null, liveItem: () => null, liveFunding: () => null, pendingChange: (o: string) => (o === change ? { sendId: "parent", state: "broadcast" } : null) };
const base = facts({ funding: { ...facts().funding, outpoint: change, value: 500_000n, confirmations: 0 }, fundingIndexed: { outpoint: change, known: false, rows: [] } });
const pendingFact = { indexed: { outpoint: change, known: true, rows: [] }, parent: "parent", value: 500_000n };

test("cpfp plan: P14 and P18 pass only with the checked pending change, and a refusal reaches the problem list", () => {
  const without = planTransfer(cpfp, base, policy(), view);
  assert.ok(!without.ok && without.problems.some((p) => p.code === "P14" && !p.warning), JSON.stringify(without.problems));
  const why = planTransfer(cpfp, { ...base, fundingPendingRefused: "send parent (x) is not in the node's mempool: it is in a block" }, policy(), view);
  assert.ok(!why.ok && why.problems.some((p) => p.code === "P14" && !p.warning && /Not a trusted pending change: send parent \(x\) is not in the node's mempool: it is in a block/.test(p.message)), JSON.stringify(why.problems));
  const withPending = planTransfer(cpfp, { ...base, fundingPendingChange: pendingFact }, policy(), view);
  assert.ok(withPending.ok, JSON.stringify(withPending.problems));
  assert.equal(withPending.values.funding, 500_000n);
  assert.ok(!withPending.problems.some((p) => p.code === "fifo-no-data"));
  const otherParent = planTransfer(cpfp, { ...base, fundingPendingChange: { ...pendingFact, parent: "someone-else" } }, policy(), view);
  assert.equal(otherParent.ok, false, "a check for another parent does not count");
  const gift = planTransfer(request({ funding: change }), { ...base, fundingPendingChange: pendingFact }, policy(), view);
  assert.equal(gift.ok, false, "only a cpfp may use it");
});

test("cpfp plan: P18's index data takes the pending change only for a cpfp, for this outpoint and this ledger parent", () => {
  const unknown = base.fundingIndexed;
  const f = { ...base, fundingPendingChange: pendingFact };
  assert.deepEqual(indexedInputs(cpfp, f, view)[change], pendingFact.indexed);
  assert.deepEqual(indexedInputs({ ...cpfp, kind: "gift" }, f, view)[change], unknown, "kind guard");
  const elsewhere = { ...f, fundingPendingChange: { ...pendingFact, indexed: { ...pendingFact.indexed, outpoint: `${"66".repeat(32)}:0` } } };
  assert.deepEqual(indexedInputs(cpfp, elsewhere, view)[change], unknown, "outpoint guard");
  assert.deepEqual(indexedInputs(cpfp, { ...f, fundingPendingChange: { ...pendingFact, parent: "someone-else" } }, view)[change], unknown, "parent guard");
  assert.deepEqual(indexedInputs(cpfp, f, null)[change], unknown, "no ledger, no trust");
  const known = { ...f, fundingIndexed: { outpoint: change, known: true, rows: [{ id: "x", offset: "0", state: "authentic" }] } };
  assert.deepEqual(indexedInputs(cpfp, known, view)[change], known.fundingIndexed, "the indexer's answer wins");
});

test("release replacing a send stuck in the mempool: only that send's own spend of its coin", async () => {
  const req = request({ kind: "release", items: [], requestId: "rel", funding: FUNDING_OUT });
  const by = (t: string | null) => async () => t;
  const replaced = async (reason: RegExp, r: TransferRequest, target: Send | null, read: () => Promise<string | null>, own?: string) => {
    const out = await checkReplacedSpend(r, target, own, read);
    assert.ok("refused" in out, `accepted, expected ${reason}`);
    assert.match(out.refused, reason);
  };
  assert.deepEqual(await checkReplacedSpend(req, parent, undefined, by(parent.txid!)), { parent: "parent", spender: parent.txid });
  assert.deepEqual(await checkReplacedSpend(req, parent, "aa".repeat(32), by("aa".repeat(32))), { parent: "parent", spender: "aa".repeat(32) }, "a repeated broadcast: the spender is this release");
  await replaced(/only a release/, { ...req, kind: "gift" }, parent, by(parent.txid!));
  await replaced(/names no send/, req, null, by(parent.txid!));
  await replaced(/is signed, not waiting/, req, { ...parent, state: "signed" }, by(parent.txid!));
  await replaced(/spends .*, not /, { ...req, funding: `${"77".repeat(32)}:0` }, parent, by(parent.txid!));
  await replaced(/no verified raw transaction/, req, { ...parent, rawtxSha256: "33".repeat(32) }, by(parent.txid!));
  const otherFunding = sendOf("of", "gift", { ...giftTx, inputs: [giftTx.inputs[0], giftTx.inputs[1], input(`${"77".repeat(32)}:0`)] }, 2, { funding: FUNDING_OUT });
  await replaced(/does not spend .* as its funding input/, req, otherFunding, by(otherFunding.txid!));
  await replaced(/no transaction in the node's mempool spends/, req, parent, by(null));
  await replaced(/spent in the mempool by 88+, not by send parent/, req, parent, by("88".repeat(32)));
  await replaced(/could not be read .*timeout/, req, parent, async () => { throw new Error("timeout"); });
});

test("P13: a mempool spend is lifted only for a release with the checked replacement", () => {
  const rel = request({ kind: "release", items: [] });
  const spentInPool = facts({ funding: { ...facts().funding, mempoolSpent: true } });
  const waiting = { ...EMPTY_LEDGER_VIEW, replaceable: () => ({ sendId: "parent", state: "broadcast", txid: "ab".repeat(32) }) };
  const p13 = (f: typeof spentInPool, r = rel, view: typeof waiting | null = waiting) => planTransfer(r, f, policy(), view).problems.filter((p) => p.code === "P13");
  assert.ok(p13(spentInPool).some((p) => !p.warning && /is spent/.test(p.message)));
  assert.ok(p13({ ...spentInPool, fundingReplacesRefused: "no transaction in the node's mempool spends x" }).some((p) => !p.warning && /Not a replaceable spend: no transaction/.test(p.message)));
  const lifted = p13({ ...spentInPool, fundingReplaces: { parent: "parent", spender: "ab".repeat(32) } });
  assert.ok(lifted.length === 1 && lifted[0].warning && /which this release replaces/.test(lifted[0].message), JSON.stringify(lifted));
  assert.ok(p13({ ...spentInPool, fundingReplaces: { parent: "parent", spender: "ab".repeat(32) } }, request({ kind: "cpfp", items: [] })).some((p) => !p.warning && /is spent\./.test(p.message)), "only a release: a cpfp's mempool-spent coin stays spent");
  // N3: the library lifts it only when the ledger view names the same send waiting with this coin.
  const noView = p13({ ...spentInPool, fundingReplaces: { parent: "parent", spender: "ab".repeat(32) } }, rel, null);
  assert.ok(noView.some((p) => !p.warning && /the ledger does not show send parent waiting in the mempool with this coin/.test(p.message)), JSON.stringify(noView));
  const otherSend = p13({ ...spentInPool, fundingReplaces: { parent: "parent", spender: "ab".repeat(32) } }, rel, { ...EMPTY_LEDGER_VIEW, replaceable: () => ({ sendId: "other", state: "seen", txid: "cd".repeat(32) }) });
  assert.ok(otherSend.some((p) => !p.warning && /does not show send parent waiting/.test(p.message)), JSON.stringify(otherSend));
  assert.ok(p13({ ...spentInPool, funding: { ...spentInPool.funding, spent: true }, fundingReplaces: { parent: "parent", spender: "ab".repeat(32) } }).some((p) => !p.warning && /is spent/.test(p.message)), "a confirmed spend is never lifted");
});

test("N2: the parent's item outputs must hold the values of the items in the chain", async () => {
  const node = (v: (o: string) => Promise<bigint | null>): MempoolReads => ({ ...nodeWith(parent), chainValue: v });
  await refused(/output 0 of send parent holds 10000 bits, item .* holds 10001/, cpfp, parent, node(async () => 10_001n));
  await refused(/item .* of send parent is not an unspent output in the chain/, cpfp, parent, node(async () => null));
  await refused(/could not be read for item .*: login refused/, cpfp, parent, node(async () => { throw new Error("login refused"); }));
  await accepted(cpfp, parent, nodeWith(parent), 500_000n);
});
