// SPDX-License-Identifier: Apache-2.0

/**
 * OFFLINE ONLY. Pins the sale terms of one network from the offline feed (the feed.json that `setup.ts terms`
 * created, whose entry 0 is the terms) into a JSON file the site ships with its release:
 *   node --experimental-strip-types packages/sale-engine/setup/pin-terms.ts --feed <feed.json> \
 *   --network <regtest|testnet4|mainnet> --out <pinned-terms.json>
 * Every other network already in the file is kept. The site then refuses any feed whose terms differ
 * (buyer/pinned-terms.ts).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { validateFeed } from "../../sale/feed.ts";
import type { PinnedTerms } from "../buyer/pinned-terms.ts";

/** The pinned values of a feed document. Refuses a feed that does not validate or is not for `network`. */
export function pinnedOf(document: unknown, network: string): PinnedTerms {
  const report = validateFeed(document);
  if (!report.ok || !report.terms) throw new Error("the feed does not validate");
  if (report.terms.network !== network) throw new Error(`the feed is for ${report.terms.network}, not ${network}`);
  const entry = (document as { entries: { hash: string }[] }).entries[0];
  const t = report.terms;
  return { terms_hash: entry.hash, collection_root: t.collection_root, K_hot: t.K_hot, R_v: t.R_v, N: t.N, price_bits: t.price_bits };
}

/** The pinned-terms map with `network` set to `pinned`, networks in a stable order. */
export function withPinned(all: Record<string, PinnedTerms>, network: string, pinned: PinnedTerms): Record<string, PinnedTerms> {
  const next = { ...all, [network]: pinned };
  return Object.fromEntries(Object.keys(next).sort().map((key) => [key, next[key]]));
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { feed: { type: "string" }, network: { type: "string" }, out: { type: "string" } } });
  if (!values.feed || !values.network || !values.out) throw new Error("--feed, --network and --out are required");
  const pinned = pinnedOf(JSON.parse(readFileSync(values.feed, "utf8")), values.network);
  const all = existsSync(values.out) ? (JSON.parse(readFileSync(values.out, "utf8")) as Record<string, PinnedTerms>) : {};
  writeFileSync(values.out, `${JSON.stringify(withPinned(all, values.network, pinned), null, 2)}\n`);
  process.stdout.write(`pinned ${values.network}: terms hash ${pinned.terms_hash}\n`);
}
