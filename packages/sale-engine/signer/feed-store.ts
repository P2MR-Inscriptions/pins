// SPDX-License-Identifier: Apache-2.0

/**
 * The public sale feed (`pins-sale-feed/1`), kept by the signer in its own store. The site reads it through the
 * signer socket and never writes it. A template is returned to a buyer only after its entry is on disk (fsynced).
 *
 * Append-only on disk. The file is always `JSON.stringify(feed, null, 1)` and a newline, so
 * every entry sits at the same depth and the document ends with the fixed tail `\n ]\n}\n`. An append overwrites
 * only that tail with `,\n<entry>\n ]\n}\n` and fsyncs the file: O(entry) bytes, never a rewrite, and the bytes
 * are exactly those a whole rewrite would give (the public format and its GET paging are unchanged). Only the new
 * entry is validated, in place (`extendReportInPlace`): no copy of the entries or of the templates map.
 *
 * A crash during an append can leave a torn tail. The entry it was writing was never returned to anyone, so the
 * signer (`open(path, { repair: true })`) cuts the file back to the last complete entry, closes the document and
 * says so; every other reader refuses a torn file. Before an append, the file must still be the one this store last
 * read or wrote (same inode and size): any other writer changes one of them, and the append is refused. This works
 * together with the store lock of store.ts, which keeps a second signer from writing at all.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { open as openAsync } from "node:fs/promises";
import { dirname, join } from "node:path";
import { appendEntry, emptyFeed, extendReportInPlace, validateFeed, type Feed, type FeedEntry, type FeedReport, type FeedTerms } from "../../sale/feed.ts";

type EntryBody = Parameters<typeof appendEntry>[1];

/** The fixed end of the document as written: the entries array and the object closed, and a newline. */
export const FEED_TAIL = "\n ]\n}\n";

/** An entry as it appears inside the document: indented two levels, as `JSON.stringify(feed, null, 1)` writes it. */
const entryText = (entry: FeedEntry): string => JSON.stringify(entry, null, 1).replace(/\n/g, "\n  ");

export class FeedStore {
  readonly path: string;
  private doc: Feed;
  private report: FeedReport;
  private stamp: string;
  private size: number;
  /** Run before every durable write; throws (writing nothing) if this process no longer holds the store lock. */
  guard: (() => void) | undefined;

  private constructor(path: string, doc: Feed, report: FeedReport) {
    this.path = path;
    this.doc = doc;
    this.report = report;
    this.stamp = stampOf(path);
    this.size = statSync(path).size;
  }

/**
   * Opens and validates the feed. A torn tail (a crash during an append) is refused, or with `repair` (the signer
   * only) cut back to the last complete entry, which `onRepair` is told about.
 */
  static open(path: string, options: { repair?: boolean; onRepair?: (text: string) => void; guard?: () => void } = {}): FeedStore {
    if (!existsSync(path)) throw new Error(`no sale feed at ${path}; run the sale setup first`);
    let text = readFileSync(path, "utf8");
    let doc: Feed | null;
    try {
      doc = JSON.parse(text) as Feed;
    } catch {
      doc = null;
    }
    if (!doc || !text.endsWith(FEED_TAIL)) {
      const repaired = repairedText(text);
      if (!repaired) throw new Error(`the sale feed ${path} is not readable and cannot be repaired; check the store`);
      if (!options.repair) throw new Error(`the sale feed's last entry is torn: start the signer once so it repairs it, stop it, then try again`);
      options.guard?.();
      writeDurably(path, repaired.text);
      // Only the tail cut (a crash while writing it): every entry is complete and kept.
      const tailOnly = FEED_TAIL.startsWith(text.slice(repaired.cut));
      const bytes = `${text.length - repaired.cut} bytes`;
      (options.onRepair ?? (() => undefined))(
        tailOnly
          ? `the sale feed's torn file tail was cut (${bytes}) and the closing tail written again; every entry was complete and is kept`
          : `the sale feed's torn last entry was dropped (${bytes}); it was never returned to a buyer`,
      );
      text = repaired.text;
      doc = JSON.parse(text) as Feed;
    }
    const report = validateFeed(doc, { strict: true });
    if (!report.ok) throw new Error(`the sale feed does not validate: ${report.problems.map((p) => p.message).join("; ")}`);
    if (`${JSON.stringify(doc, null, 1)}\n` !== text) throw new Error(`the sale feed ${path} is not in the stored format; check the store`);
    const store = new FeedStore(path, doc, report);
    store.guard = options.guard;
    return store;
  }

  get document(): Feed {
    return this.doc;
  }

  get state(): FeedReport {
    return this.report;
  }

