// SPDX-License-Identifier: Apache-2.0

/**
 * The signer's durable store: an append-only file of JSON lines, one record per line. Every append is
 * written and fsynced before the call returns, so a record that a caller acted on (an assignment, a signed
 * delivery) survives a crash or a power cut. On start the file is read back in full. A torn last line (the
 * computer stopped mid-write) is the only damage tolerated: it is cut off, and every earlier line must parse.
 *
 * Only fs calls the sealed site and signer units allow are used: open, write, fsync, ftruncate, read.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export type JournalRecord = { kind: string; [key: string]: unknown };

export class Journal {
  private readonly fd: number;
  readonly path: string;
  /** Run before every durable write; throws (writing nothing) if this process no longer holds the store lock. */
  guard: (() => void) | undefined;

  private constructor(path: string, fd: number) {
    this.path = path;
    this.fd = fd;
  }

  /** Opens the journal (creating it with mode 0600) and returns it with every record already in it. */
  static open(path: string, options: { guard?: () => void } = {}): { journal: Journal; records: JournalRecord[] } {
    const records: JournalRecord[] = [];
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
    if (fstatSync(fd).size !== keep) {
      journal.guard?.();
      ftruncateSync(fd, keep);
      fsyncSync(fd);
    }
    return { journal, records };
  }

  /** Writes one record and fsyncs it. Returns only once it is on disk. */
  append(record: JournalRecord): void {
    this.guard?.();
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.from(line);
    let written = 0;
    while (written < bytes.length) written += writeSync(this.fd, bytes, written, bytes.length - written);
    fsyncSync(this.fd);
  }

  close(): void {
    closeSync(this.fd);
  }
}
