// SPDX-License-Identifier: Apache-2.0

/**
 * Pinned sale terms. A sale site ships, with each release, the terms it expects per network: the hash of the feed's
 * terms entry and the values a buyer must never be surprised by. They come from the OFFLINE feed (setup/pin-terms.ts
 * writes them), not from the signer, so a signer or a site that serves other terms is refused. A network with no
 * pinned terms is a closed sale: nothing is trusted from the feed alone.
 */

export type PinNetwork = "regtest" | "testnet4" | "mainnet";

export type PinnedTerms = {
  /** SHA-256 hash of the feed's terms entry (entry 0). */
  terms_hash: string;
  collection_root: string;
  K_hot: string;
  R_v: string;
  N: number;
  price_bits: string;
};

type FeedTermsLike = { collection_root: string; K_hot: string; R_v: string; N: number; price_bits: string };

/** Every difference between the feed's terms entry and the pinned terms of `network`; empty when they agree. */
export function pinnedTermsProblems(
  network: PinNetwork,
  termsEntry: { hash: string; terms: FeedTermsLike } | null,
  pinned: Partial<Record<PinNetwork, PinnedTerms>>,
): string[] {
  const expected = pinned[network];
  if (!expected) return [`this release pins no sale terms for ${network}`];
  if (!termsEntry) return ["the feed has no terms"];
  const problems: string[] = [];
  if (termsEntry.hash !== expected.terms_hash) problems.push("the terms hash is not the pinned one");
  for (const name of ["collection_root", "K_hot", "R_v", "N", "price_bits"] as const) {
    if (String(termsEntry.terms[name]) !== String(expected[name])) problems.push(`${name} is not the pinned value`);
  }
  return problems;
}
