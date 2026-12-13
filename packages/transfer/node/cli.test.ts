// SPDX-License-Identifier: Apache-2.0
/**
 * Every CLI command end to end on a simulated chain (a fake node RPC, a fake indexer and a fake explorer behind an
 * injected fetch): plan, verify-psbt a, attest a, both signing passes, signed, verify-psbt b on a wallet-finalized
 * PSBT, attest b, broadcast, reconcile to final, release, void and status. Once on regtest with indexer facts, once on
 * mainnet with traced facts from the (faked) official explorer and the mainnet gates on.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bytesToHex, finalizeP2mrPsbt, p2mrAddressFromPubkey, serializePsbt } from "@qbit-oss/protocol";
import { httpRpc, type Rpc } from "../../indexer/rpc.ts";
import { buildEnvelope, revealLeaf } from "../../inscriber/script.ts";
import { coinOfKey } from "../keys.ts";
import { readPsbt } from "../psbt.ts";
import { parseRawTx, serializeTx, txidOfRaw, type RawTx } from "../rawtx.ts";
import { fundingKey, fundingPair, holderKey, holderPair, otherPair, signInputs } from "../test/fixture.ts";
import { sendIdOf, type Send } from "../ledger.ts";
import { explorerChain } from "../explorer.ts";
import { amountBits, inBlock, linkedBlocks, locate, reconcile, run } from "./cli-transfer.ts";
import { LedgerStore } from "./ledger-store.ts";
import { ENGINE_NODE_METHODS } from "./reads-node.ts";

const hexBytes = (h: string) => Uint8Array.from((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const blockHash = (h: number) => createHash("sha256").update(`block ${h}`).digest("hex");
const filler = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

function mk(inputs: { txid: string; vout: number; witness?: Uint8Array[] }[], outputs: { value: bigint; script: string }[]): RawTx {
  const tx = { version: 2, locktime: 0, inputs: inputs.map((i) => ({ txid: i.txid, vout: i.vout, script: new Uint8Array(), sequence: 0xfffffffd, witness: i.witness ?? [] })), outputs: outputs.map((o) => ({ value: o.value, script: hexBytes(o.script) })) };
  return { ...tx, txid: txidOfRaw(tx) };
}

type Net = "regtest" | "mainnet";

function world(net: Net) {
  const H = coinOfKey(holderKey, net);
  const F = coinOfKey(fundingKey, net);
  const leaf = revealLeaf(H.key, [buildEnvelope([{ tag: 1, value: new TextEncoder().encode("image/png") }], new Uint8Array([7]))]);
  const txs = new Map<string, RawTx>();
  const height = new Map<string, number>();
  const add = (tx: RawTx, h: number | null) => {
    txs.set(tx.txid, tx);
    if (h !== null) height.set(tx.txid, h);
    return tx;
  };
  const reveals = [0, 1].map((i) => {
    const commit = add(mk([{ txid: filler(0x10 + i), vout: 0 }], [{ value: 10_000n, script: H.scriptHex }]), 80);
    return add(mk([{ txid: commit.txid, vout: 0, witness: [new Uint8Array([0]), leaf, new Uint8Array([0xc0])] }], [{ value: 10_000n, script: H.scriptHex }]), 81);
  });
  const seed = add(mk([{ txid: filler(0x30), vout: 0 }], [{ value: 900_000n, script: F.scriptHex }]), 80);
  const fund = add(mk([{ txid: seed.txid, vout: 0 }], [250_000n, 250_000n, 250_000n].map((value) => ({ value, script: F.scriptHex }))), 82);
  const mempool = new Set<string>();
  /** Test switches for the mempool read: an RPC failure, or other bytes served for a txid. */
  const node = { fail: null as string | null, serve: new Map<string, string>(), sent: 0 };
  const state = { tip: 100 };
  const spentBy = (txid: string, vout: number): { txid: string; vin: number } | null => {
    for (const t of txs.values()) {
      const vin = t.inputs.findIndex((x) => x.txid === txid && x.vout === vout);
      if (vin >= 0 && (height.has(t.txid) || mempool.has(t.txid))) return { txid: t.txid, vin };
    }
    return null;
  };
  const confs = (txid: string) => (height.has(txid) ? state.tip - height.get(txid)! + 1 : 0);
  const items = reveals.map((r, i) => ({ inscription: `${r.txid}i0`, outpoint: `${r.txid}:0`, label: `Item ${i + 1}` }));
  const indexedRows = (outpoint: string) => {
    const [txid, vout] = outpoint.split(":");
    // The indexer sees blocks only: a spend still in the mempool does not move the item yet.
    const s = spentBy(txid, Number(vout));
    if (s && height.has(s.txid)) return [];
    const item = items.find((x) => x.outpoint === outpoint);
    return item ? [{ id: item.inscription, location: { state: "located", offset: 0, txid, vout: Number(vout) } }] : [];
  };
  const tipHeader = () => `${state.tip}:${blockHash(state.tip)}`;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-indexed-tip": tipHeader() } });
  const text = (body: string, status = 200) => new Response(body, { status });
  const fetcher = (async (input: string | URL) => {
    const url = new URL(String(input));
    const p = url.pathname;
    if (url.host === "indexer.test") {
      if (p === "/status") return json({ network: net, height: state.tip, hash: blockHash(state.tip), standards: [{ id: "PINS-1" }, { id: "PINS-3" }], schemas: { collection: "pins-collection/1", leafList: "pins-leaflist/1" } });
      let m = /^\/output\/([0-9a-f]{64}:\d+)$/.exec(p);
      if (m) {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        // An output of a transaction that is only in the mempool is not indexed yet.
        if (!height.has(m[1].split(":")[0])) return json({ known: false, inscriptions: [], total: 0 });
        return json({ known: true, inscriptions: offset > 0 ? [] : indexedRows(m[1]), total: indexedRows(m[1]).length });
      }
      m = /^\/inscription\/([0-9a-f]{64}i\d+)$/.exec(p);
      if (m) return json({ id: m[1], contentType: "image/png", fields: [{ tag: 1, value: "696d6167652f706e67" }], flags: [] });
      if (p === "/inscriptions") {
        const owner = url.searchParams.get("owner");
        const rows = owner === H.address && Number(url.searchParams.get("offset") ?? 0) === 0 ? items.flatMap((x) => indexedRows(x.outpoint).map((r) => ({ ...r, id: x.inscription }))) : [];
        return json({ inscriptions: rows, total: rows.length });
      }
      return json({ error: "not found" }, 404);
    }
    if (url.host === "localhost:9" || url.host === "mempool.qbit.org") {
      const api = p.replace(/^\/api/, "");
      if (api === "/blocks/tip/height") return text(String(state.tip));
      if (api === "/blocks/tip/hash") return text(blockHash(state.tip));
      if (/^\/block\/[0-9a-f]{64}$/.test(api)) return json({ timestamp: Math.floor(Date.now() / 1000) - 60 });
      let m = /^\/block-height\/(\d+)$/.exec(api);
      if (m) return text(blockHash(Number(m[1])));
      m = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(api);
      if (m) return txs.has(m[1]) ? text(bytesToHex(serializeTx(txs.get(m[1])!))) : text("", 404);
      m = /^\/tx\/([0-9a-f]{64})\/status$/.exec(api);
      if (m) return json(height.has(m[1]) ? { confirmed: true, block_height: height.get(m[1]) } : { confirmed: false });
      m = /^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/.exec(api);
      if (m) {
        const s = spentBy(m[1], Number(m[2]));
        return json(s ? { spent: true, txid: s.txid, vin: s.vin, status: { confirmed: height.has(s.txid) } } : { spent: false });
      }
    }
    return text("", 404);
  }) as typeof fetch;
  const rpc: Rpc = {
    call: async <T>(method: string, params: unknown[] = []): Promise<T> => {
      // Like a login whose rpcwhitelist has exactly the engine's methods: anything else is refused.
      if (!(ENGINE_NODE_METHODS as readonly string[]).includes(method)) throw new Error(`HTTP 403: ${method} is not in the login's rpcwhitelist`);
      const [a, b, c] = params as [string, number, unknown];
      switch (method) {
        case "getblockchaininfo":
          return { chain: net === "mainnet" ? "main" : "regtest", blocks: state.tip, headers: state.tip, initialblockdownload: false } as T;
        case "getblockhash":
          return blockHash(Number(a)) as T;
        case "gettxout": {
          const tx = txs.get(a);
          const out = tx?.outputs[b];
          if (!out || (!height.has(a) && !(c && mempool.has(a)))) return null as T;
          const s = spentBy(a, b);
          if (s && (height.has(s.txid) || c)) return null as T;
          return { value: Number(out.value) / 1e8, scriptPubKey: { hex: bytesToHex(out.script) }, confirmations: confs(a), coinbase: false } as T;
        }
        case "testmempoolaccept": {
          const raw = hexBytes((a as unknown as string[])[0]);
          const tx = parseRawTx(raw);
          let inValue = 0n;
          for (const x of tx.inputs) inValue += txs.get(x.txid)!.outputs[x.vout].value;
          const fee = inValue - tx.outputs.reduce((s, o) => s + o.value, 0n);
          return [{ allowed: true, vsize: raw.length, fees: { base: Number(fee) / 1e8 } }] as T;
        }
        case "sendrawtransaction": {
          node.sent += 1;
          const tx = parseRawTx(hexBytes(a));
          txs.set(tx.txid, tx);
          mempool.add(tx.txid);
          return tx.txid as T;
        }
        case "gettxspendingprevout": {
          if (node.fail) throw new Error(node.fail);
          const [{ txid: t, vout: v }] = a as unknown as { txid: string; vout: number }[];
          const s = spentBy(t, v);
          return [{ txid: t, vout: v, ...(s && mempool.has(s.txid) ? { spendingtxid: s.txid } : {}) }] as T;
        }
        case "getrawtransaction": {
          if (node.fail) throw new Error(node.fail);
          if (b && mempool.has(a) && !height.has(a)) return { hex: node.serve.get(a) ?? bytesToHex(serializeTx(txs.get(a)!)), txid: a } as T;
          if (!height.has(a) && !mempool.has(a)) throw new Error("getrawtransaction failed: No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries.");
          if (!height.has(a)) throw new Error("getrawtransaction failed: No such mempool or blockchain transaction");
          if (c !== undefined && c !== blockHash(height.get(a)!)) throw new Error("getrawtransaction failed: No such transaction found in the provided block");
          return { in_active_chain: true, blockhash: blockHash(height.get(a)!), confirmations: confs(a), vin: txs.get(a)!.inputs.map((x) => ({ txid: x.txid, vout: x.vout })) } as T;
        }
        default:
          throw new Error(`unexpected RPC ${method}`);
      }
    },
  };
  const mine = (txid: string) => {
    state.tip += 1;
    mempool.delete(txid);
    height.set(txid, state.tip);
  };
  return { H, F, items, fund, fetcher, rpc, state, mine, add, txs, mempool, node };
}

async function cli(args: string[], deps: { fetcher: typeof fetch; rpc?: Rpc }): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await run(args, (l) => lines.push(l), deps);
  return { code, lines };
}
const CLI = fileURLToPath(new URL("./cli-transfer.ts", import.meta.url));
/** The command as the shell runs it, for the exact exit code: a thrown error is exit 2, a returned refusal is 1. */
function spawnCli(args: string[]) {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.error, undefined, String(r.error));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const pick = (lines: string[], prefix: string) => {
  const line = lines.find((l) => l.startsWith(prefix));
  assert.ok(line, `no "${prefix}" in:\n${lines.join("\n")}`);
  return line.slice(prefix.length).trim();
};

