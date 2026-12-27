// SPDX-License-Identifier: Apache-2.0

/**
 * The read-only signer method `commitments` (schema `pins-sale-commitments/1`): lists of commitments, of
 * outcomes and of items for an operator view, read from the signer's memory only.
 *
 * Three views:
 *   commitments  newest first by (h_c, index, txid); a live view for display, paged by that key
 *   outcomes     every delivered, refunded or dead commitment, oldest outcome first, by an append-only
 *                sequence `seq` given when the outcome is applied; new outcomes always land after the page
 *                token, so a revenue sum over pages never misses or counts twice
 *   items        by item number ascending; an item still in the sale is "in-sale" whether it is free or held,
 *                so no answer tells a held item from a free one by number
 *
 * The index below is kept up to date by the engine as journal records are applied (also while the journal is
 * replayed at start), so a request never scans every commitment or every item: it walks at most `limit` rows
 * of lists that are already in the answer's sequence, after a binary search for the page token or a height bound.
 *
 * Nothing here writes, signs, wakes the scan or reads a file. The page token is unsigned base64url of a small
 * JSON object that names a position in data the caller may already read; it holds no file offset and is never
 * derived from a secret.
 */
import { SaleRefusal, type Commitment, type CommitmentState, type Item } from "./engine.ts";
import { sha256Text } from "../../sale/sha256.ts";
import { toHex } from "../../sale/committed.ts";

export const COMMITMENTS_SCHEMA = "pins-sale-commitments/1";
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;
export const MAX_PAGE_TOKEN_LENGTH = 256;
export const MAX_NUMBERS = 50;
export const MAX_HEIGHT = 2_147_483_647;
/** The largest serialized `result` of one answer, in bytes. */
export const MAX_ANSWER_BYTES = 256 * 1024;

export type View = "commitments" | "outcomes" | "items";
export type ItemStatus = "in-sale" | "delivered" | "withdrawn";
export type ReasonCode =
  | "stopped"
  | "template-used"
  | "late-confirm"
  | "too-late"
  | "cap"
  | "sold-out"
  | "no-delivery"
  | "other";

const VIEWS: readonly View[] = ["commitments", "outcomes", "items"];
const COMMITMENT_STATES: readonly CommitmentState[] = ["waiting", "assigned", "delivered", "refund-now", "refunded", "dead"];
const OUTCOME_STATES: readonly CommitmentState[] = ["delivered", "refunded", "dead"];
const ITEM_STATUSES: readonly ItemStatus[] = ["in-sale", "delivered", "withdrawn"];
const PARAM_KEYS: readonly string[] = [
  "view",
  "limit",
  "pageToken",
  "states",
  "sinceHeight",
  "untilHeight",
  "txid",
  "templateId",
  "numbers",
];
const HEX64 = /^[0-9a-f]{64}$/;
const TOKEN_TEXT = /^[A-Za-z0-9_-]+$/;

const paramsRefusal = (message: string): SaleRefusal => new SaleRefusal("params", message);
const tokenRefusal = (message: string): SaleRefusal => new SaleRefusal("page-token", message);

/** A plain object: what JSON.parse makes for `{...}`, or an object without a prototype. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

const isHeight = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_HEIGHT;

// ---------------------------------------------------------------------------------------------------------------
// Request validation

export type CommitmentsQuery = {
  view: View;
  limit: number;
  pageToken: string | null;
  /** Sorted; null when not given. */
  states: string[] | null;
  sinceHeight: number | null;
  untilHeight: number | null;
  txid: string | null;
  templateId: string | null;
  /** Sorted; null when not given. */
  numbers: number[] | null;
};

/**
 * Checks `params` of a `commitments` request. Strict: no coercion, own keys only from a fixed set (which also
 * refuses an own "__proto__", "constructor" or "prototype" key), and every value of the exact type.
 * `params` absent means no parameters.
 */
