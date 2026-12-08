// SPDX-License-Identifier: Apache-2.0

/**
 * The committed purchase of PINS-6 §6.2 (procedure 2 of a primary sale), as bytes.
 *
 * Everything here is computed from the sale terms (§6.2.2) and one template (§6.2.5): the item script and the
 * migration (§6.2.4), the commitment outputs (§6.2.6), the three deliveries and their fees (§6.2.7), the leaves,
 * trees and refunds (§6.2.8), the hot-signature messages (§6.2.9), the cold signature message and the sweep. The
 * code opens no socket, holds no key, signs nothing and broadcasts nothing. A signer (§6.2.10) calls it to build
 * what it signs; buyer software (§6.2.13, `committed-buyer.ts`) calls it to rebuild every byte it is shown.
 *
 * It runs in Node.js and in a browser: hashing is `sha256.ts`, and the P2MR hashes and the signature message come
 * from `@qbit-oss/protocol`. Every amount is a bigint number of bits.
 */
import {
  P2MR_LEAF_VERSION_V1,
  SIGHASH_DEFAULT,
  p2mrBranchHash,
  p2mrLeafHash,
  p2mrSighash,
  singleKeyLeafScript,
  type P2mrSpentOutput,
  type P2mrTransaction,
} from "@qbit-oss/protocol";
import { hmacSha256, sha256 } from "./sha256.ts";

/** The `0x83` type of a cold signature (`SIGHASH_SINGLE | SIGHASH_ANYONECANPAY`, §6.2.4 item 7). */
export const COLD_SIGHASH = 0x83;
/** The sequence of every input of a delivery and of a refund now (§6.2.7, §6.2.8). */
export const SEQUENCE = 0xfffffffe;
/** Smallest output the node relays (§2). */
export const DUST_BITS = 2_855n;
/** Largest standard transaction (§2). */
export const MAX_TX_BYTES = 400_000;
/** Smallest `F_1` (§6.2.7): both change outputs of the tiers are then at least `DUST_BITS`. */
export const MIN_F1 = 1_428n;
/** Minimum relay fee, bits per 1,000 bytes (§6.2.7). */
export const RELAY_FEE_PER_KB = 250n;
/** An SLH-DSA-SHA2-128s-bounded30 signature, with no type byte. */
export const SIGNATURE_BYTES = 3_680;
/** The tiers of a delivery (§6.2.7). */
export const TIERS = [1, 2, 4] as const;
export type Tier = (typeof TIERS)[number];

export type Problem = { code: string; message: string };

// ---------------------------------------------------------------------------------------------------------------
// Bytes

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(text: string, length?: number): Uint8Array {
  if (typeof text !== "string" || text.length % 2 !== 0 || !/^[0-9a-f]*$/.test(text)) throw new TypeError("not lowercase hex of whole bytes");
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(text.slice(2 * i, 2 * i + 2), 16);
  if (length !== undefined && out.length !== length) throw new TypeError(`expected ${length} bytes, got ${out.length}`);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

export function u32le(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError("not a uint32");
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return out;
}

export function i64le(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, value, true);
  return out;
}

/** Compact size (§6.2.3 `cs`). */
export function compactSize(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) throw new RangeError("not a compact size");
  if (value < 0xfd) return bytes(value);
  if (value <= 0xffff) return bytes(0xfd, value & 0xff, value >>> 8);
  return concat(bytes(0xfe), u32le(value));
}

/** `out(v, s)` of §6.2.3. */
export function serializeOutput(output: TxOutput): Uint8Array {
  return concat(i64le(output.value), compactSize(output.script.length), output.script);
}

/** `p2mr(r)`: `52 20 r`. */
export function p2mr(root: Uint8Array): Uint8Array {
  if (root.length !== 32) throw new TypeError("a P2MR root is 32 bytes");
  return concat(bytes(0x52, 0x20), root);
}

/** A P2MR output script: 34 bytes, `52 20` and a 32-byte root. */
export function isP2mrScript(script: Uint8Array): boolean {
  return script.length === 34 && script[0] === 0x52 && script[1] === 0x20;
}

/** `leaf(s)`, leaf version `c0`. */
export function leafHash(script: Uint8Array): Uint8Array {
  return p2mrLeafHash(P2MR_LEAF_VERSION_V1, script);
}

/** `branch(a, b)`, the two hashes in bytewise order. */
export function branchHash(a: Uint8Array, b: Uint8Array): Uint8Array {
  return p2mrBranchHash(a, b);
}

/** `num(N)` of §6.2.3: the minimal push of the script number `N`, 1 ≤ N ≤ 65,535. */
export function scriptNum(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw new RangeError("N must be 1 to 65,535");
  if (n <= 16) return bytes(0x50 + n);
  const out: number[] = [];
  for (let x = n; x > 0; x >>>= 8) out.push(x & 0xff);
  if (out[out.length - 1] & 0x80) out.push(0);
  return concat(bytes(out.length), Uint8Array.from(out));
}

// ---------------------------------------------------------------------------------------------------------------
// Transactions

export type TxInput = {
  /** Transaction id as RPC and explorers show it. */
  txid: string;
  vout: number;
  sequence: number;
  witness: Uint8Array[];
  /** Always empty in procedure 2. A parsed transaction keeps what it carried. */
  scriptSig?: Uint8Array;
};
export type TxOutput = { value: bigint; script: Uint8Array };
export type Tx = { version: number; locktime: number; inputs: TxInput[]; outputs: TxOutput[] };
export type Outpoint = { txid: string; vout: number };
export type Coin = Outpoint & TxOutput;

function internalTxid(txid: string): Uint8Array {
  return fromHex(txid, 32).reverse();
}

