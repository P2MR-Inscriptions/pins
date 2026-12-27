// SPDX-License-Identifier: Apache-2.0

/**
 * The keyless transfer CLI. It holds no key and never takes RPC credentials as arguments.
 *
 *   verify-psbt init --config DIR --policy p.json        (once, on the operator's computer)
 *   verify-psbt  --config DIR --stage a|b --policy p.json (--request r.json (--psbt FILE | --rawtx FILE) | --bundle b.json)
 *                --ledger-head SEQ:HASH [--facts traced|indexer] [--explorer URL] [--pins-indexer URL]
 *                [--funding-allow FILE] [--ledger-copy FILE] [--accept-duplicates] [--allow-move]
 *   plan         --policy p.json --request r.json --ledger DIR --rpc URL --indexer URL --out DIR [--accept-duplicates] [--allow-move]
 *   attest       --stage a|b --ledger DIR --send ID --policy p.json --verdict V
 *   signing      --ledger DIR --send ID --pass holder|funding
 *   holder-signed --ledger DIR --send ID --policy p.json --psbt FILE
 *   signed       --ledger DIR --send ID --policy p.json --psbt FILE
 *   broadcast    --ledger DIR --send ID --policy p.json --rpc URL --indexer URL
 *   reconcile    --ledger DIR --policy p.json --rpc URL
 *   void         --ledger DIR --send ID --policy p.json
 *   status       --ledger DIR
 *
 * `verify-psbt` runs on the operator's computer. On mainnet its only source is the official explorer, by provenance
 * tracing (`--facts traced`, the default there); `--pins-indexer` is accepted on testnet4 and regtest only.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, hexToBytes } from "@qbit-oss/protocol";
import { init, verify as pqcVerify } from "@qbit-oss/pqc";
import { parseEnvelopes } from "../../inscriber/script.ts";
import { OFFICIAL_EXPLORERS, explorerChain, explorerTxs } from "../explorer.ts";
import { httpIndexer } from "../indexer-http.ts";
import { indexerIndependentFacts, tracedIndependentFacts, type IndependentFacts } from "../independent.ts";
import { coinOfKey } from "../keys.ts";
import type { Rpc } from "../../indexer/rpc.ts";
import { isLive, replay, requestDigest, viewOf, type Send } from "../ledger.ts";
import { checkHolderPass, checkSignedTransaction, finishTransfer, planTransfer, printout } from "../plan.ts";
import { checkPendingChange, checkReplacedSpend, pendingParent, type MempoolReads, type SpenderRead } from "../pending-change.ts";
import { blocking, preflight } from "../preflight.ts";
import { buildTransferPsbt, isSelfSpend, requestWeight, verifyTransferPsbt } from "../psbt.ts";
import { gatherFacts } from "../reads.ts";
import { DUST_BITS, capFromText, feeFor, maxFeeRateQbtPerKvb, resolveCaps } from "../shape.ts";
import { canonicalDigest, parseOutpoint, sha256Hex as shaHex } from "../tx.ts";
import { EMPTY_LEDGER_VIEW, type AllowRow, type Network, type Policy, type Problem, type TransferRequest } from "../types.ts";
import { initOperator, loadOperator, makeVerdict, parseVerdict, verdictValid } from "./attest.ts";
import { LedgerStore } from "./ledger-store.ts";
import { nodeChain, nodeRpc, refuseCredentialFlags, rpcAuth, tipOf } from "./reads-node.ts";

type Flags = Record<string, string | boolean | undefined>;

export function parseFlags(args: string[]): { command: string; flag: Flags } {
  const [command = "help", ...rest] = args;
  const flag: Flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) {
      // Never echo an argument that could hold a credential (such as -rpcpassword followed by = and a value).
      if (/^-+rpc/i.test(arg) || arg.includes("=")) throw new Error("unexpected argument (not shown); RPC credentials are never taken on the command line");
      throw new Error(`unexpected argument ${arg}`);
    }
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

export type PolicyFile = {
  policy: Policy;
  network: Network;
  holderKey: string;
  fundingKey: string;
  allow: AllowRow[];
  fundingAllow: string[];
  /** sha256 of the canonical policy file, without `attestationKey`. Pinned on the operator's computer at init. */
  digest: string;
  /** The operator's attestation public key (server side). */
  attestationKey?: string;
};

export function loadPolicy(path: string): PolicyFile {
  const p = json(path);
  if ("allowSameAccountFunding" in p && p.allowSameAccountFunding !== undefined) {
    throw new Error("allowSameAccountFunding is library-only and is not supported by the transfer CLI");
  }
  const network = p.network as Network;
  if (!NETWORKS.includes(network)) throw new Error("the policy names no known network");
  const mainnet = network === "mainnet";
  const allow = ((p.allow as Record<string, unknown>[]) ?? []).map((r) => {
    const row: AllowRow = { inscription: String(r.inscription), outpoint: String(r.outpoint), contentType: String(r.contentType), value: big(r.value, "allow value") };
    if (r.recordKind === "genesis" || r.recordKind === "leaf-list") row.recordKind = r.recordKind;
    if (typeof r.label === "string") row.label = r.label;
    return row;
  });
  const cap = (v: unknown, name: string) => (v === undefined ? undefined : capFromText(String(v), name));
  const caps = resolveCaps({ maxFee: cap(p.maxFee, "maxFee"), maxFeeRateMilli: cap(p.maxFeeRateMilli, "maxFeeRate") });
  if (mainnet && (caps.maxFee === "disabled" || caps.maxFeeRateMilli === "disabled")) throw new Error("on mainnet the fee caps cannot be disabled");
  const recordTxids = p.recordTxids;
  if (!Array.isArray(recordTxids) || recordTxids.length === 0 || !recordTxids.every((x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x))) {
    throw new Error("the policy needs recordTxids: the reveal txid(s) of the collection's records");
  }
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
    mainnet,
    collection: (p.collection as Policy["collection"]) ?? null,
    recordTxids: recordTxids as string[],
  };
  if (mainnet && (policy.itemConfirmations < 6 || policy.fundingConfirmations < 1)) throw new Error("on mainnet items need at least 6 confirmations and funding at least 1");
  if (typeof p.coldAddress === "string") policy.coldAddress = p.coldAddress;
  const { attestationKey, ...rest } = p;
  const pf: PolicyFile = { policy, network, holderKey: String(p.holderKey), fundingKey: String(p.fundingKey), allow, fundingAllow: (p.fundingAllow as string[]) ?? [], digest: canonicalDigest(rest) };
  if (typeof attestationKey === "string") pf.attestationKey = attestationKey;
  return pf;
}

export function loadRequest(path: string, pf: PolicyFile): TransferRequest {
  return requestFrom(json(path), pf);
}

