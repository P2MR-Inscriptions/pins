// SPDX-License-Identifier: Apache-2.0

/**
 * What the inscriber CLI prints about a plan file.
 */

import { formatMarkerLine } from "./marker.ts";
import type { MintPlan } from "./plan.ts";

export function summary(plan: MintPlan, showMarker = false): string {
  if (plan.single === true) return singleSummary(plan, showMarker);
  const fees = [BigInt(plan.fanout.fee), ...plan.reveals.map((reveal) => BigInt(reveal.fee))];
  const total = fees.reduce((sum, fee) => sum + fee, 0n);
  const lines = [
    `network ${plan.network}`,
    `fee rate ${plan.feeRate} bit/vB`,
    `merkle root ${plan.root}`,
    `fan-out ${plan.fanout.txid} fee ${plan.fanout.fee} bits`,
    ...plan.reveals.map((reveal) => `${reveal.name} weight ${reveal.weight} fee ${reveal.fee} bits`),
    `reveals ${plan.reveals.length} (genesis + ${plan.reveals.length - 1} batches)`,
    `total fee ${total} bits`,
    `postage 10000 bits on every item output`,
    `creator ${plan.creator}`,
    plan.noSale ? (plan.holder === undefined ? "no sale: every item goes to the creator" : `no sale: every item goes to the holder ${plan.holder}`) : `sale holding ${plan.sale}`,
    `change ${plan.change}`,
    formatMarkerLine(plan.marker, showMarker),
  ];
  return lines.join("\n");
}

/** The summary of a single P2MR Inscription: its id is the txid of the reveal and index 0. */
function singleSummary(plan: MintPlan, showMarker: boolean): string {
  const reveal = plan.reveals[0];
  const total = BigInt(plan.fanout.fee) + BigInt(reveal.fee);
  return [
    `network ${plan.network}`,
    `fee rate ${plan.feeRate} bit/vB`,
    "single P2MR Inscription (no collection, no genesis; the indexer gives it its global number)",
    `fan-out ${plan.fanout.txid} fee ${plan.fanout.fee} bits`,
    `${reveal.name} ${reveal.txid} weight ${reveal.weight} fee ${reveal.fee} bits`,
    `P2MR Inscription id ${reveal.txid}i0`,
    `total fee ${total} bits`,
    "postage 10000 bits on the P2MR Inscription output",
    `owner ${plan.creator}`,
    `change ${plan.change}`,
    formatMarkerLine(plan.marker, showMarker),
  ].join("\n");
}
