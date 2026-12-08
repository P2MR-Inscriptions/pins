// SPDX-License-Identifier: Apache-2.0

/**
 * Weight, fee and caps. Weight equals the serialized size on Qbit (WITNESS_SCALE_FACTOR is 1). The constants are those
 * of the unsold transfer of `packages/sale/unsold.ts`: 10 bytes of version, marker, flag and locktime, the two counts,
 * 41 bytes plus a 3,721-byte single-key witness per input, and 43 bytes per output.
 */
import type { Cap, FeeCaps } from "./types.ts";

export const DUST_BITS = 2_855n;
/** PINS-3 §6.2: a coinbase output may be spent after 1,000 confirmations. */
export const COINBASE_MATURITY = 1_000;
export const STANDARD_WEIGHT = 400_000;
const OVERHEAD_BYTES = 4 + 2 + 4;
const INPUT_BYTES = 41 + (1 + 3 + 3_680 + 1 + 34 + 1 + 1);
const OUTPUT_BYTES = 43;

/** Default caps: 250,000 bits per transaction and 5 bits per weight unit. */
export const DEFAULT_MAX_FEE = 250_000n;
export const DEFAULT_MAX_FEE_RATE_MILLI = 5_000n;

function compactSize(value: number): number {
  return value < 0xfd ? 1 : value <= 0xffff ? 3 : 5;
}

/** The weight of a signed transaction with `inputs` single-key inputs and `outputs` P2MR outputs. */
export function weight(inputs: number, outputs: number): number {
  return OVERHEAD_BYTES + compactSize(inputs) + compactSize(outputs) + inputs * INPUT_BYTES + outputs * OUTPUT_BYTES;
}

/** A transfer of `items` items: the items and one funding coin in, one output per item and the change out. */
export function transferWeight(items: number): number {
  return weight(items + 1, items + 1);
}

/** The largest standard transfer: 104 items. */
export const TRANSFER_MAX_ITEMS = ((): number => {
  let items = 1;
  while (transferWeight(items + 1) <= STANDARD_WEIGHT) items += 1;
  return items;
})();

/** The fee of `weightUnits` at `rateMilli` milli-bits per weight unit, rounded up. */
export function feeFor(weightUnits: number, rateMilli: bigint): bigint {
  if (rateMilli <= 0n) throw new Error("the fee rate must be positive");
  return (BigInt(weightUnits) * rateMilli + 999n) / 1000n;
}

/**
 * The caps a caller asked for. A cap left out takes its default. Only the explicit value `"disabled"` turns a cap
 * off, so no cap is ever off by accident.
 */
export function resolveCaps(options: Partial<FeeCaps> = {}): FeeCaps {
  const pick = (value: Cap | undefined, fallback: bigint, name: string): Cap => {
    if (value === undefined) return fallback;
    if (value === "disabled") return "disabled";
    if (typeof value !== "bigint" || value <= 0n) throw new Error(`${name} must be a positive whole number or "disabled"`);
    return value;
  };
  return { maxFee: pick(options.maxFee, DEFAULT_MAX_FEE, "maxFee"), maxFeeRateMilli: pick(options.maxFeeRateMilli, DEFAULT_MAX_FEE_RATE_MILLI, "maxFeeRate") };
}

/** Read a cap from text (an environment value): empty means the default, `disabled` the opt-out. */
export function capFromText(text: string | undefined, name: string): Cap | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  if (text.trim() === "disabled") return "disabled";
  if (!/^[1-9][0-9]*$/.test(text.trim())) throw new Error(`${name} must be a positive whole number or "disabled"`);
  return BigInt(text.trim());
}

/**
 * The most items one transfer may move at `rateMilli` from a funding coin of `fundingValue`, with `changeFloor` left as
 * change: min(104, largest n whose fee fits the fee cap and the coin). 0 when not even one fits.
 */
export function itemCap(caps: FeeCaps, fundingValue: bigint, rateMilli: bigint, changeFloor = DUST_BITS): number {
  const budget = fundingValue - changeFloor;
  const limit = caps.maxFee === "disabled" ? budget : (caps.maxFee < budget ? caps.maxFee : budget);
  let cap = 0;
  for (let n = 1; n <= TRANSFER_MAX_ITEMS; n += 1) {
    if (feeFor(transferWeight(n), rateMilli) <= limit) cap = n;
    else break;
  }
  return cap;
}

/** `maxfeerate` for `sendrawtransaction`, in QBT per kvB, from milli-bits per weight unit (weight = vbytes on Qbit). 0 is never returned. */
export function maxFeeRateQbtPerKvb(caps: FeeCaps): number | null {
  if (caps.maxFeeRateMilli === "disabled") return null;
  // milli-bits/WU × 1000 WU/kvB / 1000 = bits/kvB; / 1e8 = QBT/kvB.
  return Number(caps.maxFeeRateMilli) / 1e8;
}
