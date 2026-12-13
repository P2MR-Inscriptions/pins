// SPDX-License-Identifier: Apache-2.0

/**
 * The ledger on disk: `ledger.jsonl` in one directory, behind the directory lock, one writer at a time. Every event is
 * checked by the pure rules of `ledger.ts` before it is written, then written and fsynced. A chain-broken or corrupt
 * line refuses to open; a torn last line is cut off and reported.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LEDGER_VERSION, ZERO_HASH, applyEvent, ledgerNetwork, lineHash, replanView, replay, viewOf, type EventName, type LedgerLine, type Send } from "../ledger.ts";
import type { LedgerView } from "../types.ts";
import { Journal } from "./journal.ts";
import { StoreLocked, takeStoreLock, type StoreLockRelease } from "./lock.ts";

export class LedgerStore {
  readonly dir: string;
  readonly network: string;
  readonly mainnet: boolean;
  readonly truncated: number;
  private readonly journal: Journal;
  private readonly release: StoreLockRelease;
  private lines: string[];
  /** The hash of every line, in order, so a verdict can name any head the ledger had. */
  private hashes: string[];
  private sends: Map<string, Send>;
  private headHash: string;
  /** Clock for `at`; tests may replace it. */
  now: () => Date = () => new Date();

  private constructor(dir: string, network: string, journal: Journal, release: StoreLockRelease, lines: string[], truncated: number) {
    this.dir = dir;
    this.network = network;
    this.mainnet = network === "mainnet";
    this.journal = journal;
    this.release = release;
    this.lines = lines;
    this.truncated = truncated;
    const { sends, head } = replay(lines);
    this.sends = sends;
    this.headHash = head.hash;
    this.hashes = lines.map((l) => lineHash(l));
  }

  /**
   * Opens the ledger of `network`. A new ledger records its network as its first line; an existing ledger of another
   * network is refused. Without `network` (status) the ledger's own network is used.
   */
  static open(dir: string, options: { network?: string; log?: (line: string) => void }): LedgerStore {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let release: StoreLockRelease;
    try {
      release = takeStoreLock(dir);
    } catch (error) {
      if (error instanceof StoreLocked) throw new Error(`the transfer ledger is in use by process ${error.pid}; stop the other command first`, { cause: error });
      throw error;
    }
    try {
      const { journal, lines, truncated } = Journal.open(join(dir, "ledger.jsonl"), { guard: release.assertHeld });
      try {
        if (truncated > 0) (options.log ?? ((l: string) => console.error(l)))(`WARNING: the ledger's last line was torn (${truncated} bytes cut off). Check the last action before going on.`);
        const recorded = lines.length > 0 ? ledgerNetwork(lines) : null;
        if (recorded && options.network && recorded !== options.network) throw new Error(`this ledger is for ${recorded}, not ${options.network}`);
        const network = recorded ?? options.network;
        if (!network) throw new Error("the ledger is empty and no network was given");
        const store = new LedgerStore(dir, network, journal, release, lines, truncated);
        if (!recorded) store.appendRaw({ v: LEDGER_VERSION, seq: 0, prev: ZERO_HASH, at: store.now().toISOString(), send: "", kind: "opened", network });
        return store;
      } catch (error) {
        journal.close();
        throw error;
      }
    } catch (error) {
      release();
      throw error;
    }
  }

  head(): { seq: number; hash: string } {
    return { seq: this.lines.length - 1, hash: this.headHash };
  }

  send(sendId: string): Send | undefined {
    return this.sends.get(sendId);
  }

  byRequest(requestId: string): Send | undefined {
    return [...this.sends.values()].find((s) => s.requestId === requestId);
  }

  all(): Send[] {
    return [...this.sends.values()];
  }

  view(except?: string): LedgerView {
    return viewOf(this.sends, except);
  }

  /** The view for planning the request of `send` again: see `replanView`. */
  replanView(send: Send): LedgerView {
    return replanView(this.sends, send);
  }

  /** The hash of line `seq`, or null when the ledger has no such line. */
  hashAt(seq: number): string | null {
    return this.hashes[seq] ?? null;
  }

  /** Checks an event against the rules without writing it (throws when it would be refused). */
  check(send: string, kind: EventName, fields: Record<string, unknown> = {}): void {
    this.trial({ v: LEDGER_VERSION, seq: this.lines.length, prev: this.headHash, at: this.now().toISOString(), send, kind, ...fields });
  }

  /** Checks the event against the rules, then writes and fsyncs it. Nothing is written when it is refused. */
  append(send: string, kind: EventName, fields: Record<string, unknown> = {}): Send {
    this.appendRaw({ v: LEDGER_VERSION, seq: this.lines.length, prev: this.headHash, at: this.now().toISOString(), send, kind, ...fields });
    return this.sends.get(send)!;
  }

  // The whole send map is cloned for every event on purpose: the trial apply is what keeps a refused event off disk.
  private trial(line: LedgerLine): Map<string, Send> {
    const trial = new Map([...this.sends].map(([id, s]) => [id, structuredClone(s)]));
    applyEvent(trial, JSON.parse(JSON.stringify(line)) as LedgerLine, this.mainnet);
    return trial;
  }

  private appendRaw(line: LedgerLine): void {
    const raw = JSON.stringify(line);
    const trial = this.trial(line);
    this.journal.appendLine(raw);
    this.lines.push(raw);
    this.headHash = lineHash(raw);
    this.hashes.push(this.headHash);
    this.sends = trial;
  }

  close(): void {
    this.journal.close();
    this.release();
  }
}
