// SPDX-License-Identifier: Apache-2.0

/**
 * `unsold-transfer`: the unsigned PSBTs that move the unsold items.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseNetwork } from "./network.ts";
import { assertFeeRate } from "./plan.ts";
import { unsoldAddressScript } from "./records.ts";
import { addressToScriptPubKey, serializePsbt } from "@qbit-oss/protocol";
import { bitsOf } from "../sale/checks.ts";
import { keyCoin, keyOfDescriptor, unsoldChunks, unsoldTransferFee, unsoldTransferPsbt, UNSOLD_MAX_ITEMS } from "../sale/unsold.ts";
import { text } from "./cli-args.ts";

/** A row of `--items` or `--funding`: a row of Qbit Core's `listunspent` as it is, or the same fields written by hand. */
type CoinRow = { txid?: unknown; vout?: unknown; value?: unknown; amount?: unknown; pub?: unknown; desc?: unknown; scriptPubKey?: unknown };

/** The value of a row in bits: `value` is bits, `amount` is QBT as the node writes it. Exactly one of them. */
function rowBits(row: CoinRow, what: string): bigint {
  if ((row.value === undefined) === (row.amount === undefined)) throw new Error(`${what} needs a value in bits or an amount in QBT, not both and not neither`);
  if (row.amount !== undefined) {
    if (typeof row.amount !== "number" && typeof row.amount !== "string") throw new Error(`${what} amount must be a QBT amount`);
    return bitsOf(row.amount);
  }
  if (typeof row.value !== "string" && typeof row.value !== "number") throw new Error(`${what} value must be a whole number of bits`);
  const digits = String(row.value);
  if (!/^[0-9]+$/.test(digits)) throw new Error(`${what} value must be a whole number of bits`);
  return BigInt(digits);
}

/** The key that holds a row: its `pub`, or the key of its `desc`. An item row has the sale key, and a `desc` must agree with it. */
function rowKey(row: CoinRow, what: string, fallback?: Uint8Array): Uint8Array {
  const given = typeof row.pub === "string" ? (/^[0-9a-f]{64}$/.test(row.pub) ? Buffer.from(row.pub, "hex") : null) : typeof row.desc === "string" ? keyOfDescriptor(row.desc) : fallback;
  if (!given) throw new Error(`${what} needs the 64-hex key pub that holds it, or the desc of the wallet`);
  if (fallback && Buffer.compare(Buffer.from(given), Buffer.from(fallback)) !== 0) throw new Error(`${what} is held by another key than --sale-pub`);
  return given;
}

function rowCoin(row: CoinRow, what: string, fallback?: Uint8Array) {
  if (typeof row.txid !== "string" || typeof row.vout !== "number") throw new Error(`${what} needs a txid and a vout`);
  const coin = keyCoin(row.txid, row.vout, rowBits(row, what), rowKey(row, what, fallback));
  if (typeof row.scriptPubKey === "string" && row.scriptPubKey !== Buffer.from(coin.scriptPubKey).toString("hex")) {
    throw new Error(`${what} is not the plain single-key P2MR output of its key`);
  }
  return coin;
}

/** `unsold-transfer`: the unsigned PSBTs that move the unsold sale items to the committed unsold address. Offline. */
export function runUnsoldTransfer(flag: Record<string, string | boolean>): void {
  const network = parseNetwork(typeof flag.network === "string" ? flag.network : undefined);
  const unsold = text(flag, "unsold-address");
  const unsoldScript = unsoldAddressScript(unsold, network);
  const changeScript = addressToScriptPubKey(text(flag, "change"), network);
  const feeRate = Number(text(flag, "fee-rate"));
  assertFeeRate(feeRate);
  const perTransaction = typeof flag["per-tx"] === "string" ? Number(flag["per-tx"]) : UNSOLD_MAX_ITEMS;
  if (flag["per-tx"] === true) throw new Error("--per-tx needs a number");
  const items = JSON.parse(readFileSync(text(flag, "items"), "utf8")) as CoinRow[];
  const fundingRows = JSON.parse(readFileSync(text(flag, "funding"), "utf8")) as CoinRow[];
  if (!Array.isArray(items) || !Array.isArray(fundingRows)) throw new Error("--items and --funding are JSON lists");
  // The sale key is --sale-pub, or the key of the first row's desc. Every row must agree with it.
  if (flag["sale-pub"] === true || (typeof flag["sale-pub"] === "string" && !/^[0-9a-f]{64}$/.test(flag["sale-pub"]))) {
    throw new Error("--sale-pub must be the 32-byte sale key, 64 lowercase hex characters");
  }
  const sale = typeof flag["sale-pub"] === "string" ? Buffer.from(flag["sale-pub"], "hex") : items.length > 0 ? rowKey(items[0], "item 0") : undefined;
  const coins = items.map((row, index) => rowCoin(row, `item ${index}`, sale));
  const chunks = unsoldChunks(coins, perTransaction);
  if (fundingRows.length !== chunks.length) {
    throw new Error(`${coins.length} items at ${perTransaction} per transaction are ${chunks.length} transactions, and each needs its own fee coin; --funding has ${fundingRows.length}`);
  }
  const prefix = flag["dry-run"] ? "" : text(flag, "out");
  const lines: string[] = [`network ${network}`, `unsold address ${unsold}`, `${coins.length} items in ${chunks.length} transactions, fee rate ${feeRate} bit/vB`];
  chunks.forEach((chunk, index) => {
    const row = fundingRows[index];
    const funding = rowCoin(row, `funding coin ${index}`);
    const fee = unsoldTransferFee(chunk.length, feeRate);
    const psbt = unsoldTransferPsbt({ items: chunk, funding, unsoldScript, changeScript, fee });
    lines.push(`transaction ${index + 1}: ${chunk.length} items, fee ${fee} bits, change ${funding.value - fee} bits`);
    if (!flag["dry-run"]) writeFileSync(`${prefix}-${index + 1}.psbt`, `${Buffer.from(serializePsbt(psbt)).toString("base64")}\n`);
  });
  process.stdout.write(`${lines.join("\n")}\n`);
  if (!flag["dry-run"]) process.stdout.write(`Wrote ${chunks.length} unsigned PSBTs, ${prefix}-1.psbt onward. Sign each with the wallet that holds the sale key and the fee coin, then finalize and send it. Every fee coin must carry no P2MR Inscription.\n`);
}
