// SPDX-License-Identifier: Apache-2.0

/**
 * `root`, `plan`, `sign` and `preflight` for a `pins-collection/2` folder collection (`--dir`).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { init } from "@qbit-oss/pqc";
import { httpRpc } from "../indexer/follow.ts";
import { rpcAuthFromFlags } from "../indexer/rpc.ts";
import { fundingAddress } from "./address.ts";
import { formatMarkerLine } from "./marker.ts";
import type { FundingFile } from "./funding.ts";
import { addressChecks, feeRateCheck, formatReport, genesisFieldFromLeaf, type Check, reportOk, rootCheck } from "./preflight.ts";
import { openKeyfile, readPassphrase, zeroSecrets } from "./keyfile.ts";
import { assertBroadcastNetwork, parseNetwork } from "./network.ts";
import type { MintPlan } from "./plan.ts";
import { buildPlanDir, indexerReplayV2, manifestDifference, readBackV2, readPlanDir, requiredBitsDir, signedReplay, signPlanDir, unsignedReplay, writePlanDir, weightChecksDir, type PlanDir } from "./plan-dir.ts";
import { holderFlag } from "./verify.ts";
import { genesisChecksV2, loadCollectionV2, parseContentTypes, parseProfileV2, typeSummary, type CollectionV2, type LoadOptions, type ProfileV2 } from "./collection-v2.ts";
import { text } from "./cli-args.ts";
import { fundingRows, nodeRows } from "./cli-preflight.ts";

/** Flags of the zip, the sale and the rehearsal, which a folder collection does not take. */
const NOT_WITH_DIR = ["zip", "assignment", "sale", "marker", "single", "supply", "root"] as const;

/** The profile, the folder and the options of `--dir`, read the same way by root, plan, sign and preflight. */
function readCollectionV2(flag: Record<string, string | boolean>, checkRoot: boolean): { profile: ProfileV2; collection: CollectionV2 } {
  const dir = flag.dir;
  if (typeof dir !== "string" || dir.length === 0) throw new Error("--dir needs the folder of the collection");
  const profile = parseProfileV2(JSON.parse(readFileSync(text(flag, "collection"), "utf8")));
  const options: LoadOptions = {};
  if (flag["content-types"] !== undefined) options.contentTypes = parseContentTypes(JSON.parse(readFileSync(text(flag, "content-types"), "utf8")));
  if (flag["collection-json"] !== undefined) options.collectionJson = new Uint8Array(readFileSync(text(flag, "collection-json")));
  if (flag.cover !== undefined) {
    const cover = text(flag, "cover");
    if (!/^(0|[1-9][0-9]{0,9})$/.test(cover)) throw new Error("--cover must be an item number");
    options.cover = Number(cover);
  }
  return { profile, collection: loadCollectionV2(dir, profile, options, checkRoot) };
}

/** The lines a folder collection adds to the summary of a plan. */
function collectionLinesV2(collection: CollectionV2): string {
  const cover = (JSON.parse(Buffer.from(collection.collectionJson).toString("utf8")) as { cover?: number }).cover;
  return [
    `schema pins-collection/2, no sale, ${collection.items.length} items from ${collection.profile.first}`,
    `content types ${typeSummary(collection.items)}`,
    `collection.json ${collection.collectionJson.length} bytes${cover === undefined ? "" : `, cover item ${cover}`}`,
    ...(collection.skipped.length ? [`skipped ${collection.skipped.length} files that are not items: ${collection.skipped.slice(0, 5).join(", ")}`] : []),
  ].join("\n");
}

/**
 * `root`, `plan`, `sign` and `preflight` of a `pins-collection/2` collection read from a folder (`--dir`).
 * There is no assignment and no sale: every item goes to `--creator`, or to `--holder` when it is given. The
 * marker is always `pins`. Each step rebuilds the collection from the folder; none trusts the plan for it.
 */