for (const net of ["regtest", "mainnet"] as Net[]) {
  test(`CLI end to end on ${net}: every command, verdicts, broadcast, reconcile to final, release, void`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `cli-${net}-`));
    try {
      const w = world(net);
      const recipients = [p2mrAddressFromPubkey(otherPair.publicKey, net), p2mrAddressFromPubkey(new Uint8Array(otherPair.publicKey).reverse(), net)];
      const base = {
        network: net, holderKey, fundingKey, recordTxids: ["7".repeat(64)],
        allow: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint, contentType: "image/png", value: "10000", label: x.label })),
        expectedHeld: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint })),
        fundingAllow: [0, 1, 2].map((v) => `${w.fund.txid}:${v}`),
      };
      const operatorPolicy = join(dir, "operator-policy.json");
      writeFileSync(operatorPolicy, JSON.stringify(base));
      const op = join(dir, "operator");
      const init = await cli(["verify-psbt", "init", "--config", op, "--policy", operatorPolicy], { fetcher: w.fetcher });
      const key = pick(init.lines, "attestation key");
      for (const prefix of ["network ", "Reserve address ", "Funding address ", "fee cap ", "cold address ", "allow-list ", "funding coins ", "policy digest "]) assert.ok(init.lines.some((l) => l.startsWith(prefix)), `init prints ${prefix}`);
      const serverPolicy = join(dir, "server-policy.json");
      writeFileSync(serverPolicy, JSON.stringify({ ...base, attestationKey: key }));
      const ledger = join(dir, "ledger");
      const server = ["--policy", serverPolicy, "--ledger", ledger, "--rpc", "http://127.0.0.1:1", "--indexer", "http://indexer.test"];
      const deps = { fetcher: w.fetcher, rpc: w.rpc };
      const operator = (stage: string, head: string, more: string[]) =>
        cli(["verify-psbt", "--config", op, "--stage", stage, "--policy", operatorPolicy, "--ledger-head", head, ...(net === "regtest" ? ["--facts", "indexer", "--pins-indexer", "http://indexer.test", "--explorer", "http://localhost:9"] : []), ...more], { fetcher: w.fetcher });

      // plan
      const request = join(dir, "request.json");
      writeFileSync(request, JSON.stringify({ requestId: "e2e-1", network: net, kind: "gift", items: w.items.map((x, i) => ({ ...x, recipient: recipients[i] })), funding: `${w.fund.txid}:0`, feeRateMilli: "1000" }));
      const plan = await cli(["plan", ...server, "--request", request, "--out", join(dir, "out")], deps);
      assert.equal(plan.code, 0, plan.lines.join("\n"));
      assert.ok(!plan.lines.some((l) => /^(code|verdict) /.test(l)), "the server prints no code");
      const send = pick(plan.lines, "send");
      const psbtFile = pick(plan.lines, "psbt");
      const head1 = pick(plan.lines, "ledger head");
      // Re-plan: the same request rebuilds the same PSBT and rewrites a lost file; --releases on a gift is refused.
      const firstBytes = readFileSync(psbtFile);
      rmSync(psbtFile);
      const again = await cli(["plan", ...server, "--request", request, "--out", join(dir, "out")], deps);
      assert.equal(again.code, 0, again.lines.join("\n"));
      assert.ok(again.lines.some((l) => /rebuilt and matches the recorded hash/.test(l)));
      assert.deepEqual(readFileSync(psbtFile), firstBytes);
      assert.equal(pick(again.lines, "ledger head"), head1);
      writeFileSync(join(dir, "gift-2.json"), JSON.stringify({ requestId: "e2e-x", network: net, kind: "gift", items: w.items.slice(0, 1).map((x) => ({ ...x, recipient: recipients[0] })), funding: `${w.fund.txid}:1`, feeRateMilli: "1000" }));
      await assert.rejects(cli(["plan", ...server, "--request", join(dir, "gift-2.json"), "--releases", send, "--out", join(dir, "out")], deps), /only for a release request/);
      // verify-psbt a on the operator's computer, then attest a; a forged or mismatched verdict is refused.
      const a = await operator("a", head1, ["--request", request, "--psbt", psbtFile]);
      assert.equal(a.code, 0, a.lines.join("\n"));
      assert.match(pick(a.lines, "source:"), net === "mainnet" ? /traced/ : /indexer/);
      const verdictA = pick(a.lines, "verdict");
      const forged = verdictA.slice(0, -2) + (verdictA.endsWith("AA") ? "BA" : "AA");
      await assert.rejects(cli(["attest", ...server, "--send", send, "--stage", "a", "--verdict", forged], deps), /does not match this send/);
      await assert.rejects(cli(["attest", ...server, "--send", send, "--stage", "b", "--verdict", verdictA], deps), /for stage a/);
      if (net === "mainnet") await assert.rejects(cli(["signing", ...server, "--send", send, "--pass", "holder"], deps), /verified-a/);
      assert.equal((await cli(["attest", ...server, "--send", send, "--stage", "a", "--verdict", verdictA], deps)).code, 0);
      // signing in two passes
      assert.equal((await cli(["signing", ...server, "--send", send, "--pass", "holder"], deps)).code, 0);
      const pass1 = signInputs(readPsbt(readFileSync(psbtFile)), [0, 1], holderPair, coinOfKey(holderKey, net));
      writeFileSync(join(dir, "pass1.psbt"), serializePsbt(pass1));
      assert.equal((await cli(["holder-signed", ...server, "--send", send, "--psbt", join(dir, "pass1.psbt")], deps)).code, 0);
      assert.equal((await cli(["signing", ...server, "--send", send, "--pass", "funding"], deps)).code, 0);
      const pass2 = finalizeP2mrPsbt(signInputs(pass1, [2], fundingPair, coinOfKey(fundingKey, net)));
      writeFileSync(join(dir, "pass2.psbt"), serializePsbt(pass2));
      const signed = await cli(["signed", ...server, "--send", send, "--psbt", join(dir, "pass2.psbt")], deps);
      assert.equal(signed.code, 0, signed.lines.join("\n"));
      assert.ok(!signed.lines.some((l) => /^code /.test(l)));
      if (net === "mainnet") await assert.rejects(cli(["broadcast", ...server, "--send", send], deps), /verified-b/);
      // verify-psbt b on the wallet-finalized PSBT, then attest b
      const status1 = await cli(["status", "--ledger", ledger], deps);
      assert.equal(pick(status1.lines, "network"), net);
      const b = await operator("b", pick(status1.lines, "head"), ["--request", request, "--psbt", join(dir, "pass2.psbt")]);
      assert.equal(b.code, 0, b.lines.join("\n"));
      assert.equal(pick(b.lines, "signed transaction sha256"), pick(signed.lines, "raw transaction sha256"));
      assert.equal((await cli(["attest", ...server, "--send", send, "--stage", "b", "--verdict", pick(b.lines, "verdict")], deps)).code, 0);
      // broadcast, then reconcile: seen, confirmed, final
      const sent = await cli(["broadcast", ...server, "--send", send], deps);
      assert.equal(sent.code, 0, sent.lines.join("\n"));
      const txid = pick(sent.lines, "broadcast");
      assert.equal((await cli(["reconcile", ...server], deps)).code, 0);
      w.mine(txid);
      assert.equal((await cli(["reconcile", ...server], deps)).code, 0);
      w.state.tip += 5;
      assert.equal((await cli(["reconcile", ...server], deps)).code, 0);
      const status2 = await cli(["status", "--ledger", ledger], deps);
      assert.ok(status2.lines.some((l) => l.startsWith(send) && / final /.test(l)), status2.lines.join("\n"));
      // A release send planned on another coin is voided; a third is released by a 6-deep spend of its coin.
      const rel = (id: string, vout: number) => {
        const file = join(dir, `${id}.json`);
        writeFileSync(file, JSON.stringify({ requestId: id, network: net, kind: "release", items: [], funding: `${w.fund.txid}:${vout}`, feeRateMilli: "1000" }));
        return file;
      };
      const r1 = await cli(["plan", ...server, "--request", rel("rel-1", 1), "--out", join(dir, "out")], deps);
      assert.equal(r1.code, 0, r1.lines.join("\n"));
      assert.equal((await cli(["void", ...server, "--send", pick(r1.lines, "send")], deps)).code, 0);
      const r2 = await cli(["plan", ...server, "--request", rel("rel-2", 2), "--out", join(dir, "out")], deps);
      const s2 = pick(r2.lines, "send");
      const r2args = ["--request", join(dir, "rel-2.json"), "--psbt", pick(r2.lines, "psbt"), "--ledger-copy", join(ledger, "ledger.jsonl")];
      // --funding-allow: refused on mainnet; elsewhere its sha256 is printed and bound into the verdict.
      const allowFile = join(dir, "funding-allow.json");
      writeFileSync(allowFile, JSON.stringify(base.fundingAllow));
      if (net === "mainnet") {
        await assert.rejects(operator("a", pick(r2.lines, "ledger head"), [...r2args, "--funding-allow", allowFile]), /refused on mainnet/);
        await assert.rejects(cli(["attest", ...server, "--send", s2, "--stage", "a", "--verdict", "a1." + "A".repeat(86), "--funding-allow-sha256", "0".repeat(64)], deps), /never on mainnet/);
      }
      const v2 = await operator("a", pick(r2.lines, "ledger head"), net === "mainnet" ? r2args : [...r2args, "--funding-allow", allowFile]);
      const verdict2 = pick(v2.lines, "verdict");
      if (net !== "mainnet") {
        const fileSha = createHash("sha256").update(readFileSync(allowFile)).digest("hex");
        assert.ok(v2.lines.some((l) => l.startsWith(`funding allow-list file sha256 ${fileSha}`)), v2.lines.join("\n"));
        await assert.rejects(cli(["attest", ...server, "--send", s2, "--stage", "a", "--verdict", verdict2], deps), /does not match/);
        assert.equal((await cli(["attest", ...server, "--send", s2, "--stage", "a", "--verdict", verdict2, "--funding-allow-sha256", fileSha], deps)).code, 0);
      } else assert.equal((await cli(["attest", ...server, "--send", s2, "--stage", "a", "--verdict", verdict2], deps)).code, 0);
      assert.equal((await cli(["signing", ...server, "--send", s2, "--pass", "funding"], deps)).code, 0);
      const other = w.add(mk([{ txid: w.fund.txid, vout: 2 }], [{ value: 249_000n, script: w.F.scriptHex }]), w.state.tip + 1);
      w.state.tip += 6;
      const released = await cli(["release", ...server, "--send", s2, "--spent-by", other.txid, "--block", blockHash(w.state.tip - 5)], deps);
      assert.equal(released.code, 0, released.lines.join("\n"));
      // reconcile records the conflict of nothing left; status lists every send.
      const status3 = await cli(["status", "--ledger", ledger], deps);
      assert.deepEqual(status3.lines.slice(2).map((l) => l.split(" ")[2]).sort(), ["final", "released", "voided"]);
      // The ledger is this network's: another network's policy is refused.
      const otherNet = join(dir, "other.json");
      writeFileSync(otherNet, JSON.stringify({ ...base, network: net === "mainnet" ? "testnet4" : "mainnet" }));
      await assert.rejects(cli(["reconcile", "--policy", otherNet, "--ledger", ledger, "--rpc", "http://127.0.0.1:1"], deps), /this ledger is for/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("CLI cpfp of a send in the mempool: plan and broadcast re-check the parent on the node (evicted, replaced, other bytes, RPC down)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-cpfp-"));
  try {
    const net = "regtest";
    const w = world(net);
    const recipients = [p2mrAddressFromPubkey(otherPair.publicKey, net), p2mrAddressFromPubkey(new Uint8Array(otherPair.publicKey).reverse(), net)];
    const policyFile = join(dir, "policy.json");
    writeFileSync(policyFile, JSON.stringify({
      network: net, holderKey, fundingKey, recordTxids: ["7".repeat(64)], attestationKey: "00".repeat(32),
      allow: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint, contentType: "image/png", value: "10000", label: x.label })),
      expectedHeld: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint })),
      fundingAllow: [0, 1, 2].map((v) => `${w.fund.txid}:${v}`),
    }));
    const server = ["--policy", policyFile, "--ledger", join(dir, "ledger"), "--rpc", "http://127.0.0.1:1", "--indexer", "http://indexer.test"];
    const deps = { fetcher: w.fetcher, rpc: w.rpc };
    const ok = async (args: string[]) => {
      const r = await cli(args, deps);
      assert.equal(r.code, 0, r.lines.join("\n"));
      return r;
    };
    // The parent: a gift of both items, signed and broadcast (regtest has no verdict gates).
    writeFileSync(join(dir, "gift.json"), JSON.stringify({ requestId: "g-1", network: net, kind: "gift", items: w.items.map((x, i) => ({ ...x, recipient: recipients[i] })), funding: `${w.fund.txid}:0`, feeRateMilli: "1000" }));
    const plan = await ok(["plan", ...server, "--request", join(dir, "gift.json"), "--out", join(dir, "out")]);
    const gift = pick(plan.lines, "send");
    await ok(["signing", ...server, "--send", gift, "--pass", "holder"]);
    const pass1 = signInputs(readPsbt(readFileSync(pick(plan.lines, "psbt"))), [0, 1], holderPair, coinOfKey(holderKey, net));
    writeFileSync(join(dir, "g1.psbt"), serializePsbt(pass1));
    await ok(["holder-signed", ...server, "--send", gift, "--psbt", join(dir, "g1.psbt")]);
    await ok(["signing", ...server, "--send", gift, "--pass", "funding"]);
    writeFileSync(join(dir, "g2.psbt"), serializePsbt(finalizeP2mrPsbt(signInputs(pass1, [2], fundingPair, coinOfKey(fundingKey, net)))));
    await ok(["signed", ...server, "--send", gift, "--psbt", join(dir, "g2.psbt")]);
    const parentTxid = pick((await ok(["broadcast", ...server, "--send", gift])).lines, "broadcast");
    const change = `${parentTxid}:2`;
    // A child on the change, and a grandchild on the child's change: each is planned, signed and broadcast in turn.
    const cpfpOn = async (id: string, funding: string) => {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ requestId: id, network: net, kind: "cpfp", items: [], funding, feeRateMilli: "5000" }));
      const p = await cli(["plan", ...server, "--request", join(dir, `${id}.json`), "--out", join(dir, "out")], deps);
      return p;
    };
    const signCpfp = async (p: { lines: string[] }) => {
      const send = pick(p.lines, "send");
      await ok(["signing", ...server, "--send", send, "--pass", "funding"]);
      writeFileSync(join(dir, `${send}.psbt`), serializePsbt(finalizeP2mrPsbt(signInputs(readPsbt(readFileSync(pick(p.lines, "psbt"))), [0], fundingPair, coinOfKey(fundingKey, net)))));
      await ok(["signed", ...server, "--send", send, "--psbt", join(dir, `${send}.psbt`)]);
      return send;
    };
    const child = await cpfpOn("c-1", change);
    assert.equal(child.code, 0, child.lines.join("\n"));
    assert.ok(child.lines.some((l) => /P14 .*unconfirmed change of send/.test(l) || /unconfirmed change of send/.test(l)), child.lines.join("\n"));
    const childSend = await signCpfp(child);
    const refusedBroadcast = async (reason: RegExp) => {
      const before = w.node.sent;
      const r = await cli(["broadcast", ...server, "--send", childSend], deps).catch((e: Error) => ({ code: 1, lines: [e.message] }));
      assert.notEqual(r.code, 0, r.lines.join("\n"));
      assert.ok(r.lines.some((l) => reason.test(l)), `${reason}:\n${r.lines.join("\n")}`);
      assert.equal(w.node.sent, before, "nothing was sent");
    };
    // The node is down or refuses the login: refused, and the reason says so.
    w.node.fail = "connect ECONNREFUSED 127.0.0.1:1";
    await refusedBroadcast(/could not be read .*ECONNREFUSED/);
    w.node.fail = null;
    // The node serves other bytes for the parent's txid.
    w.node.serve.set(parentTxid, bytesToHex(serializeTx({ ...w.txs.get(parentTxid)!, locktime: 1 })));
    await refusedBroadcast(/differs from the transaction this ledger verified/);
    w.node.serve.clear();
    // The parent was evicted between plan and broadcast.
    w.mempool.delete(parentTxid);
    await refusedBroadcast(/not in the node's mempool/);
    // The parent was replaced: another spend of its funding coin is in the mempool instead.
    const replacement = w.add(mk([{ txid: w.fund.txid, vout: 0 }], [{ value: 240_000n, script: w.F.scriptHex }]), null);
    w.mempool.add(replacement.txid);
    await refusedBroadcast(/not in the node's mempool/);
    w.mempool.delete(replacement.txid);
    w.txs.delete(replacement.txid);
    // A plan made while the parent is gone is refused with the reason in the problem list.
    const planGone = await cpfpOn("c-x", change);
    assert.notEqual(planGone.code, 0);
    assert.ok(planGone.lines.some((l) => /P14/.test(l) && /Not a trusted pending change: .*not in the node's mempool/.test(l)), planGone.lines.join("\n"));
    // The parent is back: the child goes out, then a cpfp of that cpfp.
    w.mempool.add(parentTxid);
    const childTxid = pick((await ok(["broadcast", ...server, "--send", childSend])).lines, "broadcast");
    const grand = await cpfpOn("c-2", `${childTxid}:0`);
    assert.equal(grand.code, 0, grand.lines.join("\n"));
    const grandSend = await signCpfp(grand);
    // --accelerates must name the parent whose change is spent.
    writeFileSync(join(dir, "c-3.json"), JSON.stringify({ requestId: "c-3", network: net, kind: "cpfp", items: [], funding: `${childTxid}:0`, feeRateMilli: "6000" }));
    await assert.rejects(cli(["plan", ...server, "--request", join(dir, "c-3.json"), "--accelerates", gift, "--out", join(dir, "out")], deps), /must name the one send waiting in the mempool/);
    // Broadcast re-checks the whole chain link: the child evicted, the grandchild is refused.
    w.mempool.delete(childTxid);
    const r = await cli(["broadcast", ...server, "--send", grandSend], deps).catch((e: Error) => ({ code: 1, lines: [e.message] }));
    assert.notEqual(r.code, 0);
    w.mempool.add(childTxid);
    await ok(["broadcast", ...server, "--send", grandSend]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI release of a gift stuck in the mempool: planned, signed and broadcast through the engine, only over that gift's own spend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-rbf-"));
  try {
    const net = "regtest";
    const w = world(net);
    const recipients = [p2mrAddressFromPubkey(otherPair.publicKey, net), p2mrAddressFromPubkey(new Uint8Array(otherPair.publicKey).reverse(), net)];
    const policyFile = join(dir, "policy.json");
    writeFileSync(policyFile, JSON.stringify({
      network: net, holderKey, fundingKey, recordTxids: ["7".repeat(64)], attestationKey: "00".repeat(32),
      allow: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint, contentType: "image/png", value: "10000", label: x.label })),
      expectedHeld: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint })),
      fundingAllow: [0, 1, 2].map((v) => `${w.fund.txid}:${v}`),
    }));
    const server = ["--policy", policyFile, "--ledger", join(dir, "ledger"), "--rpc", "http://127.0.0.1:1", "--indexer", "http://indexer.test"];
    const deps = { fetcher: w.fetcher, rpc: w.rpc };
    const ok = async (args: string[]) => {
      const r = await cli(args, deps);
      assert.equal(r.code, 0, r.lines.join("\n"));
      return r;
    };
    // An unrelated release, broadcast first, sits in the ledger copy: the operator must not take it as the target.
    writeFileSync(join(dir, "r-0.json"), JSON.stringify({ requestId: "r-0", network: net, kind: "release", items: [], funding: `${w.fund.txid}:2`, feeRateMilli: "1000" }));
    const r0 = await ok(["plan", ...server, "--request", join(dir, "r-0.json"), "--out", join(dir, "out")]);
    const r0Send = pick(r0.lines, "send");
    await ok(["signing", ...server, "--send", r0Send, "--pass", "funding"]);
    writeFileSync(join(dir, "r0.psbt"), serializePsbt(finalizeP2mrPsbt(signInputs(readPsbt(readFileSync(pick(r0.lines, "psbt"))), [0], fundingPair, coinOfKey(fundingKey, net)))));
    await ok(["signed", ...server, "--send", r0Send, "--psbt", join(dir, "r0.psbt")]);
    await ok(["broadcast", ...server, "--send", r0Send]);
    writeFileSync(join(dir, "gift.json"), JSON.stringify({ requestId: "g-1", network: net, kind: "gift", items: w.items.map((x, i) => ({ ...x, recipient: recipients[i] })), funding: `${w.fund.txid}:0`, feeRateMilli: "1000" }));
    const plan = await ok(["plan", ...server, "--request", join(dir, "gift.json"), "--out", join(dir, "out")]);
    const gift = pick(plan.lines, "send");
    await ok(["signing", ...server, "--send", gift, "--pass", "holder"]);
    const pass1 = signInputs(readPsbt(readFileSync(pick(plan.lines, "psbt"))), [0, 1], holderPair, coinOfKey(holderKey, net));
    writeFileSync(join(dir, "g1.psbt"), serializePsbt(pass1));
    await ok(["holder-signed", ...server, "--send", gift, "--psbt", join(dir, "g1.psbt")]);
    await ok(["signing", ...server, "--send", gift, "--pass", "funding"]);
    writeFileSync(join(dir, "g2.psbt"), serializePsbt(finalizeP2mrPsbt(signInputs(pass1, [2], fundingPair, coinOfKey(fundingKey, net)))));
    await ok(["signed", ...server, "--send", gift, "--psbt", join(dir, "g2.psbt")]);
    const giftTxid = pick((await ok(["broadcast", ...server, "--send", gift])).lines, "broadcast");
    const relReq = (id: string, funding: string) => {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ requestId: id, network: net, kind: "release", items: [], funding, feeRateMilli: "5000" }));
      return join(dir, `${id}.json`);
    };
    // A release without --releases, or of a coin spent by someone else, stays refused (P13, with the reason).
    const bare = await cli(["plan", ...server, "--request", relReq("r-bare", `${w.fund.txid}:0`), "--out", join(dir, "out")], deps).catch((e: Error) => ({ code: 1, lines: [e.message] }));
    assert.notEqual(bare.code, 0);
    assert.ok(bare.lines.some((l) => /P13/.test(l) && /is spent/.test(l)), bare.lines.join("\n"));
    const stranger = w.add(mk([{ txid: w.fund.txid, vout: 1 }], [{ value: 240_000n, script: w.F.scriptHex }]), null);
    w.mempool.add(stranger.txid);
    writeFileSync(join(dir, "g-2.json"), JSON.stringify({ requestId: "g-2", network: net, kind: "gift", items: [], funding: `${w.fund.txid}:1`, feeRateMilli: "1000" }));
    const notOurs = await cli(["plan", ...server, "--request", relReq("r-x", `${w.fund.txid}:1`), "--releases", gift, "--out", join(dir, "out")], deps).catch((e: Error) => ({ code: 1, lines: [e.message] }));
    assert.notEqual(notOurs.code, 0, "a release must spend its target's own coin");
    w.mempool.delete(stranger.txid);
    // The real release: planned with --releases, signed, broadcast; it replaces the gift.
    const rel = await ok(["plan", ...server, "--request", relReq("r-1", `${w.fund.txid}:0`), "--releases", gift, "--out", join(dir, "out")]);
    assert.ok(rel.lines.some((l) => /spent in the mempool by send .* which this release replaces/.test(l)), rel.lines.join("\n"));
    const relSend = pick(rel.lines, "send");
    // The operator's independent check of the replacing release (stage a): the target comes from the ledger copy's
    // planned release for this request, the spender from the explorer, never from the server.
    const op = join(dir, "operator");
    await cli(["verify-psbt", "init", "--config", op, "--policy", policyFile], { fetcher: w.fetcher });
    const copy = join(dir, "ledger", "ledger.jsonl");
    const head = pick(rel.lines, "ledger head");
    const verify = (more: string[], request = relReq("r-1", `${w.fund.txid}:0`), h = head) =>
      cli(["verify-psbt", "--config", op, "--stage", "a", "--policy", policyFile, "--ledger-head", h, "--facts", "indexer", "--pins-indexer", "http://indexer.test", "--explorer", "http://localhost:9", "--request", request, "--psbt", pick(rel.lines, "psbt"), ...more], { fetcher: w.fetcher }).catch((e: Error) => ({ code: 2, lines: [e.message] }));
    const accepted = await verify(["--ledger-copy", copy]);
    assert.equal(accepted.code, 0, accepted.lines.join("\n"));
    assert.ok(accepted.lines.some((l) => /spent in the mempool by send .* which this release replaces/.test(l)), accepted.lines.join("\n"));
    const noCopy = await verify([]);
    assert.notEqual(noCopy.code, 0);
    assert.ok(noCopy.lines.some((l) => /P13/.test(l) && /Not a replaceable spend: verify-psbt needs --ledger-copy/.test(l)), noCopy.lines.join("\n"));
    // N1: in indexer mode too, the copy must end at the recorded head.
    const stale = await verify(["--ledger-copy", copy], undefined, `0:${"ab".repeat(32)}`);
    assert.ok(stale.code !== 0 && stale.lines.some((l) => /the ledger copy ends at .* not the head 0:/.test(l)), stale.lines.join("\n"));
    // No planned release for this request in the copy: refused with that reason.
    const unplanned = await verify(["--ledger-copy", copy], relReq("r-zz", `${w.fund.txid}:0`));
    assert.ok(unplanned.code !== 0 && unplanned.lines.some((l) => /has no planned release for request r-zz/.test(l)), unplanned.lines.join("\n"));
    // The explorer shows another transaction spending the coin: refused, naming it.
    const thief = w.add(mk([{ txid: w.fund.txid, vout: 0 }], [{ value: 249_000n, script: w.F.scriptHex }]), null);
    w.mempool.delete(giftTxid);
    w.mempool.add(thief.txid);
    const other = await verify(["--ledger-copy", copy]);
    assert.ok(other.code !== 0 && other.lines.some((l) => new RegExp(`spent in the mempool by ${thief.txid}, not by send ${gift}`).test(l)), other.lines.join("\n"));
    w.mempool.delete(thief.txid);
    w.txs.delete(thief.txid);
    w.mempool.add(giftTxid);
    await ok(["signing", ...server, "--send", relSend, "--pass", "funding"]);
    writeFileSync(join(dir, "r.psbt"), serializePsbt(finalizeP2mrPsbt(signInputs(readPsbt(readFileSync(pick(rel.lines, "psbt"))), [0], fundingPair, coinOfKey(fundingKey, net)))));
    await ok(["signed", ...server, "--send", relSend, "--psbt", join(dir, "r.psbt")]);
    // Before it goes out, the coin's mempool spender changes to a stranger: broadcast refuses and sends nothing.
    w.mempool.delete(giftTxid);
    w.mempool.add(stranger.txid);
    const strangerTx = w.add(mk([{ txid: w.fund.txid, vout: 0 }], [{ value: 200_000n, script: w.F.scriptHex }]), null);
    w.mempool.add(strangerTx.txid);
    const before = w.node.sent;
    const refused = await cli(["broadcast", ...server, "--send", relSend], deps).catch((e: Error) => ({ code: 1, lines: [e.message] }));
    assert.notEqual(refused.code, 0);
    assert.ok(refused.lines.some((l) => /P13/.test(l) && new RegExp(`spent in the mempool by ${strangerTx.txid}`).test(l)), refused.lines.join("\n"));
    assert.equal(w.node.sent, before);
    w.mempool.delete(strangerTx.txid);
    w.mempool.delete(stranger.txid);
    w.mempool.add(giftTxid);
    // The node down: refused with the reason.
    w.node.fail = "connect ECONNREFUSED 127.0.0.1:1";
    const down = await cli(["broadcast", ...server, "--send", relSend], deps).catch((e: Error) => ({ code: 1, lines: [e.message] }));
    assert.notEqual(down.code, 0);
    assert.ok(down.lines.some((l) => /P13/.test(l) && /could not be read .*ECONNREFUSED/.test(l)), down.lines.join("\n"));
    w.node.fail = null;
    const sent = await ok(["broadcast", ...server, "--send", relSend]);
    const relTxid = pick(sent.lines, "broadcast");
    w.mempool.delete(giftTxid);
    assert.ok(w.mempool.has(relTxid));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Re-plan of a request that is already planned, and the link flags (--accelerates, --releases). A flag that is not the
 * one recorded for the send is refused and writes nothing; the same flag, or none, is "already planned". The funding
 * coin of a live send is refused with the send's id and the way out (if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain).
 */
