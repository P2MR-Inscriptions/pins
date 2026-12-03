// SPDX-License-Identifier: Apache-2.0

/**
 * The plan folder format (`pins-plan-dir/1`): its manifest types and the small helpers every step shares.
 */

import { createHash } from "node:crypto";
import type { PlanOutput, Utxo } from "./plan.ts";
import { COLLECTION_SCHEMA_V2, type CollectionV2 } from "./collection-v2.ts";
import type { MintNetwork } from "./network.ts";
import { nonWitnessSerialization } from "./preflight.ts";

export const PLAN_DIR_FORMAT = "pins-plan-dir/1";
export const MANIFEST = "plan.json";
/** Written by `sign` while it signs, so a second run knows the folder is the signing of this plan. */
export const SIGNING = "signing.json";
/** What signing adds to a fan-out: one signature, the funding leaf and a depth-0 control block. `buildPlan` uses the same bound for the fee. */
export const FANOUT_WITNESS_BOUND = 3_800;

export type DirFanout = {
  txid: string;
  fee: string;
  /** The outpoint this fan-out spends: the funding output, or the last output of the fan-out before it. */
  spentTxid: string;
  spentVout: number;
  spentValue: string;
  spentScript: string;
  leaf: string;
  control: string;
  /** Without its witness. */
  raw: string;
  /** The reveals it pays, from `firstReveal`, one output each, in order. */
  firstReveal: number;
  revealCount: number;
  /** In a signed plan, the SHA-256 of `tx/fanout-<k>.tx`. */
  signedSha256?: string;
};

export type DirReveal = {
  name: string;
  txid: string;
  weight: number;
  fee: string;
  commitValue: string;
  commitAddress: string;
  /** The reveal leaf is not stored: its SHA-256 and its length are, and every step rebuilds it from the folder. */
  leafSha256: string;
  leafLength: number;
  control: string;
  spentScript: string;
  /** Without its witness. */
  raw: string;
  outputs: PlanOutput[];
  fanout: number;
  vout: number;
  /** In a signed plan, the SHA-256 of `tx/reveal-<n>.tx`. */
  signedSha256?: string;
};

export type PlanDir = {
  format: typeof PLAN_DIR_FORMAT;
  version: 1;
  network: MintNetwork;
  feeRate: number;
  issuerPublic: string;
  recoveryPublic: string;
  creator: string;
  sale: string;
  noSale: true;
  holder?: string;
  change: string;
  marker: string;
  root: string;
  schema: typeof COLLECTION_SCHEMA_V2;
  first: number;
  supply: number;
  funding: { txid: string; vout: number; value: string; script: string };
  fanouts: DirFanout[];
  reveals: DirReveal[];
  signed: boolean;
};

export type PlanDirInput = {
  network: MintNetwork;
  feeRate: number;
  issuerPublic: Uint8Array;
  recoveryPublic: Uint8Array;
  creator: string;
  holder?: string;
  change: string;
  utxo: Utxo;
  collection: CollectionV2;
};

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
export const bytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "hex"));
export const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const internalTxid = (display: string): Uint8Array => Uint8Array.from(Buffer.from(display, "hex").reverse());
export const feeFor = (size: number, rate: number): bigint => BigInt(Math.ceil(size * rate));
export const varintLength = (n: number): number => (n < 0xfd ? 1 : n <= 0xffff ? 3 : n <= 0xffffffff ? 5 : 9);

export function txidOf(raw: Uint8Array): string {
  return Buffer.from(createHash("sha256").update(createHash("sha256").update(raw).digest()).digest()).reverse().toString("hex");
}

/** The txid of a raw transaction, with or without its witness: the hash of its serialization without witness, read from the bytes. */
export function txidOfRaw(raw: Uint8Array): string {
  return txidOf(nonWitnessSerialization(raw));
}

// ---------------------------------------------------------------- plan
