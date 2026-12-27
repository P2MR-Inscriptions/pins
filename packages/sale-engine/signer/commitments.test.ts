// SPDX-License-Identifier: Apache-2.0

// The read-only signer method commitments (pins-sale-commitments/1), against an in-memory chain: its three
// views, paging, filters, strict parameter checks, page tokens, the answer schema and size cap, read-only
// behavior, hostile socket lines and performance with 50,000 commitments.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync as makeTempDir, rmSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, mock } from "node:test";
import {
  buildCommitted,
  p2mr,
  parseTx,
  refundTx,
  serializeTx,
  toHex,
  txidOf,
  type Tx,
} from "../../sale/committed.ts";
import { feedTermsOf, templateOf } from "../../sale/feed.ts";
import type { Block, Chain, SendResult } from "./chain.ts";
import { Engine, SaleRefusal, type EngineOptions, type Item } from "./engine.ts";
import { FeedStore } from "./feed-store.ts";
import { Journal, type JournalRecord } from "./journal.ts";
import type { Signer } from "./pool.ts";

/** Every temporary folder of this file, deleted when its tests end. */
const tempDirs: string[] = [];
const mkdtempSync = (prefix: string): string => {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const bytes = (n: number, fill: number): Uint8Array => new Uint8Array(n).fill(fill);
const script = (fill: number): Uint8Array => p2mr(bytes(32, fill));
const hexTx = (tx: Tx): string => toHex(serializeTx(tx));

const TERMS = {
  price_bits: 500_000_000n,
  v_U: 2_855n,
  R_v: script(0xa1),
  K_hot: bytes(32, 0x11),
  K_cold: bytes(32, 0x22),
  PAD: 3_000n,
  q_max: 21,
  cap: 21 as number | null,
  d: 2,
  N: 144,
  M: 12,
  B: 3,
  E: 30,
};
const SECRET = bytes(32, 0x5e);

/** A block hash of the right form (64 hex characters) for a fixture block name. */
const blockHashOf = (name: string): string => createHash("sha256").update(name).digest("hex");

class FakeChain implements Chain {
  blocks: Block[] = [];
  mempool: string[] = [];
  refuse = new Set<string>();
  sent: string[] = [];
  constructor(height: number) {
    for (let h = 0; h <= height; h += 1) this.blocks.push({ height: h, hash: blockHashOf(`h${h}`), txs: [] });
  }
  async tip() {
    return this.blocks.length - 1;
  }
  async blockHash(height: number) {
    return this.blocks[height].hash;
  }
  async block(height: number) {
    return this.blocks[height];
  }
  async spentOnChain(txid: string, vout: number) {
    for (const block of this.blocks)
      for (const raw of block.txs)
        for (const input of parseTx(raw.hex).inputs)
          if (input.txid === txid && input.vout === vout) return true;
    return false;
  }
  utxos = new Map<string, { value: bigint; script: string }>();
  async utxo(txid: string, vout: number) {
    return (await this.spentOnChain(txid, vout))
      ? null
      : (this.utxos.get(`${txid}:${vout}`) ?? null);
  }
  async send(hex: string): Promise<SendResult> {
    this.sent.push(hex);
    const txid = txidOf(parseTx(hex));
    if (this.refuse.has(txid)) return { ok: false, error: "rejected" };
    if (!this.mempool.includes(hex)) this.mempool.push(hex);
    return { ok: true, txid };
  }
  async feePerKb(): Promise<bigint | null> {
    return null;
  }
  /** Mines a block with `txs` (raw hex with prevout scripts), and the mempool if `withMempool`. */
  mine(txs: { hex: string; prevouts?: string[] }[] = [], withMempool = false, tag = "") {
    const all = [
      ...txs.map((t) => ({
        hex: t.hex,
        prevouts: (t.prevouts ?? []).map((s) => ({ script: s, value: 0n })),
      })),
    ];
    if (withMempool) for (const hex of this.mempool.splice(0)) all.push({ hex, prevouts: [] });
    const height = this.blocks.length;
    this.blocks.push({ height, hash: blockHashOf(`h${height}${tag}`), txs: all });
  }
  mineEmpty(n: number) {
    for (let i = 0; i < n; i += 1) this.mine();
  }
}

const fakeSigner: Signer = {
  sign: async (messages) => messages.map(() => bytes(3680, 7)),
  close: async () => undefined,
};

function setup(options: { items?: number; cap?: number | null; tipAt?: number; N?: number; terms?: Partial<typeof TERMS>; engine?: Partial<EngineOptions> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pdp-sigcomm-"));
  const terms = { ...TERMS, cap: options.cap === undefined ? 21 : options.cap, N: options.N ?? TERMS.N, ...options.terms };
  FeedStore.create(join(dir, "feed.json"), feedTermsOf(terms, "regtest", bytes(32, 0xcc)));
  const items: Item[] = Array.from({ length: options.items ?? 10 }, (_, i) => ({
    txid: toHex(bytes(32, 0x40 + i)),
    vout: i,
    number: 1000 + i,
    cold: `${"ab".repeat(3680)}83`,
  }));
  const chain = new FakeChain(options.tipAt ?? 100);
  const open = (stopped = false) => {
    const { journal, records } = Journal.open(join(dir, "journal.jsonl"));
    return new Engine({
      chain,
      journal,
      records,
      feed: FeedStore.open(join(dir, "feed.json")),
      items,
      signer: stopped ? null : fakeSigner,
      serverSecret: SECRET,
      scanFrom: 101,
      verifyCold: () => true,
      log: () => undefined,
      ...options.engine,
    });
  };
  return { dir, chain, items, open, engine: open() };
}

let coinFill = 1;
/** A buyer's commitment for a feed template: outputs 0 and 1 as the template says, plus change. */
function commitmentFor(
  engine: Engine,
  templateId: string,
  buyerScript = script(0xb0),
  override?: (tx: Tx) => void,
) {
  const entry = [
    ...(engine as unknown as { o: { feed: FeedStore } }).o.feed.state.templates.values(),
  ].find((e) => e.template.template_id === templateId);
  assert.ok(entry);
  const built = buildCommitted(engine.terms, templateOf(entry.template));
  const tx: Tx = {
    version: 2,
    locktime: 0,
    inputs: [
      {
        txid: toHex(bytes(32, (coinFill += 1) % 256)),
        vout: coinFill,
        sequence: 0xfffffffd,
        witness: [bytes(64, 1)],
      },
    ],
    outputs: [
      ...built.commitmentOutputs.map((o) => ({ ...o })),
      { value: 10_000n, script: buyerScript },
    ],
  };
  override?.(tx);
  return { built, tx, hex: hexTx(tx), txid: txidOf(tx), prevouts: [toHex(buyerScript)] };
}

const R = (fill: number) => toHex(script(fill));


import { connect, type Server, type Socket } from "node:net";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { handle, parseRequest, serve } from "./socket.ts";
import {
  decodePageToken,
  encodePageToken,
  filterDigest,
  parseCommitmentsParams,
  reasonCodeOf,
} from "./commitments.ts";

// The read-only signer method `commitments` (pins-sale-commitments/1): its three views, paging, filters, strict
// parameter checks, page tokens, the answer schema, read-only behavior and hostile socket lines.

const feedOf = (engine: Engine): FeedStore => (engine as unknown as { o: { feed: FeedStore } }).o.feed;

type Answer = Record<string, unknown> & { rows: Record<string, unknown>[]; nextPageToken: string | null };
const ask = (engine: Engine, params?: unknown): Answer => engine.listCommitments(params) as Answer;

const refused = (code: string) => (e: unknown) => e instanceof SaleRefusal && e.code === code;

/** Issues `count` templates of `q` and mines one commitment for each in one block, then reaches depth d. */
async function commitments(engine: Engine, chain: FakeChain, count: number, q = 1) {
  const made: (ReturnType<typeof commitmentFor> & { templateId: string })[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = await engine.issueTemplate({ q, R_r: R(0x30 + (i % 90)), R_b: R(0xd1) });
    made.push({ ...commitmentFor(engine, t.template_id), templateId: t.template_id });
  }
  chain.mine(made);
  chain.mineEmpty(1);
  await engine.tick();
  return made;
}

async function confirmMempool(engine: Engine, chain: FakeChain) {
  chain.mine([], true);
  chain.mineEmpty(1);
  await engine.tick();
}

const txids = (a: Answer) => a.rows.map((r) => r.txid as string);

test("commitments view: newest first, trimmed rows, byState as status(), items only once delivered", async () => {
  const { engine, chain } = setup({ items: 10 });
  const made = await commitments(engine, chain, 3, 2);
  const a = ask(engine);
  assert.equal(a.schema, "pins-sale-commitments/1");
  assert.equal(a.view, "commitments");
  assert.equal(a.network, "regtest");
  assert.equal(typeof a.version, "number");
  assert.deepEqual(Object.keys(a.scanned as object).sort(), ["hash", "height"]);
  assert.equal(a.total, 3);
  assert.equal(a.nextPageToken, null);
  assert.deepEqual(a.byState, engine.status().commitments);
  assert.deepEqual(txids(a), [made[2].txid, made[1].txid, made[0].txid]);
  for (const row of a.rows) {
    assert.equal(row.state, "assigned");
    assert.deepEqual(row.items, []);
    assert.equal(row.count, 2);
    assert.equal(row.q, 2);
    assert.equal(row.sent, true);
    assert.equal(row.deliveryDeadline, (row.hC as number) + TERMS.N - TERMS.M - 2);
    assert.equal(row.refundLaterFrom, (row.hC as number) + TERMS.N);
  }
  await confirmMempool(engine, chain);
  const b = ask(engine);
  assert.deepEqual(b.byState, engine.status().commitments);
  for (const row of b.rows) {
    assert.equal(row.state, "delivered");
    assert.equal((row.items as number[]).length, 2);
    assert.match(row.deliveryTxid as string, /^[0-9a-f]{64}$/);
    assert.equal(row.refundTxid, null);
  }
  assert.ok((b.version as number) > (a.version as number));
});

test("commitments view: paging with pageToken walks every row once, and filters", async () => {
  const { engine, chain } = setup({ items: 30 });
  const made = await commitments(engine, chain, 7);
  const seen: string[] = [];
  let token: string | null = null;
  do {
    const page: Answer = ask(engine, { limit: 3, ...(token ? { pageToken: token } : {}) });
    seen.push(...txids(page));
    assert.equal(page.total, 7);
    token = page.nextPageToken;
    if (token) assert.ok(token.length <= 256);
  } while (token);
  assert.deepEqual(seen, [...made].reverse().map((c) => c.txid));

  const one = ask(engine, { txid: made[3].txid });
  assert.deepEqual(txids(one), [made[3].txid]);
  assert.equal(one.total, 1);
  const byTemplate = ask(engine, { templateId: made[3].templateId });
  assert.deepEqual(txids(byTemplate), [made[3].txid]);
  assert.equal(ask(engine, { states: ["assigned"] }).total, 7);
  assert.equal(ask(engine, { states: ["delivered", "dead"] }).total, 0);
  const h = ask(engine).rows[0].hC as number;
  assert.equal(ask(engine, { sinceHeight: h, untilHeight: h }).total, 7);
  assert.equal(ask(engine, { sinceHeight: h + 1 }).total, 0);
  assert.equal(ask(engine, { untilHeight: h - 1 }).total, 0);
  assert.equal(ask(engine, { txid: "0".repeat(64) }).total, 0);
  // txid combined with a state it does not have
  assert.equal(ask(engine, { txid: made[3].txid, states: ["delivered"] }).total, 0);
});

test("commitments view: templateId finds the commitments of that template", async () => {
  const { engine, chain } = setup({ items: 10 });
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const first = commitmentFor(engine, t.template_id);
  const again = commitmentFor(engine, t.template_id);
  const other = await engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) });
  const third = commitmentFor(engine, other.template_id);
  chain.mine([first, again, third]);
  chain.mineEmpty(1);
  await engine.tick();
  const a = ask(engine, { templateId: t.template_id });
  assert.deepEqual(txids(a).sort(), [first.txid, again.txid].sort());
  const dup = a.rows.find((r) => r.txid === again.txid)!;
  assert.equal(dup.state, "refund-now");
  assert.equal(dup.reasonCode, "template-used");
  assert.equal(ask(engine, { templateId: t.template_id, states: ["assigned"] }).total, 1);
});