  /** Writes a new feed whose only entry is the terms. Refuses if a feed is already there. */
  static create(path: string, terms: FeedTerms): FeedStore {
    if (existsSync(path)) throw new Error(`a sale feed already exists at ${path}; it is append-only and is never replaced`);
    const doc = emptyFeed();
    appendEntry(doc, { kind: "terms", terms });
    const report = validateFeed(doc, { strict: true });
    if (!report.ok) throw new Error(`the terms do not validate: ${report.problems.map((p) => p.message).join("; ")}`);
    writeDurably(path, `${JSON.stringify(doc, null, 1)}\n`);
    return new FeedStore(path, doc, report);
  }

  /** The new entry and the bytes that replace the tail; nothing is changed yet. Throws if the entry does not validate. */
  private prepare(body: EntryBody): { entry: FeedEntry; bytes: Buffer; at: number } {
    this.guard?.();
    if (stampOf(this.path) !== this.stamp) throw new FeedChanged(this.path);
    const entry = appendEntry(this.doc, body);
    const problems = extendReportInPlace(this.report, entry, { strict: true });
    // appendEntry added it to the entries; only a valid entry stays.
    this.doc.entries.pop();
    if (problems.length > 0) throw new Error(`the new feed entry does not validate: ${problems.map((p) => p.message).join("; ")}`);
    return { entry, bytes: Buffer.from(`,\n  ${entryText(entry)}${FEED_TAIL}`), at: this.size - FEED_TAIL.length };
  }

  private commit(entry: FeedEntry, written: number): FeedReport {
    this.doc.entries.push(entry);
    this.size += written - FEED_TAIL.length;
    this.stamp = stampOf(this.path);
    return this.report;
  }

/**
   * Appends one entry, durably (operator CLI). Throws FeedChanged, writing nothing, if the file changed since this
   * store read it; throws, leaving the file as it was, if the new entry does not validate.
 */
  append(body: EntryBody): FeedReport {
    const reportBefore = snapshot(this.report);
    const { entry, bytes, at } = this.prepare(body);
    try {
      const fd = openSync(this.path, "r+");
      try {
        let done = 0;
        while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done, at + done);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      restore(this.report, reportBefore, entry);
      throw error;
    }
    return this.commit(entry, bytes.length);
  }

/**
   * The signer's append: the same bytes and checks as `append`, written and fsynced asynchronously so the event loop
   * keeps serving deliveries, refunds and the socket while the disk flushes. Callers serialize appends (the engine's
   * issuance queue); a second append while one is in flight is refused.
 */
  async appendAsync(body: EntryBody): Promise<FeedReport> {
    if (this.writing) throw new Error("a feed append is already in flight");
    this.writing = true;
    try {
      const reportBefore = snapshot(this.report);
      const { entry, bytes, at } = this.prepare(body);
      try {
        const handle = await openAsync(this.path, "r+");
        try {
          let done = 0;
          while (done < bytes.length) done += (await handle.write(bytes, done, bytes.length - done, at + done)).bytesWritten;
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch (error) {
        restore(this.report, reportBefore, entry);
        throw error;
      }
      return this.commit(entry, bytes.length);
    } finally {
      this.writing = false;
    }
  }

  private writing = false;
}

/** The parts of a report an append changes, to undo it when the write fails. */
function snapshot(report: FeedReport): Pick<FeedReport, "head" | "length" | "stopped"> {
  return { head: report.head, length: report.length, stopped: report.stopped };
}

function restore(report: FeedReport, before: ReturnType<typeof snapshot>, entry: FeedEntry): void {
  if (entry.kind === "template") report.templates.delete(entry.template.template_id);
  report.head = before.head;
  report.length = before.length;
  report.stopped = before.stopped;
}

/**
 * The document cut back to its last complete entry and closed again, or null when no such cut validates. An entry
 * ends with `\n  }` (two spaces: deeper objects are indented further), so the last one is found from the end.
 */
function repairedText(text: string): { text: string; cut: number } | null {
  let from = text.length;
  for (let tries = 0; tries < 3; tries += 1) {
    const end = text.lastIndexOf("\n  }", from);
    if (end < 0) return null;
    const cut = end + 4;
    const candidate = `${text.slice(0, cut)}${FEED_TAIL}`;
    try {
      const doc = JSON.parse(candidate) as Feed;
      if (validateFeed(doc, { strict: true }).ok && `${JSON.stringify(doc, null, 1)}\n` === candidate) return { text: candidate, cut };
    } catch {
      // try the entry before
    }
    from = end - 1;
  }
  return null;
}

/** The feed file changed under this store: another writer ran, so its view of the feed is stale. */
export class FeedChanged extends Error {
  constructor(path: string) {
    super(`${path} was changed by another writer since the signer read it; stop the signer and check the store`);
  }
}

function stampOf(path: string): string {
  const stat = statSync(path);
  return `${stat.dev}:${stat.ino}:${stat.size}`;
}

/** Writes `text` to `path` through a temporary file, a rename and two fsyncs. */
export function writeDurably(path: string, text: string): void {
  const temp = join(dirname(path), `.${Date.now()}.${process.pid}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    const bytes = Buffer.from(text);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const dir = openSync(dirname(path), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}
