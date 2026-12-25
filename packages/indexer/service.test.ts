// SPDX-License-Identifier: Apache-2.0

/**
 * The indexer process with its three threads, against a small node over HTTP. The tests hold a thread at a chosen line
 * with a gate (shared memory), so what is answered meanwhile does not depend on how fast anything is. The time limits
 * only end a test that hangs.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setEnvironmentData, Worker } from "node:worker_threads";
import { encodeGenesisField } from "../inscriber/preflight.ts";
import { itemsLeaf } from "../inscriber/reveal.ts";
import { writeCompactSize } from "../inscriber/compact.ts";
import { startApi } from "./api.ts";
import { rawBlockHex } from "./chain.ts";
import { IndexerService, type IndexerServiceOptions } from "./service.ts";
import { LEAF_ISSUER_RULE_ERROR, OTHER_WRITER_ERROR, STATE_HASH_RULE_ERROR, Store } from "./store.ts";

const HANG = { timeout: 120_000 };
const KEY = new Uint8Array(32).fill(9);
const TYPE = "application/octet-stream";
const BODY = Uint8Array.of(9, 8, 7);
/** CBOR { meta: { name: "#1", attributes: [] } }. */
const METADATA = Buffer.from("a1646d657461a2646e616d656223316a6174747269627574657380", "hex");
const LEAF = (() => {
  const preimage = Buffer.alloc(68);
  preimage.writeUInt32BE(1, 0);
  createHash("sha256").update(BODY).digest().copy(preimage, 4);
  createHash("sha256").update(METADATA).digest().copy(preimage, 36);
  return createHash("sha256").update(preimage).digest();
})();
const script = (fill: number): Buffer => Buffer.from([0x52, 0x20, ...new Uint8Array(32).fill(fill)]);

type Tx = { txid: string; hex: string };
type Block = { hash: string; txs: Tx[] };

function transaction(input: { txid: string; vout: number } | { coinbase: number }, outputs: { value: bigint; script: Buffer }[], witness: Uint8Array[] = []): Tx {
  const u32 = (value: number) => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };
  const u64 = (value: bigint) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(value); return out; };
  const spent = "coinbase" in input
    ? [Buffer.alloc(32), u32(0xffffffff), Buffer.of(4), u32(input.coinbase)]
    : [Buffer.from(input.txid, "hex").reverse(), u32(input.vout), Buffer.of(0)];
  const body = Buffer.concat([Buffer.of(1), ...spent, u32(0xffffffff), writeCompactSize(outputs.length),
    ...outputs.flatMap((output) => [u64(output.value), writeCompactSize(output.script.length), output.script])]);
  const bare = Buffer.concat([u32(2), body, u32(0)]);
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
  const txid = sha(sha(bare)).reverse().toString("hex");
  if (witness.length === 0) return { txid, hex: bare.toString("hex") };
  const stack = [writeCompactSize(witness.length), ...witness.flatMap((item) => [writeCompactSize(item.length), item])];
  return { txid, hex: Buffer.concat([u32(2), Buffer.of(0, 1), body, ...stack, u32(0)]).toString("hex") };
}

const coinbase = (height: number): Tx => transaction({ coinbase: height }, [{ value: 40_000n, script: script(1) }]);
const block = (height: number, txs: Tx[] = [], branch = "a"): Block => ({ hash: createHash("sha256").update(`${height} ${branch}`).digest("hex"), txs: [coinbase(height), ...txs] });

/** A reveal of `items`, one output each, that spends the coinbase of `height`. */
const reveal = (height: number, items: Parameters<typeof itemsLeaf>[1]): Tx =>
  transaction({ txid: coinbase(height).txid, vout: 0 }, items.map(() => ({ value: 10_000n, script: script(4) })), [Uint8Array.of(1), itemsLeaf(KEY, items), Uint8Array.of(0xc1)]);

const piece = reveal(1, [{ body: BODY, contentType: TYPE, metadata: METADATA }]);
const PIECE = `${piece.txid}i0`;
const sent = transaction({ txid: piece.txid, vout: 0 }, [{ value: 10_000n, script: script(5) }], [Uint8Array.of(1), Uint8Array.of(0x51), Uint8Array.of(0xc1)]);