function replanWorld(net: Net, dir: string) {
  const w = world(net);
  const recipients = [p2mrAddressFromPubkey(otherPair.publicKey, net), p2mrAddressFromPubkey(new Uint8Array(otherPair.publicKey).reverse(), net)];
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({
    network: net, holderKey, fundingKey, recordTxids: ["7".repeat(64)], attestationKey: "00".repeat(32),
    allow: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint, contentType: "image/png", value: "10000", label: x.label })),
    expectedHeld: w.items.map((x) => ({ inscription: x.inscription, outpoint: x.outpoint })),
    fundingAllow: [0, 1, 2].map((v) => w.fund.txid + ":" + v),
  }));
  const ledger = join(dir, "ledger");
  const out = join(dir, "out");
  const server = ["--policy", policyFile, "--ledger", ledger, "--rpc", "http://127.0.0.1:1", "--indexer", "http://indexer.test"];
  const deps = { fetcher: w.fetcher, rpc: w.rpc };
  const ok = async (args: string[]) => {
    const r = await cli(args, deps);
    assert.equal(r.code, 0, r.lines.join("\n"));
    return r;
  };
  const request = (id: string, kind: "cpfp" | "release" | "gift", funding: string, feeRateMilli = "3000") => {
    const items = kind === "gift" ? w.items.map((x, i) => ({ ...x, recipient: recipients[i] })) : [];
    writeFileSync(join(dir, id + ".json"), JSON.stringify({ requestId: id, network: net, kind, items, funding, feeRateMilli }));
    return join(dir, id + ".json");
  };
  const plan = (id: string, kind: "cpfp" | "release" | "gift", funding: string, more: string[] = [], feeRateMilli?: string) => cli(["plan", ...server, "--request", request(id, kind, funding, feeRateMilli), ...more, "--out", out], deps);
  const ledgerBytes = () => readFileSync(join(ledger, "ledger.jsonl"));
  const sendOf = (sendId: string) => {
    const store = LedgerStore.open(ledger, { network: net });
    try {
      return store.send(sendId);
    } finally {
      store.close();
    }
  };
  /** A gift of both items, signed and broadcast: it is in the mempool, with its change at output 2. */
  const broadcastGift = async () => {
    const first = await plan("g-1", "gift", w.fund.txid + ":0", [], "1000");
    assert.equal(first.code, 0, first.lines.join("\n"));
    const gift = pick(first.lines, "send");
    await ok(["signing", ...server, "--send", gift, "--pass", "holder"]);
    const pass1 = signInputs(readPsbt(readFileSync(pick(first.lines, "psbt"))), [0, 1], holderPair, coinOfKey(holderKey, net));
    writeFileSync(join(dir, "g1.psbt"), serializePsbt(pass1));
    await ok(["holder-signed", ...server, "--send", gift, "--psbt", join(dir, "g1.psbt")]);
    await ok(["signing", ...server, "--send", gift, "--pass", "funding"]);
    writeFileSync(join(dir, "g2.psbt"), serializePsbt(finalizeP2mrPsbt(signInputs(pass1, [2], fundingPair, coinOfKey(fundingKey, net)))));
    await ok(["signed", ...server, "--send", gift, "--psbt", join(dir, "g2.psbt")]);
    const txid = pick((await ok(["broadcast", ...server, "--send", gift])).lines, "broadcast");
    return { gift, txid };
  };
  return { w, ledger, out, server, deps, ok, plan, request, ledgerBytes, sendOf, broadcastGift };
}