test("reason codes are a closed set", () => {
  assert.equal(reasonCodeOf(null), null);
  assert.equal(reasonCodeOf("the sale stopped"), "stopped");
  assert.equal(reasonCodeOf("this template already has a commitment"), "template-used");
  assert.equal(reasonCodeOf("confirmed at 140, after h_issue + E = 130"), "late-confirm");
  assert.equal(reasonCodeOf("too late to deliver before the deadline"), "too-late");
  assert.equal(reasonCodeOf("the buyer would pass the cap of 21"), "cap");
  assert.equal(reasonCodeOf("sold out"), "sold-out");
  assert.equal(reasonCodeOf("no delivery confirmed before the deadline"), "no-delivery");
  assert.equal(reasonCodeOf("something else"), "other");
});

test("reason codes of real refusals: the cap, and a template used twice", async () => {
  const { engine, chain } = setup({ items: 30, cap: 21 });
  const a = await engine.issueTemplate({ q: 15, R_r: R(0xc1), R_b: R(0xc2) });
  const b = await engine.issueTemplate({ q: 7, R_r: R(0xc1), R_b: R(0xc2) });
  const ca = commitmentFor(engine, a.template_id, script(0xe1));
  const cb = commitmentFor(engine, b.template_id, script(0xe2));
  const again = commitmentFor(engine, b.template_id, script(0xe3));
  chain.mine([ca, cb, again]);
  chain.mineEmpty(1);
  await engine.tick();
  const rows = ask(engine).rows;
  assert.equal(rows.find((r) => r.txid === cb.txid)!.reasonCode, "cap");
  assert.equal(rows.find((r) => r.txid === again.txid)!.reasonCode, "template-used");
  assert.equal(rows.find((r) => r.txid === ca.txid)!.reasonCode, null);
});

