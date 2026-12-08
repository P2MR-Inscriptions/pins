// SPDX-License-Identifier: Apache-2.0

/**
 * A copy of `indexerTipProblem` of `packages/sale-engine/signer/sweep.ts`, so this package needs nothing of the sale
 * engine. A parity test keeps the two the same. Fails closed: a missing tip, a lagging indexer, another chain, or a
 * block the node does not know all refuse.
 */
export async function indexerTipProblem(tip: { height: number; hash: string } | null, nodeTip: number, blockHash: (height: number) => Promise<string>): Promise<string | null> {
  if (!tip || !Number.isSafeInteger(tip.height) || !/^[0-9a-f]{64}$/.test(tip.hash)) return "the indexer did not say which tip it answered at";
  if (tip.height < nodeTip) return `the indexer is at block ${tip.height}, behind the node's tip ${nodeTip}`;
  let hash: string;
  try {
    hash = await blockHash(tip.height);
  } catch {
    return `the node has no block at the indexer's tip ${tip.height}`;
  }
  return hash === tip.hash ? null : "the indexer is not on the node's chain";
}

/** Read an `x-indexed-tip` header, `height:hash`. Null when it is missing or malformed. */
export function parseIndexedTip(header: string | null | undefined): { height: number; hash: string } | null {
  const match = /^(0|[1-9][0-9]{0,9}):([0-9a-f]{64})$/.exec(header ?? "");
  return match ? { height: Number(match[1]), hash: match[2] } : null;
}
