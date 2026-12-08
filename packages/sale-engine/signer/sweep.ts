// SPDX-License-Identifier: Apache-2.0

/**
 * The unsold sweep's evidence (PINS-6 §6.2.4 item 8, PINS-5 §8.5): proof, from the journal and the chain, that the
 * sale is over and no item can still move through `L_sale`, and the list of items to sweep. Collection-agnostic.
 *
 * Online (`cli.ts sweep-check`, no key, signer stopped): `journalEvidence` reads the journal and the feed,
 * `collectSweepBundle` adds the chain (the signer's own node) and the indexer, and the bundle is written only when
 * `bundleProblems` finds nothing. Offline (`setup/setup.ts sweep`): `bundleProblems` runs again on the same
 * bundle before anything is signed. Any doubt is a problem; there is no override.
 *
 * Integrity: sweep-check prints the bundle's sha256, and the offline step refuses a bundle
 * whose bytes do not hash to the `--bundle-sha256` the operator copies from that output by a separate channel. The
 * bundle's network and collection root must be the feed's. The bundle carries the journal's length and hash at the
 * check (`journal`); the offline sweep ledger (`SweepLedger`) refuses a bundle seen before, a journal older than one
 * already swept from or rewritten since, and any item already swept, so nothing is signed twice.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hexToBytes } from "@qbit-oss/protocol";
import { parseRecord, unsoldAddressScript } from "../../inscriber/records.ts";
import { toHex } from "../../sale/committed.ts";
import type { FeedTerms } from "../../sale/feed.ts";
import type { FeedStore } from "./feed-store.ts";
import type { JournalRecord } from "./journal.ts";
import type { Item } from "./engine.ts";
import { saleRecordOf } from "./operator.ts";

export const SWEEP_BUNDLE_SCHEMA = "pins-sale-sweep-bundle/1";
/** Confirmations every decisive spend and the unsold-address record need (refuse below). */
export const SWEEP_MIN_CONFIRMATIONS = 6;

export type OutputFact = { unspent: boolean | null; value: string | null; script: string | null; offsets: string[] | null; confirmations: number | null };
export type FundingRef = { outpoint: string; value: string };

export type SweepBundle = {
  schema: typeof SWEEP_BUNDLE_SCHEMA;
  network: "mainnet" | "testnet4" | "regtest";
  collectionRoot: string;
  /** sha256 of feed.json as stored; the offline step must be given the same file. */
  feedSha256: string;
  /** The journal at the check: its number of records and the sha256 of the whole file. */
  journal: { records: number; sha256: string };
  K_cold: string;
  S_item: string;
  v_U: string;
  minConfirmations: number;
  tip: number;
  /** The journal: where the sale stopped, how far the signer read, and the hash it read there. */
  stoppedAt: number;
  scanned: number;
  scannedHash: string;
  /** The node's hash at `scanned` (must equal `scannedHash`: same chain, no reorganization). */
  chainHashAtScanned: string;
  /** Every commitment the signer saw, with its journaled outcome and the chain state of C_p (vout 0) and C_f (vout 1). */
  commitments: { txid: string; outcome: string; spend: string; height: number; paymentSpent: boolean | null; feeSpent: boolean | null }[];
  /** Items the journal says were delivered; each must be spent on chain. */
  delivered: { number: number; outpoint: string; unspent: boolean | null }[];
  /** Items still at S_item by the journal: the sweep. */
  unsold: { number: number; outpoint: string; status: "unsold" | "freed" }[];
  unsoldAddress: {
    configured: string;
    inscription: string;
    record: { createdHeight: number; flags: string[]; fields: { tag: number; value: string }[] } | null;
    indexerTip: { height: number; hash: string } | null;
    chainHashAtIndexerTip: string | null;
  };
  funding: FundingRef[];
  /** Node and indexer facts of every unsold item and funding coin (the migration's facts format). */
  facts: Record<string, OutputFact>;
};

/** The journal, read without writing. A torn or unreadable line is doubt: the signer must be started once to repair it. */
export function readJournalStrict(path: string): JournalRecord[] {
  const text = readFileSync(path, "utf8");
  if (text.length > 0 && !text.endsWith("\n")) throw new Error("the journal's last line is torn: start the signer once so it drops it, stop it, then run sweep-check again");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line) as JournalRecord;
      } catch {
        throw new Error(`journal line ${i + 1} is unreadable`);
      }
    });
}

export type JournalEvidence = Pick<SweepBundle, "stoppedAt" | "scanned" | "scannedHash" | "unsold"> & {
  commitments: { txid: string; outcome: string; spend: string; height: number }[];
  delivered: { number: number; outpoint: string }[];
};