/** The refusal a re-plan with a link flag must give, and the proof that it wrote and rebuilt nothing. */
async function refusedReplan(x: ReturnType<typeof replanWorld>, id: string, kind: "cpfp" | "release", funding: string, more: string[], message: RegExp, feeRateMilli?: string) {
  const ledgerBefore = x.ledgerBytes();
  const filesBefore = readdirSync(x.out).sort();
  await assert.rejects(x.plan(id, kind, funding, more, feeRateMilli), message);
  // As the shell runs it: exit 2, the error on stderr, nothing on stdout.
  const shell = spawnCli(["plan", ...x.server, "--request", x.request(id, kind, funding, feeRateMilli), ...more, "--out", x.out]);
  assert.equal(shell.status, 2, shell.stdout + shell.stderr);
  assert.match(shell.stderr, message);
  assert.match(shell.stderr, /^error: /);
  assert.deepEqual(x.ledgerBytes(), ledgerBefore, "a refused re-plan writes nothing to the ledger");
  assert.deepEqual(readdirSync(x.out).sort(), filesBefore, "a refused re-plan rewrites no file");
}

test("CLI help: help, --help and -h print the commands and the exit codes to stdout, exit 0; no arguments prints the same text to stderr, exit 2", { timeout: 120_000 }, async () => {
  for (const args of [["help"], ["--help"], ["-h"]]) {
    const r = await cli(args, { fetcher: fetch });
    assert.equal(r.code, 0, args.join(" "));
    assert.ok(r.lines.some((l) => l.startsWith("commands: plan, attest, ")), r.lines.join("\n"));
    assert.ok(r.lines.some((l) => /^ {2}1 {2}refused by a check or by the chain.*voided, released or final/.test(l)), r.lines.join("\n"));
    assert.ok(r.lines.some((l) => /^ {2}2 {2}input conflict or usage error.*no command/.test(l)), r.lines.join("\n"));
  }
  for (const flag of ["--help", "-h", "help"]) {
    const shell = spawnCli([flag]);
    assert.equal(shell.status, 0, shell.stderr);
    assert.ok(shell.stdout.includes("exit codes:"), shell.stdout);
    assert.equal(shell.stderr, "");
  }
  const bare = spawnCli([]);
  assert.equal(bare.status, 2, bare.stdout + bare.stderr);
  assert.equal(bare.stdout, "");
  assert.ok(bare.stderr.includes("exit codes:") && bare.stderr.includes("commands: plan, attest, "), bare.stderr);
  assert.equal(bare.stderr, spawnCli(["--help"]).stdout);
});

/** A re-plan of a send that no longer holds its plan: exit 1, the send id and state named, nothing written or rebuilt. */
async function refusedTerminal(x: ReturnType<typeof replanWorld>, id: string, kind: "cpfp" | "release" | "gift", funding: string, feeRateMilli: string, sendId: string, state: string, more: string[]) {
  // A rebuilt PSBT would show up as a file again.
  rmSync(join(x.out, sendId + ".psbt"), { force: true });
  const ledgerBefore = x.ledgerBytes();
  const filesBefore = readdirSync(x.out).sort();
  const r = await x.plan(id, kind, funding, more, feeRateMilli);
  assert.equal(r.code, 1, r.lines.join("\n"));
  assert.ok(r.lines.some((l) => l.includes("send " + sendId + " is " + state + " ") && l.includes("Plan a new request.")), r.lines.join("\n"));
  assert.ok(!r.lines.some((l) => /already planned/.test(l) || l.startsWith("psbt ")), r.lines.join("\n"));
  assert.deepEqual(x.ledgerBytes(), ledgerBefore, "a refused re-plan writes nothing to the ledger");
  assert.deepEqual(readdirSync(x.out).sort(), filesBefore, "a refused re-plan writes no .psbt and no .psbt.tmp");
  assert.equal(filesBefore.some((f) => f.startsWith(sendId)), false);
  // As the shell runs it: exit 1, the refusal on stdout, nothing on stderr, still nothing written.
  const shell = spawnCli(["plan", ...x.server, "--request", x.request(id, kind, funding, feeRateMilli), ...more, "--out", x.out]);
  assert.equal(shell.status, 1, shell.stdout + shell.stderr);
  assert.ok(shell.stdout.includes("send " + sendId + " is " + state + " ") && shell.stdout.includes("Plan a new request."), shell.stdout);
  assert.equal(shell.stderr, "");
  assert.deepEqual(x.ledgerBytes(), ledgerBefore);
  assert.deepEqual(readdirSync(x.out).sort(), filesBefore);
}