/** Heights 0 to 3: two empty blocks, a collection of one item, the item. Then the item moves in block 4. */
const CHAIN: Block[] = await (async () => {
  const field5 = await encodeGenesisField({
    schema: "pins-collection/1", name: "Set", supply: 1, first: 1, namePrefix: "#", itemType: TYPE,
    root: LEAF.toString("hex"), issuer: Buffer.from(KEY).toString("hex"), saleCommitment: "11".repeat(32),
  });
  const genesis = reveal(0, [
    { body: new TextEncoder().encode('{"name":"Set"}'), contentType: "application/json", metadata: field5 },
    { body: new Uint8Array(LEAF), contentType: TYPE },
  ]);
  return [block(0), block(1), block(2, [genesis]), block(3, [piece]), block(4, [sent]), block(5, [reveal(2, [{ body: Uint8Array.of(1), contentType: TYPE }])]), block(6), block(7)];
})();

const NEEDS_VIEW = ["/collection", "/pieces", "/pieces/1", "/pieces/2", "/pieces?limit=0", "/pieces?limit=x"];
const OTHERS = ["/status", `/output/${piece.txid}:0`, `/output/${sent.txid}:0`, "/inscriptions", "/inscriptions?limit=1&sort=latest", `/inscription/${PIECE}`, `/content/${PIECE}`, "/inscription/x", "/output/x", "/content/%zz", "/nothing"];

type Answer = { status: number; tip: string | null; headers: string[][]; body: string };

async function ask(url: string, path: string, method = "GET"): Promise<Answer> {
  const response = await fetch(`${url}${path}`, { method });
  const headers = [...response.headers].filter(([name]) => name !== "date");
  return { status: response.status, tip: response.headers.get("x-indexed-tip"), headers, body: Buffer.from(await response.arrayBuffer()).toString("latin1") };
}

async function askAll(url: string, paths = OTHERS): Promise<Answer[]> {
  return Promise.all(paths.map((path) => ask(url, path)));
}

const tipOf = (height: number, blocks = CHAIN): string => `${height}:${blocks[height].hash}`;

/** What a single-threaded store says at `height`, for the same paths. */
async function control(height: number, paths: string[]): Promise<Answer[]> {
  const dir = mkdtempSync(join(tmpdir(), "pins-service-control-"));
  const node = await startNode(height);
  const store = new Store(join(dir, "control.sqlite"));
  try {
    const { follow, httpRpc } = await import("./follow.ts");
    await follow(store, httpRpc(node.url, AUTH), 0);
    const api = await startApi(store);
    try {
      return await askAll(api.url, paths);
    } finally {
      await api.close();
    }
  } finally {
    store.close();
    node.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const AUTH = { user: "u", password: "p" };
type Node = { url: string; blocks: Block[]; height: number; chain: string; silentFrom: number; close: () => void };

/** A node whose best block is `height`. It never answers for a block at `silentFrom` or above. */
async function startNode(height: number): Promise<Node> {
  const node: Node = { url: "", blocks: CHAIN, height, chain: "regtest", silentFrom: Infinity, close: () => undefined };
  const server: Server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const { method, params } = JSON.parse(text) as { method: string; params: unknown[] };
      const best = node.blocks[node.height];
      let result: unknown;
      if (method === "getblockchaininfo") result = { chain: node.chain, blocks: node.height, bestblockhash: best.hash };
      else if (method === "getblockcount") result = node.height;
      else if (method === "getbestblockhash") result = best.hash;
      else if (method === "getblockhash") result = node.blocks[params[0] as number].hash;
      else if (method === "getblock") {
        const at = node.blocks.findIndex((item) => item.hash === params[0]);
        if (at >= node.silentFrom) return;
        result = rawBlockHex({ previousblockhash: node.blocks[at - 1]?.hash, tx: node.blocks[at].txs.map((tx) => ({ ...tx, vin: [], vout: [] })) });
      } else {
        response.writeHead(500).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result, error: null, id: "indexer" }));
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  node.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  node.close = () => {
    server.close();
    server.closeAllConnections();
  };
  return node;
}

/** Wait for something that another thread does. The time limit of the test ends a wait that hangs. */
async function until(what: () => boolean | Promise<boolean>): Promise<void> {
  while (!await what()) await new Promise((resolve) => setTimeout(resolve, 5));
}

/**
 * A gate in a thread. Once it is armed, the thread stops at the gated line until `open`. `reached` waits for it to be
 * there. A blocked thread cannot run anything else, so there is no race between the two.
 */