/** What the journal proves, or every reason it does not prove the sale is over. */
export function journalEvidence(records: readonly JournalRecord[], feed: FeedStore, items: readonly Item[]): { evidence: JournalEvidence | null; problems: string[] } {
  const problems: string[] = [];
  const stops = records.filter((r) => r.kind === "stopped");
  const feedStop = feed.state.stopped;
  if (stops.length === 0) problems.push("the journal has no 'stopped' record: run the kill switch (cli.ts stop) to end the sale first, also after a sell-out");
  if (!feedStop) problems.push("the feed has no 'sale stopped' entry");
  if (stops.length > 0 && feedStop && stops.some((s) => s.height !== feedStop.height)) problems.push("the journal's stop height is not the feed's");
  let halted = false;
  for (const r of records) {
    if (r.kind === "halt") halted = true;
    if (r.kind === "resume") halted = false;
  }
  if (halted) problems.push("the signer is halted: review and resume (cli.ts resume) before the sweep");
  let scanned = -1;
  let scannedHash = "";
  for (const r of records)
    if (r.kind === "block") {
      scanned = r.height as number;
      scannedHash = r.hash as string;
    }
  const stoppedAt = stops.length > 0 ? (stops.at(-1)?.height as number) : -1;
  if (scanned < stoppedAt) problems.push(`the signer read the chain only to block ${scanned}, before the stop at ${stoppedAt}: start it until it has read past the stop`);
  let record;
  try {
    ({ record } = saleRecordOf(records, feed, items, false));
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "the sale record is not ready");
  }
  // Refunds now the signer decided must have confirmed too: an open commitment is a buyer still waiting.
  const outcomes = new Map<string, JournalRecord>();
  for (const r of records) if (r.kind === "outcome") outcomes.set(r.txid as string, r);
  const commitments: JournalEvidence["commitments"] = [];
  for (const r of records)
    if (r.kind === "commitment") {
      const o = outcomes.get(r.txid as string);
      if (!o) problems.push(`commitment ${String(r.txid)} has no outcome yet`);
      else commitments.push({ txid: r.txid as string, outcome: o.outcome as string, spend: o.spend as string, height: o.height as number });
    }
  if (problems.length > 0 || !record) return { evidence: null, problems };
  const byNumber = new Map(items.map((item) => [item.number, `${item.txid}:${item.vout}`]));
  const deliveredNumbers = record.assignments.filter((a) => a.outcome === "delivered").flatMap((a) => a.items);
  return {
    evidence: {
      stoppedAt,
      scanned,
      scannedHash,
      commitments,
      delivered: deliveredNumbers.sort((a, b) => a - b).map((n) => ({ number: n, outpoint: byNumber.get(n) as string })),
      unsold: record.swept
        .map((s) => ({ number: s.item, outpoint: byNumber.get(s.item) as string, status: s.status as "unsold" | "freed" }))
        .sort((a, b) => a.number - b.number),
    },
    problems: [],
  };
}

/** The unsold-address record's field 5, by the rule of the reference indexer (not a reinscription, not opaque). */
function recordBytes(record: NonNullable<SweepBundle["unsoldAddress"]["record"]>): Uint8Array | null {
  if (record.flags.includes("reinscription") || record.flags.includes("opaque")) return null;
  const field = record.fields.find((f) => f.tag === 5);
  if (!field || !/^([0-9a-f]{2})+$/.test(field.value)) return null;
  const bytes = hexToBytes(field.value);
  return bytes[0] === 0xa3 ? bytes : null;
}

