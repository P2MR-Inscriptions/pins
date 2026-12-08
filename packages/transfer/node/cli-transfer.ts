// SPDX-License-Identifier: Apache-2.0

/**
 * The keyless transfer CLI. It holds no key and never takes RPC credentials as arguments.
 *
 *   plan         --policy p.json --request r.json --ledger DIR --rpc URL --indexer URL --out DIR
 *   verify-psbt  --stage a|b --policy p.json (--request r.json --psbt FILE | --bundle b.json) --facts traced|indexer
 *                [--explorer URL] [--pins-indexer URL] [--funding-allow FILE] [--ledger-copy FILE --ledger-head HASH]
 *   confirm-code --stage a|b --ledger DIR --send ID --code CODE
 *   signing      --ledger DIR --send ID --pass holder|funding
 *   holder-signed --ledger DIR --send ID --policy p.json --psbt FILE
 *   signed       --ledger DIR --send ID --policy p.json --psbt FILE
 *   broadcast    --ledger DIR --send ID --policy p.json --rpc URL --indexer URL
 *   reconcile    --ledger DIR --policy p.json --rpc URL
 *   void         --ledger DIR --send ID
 *   status       --ledger DIR
 *
 * `verify-psbt` runs on the operator's computer. On mainnet its only source is the official explorer, by provenance
 * tracing (`--facts traced`, the default there); `--pins-indexer` is accepted on testnet4 and regtest only.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, hexToBytes, psbtUnsignedTransaction } from "@qbit-oss/protocol";
import { init, verify as pqcVerify } from "@qbit-oss/pqc";
import { parseEnvelopes } from "../../inscriber/script.ts";
import { OFFICIAL_EXPLORERS, explorerChain, explorerTxs } from "../explorer.ts";
import { httpIndexer } from "../indexer-http.ts";
import { indexerIndependentFacts, tracedIndependentFacts, type IndependentFacts } from "../independent.ts";
import { coinOfKey } from "../keys.ts";
import { replay, requestDigest, viewOf, type Send } from "../ledger.ts";
import { checkHolderPass, codeOfPsbt, finishTransfer, planTransfer, printout } from "../plan.ts";
import { blocking, preflight } from "../preflight.ts";
import { readPsbt, verifyTransferPsbt } from "../psbt.ts";
import { gatherFacts } from "../reads.ts";
import { DUST_BITS, capFromText, maxFeeRateQbtPerKvb, resolveCaps } from "../shape.ts";
import { sha256Hex as shaHex, txidOf, verifyCode } from "../tx.ts";
import type { AllowRow, Network, Policy, Problem, TransferRequest } from "../types.ts";
import { LedgerStore } from "./ledger-store.ts";
import { nodeChain, nodeRpc, refuseCredentialFlags, rpcAuth } from "./reads-node.ts";

type Flags = Record<string, string | boolean | undefined>;

export function parseFlags(args: string[]): { command: string; flag: Flags } {
  const [command = "help", ...rest] = args;
  const flag: Flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const eq = arg.indexOf("=");
    if (eq > 0) flag[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (rest[i + 1] !== undefined && !rest[i + 1].startsWith("--")) flag[arg.slice(2)] = rest[++i];
    else flag[arg.slice(2)] = true;
  }
  refuseCredentialFlags(flag);
  return { command, flag };
}

const need = (flag: Flags, name: string): string => {
  const value = flag[name];
  if (typeof value !== "string" || value === "") throw new Error(`missing --${name}`);
  return value;
};
const json = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const big = (value: unknown, name: string): bigint => {
  if (typeof value === "bigint") return value;
  if (typeof value !== "string" && typeof value !== "number") throw new Error(`${name} is missing`);
  if (!/^[0-9]+$/.test(String(value))) throw new Error(`${name} must be a whole number`);
  return BigInt(value);
};
const NETWORKS: Network[] = ["mainnet", "testnet4", "regtest"];

export type PolicyFile = { policy: Policy; network: Network; holderKey: string; fundingKey: string; allow: AllowRow[]; fundingAllow: string[] };

/** Policy file: keys, network, caps (absent = default, "disabled" = explicit opt-out), allow-list. */
export function loadPolicy(path: string): PolicyFile {
  const p = json(path);
  const network = p.network as Network;
  if (!NETWORKS.includes(network)) throw new Error("the policy names no known network");
  const allow = ((p.allow as Record<string, unknown>[]) ?? []).map((r) => {
    const row: AllowRow = { inscription: String(r.inscription), outpoint: String(r.outpoint), contentType: String(r.contentType), value: big(r.value, "allow value") };
    if (r.recordKind === "genesis" || r.recordKind === "leaf-list") row.recordKind = r.recordKind;
    if (typeof r.label === "string") row.label = r.label;
    return row;
  });
  const cap = (v: unknown, name: string) => (v === undefined ? undefined : capFromText(String(v), name));
  const caps = resolveCaps({ maxFee: cap(p.maxFee, "maxFee"), maxFeeRateMilli: cap(p.maxFeeRateMilli, "maxFeeRate") });
  const policy: Policy = {
    allow,
    expectedHeld: (p.expectedHeld as Policy["expectedHeld"]) ?? [],
    canaries: (p.canaries as Policy["canaries"]) ?? [],
    forbidRecipients: (p.forbidRecipients as string[]) ?? [],
    minFeeRateMilli: big(p.minFeeRateMilli ?? 1000, "minFeeRateMilli"),
    caps,
    itemConfirmations: Number(p.itemConfirmations ?? 6),
    fundingConfirmations: Number(p.fundingConfirmations ?? 1),
    changeFloor: big(p.changeFloor ?? DUST_BITS, "changeFloor"),
    mainnet: network === "mainnet",
    collection: (p.collection as Policy["collection"]) ?? null,
  };
  if (typeof p.coldAddress === "string") policy.coldAddress = p.coldAddress;
  if (Array.isArray(p.recordTxids)) policy.recordTxids = (p.recordTxids as unknown[]).map(String);
  return { policy, network, holderKey: String(p.holderKey), fundingKey: String(p.fundingKey), allow, fundingAllow: (p.fundingAllow as string[]) ?? [] };
}

