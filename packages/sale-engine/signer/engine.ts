// SPDX-License-Identifier: Apache-2.0

/**
 * The sale signer of PINS-6 §6.2.10 to §6.2.12 (procedure 2), for any collection; nothing here names one.
 *
 * It holds K_hot and the refund secret, and nothing else holds them. It signs only deliveries it builds itself
 * from a commitment it found on its own node, at depth `d`, with outputs exactly those of a template of its own
 * feed. There is no call that signs bytes given to it.
 *
 * Every block that reaches depth `d` is read in full, in order. In each block, spends are handled first (deliveries
 * that confirmed, refunds, and any spend of an item or a commitment output that is not one of this signer's
 * deliveries or the template's refunds, which halts it), then new commitments in transaction order. That order is
 * the processing order of §6.2.11. A commitment is then, in this order of checks:
 *   - refunded now when it arrives after the sale stopped, when its template already has a commitment, when it
 *     confirmed after `h_issue + E`, when it is too late to deliver (`tip ≥ h_c + N − M − 1`), when the buyer
 *     would pass the cap, or when fewer than `q` items are left;
 *   - otherwise given the next `q` items of the PINS-5 §8.4 order (`assignNext`). The assignment is written to the
 *     journal before anything is signed.
 * D_1 is signed and sent at once. D_2 is signed and sent `B` blocks after D_1, and D_4 `2B` blocks after it, only
 * if both commitment outputs are still unspent. Nothing is sent for block `h_c + N − M` or later: from then on a
 * commitment with no confirmed delivery is refunded now (§6.2.11 item 6), and from block `h_c + N` a refund later
 * is sent for anything neither delivered nor refunded.
 *
 * A halt (a leak, an unknown spend, a bad cold signature, a reorganization deeper than `d`) stops issuing,
 * assigning, signing and delivering. Refunds never stop: they need no K_hot. Scanning goes on, except after a
 * reorganization, where the scanned blocks are no longer the chain. Only an operator `resume` record clears a halt
 * (cli.ts), after review.
 *
 * Items of a delivery that can no longer confirm (its commitment was refunded, through C_p or C_f) are withdrawn
 * and never offered again: their cold signatures stay valid, so they are kept for the cold sweep only.
 */
import { randomBytes } from "node:crypto";
import {
  assembleDelivery,
  buildCommitted,
  checkTemplate,
  coldMessage,
  deliveryTierOf,
  deliveryTx,
  feeF1,
  fromHex,
  hotMessages,
  isCommitmentOf,
  minimumRefundFee,
  parseTx,
  refundKindOf,
  refundSecret,
  refundTx,
  toHex,
  txHex,
  txidOf,
  type Built,
  type Outpoint,
  type RefundKind,
  type SaleTerms,
  type Template,
  type Tier,
  type Tx,
} from "../../sale/committed.ts";
import { checkPayments } from "../../sale/committed-buyer.ts";
import {
  feedTemplateOf,
  templateOf,
  termsOf,
  type FeedTemplate,
} from "../../sale/feed.ts";
import {
  checkDeliveryFifo,
  isP2mrScript,
  RELAY_FEE_PER_KB,
} from "../../sale/committed.ts";
import { assignNext } from "../../sale/sale-record.ts";
import { sha256 } from "../../sale/sha256.ts";
import type { Chain } from "./chain.ts";
import { FeedChanged, type FeedStore } from "./feed-store.ts";
import { StoreLockLost } from "./store.ts";
import type { Journal, JournalRecord } from "./journal.ts";
import type { Signer } from "./pool.ts";
import { CommitmentsIndex, commitmentsAnswer } from "./commitments.ts";

/** One sale item: its outpoint at `S_item`, its item number, and its cold signature. The list is in §8.4 order. */
export type Item = Outpoint & { number: number; cold: string };

/** The fee estimate is refused above this many times the relay floor. */
export const MAX_FEE_MULTIPLE = 20n;

/** Default issuance limit: templates per second, and the burst allowed at once. */
export const ISSUE_RATE = { perSecond: 5, burst: 50 };
/** Default number of open templates one receive script may hold at once. */
export const MAX_OPEN_PER_SCRIPT = 5;

/**
 * Admission control: a template is issued only when the signing queue it would join, at the measured rate and
 * with this safety margin, can still be signed before the delivery deadline. The margin is conservative for a
 * low-power 4-core signer host; a faster host simply measures a higher rate.
 */
export const ADMISSION = { margin: 2, blockSeconds: 60 };

/** A repeated refund rejection is logged at most once per 10 minutes per refund. */
export const LOG_EVERY_MS = 10 * 60_000;

export type CommitmentState =
  "refund-now" | "assigned" | "delivered" | "refunded" | "dead" | "waiting";

export type Commitment = {
  txid: string;
  templateId: string;
  h_c: number;
  index: number;
  inputScripts: string[];
  state: CommitmentState;
  reason: string | null;
  items: Outpoint[];
  signed: Partial<Record<Tier, string>>;
  sent: Partial<Record<Tier, number>>;
  outcome: { txid: string; height: number } | null;
};

/** How long issuance trusts the last answer about the node's health. */
export const HEALTH_CACHE_MS = 5_000;
/** The refusal while the signer catches up with the chain: nothing happened, try again soon. */
export const CATCHING_UP_TEXT = "The sale is catching up with the latest block. Nothing was sent and nothing was charged. Please try again in a minute.";

export type EngineOptions = {
  chain: Chain;
  journal: Journal;
  records: JournalRecord[];
  feed: FeedStore;
  items: Item[];
  /** Hot signing; null in a stopped sale, where nothing is signed. */
  signer: Signer | null;
  serverSecret: Uint8Array;
  /** The first height to read for commitments: the height the sale opened. */
  scanFrom: number;
  /** Verifies one cold signature (3,681 bytes ending in 0x83) for one item. */
  verifyCold: (message: Uint8Array, signature: Uint8Array) => boolean;
  maxOpenTemplates?: number;
  /** The highest fee estimate a template may use, in bits per kB. Default 20 × the relay floor. */
  maxFeePerKb?: bigint;
  log?: (line: string) => void;
  /** Clock for the log limit and the issuance limit; tests set it. */
  now?: () => number;
  /** Global issuance limit: a token bucket, `perSecond` templates a second, `burst` at once. */
  issueRate?: { perSecond: number; burst: number };
/**
   * Why the node cannot be trusted right now, or null. While it answers a reason, nothing is
   * decided or delivered; refunds go on, since the node and consensus check them.
 */
  health?: () => Promise<string | null>;
  /** Asks for a pass soon (main.ts): issuance found the scan behind the chain. */
  wake?: () => void;
  /** Open templates one R_r may hold at once. Default MAX_OPEN_PER_SCRIPT. */
  maxOpenPerScript?: number;
/**
   * Commitments signed at once across the pool. Every assignment of a pass is journaled, in order, before
   * any of them is signed; each delivery is journaled as signed when its signatures are back. Default 1.
 */
  parallel?: number;
  /** What buyer-facing refusals call the items (the collection's config). Default "items". */
  itemName?: string;
/**
   * Admission control. `signaturesPerSecond` is the starting estimate of the pool's rate (main.ts calibrates
   * it at start with a throwaway key); the engine replaces it with the rate it measures while signing.
   * Without it, no admission check is made.
 */
  admission?: { signaturesPerSecond: number; margin?: number; blockSeconds?: number };
};