/** Every reason the bundle does not allow the sweep; empty when it does. Pure: the offline step runs it again. */
export function bundleProblems(b: SweepBundle): string[] {
  const p: string[] = [];
  if (b.schema !== SWEEP_BUNDLE_SCHEMA) return [`not a ${SWEEP_BUNDLE_SCHEMA} bundle`];
  const min = Math.max(SWEEP_MIN_CONFIRMATIONS, b.minConfirmations);
  const deep = (height: number): boolean => b.tip - height + 1 >= min;
  if (!/^5220[0-9a-f]{64}$/.test(b.S_item)) p.push("S_item is not a P2MR script");
  if (b.scanned < b.stoppedAt) p.push("the journal was not read past the stop");
  if (b.chainHashAtScanned !== b.scannedHash) p.push(`the node's block ${b.scanned} is not the one the signer read: a reorganization; restart the signer and check again`);
  if (!deep(b.stoppedAt)) p.push(`the stop at block ${b.stoppedAt} has fewer than ${min} confirmations`);
  for (const c of b.commitments) {
    if (!["delivered", "refunded", "dead"].includes(c.outcome)) p.push(`commitment ${c.txid}: unknown outcome ${c.outcome}`);
    if (!deep(c.height)) p.push(`commitment ${c.txid}: its ${c.outcome} at block ${c.height} has fewer than ${min} confirmations`);
    // A delivery spends both C_p and C_f: once either is spent, no delivery can ever confirm.
    if (c.paymentSpent !== true && c.feeSpent !== true) p.push(`commitment ${c.txid}: neither C_p nor C_f is known spent on chain`);
  }
  for (const d of b.delivered) if (d.unspent !== false) p.push(`item ${d.number} is delivered by the journal but ${d.unspent === null ? "unknown" : "unspent"} on chain`);
  if (!Number.isSafeInteger(b.journal?.records) || b.journal.records < 1 || !/^[0-9a-f]{64}$/.test(b.journal?.sha256 ?? "")) p.push("the bundle has no journal marker (length and hash)");
  const fundingSeen = new Set<string>();
  for (const f of b.funding) {
    if (fundingSeen.has(f.outpoint)) p.push(`funding coin ${f.outpoint} is listed twice: each sweep transaction needs its own coin`);
    fundingSeen.add(f.outpoint);
    // a funding coin needs the same depth as every decisive spend.
    const conf = b.facts[f.outpoint]?.confirmations ?? null;
    if (conf === null || conf < min) p.push(`funding coin ${f.outpoint} has ${conf ?? "unknown"} confirmations, fewer than ${min}`);
  }
  const numbers = new Set<number>();
  for (const u of [...b.unsold, ...b.delivered]) {
    if (numbers.has(u.number)) p.push(`item ${u.number} is listed twice`);
    numbers.add(u.number);
  }
  for (const u of b.unsold) {
    const f = b.facts[u.outpoint];
    if (!f) p.push(`item ${u.number} (${u.outpoint}) has no chain facts`);
    else {
      if (f.unspent !== true) p.push(`item ${u.number} (${u.outpoint}) is not unspent on chain`);
      if (f.script !== b.S_item) p.push(`item ${u.number} (${u.outpoint}) is not at S_item`);
      if (f.value !== b.v_U) p.push(`item ${u.number} (${u.outpoint}) does not hold v_U bits`);
      if (!f.offsets || f.offsets.length !== 1 || f.offsets[0] !== "0") p.push(`item ${u.number} (${u.outpoint}) does not carry exactly one inscribed bit at offset 0`);
    }
  }
  // The unsold address: configured, and exactly the one the collection's pins-unsold-address/1 record names, confirmed.
  const ua = b.unsoldAddress;
  let script: Uint8Array | null = null;
  try {
    script = unsoldAddressScript(ua.configured, b.network);
  } catch (error) {
    p.push(`the configured unsold address is not a P2MR address of ${b.network}: ${error instanceof Error ? error.message : ""}`);
  }
  if (script && toHex(script) === b.S_item) p.push("the unsold address is S_item");
  if (!ua.record) p.push(`the pins-unsold-address/1 record ${ua.inscription} is not indexed`);
  else {
    const bytes = recordBytes(ua.record);
    const parsed = bytes ? parseRecord(bytes) : null;
    if (!parsed || parsed.kind !== "unsold-address") p.push(`${ua.inscription} is not a pins-unsold-address/1 record`);
    else {
      if (parsed.root !== b.collectionRoot) p.push(`the pins-unsold-address/1 record names root ${parsed.root}, not the collection's ${b.collectionRoot}`);
      if (parsed.address !== ua.configured) p.push(`the pins-unsold-address/1 record names ${parsed.address}, not the configured ${ua.configured}`);
    }
    if (!deep(ua.record.createdHeight)) p.push(`the pins-unsold-address/1 record (block ${ua.record.createdHeight}) has fewer than ${min} confirmations`);
    // The unsold-address record comes from the indexer: it must say its tip, be at the node's tip and name the node's
    // block there (the same rule as the inscribed-bit facts). A lagging indexer could still show a record that a newer
    // one replaced. The chain reads are stored in the bundle, so the offline step checks the same rule on its own.
    const tip = ua.indexerTip;
    const problem =
      !tip || !Number.isSafeInteger(tip.height) || !/^[0-9a-f]{64}$/.test(tip.hash)
        ? "the indexer did not say which tip it answered at"
        : tip.height < b.tip
          ? `the indexer is at block ${tip.height}, behind the node's tip ${b.tip}`
          : ua.chainHashAtIndexerTip === null
            ? `the node has no block at the indexer's tip ${tip.height}`
            : ua.chainHashAtIndexerTip !== tip.hash
              ? "the indexer is not on the node's chain"
              : null;
    if (problem) p.push(`the pins-unsold-address/1 record: ${problem}`);
  }
  return p;
}

