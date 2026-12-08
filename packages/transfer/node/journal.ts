// SPDX-License-Identifier: Apache-2.0

/**
 * The ledger file: a copy of `packages/sale-engine/signer/journal.ts`, changed in two ways only: records carry `kind`
 * (the event name), and `open` also returns each record's raw line, so the hash chain covers the exact bytes on disk.
 * Every append is written and fsynced before the call returns. A torn last line is cut off (and reported through
 * `truncated`); any earlier line that does not parse refuses to open.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export type JournalRecord = { kind: string; [key: string]: unknown };

export class Journal {
  private readonly fd: number;
  readonly path: string;
  /** Run before every durable write; throws (writing nothing) if this process no longer holds the lock. */
  guard: (() => void) | undefined;

  private constructor(path: string, fd: number) {
    this.path = path;
    this.fd = fd;
  }

  /** Opens the journal (creating it with mode 0600) and returns it with every record and its raw line. */
  static open(path: string, options: { guard?: () => void } = {}): { journal: Journal; records: JournalRecord[]; lines: string[]; truncated: number } {
    const records: JournalRecord[] = [];
    const lines: string[] = [];
    let keep = 0;
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      let offset = 0;
      for (const line of text.split("\n")) {
        const end = offset + Buffer.byteLength(line) + 1;
        if (end > Buffer.byteLength(text)) {
          // No newline after it: a torn last write. Everything before it is kept.
          break;
        }
        if (line.length > 0) {
          let record: JournalRecord;
          try {
            record = JSON.parse(line) as JournalRecord;
          } catch {
            throw new Error(`journal ${path}: line at byte ${offset} does not parse; refusing to start`);
          }
          if (!record || typeof record.kind !== "string") throw new Error(`journal ${path}: record at byte ${offset} has no kind`);
          records.push(record);
          lines.push(line);
        }
        offset = end;
        keep = offset;
      }
    }
    const created = !existsSync(path);
    const fd = openSync(path, "a+", 0o600);
    const journal = new Journal(path, fd);
    journal.guard = options.guard;
    if (created) {
      // A new file is durable only once its folder entry is.
      const dir = openSync(dirname(path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
    const size = fstatSync(fd).size;
    if (size !== keep) {
      journal.guard?.();
      ftruncateSync(fd, keep);
      fsyncSync(fd);
    }
    return { journal, records, lines, truncated: size - keep };
  }

  /** Writes one line and fsyncs it. Returns only once it is on disk. */
  appendLine(line: string): void {
    this.guard?.();
    const bytes = Buffer.from(`${line}\n`);
    let written = 0;
    while (written < bytes.length) written += writeSync(this.fd, bytes, written, bytes.length - written);
    fsyncSync(this.fd);
  }

  close(): void {
    closeSync(this.fd);
  }
}