function gate(t: TestContext) {
  const cells = new Int32Array(new SharedArrayBuffer(12));
  setEnvironmentData("pins-test-gate", cells);
  const open = () => {
    Atomics.store(cells, 0, 0);
    Atomics.store(cells, 2, 1);
    Atomics.notify(cells, 2);
  };
  t.after(open);
  return {
    arm: () => Atomics.store(cells, 0, 1),
    reached: () => until(() => Atomics.load(cells, 1) === 1),
    open,
  };
}
const GATE = `import { getEnvironmentData } from "node:worker_threads";
import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
const cells = getEnvironmentData("pins-test-gate");
const armed = () => Atomics.load(cells, 0) === 1;
const pass = () => { if (armed()) { Atomics.store(cells, 1, 1); Atomics.wait(cells, 2, 0); } };
`;

type Running = { service: IndexerService; node: Node; url: string; path: string; lines: string[] };

/** Start the service on a node at `height`. `before` is run in the named thread before its own code is loaded. */
async function start(t: TestContext, height: number, before: { sync?: string; collection?: string } = {}, options: Partial<IndexerServiceOptions> = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "pins-service-"));
  const node = await startNode(height);
  const lines: string[] = [];
  const path = join(dir, "index.sqlite");
  const file = (name: "sync" | "collection"): URL | undefined => {
    const code = before[name];
    if (code === undefined) return undefined;
    const target = join(dir, `${name}.mjs`);
    writeFileSync(target, `${GATE}${code}\nawait import(${JSON.stringify(new URL(`./${name}-worker.ts`, import.meta.url).href)});\n`);
    return pathToFileURL(target);
  };
  const service = new IndexerService({
    database: { path, network: "regtest" }, rpcUrl: node.url, auth: AUTH, activation: 0, pollMs: 5, port: 0,
    log: (_to, line) => { lines.push(line); },
    workers: { sync: file("sync"), collection: file("collection") },
    ...options,
  });
  t.after(async () => {
    await service.stop().catch(() => undefined);
    node.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const started = await service.start();
  assert.ok(started);
  assert.equal(started.height, height);
  return { service, node, url: started.url, path, lines };
}

const heightOf = async (url: string): Promise<number> => (JSON.parse((await ask(url, "/status")).body) as { height: number }).height;

test("the three threads give the answers of a single-threaded API, at every tip", HANG, async (t) => {
  const { service, node, url } = await start(t, 3);
  service.follow();
  for (const height of [3, 4, 5, 7]) {
    node.height = height;
    await until(async () => await heightOf(url) === height);
    const paths = [...OTHERS, ...NEEDS_VIEW];
    assert.deepEqual(await askAll(url, paths), await control(height, paths));
  }
  assert.equal((await ask(url, "/collection", "POST")).status, 405);
  assert.equal((await fetch(`${url}/pieces/1`)).status, 200);
});

test("one output that is polled across its reveal, a reorg and its spend is right at every tip, and so is the collection view", HANG, async (t) => {
  const { service, node, url } = await start(t, 2);
  service.follow();
  /** The same requests twice at one tip, so that a kept answer is read too. */
  const poll = async (height: number, blocks: Block[]) => {
    // The tip of the node is moved in one step, so the indexer never sees half of it.
    Object.assign(node, { blocks, height });
    const tip = tipOf(height, blocks);
    await until(async () => (await ask(url, "/status")).tip === tip);
    const seen = [];
    for (let round = 0; round < 2; round += 1) {
      const output = await ask(url, `/output/${piece.txid}:0`);
      const collection = await ask(url, "/collection");
      assert.deepEqual([output.tip, collection.tip], [tip, tip]);
      const { known, spent, total, inscriptions } = JSON.parse(output.body) as { known: boolean; spent: boolean | null; total: number; inscriptions: { id: string }[] };
      seen.push({ known, spent, total, ids: inscriptions.map((item) => item.id), authentic: (JSON.parse(collection.body) as { authentic: number }).authentic });
    }
    assert.deepEqual(seen[0], seen[1]);
    return seen[0];
  };
  const unknown = { known: false, spent: null, total: 0, ids: [], authentic: 0 };
  const held = { known: true, spent: false, total: 1, ids: [PIECE], authentic: 1 };
  const other = [...CHAIN.slice(0, 3), block(3, [], "b"), block(4, [], "b"), block(5, [piece], "b")];
  assert.deepEqual(await poll(2, CHAIN), unknown);
  assert.deepEqual(await poll(3, CHAIN), held);
  assert.deepEqual(await poll(4, other), unknown, "the reorg dropped the reveal");
  assert.deepEqual(await poll(5, other), held, "the other branch mined it again");
  assert.deepEqual(await poll(6, CHAIN), { known: true, spent: true, total: 0, ids: [], authentic: 1 }, "back on the first branch, which spends it");
});

test("every other route answers, and follows the chain, while the collection view is being built", HANG, async (t) => {
  const hold = gate(t);
  // The view is stopped after its first read of the items: its snapshot is open.
  const { service, node, url } = await start(t, 3, { collection: `
const select = Store.prototype.selectInscriptions;
Store.prototype.selectInscriptions = function (query) { const rows = select.call(this, query); pass(); return rows; };` });
  service.follow();
  const at3 = await control(3, NEEDS_VIEW);
  hold.arm();
  let settled = 0;
  const held = Promise.all(NEEDS_VIEW.map((path) => ask(url, path).finally(() => { settled += 1; })));
  await hold.reached();

  assert.deepEqual(await askAll(url), await control(3, OTHERS));
  // A block that moves the item arrives, and is committed and shown, while the view of the tip before it is held.
  node.height = 5;
  await until(async () => await heightOf(url) === 5);
  assert.deepEqual(await askAll(url), await control(5, OTHERS));
  assert.equal(settled, 0, "the view is still held");

  hold.open();
  // The held request is answered for the tip it began at, header and body. Those behind it began after the block.
  const answers = await held;
  const first = answers.findIndex((answer) => answer.tip === tipOf(3));
  assert.notEqual(first, -1);
  assert.deepEqual(answers[first], at3[first]);
  const at5 = await control(5, NEEDS_VIEW);
  answers.forEach((answer, index) => { if (index !== first) assert.deepEqual(answer, at5[index]); });
});

test("no route shows a block before the COMMIT of its batch", HANG, async (t) => {
  const hold = gate(t);
  // The sync thread is stopped with all the blocks of its batch applied and written, just before the COMMIT.
  const { service, node, url } = await start(t, 3, { sync: `
const flush = Store.prototype.flushCommitBatch;
Store.prototype.flushCommitBatch = function () { if (this.tip()?.height === 7) pass(); return flush.call(this); };` });
  const paths = [...OTHERS, ...NEEDS_VIEW];
  const at3 = await control(3, paths);
  hold.arm();
  node.height = 7;
  service.follow();
  await hold.reached();
  // Two rounds: the second one is answered from what the first one kept.
  assert.deepEqual(await askAll(url, paths), at3);
  assert.deepEqual(await askAll(url, paths), at3);
  hold.open();
  await until(async () => await heightOf(url) !== 3);
  assert.deepEqual(await askAll(url, paths), await control(7, paths), "the whole batch shows at once");
});

test("when the sync thread fails, the API is closed at once and the reason is reported", HANG, async (t) => {
  const { service, node, url } = await start(t, 3);
  service.follow();
  node.chain = "main";
  node.height = 4;
  assert.match((await service.failed).message, /refusing chain main/);
  await assert.rejects(ask(url, "/status"));
  await assert.rejects(ask(url, "/collection"));
  await assert.rejects(service.stop(), /refusing chain main/);
});

test("a thread that stops by itself, or throws, ends the service", HANG, async (t) => {
  for (const [name, code, reason] of [
    ["sync", "setImmediate(function wait() { if (armed()) process.exit(3); else setImmediate(wait); });", /the sync thread stopped by itself \(exit 3\)/],
    ["sync", "setImmediate(function wait() { if (armed()) throw new Error('broken'); else setImmediate(wait); });", /the sync thread failed: broken/],
    ["collection", "setImmediate(function wait() { if (armed()) process.exit(0); else setImmediate(wait); });", /the collection thread stopped by itself \(exit 0\)/],
  ] as const) {
    const fault = gate(t);
    const { service, url } = await start(t, 3, { [name]: code });
    service.follow();
    assert.equal(await heightOf(url), 3);
    fault.arm();
    assert.match((await service.failed).message, reason);
    await assert.rejects(ask(url, "/status"));
  }
});

/** The threads a service starts, in order, each with its exit code once it has ended. */
function watchThreads(t: TestContext) {
  const threads: { worker: Worker; ended: Promise<number> }[] = [];
  const add = (worker: Worker) => { threads.push({ worker, ended: new Promise((resolve) => { worker.once("exit", resolve); }) }); };
  process.on("worker", add);
  t.after(() => { process.off("worker", add); });
  return threads;
}

test("after a failure of one thread, both have exited: the other one is ended, not left alive", HANG, async (t) => {
  for (const failing of ["sync", "collection"] as const) {
    const threads = watchThreads(t);
    const fault = gate(t);
    const { service } = await start(t, 3, { [failing]: "setImmediate(function wait() { if (armed()) throw new Error('broken'); else setImmediate(wait); });" });
    assert.equal(threads.length, 2);
    const [sync, collection] = threads;
    fault.arm();
    assert.match((await service.failed).message, new RegExp(`the ${failing} thread failed: broken`));
    // A thread that was left alive obeys this and ends with 0. One that was ended has 1.
    sync.worker.postMessage("stop");
    collection.worker.postMessage({ type: "stop" });
    assert.deepEqual(await Promise.all([sync.ended, collection.ended]), [1, 1]);
    assert.deepEqual([sync.worker.threadId, collection.worker.threadId], [-1, -1]);
  }
});

test("a request that waits for the collection view is dropped, not left open, when the service fails", HANG, async (t) => {
  const hold = gate(t);
  const { service, node, url } = await start(t, 3, { collection: `
const select = Store.prototype.selectInscriptions;
Store.prototype.selectInscriptions = function (query) { pass(); return select.call(this, query); };` });
  hold.arm();
  const waiting = assert.rejects(ask(url, "/collection"));
  await hold.reached();
  service.follow();
  node.chain = "main";
  node.height = 4;
  await service.failed;
  await waiting;
});

test("a request beyond the ones that may wait for the collection view gets a 503, and the ones that wait are answered", HANG, async (t) => {
  const hold = gate(t);
  const { url } = await start(t, 3, { collection: `
const select = Store.prototype.selectInscriptions;
Store.prototype.selectInscriptions = function (query) { pass(); return select.call(this, query); };` }, { maxCollectionRequests: 1 });
  const [collection, status] = await control(3, ["/collection", "/status"]);
  hold.arm();
  const waiting = ask(url, "/collection");
  await hold.reached();
  const refused = await ask(url, "/pieces/1");
  assert.equal(refused.status, 503);
  assert.match(refused.body, /too many requests/);
  assert.deepEqual(await ask(url, "/status"), status);
  hold.open();
  assert.deepEqual(await waiting, collection);
  assert.equal((await ask(url, "/pieces/1")).status, 200);
});

test("a failure during the first catch-up rejects the start, and nothing listens", HANG, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pins-service-"));
  const node = await startNode(3);
  t.after(() => {
    node.close();
    rmSync(dir, { recursive: true, force: true });
  });
  node.chain = "main";
  const service = new IndexerService({ database: { path: join(dir, "a.sqlite"), network: "regtest" }, rpcUrl: node.url, auth: AUTH, activation: 0, pollMs: 5, port: 0, log: () => undefined });
  await assert.rejects(service.start(), /refusing chain main/);
  assert.match((await service.failed).message, /refusing chain main/);
});

