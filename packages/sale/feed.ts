// SPDX-License-Identifier: Apache-2.0

/**
 * The public template feed of a committed purchase (PINS-6 §6.2.5), format `pins-sale-feed/1`.
 *
 * PINS-6 requires the feed to be public and append-only and leaves its format to the issuer. This is the format of
 * this repository. It is not a P2MR Inscription and no indexer reads it. `feed.schema.json` describes the same document
 * as a JSON Schema; `validateFeed` below is the check buyer software runs, and it is stricter than the schema (hashes,
 * order, the terms rules).
 *
 * The document is `{ "schema": "pins-sale-feed/1", "entries": [...] }`. Entry 0 is the sale terms. Every later entry
 * is a template or, at most once and last, `sale stopped`. Each entry carries `seq` (its index), `prev` (the `hash` of
 * the entry before it, or null for entry 0) and `hash`, the SHA-256 of the canonical JSON of the entry without its
 * `hash` member. A reader that kept `(length, hash of the last entry)` from an earlier read checks that a new read
 * extends it (`checkFeedExtends`): no entry was changed, removed or reordered.
 *
 * Canonical JSON: objects with their members sorted by name (UTF-16 code units, as `Array.prototype.sort`), no
 * white space, strings as `JSON.stringify` writes them, and only strings, safe integers, null, arrays and objects.
 * Amounts in bits are decimal strings, so no reader turns them into floating-point numbers.
 */
import {
  checkTemplate,
  checkTerms,
  fromHex,
  itemScript,
  sameBytes,
  toHex,
  type Problem,
  type SaleTerms,
  type Template,
} from "./committed.ts";
import { sha256Text } from "./sha256.ts";

export const FEED_SCHEMA = "pins-sale-feed/1";
export type Network = "mainnet" | "testnet4" | "regtest";

export type FeedTerms = {
  procedure: 2;
  network: Network;
  /** The collection's Merkle root (PINS-5), hex. */
  collection_root: string;
  price_bits: string;
  v_U: string;
  R_v: string;
  K_hot: string;
  K_cold: string;
  /** `S_item`, from `K_hot` and `K_cold`; a reader recomputes it. */
  S_item: string;
  PAD: string;
  q_max: number;
  cap: number | null;
  d: number;
  N: number;
  M: number;
  B: number;
  E: number;
};

export type FeedTemplate = {
  template_id: string;
  q: number;
  R_r: string;
  R_b: string;
  h_issue: number;
  F_1: string;
  f_P: string;
  f_F: string;
  H_r: string;
};

type Chain = { seq: number; prev: string | null; hash: string };
export type TermsEntry = Chain & { kind: "terms"; terms: FeedTerms };
export type TemplateEntry = Chain & { kind: "template"; template: FeedTemplate };
export type StoppedEntry = Chain & { kind: "sale stopped"; height: number };
export type FeedEntry = TermsEntry | TemplateEntry | StoppedEntry;
export type Feed = { schema: typeof FEED_SCHEMA; entries: FeedEntry[] };

type Json = string | number | null | Json[] | { [key: string]: Json };

/** The canonical JSON text of a value (see the file comment). Throws on any other kind of value. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonical JSON allows safe integers only");
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as object).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  throw new TypeError(`canonical JSON does not allow ${typeof value}`);
}

/** The `hash` of an entry: SHA-256 of the canonical JSON of the entry without `hash`. */
export function entryHash(entry: Omit<FeedEntry, "hash"> | FeedEntry): string {
  const { hash: _hash, ...rest } = entry as FeedEntry;
  return toHex(sha256Text(canonicalJson(rest as Json)));
}

const HEX32 = /^[0-9a-f]{64}$/;
const SCRIPT = /^5220[0-9a-f]{64}$/;
const BITS = /^(0|[1-9][0-9]{0,15})$/;
const MAX_BITS = 2_100_000_000_000_000n;

function bitsOf(value: unknown): bigint | null {
  if (typeof value !== "string" || !BITS.test(value)) return null;
  const bits = BigInt(value);
  return bits <= MAX_BITS ? bits : null;
}

const isInt = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const have = Object.keys(value).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((key, i) => key === want[i]);
}

