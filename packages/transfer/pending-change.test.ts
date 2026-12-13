import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToHex, hexToBytes } from "@qbit-oss/protocol";
import type { Send } from "./ledger.ts";
import { checkPendingChange, pendingParent, type MempoolReads } from "./pending-change.ts";
import { planTransfer } from "./plan.ts";
import { serializeTx, txidOfRaw } from "./rawtx.ts";
import { sha256Hex } from "./tx.ts";
import { ITEM, facts, funding, holder, policy, request } from "./test/fixture.ts";

// A parent gift of two items: outputs 0 and 1 to the recipients, output 2 the change to the funding address.
const parentTx = {
  version: 2,
  inputs: [ITEM[0], ITEM[1], { outpoint: `${"99".repeat(32)}:1` }].map((i) => ({ txid: i.outpoint.slice(0, 64), vout: Number(i.outpoint.split(":")[1]), script: new Uint8Array(), sequence: 0xfffffffd, witness: [new Uint8Array([1])] })),
  outputs: [
    { value: 10_000n, script: hexToBytes(holder.scriptHex) },
    { value: 10_000n, script: hexToBytes(holder.scriptHex) },
    { value: 500_000n, script: hexToBytes(funding.scriptHex) },
  ],
  locktime: 0,
};
const rawtx = bytesToHex(serializeTx(parentTx));
const txid = txidOfRaw(parentTx);
const change = `${txid}:2`;
const parent: Send = {
  sendId: "parent", requestId: "p", requestDigest: "00".repeat(32), sendKind: "gift", plannedSeq: 1, items: request().items, funding: `${"99".repeat(32)}:1`,
  change, unsignedTxid: txid, psbtSha256: "11".repeat(32), fee: "1000", feeRateMilli: "1000", state: "broadcast", signingStarted: true, verifiedA: [],
  holderPsbtSha256: "22".repeat(32), txid, rawtx, rawtxSha256: sha256Hex(hexToBytes(rawtx)), verifiedB: [], events: 6,
};
const cpfp = request({ kind: "cpfp", items: [], requestId: "cp", funding: change });
const node = (over: Partial<MempoolReads> = {}): MempoolReads => ({ inMempool: async (t) => t === txid, rawHex: async (t) => (t === txid ? rawtx : null), ...over });
const refused = async (why: string, req = cpfp, p: Send | null = parent, n = node()) => {
  const r = await checkPendingChange(req, p, funding.scriptHex, n);
  assert.ok("refused" in r, `${why}: accepted`);
};

test("pending change: the verified parent's change, served from the mempool, is trusted", async () => {
  const r = await checkPendingChange(cpfp, pendingParent([parent], change), funding.scriptHex, node());
  assert.deepEqual(r, { indexed: { outpoint: change, known: true, rows: [] }, parent: "parent" });
});

test("pending change: everything else stays unknown", async () => {
  await refused("not a cpfp", request({ funding: change }));
  await refused("no parent", cpfp, null);
  await refused("parent confirmed", cpfp, pendingParent([{ ...parent, state: "confirmed" }], change));
  await refused("an item output, never the change", request({ kind: "cpfp", items: [], funding: `${txid}:0` }), { ...parent, change: `${txid}:0` });
  await refused("no holder pass recorded", cpfp, { ...parent, holderPsbtSha256: undefined });
  await refused("raw not recorded", cpfp, { ...parent, rawtx: undefined });
  await refused("raw and its sha256 disagree", cpfp, { ...parent, rawtxSha256: "33".repeat(32) });
  await refused("other txid recorded", cpfp, { ...parent, txid: "44".repeat(32) });
  await refused("not in the mempool", cpfp, parent, node({ inMempool: async () => false }));
  await refused("the node serves other bytes", cpfp, parent, node({ rawHex: async () => rawtx.slice(0, -2) + "01" }));
  await refused("the node has nothing", cpfp, parent, node({ rawHex: async () => null }));
  const wrongScript = { ...parentTx, outputs: [parentTx.outputs[0], parentTx.outputs[1], { value: 500_000n, script: hexToBytes(holder.scriptHex) }] };
  const raw2 = bytesToHex(serializeTx(wrongScript));
  const t2 = txidOfRaw(wrongScript);
  await refused("change not at the funding address", request({ kind: "cpfp", items: [], funding: `${t2}:2` }), { ...parent, change: `${t2}:2`, txid: t2, rawtx: raw2, rawtxSha256: sha256Hex(hexToBytes(raw2)) }, node({ inMempool: async () => true, rawHex: async () => raw2 }));
  assert.equal(pendingParent([parent, { ...parent, sendId: "twin" }], change), null, "two sends claim the change: none");
});

test("cpfp plan: P14 and P18 pass only with the checked pending change", () => {
  const view = { sentItem: () => null, liveItem: () => null, liveFunding: () => null, pendingChange: (o: string) => (o === change ? { sendId: "parent", state: "broadcast" } : null) };
  const base = facts({ funding: { ...facts().funding, confirmations: 0 }, fundingIndexed: { outpoint: change, known: false, rows: [] } });
  const without = planTransfer(cpfp, base, policy(), view);
  assert.equal(without.ok, false);
  assert.ok(without.problems.some((p) => p.code === "P14" && !p.warning), JSON.stringify(without.problems));
  const withPending = planTransfer(cpfp, { ...base, fundingPendingChange: { indexed: { outpoint: change, known: true, rows: [] }, parent: "parent" } }, policy(), view);
  assert.ok(withPending.ok, JSON.stringify(withPending.problems));
  assert.ok(!withPending.problems.some((p) => p.code === "fifo-no-data"));
  const otherParent = planTransfer(cpfp, { ...base, fundingPendingChange: { indexed: { outpoint: change, known: true, rows: [] }, parent: "someone-else" } }, policy(), view);
  assert.equal(otherParent.ok, false, "a check for another parent does not count");
  const gift = planTransfer(request({ funding: change }), { ...base, fundingPendingChange: { indexed: { outpoint: change, known: true, rows: [] }, parent: "parent" } }, policy(), view);
  assert.equal(gift.ok, false, "only a cpfp may use it");
});
