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
import { parseTransaction } from "../../indexer/chain.ts";
import type { ExplorerTxReads } from "../explorer.ts";
import { traceFunding, traceItem } from "../independent.ts";
import { initialOffset, leafScript } from "../indexer-rules.ts";
import { sendIdOf } from "../ledger.ts";
import { parseRawTx, serializeTx, txidOfRaw, type RawTx } from "../rawtx.ts";
import { funding, holder, holderKey, fundingKey } from "../test/fixture.ts";
import { initOperator, loadOperator, makeVerdict, parseVerdict, verdictValid } from "./attest.ts";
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
  const store = readFileSync(join(root, "../sale-engine/signer/store.ts"), "utf8");
  const lock = readFileSync(join(here, "lock.ts"), "utf8");
  const body = lock.slice(lock.indexOf("(begin) ----\n") + "(begin) ----\n".length, lock.indexOf("\n// ---- copied from packages/sale-engine/signer/store.ts (end)"));
  const start = store.indexOf(body.split("\n")[0]);
  assert.ok(start >= 0);
  assert.equal(store.slice(start, start + body.length), body);
});

test("copy parity: leaf script and pointer rules are the indexer's, byte for byte", () => {
  const ours = readFileSync(join(root, "indexer-rules.ts"), "utf8");
  const copied = (name: string) => {
    const from = ours.indexOf(`(${name}).\n`) + `(${name}).\n`.length;
    return ours.slice(from, ours.indexOf("\n// End of copy.", from));
  };
  const chain = readFileSync(join(root, "../indexer/chain.ts"), "utf8");
  const pins = readFileSync(join(root, "../indexer/pins.ts"), "utf8");
  assert.ok(chain.includes(copied("leafScript")), "leafScript differs from packages/indexer/chain.ts");
  assert.ok(pins.includes(copied("readPointer")), "readPointer differs from packages/indexer/pins.ts");
  // Behavior: an annex is stripped, a reserved leaf version is no P2MR Inscription, an empty pointer is 0.
  const s = new Uint8Array([0xaa]);
  assert.deepEqual(leafScript([new Uint8Array([1]), s, new Uint8Array([0xc0]), new Uint8Array([0x50, 1])]), s);
  assert.equal(leafScript([new Uint8Array([1]), s, new Uint8Array([0xc2])]), undefined);
  assert.equal(initialOffset(new Uint8Array([]), 7n, 100n), 0n);
  assert.equal(initialOffset(new Uint8Array([5, 0]), 7n, 100n), 5n);
  assert.equal(initialOffset(new Uint8Array([200]), 7n, 100n), 7n);
  assert.equal(initialOffset(new Uint8Array(9), 7n, 100n), 7n);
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
const hexBytes = (h: string) => Uint8Array.from((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const sha = (hex: string) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");

function regtestPolicyFile(dir: string, over: Record<string, unknown> = {}): string {
  const path = join(dir, `policy-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(path, JSON.stringify({ network: "regtest", holderKey, fundingKey, recordTxids: ["7".repeat(64)], ...over }));
  return path;
}

test("raw transactions: the parser matches the indexer's and the txid is computed, not taken", () => {
  const tx = { version: 2, locktime: 0, inputs: [{ txid: txidOf(1), vout: 3, script: new Uint8Array(), sequence: 0xfffffffd, witness: [new Uint8Array([1, 2]), new Uint8Array([0xc0])] }], outputs: [{ value: 12_345n, script: hexBytes(holder.scriptHex) }] };
  const bytes = serializeTx(tx);
  const ours = parseRawTx(bytes);
  const theirs = parseTransaction(bytes);
  assert.equal(ours.txid, txidOfRaw(tx));
  assert.equal(theirs.inputs[0].prevTxid, ours.inputs[0].txid);
  assert.equal(theirs.inputs[0].prevVout, ours.inputs[0].vout);
  assert.deepEqual(theirs.inputs[0].witness.map((w) => bytesToHex(w)), ours.inputs[0].witness.map((w) => bytesToHex(w)));
  assert.equal(theirs.outputs[0].value, ours.outputs[0].value);
  assert.throws(() => parseRawTx(Uint8Array.from([...bytes, 0])), /trailing/);
});

test("ledger: network first, gates, verdicts, every state, release by proof, reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const item = { inscription: `${txidOf(1)}i0`, outpoint: `${txidOf(1)}:0`, recipient: "x" };
    let store = LedgerStore.open(dir, { network: "mainnet" });
    assert.equal(store.head().seq, 0);
    const a = planned("r1", `${txidOf(9)}:0`, [item]);
    store.append(a.send, "planned", a.fields);
    assert.equal(store.send(a.send)!.plannedSeq, 1);
    assert.throws(() => store.append(a.send, "signing", { pass: "holder" }), /verified-a/);
    assert.throws(() => store.append(planned("r2", `${txidOf(8)}:0`, [item]).send, "planned", planned("r2", `${txidOf(8)}:0`, [item]).fields), /is in send/);
    assert.throws(() => store.append(planned("r3", `${txidOf(9)}:0`).send, "planned", planned("r3", `${txidOf(9)}:0`).fields), /reserved/);
    assert.throws(() => store.append(a.send, "verified-a", { verdict: "v", psbtSha256: "e".repeat(64) }), /another PSBT/);
    store.append(a.send, "verified-a", { verdict: "a1.verdict", psbtSha256: "f".repeat(64) });
    store.append(a.send, "signing", { pass: "holder" });
    assert.throws(() => store.append(a.send, "voided"), /before the first signing/);
    store.append(a.send, "holder-signed", { psbtSha256: "c".repeat(64) });
    store.append(a.send, "signing", { pass: "funding" });
    // --releases and --accelerates must name a fitting send.
    const rel = (id: string, funding: string, extra: Record<string, unknown>) => ({ ...planned(id, funding).fields, sendKind: "release", ...extra });
    assert.throws(() => store.check(planned("rx", `${txidOf(9)}:0`).send, "planned", rel("rx", `${txidOf(9)}:0`, { releases: "nope" })), /not in the ledger/);
    assert.throws(() => store.check(planned("ry", `${txidOf(7)}:0`).send, "planned", rel("ry", `${txidOf(7)}:0`, { releases: a.send })), /must spend its funding coin/);
    const giftZ = planned("rz", `${txidOf(7)}:0`, [{ ...item, inscription: `${txidOf(5)}i0`, outpoint: `${txidOf(5)}:0` }]);
    assert.throws(() => store.check(giftZ.send, "planned", { ...giftZ.fields, releases: a.send }), /only a release send/);
    assert.throws(() => store.check(planned("rw", `${txidOf(7)}:0`).send, "planned", { ...planned("rw", `${txidOf(7)}:0`).fields, sendKind: "cpfp", accelerates: a.send }), /must spend its change/);
    assert.throws(() => store.append(a.send, "signed", { txid: a.unsignedTxid, rawtxSha256: "0".repeat(64), rawtx: "0200" }), /rawtxSha256/);
    store.append(a.send, "signed", { txid: a.unsignedTxid, rawtxSha256: sha("0200"), rawtx: "0200" });
    assert.throws(() => store.check(a.send, "broadcast", { txid: a.unsignedTxid }), /verified-b/);
    store.append(a.send, "verified-b", { verdict: "b5.verdict", txid: a.unsignedTxid, rawtxSha256: sha("0200") });
    store.append(a.send, "broadcast", { txid: a.unsignedTxid });
    store.append(a.send, "seen", { txid: a.unsignedTxid });
    store.append(a.send, "confirmed", { txid: a.unsignedTxid, height: 10, blockHash: "1".repeat(64) });
    assert.throws(() => store.append(a.send, "final", { txid: a.unsignedTxid, height: 10, blockHash: "2".repeat(64), confirmations: 6 }), /another block/);
    assert.throws(() => store.append(a.send, "final", { txid: a.unsignedTxid, height: 10, blockHash: "1".repeat(64), confirmations: 5 }), /6 confirmations/);
    store.append(a.send, "reorged", { blockHash: "1".repeat(64) });
    store.append(a.send, "conflicted", { input: item.outpoint, spentBy: "another transaction" });
    store.append(a.send, "seen", { txid: a.unsignedTxid });
    store.append(a.send, "parent-missing", { input: `${txidOf(9)}:0` });
    store.append(a.send, "confirmed", { txid: a.unsignedTxid, height: 11, blockHash: "3".repeat(64) });
    store.append(a.send, "final", { txid: a.unsignedTxid, height: 11, blockHash: "3".repeat(64), confirmations: 6 });
    assert.equal(store.view().sentItem(item.outpoint), a.unsignedTxid);
    // A second send: conflicted, then released by a 6-deep spend of one of its inputs.
    const b = planned("r4", `${txidOf(7)}:0`);
    store.append(b.send, "planned", b.fields);
    store.append(b.send, "voided");
    assert.throws(() => store.append(b.send, "released", { proof: { input: `${txidOf(7)}:0`, spentBy: txidOf(6), height: 1, confirmations: 6 } }), /cannot be released/);
    const c = planned("r5", `${txidOf(5)}:0`);
    store.append(c.send, "planned", c.fields);
    store.append(c.send, "verified-a", { verdict: "a9.verdict", psbtSha256: "f".repeat(64) });
    store.append(c.send, "signing", { pass: "funding" });
    assert.throws(() => store.append(c.send, "released", { proof: { input: `${txidOf(5)}:0`, spentBy: txidOf(6), height: 1, confirmations: 5 } }), /6 confirmations/);
    store.append(c.send, "released", { proof: { input: `${txidOf(5)}:0`, spentBy: txidOf(6), height: 1, confirmations: 6 } });
    const head = store.head();
    store.close();
    // Reopen replays and keeps the head; a torn last line is cut off and reported.
    appendFileSync(join(dir, "ledger.jsonl"), '{"v":"pins-transfer');
    const logged: string[] = [];
    store = LedgerStore.open(dir, { network: "mainnet", log: (l) => logged.push(l) });
    assert.deepEqual(store.head(), head);
    assert.match(logged.join("\n"), /WARNING: the ledger's last line was torn/);
    store.close();
    // The network is the ledger's own: another network is refused, and status reads it from the ledger.
    assert.throws(() => LedgerStore.open(dir, { network: "testnet4" }), /this ledger is for mainnet, not testnet4/);
    store = LedgerStore.open(dir, {});
    assert.equal(store.mainnet, true);
    store.close();
    // A changed middle line breaks the chain and refuses to open.
    const lines = readFileSync(join(dir, "ledger.jsonl"), "utf8").split("\n");
    const at = lines.findIndex((l) => l.includes('"a1.verdict"'));
    lines[at] = lines[at].replace('"a1.verdict"', '"a2.verdict"');
    writeFileSync(join(dir, "ledger.jsonl"), lines.join("\n"));
    assert.throws(() => LedgerStore.open(dir, { network: "mainnet" }), /hash chain/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger: testnet has no gates, but one writer at a time", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const store = LedgerStore.open(dir, { network: "regtest" });
    const a = planned("r1", `${txidOf(9)}:0`);
    store.append(a.send, "planned", a.fields);
    store.append(a.send, "signing", { pass: "funding" });
    assert.throws(() => LedgerStore.open(dir, { network: "regtest" }), /the transfer ledger is in use/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attestation: only the operator's key makes a verdict, and it binds every field", () => {
  const dir = mkdtempSync(join(tmpdir(), "operator-"));
  try {
    const key = initOperator(join(dir, "op"), "a".repeat(64), "mainnet");
    assert.throws(() => initOperator(join(dir, "op"), "a".repeat(64), "mainnet"), /already set up/);
    const op = loadOperator(join(dir, "op"));
    assert.equal(op.publicKeyHex, key);
    const fields = { stage: "a" as const, network: "mainnet", subject: "1".repeat(64), policyDigest: "a".repeat(64), requestDigest: "2".repeat(64), headHash: "3".repeat(64) };
    const verdict = makeVerdict(op.privateKey, fields, 4);
    const parsed = parseVerdict(verdict);
    assert.equal(parsed.headSeq, 4);
    assert.ok(verdictValid(key, fields, parsed.signature));
    for (const change of [{ subject: "4".repeat(64) }, { policyDigest: "b".repeat(64) }, { requestDigest: "5".repeat(64) }, { headHash: "6".repeat(64) }, { stage: "b" as const }, { network: "testnet4" }]) {
      assert.equal(verdictValid(key, { ...fields, ...change }, parsed.signature), false, JSON.stringify(change));
    }
    const other = initOperator(join(dir, "other"), "a".repeat(64), "mainnet");
    assert.equal(verdictValid(other, fields, parsed.signature), false);
    assert.throws(() => parseVerdict("0123 4567 89ab cdef"), /not a verdict/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: credentials never on the command line; policy floors; mainnet uses only the traced official explorer", () => {
  assert.throws(() => parseFlags(["plan", "--rpc-user", "u"]), /never taken on the command line/);
  assert.throws(() => parseFlags(["plan", "--rpc-password=p"]), /never taken on the command line/);
  for (const bad of [["--rpcuser", "u"], ["--rpc_password", "p"], ["--rpc-auth", "u:p"], ["--rpc-cookie", "c"], [`${"--RPCPASSWORD"}=p`], ["--rpc-pass", "p"], ["--rpc", "http://u:p@127.0.0.1:1/"]]) {
    assert.throws(() => parseFlags(["plan", ...bad]), /never taken on the command line/, bad.join(" "));
  }
  assert.throws(() => parseFlags(["plan", `${"-rpcpassword"}=hunter2`]), (e: Error) => /not shown/.test(e.message) && !e.message.includes("hunter2"));
  assert.doesNotThrow(() => parseFlags(["plan", "--rpc", "http://127.0.0.1:1/", "--rpc-cookie-file", "/x", "--rpc-datadir", "/d", "--rpc-conf", "/c"]));
  assert.throws(() => rpcAuth({}, "regtest", {}), /missing the RPC login/);
  assert.deepEqual(rpcAuth({}, "regtest", { QBIT_RPC_USER: "u", QBIT_RPC_PASSWORD: "p" }), { user: "u", password: "p" });
  const dir = mkdtempSync(join(tmpdir(), "conf-"));
  try {
    writeFileSync(join(dir, "qbit.conf"), `# x\nrpcuser=alice\n${"rpcpassword"}=secret\n`);
    assert.deepEqual(loginFromConf(join(dir, "qbit.conf")), { user: "alice", password: "secret" });
    // Fee caps: "disabled" only off mainnet; mainnet floors; recordTxids required; the digest leaves out the attestation key.
    assert.throws(() => loadPolicy(regtestPolicyFile(dir, { network: "mainnet", maxFee: "disabled" })), /cannot be disabled/);
    assert.throws(() => loadPolicy(regtestPolicyFile(dir, { network: "mainnet", maxFeeRateMilli: "disabled" })), /cannot be disabled/);
    assert.equal(loadPolicy(regtestPolicyFile(dir, { maxFee: "disabled" })).policy.caps.maxFee, "disabled");
    assert.throws(() => loadPolicy(regtestPolicyFile(dir, { network: "mainnet", itemConfirmations: 2 })), /at least 6/);
    assert.throws(() => loadPolicy(regtestPolicyFile(dir, { recordTxids: [] })), /recordTxids/);
    assert.equal(loadPolicy(regtestPolicyFile(dir)).digest, loadPolicy(regtestPolicyFile(dir, { attestationKey: "9".repeat(64) })).digest);
    assert.notEqual(loadPolicy(regtestPolicyFile(dir)).digest, loadPolicy(regtestPolicyFile(dir, { coldAddress: "x" })).digest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const pf = (network: "mainnet" | "regtest"): PolicyFile => ({ network, holderKey, fundingKey, allow: [], fundingAllow: [], digest: "0".repeat(64), policy: { allow: [], expectedHeld: [], canaries: [], forbidRecipients: [], minFeeRateMilli: 1000n, caps: resolveCaps(), itemConfirmations: 6, fundingConfirmations: 1, changeFloor: 2855n, mainnet: network === "mainnet" } });
  assert.equal(independentSource({}, pf("mainnet")).source, "official explorer (traced)");
  assert.throws(() => independentSource({ facts: "indexer", "pins-indexer": "http://127.0.0.1:1" }, pf("mainnet")), /only provenance tracing/);
  assert.throws(() => independentSource({ "pins-indexer": "http://127.0.0.1:1" }, pf("mainnet")), /refused on mainnet/);
  assert.throws(() => independentSource({ explorer: "https://example.org" }, pf("mainnet")), /official explorer|explorer is/);
  assert.match(independentSource({ facts: "indexer", "pins-indexer": "http://127.0.0.1:1", explorer: "http://127.0.0.1:2" }, pf("regtest")).source, /indexer/);
});

test("verify-psbt --bundle: request and PSBT from the bundle, policy only from the operator's file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bundle-"));
  try {
    const policyFile = regtestPolicyFile(dir);
    const pf = loadPolicy(policyFile);
    assert.throws(() => loadPolicy(regtestPolicyFile(dir, { allowSameAccountFunding: true })), /library-only/);
    assert.throws(() => loadPolicy(regtestPolicyFile(dir, { allowSameAccountFunding: false })), /library-only/);
    const request = { requestId: "r1", network: "regtest", kind: "gift", items: [{ outpoint: `${"11".repeat(32)}:0`, inscription: `${"22".repeat(32)}i0`, recipient: "qbrt1x" }], funding: `${"33".repeat(32)}:1`, feeRateMilli: "1000" };
    const write = (name: string, value: unknown) => {
      writeFileSync(join(dir, name), JSON.stringify(value));
      return join(dir, name);
    };
    const good = write("good.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey, maxFee: "disabled" }, request, psbt: "70736274ff" });
    const loaded = loadBundle(good, pf);
    assert.equal(loaded.request.holderKey, holderKey);
    assert.equal(loaded.request.feeRateMilli, 1000n);
    assert.equal(bytesToHex(loaded.psbt), "70736274ff");
    assert.equal(pf.policy.changeFloor, 2855n);
    assert.throws(() => loadBundle(write("k.json", { kind: "x", policy: {}, request, psbt: "00" }), pf), /not a pins-transfer-bundle/);
    assert.throws(() => loadBundle(write("h.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey: fundingKey, fundingKey }, request, psbt: "00" }), pf), /holderKey does not match/);
    assert.throws(() => loadBundle(write("n.json", { kind: "pins-transfer-bundle/1", policy: { network: "mainnet", holderKey, fundingKey }, request, psbt: "00" }), pf), /network does not match/);
    assert.throws(() => loadBundle(write("p.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey }, request, psbt: "zz" }), pf), /no PSBT/);
    // The operator's computer: the pinned policy digest, a ledger head, and local override flags.
    await run(["verify-psbt", "init", "--config", join(dir, "op"), "--policy", policyFile], () => {});
    const base = ["verify-psbt", "--config", join(dir, "op"), "--stage", "a", "--ledger-head", `1:${"a".repeat(64)}`, "--explorer", "http://127.0.0.1:9"];
    await assert.rejects(run([...base, "--policy", regtestPolicyFile(dir, { coldAddress: "x" }), "--bundle", good], () => {}), /not the one pinned at setup/);
    await assert.rejects(run([...base, "--policy", policyFile, "--bundle", good, "--request", good], () => {}), /not both/);
    const dup = write("dup.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey }, request: { ...request, acceptDuplicateRecipients: true }, psbt: "70736274ff" });
    await assert.rejects(run([...base, "--policy", policyFile, "--bundle", dup], () => {}), /--accept-duplicates/);
    const move = write("move.json", { kind: "pins-transfer-bundle/1", policy: { network: "regtest", holderKey, fundingKey }, request: { ...request, kind: "move" }, psbt: "70736274ff" });
    await assert.rejects(run([...base, "--policy", policyFile, "--bundle", move], () => {}), /--allow-move/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A tiny in-memory explorer over raw transactions. `lie` replaces answers. */
function fakeExplorer(txs: RawTx[], lie: { outspend?: Record<string, { txid: string; vin: number }>; bytes?: Record<string, string> } = {}): ExplorerTxReads {
  const byId = new Map(txs.map((t) => [t.txid, t]));
  return {
    raw: async (txid) => {
      if (lie.bytes?.[txid]) return parseRawTxFor(txid, lie.bytes[txid]);
      return byId.get(txid) ?? null;
    },
    status: async () => ({ confirmed: true, block_height: 1 }),
    outspend: async (txid, vout) => {
      const forced = lie.outspend?.[`${txid}:${vout}`];
      if (forced) return { spent: true, ...forced, status: { confirmed: true } };
      for (const t of txs) {
        const vin = t.inputs.findIndex((i) => i.txid === txid && i.vout === vout);
        if (vin >= 0) return { spent: true, txid: t.txid, vin, status: { confirmed: true } };
      }
      return { spent: false };
    },
  };
}

function parseRawTxFor(txid: string, hex: string): RawTx {
  const tx = parseRawTx(hexBytes(hex));
  if (tx.txid !== txid) throw new Error(`the bytes served for ${txid} hash to ${tx.txid}`);
  return tx;
}

function mk(inputs: { txid: string; vout: number; witness?: Uint8Array[] }[], outputs: { value: bigint; script: string }[]): RawTx {
  const tx = { version: 2, locktime: 0, inputs: inputs.map((i) => ({ txid: i.txid, vout: i.vout, script: new Uint8Array(), sequence: 0xfffffffd, witness: i.witness ?? [] })), outputs: outputs.map((o) => ({ value: o.value, script: hexBytes(o.script) })) };
  return { ...tx, txid: txidOfRaw(tx) };
}

test("trace: raw bytes only, envelopes at every hop, checked outspends, offset 0, funding ancestry", async () => {
  const decode = (s: Uint8Array) => parseEnvelopes(s);
  const H = holder.scriptHex;
  const F = funding.scriptHex;
  const envelope = buildEnvelope([{ tag: 1, value: new TextEncoder().encode("image/png") }], new Uint8Array([1, 2, 3]));
  const leaf = revealLeaf(holder.key, [envelope]);
  const commit = mk([{ txid: txidOf(0x20), vout: 0 }], [{ value: 10_000n, script: H }]);
  const seed = mk([{ txid: txidOf(0x31), vout: 0 }], [{ value: 60_000n, script: F }]);
  const fund0 = mk([{ txid: seed.txid, vout: 0 }], [{ value: 50_000n, script: F }]);
  const reveal = mk([{ txid: commit.txid, vout: 0, witness: [new Uint8Array([0]), leaf, new Uint8Array([0xc0])] }], [{ value: 10_000n, script: H }]);
  const hop = mk([{ txid: reveal.txid, vout: 0 }, { txid: fund0.txid, vout: 0 }], [{ value: 10_000n, script: H }, { value: 49_000n, script: F }]);
  const all = [seed, commit, fund0, reveal, hop];
  const row = { inscription: `${reveal.txid}i0`, outpoint: `${hop.txid}:0`, contentType: "image/png", value: 10_000n };
  const ok = await traceItem(row, fakeExplorer(all), decode);
  assert.ok(ok.ok, ok.ok ? "" : ok.reason);
  if (ok.ok) assert.equal(ok.fact.contentType, "image/png");
  const reason = async (r: typeof row, reads: ExplorerTxReads) => {
    const t = await traceItem(r, reads, decode);
    return t.ok ? "ok" : t.reason;
  };
  assert.match(await reason({ ...row, outpoint: `${reveal.txid}:0` }, fakeExplorer(all)), /is at .*, not/);
  // The item lands at a non-zero offset (funding first).
  const shifted = mk([{ txid: fund0.txid, vout: 0 }, { txid: reveal.txid, vout: 0 }], [{ value: 55_000n, script: H }, { value: 4_000n, script: H }]);
  assert.match(await reason({ ...row, outpoint: `${shifted.txid}:0` }, fakeExplorer([seed, commit, fund0, reveal, shifted])), /also takes bits of input 0/);
  const alone = mk([{ txid: reveal.txid, vout: 0 }], [{ value: 3_000n, script: H }, { value: 6_000n, script: H }]);
  assert.match(await reason({ ...row, outpoint: `${alone.txid}:0` }, fakeExplorer([commit, reveal, alone])), /ok/);
  // A hop that reveals a new envelope fails closed.
  const fundCommit = mk([{ txid: txidOf(0x32), vout: 0 }], [{ value: 50_000n, script: H }]);
  const other = mk([{ txid: reveal.txid, vout: 0 }, { txid: fundCommit.txid, vout: 0, witness: [new Uint8Array([0]), leaf, new Uint8Array([0xc0])] }], [{ value: 10_000n, script: H }, { value: 49_000n, script: F }]);
  assert.match(await reason({ ...row, outpoint: `${other.txid}:0` }, fakeExplorer([commit, fundCommit, reveal, other])), /reveals a P2MR Inscription/);
  // A lying outspend (wrong input index) and bytes that do not hash to the txid are caught.
  assert.match(await reason(row, fakeExplorer(all, { outspend: { [`${reveal.txid}:0`]: { txid: hop.txid, vin: 1 } } })), /does not/);
  const forged = serializeTx({ ...hop, outputs: [{ value: 10_000n, script: hexBytes(F) }, hop.outputs[1]] });
  await assert.rejects(traceItem(row, fakeExplorer(all, { bytes: { [hop.txid]: bytesToHex(forged) } }), decode), /hash to/);
  // An annex after the control block still reveals (as in the indexer); a reserved leaf version does not.
  const annexed = mk([{ txid: commit.txid, vout: 0, witness: [new Uint8Array([0]), leaf, new Uint8Array([0xc0]), new Uint8Array([0x50])] }], [{ value: 10_000n, script: H }]);
  assert.match(await reason({ ...row, inscription: `${annexed.txid}i0`, outpoint: `${annexed.txid}:0` }, fakeExplorer([commit, annexed])), /ok/);
  const reserved = mk([{ txid: commit.txid, vout: 0, witness: [new Uint8Array([0]), leaf, new Uint8Array([0xc2])] }], [{ value: 10_000n, script: H }]);
  assert.match(await reason({ ...row, inscription: `${reserved.txid}i0`, outpoint: `${reserved.txid}:0` }, fakeExplorer([commit, reserved])), /no envelope/);
  assert.match(await reason({ ...row, inscription: `${reveal.txid}i1` }, fakeExplorer(all)), /no envelope 1/);
  // Funding: allow-listed, or the change of a recorded send back to an allow-listed coin, with no envelope anywhere.
  const reads = fakeExplorer(all);
  const root = `${fund0.txid}:0`;
  assert.equal(await traceFunding(root, new Set([root]), new Map(), reads, decode), null);
  const change = new Map([[`${hop.txid}:1`, { funding: root, items: 1 }]]);
  assert.equal(await traceFunding(`${hop.txid}:1`, new Set([root]), change, reads, decode), null);
  assert.match(String(await traceFunding(`${hop.txid}:1`, new Set(), change, reads, decode)), /neither/);
  const dirty = new Map([[`${other.txid}:1`, { funding: `${fundCommit.txid}:0`, items: 1 }]]);
  assert.match(String(await traceFunding(`${other.txid}:1`, new Set([`${fundCommit.txid}:0`]), dirty, fakeExplorer([commit, fundCommit, reveal, other]), decode)), /reveals a P2MR Inscription/);
});

function planned(requestId: string, fundingCoin: string, items: { inscription: string; outpoint: string; recipient: string }[] = []) {
  const unsignedTxid = txidOf(requestId.length + items.length + 40 + requestId.charCodeAt(1));
  return {
    send: sendIdOf(requestId, unsignedTxid),
    fields: { requestId, requestDigest: "d".repeat(64), sendKind: items.length ? "gift" : "release", items, funding: fundingCoin, change: `${unsignedTxid}:${items.length}`, unsignedTxid, psbtSha256: "f".repeat(64), fee: "100", feeRateMilli: "1000" },
    unsignedTxid,
  };
}

import { createHash } from "node:crypto";

test("replanView: planning a request again leaves out the send itself and the one send a release replaces, and nothing else", { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "replan-view-"));
  let store: LedgerStore | undefined;
  try {
    store = LedgerStore.open(dir, { network: "regtest" });
    const itemG = { inscription: txidOf(1) + "i0", outpoint: txidOf(1) + ":0", recipient: "x" };
    const itemH = { inscription: txidOf(2) + "i0", outpoint: txidOf(2) + ":0", recipient: "x" };
    const coinF = txidOf(10) + ":0";
    const coinS = txidOf(12) + ":0";
    // G: a gift in the mempool. R: the release that replaces it (same coin). C: a cpfp of G's change. S: a stand-alone release. H: another gift.
    const G = planned("g1", coinF, [itemG]);
    store.append(G.send, "planned", G.fields);
    store.append(G.send, "signing", { pass: "holder" });
    store.append(G.send, "holder-signed", { psbtSha256: "c".repeat(64) });
    store.append(G.send, "signing", { pass: "funding" });
    store.append(G.send, "signed", { txid: G.unsignedTxid, rawtxSha256: sha("0200"), rawtx: "0200" });
    store.append(G.send, "broadcast", { txid: G.unsignedTxid });
    const R = planned("rr", coinF);
    store.append(R.send, "planned", { ...R.fields, releases: G.send });
    const C = planned("c1", G.fields.change);
    store.append(C.send, "planned", { ...C.fields, sendKind: "cpfp", accelerates: G.send });
    const S = planned("s1", coinS);
    store.append(S.send, "planned", S.fields);
    const H = planned("h1", txidOf(11) + ":0", [itemH]);
    store.append(H.send, "planned", H.fields);
    const of = (id: string) => store!.replanView(store!.send(id)!);
    // The full view: the first send on each coin and item.
    assert.equal(store.view().liveFunding(coinF)?.sendId, G.send);
    // R: itself and the gift it replaces are left out; the stand-alone release, the cpfp and the other gift stay.
    assert.equal(of(R.send).liveFunding(coinF), null);
    assert.equal(of(R.send).liveItem(itemG.outpoint), null);
    assert.equal(of(R.send).liveFunding(coinS)?.sendId, S.send);
    assert.equal(of(R.send).liveFunding(G.fields.change)?.sendId, C.send);
    assert.equal(of(R.send).liveItem(itemH.outpoint)?.sendId, H.send);
    // G: only itself. The release that replaces it still holds the coin.
    assert.equal(of(G.send).liveFunding(coinF)?.sendId, R.send);
    assert.equal(of(G.send).liveItem(itemG.outpoint), null);
    // C: only itself; its parent, which it accelerates, stays.
    assert.equal(of(C.send).liveFunding(coinF)?.sendId, G.send);
    assert.equal(of(C.send).liveFunding(G.fields.change), null);
    // S (a release that replaces nothing) and H: only themselves.
    assert.equal(of(S.send).liveFunding(coinF)?.sendId, G.send);
    assert.equal(of(S.send).liveFunding(coinS), null);
    assert.equal(of(H.send).liveItem(itemG.outpoint)?.sendId, G.send);
    assert.equal(of(H.send).liveItem(itemH.outpoint), null);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: a send with every output spent is unknown without -txindex, never a conflict", async () => {
  const { locate } = await import("./cli-transfer.ts");
  const send = { sendId: "s", sendKind: "gift", txid: "a".repeat(64), items: [{ inscription: `${"b".repeat(64)}i0`, outpoint: `${"b".repeat(64)}:0`, recipient: "x" }], funding: `${"c".repeat(64)}:0` } as never;
  const rpc = (txindexError: string) => ({
    call: async (method: string) => {
      if (method === "gettxout") return null;
      if (method === "getrawtransaction") throw new Error(txindexError);
      throw new Error(method);
    },
  });
  assert.deepEqual(await locate(rpc("No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries.") as never, send, 100), { kind: "unknown", input: `${"b".repeat(64)}:0` });
  assert.equal((await locate(rpc("No such mempool or blockchain transaction") as never, send, 100)).kind, "conflict");
});