export async function runCollectionV2(command: string | undefined, flag: Record<string, string | boolean>): Promise<void> {
  if (command !== "root" && command !== "plan" && command !== "sign" && command !== "preflight") {
    throw new Error(`--dir applies to root, plan, sign and preflight, not ${command ?? "no command"}`);
  }
  for (const name of NOT_WITH_DIR) {
    if (flag[name] !== undefined) throw new Error(`--${name} is not used with --dir: a pins-collection/2 folder collection has no zip, no sale and no rehearsal marker`);
  }
  if (command === "root") {
    const { profile, collection } = readCollectionV2(flag, false);
    process.stdout.write(`merkle root ${collection.root}\nitems ${collection.items.length}\n${collectionLinesV2(collection)}\n`);
    process.stdout.write(collection.root === profile.root ? "The collection profile has this root.\n" : "Put this value in the profile's root.\n");
    return;
  }
  const { profile, collection } = readCollectionV2(flag, true);
  if (command === "plan") {
    const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string; recoveryPublic: string };
    const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as FundingFile;
    const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
    const out = flag["dry-run"] ? undefined : text(flag, "out");
    if (out !== undefined && existsSync(out) && (!statSync(out).isDirectory() || readdirSync(out).length > 0)) throw new Error(`${out} must be a new or empty folder: a pins-collection/2 plan is a folder`);
    const plan = buildPlanDir({
      network,
      feeRate: Number(text(flag, "fee-rate")),
      issuerPublic: Buffer.from(pubs.issuerPublic, "hex"),
      recoveryPublic: Buffer.from(pubs.recoveryPublic, "hex"),
      creator: text(flag, "creator"),
      holder: holderFlag(flag.holder, true, "plan"),
      change: text(flag, "change"),
      utxo: { txid: utxo.txid, vout: utxo.vout, value: BigInt(utxo.value), script: Buffer.from(utxo.script, "hex") },
      collection,
    });
    // The plan is run through the reference indexer before it is written. A plan whose items it would not
    // all find authentic is refused here, before any key is opened.
    const indexed = await indexerReplayV2(plan, collection, unsignedReplay(plan, collection));
    process.stdout.write(`${dirSummary(plan, flag["show-marker"] === true)}\n${collectionLinesV2(collection)}\n${indexed.name}: ${indexed.detail}\n`);
    if (!indexed.pass) throw new Error("the reference indexer does not find every item of this plan authentic; nothing was written");
    if (out !== undefined) writePlanDir(out, plan);
    return;
  }
  if (command === "sign") {
    await init();
    const passphrase = await readPassphrase("Keyfile passphrase: ");
    const secrets = openKeyfile(text(flag, "key"), passphrase);
    passphrase.fill(0);
    try {
      const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as { txid?: unknown; vout?: unknown };
      if (typeof utxo.txid !== "string" || typeof utxo.vout !== "number") throw new Error("--utxo must be the funding file, with txid and vout");
      const jobs = flag.jobs === undefined ? undefined : Number(text(flag, "jobs"));
      if (jobs !== undefined && (!Number.isInteger(jobs) || jobs < 1 || jobs > 64)) throw new Error("--jobs must be a whole number from 1 to 64");
      // Every reveal is rebuilt from the folder with the issuer key of the keyfile, not of the plan.
      const result = await signPlanDir(text(flag, "plan"), flag["dry-run"] ? undefined : text(flag, "out"), collection, {
        issuerSecret: secrets.issuerSecret,
        issuerPublic: secrets.issuerPublic,
        recoveryPublic: secrets.recoveryPublic,
        expected: {
          fundingTxid: utxo.txid,
          fundingVout: utxo.vout,
          creator: text(flag, "creator"),
          sale: null,
          holder: holderFlag(flag.holder, true, "sign") ?? null,
          change: text(flag, "change"),
        },
        jobs,
        log: (line) => process.stderr.write(`${line}\n`),
      });
      process.stdout.write(`${dirSummary(result.plan, flag["show-marker"] === true)}\n${collectionLinesV2(collection)}\n`);
      if (!flag["dry-run"]) process.stdout.write(`signed ${result.signed} transactions${result.kept ? `, kept ${result.kept} signed by an earlier run` : ""}\n`);
    } finally {
      zeroSecrets(secrets);
    }
    return;
  }
  const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
  assertBroadcastNetwork(network, typeof flag["confirm-network"] === "string" ? flag["confirm-network"] : undefined);
  await init();
  const unsigned = readPlanDir(text(flag, "plan"));
  const signedDir = text(flag, "signed");
  const signed = readPlanDir(signedDir);
  const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as FundingFile;
  const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string; recoveryPublic?: string };
  const checks: Check[] = [];
  const agree = signed.network === network && unsigned.network === network;
  checks.push({ name: "plan network", pass: agree, detail: agree ? network : `unsigned ${unsigned.network}, signed ${signed.network}, asked ${network}` });
  const rpc = httpRpc(text(flag, "rpc"), rpcAuthFromFlags(flag, network));
  checks.push(...await nodeRows(rpc, network));
  checks.push(rootCheck(collection.root, profile.root));
  checks.push({ name: "sale declaration", pass: signed.noSale === true && unsigned.noSale === true, detail: "the profile and the plan declare no sale" });
  checks.push({ name: "marker", pass: signed.marker === "70696e73", detail: signed.marker === "70696e73" ? "pins" : "the plan does not use the pins marker" });
  const funding = fundingAddress(Buffer.from(pubs.issuerPublic, "hex"), network);
  checks.push(...addressChecks(network, signed.creator, null, signed.change, funding, signed.holder));
  checks.push(...await fundingRowsDir(rpc, utxo, signed));
  checks.push(feeRateCheck(signed.feeRate));
  checks.push(...preflightDirChecks(unsigned, signed, signedDir, collection, pubs.issuerPublic));
  const problems: string[] = [];
  const readBack = readBackV2(collection);
  const genesisField: { value: Record<string, unknown> | null } = { value: null };
  const sizes: number[] = [];
  let read = 0;
  // One pass over the signed files: each is checked, read back, and replayed through the indexer, then dropped.
  const indexed = await indexerReplayV2(signed, collection, (function* () {
    for (const tx of signedReplay(signedDir, signed, problems)) {
      if (tx.kind === "fanout") sizes[tx.index] = tx.raw.length;
      else {
        if (tx.index === 0) genesisField.value = genesisFieldFromLeaf(Buffer.from(tx.leaf).toString("hex"), signed.marker);
        else readBack.reveal(signed.reveals[tx.index].name, tx.leaf);
      }
      read += 1;
      yield tx;
    }
  })());
  const total = signed.fanouts.length + signed.reveals.length;
  if (problems.length === 0 && read !== total) problems.push(`${read} of ${total} transactions read: ${indexed.detail}`);
  checks.push({ name: "signed files", pass: problems.length === 0, detail: problems.length === 0 ? `${signed.fanouts.length} fan-outs and ${signed.reveals.length} reveals: each file is the one the manifest names, the planned transaction, and signed by the issuer key` : problems.slice(0, 5).join("; ") });
  checks.push(...weightChecksDir(signed, (k) => sizes[k] ?? Number.POSITIVE_INFINITY));
  checks.push(...genesisChecksV2(genesisField.value, profile, pubs.issuerPublic));
  checks.push(readBack.check());
  checks.push(indexed);
  process.stdout.write(formatReport(checks));
  if (!reportOk(checks)) process.exitCode = 1;
}

