// SPDX-License-Identifier: Apache-2.0

/**
 * The ledger on disk: `ledger.jsonl` in one directory, behind the directory lock, one writer at a time. Every event is
 * checked by the pure rules of `ledger.ts` before it is written, then written and fsynced. A chain-broken or corrupt
 * line refuses to open; a torn last line is cut off and reported.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LEDGER_VERSION, applyEvent, lineHash, replay, viewOf, type EventName, type LedgerLine, type Send } from "../ledger.ts";
import type { LedgerView } from "../types.ts";
import { Journal } from "./journal.ts";
import { StoreLocked, takeStoreLock, type StoreLockRelease } from "./lock.ts";

export class LedgerStore {
  readonly dir: string;
  readonly mainnet: boolean;
  readonly truncated: number;
  private readonly journal: Journal;
  private readonly release: StoreLockRelease;
  private lines: string[];
  private sends: Map<string, Send>;
  private headHash: string;
  /** Clock for `at`; tests may replace it. */
  now: () => Date = () => new Date();

  private constructor(dir: string, mainnet: boolean, journal: Journal, release: StoreLockRelease, lines: string[], truncated: number) {
    this.dir = dir;
    this.mainnet = mainnet;
    this.journal = journal;
    this.release = release;
    this.lines = lines;
    this.truncated = truncated;
    const { sends, head } = replay(lines, mainnet);
    this.sends = sends;
    this.headHash = head.hash;
  }

  static open(dir: string, options: { mainnet: boolean }): LedgerStore {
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
        return new LedgerStore(dir, options.mainnet, journal, release, lines, truncated);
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

  /** Checks the event against the rules, then writes and fsyncs it. Nothing is written when it is refused. */
  append(send: string, kind: EventName, fields: Record<string, unknown> = {}): Send {
    const line: LedgerLine = { v: LEDGER_VERSION, seq: this.lines.length, prev: this.headHash, at: this.now().toISOString(), send, kind, ...fields };
    const raw = JSON.stringify(line);
    // Apply to a copy first: a refused event changes nothing.
    const trial = new Map([...this.sends].map(([id, s]) => [id, structuredClone(s)]));
    applyEvent(trial, JSON.parse(raw) as LedgerLine, this.mainnet);
    this.journal.appendLine(raw);
    this.lines.push(raw);
    this.headHash = lineHash(raw);
    this.sends = trial;
    return this.sends.get(send)!;
  }

  close(): void {
    this.journal.close();
    this.release();
  }
}
