// SPDX-License-Identifier: Apache-2.0
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";

/** How the test indexer answers every read except /status and the first snapshot. */
type Mode = "ok" | "missing" | "error" | "bad" | "junk" | "drop" | "hang";
let mode: Mode = "ok";
let indexer: Server;
let explorer: Server;
let base = "";

const cachedId = `${"ab".repeat(32)}i0`;
const liveId = `${"cd".repeat(32)}i0`;

function item(id: string, number: number) {
  const txid = id.slice(0, 64);
  return {
    id, txid, n: 0, number, contentType: "text/plain", bodySha256: "aa", bodyLength: 2,
    fields: [], createdHeight: 2, createdIndex: number, locationHeight: 2,
    location: { state: "located", txid, vout: 0, offset: "0", script: "00" },
    ownerAddress: "qb1mockowneraaaaaaaaaaaaaaaaaaaaaa", ownerScript: "00", leafIssuer: "", flags: [], burned: false, reinscription: false,
  };
}

function answer(res: import("node:http").ServerResponse, ok: () => unknown): void {
  if (mode === "hang") return;
  if (mode === "drop") { res.socket?.destroy(); return; }
  if (mode === "missing") { res.statusCode = 404; res.end(JSON.stringify({ error: "not found" })); return; }
  if (mode === "error") { res.statusCode = 500; res.end(JSON.stringify({ error: "internal" })); return; }
  if (mode === "bad") { res.statusCode = 400; res.end(JSON.stringify({ error: "bad request" })); return; }
  if (mode === "junk") { res.end("<html>not json</html>"); return; }
  res.end(JSON.stringify(ok()));
}

before(async () => {
  indexer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/status") {
      res.end(JSON.stringify({ network: "regtest", chain: "regtest", height: 9, hash: "a".repeat(64), stateHash: "b".repeat(64), inscriptions: 2 }));
      return;
    }
    if (url.pathname === "/collection") { res.end(JSON.stringify({ status: "absent" })); return; }
    if (url.pathname === "/inscriptions") {
      // The first snapshot holds one P2MR Inscription. Later reads follow the mode.
      if (url.searchParams.has("number")) { answer(res, () => ({ total: 0, inscriptions: [] })); return; }
      if (url.searchParams.get("sort") === "latest" && url.searchParams.get("limit") === "1000") {
        res.end(JSON.stringify({ total: 1, inscriptions: [item(cachedId, 0)] }));
        return;
      }
      answer(res, () => ({ total: 1, inscriptions: [item(cachedId, 0)] }));
      return;
    }
    if (url.pathname === `/inscription/${liveId}`) { answer(res, () => item(liveId, 1)); return; }
    if (url.pathname === `/content/${liveId}`) { if (mode === "ok") { res.setHeader("content-type", "text/plain"); res.end("hi"); } else answer(res, () => ({})); return; }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((ok) => indexer.listen(0, "127.0.0.1", () => ok()));
  process.env.INDEXER_URL = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
  process.env.MANIFEST = "config/does-not-exist.json";
  process.env.HOST = "127.0.0.1";
  process.env.RATE_PER_MINUTE = "1000";
  process.env.CONTENT_TIMEOUT_MS = "1000";
  delete process.env.QBIT_RPC_URL;
  delete process.env.QBIT_RPC_USER;
  delete process.env.QBIT_RPC_PASSWORD;
  delete process.env.QBIT_CONF;
  const { cache } = await import("../server/index-cache.ts");
  const { createExplorer } = await import("../server/index.ts");
  await cache.tick();
  assert.equal(cache.ready, true);
  explorer = createExplorer();
  await new Promise<void>((ok) => explorer.listen(0, "127.0.0.1", () => ok()));
  base = `http://127.0.0.1:${(explorer.address() as { port: number }).port}`;
});

after(async () => {
  explorer.closeAllConnections();
  explorer.close();
  indexer.closeAllConnections();
  await new Promise<void>((ok) => indexer.close(() => ok()));
});

async function get(path: string) {
  const r = await fetch(base + path);
  const text = await r.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, retryAfter: r.headers.get("retry-after"), type: r.headers.get("content-type") ?? "" };
}