/**
 * The checks of a signed plan folder against its unsigned plan and against the folder: the manifests are the
 * same but for the signature digests, and the unsigned one is what the folder, the issuer key and the funding make.
 */
function preflightDirChecks(unsigned: PlanDir, signed: PlanDir, signedDir: string, collection: CollectionV2, issuerPublic: string): Check[] {
  const problems: string[] = [];
  if (unsigned.signed !== false) problems.push("unsigned plan is marked signed");
  if (signed.signed !== true) problems.push(`${signedDir} is not marked signed`);
  if (signed.issuerPublic !== issuerPublic) problems.push("the plan's issuer key is not --pub");
  const same = manifestDifference(unsigned, signed);
  if (same !== null) problems.push(`signed and unsigned differ at ${same}`);
  if ([...signed.fanouts, ...signed.reveals].some((entry) => typeof entry.signedSha256 !== "string")) problems.push("a transaction of the signed plan has no file digest");
  const rows: Check[] = [{ name: "signed body", pass: problems.length === 0, detail: problems.length === 0 ? "the signed plan is the unsigned plan with its signatures" : problems.join("; ") }];
  let rebuilt: string | null;
  try {
    rebuilt = manifestDifference(unsigned, buildPlanDir({
      network: unsigned.network,
      feeRate: unsigned.feeRate,
      issuerPublic: Buffer.from(issuerPublic, "hex"),
      recoveryPublic: Buffer.from(unsigned.recoveryPublic, "hex"),
      creator: unsigned.creator,
      holder: unsigned.holder,
      change: unsigned.change,
      utxo: { txid: unsigned.funding.txid, vout: unsigned.funding.vout, value: BigInt(unsigned.funding.value), script: Buffer.from(unsigned.funding.script, "hex") },
      collection,
    }));
  } catch (error) {
    rebuilt = error instanceof Error ? error.message : "it cannot be rebuilt";
  }
  rows.push({ name: "plan rebuilt", pass: rebuilt === null, detail: rebuilt === null ? `${unsigned.reveals.length} reveals and ${unsigned.fanouts.length} fan-outs rebuilt from the folder, byte for byte` : `the plan is not what the folder makes: ${rebuilt}` });
  return rows;
}