export function loadRequest(path: string, pf: PolicyFile): TransferRequest {
  return requestFrom(json(path), pf);
}

/**
 * A `pins-transfer-bundle/1` file (saved from an admin panel): the request and the PSBT are taken from it, the policy
 * never is. The operator's own policy file governs; the bundle's network and keys must match it exactly.
 */
export function loadBundle(path: string, pf: PolicyFile): { request: TransferRequest; psbt: Uint8Array } {
  const b = json(path);
  if (b.kind !== "pins-transfer-bundle/1") throw new Error("the bundle is not a pins-transfer-bundle/1 file");
  const bp = (b.policy ?? {}) as Record<string, unknown>;
  for (const field of ["network", "holderKey", "fundingKey"] as const) {
    const mine = field === "network" ? pf.network : pf[field];
    if (String(bp[field]).toLowerCase() !== mine.toLowerCase()) throw new Error(`the bundle's ${field} does not match your policy file`);
  }
  if (typeof b.psbt !== "string" || !/^([0-9a-f]{2})+$/i.test(b.psbt)) throw new Error("the bundle holds no PSBT");
  return { request: requestFrom((b.request ?? {}) as Record<string, unknown>, pf), psbt: hexToBytes(b.psbt.toLowerCase()) };
}

function requestFrom(r: Record<string, unknown>, pf: PolicyFile): TransferRequest {
  if (r.network !== pf.network) throw new Error(`the request is for ${String(r.network)}, the policy for ${pf.network}`);
  const request: TransferRequest = {
    requestId: String(r.requestId),
    network: pf.network,
    kind: r.kind as TransferRequest["kind"],
    holderKey: pf.holderKey,
    fundingKey: pf.fundingKey,
    items: ((r.items as TransferRequest["items"]) ?? []).map((i) => ({ ...i })),
    funding: String(r.funding),
    feeRateMilli: big(r.feeRateMilli, "feeRateMilli"),
  };
  if (r.acceptDuplicateRecipients === true) request.acceptDuplicateRecipients = true;
  return request;
}