test("a port in use rejects the start", HANG, async (t) => {
  const first = await start(t, 3);
  await assert.rejects(start(t, 3, {}, { port: Number(new URL(first.url).port) }), /EADDRINUSE/);
});

test("stop answers what is being answered, commits, and folds the log into the database file", HANG, async (t) => {
  const hold = gate(t);
  const { service, node, url, path } = await start(t, 3, { collection: `
const select = Store.prototype.selectInscriptions;
Store.prototype.selectInscriptions = function (query) { pass(); return select.call(this, query); };` });
  service.follow();
  node.height = 5;
  await until(async () => await heightOf(url) === 5);
  hold.arm();
  const answering = ask(url, "/collection");
  await hold.reached();
  const stopping = service.stop();
  assert.equal(service.stop(), stopping, "a second call is the same stop");
  await assert.rejects(ask(url, "/status"), "the listener is closed");
  hold.open();
  assert.equal((await answering).tip, tipOf(5));
  await stopping;
  assert.ok(!existsSync(`${path}-wal`) || statSync(`${path}-wal`).size === 0);
  const store = new Store(path);
  assert.equal(store.tip()?.height, 5);
  store.close();
});

test("stop during the first catch-up keeps the blocks that were applied", HANG, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pins-service-"));
  const path = join(dir, "index.sqlite");
  const node = await startNode(6);
  node.silentFrom = 4;
  t.after(() => {
    node.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hold = gate(t);
  const worker = join(dir, "sync.mjs");
  // Held once block 3 is applied, so that the stop comes while its batch is open and block 4 will never be answered.
  writeFileSync(worker, `${GATE}
const commit = Store.prototype.commit;
Store.prototype.commit = function (item) { const hash = commit.call(this, item); if (item.height === 3) pass(); return hash; };
await import(${JSON.stringify(new URL("./sync-worker.ts", import.meta.url).href)});\n`);
  const service = new IndexerService({ database: { path, network: "regtest" }, rpcUrl: node.url, auth: AUTH, activation: 0, pollMs: 5, port: 0, log: () => undefined, workers: { sync: pathToFileURL(worker) } });
  hold.arm();
  const starting = service.start();
  await hold.reached();
  const stopping = service.stop();
  hold.open();
  await stopping;
  assert.equal(await starting, null);
  const store = new Store(path);
  assert.equal(store.tip()?.height, 3);
  store.close();
});

test("a stop that a thread does not obey ends both threads at the limit, and the written blocks stay", HANG, async (t) => {
  for (const stuck of ["sync", "collection"] as const) {
    const threads = watchThreads(t);
    const hold = gate(t);
    const { service, node, url, path, lines } = await start(t, 3, {
      sync: "const commit = Store.prototype.commit;\nStore.prototype.commit = function (item) { if (item.height === 5) pass(); return commit.call(this, item); };",
      collection: "const select = Store.prototype.selectInscriptions;\nStore.prototype.selectInscriptions = function (query) { pass(); return select.call(this, query); };",
    }, { stopTimeoutMs: 50 });
    service.follow();
    node.height = 4;
    await until(async () => await heightOf(url) === 4);
    hold.arm();
    const waiting = stuck === "collection" ? assert.rejects(ask(url, "/collection")) : null;
    if (stuck === "sync") node.height = 5;
    await hold.reached();
    // The gate is not opened: only the limit can end this stop.
    await service.stop();
    await waiting;
    assert.deepEqual(lines.filter((line) => line.startsWith("the indexer did not stop")), ["the indexer did not stop within 0.05s; ending it. The next start goes on from the last committed block."]);
    await Promise.all(threads.map((thread) => thread.ended));
    assert.deepEqual(threads.map((thread) => thread.worker.threadId), [-1, -1]);
    const store = new Store(path);
    assert.equal(store.tip()?.height, 4);
    store.close();
  }
});

test("two indexers on one file: the one that comes second is refused and stops, and every stored state hash is right", HANG, async (t) => {
  const hold = gate(t);
  // The first one is held when it has fetched block 4, and the second one writes it meanwhile.
  const held = await start(t, 3, { sync: "const commit = Store.prototype.commit;\nStore.prototype.commit = function (item) { if (item.height >= 4) pass(); return commit.call(this, item); };" });
  const second = await start(t, 3, {}, { database: { path: held.path, network: "regtest" } });
  hold.arm();
  held.service.follow();
  held.node.height = 4;
  await hold.reached();
  second.service.follow();
  second.node.height = 5;
  await until(async () => await heightOf(second.url) === 5);
  hold.open();
  assert.equal((await held.service.failed).message, OTHER_WRITER_ERROR);
  await assert.rejects(ask(held.url, "/status"));
  second.node.height = 7;
  await until(async () => await heightOf(second.url) === 7);
  const [right] = await control(7, ["/status"]);
  assert.deepEqual(await ask(second.url, "/status"), right);
  const alone = await start(t, 7);
  const hashes = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare("SELECT height, hash, state_hash FROM blocks ORDER BY height").all();
    db.close();
    return rows;
  };
  assert.deepEqual(hashes(held.path), hashes(alone.path));
});

