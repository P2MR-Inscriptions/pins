// SPDX-License-Identifier: Apache-2.0

/**
 * The assignment rule of a procedure-2 sale (PINS-5 §8.4) and the sale record with its audit (PINS-6 §6.2.14).
 *
 * `order` is the PINS-5 §8.4 permutation of the sale item numbers (`saleOrder` in packages/protocol/reserve.mjs,
 * over `saleSeed(sale_secret, block hash)`). Each assignment of `q` items takes the first `q` items of `order` that
 * are free. An item is free until it is assigned and is never free again: the items of a delivery that died are
 * withdrawn (`freed`) and leave by the sweep to `unsold_address`.
 */
import type { Problem, Tier } from "./committed.ts";
import { validateFeed } from "./feed.ts";

export const SALE_RECORD_SCHEMA = "pins-sale-record/1";

export type RecordAssignment = {
  /** The commitment txid. */
  commitment: string;
  /** Hash of the block that confirmed the commitment. */
  block: string;
  /** The item numbers, in the order the delivery spends them. */
  items: number[];
  outcome: "delivered" | "freed";
};

export type SaleRecord = {
  schema: typeof SALE_RECORD_SCHEMA;
  /** The whole template feed (`pins-sale-feed/1`). */
  feed: unknown;
  /** In the order the assignments were made. */
  assignments: RecordAssignment[];
  /** Commitments refunded with no assignment. */
  refunded: { commitment: string; reason: string }[];
  /** Every signed delivery that did not confirm. */
  unconfirmed: { commitment: string; tier: Tier; hex: string }[];
  /** Each item the sweep at close moved. */
  swept: { item: number; status: "unsold" | "freed" }[];
};

/** The first `q` items of `order` not in `taken`, or null when fewer than `q` are left. */
export function assignNext(order: readonly number[], taken: ReadonlySet<number>, q: number): number[] | null {
  if (!Number.isInteger(q) || q < 1) throw new RangeError("q must be a positive integer");
  const picked: number[] = [];
  for (const item of order) {
    if (taken.has(item)) continue;
    picked.push(item);
    if (picked.length === q) return picked;
  }
  return null;
}

/** What the chain shows about the sale, as the auditor reads it from a node and an indexer. */
export type SaleChain = {
  /** Hash of the block that confirmed this commitment (as the node prints it); undefined when it is not on chain. */
  blockOf: (commitment: string) => string | undefined;
  /** The item numbers a confirmed delivery of this commitment moved, in input order; undefined when none confirmed. */
  deliveredItems: (commitment: string) => readonly number[] | undefined;
  /** How an item left `S_item`: by a delivery, by the sweep to `unsold_address`, or undefined while it is still there. */
  exitOf: (item: number) => "delivery" | "sweep" | undefined;
};

/**
 * The audit of PINS-6 §6.2.14: (1) `order` is recomputed by the caller; (2) each assignment took the first items of
 * `order` that no earlier one took; (3) each delivery on chain matches its assignment; (4) every item left `S_item`
 * by a delivery or by the sweep, and each swept item marked `freed` is in a dead delivery of the record.
 * An empty list means the record agrees with the chain.
 */
const HEX64 = /^[0-9a-f]{64}$/;
const isItem = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Problems with the form of a record: every member present and of its type. The audit runs only on a sound form. */
export function recordShapeProblems(record: unknown): Problem[] {
  const problems: Problem[] = [];
  const bad = (message: string): void => {
    problems.push({ code: "shape", message });
  };
  if (!record || typeof record !== "object") return [{ code: "shape", message: "the record is not an object" }];
  const r = record as Record<string, unknown>;
  for (const name of ["assignments", "refunded", "unconfirmed", "swept"]) if (!Array.isArray(r[name])) bad(`${name} is not a list`);
  if (problems.length > 0) return problems;
  (r.assignments as unknown[]).forEach((a, i) => {
    const x = (a ?? {}) as Record<string, unknown>;
    if (typeof x.commitment !== "string" || !HEX64.test(x.commitment)) bad(`assignment ${i}: commitment is not a txid`);
    if (typeof x.block !== "string" || !HEX64.test(x.block)) bad(`assignment ${i}: block is not a block hash`);
    if (!Array.isArray(x.items) || x.items.length === 0 || !x.items.every(isItem)) bad(`assignment ${i}: items is not a list of item numbers`);
    if (x.outcome !== "delivered" && x.outcome !== "freed") bad(`assignment ${i}: outcome is not delivered or freed`);
  });
  (r.refunded as unknown[]).forEach((e, i) => {
    const x = (e ?? {}) as Record<string, unknown>;
    if (typeof x.commitment !== "string" || !HEX64.test(x.commitment) || typeof x.reason !== "string") bad(`refunded ${i}: needs a commitment txid and a reason`);
  });
  (r.unconfirmed as unknown[]).forEach((e, i) => {
    const x = (e ?? {}) as Record<string, unknown>;
    if (typeof x.commitment !== "string" || ![1, 2, 4].includes(x.tier as number) || typeof x.hex !== "string") bad(`unconfirmed ${i}: needs a commitment, a tier 1, 2 or 4 and the hex`);
  });
  (r.swept as unknown[]).forEach((e, i) => {
    const x = (e ?? {}) as Record<string, unknown>;
    if (!isItem(x.item) || (x.status !== "unsold" && x.status !== "freed")) bad(`swept ${i}: needs an item number and unsold or freed`);
  });
  return problems;
}