const TERMS_KEYS = ["procedure", "network", "collection_root", "price_bits", "v_U", "R_v", "K_hot", "K_cold", "S_item", "PAD", "q_max", "cap", "d", "N", "M", "B", "E"] as const;
const TEMPLATE_KEYS = ["template_id", "q", "R_r", "R_b", "h_issue", "F_1", "f_P", "f_F", "H_r"] as const;

/** The sale terms of a feed entry, in the form `committed.ts` uses. Throws when they are malformed. */
export function termsOf(feedTerms: FeedTerms): SaleTerms {
  const problems = feedTermsProblems(feedTerms);
  if (problems.length > 0) throw new Error(problems.map((problem) => problem.message).join("; "));
  return {
    price_bits: BigInt(feedTerms.price_bits),
    v_U: BigInt(feedTerms.v_U),
    R_v: fromHex(feedTerms.R_v),
    K_hot: fromHex(feedTerms.K_hot),
    K_cold: fromHex(feedTerms.K_cold),
    PAD: BigInt(feedTerms.PAD),
    q_max: feedTerms.q_max,
    cap: feedTerms.cap,
    d: feedTerms.d,
    N: feedTerms.N,
    M: feedTerms.M,
    B: feedTerms.B,
    E: feedTerms.E,
  };
}

/** A template entry in the form `committed.ts` uses. Throws when it is malformed. */
export function templateOf(feedTemplate: FeedTemplate): Template {
  const problems = feedTemplateProblems(feedTemplate);
  if (problems.length > 0) throw new Error(problems.map((problem) => problem.message).join("; "));
  return {
    template_id: fromHex(feedTemplate.template_id),
    q: feedTemplate.q,
    R_r: fromHex(feedTemplate.R_r),
    R_b: fromHex(feedTemplate.R_b),
    h_issue: feedTemplate.h_issue,
    F_1: BigInt(feedTemplate.F_1),
    f_P: BigInt(feedTemplate.f_P),
    f_F: BigInt(feedTemplate.f_F),
    H_r: fromHex(feedTemplate.H_r),
  };
}

/** The feed forms of terms and of a template, for the issuer that writes the feed. */
export function feedTermsOf(terms: SaleTerms, network: Network, collectionRoot: Uint8Array): FeedTerms {
  return {
    procedure: 2,
    network,
    collection_root: toHex(collectionRoot),
    price_bits: terms.price_bits.toString(),
    v_U: terms.v_U.toString(),
    R_v: toHex(terms.R_v),
    K_hot: toHex(terms.K_hot),
    K_cold: toHex(terms.K_cold),
    S_item: toHex(itemScript(terms.K_hot, terms.K_cold).script),
    PAD: terms.PAD.toString(),
    q_max: terms.q_max,
    cap: terms.cap,
    d: terms.d,
    N: terms.N,
    M: terms.M,
    B: terms.B,
    E: terms.E,
  };
}

export function feedTemplateOf(template: Template): FeedTemplate {
  return {
    template_id: toHex(template.template_id),
    q: template.q,
    R_r: toHex(template.R_r),
    R_b: toHex(template.R_b),
    h_issue: template.h_issue,
    F_1: template.F_1.toString(),
    f_P: template.f_P.toString(),
    f_F: template.f_F.toString(),
    H_r: toHex(template.H_r),
  };
}

