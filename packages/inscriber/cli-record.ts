// SPDX-License-Identifier: Apache-2.0

/**
 * The records of PINS-5: `unsold-address`, `sale-reveal` and `close`, and their preflight.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { init } from "@qbit-oss/pqc";
import { httpRpc } from "../indexer/follow.ts";
import { rpcAuthFromFlags } from "../indexer/rpc.ts";
import { fundingAddress } from "./address.ts";
import { assertMarkerForNetwork, formatMarkerLine, parseMarker } from "./marker.ts";
import type { FundingFile } from "./funding.ts";
import { addressChecks, feeRateCheck, formatReport, type Check, reportOk, weightChecks } from "./preflight.ts";
import { openKeyfile, readPassphrase, zeroSecrets } from "./keyfile.ts";
import { assertBroadcastNetwork, parseNetwork } from "./network.ts";
import type { MintPlan } from "./plan.ts";
import { signedRecordPlan } from "./close-sale.ts";
import { recordChecks } from "./record-checks.ts";
import { isRecordKind, saleCommitmentOf, schemaOf, type RecordInput, type RecordKind } from "./records.ts";
import { isProfileV2, parseProfileV2 } from "./collection-v2.ts";
import { text } from "./cli-args.ts";
import { fundingRows, nodeRows } from "./cli-preflight.ts";
import { readProfile, saleSecretOf, type CollectionProfile } from "./cli-profile.ts";

/** `unsold-address`, `sale-reveal` and `close`: build the record, sign it with the keyfile and write the signed plan. Offline. */
export async function runRecord(kind: RecordKind, flag: Record<string, string | boolean>): Promise<void> {
  const profile = await readRecordProfile(flag);
  if (kind !== "close" && !profile.sale) throw new Error(`the collection profile declares no sale, so there is no ${schemaOf(kind)} record to make`);
  if (kind !== "sale-reveal" && flag.assignment !== undefined) throw new Error(`${kind} takes no --assignment`);
  if (kind !== "unsold-address" && flag["unsold-address"] !== undefined) throw new Error(`${kind} takes no --unsold-address`);
  const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
  const marker = parseMarker(typeof flag.marker === "string" ? flag.marker : undefined);
  assertMarkerForNetwork(marker, network);
  const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string; recoveryPublic: string };
  const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as FundingFile;
  await init();
  const passphrase = await readPassphrase("Keyfile passphrase: ");
  const secrets = openKeyfile(text(flag, "key"), passphrase);
  passphrase.fill(0);
  try {
    if (secrets.issuerPublic !== pubs.issuerPublic) throw new Error("keyfile does not match the public file");
    let input: RecordInput;
    if (kind === "unsold-address") input = { kind, root: profile.root, address: text(flag, "unsold-address"), network };
    else if (kind === "close") input = { kind, root: profile.root, count: profile.supply };
    else {
      const recorded = JSON.parse(readFileSync(text(flag, "assignment"), "utf8")) as { saleCommitment?: string };
      const secret = saleSecretOf(secrets);
      if (recorded.saleCommitment === undefined || saleCommitmentOf(secret) !== recorded.saleCommitment) {
        throw new Error("SHA-256 of the keyfile's sale secret is not the saleCommitment of the assignment, so this keyfile is not the one of the collection");
      }
      input = { kind, root: profile.root, saleSecret: secret };
    }
    const signed = signedRecordPlan({
      input,
      network,
      marker,
      feeRate: Number(text(flag, "fee-rate")),
      issuerPublic: Buffer.from(pubs.issuerPublic, "hex"),
      recoveryPublic: Buffer.from(pubs.recoveryPublic, "hex"),
      creator: text(flag, "creator"),
      change: text(flag, "change"),
      utxo: { txid: utxo.txid, vout: utxo.vout, value: BigInt(utxo.value), script: Buffer.from(utxo.script, "hex") },
    }, secrets.issuerSecret);
    const reveal = signed.reveals[0];
    const lines = [
      `network ${signed.network}`,
      `fee rate ${signed.feeRate} bit/vB`,
      `${schemaOf(kind)} for the collection with root ${profile.root}`,
      kind === "unsold-address" ? `unsold address ${text(flag, "unsold-address")}` : kind === "close" ? `count ${profile.supply}` : "this plan holds the sale secret: broadcasting it closes the sale and makes the secret public",
      `fan-out ${signed.fanout.txid} fee ${signed.fanout.fee} bits`,
      `reveal ${reveal.txid} weight ${reveal.weight} fee ${reveal.fee} bits`,
      `P2MR Inscription id ${reveal.txid}i0`,
      `postage 10000 bits at ${signed.creator}`,
      `change ${signed.change}`,
      formatMarkerLine(signed.marker, flag["show-marker"] === true),
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    if (flag["dry-run"]) return;
    writeFileSync(text(flag, "out"), `${JSON.stringify(signed)}\n`, kind === "sale-reveal" ? { mode: 0o600 } : undefined);
  } finally {
    zeroSecrets(secrets);
  }
}

/**
 * The profile of a record (`close`, `unsold-address`, `sale-reveal`). A `pins-collection/2` profile is read by its
 * own parser and declares no sale, so of the three records only `close` can be made for it. A
 * `pins-collection/1` profile is read exactly as before.
 */
async function readRecordProfile(flag: Record<string, string | boolean>): Promise<CollectionProfile> {
  if (typeof flag.collection === "string" && existsSync(flag.collection)) {
    const parsed = JSON.parse(readFileSync(flag.collection, "utf8")) as unknown;
    if (isProfileV2(parsed)) {
      const v2 = parseProfileV2(parsed);
      return { name: v2.name, namePrefix: v2.namePrefix, supply: v2.supply, first: v2.first, schema: v2.schema, itemType: "", root: v2.root, sale: false, reserveGroups: [], reserveExtra: 0, reserveCount: 0 };
    }
  }
  return readProfile(flag, true);
}

/** `preflight --record <kind>`: the node, the funding, the addresses and the fee, then the record in the signed plan against the files. */
export async function preflightRecord(flag: Record<string, string | boolean>): Promise<void> {
  if (flag.single !== undefined) throw new Error("--record and --single are two different plans");
  const kind = flag.record;
  if (!isRecordKind(kind)) throw new Error(`--record is one of unsold-address, sale-reveal, close; it is ${String(kind)}`);
  const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
  assertBroadcastNetwork(network, typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined);
  const signed = JSON.parse(readFileSync(text(flag, "signed"), "utf8")) as MintPlan;
  const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as FundingFile;
  const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string };
  const profile = await readRecordProfile(flag);
  const saleCommitment = flag.assignment === undefined ? undefined : (JSON.parse(readFileSync(text(flag, "assignment"), "utf8")) as { saleCommitment?: string }).saleCommitment;
  const checks: Check[] = [];
  const agree = signed.network === network;
  checks.push({ name: "plan network", pass: agree, detail: agree ? network : `signed ${signed.network}, asked ${network}` });
  const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
  checks.push(...await nodeRows(rpc, network));
  const funding = fundingAddress(Buffer.from(pubs.issuerPublic, "hex"), network);
  checks.push(...addressChecks(network, signed.creator, null, signed.change, funding));
  checks.push(...await fundingRows(rpc, utxo, signed));
  checks.push(feeRateCheck(signed.feeRate));
  checks.push(...weightChecks(signed));
  checks.push(...recordChecks({ kind, signed, issuerPublicHex: pubs.issuerPublic, network, root: profile.root, supply: profile.supply, saleCommitment, funding }));
  process.stdout.write(formatReport(checks));
  if (!reportOk(checks)) process.exitCode = 1;
}
