// SPDX-License-Identifier: Apache-2.0

/** Canonical unsigned transaction bytes, txids and the verify code. Pure and browser-safe. */
import { bytesToHex, hexToBytes, type P2mrTransaction } from "@qbit-oss/protocol";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2";

/** SHA-256 of the concatenation of `parts`. */
export function sha256(...parts: Uint8Array[]): Uint8Array {
  const hash = nobleSha256.create();
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function varint(n: number): number[] {
  if (n < 0xfd) return [n];
  if (n <= 0xffff) return [0xfd, n & 0xff, n >> 8];
  return [0xfe, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

function u32(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}

function u64(n: bigint): number[] {
  const out: number[] = [];
  for (let i = 0n; i < 8n; i += 1n) out.push(Number((n >> (8n * i)) & 0xffn));
  return out;
}

/** The transaction without witness: version, inputs (outpoint, empty scriptSig, sequence), outputs, locktime. */
export function unsignedTxBytes(tx: P2mrTransaction): Uint8Array {
  const out: number[] = [...u32(tx.version), ...varint(tx.inputs.length)];
  for (const input of tx.inputs) out.push(...input.prevout.txid, ...u32(input.prevout.vout), 0, ...u32(input.sequence));
  out.push(...varint(tx.outputs.length));
  for (const output of tx.outputs) out.push(...u64(output.value), ...varint(output.scriptPubKey.length), ...output.scriptPubKey);
  out.push(...u32(tx.locktime));
  return Uint8Array.from(out);
}

/** The txid (display order) of a transaction. */
export function txidOf(tx: P2mrTransaction): string {
  return bytesToHex(sha256(sha256(unsignedTxBytes(tx))).reverse());
}

/** `txid:vout` of input `index`, display order. */
export function outpointOf(tx: P2mrTransaction, index: number): string {
  const input = tx.inputs[index];
  return `${bytesToHex(Uint8Array.from(input.prevout.txid).reverse())}:${input.prevout.vout}`;
}

/** Internal-order txid bytes of a display txid. */
export function txidBytes(txid: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error("a txid is 64 lowercase hex characters");
  return hexToBytes(txid).reverse();
}

export function parseOutpoint(text: string): { txid: string; vout: number } {
  const match = /^([0-9a-f]{64}):(0|[1-9][0-9]{0,9})$/.exec(text);
  if (!match || Number(match[2]) > 4294967294) throw new Error(`not an outpoint: ${text}`);
  return { txid: match[1], vout: Number(match[2]) };
}

/** SHA-256 of canonical JSON (object keys sorted, bigints as decimal text). */
export function canonicalDigest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));
    return v;
  });
  return bytesToHex(sha256(new TextEncoder().encode(canonical)));
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/** Show a hash in groups of 4. */
export function groupCode(code: string): string {
  return code.match(/.{1,4}/g)?.join(" ") ?? code;
}