const COMMAND = new URL("../../scripts/indexer-run.ts", import.meta.url);

type Run = { child: ReturnType<typeof spawn>; out: () => string; err: () => string; ended: Promise<unknown[]> };

function run(t: TestContext, args: string[]): Run {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", COMMAND.pathname, ...args], { env: { ...process.env, QBIT_RPC_USER: AUTH.user, QBIT_RPC_PASSWORD: AUTH.password }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout?.on("data", (chunk) => { out += String(chunk); });
  child.stderr?.on("data", (chunk) => { err += String(chunk); });
  const ended = once(child, "close");
  t.after(() => { child.kill("SIGKILL"); });
  return { child, out: () => out, err: () => err, ended };
}

/** A port that was free a moment ago. The command takes no port 0. */
async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

test("the command follows the node, stops on SIGTERM with 0, and exits with 1 and the reason when the sync fails", HANG, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pins-service-"));
  const node = await startNode(3);
  t.after(() => {
    node.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "index.sqlite");
  const port = await freePort();
  const args = ["--db", path, "--rpc", node.url, "--port", String(port), "--poll", "0.01"];
  const url = `http://127.0.0.1:${port}`;

  const first = run(t, args);
  await until(() => first.out().includes("Polling every") || first.child.exitCode !== null);
  assert.match(first.out(), /^Indexer is following regtest at http:\/\/127\.0\.0\.1:\d+\nHeight 3\. /);
  node.height = 5;
  await until(() => first.out().includes("indexer height 5"));
  assert.equal(await heightOf(url), 5);
  // A process manager and npm may both pass the signal on.
  first.child.kill("SIGTERM");
  first.child.kill("SIGTERM");
  assert.deepEqual(await first.ended, [0, null]);
  assert.match(first.err(), /^sync 3\/3 [^\n]*\n$/, "only the progress of the catch-up");
  assert.ok(!existsSync(`${path}-wal`));

  const second = run(t, args);
  await until(() => second.out().includes("Polling every") || second.child.exitCode !== null);
  assert.match(second.out(), /\nHeight 5\. /);
  node.chain = "main";
  node.height = 6;
  assert.deepEqual(await second.ended, [1, null]);
  assert.equal(second.err(), "refusing chain main; this indexer was asked to follow regtest (node chain regtest)\n");
  await assert.rejects(ask(url, "/status"));

  node.chain = "regtest";
  const third = run(t, [...args, "--no-follow"]);
  await until(() => third.out().includes("--no-follow") || third.child.exitCode !== null);
  assert.equal(await heightOf(url), 6);
  third.child.kill("SIGINT");
  assert.deepEqual(await third.ended, [0, null]);
});

