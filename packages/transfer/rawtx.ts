// SPDX-License-Identifier: Apache-2.0

/**
 * Raw transactions: parse, serialize and identify. Browser-safe. Every fact the trace uses is read from bytes whose
 * txid this module computed, so an explorer can only lie by serving bytes that do not hash to the asked txid.
 */
import { bytesToHex } from "@qbit-oss/protocol";
import { sha256 } from "./tx.ts";

export type RawInput = { txid: string; vout: number; script: Uint8Array; sequence: number; witness: Uint8Array[] };
export type RawOutput = { value: bigint; script: Uint8Array };
export type RawTx = { version: number; inputs: RawInput[]; outputs: RawOutput[]; locktime: number; txid: string };

function reader(bytes: Uint8Array) {
  let at = 0;
  const take = (n: number): Uint8Array => {
    if (n < 0 || at + n > bytes.length) throw new Error("the transaction is truncated");
    const out = bytes.slice(at, at + n);
    at += n;
    return out;
  };
  const u32 = (): number => {
    const b = take(4);
    return (b[0] | (b[1] << 8) | (b[2] << 16)) + b[3] * 0x1000000;
  };
  const u64 = (): bigint => {
    const b = take(8);
    let n = 0n;
    for (let i = 7; i >= 0; i -= 1) n = (n << 8n) | BigInt(b[i]);
    return n;
  };
  const compact = (): number => {
    const first = take(1)[0];
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      const b = take(2);
      const n = b[0] | (b[1] << 8);
      if (n < 0xfd) throw new Error("non-canonical length");
      return n;
    }
    if (first === 0xfe) {
      const b = take(4);
      const n = (b[0] | (b[1] << 8) | (b[2] << 16)) + b[3] * 0x1000000;
      if (n < 0x10000) throw new Error("non-canonical length");
      return n;
    }
    throw new Error("length too large");
  };
  return { take, u32, u64, compact, peek: (i = 0) => bytes[at + i], done: () => at === bytes.length };
}

function compactBytes(n: number): number[] {
  if (n < 0xfd) return [n];
  if (n <= 0xffff) return [0xfd, n & 0xff, n >> 8];
  return [0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

function le32(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

function le64(n: bigint): number[] {
  const out: number[] = [];
  for (let i = 0; i < 8; i += 1) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
  return out;
}

const reversedHex = (bytes: Uint8Array) => bytesToHex(Uint8Array.from(bytes).reverse());
const fromHexReversed = (hex: string) => Uint8Array.from((hex.match(/../g) ?? []).map((x) => parseInt(x, 16))).reverse();

/** The serialization without witnesses (the txid preimage) or with them. */
export function serializeTx(tx: Omit<RawTx, "txid">, withWitness = true): Uint8Array {
  const segwit = withWitness && tx.inputs.some((i) => i.witness.length > 0);
  const out: number[] = [...le32(tx.version)];
  if (segwit) out.push(0x00, 0x01);
  out.push(...compactBytes(tx.inputs.length));
  for (const input of tx.inputs) {
    out.push(...fromHexReversed(input.txid), ...le32(input.vout), ...compactBytes(input.script.length), ...input.script, ...le32(input.sequence));
  }
  out.push(...compactBytes(tx.outputs.length));
  for (const output of tx.outputs) out.push(...le64(output.value), ...compactBytes(output.script.length), ...output.script);
  if (segwit) for (const input of tx.inputs) {
    out.push(...compactBytes(input.witness.length));
    for (const item of input.witness) out.push(...compactBytes(item.length), ...item);
  }
  out.push(...le32(tx.locktime));
  return Uint8Array.from(out);
}

export function txidOfRaw(tx: Omit<RawTx, "txid">): string {
  return reversedHex(sha256(sha256(serializeTx(tx, false))));
}

/** Parses one whole raw transaction. Trailing bytes are refused. */
export function parseRawTx(bytes: Uint8Array): RawTx {
  const r = reader(bytes);
  const version = r.u32();
  let segwit = false;
  if (r.peek() === 0x00) {
    if (r.peek(1) !== 0x01) throw new Error("bad segwit flag");
    r.take(2);
    segwit = true;
  }
  const inputs: RawInput[] = [];
  for (let n = r.compact(), i = 0; i < n; i += 1) {
    const txid = reversedHex(r.take(32));
    const vout = r.u32();
    const script = r.take(r.compact());
    inputs.push({ txid, vout, script, sequence: r.u32(), witness: [] });
  }
  const outputs: RawOutput[] = [];
  for (let n = r.compact(), i = 0; i < n; i += 1) {
    const value = r.u64();
    outputs.push({ value, script: r.take(r.compact()) });
  }
  if (segwit) for (const input of inputs) for (let n = r.compact(), i = 0; i < n; i += 1) input.witness.push(r.take(r.compact()));
  const locktime = r.u32();
  if (!r.done()) throw new Error("trailing bytes after the transaction");
  const tx = { version, inputs, outputs, locktime };
  return { ...tx, txid: txidOfRaw(tx) };
}

/** Parses raw hex and checks that it is the transaction `txid` names. */
export function rawTxFor(txid: string, hex: string): RawTx {
  if (!/^([0-9a-f]{2})+$/.test(hex)) throw new Error(`the bytes served for ${txid} are not hex`);
  const tx = parseRawTx(Uint8Array.from((hex.match(/../g) ?? []).map((x) => parseInt(x, 16))));
  if (tx.txid !== txid) throw new Error(`the bytes served for ${txid} hash to ${tx.txid}`);
  return tx;
}
