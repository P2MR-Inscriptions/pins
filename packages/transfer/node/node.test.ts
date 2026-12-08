// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bytesToHex } from "@qbit-oss/protocol";
import { buildEnvelope, parseEnvelopes, revealLeaf } from "../../inscriber/script.ts";
import { indexerTipProblem as original } from "../../sale-engine/signer/sweep.ts";
import { indexerTipProblem as copy } from "../fresh-indexer.ts";
import type { ExplorerTx, ExplorerTxReads } from "../explorer.ts";
import { traceFunding, traceItem } from "../independent.ts";
import { sendIdOf } from "../ledger.ts";
import { holder, holderKey, fundingKey } from "../test/fixture.ts";
import { independentSource, loadBundle, loadPolicy, parseFlags, run, type PolicyFile } from "./cli-transfer.ts";
import { LedgerStore } from "./ledger-store.ts";
import { loginFromConf, rpcAuth } from "./reads-node.ts";
import { resolveCaps } from "../shape.ts";

const here = new URL(".", import.meta.url).pathname;
const root = join(here, "..");

test("the core imports no Node module (browser-safe)", () => {
  for (const file of readdirSync(root).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
    const text = readFileSync(join(root, file), "utf8");
    for (const match of text.matchAll(/from\s+"([^"]+)"/g)) {
      const spec = match[1];
      assert.ok(spec.startsWith("./") || spec.startsWith("@qbit-oss/protocol") || spec.startsWith("@noble/hashes"), `${file} imports ${spec}`);
    }
    assert.doesNotMatch(text, /\bprocess\.|\bBuffer\b|require\(/, `${file} uses a Node global`);
  }
});

test("copy parity: the lock is the sale-engine lock byte for byte", () => {
  const store = readFileSync(join(root, "../sale-engine/signer/store.ts"), "utf8").split("\n").slice(59, 301).join("\n");
  const lock = readFileSync(join(here, "lock.ts"), "utf8");
  const body = lock.slice(lock.indexOf("(begin) ----\n") + "(begin) ----\n".length, lock.indexOf("\n// ---- copied from packages/sale-engine/signer/store.ts (end)"));
  assert.equal(body, store);
});

test("copy parity: indexerTipProblem and the journal", async () => {
  const sweep = readFileSync(join(root, "../sale-engine/signer/sweep.ts"), "utf8");
  const start = sweep.indexOf("export async function indexerTipProblem");
  const end = sweep.indexOf("\n}\n", start) + 3;
  const strip = (s: string) => s.replace(/\s+/g, "");
  const ours = readFileSync(join(root, "fresh-indexer.ts"), "utf8");
  assert.ok(strip(ours).includes(strip(sweep.slice(start, end))));
  const hash = async (h: number) => (h === 5 ? "aa".repeat(32) : "bb".repeat(32));
  for (const tip of [null, { height: 4, hash: "aa".repeat(32) }, { height: 5, hash: "aa".repeat(32) }, { height: 5, hash: "cc".repeat(32) }]) {
    assert.equal(await copy(tip, 5, hash), await original(tip, 5, hash));
  }
  const journal = readFileSync(join(root, "../sale-engine/signer/journal.ts"), "utf8");
  const ourJournal = readFileSync(join(here, "journal.ts"), "utf8");
  for (const line of ["while (written < bytes.length) written += writeSync(this.fd, bytes, written, bytes.length - written);", "ftruncateSync(fd, keep);", "const fd = openSync(path, \"a+\", 0o600);"]) {
    assert.ok(journal.includes(line) && ourJournal.includes(line));
  }
});

const txidOf = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

function planned(requestId: string, funding: string, items: { inscription: string; outpoint: string; recipient: string }[] = []) {
  const unsignedTxid = txidOf(requestId.length + items.length + 40);
  return {
    send: sendIdOf(requestId, unsignedTxid),
    fields: { requestId, requestDigest: "d".repeat(64), sendKind: items.length ? "gift" : "release", items, funding, change: `${unsignedTxid}:${items.length}`, unsignedTxid, psbtSha256: "p".repeat(64), fee: "100", feeRateMilli: "1000" },
    unsignedTxid,
  };
}

