// SPDX-License-Identifier: Apache-2.0

/** Test helpers for collection name geneses: CBOR field 5 bytes and regtest-shaped blocks. Not part of the indexer. */
import { createHash } from "node:crypto";
import { buildEnvelope, concatBytes, contentTypeField, metadataField, revealLeaf } from "../inscriber/script.ts";
import type { ChainBlock, ChainTx } from "./pins.ts";

export const T = (name: string): string => createHash("sha256").update(name).digest("hex");
export const KEY = new Uint8Array(32).fill(9);
export const ISSUER = Buffer.from(KEY).toString("hex");
const owner = (fill: number): Uint8Array => Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(fill));

function head(major: number, n: bigint): Buffer {
  const m = major << 5;
  if (n < 24n) return Buffer.from([m | Number(n)]);
  if (n < 256n) return Buffer.from([m | 24, Number(n)]);
  if (n < 65536n) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(Number(n), 1); return b; }
  if (n < 4294967296n) { const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(Number(n), 1); return b; }
  const b = Buffer.alloc(9); b[0] = m | 27; b.writeBigUInt64BE(n, 1); return b;
}

/** CBOR of maps (ordered entries), arrays, text, integers (including negative and beyond 2^53), and raw pre-encoded bytes. */
export type Cbor = string | number | bigint | Cbor[] | { map: [string, Cbor][] } | { raw: Uint8Array } | { bytes: Uint8Array };

export function cbor(value: Cbor): Buffer {
  if (typeof value === "string") { const t = Buffer.from(value, "utf8"); return Buffer.concat([head(3, BigInt(t.length)), t]); }
  if (typeof value === "number" || typeof value === "bigint") {
    const n = BigInt(value);
    return n >= 0n ? head(0, n) : head(1, -1n - n);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, BigInt(value.length)), ...value.map(cbor)]);
  if ("raw" in value) return Buffer.from(value.raw);
  if ("bytes" in value) return Buffer.concat([head(2, BigInt(value.bytes.length)), Buffer.from(value.bytes)]);
  return Buffer.concat([head(5, BigInt(value.map.length)), ...value.map.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

export type GenesisOptions = {
  schema?: string;
  name?: string;
  v2?: boolean;
  entries?: [string, Cbor][];
  contentType?: string;
  extraLeaf?: Uint8Array;
  /** Add an even tag, which makes the envelope opaque. */
  opaque?: boolean;
  key?: Uint8Array;
  rawMetadata?: Uint8Array;
};

export function genesisMetadata(options: GenesisOptions = {}): Uint8Array {
  if (options.rawMetadata) return options.rawMetadata;
  if (options.entries) return cbor({ map: options.entries });
  const v2 = options.v2 ?? false;
  const entries: [string, Cbor][] = [
    ["schema", options.schema ?? (v2 ? "pins-collection/2" : "pins-collection/1")],
    ["name", options.name ?? "Flatbits"],
    ["supply", 10],
    ["first", 1],
    ["name_prefix", "Item#"],
    ["root", "ab".repeat(32)],
    ["issuer", Buffer.from(options.key ?? KEY).toString("hex")],
  ];
  if (!v2) entries.push(["item_type", "image/png"]);
  return cbor({ map: entries });
}

export function genesisTx(label: string, options: GenesisOptions = {}, spend?: { txid: string; vout: number }): ChainTx {
  const key = options.key ?? KEY;
  const envelope = buildEnvelope(
    [contentTypeField(options.contentType ?? "application/json"), metadataField(genesisMetadata(options)), ...(options.opaque ? [{ tag: 6, value: Uint8Array.of(1) }] : [])],
    new TextEncoder().encode("{marker}\n"),
  );
  const leaf = concatBytes([revealLeaf(key, [envelope]), options.extraLeaf ?? new Uint8Array()]);
  return {
    txid: T(label),
    inputs: [{ prevTxid: spend?.txid ?? T(`funding ${label}`), prevVout: spend?.vout ?? 0, value: 10_000n, leafScript: leaf }],
    outputs: [{ value: 10_000n, script: owner(4) }],
  };
}

/** A transaction with several envelopes in one leaf. */
export function multiGenesisTx(label: string, list: GenesisOptions[]): ChainTx {
  const envelopes = list.map((options) => buildEnvelope(
    [contentTypeField(options.contentType ?? "application/json"), metadataField(genesisMetadata(options))],
    new TextEncoder().encode("{marker}\n"),
  ));
  // One input per envelope: a second envelope on the same input would be a reinscription.
  return {
    txid: T(label),
    inputs: envelopes.map((envelope, index) => ({ prevTxid: T(`funding ${label} ${index}`), prevVout: 0, value: 10_000n, leafScript: revealLeaf(KEY, [envelope]) })),
    outputs: [{ value: 10_000n * BigInt(envelopes.length), script: owner(4) }],
  };
}

export const block = (height: number, branch: string, txs: ChainTx[] = []): ChainBlock => ({
  hash: T(`block ${height} ${branch}`),
  height,
  subsidy: 50n,
  txs: [
    { txid: T(`coinbase ${height} ${branch}`), inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: owner(1) }] },
    ...txs,
  ],
});