function feedTermsProblems(value: unknown): Problem[] {
  const problems: Problem[] = [];
  const problem = (message: string): void => {
    problems.push({ code: "terms", message });
  };
  if (!exactKeys(value, TERMS_KEYS)) return [{ code: "terms", message: `the terms must have exactly the members ${TERMS_KEYS.join(", ")}` }];
  if (value.procedure !== 2) problem("procedure must be 2");
  if (value.network !== "mainnet" && value.network !== "testnet4" && value.network !== "regtest") problem("network must be mainnet, testnet4 or regtest");
  if (typeof value.collection_root !== "string" || !HEX32.test(value.collection_root)) problem("collection_root must be 32 bytes of lowercase hex");
  for (const key of ["price_bits", "v_U", "PAD"] as const) if (bitsOf(value[key]) === null) problem(`${key} must be a decimal string of bits`);
  if (typeof value.R_v !== "string" || !SCRIPT.test(value.R_v)) problem("R_v must be a P2MR script");
  for (const key of ["K_hot", "K_cold"] as const) if (typeof value[key] !== "string" || !HEX32.test(value[key] as string)) problem(`${key} must be 32 bytes of lowercase hex`);
  if (typeof value.S_item !== "string" || !SCRIPT.test(value.S_item)) problem("S_item must be a P2MR script");
  if (!isInt(value.q_max, 1, 10_000)) problem("q_max must be an integer of at least 1");
  if (value.cap !== null && !isInt(value.cap, 1, 1_000_000)) problem("cap must be a positive integer or null");
  for (const key of ["d", "N", "M", "B", "E"] as const) if (!isInt(value[key], 1, 65_535)) problem(`${key} must be an integer of 1 to 65,535`);
  if (problems.length > 0) return problems;
  const terms = value as unknown as FeedTerms;
  const parsed: SaleTerms = {
    price_bits: BigInt(terms.price_bits),
    v_U: BigInt(terms.v_U),
    R_v: fromHex(terms.R_v),
    K_hot: fromHex(terms.K_hot),
    K_cold: fromHex(terms.K_cold),
    PAD: BigInt(terms.PAD),
    q_max: terms.q_max,
    cap: terms.cap,
    d: terms.d,
    N: terms.N,
    M: terms.M,
    B: terms.B,
    E: terms.E,
  };
  for (const entry of checkTerms(parsed)) problems.push({ code: "terms", message: entry.message });
  if (problems.length === 0 && !sameBytes(fromHex(terms.S_item), itemScript(parsed.K_hot, parsed.K_cold).script)) problem("S_item is not the item script of K_hot and K_cold");
  return problems;
}

function feedTemplateProblems(value: unknown): Problem[] {
  const problems: Problem[] = [];
  const problem = (message: string): void => {
    problems.push({ code: "template", message });
  };
  if (!exactKeys(value, TEMPLATE_KEYS)) return [{ code: "template", message: `a template must have exactly the members ${TEMPLATE_KEYS.join(", ")}` }];
  if (typeof value.template_id !== "string" || !HEX32.test(value.template_id)) problem("template_id must be 32 bytes of lowercase hex");
  if (!isInt(value.q, 1, 10_000)) problem("q must be a positive integer");
  for (const key of ["R_r", "R_b"] as const) if (typeof value[key] !== "string" || !SCRIPT.test(value[key] as string)) problem(`${key} must be a P2MR script`);
  if (!isInt(value.h_issue, 0, 100_000_000)) problem("h_issue must be a block height");
  for (const key of ["F_1", "f_P", "f_F"] as const) if (bitsOf(value[key]) === null) problem(`${key} must be a decimal string of bits`);
  if (typeof value.H_r !== "string" || !HEX32.test(value.H_r)) problem("H_r must be 32 bytes of lowercase hex");
  return problems;
}

export type FeedReport = {
  ok: boolean;
  problems: Problem[];
  terms: FeedTerms | null;
  /** The templates by `template_id`. */
  templates: Map<string, TemplateEntry>;
  stopped: StoppedEntry | null;
  /** `hash` of the last entry, or null for an empty feed. */
  head: string | null;
  length: number;
};

/** What the entries read so far established; one entry is checked against it. */
type FeedState = { terms: FeedTerms | null; parsedTerms: SaleTerms | null; templates: Map<string, TemplateEntry>; stopped: StoppedEntry | null };