test("the command refuses a database in memory", HANG, async (t) => {
  const refused = run(t, ["--db", ":memory:", "--rpc", "http://127.0.0.1:1/"]);
  assert.deepEqual(await refused.ended, [1, null]);
  assert.match(refused.err(), /--db must be a file/);
});

/** The rules that a database must have been written by, and what a populated one without the mark is refused with. */
const MARKS: [string, string][] = [["leaf_issuer_rule", LEAF_ISSUER_RULE_ERROR], ["state_hash_rule", STATE_HASH_RULE_ERROR]];

for (const [mark, reason] of MARKS) {
  test(`no thread opens a populated database without ${mark}, and none adds the mark or changes the file`, HANG, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pins-service-mark-"));
    const node = await startNode(5);
    t.after(() => {
      node.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const path = join(dir, "index.sqlite");
    const database = { path, network: "regtest" as const };
    const options = { database, rpcUrl: node.url, auth: AUTH, activation: 0, pollMs: 5, port: 0, log: () => undefined };
    const first = new IndexerService(options);
    assert.equal((await first.start())?.height, 5);
    await first.stop();
    const db = new DatabaseSync(path);
    db.prepare("DELETE FROM meta WHERE key = ?").run(mark);
    const rows = () => db.prepare("SELECT key, value FROM meta ORDER BY key").all();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = rows();
    const bytes = readFileSync(path);
    try {
      // The writing thread is the first to open the database, so nothing listens. The readers refuse it by themselves too.
      await assert.rejects(new IndexerService(options).start(), { message: reason });
      assert.throws(() => new Store(path, { network: "regtest", readOnly: true }), { message: reason });
      const reader = new Worker(new URL("./collection-worker.ts", import.meta.url), { workerData: { database } });
      const [error] = await once(reader, "error") as [Error];
      assert.equal(error.message, reason);
      assert.deepEqual(rows(), before);
      assert.ok(readFileSync(path).equals(bytes));
      assert.equal(statSync(`${path}-wal`).size, 0);
    } finally {
      db.close();
    }
  });
}