/** The summary of a plan folder. A long plan lists its first and last reveals. */
function dirSummary(plan: PlanDir, showMarker = false): string {
  const fees = [...plan.fanouts.map((fanout) => BigInt(fanout.fee)), ...plan.reveals.map((reveal) => BigInt(reveal.fee))];
  const total = fees.reduce((sum, fee) => sum + fee, 0n);
  const line = (reveal: PlanDir["reveals"][number]) => `${reveal.name} weight ${reveal.weight} fee ${reveal.fee} bits`;
  const reveals = plan.reveals.length <= 12 ? plan.reveals.map(line) : [...plan.reveals.slice(0, 5).map(line), `... ${plan.reveals.length - 10} more`, ...plan.reveals.slice(-5).map(line)];
  return [
    `network ${plan.network}`,
    `fee rate ${plan.feeRate} bit/vB`,
    `merkle root ${plan.root}`,
    plan.fanouts.length === 1 ? `fan-out ${plan.fanouts[0].txid} fee ${plan.fanouts[0].fee} bits` : `fan-outs ${plan.fanouts.length}, from ${plan.fanouts[0].txid}, fees ${plan.fanouts.reduce((sum, fanout) => sum + BigInt(fanout.fee), 0n)} bits`,
    ...reveals,
    `reveals ${plan.reveals.length} (genesis + ${plan.reveals.length - 1} batches)`,
    `total fee ${total} bits`,
    `funding needed ${requiredBitsDir(plan)} bits`,
    `postage 10000 bits on every item output`,
    `creator ${plan.creator}`,
    plan.holder === undefined ? "no sale: every item goes to the creator" : `no sale: every item goes to the holder ${plan.holder}`,
    `change ${plan.change}`,
    formatMarkerLine(plan.marker, showMarker),
  ].join("\n");
}

/** The funding output of a plan folder: there, confirmed, with the value of the funding file, and enough for the plan. */
async function fundingRowsDir(rpc: ReturnType<typeof httpRpc>, utxo: FundingFile, plan: PlanDir): Promise<Check[]> {
  const sameOutpoint = utxo.txid === plan.funding.txid && utxo.vout === plan.funding.vout && String(utxo.value) === plan.funding.value;
  const rows = await fundingRows(rpc, utxo, {
    ...({} as MintPlan),
    fanout: { spentScript: plan.funding.script, fee: String(plan.fanouts.reduce((sum, fanout) => sum + BigInt(fanout.fee), 0n)) } as MintPlan["fanout"],
    reveals: plan.reveals.map((reveal) => ({ commitValue: reveal.commitValue })) as MintPlan["reveals"],
  });
  return [...rows, { name: "funding file", pass: sameOutpoint, detail: sameOutpoint ? `${utxo.txid}:${utxo.vout} is the output the plan spends` : "--utxo is not the output the plan spends" }];
}