export function parseCommitmentsParams(params: unknown): CommitmentsQuery {
  if (params !== undefined && !isPlainObject(params)) throw paramsRefusal("params must be a JSON object.");
  const p: Record<string, unknown> = params === undefined ? {} : (params as Record<string, unknown>);
  for (const name of Object.keys(p))
    if (!PARAM_KEYS.includes(name)) throw paramsRefusal("Unknown parameter.");

  let view: View = "commitments";
  if (p.view !== undefined) {
    if (typeof p.view !== "string" || !VIEWS.includes(p.view as View))
      throw paramsRefusal('view must be "commitments", "outcomes" or "items".');
    view = p.view as View;
  }

  let limit = DEFAULT_LIMIT;
  if (p.limit !== undefined) {
    if (typeof p.limit !== "number" || !Number.isSafeInteger(p.limit) || p.limit < 1 || p.limit > MAX_LIMIT)
      throw paramsRefusal(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
    limit = p.limit;
  }

  let pageToken: string | null = null;
  if (p.pageToken !== undefined) {
    if (typeof p.pageToken !== "string" || p.pageToken.length === 0 || p.pageToken.length > MAX_PAGE_TOKEN_LENGTH)
      throw tokenRefusal(`pageToken must be a string of 1 to ${MAX_PAGE_TOKEN_LENGTH} characters.`);
    pageToken = p.pageToken;
  }

  let states: string[] | null = null;
  if (p.states !== undefined) {
    const allowed: readonly string[] = view === "items" ? ITEM_STATUSES : view === "outcomes" ? OUTCOME_STATES : COMMITMENT_STATES;
    if (!Array.isArray(p.states) || p.states.length < 1 || p.states.length > allowed.length)
      throw paramsRefusal("states must be a non-empty array of known states.");
    const seen = new Set<string>();
    for (const s of p.states as unknown[]) {
      if (typeof s !== "string" || !allowed.includes(s)) throw paramsRefusal("states must be a non-empty array of known states.");
      if (seen.has(s)) throw paramsRefusal("states must not repeat a state.");
      seen.add(s);
    }
    states = [...seen].sort();
  }

  for (const name of ["sinceHeight", "untilHeight"] as const) {
    if (p[name] === undefined) continue;
    if (view !== "commitments") throw paramsRefusal(`${name} is only for the commitments view.`);
    if (!isHeight(p[name])) throw paramsRefusal(`${name} must be a whole number from 0 to ${MAX_HEIGHT}.`);
  }
  const sinceHeight = p.sinceHeight === undefined ? null : (p.sinceHeight as number);
  const untilHeight = p.untilHeight === undefined ? null : (p.untilHeight as number);
  if (sinceHeight !== null && untilHeight !== null && sinceHeight > untilHeight)
    throw paramsRefusal("sinceHeight must not be above untilHeight.");

  for (const name of ["txid", "templateId"] as const) {
    if (p[name] === undefined) continue;
    if (view !== "commitments") throw paramsRefusal(`${name} is only for the commitments view.`);
    if (typeof p[name] !== "string" || !HEX64.test(p[name] as string))
      throw paramsRefusal(`${name} must be 64 lowercase hex characters.`);
  }
  if (p.txid !== undefined && p.templateId !== undefined) throw paramsRefusal("Give txid or templateId, not both.");

  let numbers: number[] | null = null;
  if (p.numbers !== undefined) {
    if (view !== "items") throw paramsRefusal("numbers is only for the items view.");
    if (!Array.isArray(p.numbers) || p.numbers.length < 1 || p.numbers.length > MAX_NUMBERS)
      throw paramsRefusal(`numbers must be an array of 1 to ${MAX_NUMBERS} item numbers.`);
    const seen = new Set<number>();
    for (const n of p.numbers as unknown[]) {
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw paramsRefusal("numbers must hold whole item numbers.");
      if (seen.has(n)) throw paramsRefusal("numbers must not repeat a number.");
      seen.add(n);
    }
    numbers = [...seen].sort((a, b) => a - b);
  }

  return {
    view,
    limit,
    pageToken,
    states,
    sinceHeight,
    untilHeight,
    txid: p.txid === undefined ? null : (p.txid as string),
    templateId: p.templateId === undefined ? null : (p.templateId as string),
    numbers,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Page tokens

type TokenKey = number | [number, number, string];

/** The digest of the view and its filters: a token made for other filters or another view is refused. */
export function filterDigest(q: CommitmentsQuery): string {
  const text = JSON.stringify([q.view, q.states, q.sinceHeight, q.untilHeight, q.txid, q.templateId, q.numbers]);
  return toHex(sha256Text(text)).slice(0, 32);
}

export function encodePageToken(view: View, digest: string, key: TokenKey): string {
  return Buffer.from(JSON.stringify({ v: 1, view, f: digest, k: key }), "utf8").toString("base64url");
}

/** Decodes and checks a page token; returns its key. */
export function decodePageToken(token: string, view: View, digest: string): TokenKey {
  if (!TOKEN_TEXT.test(token)) throw tokenRefusal("pageToken is not valid.");
  const bytes = Buffer.from(token, "base64url");
  if (bytes.toString("base64url") !== token) throw tokenRefusal("pageToken is not valid.");
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw tokenRefusal("pageToken is not valid.");
  }
  if (!isPlainObject(value)) throw tokenRefusal("pageToken is not valid.");
  const keys = Object.keys(value).sort();
  if (keys.length !== 4 || keys[0] !== "f" || keys[1] !== "k" || keys[2] !== "v" || keys[3] !== "view")
    throw tokenRefusal("pageToken is not valid.");
  if (value.v !== 1 || typeof value.view !== "string" || typeof value.f !== "string")
    throw tokenRefusal("pageToken is not valid.");
  if (value.view !== view) throw tokenRefusal("pageToken is for another view.");
  if (value.f !== digest) throw tokenRefusal("pageToken is for other filters.");
  const k = value.k;
  if (view === "commitments") {
    if (
      !Array.isArray(k) ||
      k.length !== 3 ||
      !isHeight(k[0]) ||
      typeof k[1] !== "number" ||
      !Number.isSafeInteger(k[1]) ||
      k[1] < 0 ||
      typeof k[2] !== "string" ||
      !HEX64.test(k[2])
    )
      throw tokenRefusal("pageToken is not valid.");
    return [k[0] as number, k[1] as number, k[2] as string];
  }
  if (typeof k !== "number" || !Number.isSafeInteger(k) || k < 0) throw tokenRefusal("pageToken is not valid.");
  return k;
}

// ---------------------------------------------------------------------------------------------------------------
// The index

type Outcome = "delivered" | "refunded" | "dead";

/** Chain order: by confirmation height, then position in the block, then txid. */
function chainCompare(a: Commitment, b: Commitment): number {
  return a.h_c - b.h_c || a.index - b.index || (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0);
}

/** First position in `list` (ascending by `compare`) whose element is not below `probe`. */
function lowerBound<T>(list: readonly T[], probe: T, compare: (a: T, b: T) => number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compare(list[mid], probe) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function insertSorted<T>(list: T[], value: T, compare: (a: T, b: T) => number): void {
  list.splice(lowerBound(list, value, compare), 0, value);
}

function removeSorted<T>(list: T[], value: T, compare: (a: T, b: T) => number): void {
  const i = lowerBound(list, value, compare);
  if (i < list.length && compare(list[i], value) === 0) list.splice(i, 1);
}

const numberCompare = (a: number, b: number): number => a - b;

/**
 * The lists the `commitments` method reads. The engine calls the `on*` methods after it applies the matching
 * journal record, so every list reflects the state after that record.
 */
/**
 * A sorted list of item numbers with a start offset: removing the first live element only moves the offset, so
 * delivering items in ascending order (the common case) costs O(1) per item instead of O(n). The dead prefix is
 * compacted when it grows past half the array.
 */
class NumberList {
  private a: number[] = [];
  private head = 0;

  static of(sorted: number[]): NumberList {
    const list = new NumberList();
    list.a = sorted;
    return list;
  }

  get length(): number {
    return this.a.length - this.head;
  }

  at(i: number): number {
    return this.a[this.head + i];
  }

  push(n: number): void {
    this.a.push(n);
  }

  sort(): void {
    this.a.sort(numberCompare);
  }

  /** First live position whose value is >= n. */
  private lower(n: number): number {
    let lo = this.head;
    let hi = this.a.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.a[mid] < n) lo = mid + 1;
      else hi = mid;
    }
    return lo - this.head;
  }

  /** First live position whose value is >= n (exposed for paging). */
  lowerBound(n: number): number {
    return this.lower(n);
  }

  insert(n: number): void {
    const i = this.lower(n);
    if (i === 0 && this.head > 0) {
      this.head -= 1;
      this.a[this.head] = n;
      return;
    }
    this.a.splice(this.head + i, 0, n);
  }

  remove(n: number): void {
    const i = this.lower(n);
    if (i >= this.length || this.at(i) !== n) return;
    if (i === 0) {
      this.head += 1;
      if (this.head > 64 && this.head * 2 > this.a.length) {
        this.a = this.a.slice(this.head);
        this.head = 0;
      }
      return;
    }
    this.a.splice(this.head + i, 1);
  }
}

export class CommitmentsIndex {
  private version = 0;
  private readonly all: Commitment[] = [];
  private readonly byState = new Map<CommitmentState, Commitment[]>();
  private readonly stateOf = new Map<string, CommitmentState>();
  private readonly byTemplate = new Map<string, Commitment[]>();
  private readonly byTxid = new Map<string, Commitment>();
  private readonly outcomes: { seq: number; c: Commitment }[] = [];
  private readonly outcomeSeq = new Map<string, number>();
  private nextSeq = 1;
  private readonly numbers: number[] = [];
  private readonly itemByNumber = new Map<number, Item>();
  private readonly itemsByStatus = new Map<ItemStatus, NumberList>();
  private readonly statusOf = new Map<number, ItemStatus>();
  private readonly deliveredBy = new Map<number, string>();
  private readonly withdrawnBy = new Map<number, string>();
  private readonly cache = new Map<string, Record<string, unknown>>();

  constructor(items: readonly Item[]) {
    for (const s of COMMITMENT_STATES) this.byState.set(s, []);
    for (const s of ITEM_STATUSES) this.itemsByStatus.set(s, new NumberList());
    for (const item of items) {
      this.itemByNumber.set(item.number, item);
      this.numbers.push(item.number);
      this.statusOf.set(item.number, "in-sale");
      (this.itemsByStatus.get("in-sale") as NumberList).push(item.number);
    }
    this.numbers.sort(numberCompare);
    (this.itemsByStatus.get("in-sale") as NumberList).sort();
  }

  /** Journal records applied so far (replay included). */
  get recordCount(): number {
    return this.version;
  }

  /** Every applied journal record counts, whether or not it changes a list. */
  onRecord(): void {
    this.version += 1;
    this.cache.clear();
  }

  onCommitment(c: Commitment): void {
    insertSorted(this.all, c, chainCompare);
    insertSorted(this.byState.get(c.state) as Commitment[], c, chainCompare);
    this.stateOf.set(c.txid, c.state);
    this.byTxid.set(c.txid, c);
    let list = this.byTemplate.get(c.templateId);
    if (!list) this.byTemplate.set(c.templateId, (list = []));
    insertSorted(list, c, chainCompare);
  }

  /** After a record that may have changed `c.state` (refund-now, assign, outcome). */
  onStateChange(c: Commitment): void {
    const before = this.stateOf.get(c.txid);
    if (before === undefined || before === c.state) return;
    removeSorted(this.byState.get(before) as Commitment[], c, chainCompare);
    insertSorted(this.byState.get(c.state) as Commitment[], c, chainCompare);
    this.stateOf.set(c.txid, c.state);
  }

  /** After an outcome record: the commitment gets the next sequence number, once. */
  onOutcome(c: Commitment, itemNumber: (o: { txid: string; vout: number }) => number): void {
    if (!c.outcome || this.outcomeSeq.has(c.txid)) return;
    const seq = this.nextSeq;
    this.nextSeq += 1;
    this.outcomeSeq.set(c.txid, seq);
    this.outcomes.push({ seq, c });
    if (c.state !== "delivered" && c.state !== "dead") return;
    const status: ItemStatus = c.state === "delivered" ? "delivered" : "withdrawn";
    for (const o of c.items) {
      const n = itemNumber(o);
      this.moveItem(n, status);
      if (status === "delivered") this.deliveredBy.set(n, c.txid);
      else this.withdrawnBy.set(n, c.txid);
    }
  }

  private moveItem(n: number, status: ItemStatus): void {
    const before = this.statusOf.get(n);
    if (before === undefined || before === status) return;
    (this.itemsByStatus.get(before) as NumberList).remove(n);
    (this.itemsByStatus.get(status) as NumberList).insert(n);
    this.statusOf.set(n, status);
  }

  cached(key: string): Record<string, unknown> | undefined {
    return this.cache.get(key);
  }

  remember(key: string, answer: Record<string, unknown>): void {
    // A handful of distinct requests between two records is the normal case; the cache is bounded regardless.
    if (this.cache.size >= 64) this.cache.clear();
    this.cache.set(key, answer);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reads

  stateCounts(): Record<CommitmentState, number> {
    const counts = {} as Record<CommitmentState, number>;
    for (const s of COMMITMENT_STATES) counts[s] = (this.byState.get(s) as Commitment[]).length;
    return counts;
  }

  itemCounts(): { total: number; inSale: number; delivered: number; withdrawn: number } {
    return {
      total: this.numbers.length,
      inSale: (this.itemsByStatus.get("in-sale") as NumberList).length,
      delivered: (this.itemsByStatus.get("delivered") as NumberList).length,
      withdrawn: (this.itemsByStatus.get("withdrawn") as NumberList).length,
    };
  }

  item(n: number): { status: ItemStatus; outcomeBy: string | null } | null {
    const status = this.statusOf.get(n);
    if (status === undefined) return null;
    const by = status === "delivered" ? this.deliveredBy.get(n) : status === "withdrawn" ? this.withdrawnBy.get(n) : undefined;
    return { status, outcomeBy: by ?? null };
  }

  seqOf(txid: string): number | undefined {
    return this.outcomeSeq.get(txid);
  }

  /**
   * Commitments matching the filters, newest first, strictly after `after` when given, at most `want` of them,
   * and how many match in all. Every step is a binary search or a walk of at most `want` rows, except the
   * templateId lookup, which walks the commitments of that one template (almost always one or two).
   */
  commitmentsPage(
    q: CommitmentsQuery,
    after: [number, number, string] | null,
    want: number,
  ): { rows: Commitment[]; total: number } {
    const probe = (h: number, index: number, txid: string): Commitment => ({ h_c: h, index, txid }) as Commitment;
    // [start, end) of a chain-sequence list within the height range.
    const bounds = (list: readonly Commitment[]): [number, number] => {
      const start = q.sinceHeight === null ? 0 : lowerBound(list, probe(q.sinceHeight, -1, ""), chainCompare);
      let end = list.length;
      if (q.untilHeight !== null) {
        end = lowerBound(list, probe(q.untilHeight, Number.MAX_SAFE_INTEGER, "f".repeat(64)), chainCompare);
      }
      return [start, Math.max(start, end)];
    };
    const heightOk = (c: Commitment): boolean =>
      (q.sinceHeight === null || c.h_c >= q.sinceHeight) && (q.untilHeight === null || c.h_c <= q.untilHeight);
    const stateOk = (c: Commitment): boolean => q.states === null || q.states.includes(c.state);

    let lists: Commitment[][];
    let total = 0;
    if (q.txid !== null) {
      const c = this.byTxid.get(q.txid);
      lists = c && heightOk(c) && stateOk(c) ? [[c]] : [];
      total = lists.length;
    } else if (q.templateId !== null) {
      lists = [(this.byTemplate.get(q.templateId) ?? []).filter((c) => heightOk(c) && stateOk(c))];
      total = lists[0].length;
    } else {
      lists = q.states === null ? [this.all] : q.states.map((st) => this.byState.get(st as CommitmentState) as Commitment[]);
      for (const list of lists) {
        const [start, end] = bounds(list);
        total += end - start;
      }
    }
    // Newest first: each head walks its list downwards from the last element in range.
    const heads = lists.map((list) => {
      const [start, end] = q.txid !== null || q.templateId !== null ? [0, list.length] : bounds(list);
      let pos = end - 1;
      if (after) {
        // the last element strictly below the key
        const i = lowerBound(list, probe(after[0], after[1], after[2]), chainCompare) - 1;
        if (i < pos) pos = i;
      }
      return { list, pos, start };
    });
    const rows: Commitment[] = [];
    while (rows.length < want) {
      let best: { list: Commitment[]; pos: number; start: number } | null = null;
      for (const h of heads) {
        if (h.pos < h.start) continue;
        if (!best || chainCompare(h.list[h.pos], best.list[best.pos]) > 0) best = h;
      }
      if (!best) break;
      rows.push(best.list[best.pos]);
      best.pos -= 1;
    }
    return { rows, total };
  }

  /** Outcomes with seq strictly above `after`, ascending, filtered by state; and how many match in all. */
  outcomesPage(q: CommitmentsQuery, after: number | null, want: number): { rows: { seq: number; c: Commitment }[]; total: number } {
    const matches = (c: Commitment): boolean => q.states === null || q.states.includes(c.state);
    let total = 0;
    for (const o of this.outcomes) if (matches(o.c)) total += 1;
    let i = 0;
    if (after !== null) i = lowerBound(this.outcomes, { seq: after + 1, c: null as unknown as Commitment }, (a, b) => a.seq - b.seq);
    const rows: { seq: number; c: Commitment }[] = [];
    for (; i < this.outcomes.length && rows.length < want; i += 1) if (matches(this.outcomes[i].c)) rows.push(this.outcomes[i]);
    return { rows, total };
  }

  /** Item numbers matching the filters, ascending, strictly above `after`; and how many match in all. */
  itemsPage(q: CommitmentsQuery, after: number | null, want: number): { rows: number[]; total: number } {
    const statuses = q.states;
    const matches = (n: number): boolean => statuses === null || statuses.includes(this.statusOf.get(n) as string);
    if (q.numbers !== null) {
      const chosen = q.numbers.filter((n) => this.statusOf.has(n) && matches(n));
      const rows = chosen.filter((n) => after === null || n > after).slice(0, want);
      return { rows, total: chosen.length };
    }
    const lists: readonly NumberList[] =
      statuses === null ? [NumberList.of(this.numbers)] : statuses.map((st) => this.itemsByStatus.get(st as ItemStatus) as NumberList);
    let total = 0;
    for (const list of lists) total += list.length;
    const heads = lists.map((list) => ({ list, pos: after === null ? 0 : list.lowerBound(after + 1) }));
    const rows: number[] = [];
    while (rows.length < want) {
      let best: { list: NumberList; pos: number } | null = null;
      for (const h of heads) {
        if (h.pos >= h.list.length) continue;
        if (!best || h.list.at(h.pos) < best.list.at(best.pos)) best = h;
      }
      if (!best) break;
      rows.push(best.list.at(best.pos));
      best.pos += 1;
    }
    return { rows, total };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Answers

/** What the answer builder reads from the engine, all in memory. */
export type CommitmentsSource = {
  index: CommitmentsIndex;
  network: string;
  scanned: { height: number; hash: string } | null;
  terms: { N: number; M: number };
  templateOf: (templateId: string) => { q: number; receiveScript: string } | null;
  itemNumberOf: (o: { txid: string; vout: number }) => number;
  outcomeOfItem: (commitmentTxid: string) => { txid: string; height: number } | null;
  /** Items held by commitments and not yet delivered or withdrawn, from the engine's own item states. */
  heldItems: () => number;
};

/** The closed set of reason codes; journal text that matches none of them is "other". */
export function reasonCodeOf(reason: string | null): ReasonCode | null {
  if (reason === null) return null;
  if (reason === "the sale stopped") return "stopped";
  if (reason === "this template already has a commitment") return "template-used";
  if (/^confirmed at \d+, after h_issue \+ E = \d+$/.test(reason)) return "late-confirm";
  if (reason === "too late to deliver before the deadline") return "too-late";
  if (/^the buyer would pass the cap of \d+$/.test(reason)) return "cap";
  if (reason === "sold out") return "sold-out";
  if (reason === "no delivery confirmed before the deadline") return "no-delivery";
  return "other";
}

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * The answer of one `commitments` request. Throws SaleRefusal (code `params` or `page-token`) for bad input.
 * Repeated identical requests between two journal records are answered from a cache.
 */
export function commitmentsAnswer(source: CommitmentsSource, params: unknown): Record<string, unknown> {
  const q = parseCommitmentsParams(params);
  const index = source.index;
  const digest = filterDigest(q);
  const key = q.pageToken === null ? null : decodePageToken(q.pageToken, q.view, digest);
  const cacheKey = JSON.stringify([q.view, q.limit, q.pageToken, q.states, q.sinceHeight, q.untilHeight, q.txid, q.templateId, q.numbers]);
  const hit = index.cached(cacheKey);
  if (hit) return hit;

  const envelope: Record<string, unknown> = {
    schema: COMMITMENTS_SCHEMA,
    view: q.view,
    network: source.network,
    version: index.recordCount,
    scanned: source.scanned === null ? null : { height: source.scanned.height, hash: source.scanned.hash },
  };

  // One row more than the limit tells whether another page follows.
  const want = q.limit + 1;
  let rows: Record<string, unknown>[] = [];
  let keys: TokenKey[] = [];
  let total = 0;
  if (q.view === "commitments") {
    const page = index.commitmentsPage(q, key as [number, number, string] | null, want);
    total = page.total;
    rows = page.rows.map((c) => commitmentRow(source, c));
    keys = page.rows.map((c) => [c.h_c, c.index, c.txid] as TokenKey);
    envelope.byState = index.stateCounts();
  } else if (q.view === "outcomes") {
    const page = index.outcomesPage(q, key as number | null, want);
    total = page.total;
    rows = page.rows.map(({ seq, c }) => ({
      seq,
      txid: c.txid,
      outcome: c.state as Outcome,
      q: source.templateOf(c.templateId)?.q ?? 0,
      count: c.items.length,
      outcomeTxid: c.outcome?.txid ?? null,
      outcomeHeight: c.outcome?.height ?? null,
    }));
    keys = page.rows.map(({ seq }) => seq);
  } else {
    const page = index.itemsPage(q, key as number | null, want);
    total = page.total;
    rows = page.rows.map((n) => {
      const info = index.item(n) as { status: ItemStatus; outcomeBy: string | null };
      const outcome = info.outcomeBy !== null ? source.outcomeOfItem(info.outcomeBy) : null;
      return {
        n,
        status: info.status,
        deliveryTxid: info.status === "delivered" ? (outcome?.txid ?? null) : null,
        outcomeHeight: info.status === "in-sale" ? null : (outcome?.height ?? null),
      };
    });
    keys = page.rows.map((n) => n);
    const counts = index.itemCounts();
    const held = source.heldItems();
    envelope.counts = { total: counts.total, free: counts.inSale - held, held, delivered: counts.delivered, withdrawn: counts.withdrawn };
  }

  const more = rows.length > q.limit;
  rows = rows.slice(0, q.limit);
  keys = keys.slice(0, q.limit);

  // Size cap: drop rows from the end until the serialized answer fits; the page token then continues after the
  // last row kept. A single row always fits (q_max is at most 10,000 item numbers).
  const build = (count: number, follows: boolean): Record<string, unknown> => ({
    ...envelope,
    total,
    nextPageToken: follows && count > 0 ? encodePageToken(q.view, digest, keys[count - 1]) : follows ? q.pageToken : null,
    rows: rows.slice(0, count),
  });
  let count = rows.length;
  let answer = build(count, more || false);
  while (count > 1 && bytesOf(answer) > MAX_ANSWER_BYTES) {
    count -= 1;
    answer = build(count, true);
  }
  if (bytesOf(answer) > MAX_ANSWER_BYTES) throw new SaleRefusal("internal", "The signer could not handle this request.");
  index.remember(cacheKey, answer);
  return answer;
}

function commitmentRow(source: CommitmentsSource, c: Commitment): Record<string, unknown> {
  const t = source.templateOf(c.templateId);
  const delivered = c.state === "delivered";
  return {
    txid: c.txid,
    templateId: c.templateId,
    state: c.state,
    reasonCode: reasonCodeOf(c.reason),
    q: t?.q ?? 0,
    count: c.items.length,
    hC: c.h_c,
    index: c.index,
    receiveScript: t?.receiveScript ?? "",
    // Only once delivered: an assignment not yet on chain would show which items come next (§8.4).
    items: delivered ? c.items.map((o) => source.itemNumberOf(o)) : [],
    deliveryTxid: delivered ? (c.outcome?.txid ?? null) : null,
    refundTxid: (c.state === "refunded" || c.state === "dead") ? (c.outcome?.txid ?? null) : null,
    outcomeHeight: c.outcome?.height ?? null,
    sent: Object.keys(c.sent).length > 0,
    deliveryDeadline: c.h_c + source.terms.N - source.terms.M - 2,
    refundLaterFrom: c.h_c + source.terms.N,
  };
}