/**
 * A `pins-transfer-bundle/1` file (saved from an admin panel): the request and the PSBT (or, for stage b, the signed
 * transaction) are taken from it, the policy never is. The operator's own policy file governs; the bundle's network
 * and keys must match it exactly.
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

/** Overrides take effect only with the operator's own flag, never from a request or bundle field alone. */
function overridesAllowed(request: TransferRequest, flag: Flags): void {
  if (request.acceptDuplicateRecipients && flag["accept-duplicates"] !== true) throw new Error("the request allows duplicate recipients; repeat --accept-duplicates yourself to accept that");
  if (request.kind === "move" && flag["allow-move"] !== true) throw new Error("this is a move of a collection record; repeat --allow-move yourself to accept that");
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
/**
 * The operator's ledger copy, read once: it must be for the policy's network and end at the head the operator recorded
 * (`--ledger-head`). Both facts sources and the release check use these same sends.
 */
export function ledgerCopy(flag: Flags, network: string): Map<string, Send> | null {
  if (typeof flag["ledger-copy"] !== "string") return null;
  const lines = readFileSync(flag["ledger-copy"], "utf8").split("\n").filter((l) => l.length > 0);
  const { sends, head, network: copyNetwork } = replay(lines);
  if (copyNetwork !== network) throw new Error(`the ledger copy is for ${String(copyNetwork)}, not ${network}`);
  const expected = headOf(flag);
  if (head.hash !== expected.hash || head.seq !== expected.seq) throw new Error(`the ledger copy ends at ${head.seq}:${head.hash}, not the head ${expected.seq}:${expected.hash} you recorded`);
  return sends;
}

export function independentSource(flag: Flags, pf: PolicyFile, fetcher: typeof fetch = fetch, copy: Map<string, Send> | null = ledgerCopy(flag, pf.network)): IndependentFacts {
  const facts = typeof flag.facts === "string" ? flag.facts : pf.network === "mainnet" ? "traced" : "";
  const official = OFFICIAL_EXPLORERS[pf.network];
  if (pf.network === "mainnet") {
    if (facts !== "traced") throw new Error("on mainnet, verify-psbt uses only provenance tracing through the official explorer");
    if (flag["pins-indexer"] !== undefined) throw new Error("--pins-indexer is refused on mainnet");
    if (flag["funding-allow"] !== undefined) throw new Error("--funding-allow is refused on mainnet: the funding coins come only from the pinned policy");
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
  if (copy) for (const s of copy.values()) if (s.txid) engineChange.set(s.change, { funding: s.funding, items: s.items.length });
  const fundingAllow = flag["funding-allow"] === undefined ? pf.fundingAllow : (JSON.parse(readFileSync(need(flag, "funding-allow"), "utf8")) as string[]);
  return tracedIndependentFacts({ network: pf.network, chain, txs: explorerTxs(explorer, fetcher), decode: (script) => parseEnvelopes(script), allow: pf.allow, fundingAllow, engineChange });
}

/** The request digest a verdict signs when a separate funding allow-list file was used. */
export function fundingAllowBound(requestDigestHex: string, fileSha256: string): string {
  return canonicalDigest({ requestDigest: requestDigestHex, fundingAllowSha256: fileSha256 });
}

function headOf(flag: Flags): { seq: number; hash: string } {
  const m = /^(0|[1-9][0-9]{0,9}):([0-9a-f]{64})$/.exec(need(flag, "ledger-head"));
  if (!m) throw new Error("--ledger-head is SEQ:HASH, as the server shows it");
  return { seq: Number(m[1]), hash: m[2] };
}

function sendOf(store: LedgerStore, flag: Flags): Send {
  const send = store.send(need(flag, "send"));
  if (!send) throw new Error("no such send");
  return send;
}

const PSBT_MAGIC = "70736274ff";

async function verifyPsbt(flag: Flags, out: (line: string) => void, fetcher: typeof fetch): Promise<number> {
  const pf = loadPolicy(need(flag, "policy"));
  const operator = loadOperator(need(flag, "config"));
  if (operator.network !== pf.network) throw new Error(`this computer was set up for ${operator.network}, not ${pf.network}`);
  if (operator.policyDigest !== pf.digest) throw new Error(`the policy file's digest ${pf.digest} is not the one pinned at setup (${operator.policyDigest}); do not go on`);
  const head = headOf(flag);
  const stage = need(flag, "stage");
  if (stage !== "a" && stage !== "b") throw new Error("--stage is a or b");
  if (flag.bundle !== undefined && (flag.request !== undefined || flag.psbt !== undefined || flag.rawtx !== undefined)) throw new Error("use --bundle or --request with --psbt or --rawtx, not both");
  const given = flag.bundle !== undefined
    ? loadBundle(need(flag, "bundle"), pf)
    : { request: loadRequest(need(flag, "request"), pf), psbt: flag.rawtx !== undefined ? hexToBytes(readFileSync(need(flag, "rawtx"), "utf8").trim()) : new Uint8Array(readFileSync(need(flag, "psbt"))) };
  const { request, psbt: bytes } = given;
  overridesAllowed(request, flag);
  const isPsbt = bytesToHex(bytes.slice(0, 5)) === PSBT_MAGIC;
  if (stage === "a" && !isPsbt) throw new Error("stage a checks the unsigned PSBT");
  // The ledger copy is read once and bound to the recorded head and network in both facts modes.
  const copySends = ledgerCopy(flag, pf.network);
  const source = independentSource(flag, pf, fetcher, copySends);
  out(`source: ${source.source}`);
  let facts;
  try {
    facts = await source.facts(request, pf.policy);
  } catch (error) {
    out(`REFUSED ${(error as Error).message}`);
    return 1;
  }
  // With the operator's ledger copy, rows it shows as sent are no longer expected at the holder address (P3).
  let sentView = null;
  if (copySends) {
    const view = viewOf(copySends);
    sentView = { ...EMPTY_LEDGER_VIEW, sentItem: view.sentItem, replaceable: view.replaceable };
  }
  // A release that replaces a send stuck in the mempool: the same narrow check as the server's. The target is the send
  // that the copy's planned release for this request names (`--releases` at plan time), exactly as on the server, so a
  // release may replace a stuck stand-alone release too. The spender is the one the facts' own explorer answer named
  // for this coin (unconfirmed only; `explorer.ts`), so there is no second read that could see another moment. Without a ledger
  // copy, or without a planned release in it, the coin stays "spent".
  if (request.kind === "release" && facts.funding?.exists && !facts.funding.spent && facts.funding.mempoolSpent) {
    const me = copySends ? [...copySends.values()].find((s) => s.requestId === request.requestId && s.sendKind === "release") ?? null : null;
    const explorer = typeof flag.explorer === "string" ? flag.explorer : OFFICIAL_EXPLORERS[pf.network];
    const replaced = !copySends
      ? { refused: "verify-psbt needs --ledger-copy to check the send this release replaces" }
      : !me
        ? { refused: `the ledger copy has no planned release for request ${request.requestId}` }
        : !explorer
          ? { refused: "no explorer to read the coin's spender" }
          : await checkReplacedSpend(request, me.releases ? copySends.get(me.releases) ?? null : null, me.txid, async () => facts.funding.mempoolSpender ?? null);
    if ("parent" in replaced) facts.fundingReplaces = replaced;
    else facts.fundingReplacesRefused = replaced.refused;
  }
  // Labels shown to the operator come from the pinned policy, never from the request or bundle.
  for (const item of request.items) {
    const row = pf.allow.find((r) => r.inscription === item.inscription);
    if (row?.label) item.label = row.label;
    else delete item.label;
  }
  const problems = preflight(request, facts, pf.policy, { ledger: sentView });
  const values = { items: isSelfSpend(request) ? [] : request.items.map((i) => facts.items[i.outpoint]?.value ?? -1n), funding: facts.funding.value ?? -1n };
  const indexed = { ...facts.itemsIndexed, [request.funding]: facts.fundingIndexed };
  const expect = { request, values, caps: pf.policy.caps, changeFloor: pf.policy.changeFloor, indexed };
  const fee = feeFor(requestWeight(request), request.feeRateMilli);
  // A separate funding allow-list (testnet4 and regtest only) is bound into the verdict through the request digest.
  let reqDigest = requestDigest(request as unknown as Record<string, unknown>);
  if (flag["funding-allow"] !== undefined) {
    const fileSha = shaHex(readFileSync(need(flag, "funding-allow")));
    out(`funding allow-list file sha256 ${fileSha} (give it to attest with --funding-allow-sha256)`);
    reqDigest = fundingAllowBound(reqDigest, fileSha);
  }
  let subject: string;
  let shown: Uint8Array;
  if (stage === "a") {
    problems.push(...verifyTransferPsbt(bytes, expect));
    subject = shaHex(bytes);
    shown = bytes;
  } else {
    // The expected transaction, rebuilt here from the request and the chain's values.
    let built;
    try {
      built = buildTransferPsbt(request, values);
    } catch (error) {
      out(`REFUSED ${(error as Error).message}`);
      return 1;
    }
    problems.push(...verifyTransferPsbt(built.psbt, expect));
    shown = built.psbt;
    let rawtx: Uint8Array = bytes;
    if (isPsbt) {
      const finished = finishTransfer(bytes, request, built.unsignedTxid, fee, pf.policy.minFeeRateMilli, await verifier());
      if (!finished.ok) problems.push(...finished.problems);
      else rawtx = finished.rawtx;
    }
    const signed = isPsbt && blocking(problems).length > 0 ? null : checkSignedTransaction(rawtx, request, values, pf.policy.minFeeRateMilli, await verifier());
    if (signed && !signed.ok) problems.push(...signed.problems);
    subject = signed?.ok ? signed.rawtxSha256 : "";
  }
  const ok = show(problems, out);
  if (!ok || !subject) {
    out("No verdict: fix the problems above.");
    return 1;
  }
  for (const line of printout(shown, request, fee, { caps: pf.policy.caps, policyDigest: pf.digest, requestDigest: reqDigest, weight: requestWeight(request) })) out(line);
  out(`${stage === "a" ? "psbt" : "signed transaction"} sha256 ${subject}`);
  out(`ledger head ${head.seq}:${head.hash}`);
  out(`verdict ${makeVerdict(operator.privateKey, { stage, network: pf.network, subject, policyDigest: pf.digest, requestDigest: reqDigest, headHash: head.hash }, head.seq)}`);
  return 0;
}

/** The mempool spender of an outpoint (`gettxspendingprevout`), or null. RPC errors are thrown, and refuse. */
export function spenderRead(rpc: Rpc): SpenderRead {
  return async (outpoint) => {
    const { txid, vout } = parseOutpoint(outpoint);
    const [row] = await rpc.call<{ txid: string; vout: number; spendingtxid?: string }[]>("gettxspendingprevout", [[{ txid, vout }]]);
    return row && row.txid === txid && row.vout === vout && typeof row.spendingtxid === "string" ? row.spendingtxid : null;
  };
}

/** An RPC amount in QBT (the RPC client keeps amounts as decimal strings; a number is accepted too) as bits, exactly. */
export function amountBits(value: unknown): bigint {
  const text = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? value.toFixed(8) : "";
  const m = /^([0-9]+)(?:\.([0-9]{1,8}))?$/.exec(text);
  if (!m) throw new Error("the node gave a bad amount");
  return BigInt(m[1]) * 100_000_000n + BigInt((m[2] ?? "").padEnd(8, "0"));
}

/**
 * The mempool read for a CPFP parent: one verbose `getrawtransaction` without a block hash, so the bytes and the
 * "not in a block" answer come from the same moment. A node without `-txindex` answers -5 for a transaction that is not
 * in its mempool; with `-txindex` a mined one comes back with a block hash. Both read as absent. Any other failure
 * (transport, login, timeout) is reported as an error. Every case but "in the mempool" refuses.
 *
 * `chainValue` is the value of an outpoint in the chain alone (`gettxout` without the mempool): an item a parent in
 * the mempool spends is still unspent there.
 */
export function mempoolReads(rpc: Rpc): MempoolReads {
  return {
    mempoolTx: async (txid) => {
      let answer: { hex?: unknown; blockhash?: unknown; confirmations?: unknown } | null;
      try {
        answer = await rpc.call<{ hex?: unknown; blockhash?: unknown; confirmations?: unknown } | null>("getrawtransaction", [txid, true]);
      } catch (error) {
        return notInMempool(error) ? { state: "absent", why: "the node does not have it" } : { state: "error", message: (error as Error).message };
      }
      if (!answer || typeof answer.hex !== "string") return { state: "error", message: "the node answered without the raw transaction" };
      if (answer.blockhash !== undefined || (typeof answer.confirmations === "number" && answer.confirmations > 0)) return { state: "absent", why: "it is in a block" };
      return { state: "mempool", hex: answer.hex };
    },
    chainValue: async (outpoint) => {
      const { txid, vout } = parseOutpoint(outpoint);
      const o = await rpc.call<{ value?: unknown } | null>("gettxout", [txid, vout, false]);
      if (!o) return null;
      return amountBits(o.value);
    },
  };
}

export type RunDeps = { fetcher?: typeof fetch; rpc?: Rpc };

/** What `help`, `--help` and `-h` print. */
export const HELP_LINES: readonly string[] = [
  "usage: cli-transfer.ts <command> [--flag value ...]",
  "commands: plan, attest, signing, holder-signed, signed, broadcast, reconcile, release, void, status, verify-psbt, verify-psbt init",
  "exit codes:",
  "  0  done (an identical plan of a send that still holds its plan is \"already planned\")",
  "  1  refused by a check or by the chain: a preflight problem (plan), a send that is voided, released or final (plan of its request: plan a new request), a PSBT that cannot be rebuilt as recorded (a re-plan, for example of a send whose coin or item was spent), a check that fails on verify-psbt, holder-signed, signed or broadcast (the fresh re-run, the node's acceptance or fee), a transaction the node did not take, a send reconcile could not settle",
  "  2  input conflict or usage error, printed as \"error: ...\": no command, a missing or unknown flag or command, a request id already planned with other content, a --accelerates or --releases that does not match the send recorded for the request",
  "A refusal with exit 1 or 2 from plan writes no file and no ledger line.",
];

export async function run(args: string[], out: (line: string) => void = console.log, deps: RunDeps | typeof fetch = {}): Promise<number> {
  const { fetcher = fetch, rpc: injectedRpc } = typeof deps === "function" ? { fetcher: deps, rpc: undefined } : deps;
  if (args[0] === "verify-psbt" && args[1] === "init") {
    const { flag } = parseFlags(["init", ...args.slice(2)]);
    const pf = loadPolicy(need(flag, "policy"));
    const key = initOperator(need(flag, "config"), pf.digest, pf.network);
    out(`network ${pf.network}`);
    out(`Reserve address ${coinOfKey(pf.holderKey, pf.network).address}`);
    out(`Funding address ${coinOfKey(pf.fundingKey, pf.network).address}`);
    out(`fee cap ${String(pf.policy.caps.maxFee)} bits; fee-rate cap ${String(pf.policy.caps.maxFeeRateMilli)} milli-bits/WU; minimum rate ${pf.policy.minFeeRateMilli} milli-bits/WU`);
    out(`cold address ${pf.policy.coldAddress ?? "none"}`);
    out(`allow-list ${pf.allow.length} rows, sha256 ${canonicalDigest(pf.allow.map((r) => ({ ...r, value: String(r.value) })) as unknown as Record<string, unknown>)}`);
    out(`funding coins ${pf.fundingAllow.length}: ${pf.fundingAllow.join(", ") || "none"}`);
    out(`record txids ${pf.policy.recordTxids?.join(", ")}`);
    out(`policy digest ${pf.digest} pinned for ${pf.network}`);
    out("Check every line above against what you expect before you use this key.");
    out(`attestation key ${key}`);
    out("Put this key in the server policy as attestationKey. It controls no funds; the private key stays on this computer.");
    return 0;
  }
  if (args.length === 0) {
    // No command is an input error: the help goes to stderr and the exit code is 2.
    for (const line of HELP_LINES) console.error(line);
    return 2;
  }
  const { command, flag } = parseFlags(args);
  if (command === "help" || command === "--help" || command === "-h") {
    for (const line of HELP_LINES) out(line);
    return 0;
  }
  if (command === "verify-psbt") return verifyPsbt(flag, out, fetcher);
  if (command === "status") {
    const store = LedgerStore.open(need(flag, "ledger"), { log: out });
    try {
      const head = store.head();
      out(`network ${store.network}`);
      out(`head ${head.seq}:${head.hash}`);
      for (const s of store.all()) out(`${s.sendId} ${s.sendKind} ${s.state} items=${s.items.length} funding=${s.funding}${s.txid ? ` txid=${s.txid}` : ""}`);
    } finally {
      store.close();
    }
    return 0;
  }
  const pf = loadPolicy(need(flag, "policy"));
  const store = LedgerStore.open(need(flag, "ledger"), { network: pf.network, log: out });
  try {
    const rpcFor = (): Rpc => injectedRpc ?? nodeRpc(need(flag, "rpc"), rpcAuth(flag, pf.network));
    const freshFacts = async (request: TransferRequest, rpc: Rpc, release: { releases?: string; ownTxid?: string } = {}) => {
      const facts = await gatherFacts(request, pf.policy, { chain: nodeChain(rpc), indexer: httpIndexer(need(flag, "indexer"), fetcher) }, { holder: coinOfKey(request.holderKey, request.network).address, funding: coinOfKey(request.fundingKey, request.network).address });
      // A CPFP spends the change of a send in the mempool, which no indexer has seen: check it against the ledger and the node.
      if (request.kind === "cpfp" && !facts.fundingIndexed?.known) {
        const pending = await checkPendingChange(request, pendingParent(store.all(), request.funding), coinOfKey(request.fundingKey, request.network).scriptHex, mempoolReads(rpc));
        if ("indexed" in pending) facts.fundingPendingChange = pending;
        else {
          facts.fundingPendingRefused = pending.refused;
          out(`pending change not trusted: ${pending.refused}`);
        }
      }
      // A release of a send stuck in the mempool spends the same coin again: check that the spender is that send.
      if (request.kind === "release" && facts.funding?.exists && !facts.funding.spent && facts.funding.mempoolSpent) {
        const target = release.releases ? store.all().find((s) => s.sendId === release.releases) ?? null : null;
        const replaced = await checkReplacedSpend(request, target, release.ownTxid, spenderRead(rpc));
        if ("parent" in replaced) facts.fundingReplaces = replaced;
        else {
          facts.fundingReplacesRefused = replaced.refused;
          out(`mempool spend not replaceable: ${replaced.refused}`);
        }
      }
      return facts;
    };
    switch (command) {
      case "plan": {
        const request = loadRequest(need(flag, "request"), pf);
        overridesAllowed(request, flag);
        const digest = requestDigest(request as unknown as Record<string, unknown>);
        const existing = store.byRequest(request.requestId);
        if (existing) {
          if (existing.requestDigest !== digest) throw new Error(`request ${request.requestId} was planned with other content`);
          // A voided, released or final send no longer holds its plan: nothing is rebuilt, written or taken for a valid plan.
          if (!isLive(existing)) {
            out(`send ${existing.sendId} is ${existing.state} and no longer holds its plan; request ${request.requestId} cannot be planned again. Plan a new request.`);
            return 1;
          }
          // A link flag that is not the one recorded for this send is never ignored: nothing is rebuilt, nothing is written.
          for (const name of ["accelerates", "releases"] as const) {
            const given = flag[name];
            if (given === undefined) continue;
            if (typeof given !== "string") throw new Error(`--${name} needs a send id`);
            const recorded = existing[name];
            if (given !== recorded) throw new Error(`--${name} ${given} does not match send ${existing.sendId}, planned ${recorded === undefined ? "without it" : `with --${name} ${recorded}`} (if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain)`);
          }
          // Re-plan: rebuild the same PSBT from fresh facts, check it against the recorded hash, rewrite the file.
          const again = planTransfer(request, await freshFacts(request, rpcFor(), { releases: existing.releases }), pf.policy, store.replanView(existing));
          if (!again.ok || again.built.psbtSha256 !== existing.psbtSha256) {
            show(again.problems, out);
            out(`already planned: send ${existing.sendId}. The PSBT cannot be rebuilt as recorded (the chain changed); if the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain.`);
            return 1;
          }
          const dir = need(flag, "out");
          mkdirSync(dir, { recursive: true });
          const file = join(dir, `${existing.sendId}.psbt`);
          writeFileSync(`${file}.tmp`, again.built.psbt);
          renameSync(`${file}.tmp`, file);
          out(`already planned: send ${existing.sendId} (${existing.state}); the PSBT was rebuilt and matches the recorded hash`);
          out(`psbt ${file}`);
          for (const line of printout(again.built.psbt, request, again.built.fee, { caps: pf.policy.caps, policyDigest: pf.digest, requestDigest: digest, weight: requestWeight(request) })) out(line);
          out(`ledger head ${store.head().seq}:${store.head().hash}`);
          return 0;
        }
        const releases = typeof flag.releases === "string" ? flag.releases : undefined;
        const accelerates = typeof flag.accelerates === "string" ? flag.accelerates : undefined;
        if (flag.releases !== undefined && releases === undefined) throw new Error("--releases needs a send id");
        if (flag.accelerates !== undefined && accelerates === undefined) throw new Error("--accelerates needs a send id");
        if (releases !== undefined && request.kind !== "release") throw new Error("--releases SEND is only for a release request");
        if (accelerates !== undefined && request.kind !== "cpfp") throw new Error("--accelerates SEND is only for a cpfp request");
        if (accelerates !== undefined && pendingParent(store.all(), request.funding)?.sendId !== accelerates) throw new Error(`--accelerates ${accelerates} must name the one send waiting in the mempool whose change ${request.funding} is`);
        const facts = await freshFacts(request, rpcFor(), { releases });
        const result = planTransfer(request, facts, pf.policy, store.view(releases));
        if (!show(result.problems, out) || !result.ok) return 1;
        const fields: Record<string, unknown> = {
          requestId: request.requestId, requestDigest: digest, sendKind: request.kind, items: request.items, funding: request.funding,
          change: result.change, unsignedTxid: result.built.unsignedTxid, psbtSha256: result.built.psbtSha256, fee: String(result.built.fee),
          feeRateMilli: String(request.feeRateMilli), inputListHash: result.built.inputListHash,
        };
        if (releases) fields.releases = releases;
        if (accelerates) fields.accelerates = accelerates;
        // The file first (under a temporary name), so a planned send always has its PSBT.
        const dir = need(flag, "out");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${result.sendId}.psbt`);
        writeFileSync(`${file}.tmp`, result.built.psbt);
        try {
          store.append(result.sendId, "planned", fields);
        } catch (error) {
          // Nothing was reserved: no temporary file stays behind.
          rmSync(`${file}.tmp`, { force: true });
          throw error;
        }
        renameSync(`${file}.tmp`, file);
        out(`send ${result.sendId}`);
        out(`psbt ${file}`);
        for (const line of printout(result.built.psbt, request, result.built.fee, { caps: pf.policy.caps, policyDigest: pf.digest, requestDigest: digest, weight: requestWeight(request) })) out(line);
        out(`ledger head ${store.head().seq}:${store.head().hash}`);
        out("Run verify-psbt --stage a on the operator's computer and paste its verdict with attest.");
        return 0;
      }
      case "attest": {
        const send = sendOf(store, flag);
        const stage = need(flag, "stage");
        if (stage !== "a" && stage !== "b") throw new Error("--stage is a or b");
        if (!pf.attestationKey) throw new Error("the policy has no attestationKey: set up verify-psbt first");
        const allowSha = flag["funding-allow-sha256"];
        if (allowSha !== undefined && (typeof allowSha !== "string" || !/^[0-9a-f]{64}$/.test(allowSha) || pf.network === "mainnet")) throw new Error("--funding-allow-sha256 is a sha256, and never on mainnet");
        const verdict = parseVerdict(need(flag, "verdict"));
        if (verdict.stage !== stage) throw new Error(`that verdict is for stage ${verdict.stage}`);
        const headHash = store.hashAt(verdict.headSeq);
        if (!headHash || verdict.headSeq < send.plannedSeq) throw new Error("the verdict names a ledger head this send was not planned under");
        const subject = stage === "a" ? send.psbtSha256 : send.rawtxSha256;
        if (!subject) throw new Error(`send ${send.sendId} is ${send.state}; there is nothing signed to attest`);
        const fields = { stage, network: pf.network, subject, policyDigest: pf.digest, requestDigest: typeof allowSha === "string" ? fundingAllowBound(send.requestDigest, allowSha) : send.requestDigest, headHash } as const;
        if (!verdictValid(pf.attestationKey, fields, verdict.signature)) throw new Error(`the verdict does not match this send: do not ${stage === "a" ? "sign" : "send"}`);
        const text = need(flag, "verdict").replace(/\s+/g, "");
        if (stage === "a") store.append(send.sendId, "verified-a", { verdict: text, psbtSha256: send.psbtSha256 });
        else store.append(send.sendId, "verified-b", { verdict: text, txid: send.txid, rawtxSha256: send.rawtxSha256 });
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
        out(`raw transaction sha256 ${finished.rawtxSha256}`);
        if (store.mainnet) out("Run verify-psbt --stage b on the operator's computer and paste its verdict with attest.");
        return 0;
      }
      case "broadcast": {
        const send = sendOf(store, flag);
        if (!send.rawtx) throw new Error(`send ${send.sendId} is ${send.state}; nothing to broadcast`);
        // The gate first: on mainnet this throws without verified-b.
        store.check(send.sendId, "broadcast", { txid: send.txid });
        const rpc = rpcFor();
        const request = requestOfSend(send, pf);
        const facts = await freshFacts(request, rpc, { releases: send.releases, ownTxid: send.txid });
        const chainName = store.network === "mainnet" ? "main" : store.network;
        if (facts.nodeChain !== chainName && facts.nodeChain !== store.network) throw new Error(`the node is on ${facts.nodeChain}; this ledger is for ${store.network}`);
        // P22: fresh facts, the rows that can change, and the static ones.
        const others = new Map([...store.all().filter((s) => s.sendId !== send.sendId && s.sendId !== send.releases).map((s) => [s.sendId, s] as const)]);
        // The send a release replaces is left out of the other checks, but it is the one the release may replace.
        const replaceable = viewOf(new Map(store.all().filter((s) => s.sendId !== send.sendId).map((s) => [s.sendId, s] as const))).replaceable;
        const fresh = preflight(request, facts, pf.policy, { ledger: { ...viewOf(others), replaceable } })
          .filter((p) => ["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P13", "P14", "P15"].includes(p.code))
          .map((p) => ({ ...p, message: `Before sending: ${p.message}` }));
        if (!show(fresh, out)) return 1;
        // P21, with the node's own fee checked against the caps.
        const [accept] = await rpc.call<{ allowed: boolean; "reject-reason"?: string; vsize?: number; fees?: { base: number } }[]>("testmempoolaccept", [[send.rawtx]]);
        const known = !accept.allowed && /already|txn-already-known/.test(accept["reject-reason"] ?? "");
        if (!accept.allowed && !known) {
          out(`REFUSED [P21] The node would not accept the transaction: ${accept["reject-reason"]}.`);
          return 1;
        }
        if (accept.allowed) {
          const feeBits = accept.fees ? BigInt(Math.round(accept.fees.base * 1e8)) : null;
          const vsize = accept.vsize ?? 0;
          if (feeBits === null || feeBits !== BigInt(send.fee)) {
            out(`REFUSED [P21] The node computes a fee of ${feeBits ?? "unknown"} bits, not the planned ${send.fee}.`);
            return 1;
          }
          const caps = pf.policy.caps;
          if (caps.maxFee !== "disabled" && feeBits > caps.maxFee) {
            out(`REFUSED [P21] The fee ${feeBits} is above the cap ${caps.maxFee}.`);
            return 1;
          }
          if (caps.maxFeeRateMilli !== "disabled" && vsize > 0 && feeBits * 1000n > caps.maxFeeRateMilli * BigInt(vsize)) {
            out(`REFUSED [P21] The fee rate is above the cap ${caps.maxFeeRateMilli} milli-bits per unit.`);
            return 1;
          }
        }
        const maxRate = maxFeeRateQbtPerKvb(pf.policy.caps);
        if (maxRate === null && store.mainnet) throw new Error("on mainnet the node's maxfeerate is never 0");
        if (maxRate === null) out("fee-rate cap: disabled (node maxfeerate 0)");
        try {
          await rpc.call<string>("sendrawtransaction", [send.rawtx, maxRate ?? 0]);
        } catch (error) {
          if (!/already in (block chain|the mempool)|txn-already-known|txn-already-in-mempool/i.test((error as Error).message)) {
            out(`NOT SENT: ${(error as Error).message}. The ledger is unchanged.`);
            return 1;
          }
        }
        store.append(send.sendId, "broadcast", { txid: send.txid });
        out(`broadcast ${send.txid}`);
        return 0;
      }
      case "reconcile":
        return await reconcile(store, rpcFor(), out);
      case "release": {
        // Proof: a spend of one of the send's inputs by another transaction with 6 confirmations.
        const send = sendOf(store, flag);
        const rpc = rpcFor();
        const spentBy = need(flag, "spent-by");
        const block = need(flag, "block");
        const tx = await rpc.call<{ confirmations?: number; blockhash?: string; vin: { txid: string; vout: number }[] }>("getrawtransaction", [spentBy, true, block]);
        if (tx.blockhash !== block) throw new Error(`${spentBy} is not in block ${block}`);
        const tip = await tipOf(rpc);
        const height = await inBlock(rpc, spentBy, block, tip);
        if (height === null) throw new Error(`block ${block} is not on the best chain`);
        const confirmations = tip - height + 1;
        const inputs = [...send.items.map((i) => i.outpoint), send.funding];
        const input = tx.vin.map((v) => `${v.txid}:${v.vout}`).find((o) => inputs.includes(o));
        if (!input) throw new Error(`${spentBy} spends no input of send ${send.sendId}`);
        store.append(send.sendId, "released", { proof: { input, spentBy, height, blockHash: block, confirmations } });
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

const notInMempool = (error: unknown) => /not in mempool|no such mempool/i.test((error as Error).message);
/** The only answers of a block-scoped `getrawtransaction` read as "not in this block": the node's "not found in the provided block" and a block it does not store. Anything else (transport, login) is thrown. */
const notInBlock = (error: unknown) => /no such transaction found in the provided block|block not (available|found)|pruned/i.test((error as Error).message);

type TxAnswer = { blockhash?: unknown; confirmations?: unknown; in_active_chain?: unknown } | null;
type NodeTx = { at: "mempool" } | { at: "block"; blockHash: string; confirmations: number } | { at: "absent"; noIndex: boolean };

/**
 * Where the node has a transaction, from one verbose `getrawtransaction` without a block hash: in the mempool, in a
 * block (only a node with -txindex answers that), or absent. `noIndex` is the node's own "use -txindex" answer.
 */
export async function nodeTx(rpc: Rpc, txid: string): Promise<NodeTx> {
  let tx: TxAnswer;
  try {
    tx = await rpc.call<TxAnswer>("getrawtransaction", [txid, true]);
  } catch (error) {
    const m = (error as Error).message;
    if (/no such mempool or blockchain transaction/i.test(m)) return { at: "absent", noIndex: false };
    if (notInMempool(error)) return { at: "absent", noIndex: /-txindex/i.test(m) };
    throw error;
  }
  if (!tx) throw new Error(`the node answered nothing for ${txid}`);
  if (typeof tx.blockhash === "string") {
    const confirmations = Number(tx.confirmations ?? 0);
    return confirmations > 0 ? { at: "block", blockHash: tx.blockhash, confirmations } : { at: "absent", noIndex: false };
  }
  return { at: "mempool" };
}

/**
 * The tip as a mutable reading, with the best chain's block hashes read since the last `forget()`. `hashAt(height)` is
 * one `getblockhash` per height until then, for the lookups that only find a block (the walk, `inBlock`, `onBest`).
 * `fresh()` reads the tip again (a block may arrive while reconcile works) and forgets the hashes; `forget()` only
 * drops them (reconcile does at the start of every pass). Nothing is recorded on a cached hash: see `reconcile`.
 */
export type Tip = { height: number; fresh: () => Promise<number>; hashAt: (height: number) => Promise<string>; forget: () => void };
const tipFrom = (rpc: Rpc, height: number): Tip => {
  const hashes = new Map<number, string>();
  const tip: Tip = {
    height,
    forget: () => hashes.clear(),
    fresh: async () => {
      hashes.clear();
      return (tip.height = await tipOf(rpc));
    },
    hashAt: async (h) => {
      let hash = hashes.get(h);
      if (hash === undefined) {
        hash = await rpc.call<string>("getblockhash", [h]);
        hashes.set(h, hash);
      }
      return hash;
    },
  };
  return tip;
};
const asTip = (rpc: Rpc, tip: number | Tip): Tip => (typeof tip === "number" ? tipFrom(rpc, tip) : tip);

/**
 * The height of `txid` in block `hash`, or null when the node says it is not there. Accepted only when the node serves
 * it from that block with confirmations (no `getblockheader`: the height is the tip minus the confirmations, plus one)
 * and `getblockhash` at that height is the same block, so the block is on the best chain. When that height holds
 * another block, the tip is read once more and the transaction again (a block may have arrived in between); only a
 * second mismatch means the block is not on the best chain. `notHere` remembers "not in this block" answers for the
 * rest of a reconcile run (a block's contents never change).
 */
export async function inBlock(rpc: Rpc, txid: string, hash: string, tipIn: number | Tip, notHere?: Set<string>): Promise<number | null> {
  const tip = asTip(rpc, tipIn);
  const key = `${txid}@${hash}`;
  if (notHere?.has(key)) return null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let tx: TxAnswer;
    try {
      tx = await rpc.call<TxAnswer>("getrawtransaction", [txid, true, hash]);
    } catch (error) {
      if (notInBlock(error)) {
        notHere?.add(key);
        return null;
      }
      throw error;
    }
    if (!tx || tx.blockhash !== hash || tx.in_active_chain === false) return null;
    const confirmations = Number(tx.confirmations ?? 0);
    if (!Number.isSafeInteger(confirmations) || confirmations < 1) return null;
    const height = tip.height - confirmations + 1;
    if (height >= 0 && (await tip.hashAt(height)) === hash) return height;
    if (attempt === 0) {
      const before = tip.height;
      if ((await tip.fresh()) === before) return null;
    }
  }
  return null;
}

/**
 * Chain facts into the ledger (one failure does not stop the others; RPC errors are reported and make the exit code
 * 1). Needs no -txindex while any output of the send is unspent or the send is in the mempool; a confirmed send whose
 * outputs are all spent is found through the blocks of linked ledger sends (see `locate`), or with -txindex. A cpfp
 * whose parent send is `released` is closed as `released`: the coin it spends can never exist.
 *
 * A send can only be found through a linked send that is already recorded confirmed, so the pass is repeated while
 * the previous one recorded a new confirmation (at most once per send). `parent-missing` and the "unknown" note are
 * written only after the last pass, when no new link can appear: one run settles a whole CPFP chain mined together.
 *
 * The ledger gets a block only from a live read. Cached hashes find a block (the walk, `onBest`, `inBlock`) and are
 * dropped at the start of every pass, but before `confirmed` or `final` is written the tip and the block hash at that
 * height are read from the node again, the tip first (so the hash is at least as new as the tip): a block that was
 * replaced during the run is never recorded `confirmed` or `final`, and a recorded `confirmed` send whose block was
 * replaced is recorded `reorged` (`final` is never re-checked, so it must not be wrong when written).
 */
export async function reconcile(store: LedgerStore, rpc: Rpc, out: (line: string) => void): Promise<number> {
  let failed = 0;
  const tip = tipFrom(rpc, await tipOf(rpc));
  const decided = new Set<string>();
  const notHere = new Set<string>();
  let held = new Map<string, { send: Send; where: Where }>();
  const passes = store.all().length + 1;
  /**
   * The block hash at `height` from the node now (never cached); null only for the node's own "no such height" answer:
   * RPC error code -8 (`RPC_INVALID_PARAMETER`) with the message "Block height out of range" (qbitd `rpc/blockchain.cpp`),
   * which the client reports as "getblockhash failed: Block height out of range". Any other error is thrown, reported.
   */
  const liveHash = async (height: number): Promise<string | null> => {
    try {
      return await rpc.call<string>("getblockhash", [height]);
    } catch (error) {
      if ((error as { code?: unknown }).code === -8 && (error as Error).message === "getblockhash failed: Block height out of range") return null;
      throw error;
    }
  };
  /** A `confirmed` send, checked live: `reorged` when its block left the best chain, `final` at 6 confirmations. True while it stands. */
  const settle = async (sendId: string, txid: string, height: number, blockHash: string): Promise<boolean> => {
    const now = (tip.height = await tipOf(rpc));
    const live = await liveHash(height);
    if (live !== blockHash) {
      store.append(sendId, "reorged", { blockHash });
      out(`reorged ${sendId}: block ${blockHash} left the best chain`);
      return false;
    }
    const confirmations = now - height + 1;
    if (confirmations >= 6) store.append(sendId, "final", { txid, height, blockHash, confirmations });
    return true;
  };
  for (let pass = 0; pass < passes; pass += 1) {
    let progress = false;
    tip.forget();
    held = new Map();
    for (const s of store.all()) {
      if (decided.has(s.sendId)) continue;
      if (s.sendKind === "cpfp" && isLive(s)) {
        const parent = store.all().find((p) => p.change === s.funding && p.state === "released");
        if (parent) {
          store.append(s.sendId, "released", { proof: { parentReleased: parent.sendId } });
          out(`released ${s.sendId}: its parent ${parent.sendId} is released, so the coin it spends can never exist`);
          decided.add(s.sendId);
          continue;
        }
      }
      if (!s.txid || ["final", "released", "voided", "planned"].includes(s.state)) {
        decided.add(s.sendId);
        continue;
      }
      try {
        let send = s;
        if (send.state === "confirmed") {
          if (await settle(send.sendId, send.txid!, send.height!, send.blockHash!)) {
            decided.add(send.sendId);
            continue;
          }
          send = store.send(send.sendId)!;
        }
        const where = await locate(rpc, send, tip, linkedBlocks(store.all(), send), notHere);
        if (where.kind === "block") {
          tip.height = await tipOf(rpc);
          if ((await liveHash(where.height)) !== where.blockHash) {
            out(`send ${send.sendId}: block ${where.blockHash} at height ${where.height} was replaced during this run, so it is not recorded; run reconcile again`);
          } else {
            store.append(send.sendId, "confirmed", { txid: send.txid, height: where.height, blockHash: where.blockHash });
            progress = true;
            await settle(send.sendId, send.txid!, where.height, where.blockHash);
          }
        } else if (where.kind === "mempool") {
          if (send.state !== "seen") store.append(send.sendId, "seen", { txid: send.txid });
        } else if (where.kind === "conflict") {
          if (send.state !== "conflicted") store.append(send.sendId, "conflicted", { input: where.input, spentBy: where.spentBy ?? "another transaction" });
        } else if (where.kind === "parent-missing" || where.kind === "unknown") {
          held.set(send.sendId, { send, where });
          continue;
        }
        decided.add(send.sendId);
      } catch (error) {
        failed += 1;
        decided.add(s.sendId);
        out(`ERROR send ${s.sendId}: ${(error as Error).message}`);
      }
    }
    if (!progress) break;
  }
  for (const { send, where } of held.values()) {
    if (where.kind === "parent-missing") {
      if (send.state !== "parent-missing") store.append(send.sendId, "parent-missing", { input: where.input });
    } else if (where.kind === "unknown") {
      out(`send ${send.sendId}: input ${where.input} is spent and every output too; without -txindex the node cannot say whether the send is in a block. Left as ${send.state}. If another transaction spent that input, record it with \`release --send ${send.sendId} --spent-by TXID --block HASH\` once it is 6 blocks deep.`);
    }
  }
  out(`reconciled; head ${store.head().seq}:${store.head().hash}`);
  return failed > 0 ? 1 : 0;
}

type Where = { kind: "block"; height: number; blockHash: string } | { kind: "mempool" } | { kind: "conflict"; input: string; spentBy?: string } | { kind: "parent-missing"; input: string } | { kind: "nowhere" } | { kind: "unknown"; input: string };

export type LinkedBlock = { hash: string; height: number };
export type Linked = { parents: LinkedBlock[]; children: LinkedBlock[] };

/** How many heights `locate` walks between the blocks of linked sends, at most, per send and run. */
export const LINKED_WALK_MAX = 1000;

/**
 * The blocks of the confirmed ledger sends linked to `send` through a CPFP chain: its parents (whose change it spends)
 * and its children (which spend its outputs), with the heights the ledger recorded. Only sends recorded `confirmed` or
 * `final` count; `locate` checks each block against the best chain before it uses it.
 */
export function linkedBlocks(all: Send[], send: Send): Linked {
  const confirmed = (s: Send) => (s.state === "confirmed" || s.state === "final") && typeof s.blockHash === "string" && typeof s.height === "number";
  const block = (s: Send): LinkedBlock => ({ hash: s.blockHash as string, height: s.height as number });
  const parents = all.filter((s) => s.change === send.funding && confirmed(s)).map(block);
  const children = all.filter((s) => send.txid !== undefined && s.funding.startsWith(`${send.txid}:`) && confirmed(s)).map(block);
  return { parents, children };
}

export async function locate(rpc: Rpc, send: Send, tipIn: number | Tip, linked: Linked = { parents: [], children: [] }, notHere: Set<string> = new Set()): Promise<Where> {
  const tip = asTip(rpc, tipIn);
  let here = await nodeTx(rpc, send.txid!);
  if (here.at === "mempool") return { kind: "mempool" };
  if (here.at === "block") {
    // -txindex: the node names the block. Its height must map back to it; on a mismatch the tip and the answer are read once more.
    for (let attempt = 0; ; attempt += 1) {
      const height = tip.height - here.confirmations + 1;
      if ((await tip.hashAt(height)) === here.blockHash) return { kind: "block", height, blockHash: here.blockHash };
      if (attempt > 0) throw new Error(`${send.txid} is in block ${here.blockHash}, which is not at height ${height} of the best chain`);
      await tip.fresh();
      here = await nodeTx(rpc, send.txid!);
      if (here.at !== "block") return locate(rpc, send, tip, linked, notHere);
    }
  }
  // In a block: one of its own outputs still unspent tells the height; the block is then checked to contain it.
  const outputs = isSelfSpend({ kind: send.sendKind } as TransferRequest) ? 1 : send.items.length + 1;
  for (let vout = 0; vout < outputs; vout += 1) {
    for (let attempt = 0; ; attempt += 1) {
      const o = await rpc.call<{ confirmations: number } | null>("gettxout", [send.txid, vout, false]);
      if (!o || o.confirmations <= 0) break;
      const height = tip.height - o.confirmations + 1;
      const blockHash = await tip.hashAt(height);
      if ((await inBlock(rpc, send.txid!, blockHash, tip, notHere)) === height) return { kind: "block", height, blockHash };
      if (attempt > 0) throw new Error(`${send.txid} is not in block ${blockHash}`);
      await tip.fresh();
    }
  }
  // Every output spent: look in the blocks of the linked confirmed sends, then at every height between the parent's
  // block and the child's (a block hash needs no -txindex). A block off the best chain is never used.
  const onBest = async (b: LinkedBlock) => b.height >= 0 && b.height <= tip.height && (await tip.hashAt(b.height)) === b.hash;
  const linkedAll = [...linked.parents, ...linked.children];
  const tried = new Set<string>();
  for (const b of linkedAll) {
    if (tried.has(b.hash)) continue;
    tried.add(b.hash);
    if (!(await onBest(b))) continue;
    const height = await inBlock(rpc, send.txid!, b.hash, tip, notHere);
    if (height !== null) return { kind: "block", height, blockHash: b.hash };
  }
  if (linkedAll.length > 0) {
    const low = linked.parents.length > 0 ? Math.max(...linked.parents.map((b) => b.height)) : Math.min(...linked.children.map((b) => b.height)) - LINKED_WALK_MAX + 1;
    const high = linked.children.length > 0 ? Math.min(...linked.children.map((b) => b.height)) : tip.height;
    for (let h = Math.max(0, low); h <= high && h < Math.max(0, low) + LINKED_WALK_MAX; h += 1) {
      const hash = await tip.hashAt(h);
      if (tried.has(hash)) continue;
      tried.add(hash);
      const height = await inBlock(rpc, send.txid!, hash, tip, notHere);
      if (height !== null) return { kind: "block", height, blockHash: hash };
    }
  }
  // A parent counts as confirmed only while its recorded block is still on the best chain (the chain, not the label).
  let parentConfirmed = false;
  for (const b of linked.parents) if (await onBest(b)) parentConfirmed = true;
  // Not in the mempool and no unspent output: either every output is spent (needs -txindex to see the block) or the
  // send is not in the chain. Its inputs tell which.
  const inputs = [...send.items.map((i) => i.outpoint), send.funding];
  for (const input of inputs) {
    const [txid, vout] = input.split(":");
    const o = await rpc.call<unknown>("gettxout", [txid, Number(vout), true]);
    if (o) continue;
    if (send.sendKind === "cpfp" && input === send.funding && !parentConfirmed) {
      if ((await nodeTx(rpc, txid)).at === "absent") return { kind: "parent-missing", input };
    }
    // Spent in the mempool only (still unspent in the chain): the send cannot be in a block, because a block holding it
    // would have spent this input in the chain, and it is not in the mempool. Another transaction (for example the
    // release that replaced it) took the input: a conflict, with or without -txindex.
    const inChain = await rpc.call<unknown>("gettxout", [txid, Number(vout), false]);
    if (inChain) {
      const by = await spenderRead(rpc)(input);
      return { kind: "conflict", input, ...(by ? { spentBy: by } : {}) };
    }
    // An input is gone from the chain. Without -txindex the node cannot say whether the send is in a block with every
    // output spent: that is unknown, never a conflict.
    if (here.noIndex) return { kind: "unknown", input };
    return { kind: "conflict", input };
  }
  return { kind: "nowhere" };
}

function sha(bytes: Uint8Array): Uint8Array {
  return hexToBytes(shaHex(bytes));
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