/** The transaction in network serialization, with its witnesses when any input has one and `witness` is true. */
export function serializeTx(tx: Tx, witness = true): Uint8Array {
  const segwit = witness && tx.inputs.some((input) => input.witness.length > 0);
  const parts: Uint8Array[] = [u32le(tx.version)];
  if (segwit) parts.push(bytes(0, 1));
  parts.push(compactSize(tx.inputs.length));
  for (const input of tx.inputs) {
    const scriptSig = input.scriptSig ?? new Uint8Array(0);
    parts.push(internalTxid(input.txid), u32le(input.vout), compactSize(scriptSig.length), scriptSig, u32le(input.sequence));
  }
  parts.push(compactSize(tx.outputs.length));
  for (const output of tx.outputs) parts.push(serializeOutput(output));
  if (segwit) {
    for (const input of tx.inputs) {
      parts.push(compactSize(input.witness.length));
      for (const item of input.witness) parts.push(compactSize(item.length), item);
    }
  }
  parts.push(u32le(tx.locktime));
  return concat(...parts);
}

export function txHex(tx: Tx): string {
  return toHex(serializeTx(tx));
}

/** The transaction id, as RPC shows it. */
export function txidOf(tx: Tx): string {
  return toHex(sha256(sha256(serializeTx(tx, false))).reverse());
}

/** Size in bytes of the serialized transaction, witnesses included. Every procedure-2 size of §6.2 is this size. */
export function txSize(tx: Tx): number {
  return serializeTx(tx).length;
}

/** Reads a transaction. Throws on anything malformed or on bytes after its end. */
export function parseTx(raw: Uint8Array | string): Tx {
  const data = typeof raw === "string" ? fromHex(raw) : raw;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 0;
  const need = (n: number): void => {
    if (at + n > data.length) throw new RangeError("transaction is truncated");
  };
  const take = (n: number): Uint8Array => {
    need(n);
    const out = data.slice(at, at + n);
    at += n;
    return out;
  };
  const u32 = (): number => {
    need(4);
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const size = (): number => {
    need(1);
    const first = data[at];
    at += 1;
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      need(2);
      const value = view.getUint16(at, true);
      at += 2;
      if (value < 0xfd) throw new RangeError("non-canonical compact size");
      return value;
    }
    if (first === 0xfe) {
      const value = u32();
      if (value <= 0xffff) throw new RangeError("non-canonical compact size");
      return value;
    }
    throw new RangeError("compact size too large");
  };
  const version = u32();
  let segwit = false;
  if (data[at] === 0 && data[at + 1] === 1) {
    segwit = true;
    at += 2;
  }
  const inputCount = size();
  const inputs: TxInput[] = [];
  for (let i = 0; i < inputCount; i += 1) {
    const txid = toHex(take(32).reverse());
    const vout = u32();
    const scriptSig = take(size());
    const sequence = u32();
    inputs.push({ txid, vout, sequence, witness: [], scriptSig });
  }
  const outputCount = size();
  const outputs: TxOutput[] = [];
  for (let i = 0; i < outputCount; i += 1) {
    need(8);
    const value = view.getBigInt64(at, true);
    at += 8;
    outputs.push({ value, script: take(size()) });
  }
  if (segwit) {
    for (const input of inputs) {
      const count = size();
      for (let i = 0; i < count; i += 1) input.witness.push(take(size()));
    }
  }
  const locktime = u32();
  if (at !== data.length) throw new RangeError("bytes after the end of the transaction");
  return { version, locktime, inputs, outputs };
}

/** `CTVH(T, i)` of §6.2.3. Every scriptSig of `T` must be empty. */
export function ctvHash(tx: Tx, index: number): Uint8Array {
  if (tx.inputs.some((input) => (input.scriptSig?.length ?? 0) > 0)) throw new Error("a procedure-2 template hash needs empty scriptSigs");
  return sha256(
    u32le(tx.version),
    u32le(tx.locktime),
    u32le(tx.inputs.length),
    sha256(...tx.inputs.map((input) => u32le(input.sequence))),
    u32le(tx.outputs.length),
    sha256(...tx.outputs.map(serializeOutput)),
    u32le(index),
  );
}

function sdkTx(tx: Tx): P2mrTransaction {
  return {
    version: tx.version,
    locktime: tx.locktime,
    inputs: tx.inputs.map((input) => ({ prevout: { txid: internalTxid(input.txid), vout: input.vout }, sequence: input.sequence })),
    outputs: tx.outputs.map((output) => ({ value: output.value, scriptPubKey: output.script })),
  };
}

/** The P2MR signature message of input `index` through `leaf` (§6.2.9 for `SIGHASH_DEFAULT`). */
export function signatureMessage(tx: Tx, index: number, spent: readonly TxOutput[], leaf: Uint8Array, hashType: number = SIGHASH_DEFAULT): Uint8Array {
  if (spent.length !== tx.inputs.length) throw new Error("one spent output per input");
  const spentOutputs: P2mrSpentOutput[] = spent.map((output) => ({ value: output.value, scriptPubKey: output.script }));
  return p2mrSighash({ tx: sdkTx(tx), inputIndex: index, spentOutputs, leafHash: leafHash(leaf), hashType });
}

/**
 * First in, first out (PINS-3 §3): where the bit at `offset` of input `index` lands. `null` means it is in the fee.
 */