for (const terminal of ["voided", "released", "final"] as const) {
  test("CLI re-plan of a " + terminal + " send: exit 1, the send id and state named, no file and no ledger line", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-terminal-"));
    try {
      const x = replanWorld("regtest", dir);
      let id: string, kind: "gift" | "release", funding: string, fee: string, sendId: string;
      if (terminal === "final") {
        const { gift, txid } = await x.broadcastGift();
        x.w.mine(txid);
        assert.equal((await x.ok(["reconcile", ...x.server])).code, 0);
        x.w.state.tip += 5;
        assert.equal((await x.ok(["reconcile", ...x.server])).code, 0);
        [id, kind, funding, fee, sendId] = ["g-1", "gift", x.w.fund.txid + ":0", "1000", gift];
      } else if (terminal === "voided") {
        [id, kind, funding, fee] = ["t-1", "gift", x.w.fund.txid + ":1", "1000"];
        const planned = await x.plan(id, kind, funding, [], fee);
        assert.equal(planned.code, 0, planned.lines.join("\n"));
        sendId = pick(planned.lines, "send");
        // Still planned: the same request is "already planned" and exits 0.
        const before = x.ledgerBytes();
        const again = await x.plan(id, kind, funding, [], fee);
        assert.equal(again.code, 0, again.lines.join("\n"));
        assert.ok(again.lines.some((l) => l.startsWith("already planned: send " + sendId + " (planned)")), again.lines.join("\n"));
        assert.deepEqual(x.ledgerBytes(), before);
        await x.ok(["void", ...x.server, "--send", sendId]);
      } else {
        [id, kind, funding, fee] = ["t-1", "release", x.w.fund.txid + ":2", "5000"];
        const planned = await x.plan(id, kind, funding, [], fee);
        assert.equal(planned.code, 0, planned.lines.join("\n"));
        sendId = pick(planned.lines, "send");
        // Still planned: the same request is "already planned" and exits 0.
        const before = x.ledgerBytes();
        const again = await x.plan(id, kind, funding, [], fee);
        assert.equal(again.code, 0, again.lines.join("\n"));
        assert.ok(again.lines.some((l) => l.startsWith("already planned: send " + sendId + " (planned)")), again.lines.join("\n"));
        assert.deepEqual(x.ledgerBytes(), before);
        // The coin is spent by another transaction, six deep: the release is proven.
        const other = x.w.add(mk([{ txid: x.w.fund.txid, vout: 2 }], [{ value: 249_000n, script: x.w.F.scriptHex }]), x.w.state.tip + 1);
        x.w.state.tip += 6;
        await x.ok(["release", ...x.server, "--send", sendId, "--spent-by", other.txid, "--block", blockHash(x.w.state.tip - 5)]);
      }
      assert.equal(x.sendOf(sendId)?.state, terminal);
      await refusedTerminal(x, id, kind, funding, fee, sendId, terminal, []);
      // The same refusal with a link flag: the state is what is refused, not the flag.
      await refusedTerminal(x, id, kind, funding, fee, sendId, terminal, [kind === "release" ? "--releases" : "--accelerates", "a".repeat(64)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

{
  const net: Net = "regtest";
  test("CLI cpfp re-plan on " + net + ": a plan without --accelerates links nothing, P15 names the send and the way out, a differing --accelerates on a re-plan is refused, the same flag or none is already planned", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-replan-"));
    try {
      const x = replanWorld(net, dir);
      const { gift, txid } = await x.broadcastGift();
      const change = txid + ":2";
      // A plan without --accelerates succeeds and records no link.
      const probe = await x.plan("probe", "cpfp", change);
      assert.equal(probe.code, 0, probe.lines.join("\n"));
      const probeSend = pick(probe.lines, "send");
      assert.equal(x.sendOf(probeSend)?.accelerates, undefined);
      assert.ok(!x.ledgerBytes().toString("utf8").split("\n").some((l) => l.includes(probeSend) && l.includes('"accelerates"')));
      // The real plan, with the link, on another request id: the coin is reserved; the message names the send and the way out.
      const ledgerBefore = x.ledgerBytes();
      const clash = await x.plan("real", "cpfp", change, ["--accelerates", gift]);
      assert.notEqual(clash.code, 0);
      assert.ok(clash.lines.some((l) => l.includes("P15") && l.includes("Funding coin " + change + " is reserved by send " + probeSend + ". If the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain.")), clash.lines.join("\n"));
      assert.deepEqual(x.ledgerBytes(), ledgerBefore, "a refused plan writes nothing to the ledger");
      // The same request id again with the link: refused, nothing written, nothing rewritten (the flag is never ignored).
      await refusedReplan(x, "probe", "cpfp", change, ["--accelerates", gift], new RegExp("--accelerates " + gift + " does not match send " + probeSend + ", planned without it \\(if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain\\)"));
      assert.equal(x.sendOf(probeSend)?.accelerates, undefined);
      // The same request id with other content (another fee rate): refused, exit 2, nothing written.
      await refusedReplan(x, "probe", "cpfp", change, [], /was planned with other content/, "4000");
      // With no flag, or a flag that is not recorded the same way, it is "already planned" and exits 0.
      const bare = await x.plan("probe", "cpfp", change);
      assert.equal(bare.code, 0, bare.lines.join("\n"));
      assert.ok(bare.lines.some((l) => l.startsWith("already planned: send " + probeSend)), bare.lines.join("\n"));
      assert.deepEqual(x.ledgerBytes(), ledgerBefore);
      // After the void, the flagged plan succeeds and the link is in the ledger.
      assert.equal((await x.ok(["void", ...x.server, "--send", probeSend])).code, 0);
      // The voided request id cannot be planned again, with the flag or without it; a new request id is planned below.
      await refusedTerminal(x, "probe", "cpfp", change, "3000", probeSend, "voided", []);
      await refusedTerminal(x, "probe", "cpfp", change, "3000", probeSend, "voided", ["--accelerates", gift]);
      const real = await x.plan("real", "cpfp", change, ["--accelerates", gift]);
      assert.equal(real.code, 0, real.lines.join("\n"));
      const realSend = pick(real.lines, "send");
      assert.equal(x.sendOf(realSend)?.accelerates, gift);
      assert.ok(x.ledgerBytes().toString("utf8").split("\n").some((l) => l.includes('"send":"' + realSend + '"') && l.includes('"accelerates":"' + gift + '"')));
      const linked = x.ledgerBytes();
      // Same flag: already planned, exit 0, nothing written. No flag: the same.
      const same = await x.plan("real", "cpfp", change, ["--accelerates", gift]);
      assert.equal(same.code, 0, same.lines.join("\n"));
      assert.ok(same.lines.some((l) => l.startsWith("already planned: send " + realSend)), same.lines.join("\n"));
      const none = await x.plan("real", "cpfp", change);
      assert.equal(none.code, 0, none.lines.join("\n"));
      assert.ok(none.lines.some((l) => l.startsWith("already planned: send " + realSend)), none.lines.join("\n"));
      assert.deepEqual(x.ledgerBytes(), linked);
      // A flag that names another send than the recorded one is refused, whether or not it exists.
      await refusedReplan(x, "real", "cpfp", change, ["--accelerates", probeSend], new RegExp("--accelerates " + probeSend + " does not match send " + realSend + ", planned with --accelerates " + gift + " \\(if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain\\)"));
      await refusedReplan(x, "real", "cpfp", change, ["--accelerates", "f".repeat(64)], new RegExp("--accelerates " + "f".repeat(64) + " does not match send " + realSend));
      // The parent leaves the mempool: the identical re-plan of the linked cpfp cannot be rebuilt as recorded. Exit 1, the
      // advice in the message, nothing written to the ledger.
      x.w.mempool.delete(txid);
      const ledgerBeforeGone = x.ledgerBytes();
      const gone = await x.plan("real", "cpfp", change, ["--accelerates", gift]);
      assert.equal(gone.code, 1, gone.lines.join("\n"));
      assert.ok(gone.lines.some((l) => l === "already planned: send " + realSend + ". The PSBT cannot be rebuilt as recorded (the chain changed); if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain."), gone.lines.join("\n"));
      assert.deepEqual(x.ledgerBytes(), ledgerBeforeGone);
      x.w.mempool.add(txid);
      // A flag with no value is not a send id.
      await refusedReplan(x, "real", "cpfp", change, ["--accelerates"], /--accelerates needs a send id/);
      await refusedReplan(x, "real", "cpfp", change, ["--releases"], /--releases needs a send id/);
      // A first plan with a flag and no value: the same message, exit 2, nothing written (an input error, not "only for a cpfp request").
      for (const [kind, name, funding] of [["cpfp", "--accelerates", change], ["release", "--releases", change]] as const) {
        const ledgerBefore = x.ledgerBytes();
        const shell = spawnCli(["plan", ...x.server, "--request", x.request("v-" + name.slice(2), kind, funding), name, "--out", x.out]);
        assert.equal(shell.status, 2, shell.stdout + shell.stderr);
        assert.equal(shell.stderr.trim(), "error: " + name + " needs a send id");
        assert.deepEqual(x.ledgerBytes(), ledgerBefore);
      }
      // A flag with a value on a request of another kind keeps its own message.
      const wrongKind = spawnCli(["plan", ...x.server, "--request", x.request("v-gift", "gift", change), "--accelerates", gift, "--out", x.out]);
      assert.equal(wrongKind.status, 2, wrongKind.stderr);
      assert.equal(wrongKind.stderr.trim(), "error: --accelerates SEND is only for a cpfp request");
      // The other link flag on a cpfp send is refused too: this send was planned without it.
      await refusedReplan(x, "real", "cpfp", change, ["--releases", gift], new RegExp("--releases " + gift + " does not match send " + realSend + ", planned without it \\(if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain\\)"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI release re-plan on " + net + ": a stand-alone release links nothing, P15 names the send, a differing --releases on a re-plan is refused, a plan with none is already planned", { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-replan-rel-"));
    try {
      const x = replanWorld(net, dir);
      const { gift } = await x.broadcastGift();
      const coin = x.w.fund.txid + ":0";
      // Without --releases, a coin the gift spends in the mempool is refused (P13): the flag is what lifts it.
      const bare = await x.plan("r-bare", "release", coin, [], "5000").catch((e: Error) => ({ code: 1, lines: [e.message] }));
      assert.notEqual(bare.code, 0);
      assert.ok(bare.lines.some((l) => /P13/.test(l) && /is spent/.test(l)), bare.lines.join("\n"));
      // A stand-alone release on another coin: planned without a link.
      const alone = await x.plan("r-alone", "release", x.w.fund.txid + ":1", [], "5000");
      assert.equal(alone.code, 0, alone.lines.join("\n"));
      const aloneSend = pick(alone.lines, "send");
      assert.equal(x.sendOf(aloneSend)?.releases, undefined);
      // The release of the gift, with the link.
      const rel = await x.plan("r-1", "release", coin, ["--releases", gift], "5000");
      assert.equal(rel.code, 0, rel.lines.join("\n"));
      const relSend = pick(rel.lines, "send");
      assert.equal(x.sendOf(relSend)?.releases, gift);
      assert.ok(x.ledgerBytes().toString("utf8").split("\n").some((l) => l.includes('"send":"' + relSend + '"') && l.includes('"releases":"' + gift + '"')));
      // Another request on the same coin: P15 names the release and the way out; nothing is written.
      const before = x.ledgerBytes();
      const clash = await x.plan("r-2", "release", coin, ["--releases", gift], "4000");
      assert.notEqual(clash.code, 0);
      assert.ok(clash.lines.some((l) => l.includes("P15") && l.includes("Funding coin " + coin + " is reserved by send " + relSend + ". If the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain.")), clash.lines.join("\n"));
      assert.deepEqual(x.ledgerBytes(), before);
      // Re-plan of the release that replaces the gift, identical, with the same flag or with none (even with its file lost):
      // "already planned", exit 0, the same PSBT, nothing written to the ledger. P15 above still refused the other request.
      const relPsbt = join(x.out, relSend + ".psbt");
      const psbtHash = () => createHash("sha256").update(readFileSync(relPsbt)).digest("hex");
      const planHash = psbtHash();
      assert.equal(planHash, x.sendOf(relSend)?.psbtSha256);
      const beforeReplan = x.ledgerBytes();
      for (const more of [["--releases", gift], []]) {
        for (const lost of [false, true]) {
          if (lost) rmSync(relPsbt);
          const again = await x.plan("r-1", "release", coin, more, "5000");
          assert.equal(again.code, 0, again.lines.join("\n"));
          assert.ok(again.lines.some((l) => l.startsWith("already planned: send " + relSend + " (planned)")), again.lines.join("\n"));
          assert.equal(psbtHash(), planHash);
          assert.deepEqual(x.ledgerBytes(), beforeReplan);
        }
      }
      // Re-plan of the release that replaces the gift: a differing flag is refused.
      await refusedReplan(x, "r-1", "release", coin, ["--releases", aloneSend], new RegExp("--releases " + aloneSend + " does not match send " + relSend + ", planned with --releases " + gift + " \\(if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain\\)"), "5000");
      await refusedReplan(x, "r-1", "release", coin, ["--releases", "e".repeat(64)], new RegExp("--releases " + "e".repeat(64) + " does not match send " + relSend), "5000");
      // A release planned without --releases refuses one given later; the same plan with none is already planned.
      await refusedReplan(x, "r-alone", "release", x.w.fund.txid + ":1", ["--releases", gift], new RegExp("--releases " + gift + " does not match send " + aloneSend + ", planned without it \\(if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain\\)"), "5000");
      const aloneAgain = await x.plan("r-alone", "release", x.w.fund.txid + ":1", [], "5000");
      assert.equal(aloneAgain.code, 0, aloneAgain.lines.join("\n"));
      assert.ok(aloneAgain.lines.some((l) => l.startsWith("already planned: send " + aloneSend)));
      // The other link flag on a release send is refused too.
      await refusedReplan(x, "r-1", "release", coin, ["--accelerates", gift], new RegExp("--accelerates " + gift + " does not match send " + relSend + ", planned without it"), "5000");
      assert.equal((await x.ok(["void", ...x.server, "--send", relSend])).code, 0);
      // After the void the coin is free for the flagged plan of another request.
      const next = await x.plan("r-2", "release", coin, ["--releases", gift], "4000");
      assert.equal(next.code, 0, next.lines.join("\n"));
      assert.equal(x.sendOf(pick(next.lines, "send"))?.releases, gift);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("CLI plan: a refused plan writes nothing, and a plan whose ledger write fails leaves no temporary file or PSBT behind", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-append-"));
  try {
    const x = replanWorld("regtest", dir);
    // Preflight refuses (fee rate far below the minimum): the ledger holds only its opening line, and no file was made.
    const refused = await x.plan("g-low", "gift", x.w.fund.txid + ":0", [], "1");
    assert.notEqual(refused.code, 0, refused.lines.join("\n"));
    assert.ok(refused.lines.some((l) => /P16/.test(l)), refused.lines.join("\n"));
    assert.equal(x.ledgerBytes().toString("utf8").trim().split("\n").length, 1);
    assert.deepEqual(existsSync(x.out) ? readdirSync(x.out) : [], []);
    // The ledger lock is lost after the facts are read (the first node read removes it): the write is refused.
    let armed = true;
    const lost = {
      fetcher: x.w.fetcher,
      rpc: { call: async <T>(method: string, params?: unknown[]) => {
        if (armed) {
          armed = false;
          unlinkSync(join(x.ledger, "store.lock"));
        }
        return x.w.rpc.call<T>(method, params);
      } } as Rpc,
    };
    const request = join(dir, "g-1.json");
    writeFileSync(request, JSON.stringify({ requestId: "g-1", network: "regtest", kind: "gift", items: x.w.items.map((i, k) => ({ ...i, recipient: p2mrAddressFromPubkey(k === 0 ? otherPair.publicKey : new Uint8Array(otherPair.publicKey).reverse(), "regtest") })), funding: x.w.fund.txid + ":0", feeRateMilli: "1000" }));
    await assert.rejects(cli(["plan", ...x.server, "--request", request, "--out", x.out], lost), /no longer held by this process/);
    assert.equal(armed, false, "the lock was removed");
    assert.deepEqual(readdirSync(x.out), [], "no .tmp and no PSBT stays behind");
    assert.equal(x.ledgerBytes().toString("utf8").trim().split("\n").length, 1, "the ledger holds only its opening line");
    // The same plan on a held lock then succeeds, and its PSBT is the only file.
    const good = await x.ok(["plan", ...x.server, "--request", request, "--out", x.out]);
    assert.deepEqual(readdirSync(x.out), [pick(good.lines, "send") + ".psbt"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A small chain for `locate`: blocks by height (hash = blockHash(h)), transactions by height, a mempool, the outputs
 * still unspent, and no -txindex. It answers only the engine's node methods (ENGINE_NODE_METHODS), like a login whose
 * rpcwhitelist has exactly those, and records every call.
 */
function chainRpc(opts: { tip: number; at: Record<string, number>; mempool?: string[]; unspent?: string[]; stale?: Record<number, string>; fail?: (method: string, params: unknown[]) => void; mempoolSpent?: Record<string, string>; txindex?: boolean; tips?: number[] }) {
  const calls: string[] = [];
  /** The height of every getblockhash call, in order. */
  const hashReads: number[] = [];
  const tips = [...(opts.tips ?? [])];
  const hashAt = (h: number) => opts.stale?.[h] ?? blockHash(h);
  const rpc: Rpc = {
    call: async <T>(method: string, params: unknown[] = []): Promise<T> => {
      calls.push(method);
      if (!(ENGINE_NODE_METHODS as readonly string[]).includes(method)) throw new Error(`HTTP 403: ${method} is not in the login's rpcwhitelist`);
      opts.fail?.(method, params);
      const [a, b, c] = params as [string, number, unknown];
      if (method === "getblockchaininfo") return { blocks: tips.length > 0 ? tips.shift() : opts.tip } as T;
      if (method === "getblockhash") {
        hashReads.push(Number(a));
        return hashAt(Number(a)) as T;
      }
      if (method === "gettxspendingprevout") {
        const [{ txid, vout }] = a as unknown as { txid: string; vout: number }[];
        const by = opts.mempoolSpent?.[`${txid}:${vout}`];
        return [{ txid, vout, ...(by ? { spendingtxid: by } : {}) }] as T;
      }
      if (method === "gettxout" && opts.mempoolSpent?.[`${a}:${b}`]) return (c === false ? { confirmations: 3, value: "0.0001" } : null) as T;
      if (method === "gettxout") return ((opts.unspent ?? []).includes(`${a}:${b}`) ? { confirmations: opts.tip - opts.at[a] + 1, value: 0.0001 } : null) as T;
      if (method === "getrawtransaction") {
        if (c === undefined) {
          if ((opts.mempool ?? []).includes(a)) return { hex: "00", txid: a } as T;
          if (opts.txindex) {
            const h = opts.at[a];
            if (h !== undefined) return { hex: "00", txid: a, blockhash: blockHash(h), confirmations: opts.tip - h + 1 } as T;
            throw new Error("No such mempool or blockchain transaction. Use gettransaction for wallet transactions.");
          }
          throw new Error("No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries.");
        }
        const h = opts.at[a];
        if (h !== undefined && blockHash(h) === c) return { blockhash: c, in_active_chain: hashAt(h) === c, confirmations: hashAt(h) === c ? opts.tip - h + 1 : 0 } as T;
        throw new Error("No such transaction found in the provided block. Use gettransaction for wallet transactions.");
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return { rpc, calls, hashReads };
}

const T = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const sendBase = { requestId: "r", requestDigest: "00".repeat(32), plannedSeq: 1, items: [], unsignedTxid: "", psbtSha256: "", fee: "1", feeRateMilli: "1000", signingStarted: true, verifiedA: [], verifiedB: [], events: 1 };
/** parent (release, change spent by child) -> child (cpfp, the send located) -> grandchild (cpfp of the child). */
function cpfpChain(parentState = "final", parentHeight = 101, grandHeight?: number) {
  const parent = { ...sendBase, sendId: "p", sendKind: "release", funding: `${T(0xd1)}:0`, change: `${T(0xa1)}:0`, txid: T(0xa1), state: parentState, height: parentHeight, blockHash: blockHash(parentHeight) } as never as Send;
  const child = { ...sendBase, sendId: "c", sendKind: "cpfp", funding: `${T(0xa1)}:0`, change: `${T(0xb1)}:0`, txid: T(0xb1), state: "broadcast" } as never as Send;
  const grand = grandHeight === undefined ? null : ({ ...sendBase, sendId: "g", sendKind: "cpfp", funding: `${T(0xb1)}:0`, change: `${T(0xe1)}:0`, txid: T(0xe1), state: "confirmed", height: grandHeight, blockHash: blockHash(grandHeight) } as never as Send);
  const unrelated = { ...sendBase, sendId: "u", sendKind: "release", funding: `${T(0xf1)}:0`, change: `${T(0xf2)}:0`, txid: T(0xf2), state: "final", height: 99, blockHash: blockHash(99) } as never as Send;
  return { parent, child, grand, unrelated };
}

test("reconcile: a cpfp whose parent confirmed in the same block and whose only output is spent is found there, never parent-missing", async () => {
  const { parent, child } = cpfpChain();
  const linked = linkedBlocks([parent, child], child);
  assert.deepEqual(linked, { parents: [{ hash: blockHash(101), height: 101 }], children: [] });
  const { rpc, calls } = chainRpc({ tip: 106, at: { [child.txid!]: 101, [parent.txid!]: 101 } });
  assert.deepEqual(await locate(rpc, child, 106, linked), { kind: "block", height: 101, blockHash: blockHash(101) });
  assert.ok(!calls.includes("getblockheader") && !calls.includes("getmempoolentry") && !calls.includes("getblockcount"), calls.join(","));
});

test("reconcile: the linked-block lookup also finds a send mined in a later block than its parent, or an earlier one than its child", async () => {
  const { parent, child, grand } = cpfpChain("final", 101, 105);
  const { rpc } = chainRpc({ tip: 110, at: { [child.txid!]: 103, [parent.txid!]: 101, [grand!.txid!]: 105 } });
  // Parent at 101 and child at 105: the walk covers 101..105.
  assert.deepEqual(await locate(rpc, child, 110, linkedBlocks([parent, child, grand!], child)), { kind: "block", height: 103, blockHash: blockHash(103) });
  // Only the parent known: the walk goes from its block up.
  assert.deepEqual(await locate(rpc, child, 110, linkedBlocks([parent, child], child)), { kind: "block", height: 103, blockHash: blockHash(103) });
  // Only the child known: the walk goes up to its block.
  const childOnly = linkedBlocks([child, grand!], child);
  assert.deepEqual(childOnly, { parents: [], children: [{ hash: blockHash(105), height: 105 }] });
  assert.deepEqual(await locate(rpc, child, 110, childOnly), { kind: "block", height: 103, blockHash: blockHash(103) });
});

test("reconcile: only confirmed sends that are this send's parent or child are linked", () => {
  const { parent, child, grand, unrelated } = cpfpChain("final", 101, 105);
  // An unrelated confirmed send is neither a parent nor a child.
  assert.deepEqual(linkedBlocks([unrelated, child], child), { parents: [], children: [] });
  // A parent or child that is not recorded confirmed (here: seen, with a stale block field) does not count.
  const seenParent = { ...parent, state: "seen" } as Send;
  const seenGrand = { ...grand!, state: "seen" } as Send;
  assert.deepEqual(linkedBlocks([seenParent, seenGrand, child], child), { parents: [], children: [] });
  // A child of another send is not this send's child.
  const otherChild = { ...grand!, funding: `${T(0xc9)}:0` } as Send;
  assert.deepEqual(linkedBlocks([otherChild, child], child), { parents: [], children: [] });
});

test("reconcile: a cpfp whose parent vanished is parent-missing, even when unrelated sends are confirmed", async () => {
  const { child, unrelated } = cpfpChain();
  const { rpc } = chainRpc({ tip: 106, at: {} });
  assert.deepEqual(await locate(rpc, child, 106, linkedBlocks([unrelated, child], child)), { kind: "parent-missing", input: child.funding });
});

test("reconcile: a linked block that left the best chain is never used, and the parent then does not count as confirmed", async () => {
  const { parent, child } = cpfpChain();
  // Height 101 now holds another block: the recorded parent block is stale, and the child sits only in that stale block.
  const { rpc } = chainRpc({ tip: 106, at: { [child.txid!]: 101, [parent.txid!]: 101 }, stale: { 101: T(0x55) } });
  assert.deepEqual(await locate(rpc, child, 106, linkedBlocks([parent, child], child)), { kind: "parent-missing", input: child.funding });
});

test("reconcile: only 'not in this block' answers are swallowed; a transport error in the block lookup is reported", async () => {
  const { parent, child } = cpfpChain();
  const { rpc } = chainRpc({ tip: 106, at: { [child.txid!]: 101 }, fail: (m, p) => { if (m === "getrawtransaction" && p.length === 3) throw new Error("connect ECONNRESET"); } });
  await assert.rejects(locate(rpc, child, 106, linkedBlocks([parent, child], child)), /ECONNRESET/);
});

test("reconcile: without -txindex and without a linked block, a send with every output spent is unknown", async () => {
  const { parent, child } = cpfpChain();
  const { rpc } = chainRpc({ tip: 106, at: { [parent.txid!]: 101 } });
  const where = await locate(rpc, child, 106, linkedBlocks([parent, child], child));
  assert.equal(where.kind, "unknown", "parent confirmed: not parent-missing; the send is in no block the node can show");
});

test("the engine calls only ENGINE_NODE_METHODS (a login whitelisted to exactly those is enough)", () => {
  const dir = new URL("../", import.meta.url).pathname;
  const files = ["node/cli-transfer.ts", "node/reads-node.ts", "node/attest.ts", "node/journal.ts", "node/ledger-store.ts", "node/lock.ts", "pending-change.ts", "preflight.ts", "plan.ts", "reads.ts", "explorer.ts", "indexer-http.ts"];
  const used = new Set<string>();
  for (const f of files) {
    // A file that moved or was renamed fails the test: the list must name every file that talks to the node.
    const src = readFileSync(join(dir, f), "utf8");
    for (const m of src.matchAll(/\.call(?:<[^>(]*(?:\([^)]*\)[^>(]*)*>)?\(\s*"([a-z]+)"/g)) used.add(m[1]);
  }
  assert.ok(used.has("getrawtransaction") && used.has("getblockchaininfo"), [...used].join(","));
  for (const m of used) assert.ok((ENGINE_NODE_METHODS as readonly string[]).includes(m), `${m} is called but not in ENGINE_NODE_METHODS`);
  for (const m of ["getblockcount", "getmempoolentry", "getblockheader"]) assert.ok(!used.has(m), m);
});

test("a held cpfp of a released send is closed at reconcile, and the ledger refuses that close otherwise", async () => {
  const dir = mkdtempSync(join(tmpdir(), "held-"));
  try {
    const store = LedgerStore.open(dir, { network: "regtest" });
    const item = { inscription: `${T(0x31)}i0`, outpoint: `${T(0x31)}:0`, recipient: "x" };
    const plan = (requestId: string, kind: string, funding: string, utx: string, items: unknown[] = []) => {
      const send = sendIdOf(requestId, utx);
      store.append(send, "planned", { requestId, requestDigest: "d".repeat(64), sendKind: kind, items, funding, change: `${utx}:${items.length}`, unsignedTxid: utx, psbtSha256: "f".repeat(64), fee: "100", feeRateMilli: "1000" });
      return send;
    };
    const gift = plan("gift", "gift", `${T(0x41)}:0`, T(0x42), [item]);
    const child = plan("child", "cpfp", `${T(0x42)}:1`, T(0x43));
    const other = plan("other", "cpfp", `${T(0x77)}:0`, T(0x78));
    // The child was signed and held (never broadcast).
    store.append(child, "signing", { pass: "funding" });
    store.append(child, "signed", { txid: T(0x43), rawtx: "00", rawtxSha256: createHash("sha256").update(Buffer.from([0])).digest("hex") });
    assert.throws(() => store.append(child, "released", { proof: { parentReleased: gift } }), /is planned, not released/);
    assert.throws(() => store.append(child, "released", { proof: { parentReleased: other } }), /not the parent whose change this cpfp spends/);
    // While the gift is not released, reconcile leaves the held child alone.
    const before: string[] = [];
    assert.equal(await reconcile(store, chainRpc({ tip: 110, at: {} }).rpc, (l) => before.push(l)), 0, before.join("\n"));
    assert.equal(store.send(child)?.state, "parent-missing", "not closed: the parent is only missing, not released");
    // The gift's funding coin is spent six deep by the release that replaced it: the gift is released.
    store.append(gift, "released", { proof: { input: `${T(0x41)}:0`, spentBy: T(0x44), height: 101, confirmations: 6 } });
    assert.throws(() => store.append(gift, "released", { proof: { parentReleased: child } }), /cannot be released/);
    const { rpc, calls } = chainRpc({ tip: 110, at: {} });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith(`released ${child}: its parent ${gift} is released`)), lines.join("\n"));
    assert.equal(store.send(child)?.state, "released");
    assert.equal(store.send(other)?.state, "planned", "an unrelated cpfp is untouched");
    // Only a cpfp is closed through its parent: a release that spends the same change is refused that proof.
    const rel = plan("rel", "release", `${T(0x42)}:1`, T(0x45));
    assert.throws(() => store.append(rel, "released", { proof: { parentReleased: gift } }), /only a cpfp is released through its parent/);
    assert.ok(calls.every((m) => (ENGINE_NODE_METHODS as readonly string[]).includes(m)));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: a block answer whose confirmations do not match the best chain at that height is not used", async () => {
  const { parent, child } = cpfpChain();
  const { rpc } = chainRpc({ tip: 106, at: { [child.txid!]: 101, [parent.txid!]: 101 } });
  // The node says the send is in the block but with one confirmation too many: the height it implies holds another block.
  const lying: Rpc = { call: async <T>(m: string, p: unknown[] = []): Promise<T> => {
    const r = await rpc.call<T>(m, p);
    const a = r as unknown as { confirmations?: number } | null;
    return (m === "getrawtransaction" && p.length === 3 && a && typeof a.confirmations === "number" ? { ...a, confirmations: a.confirmations + 1 } : r) as T;
  } };
  assert.notEqual((await locate(lying, child, 106, linkedBlocks([parent, child], child))).kind, "block");
});

test("RPC amounts are read as exact bits, as decimal strings or numbers", () => {
  assert.equal(amountBits("209.96734556"), 20_996_734_556n);
  assert.equal(amountBits("0.0001"), 10_000n);
  assert.equal(amountBits(0.0001), 10_000n);
  assert.throws(() => amountBits("1.123456789"), /bad amount/);
  assert.throws(() => amountBits(null), /bad amount/);
});

/** A ledger in a temp dir with sends moved to broadcast: plan, sign, broadcast. */
function broadcastLedger(dir: string) {
  const store = LedgerStore.open(dir, { network: "regtest" });
  const send = (requestId: string, kind: string, funding: string, txid: string, items: unknown[] = [], extra: Record<string, unknown> = {}) => {
    const id = sendIdOf(requestId, txid);
    store.append(id, "planned", { requestId, requestDigest: "d".repeat(64), sendKind: kind, items, funding, change: `${txid}:${items.length}`, unsignedTxid: txid, psbtSha256: "f".repeat(64), fee: "100", feeRateMilli: "1000", ...extra });
    if (items.length > 0) {
      store.append(id, "signing", { pass: "holder" });
      store.append(id, "holder-signed", { psbtSha256: "e".repeat(64) });
    }
    store.append(id, "signing", { pass: "funding" });
    store.append(id, "signed", { txid, rawtx: "00", rawtxSha256: createHash("sha256").update(Buffer.from([0])).digest("hex") });
    store.append(id, "broadcast", { txid });
    return id;
  };
  return { store, send };
}

test("reconcile: a release, its cpfp and a cpfp of that, mined in one block without -txindex, are all final after one run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-"));
  try {
    const { store, send } = broadcastLedger(dir);
    // Ledger order is the worst case: the release is looked at first, and only the last cpfp has an unspent output.
    const rel = send("rel", "release", `${T(0x61)}:0`, T(0x62));
    const c1 = send("c1", "cpfp", `${T(0x62)}:0`, T(0x63));
    const c2 = send("c2", "cpfp", `${T(0x63)}:0`, T(0x64));
    const { rpc, calls, hashReads } = chainRpc({ tip: 110, at: { [T(0x62)]: 101, [T(0x63)]: 101, [T(0x64)]: 101 }, unspent: [`${T(0x64)}:0`] });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    for (const id of [rel, c1, c2]) assert.equal(store.send(id)?.state, "final", `${id}: ${lines.join("\n")}`);
    assert.ok(hashReads.length > 0);
    const events = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".jsonl"))!), "utf8");
    assert.ok(!/parent-missing/.test(events), "no parent-missing line is ever written");
    assert.ok(!lines.some((l) => /cannot say/.test(l)), lines.join("\n"));
    assert.ok(calls.every((m) => (ENGINE_NODE_METHODS as readonly string[]).includes(m)));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile without -txindex: a gift replaced in the mempool by its release is conflicted, the release seen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replaced-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const item = { inscription: `${T(0x71)}i0`, outpoint: `${T(0x71)}:0`, recipient: "x" };
    const gift = send("gift", "gift", `${T(0x72)}:0`, T(0x73), [item]);
    const rel = send("rel", "release", `${T(0x72)}:0`, T(0x74), [], { releases: gift });
    // The release took the gift's funding coin in the mempool; the gift's item is no longer spent by anything.
    const { rpc } = chainRpc({ tip: 110, at: {}, mempool: [T(0x74)], unspent: [item.outpoint], mempoolSpent: { [`${T(0x72)}:0`]: T(0x74) } });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.equal(store.send(gift)?.state, "conflicted", lines.join("\n"));
    assert.equal(store.send(rel)?.state, "seen");
    // The node not naming the spender changes nothing: spent in the mempool only means the send cannot be in a block.
    const bare: Rpc = { call: async <R>(m: string, p: unknown[] = []): Promise<R> => {
      if (m === "gettxspendingprevout") return [] as R;
      return rpc.call<R>(m, p);
    } };
    const g = store.send(gift)!;
    assert.deepEqual(await locate(bare, { ...g, state: "broadcast" }, 110), { kind: "conflict", input: `${T(0x72)}:0` });
    assert.deepEqual(await locate(rpc, { ...g, state: "broadcast" }, 110), { kind: "conflict", input: `${T(0x72)}:0`, spentBy: T(0x74) });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: a height mismatch reads the tip once more before it calls the block off the best chain", async () => {
  const { parent, child } = cpfpChain();
  // The node is at 107; the first tip read said 106 (a block arrived in between).
  const stale = chainRpc({ tip: 107, at: { [child.txid!]: 101, [parent.txid!]: 101 }, unspent: [`${child.txid}:0`], tips: [107] });
  assert.deepEqual(await locate(stale.rpc, child, 106), { kind: "block", height: 101, blockHash: blockHash(101) });
  const viaBlock = chainRpc({ tip: 107, at: { [child.txid!]: 101 }, tips: [107] });
  assert.equal(await inBlock(viaBlock.rpc, child.txid!, blockHash(101), 106), 101);
  const indexed = chainRpc({ tip: 107, at: { [child.txid!]: 101 }, txindex: true, tips: [107] });
  assert.deepEqual(await locate(indexed.rpc, child, 106), { kind: "block", height: 101, blockHash: blockHash(101) });
  // The tip did not move: no second read of the transaction, the mismatch stands.
  const still = chainRpc({ tip: 106, at: { [child.txid!]: 101 } });
  const lying: Rpc = { call: async <R>(m: string, p: unknown[] = []): Promise<R> => {
    const r = await still.rpc.call<R>(m, p);
    return (m === "getrawtransaction" && p.length === 3 ? { ...(r as object), confirmations: 7 } : r) as R;
  } };
  assert.equal(await inBlock(lying, child.txid!, blockHash(101), 106), null);
  assert.equal(still.calls.filter((m) => m === "getrawtransaction").length, 1);
});

test("reconcile with -txindex: a block the node names that is not on the best chain at its height is refused", async () => {
  const { child } = cpfpChain();
  const { rpc } = chainRpc({ tip: 106, at: { [child.txid!]: 101 }, txindex: true, stale: { 101: T(0x55) } });
  await assert.rejects(locate(rpc, child, 106), /is in block .* which is not at height 101 of the best chain/);
  const ok = chainRpc({ tip: 106, at: { [child.txid!]: 101 }, txindex: true });
  assert.deepEqual(await locate(ok.rpc, child, 106), { kind: "block", height: 101, blockHash: blockHash(101) });
});

test("reconcile: a block's 'not here' answer is read once per run (the linked walk is not repeated per pass)", async () => {
  const { parent, child } = cpfpChain("final", 101);
  const { rpc, calls } = chainRpc({ tip: 110, at: { [parent.txid!]: 101 } });
  const notHere = new Set<string>();
  await locate(rpc, child, 110, linkedBlocks([parent, child], child), notHere);
  const first = calls.filter((m) => m === "getrawtransaction").length;
  await locate(rpc, child, 110, linkedBlocks([parent, child], child), notHere);
  assert.equal(calls.filter((m) => m === "getrawtransaction").length - first, 1, "only the mempool read repeats");
});

test("the explorer's output fact names the mempool spender from the same outspend answer, never a confirmed one", async () => {
  const base = { version: 2, inputs: [{ txid: T(0x81), vout: 0, script: new Uint8Array(), sequence: 0xfffffffd, witness: [] }], outputs: [{ value: 10_000n, script: new Uint8Array([0x51]) }], locktime: 0 };
  const txid = txidOfRaw(base);
  let outspend: unknown = { spent: true, txid: T(0x82), vin: 0, status: { confirmed: false } };
  let outspendReads = 0;
  const fetcher = (async (input: string | URL) => {
    const api = new URL(String(input)).pathname.replace(/^\/api/, "");
    const r = (body: unknown, json = true) => new Response(json ? JSON.stringify(body) : String(body), { status: 200 });
    if (api === `/tx/${txid}/hex`) return r(bytesToHex(serializeTx(base)), false);
    if (api === `/tx/${txid}/status`) return r({ confirmed: true, block_height: 100 });
    if (api === `/tx/${txid}/outspend/0`) {
      outspendReads += 1;
      return r(outspend);
    }
    if (api === "/blocks/tip/height") return r(105, false);
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const fact = await explorerChain("http://localhost:9", "regtest", fetcher).output(`${txid}:0`);
  assert.equal(fact.mempoolSpent, true);
  assert.equal(fact.mempoolSpender, T(0x82));
  assert.equal(outspendReads, 1);
  outspend = { spent: true, txid: T(0x82), vin: 0, status: { confirmed: true } };
  const mined = await explorerChain("http://localhost:9", "regtest", fetcher).output(`${txid}:0`);
  assert.equal(mined.spent, true);
  assert.equal(mined.mempoolSpender, undefined, "a confirmed spender is not a mempool spender");
});

test("reconcile: a chain of six cpfps mined in one block, listed in the worst order, is final after one run (the pass cap is the number of sends)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chain6-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const ids = [send("s0", "release", `${T(0x90)}:0`, T(0x91))];
    for (let k = 1; k <= 5; k += 1) ids.push(send(`s${k}`, "cpfp", `${T(0x91 + k - 1)}:0`, T(0x91 + k)));
    const at = Object.fromEntries([0, 1, 2, 3, 4, 5].map((k) => [T(0x91 + k), 101]));
    const { rpc, hashReads } = chainRpc({ tip: 110, at, unspent: [`${T(0x96)}:0`] });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    for (const id of ids) assert.equal(store.send(id)?.state, "final", `${id}: ${lines.join("\n")}`);
    assert.ok(!/parent-missing/.test(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".jsonl"))!), "utf8")));
    assert.ok(hashReads.length > 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: a block's miss for one send never hides another send in the same block (the cache key has the txid)", async () => {
  const notHere = new Set<string>();
  const { rpc } = chainRpc({ tip: 110, at: { [T(0xa2)]: 101 } });
  assert.equal(await inBlock(rpc, T(0xa1), blockHash(101), 110, notHere), null);
  assert.equal(notHere.size, 1);
  assert.equal(await inBlock(rpc, T(0xa2), blockHash(101), 110, notHere), 101, "the other send in that block is still found");
  assert.equal(await inBlock(rpc, T(0xa1), blockHash(101), 110, notHere), null);
});

test("reconcile with -txindex: when the second answer is not in a block, the send is located again from it", async () => {
  const { child } = cpfpChain();
  const mempool: string[] = [];
  const { rpc } = chainRpc({ tip: 106, at: { [child.txid!]: 101 }, txindex: true, stale: { 101: T(0x55) }, mempool });
  // The node's first answer names a block that is off the best chain; by the time the tip is read again the send is in the mempool.
  const moving: Rpc = { call: async <R>(m: string, p: unknown[] = []): Promise<R> => {
    if (m === "getblockchaininfo") mempool.push(child.txid!);
    return rpc.call<R>(m, p);
  } };
  assert.deepEqual(await locate(moving, child, 106), { kind: "mempool" });
});


/** Two sends recorded `confirmed` in block 101, and a ledger to hold them. */
function confirmedPair(dir: string) {
  const { store, send } = broadcastLedger(dir);
  const a = send("a", "release", `${T(0xc1)}:0`, T(0xc2));
  const b = send("b", "release", `${T(0xc3)}:0`, T(0xc4));
  for (const [id, txid] of [[a, T(0xc2)], [b, T(0xc4)]]) store.append(id, "confirmed", { txid, height: 101, blockHash: blockHash(101) });
  return { store, a, b };
}

test("reconcile: a block replaced between two checks in one run is never recorded final; the second send is reorged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reorg-"));
  try {
    const { store, a, b } = confirmedPair(dir);
    const opts = { tip: 107, at: {}, stale: {} as Record<number, string> };
    const { rpc } = chainRpc(opts);
    let reads = 0;
    // The reorg lands right after the first send's check read block 101.
    const moving: Rpc = { call: async <R>(m: string, p: unknown[] = []): Promise<R> => {
      const r = await rpc.call<R>(m, p);
      if (m === "getblockhash" && Number(p[0]) === 101 && (reads += 1) === 1) opts.stale[101] = T(0x55);
      return r;
    } };
    const lines: string[] = [];
    assert.equal(await reconcile(store, moving, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.equal(store.send(a)?.state, "final", "checked before the reorg, six deep");
    assert.equal(store.send(b)?.state, "reorged", lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith(`reorged ${b}:`)), lines.join("\n"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: the depth for final is read live, not from the tip taken at the start of the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "depth-"));
  try {
    const { store, a, b } = confirmedPair(dir);
    // The run starts at tip 107; by the time the sends are checked the chain is three blocks shorter (a reorg to a shorter best chain).
    const { rpc } = chainRpc({ tip: 107, at: {}, tips: [107, 103, 103] });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.equal(store.send(a)?.state, "confirmed", "only 3 deep now: not final");
    assert.equal(store.send(b)?.state, "confirmed");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: a block found during the run that is replaced before it is written is not recorded confirmed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "found-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const id = send("lone", "release", `${T(0xd1)}:0`, T(0xd2));
    const opts = { tip: 110, at: { [T(0xd2)]: 101 }, unspent: [`${T(0xd2)}:0`], stale: {} as Record<number, string> };
    const { rpc } = chainRpc(opts);
    // Found through its unspent output (reads block 101), then block 101 is replaced before the write.
    const moving: Rpc = { call: async <R>(m: string, p: unknown[] = []): Promise<R> => {
      const r = await rpc.call<R>(m, p);
      if (m === "getrawtransaction" && p.length === 3) opts.stale[101] = T(0x55);
      return r;
    } };
    const lines: string[] = [];
    assert.equal(await reconcile(store, moving, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.equal(store.send(id)?.state, "broadcast", "not recorded on a replaced block");
    assert.ok(lines.some((l) => /was replaced during this run/.test(l)), lines.join("\n"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: block hashes read in one pass are not trusted in the next", async () => {
  const dir = mkdtempSync(join(tmpdir(), "passes-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const rel = send("rel", "release", `${T(0xe1)}:0`, T(0xe2));
    const c1 = send("c1", "cpfp", `${T(0xe2)}:0`, T(0xe3));
    const c2 = send("c2", "cpfp", `${T(0xe3)}:0`, T(0xe4));
    const opts = { tip: 104, at: { [T(0xe2)]: 101, [T(0xe3)]: 101, [T(0xe4)]: 101 }, unspent: [`${T(0xe4)}:0`], stale: {} as Record<number, string> };
    const { rpc } = chainRpc(opts);
    let settled = 0;
    // Pass 1 records c2 in block 101. Then block 101 is replaced, but the node still answers for c1 as if it were in the old block.
    const moving: Rpc = { call: async <R>(m: string, p: unknown[] = []): Promise<R> => {
      // The one live check of c2 right after it is written sees the old block; every read after it sees the new one.
      if (store.send(c2)?.state === "confirmed" && m === "getblockhash" && Number(p[0]) === 101 && (settled += 1) > 1) opts.stale[101] = T(0x55);
      const r = await rpc.call<R>(m, p);
      if (m === "getrawtransaction" && p.length === 3 && p[0] === T(0xe3) && opts.stale[101]) return { blockhash: p[2], in_active_chain: true, confirmations: 4 } as R;
      return r;
    } };
    const lines: string[] = [];
    await reconcile(store, moving, (l) => lines.push(l));
    assert.equal(store.send(c2)?.state, "confirmed");
    assert.notEqual(store.send(c1)?.state, "confirmed", lines.join("\n"));
    assert.ok(!lines.some((l) => /was replaced during this run/.test(l)), "the cached hash was dropped, so the old block is not even tried: " + lines.join("\n"));
    void rel;
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: each height's block hash is read once per pass, however many sends walk it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "walk-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const p1 = send("p1", "release", `${T(0xf1)}:0`, T(0xf2));
    const p2 = send("p2", "release", `${T(0xf3)}:0`, T(0xf4));
    for (const [id, txid] of [[p1, T(0xf2)], [p2, T(0xf4)]]) store.append(id, "confirmed", { txid, height: 101, blockHash: blockHash(101) });
    send("c1", "cpfp", `${T(0xf2)}:0`, T(0xf5));
    send("c2", "cpfp", `${T(0xf4)}:0`, T(0xf6));
    // Both children are nowhere: each walks 101..110.
    const { rpc, hashReads } = chainRpc({ tip: 110, at: { [T(0xf2)]: 101, [T(0xf4)]: 101 } });
    await reconcile(store, rpc, () => {});
    for (let h = 102; h <= 110; h += 1) assert.equal(hashReads.filter((x) => x === h).length, 1, `height ${h}: ${hashReads.join(",")}`);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: a confirmed send whose block is above a shorter best chain is reorged, not an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "short-"));
  try {
    const { store, a } = confirmedPair(dir);
    // The best chain is now at 100: asking for the hash at 101 is "out of range", as on a real node.
    const { rpc } = chainRpc({ tip: 100, at: {}, fail: (m, p) => { if (m === "getblockhash" && Number(p[0]) > 100) throw Object.assign(new Error("getblockhash failed: Block height out of range"), { code: -8 }); } });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith(`reorged ${a}:`)), lines.join("\n"));
    assert.notEqual(store.send(a)?.state, "confirmed");
    assert.notEqual(store.send(a)?.state, "final");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcile: the note for a send the node cannot place without -txindex names how to record a spend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "unknown-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const id = send("lone", "release", `${T(0xb1)}:0`, T(0xb2));
    // Its input is gone from the chain and the mempool, it is nowhere, and the node has no -txindex.
    const { rpc } = chainRpc({ tip: 110, at: {} });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 0, lines.join("\n"));
    assert.equal(store.send(id)?.state, "broadcast", "left as it is");
    const note = lines.find((l) => l.startsWith(`send ${id}:`)) ?? "";
    assert.match(note, new RegExp(`Left as broadcast\\. If another transaction spent that input, record it with \`release --send ${id} --spent-by TXID --block HASH\``), note);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** An error as the node's client makes it. */
const rpcErr = (message: string, code: unknown = null) => Object.assign(new Error(message), { code });

test("reconcile: only the node's exact out-of-range answer counts as a replaced block; any other getblockhash error is reported", async () => {
  // The match is exact: no prefix, suffix, other case or whitespace, and only the number -8 (never the string "-8").
  const others: [string, unknown][] = [
    ["getblockhash failed: HTTP 500 out of range", null],
    ["getblockhash failed: Block height out of range", null],
    ["getblockhash failed: Block height out of range", -1],
    ["getblockhash failed: proxy says Block height out of range", -8],
    ["getblockhash failed: connect ECONNRESET", null],
    ["getblockhash failed: Block height out of range.", -8],
    ["getblockhash failed: Block height out of range at height 5", -8],
    ["getblockhash failed: block height out of range", -8],
    ["getblockhash failed: Block height out of range ", -8],
    ["getblockhash failed: Block height out of range", "-8"],
    ["getblockhash failed: Invalid parameter", -8],
  ];
  for (const [message, code] of others) {
    const dir = mkdtempSync(join(tmpdir(), "range-"));
    try {
      const { store, a } = confirmedPair(dir);
      const { rpc } = chainRpc({ tip: 107, at: {}, fail: (m) => { if (m === "getblockhash") throw rpcErr(message, code); } });
      const lines: string[] = [];
      assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 1, `${message} (${JSON.stringify(code)}): ${lines.join("\n")}`);
      assert.ok(lines.some((l) => l.startsWith(`ERROR send ${a}: ${message}`)), lines.join("\n"));
      assert.equal(store.send(a)?.state, "confirmed", "not reorged on an error");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // A block found during the run: the same error there is reported too, and nothing is recorded.
  const dir = mkdtempSync(join(tmpdir(), "range2-"));
  try {
    const { store, send } = broadcastLedger(dir);
    const id = send("lone", "release", `${T(0xd1)}:0`, T(0xd2));
    let seen = 0;
    const { rpc } = chainRpc({ tip: 110, at: { [T(0xd2)]: 101 }, unspent: [`${T(0xd2)}:0`], fail: (m, p) => { if (m === "getblockhash" && Number(p[0]) === 101 && (seen += 1) > 1) throw rpcErr("getblockhash failed: HTTP 500 out of range"); } });
    const lines: string[] = [];
    assert.equal(await reconcile(store, rpc, (l) => lines.push(l)), 1, lines.join("\n"));
    assert.equal(store.send(id)?.state, "broadcast");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the node client keeps the RPC error code, and a real -8 answer from a node-like server is the exact one reconcile accepts", async () => {
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const real = globalThis.fetch;
  try {
    globalThis.fetch = answer(500, { result: null, error: { code: -8, message: "Block height out of range" }, id: 1 });
    const e = await httpRpc("http://127.0.0.1:1/", { user: "user", password: "secret-value" }).call("getblockhash", [999999]).then(() => null, (x: Error & { code?: unknown }) => x);
    assert.equal(e?.message, "getblockhash failed: Block height out of range");
    assert.equal(e?.code, -8);
    globalThis.fetch = answer(500, { result: null, error: { code: -1, message: "out of range" }, id: 1 });
    const o = await httpRpc("http://127.0.0.1:1/", { user: "user", password: "secret-value" }).call("getblockhash", [1]).then(() => null, (x: Error & { code?: unknown }) => x);
    assert.equal(o?.code, -1);
    // A code that is not a JSON number is not kept, and not coerced: the string "-8" is no -8.
    globalThis.fetch = answer(500, { result: null, error: { code: "-8", message: "Block height out of range" }, id: 1 });
    const t = await httpRpc("http://127.0.0.1:1/", { user: "user", password: "secret-value" }).call("getblockhash", [999999]).then(() => null, (x: Error & { code?: unknown }) => x);
    assert.equal(t?.message, "getblockhash failed: Block height out of range");
    assert.equal(t?.code, null);
  } finally {
    globalThis.fetch = real;
  }
});

test("reconcile: the check before a new confirmed reads the tip before the block hash, as settle does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "order-"));
  try {
    const { store, send } = broadcastLedger(dir);
    send("lone", "release", `${T(0xd1)}:0`, T(0xd2));
    const { rpc, calls } = chainRpc({ tip: 110, at: { [T(0xd2)]: 101 }, unspent: [`${T(0xd2)}:0`] });
    await reconcile(store, rpc, () => {});
    // Before the write: tip, hash; then settle reads the tip and the hash again.
    assert.deepEqual(calls.slice(-4), ["getblockchaininfo", "getblockhash", "getblockchaininfo", "getblockhash"], calls.join(","));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
