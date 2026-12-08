// SPDX-License-Identifier: Apache-2.0

/**
 * The two refunds later of one commitment (PINS-6 §6.2.9: P_later and F_later), built in the browser from the
 * public feed. They need no signature and no secret: from block h_c + N anyone may send them, and they pay only the
 * buyer's own scripts (R_r and R_b). The sale sends them by itself; this lets a buyer do it without the sale.
 */
import { buildCommitted, refundTx, txHex } from "../../sale/committed.ts";
import { termsOf, templateOf, type FeedTemplate, type FeedTerms } from "../../sale/feed.ts";

export type SelfRefund = { P_later: string; F_later: string };

/** Why the refunds cannot be built: the feed has no terms, or the request is not in it. */
export type SelfRefundProblem = { problem: string; code: "no-terms" | "no-template" };

/** Builds both refunds later for `commitmentTxid` of the template `templateId`, or explains why it cannot. */
export function selfRefund(feed: { entries: unknown[] }, templateId: string, commitmentTxid: string): SelfRefund | SelfRefundProblem {
  let terms: FeedTerms | null = null;
  let template: FeedTemplate | null = null;
  for (const raw of feed.entries) {
    const entry = raw as { kind?: string; terms?: FeedTerms; template?: FeedTemplate };
    if (entry.kind === "terms" && entry.terms && !terms) terms = entry.terms;
    if (entry.kind === "template" && entry.template?.template_id === templateId) template = entry.template;
  }
  if (!terms) return { problem: "The sale feed has no terms.", code: "no-terms" };
  if (!template) return { problem: "This purchase's request is not in the sale feed.", code: "no-template" };
  const built = buildCommitted(termsOf(terms), templateOf(template));
  return { P_later: txHex(refundTx(built, commitmentTxid, "P_later")), F_later: txHex(refundTx(built, commitmentTxid, "F_later")) };
}
