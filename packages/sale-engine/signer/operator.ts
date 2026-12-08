// SPDX-License-Identifier: Apache-2.0

/**
 * Operator actions on a stopped signer's store (cli.ts). Each one refuses while a signer answers on the socket:
 * the service keeps the feed in memory and rewrites the whole file on each append, so a write beside it would
 * be lost.
 *   stop      the kill switch (§6.2.12, review): appends `sale stopped` to the feed (fsynced) and
 *             journals it. On its next start the signer loads no key and refunds every open commitment now.
 *   resume    clears a halt after review, with the reason; after a reorganization, with the height to read
 *             again from. Every decision already journaled stands.
 *   record    the sale record of §6.2.14 from the journal and the feed, checked with auditSaleRecord against the
 *             journal's own view; the public audit runs the same check against the chain after the sale reveal.
 */
import type { Item } from "./engine.ts";
import { FeedStore } from "./feed-store.ts";
import { Journal, type JournalRecord } from "./journal.ts";
import { auditSaleRecord, SALE_RECORD_SCHEMA, type SaleRecord } from "../../sale/sale-record.ts";
import { parseTx, txidOf, type Tier } from "../../sale/committed.ts";

export function currentHalt(records: readonly JournalRecord[]): string | null {
  let halt: string | null = null;
  for (const r of records) {
    if (r.kind === "halt") halt = r.reason as string;
    if (r.kind === "resume") halt = null;
  }
  return halt;
}

export function stopSale(files: { feed: string; journal: string }, height: number, guard?: () => void): void {
  if (!Number.isInteger(height) || height < 0) throw new Error("--height must be the block height the sale stopped at");
  const feed = FeedStore.open(files.feed, { guard });
  if (feed.state.stopped) throw new Error("the feed already has a sale stopped entry");
  feed.append({ kind: "sale stopped", height });
  const { journal } = Journal.open(files.journal, { guard });
  journal.append({ kind: "stopped", height });
  journal.close();
}

export function resumeSale(files: { journal: string }, reason: string, rescanFrom?: number, guard?: () => void): string {
  if (!reason.trim()) throw new Error("--reason is required: say what was reviewed");
  const { journal, records } = Journal.open(files.journal, { guard });
  try {
    const halt = currentHalt(records);
    if (!halt) throw new Error("the signer is not halted");
    if (rescanFrom !== undefined && (!Number.isInteger(rescanFrom) || rescanFrom < 0)) throw new Error("--rescan-from must be a block height");
    journal.append({ kind: "resume", reason: reason.trim(), halt, ...(rescanFrom === undefined ? {} : { rescan_from: rescanFrom }) });
    return halt;
  } finally {
    journal.close();
  }
}

type View = {
  h_c: number;
  templateId: string;
  items: string[];
  refundReason: string | null;
  signed: Partial<Record<Tier, string>>;
  outcome: { kind: string; spend: string } | null;
};

/**
 * The sale record from the journal. Refuses (unless `draft`) while a confirmed commitment is undecided or a
 * template has not expired at the last scanned block (§6.2.14: no sale reveal before that).
 */
export function saleRecordOf(records: readonly JournalRecord[], feed: FeedStore, items: readonly Item[], draft = false): { record: SaleRecord; problems: string[] } {
  const byKey = new Map(items.map((item) => [`${item.txid}:${item.vout}`, item]));
  const hashes = new Map<number, string>();
  const views = new Map<string, View>();
  const assigned: string[] = [];
  let scanned = -1;
  for (const r of records) {
    if (r.kind === "block") {
      hashes.set(r.height as number, r.hash as string);
      scanned = r.height as number;
    } else if (r.kind === "commitment") views.set(r.txid as string, { h_c: r.h_c as number, templateId: r.template_id as string, items: [], refundReason: null, signed: {}, outcome: null });
    else if (r.kind === "assign") {
      const view = views.get(r.txid as string);
      if (view) {
        view.items = r.items as string[];
        assigned.push(r.txid as string);
      }
    } else if (r.kind === "refund-now") {
      const view = views.get(r.txid as string);
      if (view) view.refundReason = r.reason as string;
    } else if (r.kind === "signed") {
      const view = views.get(r.txid as string);
      if (view) view.signed[r.tier as Tier] = r.hex as string;
    } else if (r.kind === "outcome") {
      const view = views.get(r.txid as string);
      if (view) view.outcome = { kind: r.outcome as string, spend: r.spend as string };
    }
  }
  const problems: string[] = [];
  const terms = feed.state.terms;
  for (const entry of feed.state.templates.values()) {
    if (terms && entry.template.h_issue + terms.E > scanned && ![...views.values()].some((v) => v.templateId === entry.template.template_id)) problems.push(`template ${entry.template.template_id} has not expired at block ${scanned}`);
  }
  for (const [txid, view] of views) if (!view.outcome) problems.push(`commitment ${txid} is not decided yet`);
  const numberOf = (key: string): number => {
    const item = byKey.get(key);
    if (!item) throw new Error(`journal names item ${key}, which is not in items.json`);
    return item.number;
  };
  const record: SaleRecord = {
    schema: SALE_RECORD_SCHEMA,
    feed: feed.document,
    assignments: assigned.map((txid) => {
      const view = views.get(txid) as View;
      return { commitment: txid, block: hashes.get(view.h_c) ?? "", items: view.items.map(numberOf), outcome: view.outcome?.kind === "delivered" ? "delivered" : "freed" };
    }),
    // Every commitment refunded with no assignment: a refund now names the signer's reason; one with no refund-now
    // decision was refunded later, from h_c + N.
    refunded: [...views]
      .filter(([, v]) => v.items.length === 0 && (v.refundReason !== null || v.outcome?.kind === "refunded"))
      .map(([txid, v]) => ({ commitment: txid, reason: v.refundReason !== null ? `refund now: ${v.refundReason}` : "refund later" })),
    unconfirmed: [...views].flatMap(([txid, v]) =>
      (Object.entries(v.signed) as [string, string][])
        .filter(([, hex]) => !v.outcome || txidOf(parseTx(hex)) !== v.outcome.spend)
        .map(([tier, hex]) => ({ commitment: txid, tier: Number(tier) as Tier, hex })),
    ),
    swept: [],
  };
  const delivered = new Set(record.assignments.filter((a) => a.outcome === "delivered").flatMap((a) => a.items));
  const freed = new Set(record.assignments.filter((a) => a.outcome === "freed").flatMap((a) => a.items));
  record.swept = items.filter((item) => !delivered.has(item.number)).map((item) => ({ item: item.number, status: freed.has(item.number) ? "freed" : "unsold" }));
  // The journal's own view of the chain: delivered items left by their delivery, everything else by the sweep.
  const deliveries = new Map(record.assignments.filter((a) => a.outcome === "delivered").map((a) => [a.commitment, a.items]));
  const blocks = new Map(record.assignments.map((a) => [a.commitment, a.block]));
  const audit = auditSaleRecord(record, items.map((item) => item.number), {
    blockOf: (commitment) => blocks.get(commitment),
    deliveredItems: (commitment) => deliveries.get(commitment),
    exitOf: (item) => (delivered.has(item) ? "delivery" : "sweep"),
  });
  problems.push(...audit.map((p) => p.message));
  if (!draft && problems.length > 0) throw new Error(`the sale record is not ready: ${problems.slice(0, 5).join("; ")}`);
  return { record, problems };
}