/**
 * The audit of PINS-6 §6.2.14: (1) `order` is recomputed by the caller; (2) each assignment took the first items of
 * `order` that no earlier one took, from a commitment confirmed in the block the record names; (3) each delivery on
 * chain matches its assignment; (4) every item left `S_item` by a delivery or by the sweep, and each swept item marked
 * `freed` is in a dead delivery of the record. A malformed record returns its shape problems and nothing else.
 * An empty list means the record agrees with the chain.
 */
export function auditSaleRecord(input: unknown, order: readonly number[], chain: SaleChain): Problem[] {
  const shape = recordShapeProblems(input);
  if (shape.length > 0) return shape;
  const record = input as SaleRecord;
  const problems: Problem[] = [];
  const problem = (code: string, message: string): void => {
    problems.push({ code, message });
  };
  if (record.schema !== SALE_RECORD_SCHEMA) problem("schema", `the record is not ${SALE_RECORD_SCHEMA}`);
  const feed = validateFeed(record.feed);
  if (!feed.ok) problem("feed", "the record's feed does not validate");
  if (new Set(order).size !== order.length) problem("order", "the order lists an item twice");
  const taken = new Set<number>();
  const delivered = new Set<number>();
  const freed = new Set<number>();
  const commitments = new Set<string>();
  for (const [index, assignment] of record.assignments.entries()) {
    if (commitments.has(assignment.commitment)) problem("duplicate", `assignment ${index}: commitment ${assignment.commitment} is assigned twice`);
    commitments.add(assignment.commitment);
    const block = chain.blockOf(assignment.commitment);
    if (block === undefined) problem("block", `assignment ${index}: commitment ${assignment.commitment} is not on chain`);
    else if (block !== assignment.block) problem("block", `assignment ${index}: commitment ${assignment.commitment} confirmed in block ${block}, not ${assignment.block}`);
    const expected = assignment.items.length > 0 ? assignNext(order, taken, assignment.items.length) : null;
    if (!expected || expected.join(",") !== assignment.items.join(",")) problem("order", `assignment ${index} did not take the first ${assignment.items.length} free items of the order`);
    for (const item of assignment.items) {
      taken.add(item);
      (assignment.outcome === "delivered" ? delivered : freed).add(item);
    }
    const onChain = chain.deliveredItems(assignment.commitment);
    if (assignment.outcome === "delivered") {
      if (!onChain) problem("delivery", `assignment ${index} is marked delivered but no delivery of ${assignment.commitment} confirmed`);
      else if (onChain.join(",") !== assignment.items.join(",")) problem("delivery", `the delivery of ${assignment.commitment} moved other items than its assignment`);
    } else if (onChain) problem("delivery", `assignment ${index} is marked freed but a delivery of ${assignment.commitment} confirmed`);
  }
  for (const refund of record.refunded) {
    if (commitments.has(refund.commitment)) problem("refunded", `commitment ${refund.commitment} is both assigned and refunded without assignment`);
    if (chain.deliveredItems(refund.commitment)) problem("refunded", `commitment ${refund.commitment} is marked refunded but a delivery confirmed`);
  }
  const swept = new Map(record.swept.map((entry) => [entry.item, entry.status]));
  for (const item of order) {
    const exit = chain.exitOf(item);
    if (exit === undefined) problem("in-sale-script", `item ${item} is still at the item script`);
    else if (exit === "delivery") {
      if (!delivered.has(item)) problem("exit", `item ${item} left by a delivery that is not a delivered assignment of the record`);
    } else {
      const status = swept.get(item);
      if (status === undefined) problem("sweep", `item ${item} was swept but the record does not list it`);
      else if (status === "freed" && !freed.has(item)) problem("sweep", `item ${item} is marked freed but is in no dead delivery of the record`);
      else if (status === "unsold" && taken.has(item)) problem("sweep", `item ${item} is marked unsold but was assigned`);
      if (delivered.has(item)) problem("sweep", `item ${item} was delivered and swept`);
    }
  }
  return problems;
}