/**
 * Why an indexer answer read at `tip` (its `x-indexed-tip`) cannot be trusted for the inscribed-bit preflight, or
 * null. The indexer must say its tip, be at least at the node's tip `nodeTip`, and name a block hash at that height
 * that the node has on its own chain. Fails closed: a missing header, a lagging indexer, another chain, or a block
 * the node does not know (a node that is behind the indexer) all refuse.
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

/** sha256 of a file, hex. */
export const fileSha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** sha256 of bytes or text, hex: the bundle's digest as printed by sweep-check and required offline. */
export const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** The bundle as written by sweep-check: its exact bytes are what `--bundle-sha256` names. */
export const bundleText = (bundle: SweepBundle): string => `${JSON.stringify(bundle, null, 1)}\n`;

/** The journal marker of a bundle: how many records the journal had and the sha256 of the whole file. */
export function journalMarker(path: string): SweepBundle["journal"] {
  return { records: readJournalStrict(path).length, sha256: fileSha256(path) };
}

/** Every way the bundle is not of this feed: network, collection root, keys and item script. */
export function bundleFeedProblems(b: SweepBundle, terms: FeedTerms): string[] {
  const p: string[] = [];
  if (b.network !== terms.network) p.push(`the bundle is for ${b.network}, the feed for ${terms.network}`);
  if (b.collectionRoot !== terms.collection_root) p.push("the bundle's collection root is not the feed's");
  if (b.K_cold !== terms.K_cold || b.S_item !== terms.S_item || b.v_U !== terms.v_U) p.push("the bundle is not of this feed's terms");
  return p;
}

export const SWEEP_LEDGER_SCHEMA = "pins-sale-sweep-ledger/1";

/** Kept on the offline computer: every sweep signed there, so a replayed or stale bundle is refused. */
export type SweepLedger = {
  schema: typeof SWEEP_LEDGER_SCHEMA;
  network: SweepBundle["network"];
  collectionRoot: string;
  sweeps: {
    bundleSha256: string;
    journal: SweepBundle["journal"];
    /** Each item: its input outpoint, the sweep transaction and its output (the recorded plan, compared on a re-sign). */
    items: { item: number; from?: string; txid: string; vout?: number; value?: string }[];
  }[];
};

export const emptySweepLedger = (b: SweepBundle): SweepLedger => ({ schema: SWEEP_LEDGER_SCHEMA, network: b.network, collectionRoot: b.collectionRoot, sweeps: [] });

/** Every reason the ledger forbids signing this bundle: replay, a stale or rewritten journal, an item swept before. */
export function ledgerProblems(ledger: SweepLedger, b: SweepBundle, bundleSha256: string, options: { resign?: boolean } = {}): string[] {
  const p: string[] = [];
  if (ledger.schema !== SWEEP_LEDGER_SCHEMA) return [`the ledger is not a ${SWEEP_LEDGER_SCHEMA} file`];
  if (ledger.network !== b.network || ledger.collectionRoot !== b.collectionRoot) p.push("the ledger belongs to another sale");
  const swept = new Map<number, string>();
  for (const s of ledger.sweeps) {
    // With `resign` (this bundle is recorded) its own record is not a replay: the caller regenerates it only as the
    // exact recorded plan, which is idempotent. Every other record still counts.
    if (s.bundleSha256 === bundleSha256 && !options.resign) p.push("this bundle was already used for a sweep (replay)");
    if (b.journal.records < s.journal.records) p.push(`the bundle's journal (${b.journal.records} records) is older than one already swept from (${s.journal.records}): make a fresh bundle`);
    if (b.journal.records === s.journal.records && b.journal.sha256 !== s.journal.sha256) p.push("the journal was rewritten since an earlier sweep: stop and investigate");
    if (s.bundleSha256 === bundleSha256 && options.resign) continue;
    for (const entry of s.items) swept.set(entry.item, entry.txid);
  }
  for (const u of b.unsold) if (swept.has(u.number)) p.push(`item ${u.number} was already swept (${swept.get(u.number)}): it is never signed again`);
  return p;
}