test("outcomes view: ascending seq, every outcome once while deliveries land between pages", async () => {
  const { engine, chain } = setup({ items: 30 });
  const first = await commitments(engine, chain, 3);
  await confirmMempool(engine, chain);
  const p1 = ask(engine, { view: "outcomes", limit: 2 });
  assert.deepEqual(p1.rows.map((r) => r.seq), [1, 2]);
  assert.ok(p1.nextPageToken);
  const later = await commitments(engine, chain, 2);
  await confirmMempool(engine, chain);
  const got = [...p1.rows];
  let token: string | null = p1.nextPageToken;
  while (token) {
    const page = ask(engine, { view: "outcomes", limit: 2, pageToken: token });
    got.push(...page.rows);
    token = page.nextPageToken;
  }
  const ids = got.map((r) => r.txid);
  assert.equal(new Set(ids).size, ids.length, "no outcome twice");
  assert.deepEqual([...ids].sort(), [...first, ...later].map((c) => c.txid).sort());
  const seqs = got.map((r) => r.seq as number);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  for (const r of got) {
    assert.equal(r.outcome, "delivered");
    assert.deepEqual(Object.keys(r).sort(), ["count", "outcome", "outcomeHeight", "outcomeTxid", "q", "seq", "txid"]);
  }
  assert.equal(ask(engine, { view: "outcomes", states: ["refunded"] }).total, 0);
  assert.equal(ask(engine, { view: "outcomes", states: ["delivered"] }).total, 5);
});

