// SPDX-License-Identifier: Apache-2.0

/**
 * OFFLINE ONLY. The PINS-5 §8.4 sale order, written to the signer's items.json, with the digest the signer checks
 * (PINS_SALE_ORDER_SHA256). This is the only tool that reads sale_secret before the sale reveal; the signer
 * never receives the secret or anything derived from it but the order digest. Run it on the offline computer:
 *
 *   node --experimental-strip-types packages/sale-engine/setup/order.ts \
 *   --collection <collection.json> \
 *     --secret-file <0600 file with sale_secret as 64 hex characters> \
 *     --sale-commitment <sale_commitment of the genesis, hex> \
 *     --block-hash <blockhash(H_seed) as the node prints it> \
 *     --items <JSON: [{ "number": n, "outpoint": "txid:vout" }, ...], every sale item at S_item, from the migration> \
 *     --out items.json
 *
 * It refuses a secret file that other users can read, a secret whose SHA-256 is not sale_commitment, and an item
 * list with a duplicate. The block hash is given as the node prints it and reversed to internal order (§8.2).
 * Before anything it checks itself against TV5-7.
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { saleOrder, saleSeed } from "../../protocol/reserve.mjs";
import { toHex } from "../../sale/committed.ts";
import { sha256 } from "../../sale/sha256.ts";
import { activeCollection, loadCollectionConfig } from "../collection.ts";
import { envName } from "../signer/env.ts";
import { orderDigest } from "../signer/store.ts";

export type SaleItem = { number: number; outpoint: string };

/** TV5-7: ids 1..5, sale_secret 32×0x11, block hash 32×0x22 → 1,3,4,5,2. */
export function selfTest(): void {
  const order = saleOrder([1, 2, 3, 4, 5], saleSeed(Buffer.alloc(32, 0x11), Buffer.alloc(32, 0x22)));
  if (order.join(",") !== "1,3,4,5,2") throw new Error("TV5-7 does not hold: the order code is wrong");
}

/**
 * The items in §8.4 order and their digest under the collection's `orderDigestTag`. `blockHashRpc` is in the node's
 * display order.
 */
export function orderItems(secret: Buffer, saleCommitment: string, blockHashRpc: string, items: readonly SaleItem[], orderDigestTag: string): { items: SaleItem[]; digest: string } {
  if (secret.length !== 32) throw new Error("sale_secret is 32 bytes");
  if (toHex(sha256(secret)) !== saleCommitment.toLowerCase()) throw new Error("SHA-256 of the secret is not the genesis sale_commitment");
  if (!/^[0-9a-f]{64}$/.test(blockHashRpc)) throw new Error("--block-hash must be 64 lowercase hex characters, as the node prints it");
  const byNumber = new Map<number, SaleItem>();
  const outpoints = new Set<string>();
  for (const item of items) {
    if (!Number.isSafeInteger(item.number) || item.number < 0 || !/^[0-9a-f]{64}:\d{1,6}$/.test(item.outpoint)) throw new Error(`not a sale item: ${JSON.stringify(item)}`);
    if (byNumber.has(item.number) || outpoints.has(item.outpoint)) throw new Error(`listed twice: ${item.number} ${item.outpoint}`);
    byNumber.set(item.number, item);
    outpoints.add(item.outpoint);
  }
  const internal = Buffer.from(blockHashRpc, "hex").reverse();
  const order: number[] = saleOrder([...byNumber.keys()], saleSeed(secret, internal));
  const ordered = order.map((number) => byNumber.get(number) as SaleItem);
  return { items: ordered, digest: orderDigest(ordered, orderDigestTag) };
}

/** The order tool's command line (the header above). A site entry point may call it after setCollection. */
export function runOrder(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { collection: { type: "string" }, "secret-file": { type: "string" }, "sale-commitment": { type: "string" }, "block-hash": { type: "string" }, items: { type: "string" }, out: { type: "string" } } });
  for (const name of ["secret-file", "sale-commitment", "block-hash", "items", "out"] as const) if (!values[name]) throw new Error(`--${name} is required`);
  selfTest();
  const file = values["secret-file"] as string;
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${file} can be read by other users; chmod 600 it`);
  const secret = Buffer.from(readFileSync(file, "utf8").trim(), "hex");
  const list = JSON.parse(readFileSync(values.items as string, "utf8")) as SaleItem[];
  // The collection: --collection <file>, or the one a site entry point gave (setCollection), or <NAMESPACE>_SALE_COLLECTION.
  const collection = values.collection ? loadCollectionConfig(values.collection) : activeCollection(process.env);
  const { items, digest } = orderItems(secret, values["sale-commitment"] as string, values["block-hash"] as string, list, collection.orderDigestTag);
  secret.fill(0);
  writeFileSync(values.out as string, `${JSON.stringify({ items }, null, 1)}\n`, { mode: 0o600 });
  process.stdout.write(`${values.out}: ${items.length} items in sale order\n${envName("SALE_ORDER_SHA256")}=${digest}\n`);
}

if (import.meta.main) runOrder(process.argv.slice(2));