test("indexerFailure: no answer and 5xx are 503 with Retry-After, other answers are 502, never 404", async () => {
  const { IndexerError } = await import("../server/index-cache.ts");
  const { indexerFailure, INDEXER_RETRY_AFTER } = await import("../server/api.ts");
  for (const status of [0, 500, 502, 503, 504]) {
    const mapped = indexerFailure(new IndexerError(status, "x"));
    assert.equal(mapped.status, 503, String(status));
    assert.equal(mapped.retryAfter, INDEXER_RETRY_AFTER);
  }
  for (const status of [200, 400, 401, 404, 409]) {
    const mapped = indexerFailure(new IndexerError(status, "x"));
    assert.equal(mapped.status, 502, String(status));
    assert.equal(mapped.retryAfter, null);
  }
});

test("indexerGet: a dropped connection, an HTTP error and a body that is not JSON are IndexerError with a status", async () => {
  const { IndexerError, indexerGet } = await import("../server/index-cache.ts");
  mode = "error";
  await assert.rejects(indexerGet(`/inscription/${liveId}`), (error: unknown) => error instanceof IndexerError && error.status === 500);
  mode = "missing";
  await assert.rejects(indexerGet(`/inscription/${liveId}`), (error: unknown) => error instanceof IndexerError && error.status === 404);
  mode = "junk";
  await assert.rejects(indexerGet(`/inscription/${liveId}`), (error: unknown) => error instanceof IndexerError && error.status === 200);
  mode = "drop";
  await assert.rejects(indexerGet(`/inscription/${liveId}`), (error: unknown) => error instanceof IndexerError && error.status === 0);
  mode = "ok";
});

test("a P2MR Inscription the indexer does not have is still 404", async () => {
  mode = "missing";
  const r = await get(`/api/inscription/${liveId}`);
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "P2MR Inscription not found");
  assert.equal(r.retryAfter, null);
  assert.equal((await get(`/api/content/${liveId}`)).status, 404);
  mode = "ok";
  assert.equal((await get(`/api/number/5`)).status, 404);
  assert.equal((await get(`/api/number/${"9".repeat(20)}`)).status, 404);
});

test("an indexer that errors, drops the connection or times out is 503 with Retry-After, not 404", async () => {
  for (const m of ["error", "drop", "hang"] as const) {
    mode = m;
    for (const path of [`/api/inscription/${liveId}`, `/api/content/${liveId}`, "/api/number/5", "/api/inscriptions?limit=5"]) {
      const r = await get(path);
      assert.equal(r.status, 503, `${m} ${path}`);
      assert.equal(r.retryAfter, "5", `${m} ${path}`);
      assert.match(r.type, /application\/json/);
      assert.equal(r.body.error, "Indexer unavailable. Try again shortly.");
    }
  }
  mode = "ok";
});

test("an unexpected indexer answer is 502", async () => {
  for (const m of ["bad", "junk"] as const) {
    mode = m;
    const r = await get(`/api/inscription/${liveId}`);
    assert.equal(r.status, 502, m);
    assert.equal(r.body.error, "The indexer gave an unexpected answer");
  }
  mode = "ok";
});

test("the snapshot keeps serving what it holds while the indexer is down, and live reads recover", async () => {
  mode = "error";
  const held = await get(`/api/inscription/${cachedId}`);
  assert.equal(held.status, 200);
  assert.equal(held.body.id, cachedId);
  // A neighbour read that fails drops the link and does not fail the page.
  assert.equal((await get("/api/number/0")).status, 200);
  mode = "ok";
  const live = await get(`/api/inscription/${liveId}`);
  assert.equal(live.status, 200);
  assert.equal(live.body.id, liveId);
  const content = await fetch(`${base}/api/content/${liveId}`);
  assert.equal(content.status, 200);
  assert.equal(await content.text(), "hi");
});

test("a static file that does not exist is 404, and a bad path escape is 404", async () => {
  assert.equal((await get("/no-such-file.css")).status, 404);
  assert.equal((await get("/%E0%A4%A.css")).status, 404);
  assert.equal((await get("/style.css")).status, 200);
});