export type TemplateRequest = { q: number; R_r: string; R_b: string };

export class SaleRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Runs `work` over `list` in order, at most `limit` at once; each starts in list order. */
export async function runLimited<T>(list: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < list.length) {
      const item = list[next];
      next += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, lane));
}

const key = (o: Outpoint): string => `${o.txid}:${o.vout}`;
const outpointsOf = (tx: Tx): string[] => tx.inputs.map((input) => `${input.txid}:${input.vout}`);
/** The node's answers that mean the transaction is already there. */
const ACCEPTED = /^(?:.*: )?(?:txn-already-known|txn-already-in-mempool|Transaction already in block chain|transaction already in block chain)\b/i;

/** What a halt stops. A reorganization also stops the scan, since the scanned blocks are no longer the chain. */
export type HaltScope = "signing" | "reorg";

export class Engine {
  readonly terms: SaleTerms;
  private readonly o: EngineOptions;
  private readonly built = new Map<string, Built>();
  private readonly byScript = new Map<string, string>();
  private readonly commitments = new Map<string, Commitment>();
  private readonly templateUsed = new Map<string, string>();
  private readonly itemState = new Map<
    string,
    { state: "free" | "held" | "delivered" | "withdrawn"; holder: string | null }
  >();
  private readonly byKey = new Map<string, Item>();
  private readonly byNumber = new Map<number, Item>();
  private readonly order: number[];
  /** Item numbers ever assigned. An assigned item is never free again (§8.4, procedure 2). */
  private readonly taken = new Set<number>();
  private readonly watched = new Map<
    string,
    { kind: "Cp" | "Cf" | "item"; commitment: string | null }
  >();
  private scanned: { height: number; hash: string } | null = null;
  /** The lists the read-only `commitments` method reads, kept current as records are applied. */
  private readonly listing: CommitmentsIndex;
  /** Items held by a commitment and not yet delivered or withdrawn (a count only). */
  private heldItems = 0;
  private scanStart: number;
  private haltReason: string | null = null;
  private haltScope: HaltScope | null = null;
  private busy = false;
  /** Commitments whose two outputs are both spent on chain; no refund is sent for them again. */
  private readonly bothSpent = new Set<string>();
  /** Measured signing: signatures done and the time at least one signing was in flight. */
  private signing = { inFlight: 0, since: 0, activeMs: 0, signatures: 0 };
  /** The last error a pass logged (operator status), and the last tip a pass read. */
  private lastError: { at: number; text: string } | null = null;
  private lastTip: number | null = null;

  constructor(options: EngineOptions) {
    this.o = options;
    const feedTerms = options.feed.state.terms;
    if (!feedTerms) throw new Error("the feed has no terms");
    this.terms = termsOf(feedTerms);
    this.scanStart = options.scanFrom;
    for (const item of options.items) {
      if (this.byKey.has(key(item))) throw new Error(`item ${key(item)} is listed twice`);
      if (!Number.isInteger(item.number) || item.number < 0 || this.byNumber.has(item.number))
        throw new Error(`item number ${item.number} is not valid or is listed twice`);
      this.byKey.set(key(item), item);
      this.byNumber.set(item.number, item);
      this.itemState.set(key(item), { state: "free", holder: null });
      this.watched.set(key(item), { kind: "item", commitment: null });
    }
    this.order = options.items.map((item) => item.number);
    this.listing = new CommitmentsIndex(options.items);
    for (const entry of options.feed.state.templates.values()) this.addTemplate(entry.template);
    for (const record of options.records) this.apply(record);
  }

  private log(line: string): void {
    (this.o.log ?? ((text: string) => process.stdout.write(`${text}\n`)))(line);
  }