export function fifoLanding(inputs: readonly bigint[], outputs: readonly bigint[], index: number, offset: bigint): { output: number; offset: bigint } | null {
  let position = offset;
  for (let i = 0; i < index; i += 1) position += inputs[i];
  if (offset < 0n || offset >= inputs[index]) throw new RangeError("offset outside the input");
  for (let o = 0; o < outputs.length; o += 1) {
    if (position < outputs[o]) return { output: o, offset: position };
    position -= outputs[o];
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Terms, item script

/** The sale terms of §6.2.2, as the issuer publishes them. */
export type SaleTerms = {
  price_bits: bigint;
  v_U: bigint;
  /** Revenue script, P2MR. */
  R_v: Uint8Array;
  K_hot: Uint8Array;
  K_cold: Uint8Array;
  PAD: bigint;
  q_max: number;
  /** Most items for one buyer over the sale, or null for none. */
  cap: number | null;
  d: number;
  N: number;
  M: number;
  B: number;
  E: number;
};

export type ItemScript = {
  /** `L_sale`: `20 K_hot b3 20 K_cold ba 52 9c`. */
  L_sale: Uint8Array;
  /** `L_sweep`: `20 K_cold b3`. */
  L_sweep: Uint8Array;
  root: Uint8Array;
  /** `S_item`. */
  script: Uint8Array;
  /** `c1 leaf(L_sweep)`. */
  cbSale: Uint8Array;
  /** `c1 leaf(L_sale)`. */
  cbSweep: Uint8Array;
};

/** The item script of §6.2.4. */
export function itemScript(K_hot: Uint8Array, K_cold: Uint8Array): ItemScript {
  if (K_hot.length !== 32 || K_cold.length !== 32) throw new TypeError("K_hot and K_cold are 32 bytes");
  if (sameBytes(K_hot, K_cold)) throw new Error("K_hot and K_cold must be different keys");
  const L_sale = concat(bytes(0x20), K_hot, bytes(0xb3, 0x20), K_cold, bytes(0xba, 0x52, 0x9c));
  const L_sweep = concat(bytes(0x20), K_cold, bytes(0xb3));
  const saleHash = leafHash(L_sale);
  const sweepHash = leafHash(L_sweep);
  const root = branchHash(saleHash, sweepHash);
  return { L_sale, L_sweep, root, script: p2mr(root), cbSale: concat(bytes(0xc1), sweepHash), cbSweep: concat(bytes(0xc1), saleHash) };
}

/** The size of a delivery for `q` items at tier `t`, from the fixed witness lengths (§6.2.7 "Size"). */
export function deliverySize(terms: Pick<SaleTerms, "R_v" | "PAD" | "price_bits" | "v_U">, q: number, tier: Tier): number {
  const p2mrScript = new Uint8Array(34);
  const filler = (n: number): Uint8Array => new Uint8Array(n);
  const outputs: TxOutput[] = [{ value: terms.PAD, script: p2mrScript }];
  for (let i = 0; i < q; i += 1) outputs.push({ value: terms.price_bits, script: terms.R_v });
  for (let i = 0; i < q; i += 1) outputs.push({ value: terms.v_U, script: p2mrScript });
  if (tier !== 4) outputs.push({ value: 1n, script: p2mrScript });
  const inputs: TxInput[] = [];
  const zero = "00".repeat(32);
  inputs.push({ txid: zero, vout: 0, sequence: SEQUENCE, witness: [filler(SIGNATURE_BYTES), filler(69), filler(97)] });
  for (let i = 0; i < q; i += 1) inputs.push({ txid: zero, vout: 0, sequence: SEQUENCE, witness: [filler(SIGNATURE_BYTES + 1), filler(SIGNATURE_BYTES), filler(70), filler(33)] });
  inputs.push({ txid: zero, vout: 0, sequence: SEQUENCE, witness: [filler(SIGNATURE_BYTES), filler(69), filler(97)] });
  return txSize({ version: 2, locktime: 0, inputs, outputs });
}

/** Sizes of the two forms of a refund (§6.2.8): now `[s_r, L3, cb]` and later `[L4, cb]`. */
export function refundSizes(N: number): { now: number; later: number } {
  const zero = "00".repeat(32);
  const output = { value: 1n, script: new Uint8Array(34) };
  const now = txSize({ version: 2, locktime: 0, inputs: [{ txid: zero, vout: 0, sequence: SEQUENCE, witness: [new Uint8Array(32), new Uint8Array(69), new Uint8Array(97)] }], outputs: [output] });
  const later = txSize({ version: 2, locktime: 0, inputs: [{ txid: zero, vout: 0, sequence: N, witness: [new Uint8Array(36 + scriptNum(N).length), new Uint8Array(33)] }], outputs: [output] });
  return { now, later };
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** The smallest `F_1` for a delivery of `q` items (§6.2.7). */
export function minimumF1(terms: Pick<SaleTerms, "R_v" | "PAD" | "price_bits" | "v_U">, q: number): bigint {
  const relay = ceilDiv(BigInt(deliverySize(terms, q, 1)) * RELAY_FEE_PER_KB, 1000n);
  return relay > MIN_F1 ? relay : MIN_F1;
}

/** `F_1` from a fee estimate in bits per 1,000 bytes, never under the minimum (§6.2.7, RECOMMENDED). */
export function feeF1(terms: Pick<SaleTerms, "R_v" | "PAD" | "price_bits" | "v_U">, q: number, estimatePerKb: bigint | null): bigint {
  const minimum = minimumF1(terms, q);
  if (estimatePerKb === null) return minimum;
  const estimated = ceilDiv(BigInt(deliverySize(terms, q, 1)) * estimatePerKb, 1000n);
  return estimated > minimum ? estimated : minimum;
}

/** The smallest refund fee for one output (§6.2.7 "Refund fees"): the tier-4 feerate over the larger refund form. */
export function minimumRefundFee(terms: Pick<SaleTerms, "R_v" | "PAD" | "price_bits" | "v_U" | "N">, q: number, F_1: bigint): bigint {
  const sizes = refundSizes(terms.N);
  const larger = BigInt(Math.max(sizes.now, sizes.later));
  return ceilDiv(4n * F_1 * larger, BigInt(deliverySize(terms, q, 4)));
}

/** The largest `q` whose delivery stays within `MAX_TX_BYTES`. */
export function largestQ(terms: Pick<SaleTerms, "R_v" | "PAD" | "price_bits" | "v_U">): number {
  let q = 1;
  while (deliverySize(terms, q + 1, 1) <= MAX_TX_BYTES) q += 1;
  return q;
}

/** The rules of §6.2.2 on the terms. An empty list means the terms can be published. */
export function checkTerms(terms: SaleTerms): Problem[] {
  const problems: Problem[] = [];
  const problem = (code: string, message: string): void => {
    problems.push({ code, message });
  };
  const int = (value: number, min: number, max: number): boolean => Number.isInteger(value) && value >= min && value <= max;
  if (terms.price_bits <= 0n) problem("price", "price_bits must be positive");
  if (terms.v_U < DUST_BITS) problem("v_U", `v_U must be at least ${DUST_BITS} bits`);
  if (!isP2mrScript(terms.R_v)) problem("R_v", "R_v must be a P2MR script");
  if (terms.K_hot.length !== 32 || terms.K_cold.length !== 32) problem("keys", "K_hot and K_cold must be 32 bytes");
  else if (sameBytes(terms.K_hot, terms.K_cold)) problem("keys", "K_hot and K_cold must be different keys");
  if (terms.PAD < DUST_BITS) problem("PAD", `PAD must be at least ${DUST_BITS} bits`);
  if (!int(terms.q_max, 1, 10_000)) problem("q_max", "q_max must be an integer of at least 1");
  else if (terms.R_v.length === 34 && terms.q_max > largestQ(terms)) problem("q_max", `a delivery of q_max items would pass ${MAX_TX_BYTES} bytes (largest q is ${largestQ(terms)})`);
  if (terms.cap !== null && !int(terms.cap, 1, 1_000_000)) problem("cap", "cap must be an integer of at least 1, or null");
  if (!int(terms.d, 1, 65_535)) problem("d", "d must be at least 1");
  if (!int(terms.N, 1, 65_535)) problem("N", "N must be 1 to 65,535");
  if (!int(terms.M, 1, 65_535)) problem("M", "M must be at least 1");
  if (!int(terms.B, 1, 65_535)) problem("B", "B must be at least 1");
  if (!int(terms.E, 1, 65_535)) problem("E", "E must be at least 1");
  if (problems.length === 0 && !(terms.d + 2 * terms.B + terms.M < terms.N)) problem("deadline", "the terms must satisfy d + 2·B + M < N");
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------
// Templates

/** The public template of §6.2.5. */
export type Template = {
  template_id: Uint8Array;
  q: number;
  R_r: Uint8Array;
  R_b: Uint8Array;
  h_issue: number;
  F_1: bigint;
  f_P: bigint;
  f_F: bigint;
  H_r: Uint8Array;
};

/** A five-leaf tree of §6.2.8. */
export type Tree5 = { leaves: Uint8Array[]; controlBlocks: Uint8Array[]; root: Uint8Array; script: Uint8Array };

export function tree5(leaves: Uint8Array[]): Tree5 {
  if (leaves.length !== 5) throw new Error("a commitment output has five leaves");
  const h = leaves.map(leafHash);
  const n01 = branchHash(h[0], h[1]);
  const n23 = branchHash(h[2], h[3]);
  const n03 = branchHash(n01, n23);
  const root = branchHash(n03, h[4]);
  const c1 = bytes(0xc1);
  const controlBlocks = [concat(c1, h[1], n23, h[4]), concat(c1, h[0], n23, h[4]), concat(c1, h[3], n01, h[4]), concat(c1, h[2], n01, h[4]), concat(c1, n03)];
  return { leaves, controlBlocks, root, script: p2mr(root) };
}

/** Everything a template and the terms fix (§6.2.5 to §6.2.8), except the choice of items. */
export type Built = {
  terms: SaleTerms;
  template: Template;
  item: ItemScript;
  /** `q·price_bits + PAD`. */
  V_p: bigint;
  /** `4·F_1`. */
  V_f: bigint;
  /** The deliveries, with placeholder inputs: only their outputs, sequences and input count matter to a template hash. */
  D: Record<Tier, Tx>;
  P_now: Tx;
  P_later: Tx;
  F_now: Tx;
  F_later: Tx;
  Cp: Tree5;
  Cf: Tree5;
  /** The two outputs every commitment of this template carries at indexes 0 and 1 (§6.2.6). */
  commitmentOutputs: [TxOutput, TxOutput];
  sizes: { S_1: number; S_2: number; S_4: number; refundNow: number; refundLater: number };
};

const PLACEHOLDER = "00".repeat(32);

function deliveryShape(terms: SaleTerms, template: Template, tier: Tier): Tx {
  const outputs: TxOutput[] = [{ value: terms.PAD, script: template.R_b }];
  for (let i = 0; i < template.q; i += 1) outputs.push({ value: terms.price_bits, script: terms.R_v });
  for (let i = 0; i < template.q; i += 1) outputs.push({ value: terms.v_U, script: template.R_r });
  if (tier !== 4) outputs.push({ value: BigInt(4 - tier) * template.F_1, script: template.R_b });
  const inputs = Array.from({ length: template.q + 2 }, () => ({ txid: PLACEHOLDER, vout: 0, sequence: SEQUENCE, witness: [] as Uint8Array[] }));
  return { version: 2, locktime: 0, inputs, outputs };
}

function refundShape(value: bigint, script: Uint8Array, sequence: number): Tx {
  return { version: 2, locktime: 0, inputs: [{ txid: PLACEHOLDER, vout: 0, sequence, witness: [] }], outputs: [{ value, script }] };
}

/**
 * The rules of §6.2.5 and §6.2.7 on one template under the terms: `q`, the scripts, `F_1` and the refund fees.
 * An empty list means the template may be issued, and that buyer software may accept it.
 */
export function checkTemplate(terms: SaleTerms, template: Template): Problem[] {
  const problems: Problem[] = [];
  const problem = (code: string, message: string): void => {
    problems.push({ code, message });
  };
  if (template.template_id.length !== 32) problem("template_id", "template_id must be 32 bytes");
  if (!Number.isInteger(template.q) || template.q < 1 || template.q > terms.q_max) {
    problem("q", `q must be 1 to q_max (${terms.q_max})`);
    return problems;
  }
  if (!isP2mrScript(template.R_r)) problem("R_r", "the receive script must be P2MR");
  if (!isP2mrScript(template.R_b)) problem("R_b", "the return script must be P2MR");
  if (template.H_r.length !== 32) problem("H_r", "H_r must be 32 bytes");
  if (!Number.isInteger(template.h_issue) || template.h_issue < 0) problem("h_issue", "h_issue must be a block height");
  const item = terms.K_hot.length === 32 && terms.K_cold.length === 32 && !sameBytes(terms.K_hot, terms.K_cold) ? itemScript(terms.K_hot, terms.K_cold) : null;
  if (item && (sameBytes(template.R_r, item.script) || sameBytes(template.R_b, item.script))) problem("item-script", "R_r and R_b must not be the item script");
  if (sameBytes(template.R_r, terms.R_v)) problem("R_r", "the receive script must not be the revenue script");
  if (deliverySize(terms, template.q, 1) > MAX_TX_BYTES) problem("size", `the delivery of ${template.q} items passes ${MAX_TX_BYTES} bytes`);
  const minF1 = minimumF1(terms, template.q);
  if (template.F_1 < minF1) problem("F_1", `F_1 is ${template.F_1}, the minimum for q = ${template.q} is ${minF1}`);
  const minRefund = minimumRefundFee(terms, template.q, template.F_1);
  if (template.f_P < minRefund) problem("f_P", `f_P is ${template.f_P}, the minimum is ${minRefund}`);
  if (template.f_F < minRefund) problem("f_F", `f_F is ${template.f_F}, the minimum is ${minRefund}`);
  const V_p = BigInt(template.q) * terms.price_bits + terms.PAD;
  if (V_p - template.f_P < DUST_BITS) problem("refund-output", "the payment refund output would be under the dust threshold");
  if (4n * template.F_1 - template.f_F < DUST_BITS) problem("refund-output", "the fee-reserve refund output would be under the dust threshold");
  return problems;
}

/** Rebuilds every leaf, root, output script and transaction of §6.2.6 to §6.2.8 from the terms and the template. */
export function buildCommitted(terms: SaleTerms, template: Template): Built {
  const problems = [...checkTerms(terms), ...checkTemplate(terms, template)];
  if (problems.length > 0) throw new CommittedError(problems);
  const q = template.q;
  const item = itemScript(terms.K_hot, terms.K_cold);
  const V_p = BigInt(q) * terms.price_bits + terms.PAD;
  const V_f = 4n * template.F_1;
  const D = { 1: deliveryShape(terms, template, 1), 2: deliveryShape(terms, template, 2), 4: deliveryShape(terms, template, 4) } as Record<Tier, Tx>;
  const P_now = refundShape(V_p - template.f_P, template.R_b, SEQUENCE);
  const P_later = refundShape(V_p - template.f_P, template.R_b, terms.N);
  const F_now = refundShape(V_f - template.f_F, template.R_b, SEQUENCE);
  const F_later = refundShape(V_f - template.f_F, template.R_b, terms.N);
  const hot = concat(bytes(0xbb, 0x75, 0x20), terms.K_hot, bytes(0xb3));
  const deliveryLeaf = (tier: Tier, index: number): Uint8Array => concat(bytes(0x20), ctvHash(D[tier], index), hot);
  const refundNowLeaf = (tx: Tx): Uint8Array => concat(bytes(0xa8, 0x20), template.H_r, bytes(0x88, 0x20), ctvHash(tx, 0), bytes(0xbb));
  const refundLaterLeaf = (tx: Tx): Uint8Array => concat(scriptNum(terms.N), bytes(0xb2, 0x75, 0x20), ctvHash(tx, 0), bytes(0xbb));
  const Cp = tree5([...TIERS.map((tier) => deliveryLeaf(tier, 0)), refundNowLeaf(P_now), refundLaterLeaf(P_later)]);
  const Cf = tree5([...TIERS.map((tier) => deliveryLeaf(tier, q + 1)), refundNowLeaf(F_now), refundLaterLeaf(F_later)]);
  const sizes = refundSizes(terms.N);
  return {
    terms,
    template,
    item,
    V_p,
    V_f,
    D,
    P_now,
    P_later,
    F_now,
    F_later,
    Cp,
    Cf,
    commitmentOutputs: [
      { value: V_p, script: Cp.script },
      { value: V_f, script: Cf.script },
    ],
    sizes: { S_1: deliverySize(terms, q, 1), S_2: deliverySize(terms, q, 2), S_4: deliverySize(terms, q, 4), refundNow: sizes.now, refundLater: sizes.later },
  };
}

export class CommittedError extends Error {
  readonly problems: Problem[];
  constructor(problems: Problem[]) {
    super(problems.map((entry) => entry.message).join("; "));
    this.name = "CommittedError";
    this.problems = problems;
  }
}

/** True when outputs 0 and 1 of `tx` are exactly the commitment outputs of the template, value and script (§6.2.6). */
export function isCommitmentOf(built: Built, tx: Tx): boolean {
  if (tx.outputs.length < 2) return false;
  return built.commitmentOutputs.every((output, index) => tx.outputs[index].value === output.value && sameBytes(tx.outputs[index].script, output.script));
}

/** The rules of §6.2.6 on a commitment transaction. */
export function checkCommitment(built: Built, tx: Tx): Problem[] {
  const problems: Problem[] = [];
  if (tx.version !== 1 && tx.version !== 2) problems.push({ code: "version", message: "a commitment has version 1 or 2" });
  if (!isCommitmentOf(built, tx)) problems.push({ code: "outputs", message: "outputs 0 and 1 are not the commitment outputs of the template" });
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------
// Delivery

const tierIndex = (tier: Tier): number => TIERS.indexOf(tier);

/** The unsigned delivery `D_t` of a commitment, for the items in this order (§6.2.7). */
export function deliveryTx(built: Built, commitmentTxid: string, items: readonly Outpoint[], tier: Tier): Tx {
  if (items.length !== built.template.q) throw new Error(`a delivery of this template takes ${built.template.q} items`);
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.txid}:${item.vout}`;
    if (seen.has(key)) throw new Error("an item appears twice in the delivery");
    seen.add(key);
  }
  const shape = built.D[tier];
  return {
    version: 2,
    locktime: 0,
    inputs: [
      { txid: commitmentTxid, vout: 0, sequence: SEQUENCE, witness: [] },
      ...items.map((item) => ({ txid: item.txid, vout: item.vout, sequence: SEQUENCE, witness: [] as Uint8Array[] })),
      { txid: commitmentTxid, vout: 1, sequence: SEQUENCE, witness: [] },
    ],
    outputs: shape.outputs.map((output) => ({ value: output.value, script: output.script })),
  };
}

/** The outputs a delivery spends: `C_p`, the items in `S_item` at `v_U` each, `C_f`. */
export function deliverySpent(built: Built): TxOutput[] {
  const items = Array.from({ length: built.template.q }, () => ({ value: built.terms.v_U, script: built.item.script }));
  return [built.commitmentOutputs[0], ...items, built.commitmentOutputs[1]];
}

/**
 * Where the inscribed bit of each item lands in a delivery (PINS-3 FIFO), and a check that it is offset 0 of
 * output `q+i` (§6.2.7 "FIFO").
 */
export function checkDeliveryFifo(built: Built, tier: Tier): Problem[] {
  const tx = built.D[tier];
  const inputs = deliverySpent(built).map((output) => output.value);
  const outputs = tx.outputs.map((output) => output.value);
  const problems: Problem[] = [];
  for (let i = 1; i <= built.template.q; i += 1) {
    const landing = fifoLanding(inputs, outputs, i, 0n);
    if (!landing || landing.output !== built.template.q + i || landing.offset !== 0n) problems.push({ code: "fifo", message: `item ${i} does not land at offset 0 of output ${built.template.q + i}` });
  }
  return problems;
}

/** The messages the hot key signs for one delivery: input 0 (`σ`), each item, and input `q+1` (`σ_f`) (§6.2.9). */
export function hotMessages(built: Built, tx: Tx, tier: Tier): Uint8Array[] {
  const q = built.template.q;
  const spent = deliverySpent(built);
  const li = tierIndex(tier);
  const messages: Uint8Array[] = [signatureMessage(tx, 0, spent, built.Cp.leaves[li])];
  for (let i = 1; i <= q; i += 1) messages.push(signatureMessage(tx, i, spent, built.item.L_sale));
  messages.push(signatureMessage(tx, q + 1, spent, built.Cf.leaves[li]));
  return messages;
}

/**
 * The message the cold key signs for one item, once and offline, with `0x83` (§6.2.4 item 7). It commits to the
 * outpoint of the item, `v_U`, `S_item`, `L_sale`, version 2, locktime 0, sequence `0xfffffffe` and
 * `out(price_bits, R_v)` at the item's input index, and to nothing else, so it is the same at every tier and index.
 */
export function coldMessage(terms: SaleTerms, item: Outpoint): Uint8Array {
  const script = itemScript(terms.K_hot, terms.K_cold);
  const tx: Tx = {
    version: 2,
    locktime: 0,
    inputs: [
      { txid: PLACEHOLDER, vout: 0, sequence: SEQUENCE, witness: [] },
      { txid: item.txid, vout: item.vout, sequence: SEQUENCE, witness: [] },
    ],
    outputs: [
      { value: 0n, script: new Uint8Array(34) },
      { value: terms.price_bits, script: terms.R_v },
    ],
  };
  const spent = [
    { value: 0n, script: new Uint8Array(34) },
    { value: terms.v_U, script: script.script },
  ];
  return signatureMessage(tx, 1, spent, script.L_sale, COLD_SIGHASH);
}

export type DeliverySignatures = {
  /** Hot signatures in input order: `σ`, one per item, `σ_f`. Each 3,680 bytes. */
  hot: Uint8Array[];
  /** The stored cold signatures of the items, in item order. Each 3,681 bytes, ending in `0x83`. */
  cold: Uint8Array[];
};

/** The delivery with its witnesses (§6.2.7 "Witnesses"). */
export function assembleDelivery(built: Built, tx: Tx, tier: Tier, signatures: DeliverySignatures): Tx {
  const q = built.template.q;
  if (signatures.hot.length !== q + 2) throw new Error(`a delivery takes ${q + 2} hot signatures`);
  if (signatures.cold.length !== q) throw new Error(`a delivery takes ${q} cold signatures`);
  for (const signature of signatures.hot) if (signature.length !== SIGNATURE_BYTES) throw new Error("a hot signature is 3,680 bytes with no type byte");
  for (const signature of signatures.cold) {
    if (signature.length !== SIGNATURE_BYTES + 1 || signature[SIGNATURE_BYTES] !== COLD_SIGHASH) throw new Error("a cold signature is 3,681 bytes ending in 0x83");
  }
  const li = tierIndex(tier);
  const out: Tx = { ...tx, inputs: tx.inputs.map((input) => ({ ...input, witness: [] })), outputs: tx.outputs };
  out.inputs[0].witness = [signatures.hot[0], built.Cp.leaves[li], built.Cp.controlBlocks[li]];
  for (let i = 1; i <= q; i += 1) out.inputs[i].witness = [signatures.cold[i - 1], signatures.hot[i], built.item.L_sale, built.item.cbSale];
  out.inputs[q + 1].witness = [signatures.hot[q + 1], built.Cf.leaves[li], built.Cf.controlBlocks[li]];
  return out;
}

/** Which tier a transaction is, when it has the outputs of one of the deliveries of the template. */
export function deliveryTierOf(built: Built, tx: Tx): Tier | null {
  for (const tier of TIERS) {
    const shape = built.D[tier];
    if (shape.outputs.length !== tx.outputs.length) continue;
    if (shape.outputs.every((output, i) => output.value === tx.outputs[i].value && sameBytes(output.script, tx.outputs[i].script))) return tier;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Refunds

export type RefundKind = "P_now" | "P_later" | "F_now" | "F_later";

/** One of the four refunds of a commitment (§6.2.8). A refund now needs `s_r`, which must hash to `H_r`. */
export function refundTx(built: Built, commitmentTxid: string, kind: RefundKind, s_r?: Uint8Array): Tx {
  const payment = kind.startsWith("P");
  const now = kind.endsWith("now");
  const shape = payment ? (now ? built.P_now : built.P_later) : now ? built.F_now : built.F_later;
  const tree = payment ? built.Cp : built.Cf;
  let witness: Uint8Array[];
  if (now) {
    if (!s_r || s_r.length !== 32 || !sameBytes(sha256(s_r), built.template.H_r)) throw new Error("a refund now needs the s_r of this template");
    witness = [s_r, tree.leaves[3], tree.controlBlocks[3]];
  } else {
    witness = [tree.leaves[4], tree.controlBlocks[4]];
  }
  return {
    version: 2,
    locktime: 0,
    inputs: [{ txid: commitmentTxid, vout: payment ? 0 : 1, sequence: shape.inputs[0].sequence, witness }],
    outputs: shape.outputs.map((output) => ({ value: output.value, script: output.script })),
  };
}

/** Which refund a transaction is, when it has the outputs and sequence of one (§6.2.8). */
export function refundKindOf(built: Built, tx: Tx): RefundKind | null {
  if (tx.inputs.length !== 1 || tx.outputs.length !== 1) return null;
  const kinds: [RefundKind, Tx][] = [
    ["P_now", built.P_now],
    ["P_later", built.P_later],
    ["F_now", built.F_now],
    ["F_later", built.F_later],
  ];
  for (const [kind, shape] of kinds) {
    if (tx.inputs[0].sequence === shape.inputs[0].sequence && tx.outputs[0].value === shape.outputs[0].value && sameBytes(tx.outputs[0].script, shape.outputs[0].script)) return kind;
  }
  return null;
}

/** `s_r` as §6.2.5 recommends: HMAC-SHA256(server_secret, "pins-6/refund" || template_id). */
export function refundSecret(serverSecret: Uint8Array, templateId: Uint8Array): Uint8Array {
  if (serverSecret.length !== 32) throw new Error("server_secret is 32 bytes");
  if (templateId.length !== 32) throw new Error("template_id is 32 bytes");
  return hmacSha256(serverSecret, new TextEncoder().encode("pins-6/refund"), templateId);
}

// ---------------------------------------------------------------------------------------------------------------
// Migration and sweep (§6.2.4)

/**
 * What an issuer's indexer and node say about one output. `offsets` lists the offsets of the inscribed bits it holds
 * (empty: none). `undefined` for a field means unknown, which every check here treats as a failure.
 */
export type OutputFacts = {
  unspent: boolean | undefined;
  value: bigint | undefined;
  script: Uint8Array | undefined;
  offsets: readonly bigint[] | undefined;
  /** Confirmations of the output, 0 for one only in the mempool. */
  confirmations: number | undefined;
};

export type ItemTransfer = {
  /** The items, in ascending item number (§6.2.4 item 2). Item `i` is input `i` and output `i`. */
  items: readonly Coin[];
  /** The one funding input, after the items. It must hold no inscribed bit. */
  funding: Coin;
  /** The script of every item output: `S_item` for the migration, the unsold script for the sweep. */
  itemOutputScript: Uint8Array;
  /** The change script of the funding wallet, the last output. */
  changeScript: Uint8Array;
  fee: bigint;
  v_U: bigint;
};

/** The unsigned migration or sweep: item `i` at input `i` to `out(v_U, itemOutputScript)` at output `i`, then the change. */
export function transferTx(transfer: ItemTransfer): Tx {
  const change = transfer.funding.value - transfer.fee;
  return {
    version: 2,
    locktime: 0,
    inputs: [...transfer.items, transfer.funding].map((coin) => ({ txid: coin.txid, vout: coin.vout, sequence: SEQUENCE, witness: [] as Uint8Array[] })),
    outputs: [...transfer.items.map(() => ({ value: transfer.v_U, script: transfer.itemOutputScript })), { value: change, script: transfer.changeScript }],
  };
}

/**
 * The preflight of a migration or a sweep (§6.2.4 items 3 and 4), with facts from the issuer's own node and indexer.
 * Each item is unspent, holds exactly `v_U` at the expected script and carries one inscribed bit, at offset 0; the
 * funding input is confirmed, at a known script, and holds no inscribed bit; the item output script is P2MR and is not
 * the script the items are at now; the change is above dust; FIFO takes each item to offset 0 of its own output
 * and puts no inscribed bit in the fee or in the change; the transaction, witnesses included, fits in
 * `MAX_TX_BYTES`. Any unknown fact is a problem.
 */
export function checkTransfer(
  transfer: ItemTransfer,
  expected: { itemScript: Uint8Array; itemWitnessBytes: number[]; fundingWitnessBytes: number[] },
  facts: (outpoint: Outpoint) => OutputFacts | undefined,
): Problem[] {
  const problems: Problem[] = [];
  const problem = (code: string, message: string): void => {
    problems.push({ code, message });
  };
  if (transfer.items.length === 0) problem("items", "no item to move");
  if (!isP2mrScript(transfer.itemOutputScript)) problem("item-output-script", "the item output script must be P2MR");
  else if (sameBytes(transfer.itemOutputScript, expected.itemScript)) problem("item-output-script", "the item output script is the script the items are at now");
  const seen = new Set<string>();
  for (const [index, item] of transfer.items.entries()) {
    const key = `${item.txid}:${item.vout}`;
    if (seen.has(key)) problem("duplicate", `item input ${index} appears twice`);
    seen.add(key);
    const fact = facts(item);
    if (!fact) {
      problem("unknown", `item input ${index} (${key}) is unknown to the node or the indexer`);
      continue;
    }
    if (fact.unspent !== true) problem("spent", `item input ${index} (${key}) is not an unspent output`);
    if (fact.value === undefined || fact.value !== transfer.v_U || item.value !== transfer.v_U) problem("value", `item input ${index} (${key}) does not hold exactly v_U bits`);
    if (!fact.script || !sameBytes(fact.script, expected.itemScript) || !sameBytes(item.script, expected.itemScript)) problem("script", `item input ${index} (${key}) is not at the expected script`);
    if (!fact.offsets) problem("indexer", `the indexer does not know item input ${index} (${key})`);
    else if (fact.offsets.length !== 1 || fact.offsets[0] !== 0n) problem("item-offset", `item input ${index} (${key}) does not carry exactly one inscribed bit at offset 0`);
  }
  const fundingKey = `${transfer.funding.txid}:${transfer.funding.vout}`;
  if (seen.has(fundingKey)) problem("duplicate", "the funding input is also an item input");
  const funding = facts(transfer.funding);
  if (!funding) problem("unknown", `the funding input (${fundingKey}) is unknown to the node or the indexer`);
  else {
    if (funding.unspent !== true) problem("spent", "the funding input is not an unspent output");
    if (funding.value === undefined || funding.value !== transfer.funding.value) problem("value", "the funding input value is not the value on chain");
    if (!funding.offsets) problem("indexer", "the indexer does not know the funding input");
    else if (funding.offsets.length > 0) problem("funding-inscribed", "the funding input carries an inscribed bit: it would reach the fee or the change");
    if (!funding.script) problem("unknown", "the script of the funding input is unknown");
    else if (sameBytes(funding.script, expected.itemScript)) problem("funding-script", "the funding input is at the item script");
    else if (!sameBytes(funding.script, transfer.funding.script)) problem("funding-script", "the funding input script is not the script on chain");
    if (funding.confirmations === undefined) problem("unknown", "the confirmations of the funding input are unknown");
    else if (funding.confirmations < 1) problem("funding-unconfirmed", "the funding input is not confirmed (§6.2.4 item 4)");
  }
  if (sameBytes(transfer.changeScript, expected.itemScript) || sameBytes(transfer.changeScript, transfer.itemOutputScript)) problem("change-script", "the change must not go to the item script or the item output script");
  if (transfer.fee <= 0n) problem("fee", "the fee must be positive");
  const change = transfer.funding.value - transfer.fee;
  if (change < DUST_BITS) problem("change", `the change would be ${change} bits, under ${DUST_BITS}`);
  if (problems.length > 0) return problems;
  const tx = transferTx(transfer);
  const inputs = [...transfer.items.map((item) => item.value), transfer.funding.value];
  const outputs = tx.outputs.map((output) => output.value);
  for (let i = 0; i < transfer.items.length; i += 1) {
    const landing = fifoLanding(inputs, outputs, i, 0n);
    if (!landing || landing.output !== i || landing.offset !== 0n) problem("fifo", `item ${i} would not land at offset 0 of output ${i}`);
  }
  const sized: Tx = {
    ...tx,
    inputs: tx.inputs.map((input, index) => ({ ...input, witness: (index < transfer.items.length ? expected.itemWitnessBytes : expected.fundingWitnessBytes).map((n) => new Uint8Array(n)) })),
  };
  const size = txSize(sized);
  if (size > MAX_TX_BYTES) problem("size", `the transaction would be ${size} bytes, over ${MAX_TX_BYTES}`);
  return problems;
}

/** Witness lengths of an input signed by a single-key P2MR account (`[signature, 20 key b3, c1]`). */
export const SINGLE_KEY_WITNESS = [SIGNATURE_BYTES, 34, 1];
/** Witness lengths of an item input spent through `L_sweep`. */
export const SWEEP_WITNESS = [SIGNATURE_BYTES, 34, 33];

/** The `SIGHASH_DEFAULT` messages of the item inputs of a migration, signed by `K_sale` (§6.2.4 item 1). */
export function migrationMessages(tx: Tx, spent: readonly TxOutput[], saleKey: Uint8Array, items: number): Uint8Array[] {
  const leaf = singleKeyLeafScript(saleKey);
  return Array.from({ length: items }, (_, i) => signatureMessage(tx, i, spent, leaf));
}

/** The `SIGHASH_DEFAULT` messages of the item inputs of a sweep, signed by `K_cold` through `L_sweep` (§6.2.4 item 8). */
export function sweepMessages(tx: Tx, spent: readonly TxOutput[], item: ItemScript, items: number): Uint8Array[] {
  return Array.from({ length: items }, (_, i) => signatureMessage(tx, i, spent, item.L_sweep));
}

/** The witness of a sweep item input. */
export function sweepWitness(item: ItemScript, signature: Uint8Array): Uint8Array[] {
  if (signature.length !== SIGNATURE_BYTES) throw new Error("a sweep signature is SIGHASH_DEFAULT, 3,680 bytes with no type byte");
  return [signature, item.L_sweep, item.cbSweep];
}

/** The witness of an input of a single-key P2MR account, `SIGHASH_DEFAULT`. */
export function singleKeyWitness(key: Uint8Array, signature: Uint8Array): Uint8Array[] {
  if (signature.length !== SIGNATURE_BYTES) throw new Error("a SIGHASH_DEFAULT signature is 3,680 bytes with no type byte");
  return [signature, singleKeyLeafScript(key), bytes(0xc1)];
}
