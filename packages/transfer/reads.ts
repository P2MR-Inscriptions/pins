// SPDX-License-Identifier: Apache-2.0

/**
 * Gathering the facts of one transfer from injected readers, so the server (its node and indexer), the browser
 * (the official explorer and its own indexer reads) and the operator's computer (the official explorer) share one
 * code path. Every indexer answer carries the tip it answered at; a fact set is accepted only when all of them carry
 * the same tip (P2), with up to 3 attempts.
 */
import { indexerTipProblem } from "./fresh-indexer.ts";
import type { IndexedOutput, InscriptionFact, OutputFact, Policy, TransferFacts, TransferRequest } from "./types.ts";

export type Tip = { height: number; hash: string } | null;

export type ChainReads = {
  /** Chain name as the node says it (`main`, `testnet4`, `regtest`), and whether it is still syncing. */
  chain(): Promise<{ chain: string; syncing: boolean }>;
  tipHeight(): Promise<number>;
  blockHash(height: number): Promise<string>;
  output(outpoint: string): Promise<OutputFact>;
};

export type IndexerReads = {
  status(): Promise<{ network: string; standards: string[]; schemas: Record<string, string>; tip: Tip }>;
  output(outpoint: string): Promise<{ value: IndexedOutput; tip: Tip }>;
  inscription(id: string): Promise<{ value: InscriptionFact | null; tip: Tip }>;
  /** Every P2MR Inscription held by `address`, as `{inscription, outpoint}`. */
  held(address: string): Promise<{ value: { inscription: string; outpoint: string }[]; tip: Tip }>;
  /** Where one P2MR Inscription is now (`txid:vout`), or null. */
  location(id: string): Promise<{ value: string | null; tip: Tip }>;
  collection(): Promise<{ value: { root: string; supply: number; authentic: number } | null; tip: Tip }>;
};

const same = (a: Tip, b: Tip) => a !== null && b !== null && a.height === b.height && a.hash === b.hash;

export async function gatherFacts(
  request: TransferRequest,
  policy: Policy,
  reads: { chain: ChainReads; indexer: IndexerReads },
  addresses: { holder: string; funding: string },
  walletNetwork?: string,
): Promise<TransferFacts> {
  let last: TransferFacts | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const tips: Tip[] = [];
    const take = <T>(answer: { value: T; tip: Tip }): T => {
      tips.push(answer.tip);
      return answer.value;
    };
    const chain = await reads.chain.chain();
    const status = await reads.indexer.status();
    tips.push(status.tip);
    const items: Record<string, OutputFact> = {};
    const itemsIndexed: Record<string, IndexedOutput> = {};
    const inscriptions: Record<string, InscriptionFact> = {};
    for (const item of request.items) {
      items[item.outpoint] = await reads.chain.output(item.outpoint);
      itemsIndexed[item.outpoint] = take(await reads.indexer.output(item.outpoint));
      const fact = take(await reads.indexer.inscription(item.inscription));
      if (fact) inscriptions[item.inscription] = fact;
    }
    const funding = await reads.chain.output(request.funding);
    const fundingIndexed = take(await reads.indexer.output(request.funding));
    const holderHeld = take(await reads.indexer.held(addresses.holder));
    const fundingHeld = take(await reads.indexer.held(addresses.funding));
    const canaryAt: Record<string, string | null> = {};
    for (const canary of policy.canaries) canaryAt[canary.inscription] = take(await reads.indexer.location(canary.inscription));
    const collection = policy.collection ? take(await reads.indexer.collection()) : null;
    const nodeTip = await reads.chain.tipHeight();
    const tipProblem = await indexerTipProblem(status.tip, nodeTip, (h) => reads.chain.blockHash(h));
    const oneTip = tips.every((t) => same(t, status.tip));
    last = {
      nodeChain: chain.chain,
      nodeSyncing: chain.syncing,
      indexerNetwork: status.network,
      standards: status.standards,
      schemas: status.schemas,
      tipProblem,
      oneTip,
      items,
      itemsIndexed,
      inscriptions,
      funding,
      fundingIndexed,
      holderHeld,
      canaryAt,
      fundingAddressTotal: fundingHeld.length,
      collection,
    };
    if (walletNetwork !== undefined) last.walletNetwork = walletNetwork;
    if (oneTip) return last;
  }
  return last!;
}