test("outcomes and items views: dead commitments withdraw their items", async () => {
  const { engine, chain } = setup({ items: 6 });
  const t1 = await engine.issueTemplate({ q: 2, R_r: R(0xc1), R_b: R(0xc2) });
  const dead = commitmentFor(engine, t1.template_id);
  chain.mine([dead]);
  chain.mineEmpty(1);
  await engine.tick();
  chain.mempool = [];
  chain.mine([{ hex: hexTx(refundTx(dead.built, dead.txid, "P_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(dead.txid)?.state, "dead");
  const o = ask(engine, { view: "outcomes" });
  assert.deepEqual(o.rows.map((r) => r.outcome), ["dead"]);
  const deadRow = ask(engine).rows.find((r) => r.txid === dead.txid)!;
  assert.equal(deadRow.state, "dead");
  assert.match(deadRow.refundTxid as string, /^[0-9a-f]{64}$/);
  assert.deepEqual(deadRow.items, []);
  const items = ask(engine, { view: "items" });
  assert.deepEqual(items.counts, engine.status().items);
  const withdrawn = items.rows.filter((r) => r.status === "withdrawn");
  assert.equal(withdrawn.length, 2);
  for (const r of withdrawn) {
    assert.equal(r.deliveryTxid, null);
    assert.equal(typeof r.outcomeHeight, "number");
  }
  assert.equal(ask(engine, { view: "items", states: ["withdrawn"] }).total, 2);
});

test("a refunded commitment is an outcome with its refund txid", async () => {
  const { engine, chain } = setup({ items: 10 });
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const first = commitmentFor(engine, t.template_id);
  const again = commitmentFor(engine, t.template_id);
  chain.mine([first, again]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(again.txid)?.state, "refund-now");
  for (let i = 0; i < 3 * TERMS.N && engine.commitment(again.txid)?.state !== "refunded"; i += 1) {
    chain.mine([], true);
    chain.mineEmpty(1);
    await engine.tick();
  }
  assert.equal(engine.commitment(again.txid)?.state, "refunded");
  const row = ask(engine).rows.find((r) => r.txid === again.txid)!;
  assert.equal(row.state, "refunded");
  assert.match(row.refundTxid as string, /^[0-9a-f]{64}$/);
  assert.equal(row.deliveryTxid, null);
  const refunded = ask(engine, { view: "outcomes", states: ["refunded"] });
  assert.deepEqual(refunded.rows.map((r) => r.txid), [again.txid]);
  assert.equal(refunded.rows[0].outcomeTxid, row.refundTxid);
});

test("items view: held and free items look the same, before and after an assignment", async () => {
  const { engine, chain } = setup({ items: 6 });
  const before = JSON.stringify(ask(engine, { view: "items" }).rows);
  await commitments(engine, chain, 1, 2);
  assert.equal(engine.status().items.held, 2);
  const after = ask(engine, { view: "items" });
  assert.equal(JSON.stringify(after.rows), before, "an assignment changes no item row");
  assert.deepEqual(after.counts, engine.status().items);
  for (const r of after.rows) assert.equal(r.status, "in-sale");
  assert.throws(() => ask(engine, { view: "items", states: ["held"] }), refused("params"));
  assert.throws(() => ask(engine, { view: "items", states: ["free"] }), refused("params"));
  const lookup = ask(engine, { view: "items", numbers: [1000, 1005] });
  assert.deepEqual(lookup.rows.map((r) => r.n), [1000, 1005]);
  assert.equal(lookup.total, 2);
});

test("items view: paging by item number, filters, agreement with status().items", async () => {
  const { engine, chain } = setup({ items: 9 });
  await commitments(engine, chain, 2, 2);
  await confirmMempool(engine, chain);
  const seen: number[] = [];
  let token: string | null = null;
  do {
    const page: Answer = ask(engine, { view: "items", limit: 4, ...(token ? { pageToken: token } : {}) });
    seen.push(...page.rows.map((r) => r.n as number));
    assert.deepEqual(page.counts, engine.status().items);
    token = page.nextPageToken;
  } while (token);
  assert.deepEqual(seen, [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008]);
  const delivered = ask(engine, { view: "items", states: ["delivered"] });
  assert.equal(delivered.total, 4);
  assert.equal(delivered.total, engine.status().items.delivered);
  const mixed = ask(engine, { view: "items", states: ["in-sale", "delivered"], limit: 200 });
  assert.equal(mixed.total, 9);
  assert.deepEqual(mixed.rows.map((r) => r.n), seen);
});


test("strict parameter validation", () => {
  const { engine } = setup();
  const bad: unknown[] = [
    { limit: 0 }, { limit: -1 }, { limit: 201 }, { limit: 1.5 }, { limit: null }, { limit: "5" }, { limit: true },
    { limit: Number.POSITIVE_INFINITY }, { limit: Number.NaN },
    { view: "all" }, { view: 1 }, { extra: 1 }, { q: "x" },
    JSON.parse('{"__proto__": {"limit": 1}}'), { constructor: 1 }, { prototype: 1 },
    { states: [] }, { states: "delivered" }, { states: ["nope"] }, { states: ["delivered", "delivered"] },
    { states: ["waiting", "assigned", "delivered", "refund-now", "refunded", "dead", "waiting"] },
    { sinceHeight: -1 }, { sinceHeight: 1.5 }, { sinceHeight: "1" }, { untilHeight: 2_147_483_648 },
    { sinceHeight: 5, untilHeight: 4 },
    { txid: "A".repeat(64) }, { txid: "abc" }, { txid: 5 }, { txid: "a".repeat(64), templateId: "b".repeat(64) },
    { view: "outcomes", sinceHeight: 1 }, { view: "outcomes", txid: "a".repeat(64) }, { view: "items", templateId: "a".repeat(64) },
    { numbers: [1] }, { view: "items", numbers: [] }, { view: "items", numbers: [1, 1] }, { view: "items", numbers: [-1] },
    { view: "items", numbers: [1.5] }, { view: "items", numbers: ["1"] }, { view: "items", numbers: Array.from({ length: 51 }, (_, i) => i) },
    { view: "outcomes", states: ["waiting"] },
  ];
  for (const p of bad) assert.throws(() => ask(engine, p), refused("params"), JSON.stringify(p));
  for (const p of [null, [], 1, "x", true]) assert.throws(() => ask(engine, p), refused("params"), String(p));
  assert.equal(ask(engine, undefined).view, "commitments");
  assert.equal(ask(engine, { limit: 1 }).rows.length, 0);
  assert.equal(ask(engine, { limit: 200 }).rows.length, 0);
  assert.equal(parseCommitmentsParams({}).limit, 50);
  // an own "__proto__" key really is an own key after JSON.parse
  assert.ok(Object.keys(JSON.parse('{"__proto__": 1}')).includes("__proto__"));
});

test("page tokens: tampered, cross-view, cross-filter, oversized, malformed", () => {
  const q = parseCommitmentsParams({});
  const digest = filterDigest(q);
  const good = encodePageToken("commitments", digest, [5, 1, "a".repeat(64)]);
  assert.deepEqual(decodePageToken(good, "commitments", digest), [5, 1, "a".repeat(64)]);
  const { engine } = setup();
  const tok = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const bad: unknown[] = [
    good.slice(0, -2) + "!!",
    "not base64!",
    tok([]),
    tok(null),
    Buffer.from("{").toString("base64url"),
    tok({ v: 2, view: "commitments", f: digest, k: [5, 1, "a".repeat(64)] }),
    tok({ v: 1, view: "commitments", f: digest, k: [5, 1, "a".repeat(64)], x: 1 }),
    tok({ v: 1, view: "commitments", f: digest, k: "5" }),
    tok({ v: 1, view: "commitments", f: digest, k: [-1, 1, "a".repeat(64)] }),
    tok({ v: 1, view: "commitments", f: digest, k: [5, 1, "A".repeat(64)] }),
    good + "A".repeat(300),
    42,
    "",
  ];
  for (const p of bad) assert.throws(() => ask(engine, { pageToken: p }), refused("page-token"), String(p));
  assert.throws(() => ask(engine, { view: "outcomes", pageToken: good }), refused("page-token"));
  assert.throws(() => ask(engine, { view: "items", pageToken: good }), refused("page-token"));
  assert.throws(() => ask(engine, { states: ["delivered"], pageToken: good }), refused("page-token"));
  assert.throws(() => ask(engine, { sinceHeight: 1, pageToken: good }), refused("page-token"));
  // a key outside the data gives an empty page
  const outside = ask(engine, { pageToken: good });
  assert.deepEqual(outside.rows, []);
  assert.equal(outside.nextPageToken, null);
});

test("a page token from another filter set is refused on the next page", async () => {
  const { engine, chain } = setup({ items: 10 });
  await commitments(engine, chain, 3);
  const p = ask(engine, { limit: 1 });
  assert.ok(p.nextPageToken);
  assert.equal(ask(engine, { limit: 2, pageToken: p.nextPageToken as string }).rows.length, 2);
  assert.throws(() => ask(engine, { limit: 1, states: ["assigned"], pageToken: p.nextPageToken }), refused("page-token"));
  assert.throws(() => ask(engine, { view: "items", pageToken: p.nextPageToken }), refused("page-token"));
});

// ---------------------------------------------------------------------------------------------------------------
// Schema walker

const ENVELOPE = ["schema", "view", "network", "version", "scanned", "total", "nextPageToken", "rows"];
const KEYS: Record<string, { envelope: string[]; row: string[] }> = {
  commitments: {
    envelope: [...ENVELOPE, "byState"],
    row: ["txid", "templateId", "state", "reasonCode", "q", "count", "hC", "index", "receiveScript", "items", "deliveryTxid", "refundTxid", "outcomeHeight", "sent", "deliveryDeadline", "refundLaterFrom"],
  },
  outcomes: { envelope: ENVELOPE, row: ["seq", "txid", "outcome", "q", "count", "outcomeTxid", "outcomeHeight"] },
  items: { envelope: [...ENVELOPE, "counts"], row: ["n", "status", "deliveryTxid", "outcomeHeight"] },
};
// "assigned" contains "signed", so the word "signed" is matched only as a whole word.
const FORBIDDEN = /\bsigned\b|witness|xprv|seed|journal|\/srv|\/run|stack/i;
/** Key names that would point at signing material, secrets or the store, wherever they appear. */
const FORBIDDEN_KEY = /\bsigned\b|witness|xprv|seed|journal|secret|key|priv|mnemonic/i;

function walk(answer: Answer): void {
  const view = answer.view as string;
  const spec = KEYS[view];
  assert.deepEqual(Object.keys(answer).sort(), [...spec.envelope].sort(), "envelope keys of " + view);
  if (answer.scanned !== null) assert.deepEqual(Object.keys(answer.scanned as object).sort(), ["hash", "height"]);
  if (view === "commitments")
    assert.deepEqual(Object.keys(answer.byState as object).sort(), ["assigned", "dead", "delivered", "refund-now", "refunded", "waiting"]);
  if (view === "items")
    assert.deepEqual(Object.keys(answer.counts as object).sort(), ["delivered", "free", "held", "total", "withdrawn"]);
  const visit = (value: unknown): void => {
    if (typeof value === "string") assert.doesNotMatch(value, FORBIDDEN, value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) {
        assert.doesNotMatch(k, FORBIDDEN, k);
        assert.doesNotMatch(k, FORBIDDEN_KEY, k);
        visit(v);
      }
  };
  visit(answer);
  for (const row of answer.rows) {
    assert.deepEqual(Object.keys(row).sort(), [...spec.row].sort(), "row keys of " + view);
    if (view === "commitments" && row.state !== "delivered") assert.deepEqual(row.items, [], "item numbers before delivery");
  }
}

test("schema walker: every answer in every state has only the allowed keys and no secret-looking text", async () => {
  const { engine, chain } = setup({ items: 12 });
  const views = [{}, { view: "outcomes" }, { view: "items" }];
  const seenStates = new Set<unknown>();
  const check = () => {
    for (const v of views) walk(ask(engine, v));
    for (const r of ask(engine).rows) seenStates.add(r.state);
  };
  check();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  const dup = commitmentFor(engine, t.template_id);
  chain.mine([c, dup]);
  chain.mineEmpty(1);
  await engine.tick();
  check(); // assigned + refund-now
  await confirmMempool(engine, chain);
  check(); // delivered
  const t2 = await engine.issueTemplate({ q: 1, R_r: R(0xc5), R_b: R(0xc6) });
  const late = commitmentFor(engine, t2.template_id);
  chain.mine([late]);
  chain.mineEmpty(1);
  await engine.tick();
  check(); // assigned, delivery sent
  chain.mempool = [];
  chain.mine([{ hex: hexTx(refundTx(late.built, late.txid, "P_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  check(); // dead
  for (let i = 0; i < 3 * TERMS.N && engine.commitment(dup.txid)?.state !== "refunded"; i += 1) {
    chain.mine([], true);
    chain.mineEmpty(1);
    await engine.tick();
    check();
  }
  for (const s of ["assigned", "delivered", "refund-now", "dead", "refunded"]) assert.ok(seenStates.has(s), s + " seen: " + [...seenStates].join());
});

// ---------------------------------------------------------------------------------------------------------------
// Read-only

test("read-only: no fs write, journal and feed unchanged, no wake, through the socket handler", async () => {
  const { engine, chain, dir } = setup({ items: 10 });
  await commitments(engine, chain, 3);
  await confirmMempool(engine, chain);
  const journalPath = join(dir, "journal.jsonl");
  const size = () => statSync(journalPath).size;
  const feedText = () => readFileSync(join(dir, "feed.json"), "utf8");
  const before = { size: size(), feed: feedText(), status: JSON.stringify(engine.status()) };
  const names = ["writeSync", "writeFileSync", "appendFileSync", "openSync", "fsyncSync", "ftruncateSync", "renameSync", "unlinkSync", "readFileSync"] as const;
  const spies = names.map((name) => mock.method(fs, name));
  syncBuiltinESMExports();
  let wakes = 0;
  try {
    for (const params of [undefined, {}, { view: "outcomes" }, { view: "items" }, { limit: 1 }, { view: "items", numbers: [1000] }])
      await handle(engine, feedOf(engine), { method: "commitments", params }, () => {
        wakes += 1;
      });
    await assert.rejects(
      handle(engine, feedOf(engine), { method: "commitments", params: { limit: 0 } }, () => {
        wakes += 1;
      }),
      refused("params"),
    );
    for (const [i, spy] of spies.entries()) assert.equal(spy.mock.callCount(), 0, names[i] + " was called");
  } finally {
    for (const spy of spies) spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(wakes, 0);
  assert.equal(size(), before.size);
  assert.equal(feedText(), before.feed);
  assert.equal(JSON.stringify(engine.status()), before.status);
});

// ---------------------------------------------------------------------------------------------------------------
// Socket: hostile lines

async function lines(path: string, out: string[], count: number): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const answers: Record<string, unknown>[] = [];
    let buffer = "";
    const socket: Socket = connect(path, () => {
      for (const l of out) socket.write(l);
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("timeout"));
    }, 20_000);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let i: number;
      while ((i = buffer.indexOf("\n")) >= 0) {
        answers.push(JSON.parse(buffer.slice(0, i)) as Record<string, unknown>);
        buffer = buffer.slice(i + 1);
      }
      if (answers.length >= count) {
        clearTimeout(timer);
        socket.destroy();
        resolve(answers);
      }
    });
    socket.on("error", reject);
  });
}

test("socket: hostile lines and bad commitments params get an error answer and the signer keeps serving", async () => {
  const { engine, chain, dir } = setup({ items: 10 });
  await commitments(engine, chain, 2);
  const path = join(dir, "c.sock");
  const server: Server = serve(path, engine, feedOf(engine), () => undefined, { unsoldAddress: "" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  try {
    const hostile = [
      "null", "[]", "123", '"hi"', "true", "{",
      '{"id":1,"method":"commitments","params":null}',
      '{"id":2,"method":"commitments","params":[]}',
      '{"id":3,"method":"commitments","params":{"limit":1,"limit":2}}',
      '{"id":4,"method":"status","method":"template"}',
      '{"id":5,"method":"commitments","params":{"__proto__":{"limit":1}}}',
      '{"id":6,"method":"commitments","params":{"constructor":1}}',
      '{"id":7,"method":"commitments","params":{"limit":"5"}}',
      '{"id":8,"method":"commitments","params":{"pageToken":"zz"}}',
    ];
    const out = [...hostile.map((h) => h + "\n"), '{"id":99,"method":"commitments"}\n', '{"id":100,"method":"status"}\n'];
    const answers: Record<string, unknown>[] = [];
    for (const l of out) answers.push(...(await lines(path, [l], 1)));
    assert.equal(answers.filter((a) => a.id === null && a.ok === false).length, 8, JSON.stringify(answers));
    const byId = new Map(answers.map((a) => [a.id, a]));
    for (const id of [1, 2, 5, 6, 7]) assert.deepEqual([byId.get(id)?.ok, byId.get(id)?.code], [false, "params"], "id " + id);
    // A repeated key is refused before the id is trusted: id null, code params.
    const duplicates = answers.filter((a) => a.error === "A request must not repeat a key in the same object.");
    assert.equal(duplicates.length, 2);
    for (const a of duplicates) assert.deepEqual([a.id, a.ok, a.code], [null, false, "params"]);
    assert.deepEqual([byId.get(8)?.ok, byId.get(8)?.code], [false, "page-token"]);
    assert.equal(byId.get(99)?.ok, true);
    assert.equal((byId.get(99)?.result as Answer).total, 2);
    assert.equal(byId.get(100)?.ok, true);
    assert.equal(parseRequest('{"id":1,"a":1,"a":2}').ok, false);
    assert.equal(parseRequest('{"id":1,"a":{"b":1},"c":[{"b":2},{"b":3}]}').ok, true);
    assert.equal(parseRequest('{"id":"a:a","x":"\\":"}').ok, true);
    assert.equal(parseRequest('{"id":1,"x":"\\\\","x2":1,"y":{"x":1}}').ok, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


// ---------------------------------------------------------------------------------------------------------------
// Answer size cap and performance

const hex64 = (i: number, salt: number): string => (salt.toString(16).padStart(2, "0") + i.toString(16).padStart(8, "0")).padEnd(64, "0");

/**
 * A signer rebuilt from a journal written directly: one template of q items, issued by the engine, then count
 * commitments of it. With delivered, every commitment is assigned q items and delivered; otherwise every
 * commitment stays waiting. The engine is built from the records parsed here, because reading a journal of
 * 50,000 lines back through Journal.open is slow for reasons outside this method.
 */
async function journaledSale(count: number, q: number, delivered: boolean, numberBase = 1000) {
  // Items with short stand-in cold signatures (never checked here): setup() makes 3.7 KB signatures, slow by the thousand.
  const s = setup({ items: Math.max(1, q), cap: null, terms: { q_max: Math.max(21, q) } });
  if (delivered)
    s.items = Array.from({ length: count * q }, (_, i) => ({ txid: hex64(i, 0xd0), vout: 0, number: 1000 + i, cold: "83" }));
  const first = await s.engine.issueTemplate({ q, R_r: R(0xc1), R_b: R(0xd1) });
  // One template is enough: replay applies the journal's assign and outcome records as written, and every row
  // reads q and the receive script from its template.
  const templates = [first.template_id];
  if (numberBase !== 1000) s.items.forEach((item, i) => (item.number = numberBase + i));
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const txid = hex64(i, 0xa0);
    lines.push(JSON.stringify({ kind: "commitment", txid, template_id: templates[0], h_c: 101 + Math.floor(i / 50), index: i % 50, input_scripts: [] }));
    if (!delivered) continue;
    const items = s.items.slice(i * q, (i + 1) * q).map((item) => item.txid + ":" + item.vout);
    lines.push(JSON.stringify({ kind: "assign", txid, items }));
    lines.push(JSON.stringify({ kind: "outcome", txid, outcome: "delivered", spend: hex64(i, 0xb0), height: 200 + Math.floor(i / 50) }));
  }
  const records = lines.map((line) => JSON.parse(line) as JournalRecord);
  const { journal } = Journal.open(join(s.dir, "fixture-journal.jsonl"));
  const engine = new Engine({
    chain: s.chain,
    journal,
    records,
    feed: FeedStore.open(join(s.dir, "feed.json")),
    items: s.items,
    signer: fakeSigner,
    serverSecret: SECRET,
    scanFrom: 101,
    verifyCold: () => true,
    log: () => undefined,
  });
  return { ...s, engine };
}

test("answer size: at limit 200 with worst-case delivered rows every answer is at most 256 KiB, and paging loses and repeats nothing", async () => {
  const count = 420;
  const q = 51;
  // 15-digit item numbers: a delivered row of 51 items is then well over 1.3 KiB, so 200 rows pass 256 KiB.
  const { engine } = await journaledSale(count, q, true, 100_000_000_000_000);
  assert.equal(engine.status().items.delivered, count * q);
  for (const view of ["commitments", "outcomes", "items"] as const) {
    const seen: unknown[] = [];
    let token: string | null = null;
    let pages = 0;
    let shortened = 0;
    do {
      const params: Record<string, unknown> = { view, limit: 200, ...(token ? { pageToken: token } : {}) };
      const page: Answer = ask(engine, params);
      const bytes = Buffer.byteLength(JSON.stringify(page), "utf8");
      assert.ok(bytes <= 262_144, view + ": answer of " + bytes + " bytes");
      if (page.rows.length < 200 && page.nextPageToken !== null) shortened += 1;
      if (page.nextPageToken !== null) assert.ok(page.rows.length > 0, "a page that continues has rows");
      if (view === "commitments") for (const r of page.rows) assert.equal((r.items as number[]).length, q);
      for (const r of page.rows) seen.push(view === "items" ? r.n : r.txid);
      token = page.nextPageToken;
      pages += 1;
      assert.ok(pages < 1000, "paging ends");
    } while (token);
    const expected = view === "items" ? count * q : count;
    assert.equal(seen.length, expected, view + ": every row once");
    assert.equal(new Set(seen).size, expected, view + ": no row twice");
    if (view === "commitments") assert.ok(shortened > 0, view + ": the size cap shortened at least one page (" + pages + " pages)");
  }
});

test("performance: with 50,000 commitments a page of 200 is answered in time proportional to the page, and tick() is not held", async () => {
  const { engine } = await journaledSale(50_000, 1, true);
  assert.equal(ask(engine).total, 50_000);
  const requests: Record<string, unknown>[] = [
    { limit: 200 },
    { limit: 200, states: ["delivered"] },
    { limit: 200, states: ["assigned", "refund-now"] },
    { limit: 200, sinceHeight: 500, untilHeight: 900 },
    { limit: 200, templateId: ask(engine).rows[0].templateId },
    { view: "outcomes", limit: 200 },
    { view: "items", limit: 200 },
  ];
  for (const view of ["commitments", "items"] as const) {
    let token: string | null = null;
    for (let i = 0; i < 100; i += 1) token = ask(engine, { view, limit: 200, ...(token ? { pageToken: token } : {}) }).nextPageToken;
    if (token) requests.push({ view, limit: 200, pageToken: token });
  }
  let worst = 0;
  let n = 0;
  for (const params of requests) {
    // a different limit each time, so the answer cache does not hide the cost
    n += 1;
    const fresh = { ...params, limit: 200 - n };
    const t0 = performance.now();
    ask(engine, fresh);
    worst = Math.max(worst, performance.now() - t0);
  }
  const t1 = performance.now();
  ask(engine, { limit: 200, sinceHeight: 300 });
  await engine.tick();
  const tickAfter = performance.now() - t1;
  assert.ok(worst < 250, "worst page took " + worst.toFixed(1) + " ms");
  assert.ok(tickAfter < 2_000, "tick after a page took " + tickAfter.toFixed(1) + " ms");
});