function show(problems: Problem[], out: (line: string) => void): boolean {
  for (const p of problems) out(`${p.warning ? "warning" : "REFUSED"} [${p.code}] ${p.message}`);
  return blocking(problems).length === 0;
}

async function verifier() {
  await init();
  return (pk: Uint8Array, msg: Uint8Array, sig: Uint8Array) => pqcVerify(pk, msg, sig);
}

/** The independent source of `verify-psbt`. Mainnet: traced through the official explorer only. */
export function independentSource(flag: Flags, pf: PolicyFile, fetcher: typeof fetch = fetch): IndependentFacts {
  const facts = typeof flag.facts === "string" ? flag.facts : pf.network === "mainnet" ? "traced" : "";
  const official = OFFICIAL_EXPLORERS[pf.network];
  if (pf.network === "mainnet") {
    if (facts !== "traced") throw new Error("on mainnet, verify-psbt uses only provenance tracing through the official explorer");
    if (flag["pins-indexer"] !== undefined) throw new Error("--pins-indexer is refused on mainnet");
    if (flag.explorer !== undefined && flag.explorer !== official) throw new Error(`on mainnet the explorer is ${official} only`);
  }
  const explorer = typeof flag.explorer === "string" ? flag.explorer : official;
  if (!explorer) throw new Error(`there is no official explorer for ${pf.network}; give --explorer`);
  const chain = explorerChain(explorer, pf.network, fetcher);
  if (facts === "indexer") {
    return indexerIndependentFacts(chain, httpIndexer(need(flag, "pins-indexer"), fetcher), pf.network);
  }
  if (facts !== "traced") throw new Error("give --facts traced or --facts indexer");
  const engineChange = new Map<string, { funding: string; items: number }>();
  if (typeof flag["ledger-copy"] === "string") {
    const lines = readFileSync(flag["ledger-copy"], "utf8").split("\n").filter((l) => l.length > 0);
    const { sends, head } = replay(lines, pf.policy.mainnet);
    const expected = need(flag, "ledger-head");
    if (head.hash !== expected) throw new Error(`the ledger copy ends at ${head.hash}, not the head ${expected} you recorded`);
    for (const s of sends.values()) if (s.txid) engineChange.set(s.change, { funding: s.funding, items: s.items.length });
  }
  const fundingAllow = typeof flag["funding-allow"] === "string" ? (JSON.parse(readFileSync(flag["funding-allow"], "utf8")) as string[]) : pf.fundingAllow;
  return tracedIndependentFacts({ network: pf.network, chain, txs: explorerTxs(explorer, fetcher), decode: (script) => parseEnvelopes(script), allow: pf.allow, fundingAllow, engineChange });
}

function sendOf(store: LedgerStore, flag: Flags): Send {
  const send = store.send(need(flag, "send"));
  if (!send) throw new Error("no such send");
  return send;
}