/** The chain and indexer reads the bundle needs; injected so tests drive it with a fake chain. */
export type SweepReads = {
  tip: () => Promise<number>;
  blockHash: (height: number) => Promise<string>;
  /** `gettxout` with the mempool included: null when spent (also by an unconfirmed transaction) or unknown. */
  txout: (txid: string, vout: number) => Promise<{ value: number | string; confirmations: number; scriptPubKey: { hex: string } } | null>;
  /** The indexer's `/output/<outpoint>` answer with the tip it was read at (`x-indexed-tip`), or null. */
  indexerOutput: (outpoint: string) => Promise<{ known?: boolean; total?: number; inscriptions?: { location?: { state?: string; offset?: string } | null }[]; tip?: { height: number; hash: string } | null } | null>;
  /** The indexer's `/inscription/<id>` answer and its indexed tip (`x-indexed-tip`), or null. */
  indexerInscription: (id: string) => Promise<{ row: SweepBundle["unsoldAddress"]["record"]; tip: { height: number; hash: string } | null } | null>;
};

export async function collectSweepBundle(input: {
  evidence: JournalEvidence;
  feed: FeedStore;
  feedSha256: string;
  journal: SweepBundle["journal"];
  network: SweepBundle["network"];
  unsoldAddress: string;
  unsoldInscription: string;
  funding: FundingRef[];
  reads: SweepReads;
  outputFacts: (txout: Awaited<ReturnType<SweepReads["txout"]>>, indexer: Awaited<ReturnType<SweepReads["indexerOutput"]>>) => OutputFact;
  minConfirmations?: number;
}): Promise<SweepBundle> {
  const { evidence: e, reads } = input;
  const terms = input.feed.state.terms;
  if (!terms) throw new Error("the feed has no terms");
  const split = (o: string): [string, number] => [o.slice(0, 64), Number(o.slice(65))];
  let tip = await reads.tip();
  const commitments = [];
  for (const c of e.commitments) {
    const [p, f] = [await reads.txout(c.txid, 0), await reads.txout(c.txid, 1)];
    commitments.push({ ...c, paymentSpent: p === null, feeSpent: f === null });
  }
  const delivered = [];
  for (const d of e.delivered) delivered.push({ ...d, unspent: (await reads.txout(...split(d.outpoint))) !== null });
  const facts: Record<string, OutputFact> = {};
  for (const outpoint of [...e.unsold.map((u) => u.outpoint), ...input.funding.map((f) => f.outpoint)]) {
    const answer = await reads.indexerOutput(outpoint);
    // The offsets of inscribed bits come from the indexer: it must be on the node's chain, at the node's tip. The
    // node's tip is read again before each comparison, so a long run is not compared with an old tip.
    const nodeTip = await reads.tip();
    tip = Math.max(tip, nodeTip);
    const stale = answer ? await indexerTipProblem(answer.tip ?? null, nodeTip, reads.blockHash) : null;
    if (stale) throw new Error(`${outpoint}: ${stale}; nothing was written`);
    facts[outpoint] = input.outputFacts(await reads.txout(...split(outpoint)), answer);
  }
  const inscription = await reads.indexerInscription(input.unsoldInscription);
  // The unsold-address record: the same rule, against the node's tip read just before this comparison.
  const nodeTip = await reads.tip();
  tip = Math.max(tip, nodeTip);
  const stale = await indexerTipProblem(inscription?.tip ?? null, nodeTip, reads.blockHash);
  if (stale) throw new Error(`the pins-unsold-address/1 record: ${stale}; nothing was written`);
  return {
    schema: SWEEP_BUNDLE_SCHEMA,
    network: input.network,
    collectionRoot: terms.collection_root,
    feedSha256: input.feedSha256,
    journal: input.journal,
    K_cold: terms.K_cold,
    S_item: terms.S_item,
    v_U: terms.v_U,
    minConfirmations: input.minConfirmations ?? SWEEP_MIN_CONFIRMATIONS,
    tip,
    stoppedAt: e.stoppedAt,
    scanned: e.scanned,
    scannedHash: e.scannedHash,
    chainHashAtScanned: await reads.blockHash(e.scanned),
    commitments,
    delivered,
    unsold: e.unsold,
    unsoldAddress: {
      configured: input.unsoldAddress,
      inscription: input.unsoldInscription,
      record: inscription?.row ?? null,
      indexerTip: inscription?.tip ?? null,
      chainHashAtIndexerTip: inscription?.tip ? await reads.blockHash(inscription.tip.height) : null,
    },
    funding: input.funding,
    facts,
  };
}