  private addTemplate(feedTemplate: FeedTemplate, already?: Built): void {
    const built = already ?? buildCommitted(this.terms, templateOf(feedTemplate));
    this.built.set(feedTemplate.template_id, built);
    this.byScript.set(toHex(built.Cp.script), feedTemplate.template_id);
    const t = { id: feedTemplate.template_id, q: feedTemplate.q, h_issue: feedTemplate.h_issue, script: toHex(built.template.R_r) };
    this.windowIndex.set(t.id, this.window.length);
    this.window.push(t);
    // A new template is in both windows (it is never behind a head); a used one is never counted.
    if (!this.templateUsed.has(t.id)) this.count(t, 1, true, true);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Running counts: what issuance asks of every request, kept as it changes, never scanned.

  /** Every template in feed order, and where each is. */
  private readonly window: { id: string; q: number; h_issue: number; script: string }[] = [];
  private readonly windowIndex = new Map<string, number>();
  /** The first template that may still get a commitment (`h_issue + E >= tip`), and the first that still holds items (`h_issue + E + d >= tip`). */
  private headE = 0;
  private headHeld = 0;
  /** The tip the heads were moved to; a lower tip (the node went back) recounts from the start. */
  private windowTip: number | null = null;
  /** Over the unused templates of the E window: how many, their q + 2 signatures, and how many per receive script. */
  private openCount = 0;
  private openSignatures = 0;
  private readonly openByScript = new Map<string, number>();
  /** Over the unused templates of the E + d window: their q. */
  private heldByTemplates = 0;
  /** Over commitments: the q of every undecided one, and the signatures of the signing queue (projectedQueue). */
  private heldByCommitments = 0;
  private queuedSignatures = 0;

  private count(t: { q: number; script: string }, sign: 1 | -1, inE: boolean, inHeld: boolean): void {
    if (inE) {
      this.openCount += sign;
      this.openSignatures += sign * (t.q + 2);
      const n = (this.openByScript.get(t.script) ?? 0) + sign;
      if (n === 0) this.openByScript.delete(t.script);
      else this.openByScript.set(t.script, n);
    }
    if (inHeld) this.heldByTemplates += sign * t.q;
  }

  /** Moves both heads to `tip`. Templates are in issue order, so expired ones are a prefix; a lower tip recounts. */
  private advance(tip: number): void {
    if (this.windowTip !== null && tip < this.windowTip) {
      this.headE = 0;
      this.headHeld = 0;
      this.openCount = 0;
      this.openSignatures = 0;
      this.openByScript.clear();
      this.heldByTemplates = 0;
      for (const t of this.window) if (!this.templateUsed.has(t.id)) this.count(t, 1, true, true);
    }
    this.windowTip = tip;
    const { E, d } = this.terms;
    while (this.headE < this.window.length && this.window[this.headE].h_issue + E < tip) {
      const t = this.window[this.headE];
      if (!this.templateUsed.has(t.id)) this.count(t, -1, true, false);
      this.headE += 1;
    }
    while (this.headHeld < this.window.length && this.window[this.headHeld].h_issue + E + d < tip) {
      const t = this.window[this.headHeld];
      if (!this.templateUsed.has(t.id)) this.count(t, -1, false, true);
      this.headHeld += 1;
    }
  }

  /** A template got its (first) commitment: it is no longer open and holds nothing; the commitment holds instead. */
  private markUsed(templateId: string): void {
    const i = this.windowIndex.get(templateId);
    if (i === undefined) return;
    this.count(this.window[i], -1, i >= this.headE, i >= this.headHeld);
  }

  /** A commitment's share of the running counts: the q it holds while undecided, its signatures while queued. */
  private commitmentShare(c: Commitment | undefined): [number, number] {
    if (!c || c.outcome) return [0, 0];
    const q = this.built.get(c.templateId)?.template.q ?? 0;
    if (c.state === "waiting") return [q, q + 2];
    if (c.state === "assigned" && !c.signed[1]) return [0, c.items.length + 2];
    return [0, 0];
  }

/**
   * The same counts by a full scan, as before . For tests only: the running counts must equal it whenever
   * templates are issued in height order, and never be lower (less cautious) otherwise.
 */
  countsByScan(tip: number): { open: number; openSignatures: number; heldByTemplates: number; heldByCommitments: number; queuedSignatures: number } {
    const r = { open: 0, openSignatures: 0, heldByTemplates: 0, heldByCommitments: 0, queuedSignatures: 0 };
    for (const entry of this.o.feed.state.templates.values()) {
      const t = entry.template;
      if (this.templateUsed.has(t.template_id)) continue;
      if (t.h_issue + this.terms.E >= tip) {
        r.open += 1;
        r.openSignatures += t.q + 2;
      }
      if (t.h_issue + this.terms.E + this.terms.d >= tip) r.heldByTemplates += t.q;
    }
    for (const c of this.commitments.values()) {
      const [held, queued] = this.commitmentShare(c);
      r.heldByCommitments += held;
      r.queuedSignatures += queued;
    }
    return r;
  }

  /** The running counts at `tip` (tests). */
  runningCounts(tip: number): ReturnType<Engine["countsByScan"]> {
    this.advance(tip);
    return { open: this.openCount, openSignatures: this.openSignatures, heldByTemplates: this.heldByTemplates, heldByCommitments: this.heldByCommitments, queuedSignatures: this.queuedSignatures };
  }

  private get stopped(): boolean {
    return Boolean(this.o.feed.state.stopped) || !this.o.signer;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Journal

  private record(record: JournalRecord): void {
    this.o.journal.append(record);
    this.apply(record);
  }

  private apply(r: JournalRecord): void {
    // a commitment's share of the running counts is taken out before the record and put back after it.
    const touched = typeof r.txid === "string" ? r.txid : null;
    const [held0, queued0] = touched ? this.commitmentShare(this.commitments.get(touched)) : [0, 0];
    this.applyRecord(r);
    this.indexRecord(r);
    if (touched) {
      const [held1, queued1] = this.commitmentShare(this.commitments.get(touched));
      this.heldByCommitments += held1 - held0;
      this.queuedSignatures += queued1 - queued0;
    }
  }

  /** Brings the lists of the `commitments` method up to date with a record that was just applied. */
  private indexRecord(r: JournalRecord): void {
    this.listing.onRecord();
    const c = typeof r.txid === "string" ? this.commitments.get(r.txid) : undefined;
    if (!c) return;
    if (r.kind === "commitment") this.listing.onCommitment(c);
    else if (r.kind === "refund-now" || r.kind === "assign" || r.kind === "outcome") this.listing.onStateChange(c);
    if (r.kind === "assign") this.heldItems += c.items.length;
    if (r.kind === "outcome") {
      if (c.state === "delivered" || c.state === "dead") this.heldItems -= c.items.length;
      this.listing.onOutcome(c, (o) => (this.byKey.get(key(o)) as Item).number);
    }
  }

  /**
   * The read-only `commitments` method (schema pins-sale-commitments/1): see commitments.ts. Reads memory only.
   */
  listCommitments(params: unknown): Record<string, unknown> {
    const terms = this.o.feed.state.terms;
    return commitmentsAnswer(
      {
        index: this.listing,
        network: terms?.network ?? "",
        scanned: this.scanned,
        terms: this.terms,
        templateOf: (templateId) => {
          const built = this.built.get(templateId);
          return built ? { q: built.template.q, receiveScript: toHex(built.template.R_r) } : null;
        },
        itemNumberOf: (o) => (this.byKey.get(key(o)) as Item).number,
        outcomeOfItem: (txid) => this.commitments.get(txid)?.outcome ?? null,
        heldItems: () => this.heldItems,
      },
      params,
    );
  }

  private applyRecord(r: JournalRecord): void {
    switch (r.kind) {
      case "block":
        this.scanned = { height: r.height as number, hash: r.hash as string };
        return;
      case "halt":
        this.haltReason = r.reason as string;
        this.haltScope = r.scope === "reorg" ? "reorg" : "signing";
        return;
      case "resume":
        // Written by the operator after review (cli.ts resume). After a reorganization it names the height to
        // read again from; every decision already journaled stands.
        this.haltReason = null;
        this.haltScope = null;
        if (typeof r.rescan_from === "number") {
          this.scanned = null;
          this.scanStart = r.rescan_from;
        }
        return;
      case "stopped":
        // The kill switch was written to the feed (cli.ts stop); the feed is the source of truth.
        return;
      case "commitment": {
        const c: Commitment = {
          txid: r.txid as string,
          templateId: r.template_id as string,
          h_c: r.h_c as number,
          index: r.index as number,
          inputScripts: r.input_scripts as string[],
          state: "waiting",
          reason: null,
          items: [],
          signed: {},
          sent: {},
          outcome: null,
        };
        this.commitments.set(c.txid, c);
        if (!this.templateUsed.has(c.templateId)) {
          this.markUsed(c.templateId);
          this.templateUsed.set(c.templateId, c.txid);
        }
        this.watched.set(`${c.txid}:0`, { kind: "Cp", commitment: c.txid });
        this.watched.set(`${c.txid}:1`, { kind: "Cf", commitment: c.txid });
        return;
      }
      case "refund-now": {
        const c = this.commitments.get(r.txid as string);
        if (c) {
          c.state = "refund-now";
          c.reason = r.reason as string;
        }
        return;
      }
      case "assign": {
        const c = this.commitments.get(r.txid as string);
        if (!c) return;
        c.state = "assigned";
        c.items = (r.items as string[]).map((text) => {
          const item = this.byKey.get(text);
          if (!item) throw new Error(`journal: assigned item ${text} is not in items.json`);
          return { txid: item.txid, vout: item.vout };
        });
        for (const item of c.items) {
          this.itemState.set(key(item), { state: "held", holder: c.txid });
          this.taken.add((this.byKey.get(key(item)) as Item).number);
          this.watched.set(key(item), { kind: "item", commitment: c.txid });
        }
        return;
      }
      case "signed": {
        const c = this.commitments.get(r.txid as string);
        if (c) c.signed[r.tier as Tier] = r.hex as string;
        return;
      }
      case "sent": {
        const c = this.commitments.get(r.txid as string);
        if (c && typeof r.tier === "number") c.sent[r.tier as Tier] = r.height as number;
        return;
      }
      case "outcome": {
        const c = this.commitments.get(r.txid as string);
        if (!c) return;
        const outcome = r.outcome as "delivered" | "refunded" | "dead";
        c.state = outcome;
        c.outcome = { txid: r.spend as string, height: r.height as number };
        for (const item of c.items) {
          this.itemState.set(key(item), {
            state: outcome === "delivered" ? "delivered" : "withdrawn",
            holder: c.txid,
          });
          if (outcome === "delivered") this.watched.delete(key(item));
        }
        return;
      }
      default:
        throw new Error(`journal: unknown record kind ${r.kind}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Templates (§6.2.5)

  private openTemplates(tip: number): number {
    this.advance(tip);
    return this.openCount;
  }

  /** The issuance queue: one template at a time, so the sold-out check of each sees every template before it. */
  private issuing: Promise<unknown> = Promise.resolve();

/**
   * Issues a template for a buyer, writes it to the feed (fsynced), and returns it. Requests are handled one at a
   * time: the check of what is left and the feed write happen with no other issuance in between, so two buyers
   * racing for the last items can never both be promised them.
 */
  issueTemplate(request: TemplateRequest): Promise<FeedTemplate> {
    // each issuance first yields to the event loop (setImmediate), so socket reads, node answers, deliveries
    // and refunds run between issuances however long the queue of buyers is.
    const run = this.issuing.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(() => this.issueOne(request));
    this.issuing = run.catch(() => undefined);
    return run;
  }

  private async issueOne(request: TemplateRequest): Promise<FeedTemplate> {
    if (this.haltReason) throw new SaleRefusal("halted", "The sale is paused.");
    if (this.stopped) throw new SaleRefusal("stopped", "The sale has stopped.");
    const q = request.q;
    if (!Number.isInteger(q) || q < 1 || q > this.terms.q_max)
      throw new SaleRefusal("q", `Choose 1 to ${this.terms.q_max}.`);
    if (this.terms.cap !== null && q > this.terms.cap)
      throw new SaleRefusal("q", `At most ${this.terms.cap} per buyer.`);
    let R_r: Uint8Array;
    let R_b: Uint8Array;
    try {
      R_r = fromHex(request.R_r, 34);
      R_b = fromHex(request.R_b, 34);
    } catch {
      throw new SaleRefusal("script", "The receive and return addresses must be P2MR addresses.");
    }
    if (!isP2mrScript(R_r) || !isP2mrScript(R_b))
      throw new SaleRefusal("script", "The receive and return addresses must be P2MR addresses.");
    const tip = await this.o.chain.tip();
    // Nothing left at all is definitive whatever the node says.
    if (this.available() <= 0) throw new SaleRefusal("sold-out", `Sold out: no ${this.o.itemName ?? "items"} are left.`);
    // no template from a node that is not fresh, or while blocks at depth d are still unread: what is
    // left and the queue would be counted from an old view of the chain. "busy": calm, and the buyer retries soon.
    if (await this.nodeProblem()) throw new SaleRefusal("busy", CATCHING_UP_TEXT);
    const next = this.scanned ? this.scanned.height + 1 : this.scanStart;
    if (next <= tip - this.terms.d + 1) {
      this.o.wake?.();
      throw new SaleRefusal("busy", CATCHING_UP_TEXT);
    }
    // Supply-aware (§6.2.11 item 7): a template never promises an item another open template or undecided
    // commitment may take. Its own refusal code, never "busy": the buyer is told the sale is sold out.
    const left = this.remaining(tip);
    if (left < q) {
      const names = this.o.itemName ?? "items";
      throw new SaleRefusal(
        "sold-out",
        left <= 0
          ? `Sold out: no ${names} are left.`
          : left === 1
            ? "Only 1 is left. Choose 1."
            : `Only ${left} ${names} left. Choose ${left} or fewer.`,
      );
    }
    if (this.openTemplates(tip) >= (this.o.maxOpenTemplates ?? 20_000))
      throw new SaleRefusal("busy", "Too many open requests. Try again in a few minutes.");
    if (this.openFor(toHex(R_r), tip) >= (this.o.maxOpenPerScript ?? MAX_OPEN_PER_SCRIPT))
      throw new SaleRefusal("busy", "This address already has open requests. Use one of them or wait for it to expire.");
    const queue = this.projectedQueue(tip, q);
    if (queue !== null && !queue.fits)
      throw new SaleRefusal(
        "signing-busy",
        `The signer is busy: about ${Math.ceil(queue.seconds / 60)} minutes of signing are queued. Try again later.`,
      );
    if (!this.takeToken()) throw new SaleRefusal("busy", "The sale is busy. Try again in a few seconds.");
    const estimate = await this.o.chain.feePerKb();
    const maxFee = this.o.maxFeePerKb ?? RELAY_FEE_PER_KB * MAX_FEE_MULTIPLE;
    if (estimate !== null && estimate > maxFee)
      throw new SaleRefusal("fees", "Network fees are unusually high right now. Try again later.");
    const F_1 = feeF1(this.terms, q, estimate);
    const refundFee = minimumRefundFee(this.terms, q, F_1);
    const template_id = new Uint8Array(randomBytes(32));
    const template: Template = {
      template_id,
      q,
      R_r,
      R_b,
      h_issue: tip,
      F_1,
      f_P: refundFee,
      f_F: refundFee,
      H_r: sha256(refundSecret(this.o.serverSecret, template_id)),
    };
    const problems = checkTemplate(this.terms, template);
    if (problems.length > 0)
      throw new SaleRefusal("template", problems.map((p) => p.message).join("; "));
    // Defense in depth: the same delivery checks the buyer runs.
    const built = buildCommitted(this.terms, template);
    const deliveryProblems = [
      ...checkPayments(built),
      ...([1, 2, 4] as Tier[]).flatMap((tier) => checkDeliveryFifo(built, tier)),
    ];
    if (deliveryProblems.length > 0)
      throw new SaleRefusal("template", deliveryProblems.map((p) => p.message).join("; "));
    const feedTemplate = feedTemplateOf(template);
    try {
      await this.o.feed.appendAsync({ kind: "template", template: feedTemplate });
    } catch (error) {
      // another writer changed the feed, or the store lock is no longer ours; nothing more is issued until an
      // operator checks the store. The buyer gets the same calm refusal as any other pause, never an internal error.
      if (error instanceof StoreLockLost) {
        this.lockLost(error);
        throw new SaleRefusal("halted", "The sale is paused.");
      }
      if (error instanceof FeedChanged) {
        this.halt(error.message);
        throw new SaleRefusal("halted", "The sale is paused.");
      }
      throw error;
    }
    this.addTemplate(feedTemplate, built);
    return feedTemplate;
  }

  /** The node's health problem, or null; asked at most every few seconds (a pass refreshes it too). */
  private healthSeen: { at: number; problem: string | null } | null = null;
  private async nodeProblem(): Promise<string | null> {
    if (!this.o.health) return null;
    const now = (this.o.now ?? Date.now)();
    if (this.healthSeen && now - this.healthSeen.at < HEALTH_CACHE_MS) return this.healthSeen.problem;
    const problem = await this.o.health().catch(() => "the node's state could not be read");
    this.healthSeen = { at: now, problem };
    return problem;
  }

  /** Signatures per second: measured once enough signing was seen, else the starting estimate. */
  signingRate(): number | null {
    const a = this.o.admission;
    if (!a) return null;
    const s = this.signing;
    const active = s.activeMs + (s.inFlight > 0 ? (this.o.now ?? Date.now)() - s.since : 0);
    if (s.signatures >= 20 && active > 0) return (s.signatures * 1000) / active;
    return a.signaturesPerSecond;
  }

/**
   * The signing queue a new template of `q` items would join: every assigned delivery not yet signed, every
   * open template that may still get a commitment, and this one, each `q + 2` hot signatures. It fits when that
   * queue, at the signing rate divided by the margin, is signed within the blocks a delivery has after its
   * commitment is read (N − M − d − 1, less 2B for the higher fee tiers).
 */
  projectedQueue(tip: number, q: number): { signatures: number; seconds: number; fits: boolean } | null {
    const rate = this.signingRate();
    const a = this.o.admission;
    if (rate === null || !a) return null;
    this.advance(tip);
    const signatures = q + 2 + this.queuedSignatures + this.openSignatures;
    const seconds = (signatures / rate) * (a.margin ?? ADMISSION.margin);
    const blocks = this.terms.N - this.terms.M - this.terms.d - 1 - 2 * this.terms.B;
    return { signatures, seconds, fits: seconds <= blocks * (a.blockSeconds ?? ADMISSION.blockSeconds) };
  }

  private tokens: number | null = null;
  private tokensAt = 0;

  /** One token of the global issuance bucket, or false when it is empty. */
  private takeToken(): boolean {
    const rate = this.o.issueRate ?? ISSUE_RATE;
    const now = (this.o.now ?? Date.now)();
    if (this.tokens === null) this.tokens = rate.burst;
    else this.tokens = Math.min(rate.burst, this.tokens + ((now - this.tokensAt) / 1000) * rate.perSecond);
    this.tokensAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Templates for this receive script that can still get a commitment confirmed in time and have none yet. */
  private openFor(R_r: string, tip: number): number {
    this.advance(tip);
    return this.openByScript.get(R_r) ?? 0;
  }

  /** The items never assigned, which must still be at S_item (checked at start, node.ts itemProblems). */
  unassigned(): Item[] {
    return this.o.items.filter((item) => !this.taken.has(item.number));
  }

  /** Items never assigned. An assigned item comes back only as withdrawn, never as free. */
  available(): number {
    return this.order.length - this.taken.size;
  }

/**
   * Items a new template may still promise: the free items, less the `q` of every template that can still get a
   * commitment the scan has not seen (until `h_issue + E + d`, the last height such a commitment can be found at
   * depth d), less the `q` of every commitment not decided yet. Cautious on purpose: an open template that is never
   * paid holds its items only until it expires.
 */
  remaining(tip: number): number {
    this.advance(tip);
    return Math.max(0, this.available() - this.heldByTemplates - this.heldByCommitments);
  }

  // -------------------------------------------------------------------------------------------------------------
  // The loop

/**
   * One pass: read every block that reached depth d, decide any commitment still waiting, then send what is due.
   * Never runs twice at once. Refunds are sent even when halted or stopped.
 */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.pass();
    } catch (error) {
      // The store lock is gone: stop issuing, deciding and signing for good, and write nothing more.
      if (error instanceof StoreLockLost) this.lockLost(error);
      else throw error;
    } finally {
      this.busy = false;
    }
  }

  private async pass(): Promise<void> {
    {
      const tip = await this.o.chain.tip();
      this.lastTip = tip;
      // a node in its initial download, with no peers or a stale tip gives wrong heights. Nothing new is read,
      // decided or delivered until it is fresh again; refunds of what is known go on.
      const unhealthy = this.o.health ? await this.o.health().catch(() => "the node's state could not be read") : null;
      this.healthSeen = { at: (this.o.now ?? Date.now)(), problem: unhealthy };
      if (unhealthy) {
        this.logLimited("health", `node not fresh, no deliveries this pass: ${unhealthy}`);
        for (const c of [...this.commitments.values()]) await this.guarded(c, () => this.refundDue(c, tip));
        return;
      }
      if (this.scanned && this.haltScope !== "reorg") {
        const hash = await this.o.chain.blockHash(this.scanned.height);
        if (hash !== this.scanned.hash)
          this.halt(
            `block ${this.scanned.height} was replaced (a reorganization deeper than d = ${this.terms.d}); check by hand, then resume with a height to read again from`,
            "reorg",
          );
      }
      if (this.haltScope !== "reorg") {
        let height = this.scanned ? this.scanned.height + 1 : this.scanStart;
        while (!this.reorgHalted() && height <= tip - this.terms.d + 1) {
          await this.processBlock(height, tip);
          height += 1;
        }
      }
      await this.decideWaiting(tip);
      await this.sendDue(tip);
    }
  }

  /** The store lock was lost (defense in depth): halt in memory only, with no journal or feed write. */
  private lockLost(error: StoreLockLost): void {
    if (this.haltReason) return;
    this.haltReason = error.message;
    this.log(`HALT: ${error.message}`);
  }

  private reorgHalted(): boolean {
    return this.haltScope === "reorg";
  }

  private halt(reason: string, scope: HaltScope = "signing"): void {
    if (this.haltReason && (this.haltScope === "reorg" || scope === "signing")) return;
    this.record({ kind: "halt", reason, scope });
    this.log(`HALT: ${reason}`);
  }

  private async processBlock(height: number, tip: number): Promise<void> {
    const block = await this.o.chain.block(height);
    const found: { tx: Tx; txid: string; index: number; prevouts: string[] }[] = [];
    for (let index = 0; index < block.txs.length; index += 1) {
      const raw = block.txs[index];
      const tx = parseTx(raw.hex);
      const txid = txidOf(tx);
      // Spends first. A halt here does not stop the scan: refunds still need every block.
      // a spend of C_p or C_f in the same block as its commitment is not seen here, since the watch is
      // added after the block's spends. Only a K_hot holder can make one, the delivery's own txid check and the
      // leak halt cover every later block, and the sale record audit shows such a commitment as undelivered.
      for (const outpoint of outpointsOf(tx)) {
        const watch = this.watched.get(outpoint);
        if (watch) this.handleSpend(outpoint, watch, tx, txid, height);
      }
      if (tx.outputs.length >= 2 && this.byScript.has(toHex(tx.outputs[0].script)))
        found.push({ tx, txid, index, prevouts: raw.prevouts.map((p) => p.script) });
    }
    for (const entry of found) {
      const templateId = this.byScript.get(toHex(entry.tx.outputs[0].script)) as string;
      const built = this.built.get(templateId) as Built;
      if (!isCommitmentOf(built, entry.tx)) {
        this.log(
          `block ${height}: transaction ${entry.txid} pays the payment script of template ${templateId} with other outputs; it is not a commitment and is ignored`,
        );
        continue;
      }
      if (this.commitments.has(entry.txid)) continue;
      this.record({
        kind: "commitment",
        txid: entry.txid,
        template_id: templateId,
        h_c: height,
        index: entry.index,
        input_scripts: entry.prevouts,
      });
      const found = this.commitments.get(entry.txid) as Commitment;
      await this.guarded(found, () => this.decide(found, built, tip));
    }
    this.record({ kind: "block", height, hash: block.hash });
  }

/**
   * Whether `tx` is this signer's delivery of `c`: its txid is one of the tiers the signer
   * signed and journaled, or its inputs are exactly C_p, the assigned items in order, then C_f, with the outputs of
   * a tier. Outputs alone are not enough: CTV-style checks do not cover the inputs.
 */
  private isOurDelivery(c: Commitment, built: Built, tx: Tx, txid: string): boolean {
    if (c.items.length === 0) return false;
    for (const hex of Object.values(c.signed))
      if (hex && txidOf(parseTx(hex)) === txid) return true;
    const expected = [`${c.txid}:0`, ...c.items.map(key), `${c.txid}:1`];
    const inputs = outpointsOf(tx);
    return (
      deliveryTierOf(built, tx) !== null &&
      inputs.length === expected.length &&
      inputs.every((input, i) => input === expected[i])
    );
  }

  private handleSpend(
    outpoint: string,
    watch: { kind: "Cp" | "Cf" | "item"; commitment: string | null },
    tx: Tx,
    txid: string,
    height: number,
  ): void {
    if (watch.kind === "item") {
      const holder = watch.commitment ? this.commitments.get(watch.commitment) : null;
      const built = holder ? this.built.get(holder.templateId) : null;
      const ours =
        holder && built && !holder.outcome && this.isOurDelivery(holder, built, tx, txid);
      if (!ours)
        this.halt(
          `item ${outpoint} was spent by ${txid}, which is not a delivery of this signer (leak); stop the sale and check the keys`,
        );
      return;
    }
    const c = this.commitments.get(watch.commitment as string);
    if (!c) return;
    const built = this.built.get(c.templateId) as Built;
    if (c.outcome) {
      // Already decided. The other commitment output may still be spent by its own refund.
      if (c.outcome.txid !== txid && !refundKindOf(built, tx))
        this.halt(
          `output ${outpoint} of commitment ${c.txid} was spent by ${txid}, which is neither its delivery nor a refund`,
        );
      return;
    }
    if (this.isOurDelivery(c, built, tx, txid)) {
      this.record({ kind: "outcome", txid: c.txid, outcome: "delivered", spend: txid, height });
      return;
    }
    const kind = refundKindOf(built, tx);
    if (kind) {
      // §6.2.10 item 5, §6.2.12: only this signer decides a refund now. One it did not decide means s_r is known
      // outside it, so server_secret has leaked. The outcome is recorded, then it halts.
      const leaked = (kind === "P_now" || kind === "F_now") && c.state !== "refund-now" && !this.o.feed.state.stopped;
      if (c.items.length > 0) {
        // A refund of C_p or of C_f: either way the delivery can no longer confirm.
        this.record({ kind: "outcome", txid: c.txid, outcome: "dead", spend: txid, height });
        this.log(
          `commitment ${c.txid} was refunded (${kind}) while its delivery was out; its ${c.items.length} items are withdrawn`,
        );
      } else if (watch.kind === "Cp")
        this.record({ kind: "outcome", txid: c.txid, outcome: "refunded", spend: txid, height });
      if (leaked) this.halt(`refund now ${kind} of commitment ${c.txid} was not decided by the signer: server_secret may have leaked; stop the sale and rotate it`);
      return;
    }
    this.halt(
      `output ${outpoint} of commitment ${c.txid} was spent by ${txid}, which is neither its delivery nor a refund`,
    );
  }

  private holdings(c: Commitment, built: Built): number {
    const scripts = new Set(c.inputScripts);
    const receive = toHex(built.template.R_r);
    let held = 0;
    for (const other of this.commitments.values()) {
      if (other.txid === c.txid) continue;
      // Items of a delivery that is not dead count, including a refund-now whose delivery may still confirm .
      if (other.state !== "assigned" && other.state !== "delivered" && !(other.state === "refund-now" && other.items.length > 0)) continue;
      const otherBuilt = this.built.get(other.templateId) as Built;
      const same =
        toHex(otherBuilt.template.R_r) === receive ||
        other.inputScripts.some((script) => scripts.has(script));
      if (same) held += other.items.length;
    }
    return held;
  }

  private refuse(c: Commitment, reason: string): void {
    this.record({ kind: "refund-now", txid: c.txid, reason });
    this.log(`commitment ${c.txid}: refund now (${reason})`);
  }

  /** Decides a commitment still `waiting`: one found while halted, or before a crash cut the decision short. */
  private async decideWaiting(tip: number): Promise<void> {
    for (const c of [...this.commitments.values()].sort(
      (a, b) => a.h_c - b.h_c || a.index - b.index,
    )) {
      if (c.state !== "waiting" || c.outcome) continue;
      await this.guarded(c, () => this.decide(c, this.built.get(c.templateId) as Built, tip));
    }
  }

  private async decide(c: Commitment, built: Built, tip: number): Promise<void> {
    if (c.state !== "waiting") return;
    const t = built.template;
    if (this.stopped) return this.refuse(c, "the sale stopped");
    if (this.templateUsed.get(c.templateId) !== c.txid)
      return this.refuse(c, "this template already has a commitment");
    if (c.h_c > t.h_issue + this.terms.E)
      return this.refuse(
        c,
        `confirmed at ${c.h_c}, after h_issue + E = ${t.h_issue + this.terms.E}`,
      );
    if (!this.canDeliver(c, tip)) return this.refuse(c, "too late to deliver before the deadline");
    // Halted: no assignment. It is decided after a resume, or refunded now at the deadline (sendDue).
    if (this.haltReason) return;
    if (this.terms.cap !== null && this.holdings(c, built) + t.q > this.terms.cap)
      return this.refuse(c, `the buyer would pass the cap of ${this.terms.cap}`);
    const numbers = assignNext(this.order, this.taken, t.q);
    if (!numbers) return this.refuse(c, "sold out");
    const items = numbers.map((number) => this.byNumber.get(number) as Item);
    for (const item of items) {
      if (!this.o.verifyCold(coldMessage(this.terms, item), fromHex(item.cold))) {
        this.halt(
          `the cold signature of item ${key(item)} does not verify; the cold signatures file is wrong`,
        );
        return;
      }
    }
    // Durable before any signature exists (§6.2.10). D_1 is signed by the delivery pass of the same tick, after
    // every assignment of the pass is journaled, several commitments at once across the pool.
    this.record({ kind: "assign", txid: c.txid, items: items.map(key) });
  }

  private async signTier(c: Commitment, built: Built, tier: Tier): Promise<string> {
    const existing = c.signed[tier];
    if (existing) return existing;
    if (!this.o.signer || this.haltReason) throw new Error("signing is stopped");
    const tx = deliveryTx(built, c.txid, c.items, tier);
    const messages = hotMessages(built, tx, tier);
    const now = this.o.now ?? Date.now;
    if (this.signing.inFlight === 0) this.signing.since = now();
    this.signing.inFlight += 1;
    let hot: Uint8Array[];
    try {
      hot = await this.o.signer.sign(messages);
      this.signing.signatures += messages.length;
    } finally {
      this.signing.inFlight -= 1;
      if (this.signing.inFlight === 0) this.signing.activeMs += now() - this.signing.since;
    }
    const cold = c.items.map((item) => fromHex((this.byKey.get(key(item)) as Item).cold));
    const hex = txHex(assembleDelivery(built, tx, tier, { hot, cold }));
    this.record({ kind: "signed", txid: c.txid, tier, hex });
    return hex;
  }

  private canDeliver(c: Commitment, tip: number): boolean {
    return tip < c.h_c + this.terms.N - this.terms.M - 1;
  }

  /** Sends a signed tier. The tip is read again first (a signature can take a while); "sent" only on acceptance. */
  private async sendTier(c: Commitment, tier: Tier): Promise<void> {
    const hex = c.signed[tier];
    if (!hex || this.haltReason) return;
    const tip = await this.o.chain.tip();
    if (!this.canDeliver(c, tip)) return;
    const result = await this.o.chain.send(hex);
    const accepted = result.ok || ACCEPTED.test(result.error);
    if (!accepted) {
      this.log(`commitment ${c.txid}: D_${tier} not accepted: ${result.error}`);
      return;
    }
    if (c.sent[tier] === undefined) this.record({ kind: "sent", txid: c.txid, tier, height: tip });
  }

  private async sendRefund(c: Commitment, built: Built, kinds: RefundKind[]): Promise<void> {
    const s_r = kinds[0].endsWith("now")
      ? refundSecret(this.o.serverSecret, built.template.template_id)
      : undefined;
    for (const kind of kinds) {
      const vout = kind.startsWith("P") ? 0 : 1;
      if (await this.o.chain.spentOnChain(c.txid, vout)) continue;
      const result = await this.o.chain.send(txHex(refundTx(built, c.txid, kind, s_r)));
      if (
        !result.ok &&
        !ACCEPTED.test(result.error) && !/missing-inputs|missingorspent/i.test(result.error)
      )
        this.logLimited(`${c.txid}:${kind}`, `commitment ${c.txid}: ${kind} not accepted: ${result.error}`);
    }
  }

  private readonly lastLogged = new Map<string, number>();

  /** Logs `line` at most once every LOG_EVERY_MS per key: a refund is retried each pass while a delivery is in the mempool . */
  private logLimited(key: string, line: string): void {
    const now = (this.o.now ?? Date.now)();
    const last = this.lastLogged.get(key);
    if (last !== undefined && now - last < LOG_EVERY_MS) return;
    this.lastLogged.set(key, now);
    this.log(line);
  }

/**
   * Refunds first, then deliveries: a failing signature or node call for one commitment is
   * logged and skipped, so it never starves the refunds or the deliveries of the others.
 */
  private async sendDue(tip: number): Promise<void> {
    const open = [...this.commitments.values()];
    for (const c of open) await this.guarded(c, () => this.refundDue(c, tip));
    // Deliveries in journal order, up to `parallel` commitments signing at once.
    await runLimited(open, Math.max(1, this.o.parallel ?? 1), (c) => this.guarded(c, () => this.deliveryDue(c, tip)));
  }

  private async guarded(c: Commitment, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (error instanceof StoreLockLost) this.lockLost(error);
      this.lastError = { at: (this.o.now ?? Date.now)(), text: `commitment ${c.txid}: ${error instanceof Error ? error.message : "failed"}` };
      this.logLimited(`${c.txid}:error`, `commitment ${c.txid}: ${error instanceof Error ? error.message : "failed"}; skipped this pass`);
    }
  }

  private async refundDue(c: Commitment, tip: number): Promise<void> {
    const built = this.built.get(c.templateId) as Built;
    if (c.outcome) {
      // a refund confirmed for one output; keep sending the other one until both outputs are spent.
      if (c.state === "delivered" || this.bothSpent.has(c.txid)) return;
      const kinds: RefundKind[] | null =
        c.reason !== null ? ["P_now", "F_now"] : tip + 1 >= c.h_c + this.terms.N ? ["P_later", "F_later"] : null;
      if (!kinds) return;
      if ((await this.o.chain.spentOnChain(c.txid, 0)) && (await this.o.chain.spentOnChain(c.txid, 1))) {
        this.bothSpent.add(c.txid);
        return;
      }
      await this.sendRefund(c, built, kinds);
      return;
    }
    // Kill switch (§6.2.12): once the sale stopped, every open commitment is refunded now, even one whose
    // delivery is out. Whichever confirms first wins; a refunded one withdraws its items.
    if ((c.state === "assigned" || c.state === "waiting") && this.stopped) this.refuse(c, "the sale stopped");
    // §6.2.11 item 6: once no delivery can be sent, refund now.
    else if ((c.state === "assigned" || c.state === "waiting") && !this.canDeliver(c, tip))
      this.refuse(c, "no delivery confirmed before the deadline");
    if (c.state === "refund-now") {
      await this.sendRefund(c, built, ["P_now", "F_now"]);
      // From h_c + N a refund later is valid too; it needs no s_r and also reaches the buyer.
      if (tip + 1 >= c.h_c + this.terms.N) await this.sendRefund(c, built, ["P_later", "F_later"]);
      return;
    }
    // A refund later is valid from block h_c + N for anything not delivered or refunded.
    if (tip + 1 >= c.h_c + this.terms.N) await this.sendRefund(c, built, ["P_later", "F_later"]);
  }

  private async deliveryDue(c: Commitment, tip: number): Promise<void> {
    if (c.outcome || c.state !== "assigned" || this.haltReason || !this.canDeliver(c, tip)) return;
    if (tip + 1 >= c.h_c + this.terms.N) return;
    const built = this.built.get(c.templateId) as Built;
    // Sign nothing more once either commitment output is spent.
    if ((await this.o.chain.spentOnChain(c.txid, 0)) || (await this.o.chain.spentOnChain(c.txid, 1))) return;
    const first = c.sent[1];
    let tier: Tier = 1;
    if (first !== undefined && tip >= first + this.terms.B) tier = 2;
    if (c.sent[2] !== undefined && tip >= (c.sent[2] as number) + this.terms.B) tier = 4;
    // D_2 and D_4 are signed only when they are due.
    await this.signTier(c, built, tier);
    await this.sendTier(c, tier);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Status

  /** Commitments waiting for their first delivery signature, in the order they are signed (journal order). */
  private signingQueue(): Commitment[] {
    return [...this.commitments.values()].filter(
      (c) => !c.outcome && ((c.state === "assigned" && !c.signed[1]) || c.state === "waiting"),
    );
  }

  private queueSignatures(list: Commitment[]): number {
    return list.reduce((sum, c) => sum + (this.built.get(c.templateId) as Built).template.q + 2, 0);
  }

  /** Seconds to sign `signatures`, at the signing rate divided by the admission margin (conservative), or null. */
  private etaSeconds(signatures: number): number | null {
    const rate = this.signingRate();
    if (rate === null || rate <= 0) return null;
    return Math.ceil((signatures / rate) * (this.o.admission?.margin ?? ADMISSION.margin));
  }

  /** What an operator needs to watch (cli.ts status): the queue, the rate, deadlines, refunds and the last error. */
  operatorStatus(): {
    tip: number | null;
    queue: { commitments: number; signatures: number; etaSeconds: number | null };
    signaturesPerSecond: number | null;
    oldest: { txid: string; h_c: number; blocksToDeadline: number | null } | null;
    pendingRefunds: number;
    lastError: { at: number; text: string } | null;
    /** Items a new template may still promise (`remaining`), null before the first tip is read. */
    remaining: number | null;
    /** Every item is delivered, held or withdrawn (PINS-6 §6.2.11 item 7). */
    soldOut: boolean;
  } {
    const queue = this.signingQueue();
    const signatures = this.queueSignatures(queue);
    const tip = this.lastTip;
    const open = [...this.commitments.values()].filter((c) => !c.outcome && (c.state === "assigned" || c.state === "waiting"));
    const oldest = open.sort((a, b) => a.h_c - b.h_c || a.index - b.index)[0] ?? null;
    const deadline = (c: Commitment): number => c.h_c + this.terms.N - this.terms.M - 2;
    const pendingRefunds = [...this.commitments.values()].filter(
      (c) => !c.outcome && (c.state === "refund-now" || (tip !== null && tip + 1 >= c.h_c + this.terms.N)),
    ).length;
    return {
      tip,
      queue: { commitments: queue.length, signatures, etaSeconds: this.etaSeconds(signatures) },
      signaturesPerSecond: this.signingRate(),
      oldest: oldest ? { txid: oldest.txid, h_c: oldest.h_c, blocksToDeadline: tip === null ? null : deadline(oldest) - tip } : null,
      pendingRefunds,
      lastError: this.lastError,
      remaining: tip === null ? null : this.remaining(tip),
      soldOut: this.available() === 0,
    };
  }

  status(): {
    halted: string | null;
    stopped: boolean;
    scanned: number | null;
    items: { total: number; free: number; held: number; delivered: number; withdrawn: number };
    commitments: Record<CommitmentState, number>;
    templates: number;
  } {
    const items = { total: this.o.items.length, free: 0, held: 0, delivered: 0, withdrawn: 0 };
    for (const state of this.itemState.values()) items[state.state] += 1;
    const commitments: Record<CommitmentState, number> = {
      "refund-now": 0,
      assigned: 0,
      delivered: 0,
      refunded: 0,
      dead: 0,
      waiting: 0,
    };
    for (const c of this.commitments.values()) commitments[c.state] += 1;
    return {
      halted: this.haltReason,
      stopped: this.stopped,
      scanned: this.scanned?.height ?? null,
      items,
      commitments,
      templates: this.built.size,
    };
  }

/**
   * What the site may show a buyer about one commitment: its state, the delivery or refund txid, the items it got,
   * its place in the signing queue with a conservative time estimate, the last height a delivery can go out, and
   * the height from which the buyer can refund alone. `id` is the commitment's txid or its template id.
 */
  commitment(
    id: string,
  ): {
    txid: string;
    state: CommitmentState;
    reason: string | null;
    delivery: string | null;
    refund: string | null;
    h_c: number;
    items: number[];
    queue: { position: number; ahead: number; etaSeconds: number | null } | null;
    sent: boolean;
    deliveryDeadline: number;
    refundLaterFrom: number;
  } | null {
    // A buyer may know the commitment's txid or only the template id the sale gave them.
    const c = this.commitments.get(id) ?? [...this.commitments.values()].find((x) => x.templateId === id);
    if (!c) return null;
    const delivery = c.state === "delivered" ? (c.outcome?.txid ?? null) : null;
    const refund = c.state === "refunded" || c.state === "dead" ? (c.outcome?.txid ?? null) : null;
    const queue = this.signingQueue();
    const index = queue.findIndex((q) => q.txid === c.txid);
    return {
      txid: c.txid,
      state: c.state,
      reason: c.reason,
      delivery,
      refund,
      h_c: c.h_c,
      // Only once delivered: an assignment not yet on chain would show which items come next (§8.4).
      items: c.state === "delivered" ? c.items.map((item) => (this.byKey.get(key(item)) as Item).number) : [],
      queue:
        index < 0
          ? null
          : { position: index + 1, ahead: index, etaSeconds: this.etaSeconds(this.queueSignatures(queue.slice(0, index + 1))) },
      sent: Object.keys(c.sent).length > 0,
      deliveryDeadline: c.h_c + this.terms.N - this.terms.M - 2,
      refundLaterFrom: c.h_c + this.terms.N,
    };
  }
}