export async function run(args: string[], out: (line: string) => void = console.log, fetcher: typeof fetch = fetch): Promise<number> {
  const { command, flag } = parseFlags(args);
  if (command === "verify-psbt") {
    const pf = loadPolicy(need(flag, "policy"));
    if (flag.bundle !== undefined && (flag.request !== undefined || flag.psbt !== undefined)) throw new Error("use --bundle or --request with --psbt, not both");
    const { request, psbt: bytes } = flag.bundle !== undefined ? loadBundle(need(flag, "bundle"), pf) : { request: loadRequest(need(flag, "request"), pf), psbt: new Uint8Array(readFileSync(need(flag, "psbt"))) };
    const stage = need(flag, "stage");
    if (stage !== "a" && stage !== "b") throw new Error("--stage is a or b");
    const source = independentSource(flag, pf, fetcher);
    out(`source: ${source.source}`);
    let facts;
    try {
      facts = await source.facts(request, pf.policy);
    } catch (error) {
      out(`REFUSED ${(error as Error).message}`);
      return 1;
    }
    const problems = preflight(request, facts, pf.policy, { ledger: null });
    const values = { items: request.items.map((i) => facts.items[i.outpoint]?.value ?? -1n), funding: facts.funding.value ?? -1n };
    if (request.kind === "release" || request.kind === "cpfp") values.items = [];
    problems.push(...verifyTransferPsbt(bytes, { request, values, caps: pf.policy.caps, changeFloor: pf.policy.changeFloor, indexed: { ...facts.itemsIndexed, [request.funding]: facts.fundingIndexed } }));
    const fee = values.items.reduce((a, b) => a + b, 0n) + values.funding - readPsbtOutTotal(bytes);
    let code = codeOfPsbt(bytes);
    if (stage === "b") {
      const unsigned = printoutTxid(bytes);
      const finished = finishTransfer(bytes, request, unsigned, fee, pf.policy.minFeeRateMilli, await verifier());
      if (!finished.ok) problems.push(...finished.problems);
      else code = finished.codeB;
    }
    const ok = show(problems, out);
    if (!ok) {
      out("No code: fix the problems above.");
      return 1;
    }
    for (const line of printout(bytes, request, fee, code)) out(line);
    return 0;
  }
  if (command === "status") {
    const store = LedgerStore.open(need(flag, "ledger"), { mainnet: flag.mainnet === true });
    try {
      const head = store.head();
      out(`head ${head.seq} ${head.hash}`);
      for (const s of store.all()) out(`${s.sendId} ${s.sendKind} ${s.state} items=${s.items.length} funding=${s.funding}${s.txid ? ` txid=${s.txid}` : ""}`);
    } finally {
      store.close();
    }
    return 0;
  }
  const pf = loadPolicy(need(flag, "policy"));
  const store = LedgerStore.open(need(flag, "ledger"), { mainnet: pf.policy.mainnet });
  try {
    const rpcFor = () => nodeRpc(need(flag, "rpc"), rpcAuth(flag, pf.network));
    switch (command) {
      case "plan": {
        const request = loadRequest(need(flag, "request"), pf);
        const digest = requestDigest(request as unknown as Record<string, unknown>);
        const existing = store.byRequest(request.requestId);
        if (existing) {
          if (existing.requestDigest !== digest) throw new Error(`request ${request.requestId} was planned with other content`);
          out(`already planned: send ${existing.sendId}`);
          return 0;
        }
        const chain = nodeChain(rpcFor());
        const indexer = httpIndexer(need(flag, "indexer"), fetcher);
        const holder = coinOfKey(request.holderKey, request.network).address;
        const funding = coinOfKey(request.fundingKey, request.network).address;
        const facts = await gatherFacts(request, pf.policy, { chain, indexer }, { holder, funding });
        const releases = typeof flag.releases === "string" ? flag.releases : undefined;
        const result = planTransfer(request, facts, pf.policy, store.view(releases));
        if (!show(result.problems, out) || !result.ok) return 1;
        const tip = await chain.tipHeight();
        const fields: Record<string, unknown> = {
          requestId: request.requestId, requestDigest: digest, sendKind: request.kind, items: request.items, funding: request.funding,
          change: result.change, unsignedTxid: result.built.unsignedTxid, psbtSha256: result.built.psbtSha256, fee: String(result.built.fee),
          feeRateMilli: String(request.feeRateMilli), factsTip: tip, inputListHash: result.built.inputListHash,
        };
        if (releases) fields.releases = releases;
        if (typeof flag.accelerates === "string") fields.accelerates = flag.accelerates;
        store.append(result.sendId, "planned", fields);
        const dir = need(flag, "out");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${result.sendId}.psbt`), result.built.psbt);
        out(`send ${result.sendId}`);
        out(`psbt ${join(dir, `${result.sendId}.psbt`)}`);
        for (const line of printout(result.built.psbt, request, result.built.fee, result.built.codeA)) out(line);
        out(`ledger head ${store.head().seq} ${store.head().hash}`);
        return 0;
      }
      case "confirm-code": {
        const send = sendOf(store, flag);
        const stage = need(flag, "stage");
        const typed = need(flag, "code").replace(/\s+/g, "").toLowerCase();
        if (stage === "a") {
          const bytes = readFileSync(need(flag, "psbt"));
          if (bytesToHex(sha(bytes)) !== send.psbtSha256) throw new Error("that PSBT is not the planned one");
          if (codeOfPsbt(bytes) !== typed) throw new Error("the code does not match: do not sign");
          store.append(send.sendId, "verified-a", { code: typed, psbtSha256: send.psbtSha256 });
        } else {
          if (!send.rawtx || verifyCode("b", hexToBytes(send.rawtx)) !== typed) throw new Error("the code does not match: do not broadcast");
          store.append(send.sendId, "verified-b", { code: typed, txid: send.txid, rawtxSha256: send.rawtxSha256 });
        }
        out(`verified-${stage} recorded`);
        return 0;
      }
      case "signing": {
        const send = sendOf(store, flag);
        store.append(send.sendId, "signing", { pass: need(flag, "pass") });
        out(`signing(${String(flag.pass)}) recorded`);
        return 0;
      }
      case "holder-signed": {
        const send = sendOf(store, flag);
        const bytes = readFileSync(need(flag, "psbt"));
        const request = requestOfSend(send, pf);
        if (!show(checkHolderPass(bytes, request, send.unsignedTxid, await verifier()), out)) return 1;
        store.append(send.sendId, "holder-signed", { psbtSha256: bytesToHex(sha(bytes)) });
        out("holder-signed recorded");
        return 0;
      }
      case "signed": {
        const send = sendOf(store, flag);
        const request = requestOfSend(send, pf);
        const finished = finishTransfer(readFileSync(need(flag, "psbt")), request, send.unsignedTxid, BigInt(send.fee), pf.policy.minFeeRateMilli, await verifier());
        if (!finished.ok) {
          show(finished.problems, out);
          return 1;
        }
        store.append(send.sendId, "signed", { txid: finished.txid, rawtxSha256: finished.rawtxSha256, rawtx: finished.rawtxHex });
        out(`signed ${finished.txid}`);
        out(`code ${finished.codeB}`);
        return 0;
      }
      case "broadcast": {
        const send = sendOf(store, flag);
        if (!send.rawtx) throw new Error(`send ${send.sendId} is ${send.state}; nothing to broadcast`);
        const rpc = rpcFor();
        const request = requestOfSend(send, pf);
        // P22: fresh facts, the rows that can change.
        const chain = nodeChain(rpc);
        const facts = await gatherFacts(request, pf.policy, { chain, indexer: httpIndexer(need(flag, "indexer"), fetcher) }, { holder: coinOfKey(request.holderKey, request.network).address, funding: coinOfKey(request.fundingKey, request.network).address });
        const fresh = preflight(request, facts, pf.policy, { ledger: viewOf(new Map([...store.all().filter((s) => s.sendId !== send.sendId && s.sendId !== send.releases).map((s) => [s.sendId, s] as const)])) })
          .filter((p) => ["P1", "P2", "P6", "P8", "P13", "P14", "P15"].includes(p.code))
          .map((p) => ({ ...p, message: `Before sending: ${p.message}` }));
        if (!show(fresh, out)) return 1;
        // P21.
        const [accept] = await rpc.call<{ allowed: boolean; "reject-reason"?: string; vsize?: number; fees?: { base: number } }[]>("testmempoolaccept", [[send.rawtx]]);
        if (!accept.allowed && !/already|txn-already-known/.test(accept["reject-reason"] ?? "")) {
          out(`REFUSED [P21] The node would not accept the transaction: ${accept["reject-reason"]}.`);
          return 1;
        }
        // The gate is in the ledger rules: on mainnet this throws without verified-b.
        store.append(send.sendId, "broadcast", { txid: send.txid });
        const maxRate = maxFeeRateQbtPerKvb(pf.policy.caps);
        try {
          await rpc.call<string>("sendrawtransaction", [send.rawtx, maxRate ?? 0]);
        } catch (error) {
          if (!/already in (block chain|the mempool)|txn-already-known|txn-already-in-mempool/i.test((error as Error).message)) throw error;
        }
        out(`broadcast ${send.txid}`);
        return 0;
      }
      case "reconcile": {
        const rpc = rpcFor();
        const tip = await rpc.call<number>("getblockcount");
        for (const send of store.all()) {
          if (!send.txid || ["final", "released", "voided"].includes(send.state)) continue;
          const tx = await rpc.call<{ confirmations?: number; blockhash?: string } | null>("getrawtransaction", [send.txid, true]).catch(() => null);
          const conf = tx?.confirmations ?? 0;
          if (conf > 0 && send.state !== "confirmed") {
            const header = await rpc.call<{ height: number }>("getblockheader", [tx!.blockhash]);
            store.append(send.sendId, "confirmed", { txid: send.txid, height: header.height, blockHash: tx!.blockhash });
          } else if (tx && conf === 0 && (send.state === "broadcast" || send.state === "signed")) store.append(send.sendId, "seen", { txid: send.txid });
          const now = store.send(send.sendId)!;
          if (now.state === "confirmed" && now.height !== undefined && tip - now.height + 1 >= 6) store.append(send.sendId, "final", { txid: send.txid, height: now.height });
        }
        out(`reconciled; head ${store.head().seq} ${store.head().hash}`);
        return 0;
      }
      case "release": {
        // Proof: a spend of one of the send's inputs by another transaction with 6 confirmations.
        const send = sendOf(store, flag);
        const rpc = rpcFor();
        const spentBy = need(flag, "spent-by");
        const tx = await rpc.call<{ confirmations?: number; blockhash?: string; vin: { txid: string; vout: number }[] }>("getrawtransaction", [spentBy, true]);
        const inputs = [...send.items.map((i) => i.outpoint), send.funding];
        const input = tx.vin.map((v) => `${v.txid}:${v.vout}`).find((o) => inputs.includes(o));
        if (!input) throw new Error(`${spentBy} spends no input of send ${send.sendId}`);
        const header = await rpc.call<{ height: number }>("getblockheader", [tx.blockhash]);
        store.append(send.sendId, "released", { proof: { input, spentBy, height: header.height, confirmations: tx.confirmations ?? 0 } });
        out(`released ${send.sendId}`);
        return 0;
      }
      case "void": {
        const send = sendOf(store, flag);
        store.append(send.sendId, "voided");
        out(`voided ${send.sendId}`);
        return 0;
      }
      default:
        throw new Error(`unknown command ${command}`);
    }
  } finally {
    store.close();
  }
}

function sha(bytes: Uint8Array): Uint8Array {
  return hexToBytes(shaHex(bytes));
}

function readPsbtOutTotal(bytes: Uint8Array): bigint {
  return psbtUnsignedTransaction(readPsbt(bytes)).outputs.reduce((a, o) => a + o.value, 0n);
}
function printoutTxid(bytes: Uint8Array): string {
  return txidOf(psbtUnsignedTransaction(readPsbt(bytes)));
}

function requestOfSend(send: Send, pf: PolicyFile): TransferRequest {
  return { requestId: send.requestId, network: pf.network, kind: send.sendKind, holderKey: pf.holderKey, fundingKey: pf.fundingKey, items: send.items, funding: send.funding, feeRateMilli: BigInt(send.feeRateMilli) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: Error) => {
      console.error(`error: ${error.message}`);
      process.exit(2);
    },
  );
}
