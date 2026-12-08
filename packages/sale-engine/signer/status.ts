// SPDX-License-Identifier: Apache-2.0

/**
 * `status` of the operator CLI: read-only, no key, safe while the signer runs. It asks the signer on its socket,
 * reads its own node's health, and checks the journal and feed files without writing them. `statusVerdict` turns
 * the report into OK, WARNING or CRITICAL with the reasons, and the CLI exits 0, 1 or 2, for a systemd timer or cron.
 * Nothing here names a collection.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { FeedStore } from "./feed-store.ts";

export type SignerStatus = {
  halted: string | null;
  stopped: boolean;
  scanned: number | null;
  items: { total: number; free: number; held: number; delivered: number; withdrawn: number };
  commitments: Record<string, number>;
  operator: {
    tip: number | null;
    queue: { commitments: number; signatures: number; etaSeconds: number | null };
    signaturesPerSecond: number | null;
    oldest: { txid: string; h_c: number; blocksToDeadline: number | null } | null;
    pendingRefunds: number;
    lastError: { at: number; text: string } | null;
    remaining?: number | null;
    soldOut?: boolean;
  };
};

export type StatusReport = {
  now: number;
  signer: SignerStatus | null;
  signerError: string | null;
  node: { problems: string[]; tipAgeSeconds: number | null; blocks: number | null; headers: number | null; peers: number | null } | null;
  journal: { records: number; tornLastLine: boolean; badLines: number; bytes: number } | null;
  feed: { entries: number; problems: string[] } | null;
};

export type Thresholds = {
  /** Seconds per block, to compare the queue's ETA with block deadlines. */
  blockSeconds: number;
  /** WARNING when the queue's ETA passes this share of the oldest commitment's time to its deadline. */
  etaShare: number;
  /** WARNING when the node's tip is older than this (CRITICAL is the signer's own limit, from node problems). */
  tipAgeWarnSeconds: number;
  /** WARNING when the last error is more recent than this. */
  errorWindowSeconds: number;
};

export const THRESHOLDS: Thresholds = { blockSeconds: 60, etaShare: 0.5, tipAgeWarnSeconds: 30 * 60, errorWindowSeconds: 15 * 60 };

export type Verdict = { level: "OK" | "WARNING" | "CRITICAL"; exitCode: 0 | 1 | 2; findings: string[] };

/** OK, WARNING or CRITICAL, with every reason. Pure: tests and the timer read the same rules. */
export function statusVerdict(report: StatusReport, t: Thresholds = THRESHOLDS): Verdict {
  const critical: string[] = [];
  const warning: string[] = [];
  const s = report.signer;
  if (!s) critical.push(`the signer does not answer: ${report.signerError ?? "no answer"}`);
  if (s?.halted) critical.push(`the signer is halted: ${s.halted}`);
  if (!report.node) critical.push("the signer's node does not answer");
  else {
    for (const p of report.node.problems) critical.push(`node: ${p}`);
    if (report.node.problems.length === 0 && report.node.tipAgeSeconds !== null && report.node.tipAgeSeconds > t.tipAgeWarnSeconds)
      warning.push(`node: the tip is ${Math.round(report.node.tipAgeSeconds / 60)} minutes old`);
  }
  if (!report.feed) critical.push("the feed file cannot be read");
  else for (const p of report.feed.problems) critical.push(`feed: ${p}`);
  if (!report.journal) critical.push("the journal file cannot be read");
  else {
    if (report.journal.badLines > 0) critical.push(`journal: ${report.journal.badLines} unreadable lines before the last one`);
    if (report.journal.tornLastLine) warning.push("journal: the last line is torn (a crash mid-write); the signer drops it on start");
  }
  if (s) {
    const o = s.operator;
    if (o.oldest && o.oldest.blocksToDeadline !== null) {
      const left = o.oldest.blocksToDeadline * t.blockSeconds;
      const eta = o.queue.etaSeconds;
      if (o.oldest.blocksToDeadline <= 0) critical.push(`commitment ${o.oldest.txid} is past its delivery deadline; it is refunded now`);
      else if (eta !== null && eta >= left) critical.push(`the queue needs about ${Math.ceil(eta / 60)} minutes, more than the ${Math.floor(left / 60)} minutes left to the oldest deadline`);
      else if (eta !== null && eta >= left * t.etaShare) warning.push(`the queue needs about ${Math.ceil(eta / 60)} minutes of the ${Math.floor(left / 60)} left to the oldest deadline`);
    }
    if (o.lastError && report.now - o.lastError.at < t.errorWindowSeconds * 1000)
      warning.push(`recent error: ${o.lastError.text}`);
    if (o.queue.commitments > 0 && (o.signaturesPerSecond === null || o.signaturesPerSecond <= 0) && !s.stopped)
      warning.push("commitments are queued and no signing rate is known");
  }
  const findings = [...critical, ...warning];
  if (critical.length > 0) return { level: "CRITICAL", exitCode: 2, findings };
  if (warning.length > 0) return { level: "WARNING", exitCode: 1, findings };
  return { level: "OK", exitCode: 0, findings };
}

