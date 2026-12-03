// SPDX-License-Identifier: Apache-2.0

/**
 * `plan` and `sign` for one stand-alone P2MR Inscription (`--single`).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { init } from "@qbit-oss/pqc";
import { assertMarkerForNetwork, parseMarker } from "./marker.ts";
import type { FundingFile } from "./funding.ts";
import { openKeyfile, readPassphrase, zeroSecrets } from "./keyfile.ts";
import { parseNetwork } from "./network.ts";
import { buildSinglePlan, type MintPlan } from "./plan.ts";
import { readSingleContent } from "./single.ts";
import { signPlan } from "./sign.ts";
import { text } from "./cli-args.ts";
import { summary } from "./cli-summary.ts";

/** `plan` and `sign` of one stand-alone P2MR Inscription. Offline. The files, not the plan, decide what is signed. */
export async function runSingle(command: "plan" | "sign", flag: Record<string, string | boolean>): Promise<void> {
  const content = await readSingleContent(flag);
  const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
  const marker = parseMarker(typeof flag.marker === "string" ? flag.marker : undefined);
  assertMarkerForNetwork(marker, network);
  if (command === "plan") {
    const pubs = JSON.parse(readFileSync(text(flag, "pub"), "utf8")) as { issuerPublic: string; recoveryPublic: string };
    const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as FundingFile;
    const plan = buildSinglePlan({
      network,
      marker,
      feeRate: Number(text(flag, "fee-rate")),
      issuerPublic: Buffer.from(pubs.issuerPublic, "hex"),
      recoveryPublic: Buffer.from(pubs.recoveryPublic, "hex"),
      creator: text(flag, "creator"),
      change: text(flag, "change"),
      utxo: { txid: utxo.txid, vout: utxo.vout, value: BigInt(utxo.value), script: Buffer.from(utxo.script, "hex") },
      inscription: content.single,
    });
    process.stdout.write(`${summary(plan, flag["show-marker"] === true)}\n`);
    if (flag["dry-run"]) return;
    writeFileSync(text(flag, "out"), `${JSON.stringify(plan)}\n`);
    return;
  }
  await init();
  const passphrase = await readPassphrase("Keyfile passphrase: ");
  const secrets = openKeyfile(text(flag, "key"), passphrase);
  passphrase.fill(0);
  try {
    const plan = JSON.parse(readFileSync(text(flag, "plan"), "utf8")) as MintPlan;
    if (secrets.issuerPublic !== plan.issuerPublic) throw new Error("keyfile does not match the plan");
    const utxo = JSON.parse(readFileSync(text(flag, "utxo"), "utf8")) as { txid?: unknown; vout?: unknown };
    if (typeof utxo.txid !== "string" || typeof utxo.vout !== "number") throw new Error("--utxo must be the funding file, with txid and vout");
    const signed = signPlan(plan, secrets.issuerSecret, new Set(), {
      fundingTxid: utxo.txid,
      fundingVout: utxo.vout,
      creator: text(flag, "creator"),
      sale: null,
      holder: null,
      change: text(flag, "change"),
    }, undefined, undefined, content);
    process.stdout.write(`${summary(signed, flag["show-marker"] === true)}\n`);
    if (flag["dry-run"]) return;
    writeFileSync(text(flag, "out"), `${JSON.stringify(signed)}\n`);
  } finally {
    zeroSecrets(secrets);
  }
}