test("ledger: chain, gates, void, release by proof, reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const item = { inscription: `${txidOf(1)}i0`, outpoint: `${txidOf(1)}:0`, recipient: "x" };
    let store = LedgerStore.open(dir, { mainnet: true });
    const a = planned("r1", `${txidOf(9)}:0`, [item]);
    store.append(a.send, "planned", a.fields);
    assert.throws(() => store.append(a.send, "signing", { pass: "holder" }), /verified-a/);
    assert.throws(() => store.append(planned("r2", `${txidOf(8)}:0`, [item]).send, "planned", planned("r2", `${txidOf(8)}:0`, [item]).fields), /is in send/);
    assert.throws(() => store.append(planned("r3", `${txidOf(9)}:0`).send, "planned", planned("r3", `${txidOf(9)}:0`).fields), /reserved/);
    assert.equal(store.view().liveItem(item.outpoint)?.sendId, a.send);
    store.append(a.send, "verified-a", { code: "0123456789abcdef", psbtSha256: "p".repeat(64) });
    store.append(a.send, "signing", { pass: "holder" });
    assert.throws(() => store.append(a.send, "voided"), /before the first signing/);
    store.append(a.send, "holder-signed", { psbtSha256: "q".repeat(64) });
    store.append(a.send, "signing", { pass: "funding" });
    const raw = "0200";
    const rawSha = "a2c7b8b0d0a8a7d4c7b8e3a6c6c8f0e5c3e8d8f6b4b2e4c2b9d0a7e6e8b8d6f4";
    assert.throws(() => store.append(a.send, "signed", { txid: a.unsignedTxid, rawtxSha256: rawSha, rawtx: raw }), /rawtxSha256/);
    store.append(a.send, "signed", { txid: a.unsignedTxid, rawtxSha256: "8e6d7d3f1b1c0b2c3be2f7d6e2a0c1c6c4f8b1d8b0e7d6b0b6b4fa4c5c1a3b0f".length === 64 ? sha("0200") : "", rawtx: raw });
    assert.throws(() => store.append(a.send, "broadcast", { txid: a.unsignedTxid }), /verified-b/);
    assert.throws(() => store.append(a.send, "released", { proof: { input: item.outpoint, spentBy: txidOf(7), height: 1, confirmations: 5 } }), /6 confirmations/);
    store.append(a.send, "conflicted", { txid: a.unsignedTxid, spentBy: txidOf(7), input: item.outpoint });
    store.append(a.send, "released", { proof: { input: item.outpoint, spentBy: txidOf(7), height: 1, confirmations: 6 } });
    assert.equal(store.view().liveItem(item.outpoint), null);
    const head = store.head();
    store.close();
    // Reopen replays and keeps the head; a torn last line is cut off.
    appendFileSync(join(dir, "ledger.jsonl"), '{"v":"pins-transfer');
    store = LedgerStore.open(dir, { mainnet: true });
    assert.deepEqual(store.head(), head);
    assert.ok(store.truncated > 0);
    store.close();
    // A changed middle line breaks the chain and refuses to open.
    const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").split("\n");
    lines[1] = lines[1].replace('"0123456789abcdef"', '"fedcba9876543210"');
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n"));
    assert.throws(() => LedgerStore.open(dir, { mainnet: true }), /hash chain/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger: one writer at a time", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const store = LedgerStore.open(dir, { mainnet: false });
    assert.throws(() => LedgerStore.open(dir, { mainnet: false }), /the transfer ledger is in use/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { createHash } from "node:crypto";
function sha(hex: string): string {
  return createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
}

test("CLI: credentials never on the command line; mainnet uses only the traced official explorer", () => {
  assert.throws(() => parseFlags(["plan", "--rpc-user", "u"]), /never taken on the command line/);
  assert.throws(() => parseFlags(["plan", "--rpc-password=p"]), /never taken on the command line/);
  assert.throws(() => rpcAuth({}, "regtest", {}), /missing the RPC login/);
  assert.deepEqual(rpcAuth({}, "regtest", { QBIT_RPC_USER: "u", QBIT_RPC_PASSWORD: "p" }), { user: "u", password: "p" });
  const dir = mkdtempSync(join(tmpdir(), "conf-"));
  try {
    writeFileSync(join(dir, "qbit.conf"), "# x\nrpcuser=alice\nrpcpassword=secret\n");
    assert.deepEqual(loginFromConf(join(dir, "qbit.conf")), { user: "alice", password: "secret" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const pf = (network: "mainnet" | "regtest"): PolicyFile => ({ network, holderKey, fundingKey, allow: [], fundingAllow: [], policy: { allow: [], expectedHeld: [], canaries: [], forbidRecipients: [], minFeeRateMilli: 1000n, caps: resolveCaps(), itemConfirmations: 6, fundingConfirmations: 1, changeFloor: 2855n, mainnet: network === "mainnet" } });
  assert.equal(independentSource({}, pf("mainnet")).source, "official explorer (traced)");
  assert.throws(() => independentSource({ facts: "indexer", "pins-indexer": "http://127.0.0.1:1" }, pf("mainnet")), /only provenance tracing/);
  assert.throws(() => independentSource({ "pins-indexer": "http://127.0.0.1:1" }, pf("mainnet")), /refused on mainnet/);
  assert.throws(() => independentSource({ explorer: "https://example.org" }, pf("mainnet")), /official explorer|explorer is/);
  assert.match(independentSource({ facts: "indexer", "pins-indexer": "http://127.0.0.1:1", explorer: "http://127.0.0.1:2" }, pf("regtest")).source, /indexer/);
});

test("verify-psbt --bundle: request and PSBT from the bundle, policy only from the operator's file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bundle-"));
  try {
    const pf: PolicyFile = { network: "regtest", holderKey, fundingKey, allow: [], fundingAllow: [], policy: { allow: [], expectedHeld: [], canaries: [], forbidRecipients: [], minFeeRateMilli: 1000n, caps: resolveCaps(), itemConfirmations: 6, fundingConfirmations: 1, changeFloor: 2855n, mainnet: false } };
    const request = { requestId: "r1", network: "regtest", kind: "gift", items: [{ outpoint: `${"11".repeat(32)}:0`, inscription: `${"22".repeat(32)}i0`, recipient: "qbrt1x" }], funding: `${"33".repeat(32)}:1`, feeRateMilli: "1000" };
    const write = (name: string, value: unknown) => {
      writeFileSync(join(dir, name), JSON.stringify(value));
      return join(dir, name);
    };
    const good = write("good.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey, maxFee: "disabled" }, request, psbt: "70736274ff" });
    const loaded = loadBundle(good, pf);
    assert.equal(loaded.request.holderKey, holderKey);
    assert.equal(loaded.request.fundingKey, fundingKey);
    assert.equal(loaded.request.feeRateMilli, 1000n);
    assert.equal(bytesToHex(loaded.psbt), "70736274ff");
    assert.throws(() => loadBundle(write("k.json", { kind: "x", policy: {}, request, psbt: "00" }), pf), /not a pins-transfer-bundle/);
    assert.throws(() => loadBundle(write("h.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey: fundingKey, fundingKey }, request, psbt: "00" }), pf), /holderKey does not match/);
    assert.throws(() => loadBundle(write("f.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey: holderKey }, request, psbt: "00" }), pf), /fundingKey does not match/);
    assert.throws(() => loadBundle(write("n.json", { kind: "pins-transfer-bundle/1", policy: { network: "mainnet", holderKey, fundingKey }, request, psbt: "00" }), pf), /network does not match/);
    assert.throws(() => loadBundle(write("p.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey }, request, psbt: "zz" }), pf), /no PSBT/);
    const policyFile = write("policy.json", { network: "regtest", holderKey, fundingKey });
    assert.equal(loadPolicy(policyFile).policy.changeFloor, 2855n);
    await assert.rejects(run(["verify-psbt", "--stage", "a", "--policy", policyFile, "--bundle", good, "--request", good], () => {}), /not both/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A tiny in-memory explorer for the trace. */
function fakeExplorer(txs: ExplorerTx[], spends: Record<string, { txid: string; vin: number }>): ExplorerTxReads {
  return {
    tx: async (txid) => txs.find((t) => t.txid === txid) ?? null,
    outspend: async (txid, vout) => {
      const s = spends[`${txid}:${vout}`];
      return s ? { spent: true, txid: s.txid, vin: s.vin, status: { confirmed: true } } : { spent: false };
    },
  };
}

test("trace: reveal envelope, FIFO hops, offset 0, sole occupant, funding ancestry", async () => {
  const envelope = buildEnvelope([{ tag: 1, value: new TextEncoder().encode("image/png") }], new Uint8Array([1, 2, 3]));
  const leaf = revealLeaf(holder.key, [envelope]);
  const script = holder.scriptHex;
  const reveal: ExplorerTx = { txid: txidOf(0x21), vin: [{ txid: txidOf(0x20), vout: 0, prevout: { value: 10_000, scriptpubkey: script }, witness: ["00", bytesToHex(leaf), "c0"] }], vout: [{ value: 10_000, scriptpubkey: script }], status: { confirmed: true, block_height: 1 } };
  const hop: ExplorerTx = {
    txid: txidOf(0x22),
    vin: [
      { txid: reveal.txid, vout: 0, prevout: { value: 10_000, scriptpubkey: script } },
      { txid: txidOf(0x30), vout: 0, prevout: { value: 50_000, scriptpubkey: "fund" } },
    ],
    vout: [{ value: 10_000, scriptpubkey: script }, { value: 49_000, scriptpubkey: "fund" }],
    status: { confirmed: true, block_height: 2 },
  };
  const row = { inscription: `${reveal.txid}i0`, outpoint: `${hop.txid}:0`, contentType: "image/png", value: 10_000n };
  const ok = await traceItem(row, fakeExplorer([reveal, hop], { [`${reveal.txid}:0`]: { txid: hop.txid, vin: 0 } }), (s) => parseEnvelopes(s));
  assert.ok(ok.ok, ok.ok ? "" : ok.reason);
  if (ok.ok) assert.equal(ok.fact.contentType, "image/png");
  // Expected elsewhere.
  const moved = await traceItem({ ...row, outpoint: `${reveal.txid}:0` }, fakeExplorer([reveal, hop], { [`${reveal.txid}:0`]: { txid: hop.txid, vin: 0 } }), (s) => parseEnvelopes(s));
  assert.equal(moved.ok, false);
  // A hop where the item lands at a non-zero offset (funding first): refused.
  const shifted: ExplorerTx = { ...hop, vin: [hop.vin[1], hop.vin[0]], vout: [{ value: 59_000, scriptpubkey: script }] };
  const bad = await traceItem({ ...row, outpoint: `${shifted.txid}:0` }, fakeExplorer([reveal, shifted], { [`${reveal.txid}:0`]: { txid: shifted.txid, vin: 1 } }), (s) => parseEnvelopes(s));
  assert.equal(bad.ok, false);
  // No such envelope.
  const none = await traceItem({ ...row, inscription: `${reveal.txid}i1` }, fakeExplorer([reveal, hop], {}), (s) => parseEnvelopes(s));
  assert.equal(none.ok, false);
  // Funding: allow-listed, or the change of a recorded send back to an allow-listed coin.
  const fundingTx: ExplorerTx = { txid: txidOf(0x40), vin: [{ txid: txidOf(0x41), vout: 0, prevout: { value: 10_000, scriptpubkey: script } }, { txid: txidOf(0x30), vout: 0, prevout: { value: 50_000, scriptpubkey: "fund" } }], vout: [{ value: 10_000, scriptpubkey: "r" }, { value: 49_000, scriptpubkey: "fund" }], status: { confirmed: true } };
  const reads = fakeExplorer([fundingTx], {});
  assert.equal(await traceFunding(`${txidOf(0x30)}:0`, new Set([`${txidOf(0x30)}:0`]), new Map(), reads), null);
  const change = new Map([[`${fundingTx.txid}:1`, { funding: `${txidOf(0x30)}:0`, items: 1 }]]);
  assert.equal(await traceFunding(`${fundingTx.txid}:1`, new Set([`${txidOf(0x30)}:0`]), change, reads), null);
  assert.match(String(await traceFunding(`${fundingTx.txid}:1`, new Set(), change, reads)), /neither/);
  assert.match(String(await traceFunding(`${txidOf(0x50)}:0`, new Set([`${txidOf(0x30)}:0`]), new Map(), reads)), /neither/);
});
