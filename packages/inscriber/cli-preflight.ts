// SPDX-License-Identifier: Apache-2.0

/**
 * The node rows of `preflight`, and `preflight` of a plan file for one stand-alone P2MR Inscription.
 */

import { readFileSync } from "node:fs";
import { httpRpc } from "../indexer/follow.ts";
import { rpcAuthFromFlags } from "../indexer/rpc.ts";
import { fundingAddress } from "./address.ts";
import type { FundingFile } from "./funding.ts";
import { addressChecks, bitsFromQbt, feeRateCheck, formatReport, fundingChecks, nodeChecks, type Check, reportOk, requiredBits, signedBodyChecks, singleChecks, weightChecks } from "./preflight.ts";
import { assertBroadcastNetwork, parseNetwork } from "./network.ts";
import type { MintPlan } from "./plan.ts";
import { readSingleContent } from "./single.ts";
import { text } from "./cli-args.ts";

/** The rows that ask the node about itself. A failed call fails all three rows. */
export async function nodeRows(rpc: ReturnType<typeof httpRpc>, network: ReturnType<typeof parseNetwork>): Promise<Check[]> {
  try {
    const info = await rpc.call<{ chain: string; blocks: number; headers: number; initialblockdownload: boolean }>("getblockchaininfo");
    const version = await rpc.call<{ subversion: string }>("getnetworkinfo");
    return nodeChecks({ ...info, subversion: version.subversion }, network);
  } catch (error) {
    const message = error instanceof Error ? error.message : "node call failed";
    return [
      { name: "node chain", pass: false, detail: message },
      { name: "node synced", pass: false, detail: message },
      { name: "node version", pass: false, detail: message },
    ];
  }
}

/** The rows for the funding output, looked up on the node. */
export async function fundingRows(rpc: ReturnType<typeof httpRpc>, utxo: FundingFile, signed: MintPlan): Promise<Check[]> {
  let found = false;
  let confirmations = 0;
  let valueBits: bigint | null = null;
  let scriptHex: string | null = null;
  try {
    const tx = await rpc.call<{ confirmations?: number; vout?: { value: number | string; scriptPubKey: { hex: string } }[] }>("getrawtransaction", [utxo.txid, true]);
    found = true;
    confirmations = tx.confirmations ?? 0;
    const output = tx.vout?.[utxo.vout];
    if (output) {
      valueBits = bitsFromQbt(output.value);
      scriptHex = output.scriptPubKey.hex;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!message.includes("No such")) return [{ name: "funding utxo", pass: false, detail: message || "lookup failed" }];
  }
  return fundingChecks({
    found,
    confirmations,
    valueBits,
    scriptHex,
    fileValueBits: BigInt(utxo.value),
    requiredBits: requiredBits(signed),
    expectedScriptHex: signed.fanout.spentScript,
  });
}

/** `preflight --single`: the node, the funding, the addresses, the fee, and the files against the signed plan. */
export async function preflightSingle(flag: Record<string, string | boolean>): Promise<void> {
  const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
  assertBroadcastNetwork(network, typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined);
  const unsigned = JSON.parse(readFileSync(text(flag, "plan"), "utf8")) as MintPlan;
  const signed = JSON.parse(readFileSync(text(flag, "signed"), "utf8")) as MintPlan;
  const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as FundingFile;
  const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string };
  const content = await readSingleContent(flag);
  const checks: Check[] = [];
  const agree = signed.network === network && unsigned.network === network;
  checks.push({ name: "plan network", pass: agree, detail: agree ? network : `unsigned ${unsigned.network}, signed ${signed.network}, asked ${network}` });
  const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
  checks.push(...await nodeRows(rpc, network));
  const funding = fundingAddress(Buffer.from(pubs.issuerPublic, "hex"), network);
  checks.push(...addressChecks(network, signed.creator, null, signed.change, funding));
  checks.push(...await fundingRows(rpc, utxo, signed));
  checks.push(feeRateCheck(signed.feeRate));
  checks.push(...weightChecks(signed));
  checks.push(...signedBodyChecks(unsigned, signed));
  checks.push(...singleChecks(unsigned, signed, content, pubs.issuerPublic));
  process.stdout.write(formatReport(checks));
  if (!reportOk(checks)) process.exitCode = 1;
}