/** The status report as lines for a person. */
export function formatStatus(report: StatusReport, verdict: Verdict): string {
  const s = report.signer;
  const o = s?.operator;
  const minutes = (sec: number | null | undefined): string => (sec === null || sec === undefined ? "unknown" : `${Math.ceil(sec / 60)} min`);
  const lines = [
    `sale status: ${verdict.level}`,
    `state:          ${!s ? "not answering" : s.halted ? `HALTED (${s.halted})` : s.stopped ? "stopped (refunds only)" : o?.soldOut ? "SOLD OUT (open commitments are still delivered or refunded)" : "open"}`,
    `queue:          ${o ? `${o.queue.commitments} commitments, ${o.queue.signatures} signatures, drains in ${minutes(o.queue.etaSeconds)}` : "unknown"}`,
    `signing rate:   ${o?.signaturesPerSecond ? `${o.signaturesPerSecond.toFixed(2)} signatures/s` : "unknown"}`,
    `oldest:         ${o?.oldest ? `${o.oldest.txid} (block ${o.oldest.h_c}), ${o.oldest.blocksToDeadline ?? "?"} blocks to its deadline` : "none open"}`,
    `refunds due:    ${o?.pendingRefunds ?? "unknown"}`,
    `items:          ${s ? `${s.items.delivered} delivered, ${s.items.held} held, ${s.items.free} free, ${s.items.withdrawn} withdrawn of ${s.items.total}${o?.soldOut ? "; sold out" : typeof o?.remaining === "number" ? `; ${o.remaining} can still be promised` : ""}` : "unknown"}`,
    `last error:     ${o?.lastError ? `${new Date(o.lastError.at).toISOString()} ${o.lastError.text}` : "none"}`,
    `node:           ${report.node ? `tip ${report.node.blocks ?? "?"} / headers ${report.node.headers ?? "?"}, ${report.node.peers ?? "?"} peers, tip ${minutes(report.node.tipAgeSeconds)} old${report.node.problems.length ? `; ${report.node.problems.join("; ")}` : ""}` : "not answering"}`,
    `journal:        ${report.journal ? `${report.journal.records} records, ${report.journal.bytes} bytes${report.journal.tornLastLine ? ", torn last line" : ""}${report.journal.badLines ? `, ${report.journal.badLines} bad lines` : ""}` : "unreadable"}`,
    `feed:           ${report.feed ? `${report.feed.entries} entries${report.feed.problems.length ? `; ${report.feed.problems.join("; ")}` : ", valid"}` : "unreadable"}`,
  ];
  for (const f of verdict.findings) lines.push(`  - ${f}`);
  return `${lines.join("\n")}\n`;
}

/** The journal, read without writing: complete records, a torn last line, and unreadable lines before it. */
export function journalHealth(path: string): StatusReport["journal"] {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  let records = 0;
  let badLines = 0;
  for (const line of lines) {
    if (line.trim() === "") continue;
    try {
      JSON.parse(line);
      records += 1;
    } catch {
      badLines += 1;
    }
  }
  return { records, tornLastLine: last.trim() !== "", badLines, bytes: statSync(path).size };
}

/** The feed, opened and validated (FeedStore.open reads only). */
export function feedHealth(path: string): StatusReport["feed"] {
  try {
    const store = FeedStore.open(path);
    return { entries: store.document.entries.length, problems: [] };
  } catch (error) {
    return { entries: 0, problems: [error instanceof Error ? error.message : "invalid"] };
  }
}

/** One request on the signer's socket; rejects on no answer within `timeoutMs`. */
export function askSigner<T>(socketPath: string, method: string, timeoutMs = 5_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no answer within ${timeoutMs} ms`));
    }, timeoutMs);
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: 1, method })}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.end();
      const answer = JSON.parse(buffer.slice(0, end)) as { ok: boolean; result?: T; error?: string };
      if (answer.ok) resolve(answer.result as T);
      else reject(new Error(answer.error ?? "refused"));
    });
  });
}
