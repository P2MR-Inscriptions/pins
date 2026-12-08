// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { askSigner, feedHealth, formatStatus, journalHealth, statusVerdict, type StatusReport } from "./status.ts";

const dir = mkdtempSync(join(tmpdir(), "sale-status-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const NOW = 1_700_000_000_000;
function healthy(): StatusReport {
  return {
    now: NOW,
    signer: {
      halted: null,
      stopped: false,
      scanned: 500,
      items: { total: 100, free: 90, held: 5, delivered: 5, withdrawn: 0 },
      commitments: {},
      operator: {
        tip: 500,
        queue: { commitments: 2, signatures: 8, etaSeconds: 20 },
        signaturesPerSecond: 0.8,
        oldest: { txid: "aa".repeat(32), h_c: 499, blocksToDeadline: 1_400 },
        pendingRefunds: 0,
        lastError: null,
      },
    },
    signerError: null,
    node: { problems: [], tipAgeSeconds: 60, blocks: 500, headers: 500, peers: 8 },
    journal: { records: 40, tornLastLine: false, badLines: 0, bytes: 4_000 },
    feed: { entries: 12, problems: [] },
  };
}

test("status verdict: a healthy sale is OK (exit 0)", () => {
  const verdict = statusVerdict(healthy());
  assert.deepEqual(verdict, { level: "OK", exitCode: 0, findings: [] });
  assert.match(formatStatus(healthy(), verdict), /^sale status: OK\nstate: +open/);
});

test("status verdict: CRITICAL (exit 2) when the signer is down or halted, the node is unhealthy, the files are bad, or the queue misses a deadline", () => {
  const cases: [string, (r: StatusReport) => void, RegExp][] = [
    ["down", (r) => { r.signer = null; r.signerError = "connect ENOENT"; }, /does not answer: connect ENOENT/],
    ["halted", (r) => { (r.signer as NonNullable<StatusReport["signer"]>).halted = "leak"; }, /halted: leak/],
    ["node down", (r) => { r.node = null; }, /node does not answer/],
    ["node stale", (r) => { (r.node as NonNullable<StatusReport["node"]>).problems = ["the node's tip is 200 minutes old"]; }, /node: the node's tip/],
    ["feed", (r) => { r.feed = { entries: 0, problems: ["bad hash"] }; }, /feed: bad hash/],
    ["journal", (r) => { r.journal = { records: 3, tornLastLine: false, badLines: 1, bytes: 10 }; }, /1 unreadable lines/],
    ["eta", (r) => { r.signer!.operator.queue.etaSeconds = 1_400 * 60; }, /more than the 1400 minutes left/],
    ["past deadline", (r) => { r.signer!.operator.oldest!.blocksToDeadline = 0; }, /past its delivery deadline/],
  ];
  for (const [name, change, finding] of cases) {
    const report = healthy();
    change(report);
    const verdict = statusVerdict(report);
    assert.equal(verdict.level, "CRITICAL", name);
    assert.equal(verdict.exitCode, 2, name);
    assert.ok(verdict.findings.some((f) => finding.test(f)), `${name}: ${verdict.findings.join(" | ")}`);
  }
});

test("status verdict: WARNING (exit 1) for a slow queue, an old tip, a recent error or a torn journal line; a stopped sale is OK", () => {
  const cases: [string, (r: StatusReport) => void, RegExp][] = [
    ["half the time", (r) => { r.signer!.operator.queue.etaSeconds = 700 * 60; }, /minutes of the 1400 left/],
    ["old tip", (r) => { r.node!.tipAgeSeconds = 45 * 60; }, /tip is 45 minutes old/],
    ["error", (r) => { r.signer!.operator.lastError = { at: NOW - 60_000, text: "commitment x: worker lost" }; }, /recent error: commitment x/],
    ["torn", (r) => { r.journal!.tornLastLine = true; }, /torn/],
    ["no rate", (r) => { r.signer!.operator.signaturesPerSecond = null; }, /no signing rate/],
  ];
  for (const [name, change, finding] of cases) {
    const report = healthy();
    change(report);
    const verdict = statusVerdict(report);
    assert.equal(verdict.level, "WARNING", name);
    assert.equal(verdict.exitCode, 1, name);
    assert.ok(verdict.findings.some((f) => finding.test(f)), `${name}: ${verdict.findings.join(" | ")}`);
  }
  const old = healthy();
  old.signer!.operator.lastError = { at: NOW - 16 * 60_000, text: "old" };
  assert.equal(statusVerdict(old).level, "OK", "an error older than 15 minutes is history");
  const stopped = healthy();
  stopped.signer!.stopped = true;
  stopped.signer!.operator.signaturesPerSecond = null;
  assert.equal(statusVerdict(stopped).level, "OK");
  assert.match(formatStatus(stopped, statusVerdict(stopped)), /stopped \(refunds only\)/);
});

test("journal health reads without writing: records, a torn last line, and bad lines before it", () => {
  const path = join(dir, "journal.jsonl");
  writeFileSync(path, '{"kind":"a"}\n{"kind":"b"}\n');
  assert.deepEqual(journalHealth(path), { records: 2, tornLastLine: false, badLines: 0, bytes: 26 });
  writeFileSync(path, '{"kind":"a"}\nnot json\n{"kind":"b"}\n{"kin');
  const h = journalHealth(path);
  assert.deepEqual([h?.records, h?.badLines, h?.tornLastLine], [2, 1, true]);
  assert.equal(journalHealth(join(dir, "missing.jsonl")), null);
});

test("feed health reports a feed that does not open as a problem", () => {
  const path = join(dir, "feed.json");
  writeFileSync(path, "{}");
  const h = feedHealth(path);
  assert.equal(h?.entries, 0);
  assert.equal(h?.problems.length, 1);
});

test("askSigner sends one status request and reads one answer line; a refusal or silence is an error", async () => {
  const socketPath = join(dir, "s.sock");
  let mode: "ok" | "refuse" | "silent" = "ok";
  const seen: unknown[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("data", (chunk) => {
      const request = JSON.parse(chunk.toString().trim());
      seen.push(request);
      if (mode === "ok") socket.write(`${JSON.stringify({ id: request.id, ok: true, result: { stopped: false } })}\n`);
      if (mode === "refuse") socket.write(`${JSON.stringify({ id: request.id, ok: false, error: "no" })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    assert.deepEqual(await askSigner(socketPath, "status"), { stopped: false });
    assert.deepEqual(seen, [{ id: 1, method: "status" }]);
    mode = "refuse";
    await assert.rejects(askSigner(socketPath, "status"), /no/);
    mode = "silent";
    await assert.rejects(askSigner(socketPath, "status", 100), /no answer within 100 ms/);
    await assert.rejects(askSigner(join(dir, "none.sock"), "status"), /ENOENT/);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("status reports sold out, and what can still be promised before it", () => {
  const r = healthy();
  (r.signer as { operator: Record<string, unknown> }).operator.soldOut = true;
  const out = formatStatus(r, statusVerdict(r));
  assert.match(out, /state: +SOLD OUT \(open commitments are still delivered or refunded\)/);
  assert.match(out, /items: .*; sold out/);
  assert.equal(statusVerdict(r).level, "OK", "sold out is not a fault");
  const open = healthy();
  (open.signer as { operator: Record<string, unknown> }).operator.remaining = 37;
  assert.match(formatStatus(open, statusVerdict(open)), /37 can still be promised/);
});