/** The checks of one entry at `index`, after an entry whose hash is `prevHash` (null for entry 0). Updates `state`. */
function entryProblems(state: FeedState, index: number, raw: unknown, prevHash: unknown, options: { strict?: boolean }): Problem[] {
  const problems: Problem[] = [];
  const at = `entry ${index}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [{ code: "shape", message: `${at} is not an object` }];
  const entry = raw as Record<string, unknown>;
  if (entry.seq !== index) problems.push({ code: "seq", message: `${at} has seq ${String(entry.seq)}` });
  if (entry.prev !== prevHash) problems.push({ code: "chain", message: `${at} does not name the hash of the entry before it` });
  if (typeof entry.hash !== "string" || !HEX32.test(entry.hash)) problems.push({ code: "hash", message: `${at} has no hash` });
  else {
    let computed: string | null = null;
    try {
      computed = entryHash(entry as unknown as FeedEntry);
    } catch (error) {
      problems.push({ code: "canonical", message: `${at}: ${(error as Error).message}` });
    }
    if (computed !== null && computed !== entry.hash) problems.push({ code: "hash", message: `${at} has a hash that is not the hash of its content` });
  }
  if (state.stopped) problems.push({ code: "after-stop", message: `${at} comes after the sale stopped entry` });
  if (index === 0) {
    if (!exactKeys(entry, ["seq", "prev", "hash", "kind", "terms"]) || entry.kind !== "terms") {
      problems.push({ code: "terms", message: "entry 0 must be the terms, with exactly seq, prev, hash, kind and terms" });
      return problems;
    }
    const termProblems = feedTermsProblems(entry.terms);
    problems.push(...termProblems);
    if (termProblems.length === 0) {
      state.terms = entry.terms as FeedTerms;
      state.parsedTerms = termsOf(state.terms);
    }
    return problems;
  }
  if (entry.kind === "template") {
    if (!exactKeys(entry, ["seq", "prev", "hash", "kind", "template"])) {
      problems.push({ code: "template", message: `${at} must have exactly seq, prev, hash, kind and template` });
      return problems;
    }
    const templateProblems = feedTemplateProblems(entry.template).map((problem) => ({ ...problem, message: `${at}: ${problem.message}` }));
    problems.push(...templateProblems);
    if (templateProblems.length > 0) return problems;
    const template = entry.template as FeedTemplate;
    if (state.templates.has(template.template_id)) problems.push({ code: "duplicate", message: `${at} repeats template_id ${template.template_id}` });
    state.templates.set(template.template_id, entry as unknown as TemplateEntry);
    if (state.parsedTerms) {
      if (template.q > state.parsedTerms.q_max) problems.push({ code: "template", message: `${at}: q is over q_max` });
      else if (options.strict) for (const problem of checkTemplate(state.parsedTerms, templateOf(template))) problems.push({ code: problem.code, message: `${at}: ${problem.message}` });
    }
    return problems;
  }
  if (entry.kind === "sale stopped") {
    if (!exactKeys(entry, ["seq", "prev", "hash", "kind", "height"]) || !isInt(entry.height, 0, 100_000_000)) {
      problems.push({ code: "stopped", message: `${at} must have exactly seq, prev, hash, kind and a height` });
      return problems;
    }
    state.stopped = entry as unknown as StoppedEntry;
    return problems;
  }
  problems.push({ code: "kind", message: `${at} has an unknown kind` });
  return problems;
}

/**
 * Checks a feed document: its shape, the chain of hashes, entry 0 the terms (and the terms rules of §6.2.2), every
 * other entry a template (shape, `q ≤ q_max`, a `template_id` used once) or a last `sale stopped`. With `strict`,
 * every template is also checked against the fee and script rules of §6.2.5 and §6.2.7 (`checkTemplate`).
 */
export function validateFeed(document: unknown, options: { strict?: boolean } = {}): FeedReport {
  const problems: Problem[] = [];
  const state: FeedState = { terms: null, parsedTerms: null, templates: new Map(), stopped: null };
  let entries: FeedEntry[] = [];
  const report = (): FeedReport => ({
    ok: problems.length === 0,
    problems,
    terms: problems.length === 0 ? state.terms : null,
    templates: state.templates,
    stopped: state.stopped,
    head: entries.length > 0 && typeof entries[entries.length - 1]?.hash === "string" ? entries[entries.length - 1].hash : null,
    length: entries.length,
  });
  if (!exactKeys(document, ["schema", "entries"])) {
    problems.push({ code: "shape", message: "a feed is an object with exactly the members schema and entries" });
    return report();
  }
  if (document.schema !== FEED_SCHEMA) problems.push({ code: "schema", message: `schema must be ${FEED_SCHEMA}` });
  if (!Array.isArray(document.entries) || document.entries.length === 0) {
    problems.push({ code: "shape", message: "entries must be a non-empty array" });
    return report();
  }
  entries = document.entries as FeedEntry[];
  for (const [index, raw] of (document.entries as unknown[]).entries()) {
    const prevHash = index === 0 ? null : (document.entries as Record<string, unknown>[])[index - 1]?.hash;
    problems.push(...entryProblems(state, index, raw, prevHash, options));
  }
  return report();
}

/**
 * The report of a valid feed (`report`, ok) extended by one more entry, checking only that entry: the same checks
 * `validateFeed` makes of it, in O(1) rather than O(length). `report` is not changed; a new one is returned.
 */
export function extendReport(report: FeedReport, entry: unknown, options: { strict?: boolean } = {}): FeedReport {
  if (!report.ok || report.length === 0) throw new Error("extendReport takes the report of a valid, non-empty feed");
  const state: FeedState = { terms: report.terms, parsedTerms: parsedTermsOf(report.terms), templates: new Map(report.templates), stopped: report.stopped };
  const problems = entryProblems(state, report.length, entry, report.head, options);
  const ok = problems.length === 0;
  // A refused entry is not part of the feed: the report keeps the earlier length, head, templates and stop.
  if (!ok) return { ok, problems, terms: null, templates: report.templates, stopped: report.stopped, head: report.head, length: report.length };
  return { ok, problems, terms: state.terms, templates: state.templates, stopped: state.stopped, head: (entry as FeedEntry).hash, length: report.length + 1 };
}

/** The parsed terms of a report's terms entry, parsed once per terms object. */
const parsedTerms = new WeakMap<FeedTerms, SaleTerms>();
function parsedTermsOf(terms: FeedTerms | null): SaleTerms | null {
  if (!terms) return null;
  let parsed = parsedTerms.get(terms);
  if (!parsed) {
    parsed = termsOf(terms);
    parsedTerms.set(terms, parsed);
  }
  return parsed;
}

/**
 * Like `extendReport`, but changes `report` itself instead of copying its templates map, so an issuer that appends
 * many entries pays O(1) per entry in time and memory. The entry is checked against the report first; only a valid
 * entry changes the report (one more template or the stop, `head` and `length`). Returns the entry's problems, empty
 * when it was applied; on any problem `report` is left exactly as it was.
 */
export function extendReportInPlace(report: FeedReport, entry: unknown, options: { strict?: boolean } = {}): Problem[] {
  if (!report.ok || report.length === 0) throw new Error("extendReportInPlace takes the report of a valid, non-empty feed");
  const added = new Map<string, TemplateEntry>();
  // The checks only ask whether a template_id is known and record the new one: an overlay, so nothing is copied.
  const templates = {
    has: (id: string) => report.templates.has(id) || added.has(id),
    set: (id: string, value: TemplateEntry) => {
      added.set(id, value);
      return templates;
    },
  } as unknown as Map<string, TemplateEntry>;
  const state: FeedState = { terms: report.terms, parsedTerms: parsedTermsOf(report.terms), templates, stopped: report.stopped };
  const problems = entryProblems(state, report.length, entry, report.head, options);
  if (problems.length > 0) return problems;
  for (const [id, value] of added) report.templates.set(id, value);
  report.stopped = state.stopped;
  report.head = (entry as FeedEntry).hash;
  report.length += 1;
  return [];
}

/**
 * Append-only check: `document` must be a valid feed that still holds the `length` entries of an earlier read, the
 * last of them with hash `head`. Because each entry names the hash of the one before it, an unchanged `head` means
 * no earlier entry was changed, removed or reordered.
 */
export function feedExtends(earlier: { length: number; head: string | null }, document: unknown): Problem[] {
  const report = validateFeed(document);
  if (!report.ok) return [{ code: "feed", message: "the feed is not valid" }, ...report.problems];
  if (report.length < earlier.length) return [{ code: "shrunk", message: `the feed has ${report.length} entries, fewer than the ${earlier.length} read before` }];
  if (earlier.length === 0) return [];
  if ((document as Feed).entries[earlier.length - 1].hash !== earlier.head) return [{ code: "rewritten", message: "an entry read before was changed or removed: the feed is not append-only" }];
  return [];
}

/** Appends one entry, setting `seq`, `prev` and `hash`. For the issuer that writes the feed. */
export function appendEntry(feed: Feed, body: { kind: "terms"; terms: FeedTerms } | { kind: "template"; template: FeedTemplate } | { kind: "sale stopped"; height: number }): FeedEntry {
  const seq = feed.entries.length;
  const prev = seq === 0 ? null : feed.entries[seq - 1].hash;
  const partial = { seq, prev, ...body } as Omit<FeedEntry, "hash">;
  const entry = { ...partial, hash: entryHash(partial) } as FeedEntry;
  feed.entries.push(entry);
  return entry;
}

export function emptyFeed(): Feed {
  return { schema: FEED_SCHEMA, entries: [] };
}
