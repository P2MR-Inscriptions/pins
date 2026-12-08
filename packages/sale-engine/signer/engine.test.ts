// SPDX-License-Identifier: Apache-2.0

// The sale signer against an in-memory chain: assignment order, tiers, deadlines, refunds, the cap, sold out,
// dead deliveries, leaks, reorganizations, restarts and the kill switch. Signatures are stand-ins of the right
// length: the signature bytes themselves are checked against the PINS-6 vectors in pins/packages/sale.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync as makeTempDir, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  buildCommitted,
  deliveryTierOf,
  deliveryTx,
  p2mr,
  parseTx,
  refundKindOf,
  refundSecret,
  refundTx,
  serializeTx,
  toHex,
  txidOf,
  type Tx,
} from "../../sale/committed.ts";
import { feedTermsOf, templateOf } from "../../sale/feed.ts";
import { sha256 } from "../../sale/sha256.ts";
import type { Block, Chain, SendResult } from "./chain.ts";
import { CATCHING_UP_TEXT, Engine, HEALTH_CACHE_MS, LOG_EVERY_MS, MAX_OPEN_PER_SCRIPT, SaleRefusal, runLimited, type EngineOptions, type Item } from "./engine.ts";
import { FEED_TAIL, FeedChanged, FeedStore } from "./feed-store.ts";
import { StoreLockLost } from "./store.ts";
import { Journal } from "./journal.ts";
import type { Signer } from "./pool.ts";
import { unsoldAddressProblem, signerConfig } from "./config.ts";
import { currentHalt, resumeSale, saleRecordOf, stopSale } from "./operator.ts";
import { bundleFeedProblems, bundleProblems, bundleText, collectSweepBundle, indexerTipProblem, fileSha256, journalEvidence, journalMarker, ledgerProblems, readJournalStrict, sha256Hex, type FundingRef, type SweepBundle, type SweepLedger, type SweepReads } from "./sweep.ts";
import { keyScript, outputFacts, planSweep, signSweep, sweepBitPreflight } from "../setup/setup.ts";
import { signerPool } from "./pool.ts";
import { init as pqcInit, keygen as pqcKeygen, verify as pqcVerify } from "@qbit-oss/pqc";
import { addressToScriptPubKey as addressScriptOf, encodeP2mrAddress as encodeP2mrAddressOf } from "@qbit-oss/protocol";
import { recordField as recordFieldOf } from "../../inscriber/records.ts";
import { termsOf } from "../../sale/feed.ts";
import { itemScript as itemScriptOf } from "../../sale/committed.ts";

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
  const dir = mkdtempSync(join(tmpdir(), "signer-test-"));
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

test("a template is written to the feed before it is returned, with H_r of the refund secret", async () => {
  const { engine, dir } = setup();
  const template = await engine.issueTemplate({ q: 2, R_r: R(0xc1), R_b: R(0xc2) });
  const feed = JSON.parse(readFileSync(join(dir, "feed.json"), "utf8"));
  assert.equal(feed.entries.length, 2);
  assert.equal(feed.entries[1].template.template_id, template.template_id);
  assert.equal(
    template.H_r,
    toHex(sha256(refundSecret(SECRET, Buffer.from(template.template_id, "hex")))),
  );
  assert.equal(template.h_issue, 100);
  await assert.rejects(engine.issueTemplate({ q: 22, R_r: R(0xc1), R_b: R(0xc2) }), SaleRefusal);
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: "00".repeat(34), R_b: R(0xc2) }), /P2MR/);
  // the open template above holds its 2, so 8 are left.
  await assert.rejects(engine.issueTemplate({ q: 9, R_r: R(0xc1), R_b: R(0xc2) }), (e: SaleRefusal) => e.code === "sold-out" && e.message === "Only 8 items left. Choose 8 or fewer.");
});

test("store lock lost while issuing: the buyer gets the calm paused refusal, never an internal error, and nothing is written", async () => {
  const { engine, dir } = setup();
  const path = join(dir, "feed.json");
  let lost = false;
  // The feed the engine writes through, guarded like the signer's (main.ts): the guard throws once the lock is gone.
  (engine as unknown as { o: { feed: FeedStore } }).o.feed = FeedStore.open(path, {
    guard: () => {
      if (lost) throw new StoreLockLost(join(dir, "store.lock"));
    },
  });
  await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const before = readFileSync(path, "utf8");
  lost = true;
  const paused = (e: unknown) => e instanceof SaleRefusal && e.code === "halted" && e.message === "The sale is paused.";
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) }), paused);
  // Halted in memory: the next buyer is refused the same way before any write is tried.
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0xc5), R_b: R(0xc6) }), paused);
  assert.equal(readFileSync(path, "utf8"), before, "the feed is left as it was");
});

test("a commitment at depth d gets the next items, is journaled before signing, and D_1 goes out at once", async () => {
  const { engine, chain, dir } = setup();
  const t = await engine.issueTemplate({ q: 2, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  await engine.tick();
  assert.equal(engine.commitment(c.txid), null, "depth 1 is not processed");
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c.txid)?.state, "assigned");
  const kinds = readFileSync(join(dir, "journal.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).kind);
  assert.ok(
    kinds.indexOf("assign") < kinds.indexOf("signed"),
    "assignment is durable before any signature",
  );
  assert.equal(chain.mempool.length, 1);
  const d1 = parseTx(chain.mempool[0]);
  assert.equal(deliveryTierOf(c.built, d1), 1);
  assert.equal(d1.inputs[0].txid, c.txid);
  assert.equal(`${d1.inputs[1].txid}:${d1.inputs[1].vout}`, `${toHex(bytes(32, 0x40))}:0`);
  chain.mine([], true);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c.txid)?.state, "delivered");
  assert.deepEqual(engine.status().items, {
    total: 10,
    free: 8,
    held: 0,
    delivered: 2,
    withdrawn: 0,
  });
});

test("D_2 after B blocks and D_4 after 2B when D_1 does not confirm; nothing for block h_c + N − M or later", async () => {
  const { engine, chain } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  const tierOf = (hex: string) => deliveryTierOf(c.built, parseTx(hex));
  assert.equal(tierOf(chain.sent.at(-1) as string), 1);
  chain.mempool = [];
  chain.mineEmpty(3);
  await engine.tick();
  assert.equal(tierOf(chain.sent.at(-1) as string), 2);
  chain.mempool = [];
  chain.mineEmpty(3);
  await engine.tick();
  assert.equal(tierOf(chain.sent.at(-1) as string), 4);
  const h_c = 101;
  while ((await chain.tip()) < h_c + TERMS.N - TERMS.M - 1) chain.mineEmpty(1);
  chain.sent = [];
  await engine.tick();
  assert.equal(
    chain.sent.filter((hex) => tierOf(hex) !== null).length,
    0,
    "no delivery at the deadline",
  );
  // §6.2.11 item 6: with no delivery confirmed by then, the commitment is refunded now.
  assert.equal(engine.commitment(c.txid)?.state, "refund-now");
  assert.deepEqual(chain.sent.map((hex) => refundKindOf(c.built, parseTx(hex))).sort(), [
    "F_now",
    "P_now",
  ]);
});

test("late, duplicate and invalid commitments: refund now, refund now, ignored", async () => {
  const { engine, chain } = setup();
  const t1 = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const t2 = await engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) });
  const first = commitmentFor(engine, t1.template_id);
  const again = commitmentFor(engine, t1.template_id);
  const wrong = commitmentFor(engine, t2.template_id, script(0xb0), (tx) => {
    tx.outputs[0].value -= 1n;
  });
  chain.mine([first, again, wrong]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(first.txid)?.state, "assigned");
  assert.equal(engine.commitment(again.txid)?.state, "refund-now");
  assert.equal(engine.commitment(wrong.txid), null);
  const nowRefunds = chain.sent
    .map((hex) => refundKindOf(again.built, parseTx(hex)))
    .filter(Boolean);
  assert.deepEqual(nowRefunds.sort(), ["F_now", "P_now"]);
  // The refund-now really is the template's: it carries s_r, which hashes to H_r.
  const pNow = chain.sent
    .map((hex) => parseTx(hex))
    .find((tx) => refundKindOf(again.built, tx) === "P_now") as Tx;
  assert.equal(toHex(sha256(pNow.inputs[0].witness[0])), t1.H_r);
  // Late: confirmed after h_issue + E.
  const t3 = await engine.issueTemplate({ q: 1, R_r: R(0xc5), R_b: R(0xc6) });
  chain.mineEmpty(TERMS.E);
  const late = commitmentFor(engine, t3.template_id);
  chain.mine([late]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(late.txid)?.state, "refund-now");
});

test("the cap counts the same receive script and the same input script; sold out refunds now", async () => {
  const { engine, chain } = setup({ items: 30, cap: 21 });
  const a = await engine.issueTemplate({ q: 15, R_r: R(0xc1), R_b: R(0xc2) });
  const b = await engine.issueTemplate({ q: 7, R_r: R(0xc1), R_b: R(0xc2) });
  const c = await engine.issueTemplate({ q: 7, R_r: R(0xd1), R_b: R(0xd2) });
  const ca = commitmentFor(engine, a.template_id, script(0xe1));
  const cb = commitmentFor(engine, b.template_id, script(0xe2));
  const cc = commitmentFor(engine, c.template_id, script(0xe1));
  chain.mine([ca, cb, cc]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(ca.txid)?.state, "assigned");
  assert.equal(engine.commitment(cb.txid)?.reason, "the buyer would pass the cap of 21");
  assert.equal(
    engine.commitment(cc.txid)?.reason,
    "the buyer would pass the cap of 21",
    "same input script, other receive script",
  );
  const d = await engine.issueTemplate({ q: 10, R_r: R(0xf1), R_b: R(0xf2) });
  // 15 free, 10 promised to d's open template: 6 more is refused at issuance, as sold out.
  await assert.rejects(engine.issueTemplate({ q: 6, R_r: R(0xf3), R_b: R(0xf4) }), (e: SaleRefusal) => e.code === "sold-out" && /Only 5 items left/.test(e.message));
  const e = await engine.issueTemplate({ q: 5, R_r: R(0xf3), R_b: R(0xf4) });
  const cd = commitmentFor(engine, d.template_id, script(0xe5));
  const ce = commitmentFor(engine, e.template_id, script(0xe6));
  chain.mine([cd, ce]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(cd.txid)?.state, "assigned");
  assert.equal(engine.commitment(ce.txid)?.state, "assigned");
  assert.equal(engine.available(), 0);
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0xf5), R_b: R(0xf6) }), (e: SaleRefusal) => e.code === "sold-out" && /Sold out/.test(e.message));
});

const sold = (code: string) => (e: SaleRefusal) => e.code === code;

test("supply-aware issuance: free items less open templates and undecided commitments; sold out before busy; expiry frees", async () => {
  const { engine, chain } = setup({ items: 10 });
  const tip0 = chain.blocks.length - 1;
  assert.equal(engine.remaining(tip0), 10);
  const a = await engine.issueTemplate({ q: 4, R_r: R(0xc1), R_b: R(0xc2) });
  await engine.issueTemplate({ q: 3, R_r: R(0xc3), R_b: R(0xc4) });
  assert.equal(engine.remaining(tip0), 3, "open templates hold their q");
  // a's commitment is in a block but not at depth d yet: still held, as an open template.
  const ca = commitmentFor(engine, a.template_id);
  chain.mine([ca]);
  assert.equal(engine.remaining(chain.blocks.length - 1), 3);
  await assert.rejects(engine.issueTemplate({ q: 4, R_r: R(0xc5), R_b: R(0xc6) }), sold("sold-out"));
  const two = await engine.issueTemplate({ q: 2, R_r: R(0xc7), R_b: R(0xc8) });
  await assert.rejects(engine.issueTemplate({ q: 2, R_r: R(0xc9), R_b: R(0xca) }), (e: SaleRefusal) => e.code === "sold-out" && e.message === "Only 1 is left. Choose 1.");
  assert.equal(two.q, 2);
  // Sold out wins over a full signing queue: the buyer is never told "busy" when nothing is left.
  const o = (engine as unknown as { o: { admission?: { signaturesPerSecond: number; margin: number; blockSeconds: number } } }).o;
  o.admission = { signaturesPerSecond: 1e-9, margin: 2, blockSeconds: 60 };
  await assert.rejects(engine.issueTemplate({ q: 4, R_r: R(0xc5), R_b: R(0xc6) }), sold("sold-out"));
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0xc5), R_b: R(0xc6) }), sold("signing-busy"));
  o.admission = { signaturesPerSecond: 1_000, margin: 2, blockSeconds: 60 };
  // Seen at depth d: a is assigned (4 taken), the unpaid template still holds 3.
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(ca.txid)?.state, "assigned");
  assert.equal(engine.remaining(chain.blocks.length - 1), 1, "6 free, 3 + 2 held by the two unpaid templates");
  // An unpaid template holds its items until h_issue + E + d, the last height its commitment could be seen at.
  const h_issue = tip0;
  while (chain.blocks.length - 1 < h_issue + TERMS.E + TERMS.d) chain.mineEmpty(1);
  assert.equal(engine.remaining(chain.blocks.length - 1), 1);
  chain.mineEmpty(1);
  assert.equal(engine.remaining(chain.blocks.length - 1), 4, "the first unpaid template expired");
  chain.mineEmpty(1);
  assert.equal(engine.remaining(chain.blocks.length - 1), 6, "the second, issued a block later, too");
});

test("the partial case (PINS-5 §8.4, PINS-6 §6.2.11): q = 3 with 2 free is refunded now in full and takes no item", async () => {
  const { engine, chain } = setup({ items: 5 });
  const t2 = await engine.issueTemplate({ q: 2, R_r: R(0xc1), R_b: R(0xc2) });
  const t3 = await engine.issueTemplate({ q: 3, R_r: R(0xc3), R_b: R(0xc4) });
  // An item becomes unavailable after both templates were issued (as a withdrawn item would): only 4 are free.
  (engine as unknown as { taken: Set<number> }).taken.add(1004);
  const c2 = commitmentFor(engine, t2.template_id, script(0xe1));
  chain.mine([c2]);
  const c3 = commitmentFor(engine, t3.template_id, script(0xe2));
  chain.mine([c3]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c2.txid)?.state, "assigned");
  const refused = engine.commitment(c3.txid);
  assert.equal(refused?.state, "refund-now");
  assert.equal(refused?.reason, "sold out");
  assert.deepEqual(refused?.items, [], "all or nothing: no partial delivery");
  assert.deepEqual(chain.sent.map((hex) => refundKindOf(c3.built, parseTx(hex))).filter(Boolean).sort(), ["F_now", "P_now"]);
  assert.equal(engine.available(), 2, "the two free items stay free");
  // They go to the next buyer who asks for two or fewer.
  const t4 = await engine.issueTemplate({ q: 2, R_r: R(0xc5), R_b: R(0xc6) });
  const c4 = commitmentFor(engine, t4.template_id, script(0xe3));
  chain.mine([c4]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c4.txid)?.state, "assigned");
  assert.equal(engine.available(), 0);
  assert.equal(engine.operatorStatus().soldOut, true);
});

test("concurrent sell-out: 40 buyers race for 12 items; no item twice, no buyer loses money, every commitment settles", async () => {
  const { engine, chain } = setup({ items: 12 });
  const buyers = Array.from({ length: 40 }, (_, i) => ({ q: (i % 3) + 1, R_r: R(0x10 + i), R_b: R(0x60 + i) }));
  const answers = await Promise.allSettled(buyers.map((b) => engine.issueTemplate(b)));
  const issued = answers.flatMap((a) => (a.status === "fulfilled" ? [a.value] : []));
  const refusals = answers.flatMap((a) => (a.status === "rejected" ? [a.reason as SaleRefusal] : []));
  const promised = issued.reduce((n, t) => n + t.q, 0);
  assert.ok(promised <= 12, `promised ${promised}`);
  assert.equal(promised, 12, "the race still sells every item");
  assert.ok(refusals.length > 0 && refusals.every((e) => e.code === "sold-out"), refusals.map((e) => e.code).join());
  // Everyone pays at once, in one block, and three of them pay twice for the same template.
  const commitments = issued.map((t, i) => commitmentFor(engine, t.template_id, script(0x90 + i)));
  const doubles = issued.slice(0, 3).map((t, i) => commitmentFor(engine, t.template_id, script(0xd0 + i)));
  chain.mine([...commitments, ...doubles]);
  chain.mineEmpty(1);
  for (let round = 0; round < 8; round += 1) {
    await engine.tick();
    chain.mine([], true);
    chain.mineEmpty(TERMS.d);
  }
  await engine.tick();
  const all = [...commitments, ...doubles];
  const ends = all.map((c) => engine.commitment(c.txid));
  assert.ok(ends.every((c) => c?.state === "delivered" || c?.state === "refunded"), ends.map((c) => c?.state).join());
  const delivered = ends.filter((c) => c?.state === "delivered").flatMap((c) => c?.items ?? []);
  assert.equal(new Set(delivered).size, delivered.length, "no item assigned twice");
  assert.equal(delivered.length, 12);
  for (const [i, c] of all.entries()) {
    const end = ends[i];
    if (end?.state === "delivered") continue;
    // A refund: both refund-now transactions spending this commitment's outputs are on chain.
    const mined = chain.blocks.flatMap((b) => b.txs.map((t) => parseTx(t.hex)));
    const kinds = mined.map((tx) => refundKindOf(c.built, tx)).filter(Boolean).sort();
    assert.deepEqual(kinds, ["F_now", "P_now"], `refund of ${c.txid}`);
  }
  assert.equal(engine.operatorStatus().soldOut, true);
  assert.equal(engine.remaining(chain.blocks.length - 1), 0);
});

test("the running counts equal a full scan through issuance, commitments, decisions, expiry, a restart and a lower tip", async () => {
  const { engine: first, chain, open } = setup({ items: 60 });
  let engine = first;
  const tipNow = (): number => chain.blocks.length - 1;
  const same = (label: string, tip = tipNow()): void => assert.deepEqual(engine.runningCounts(tip), engine.countsByScan(tip), `${label} at ${tip}`);
  same("empty");
  const issued = [];
  for (let round = 0; round < 6; round += 1) {
    for (let i = 0; i < 5; i += 1) issued.push(await engine.issueTemplate({ q: 1 + ((round + i) % 3), R_r: R(0x10 + round * 5 + i), R_b: R(0x80 + i) }));
    same(`after round ${round}`);
    // Some of them are paid; the scan decides them on later ticks.
    const paid = issued.slice(-5).filter((_, i) => i % 2 === 0).map((t, i) => commitmentFor(engine, t.template_id, script(0x40 + round * 5 + i)));
    chain.mine(paid);
    same(`paid ${round}`);
    chain.mineEmpty(TERMS.d);
    await engine.tick();
    same(`tick ${round}`);
    chain.mine([], true);
    chain.mineEmpty(7);
    await engine.tick();
  }
  // Past every expiry, then back to an earlier tip (a node that went back): exact again.
  for (const step of [TERMS.E, TERMS.d + 1, 1]) {
    chain.mineEmpty(step);
    same("expiry");
  }
  same("lower tip", tipNow() - TERMS.E - 3);
  same("back up");
  // A restart rebuilds the same counts from the feed and the journal.
  const before = engine.runningCounts(tipNow());
  engine = open();
  assert.deepEqual(engine.runningCounts(tipNow()), before, "restart");
  same("after restart");
});

test("a burst of issuance yields to the event loop between requests (deliveries, refunds and the socket are never starved)", async () => {
  const { engine } = setup({ items: 200 });
  let done = 0;
  const burst = Array.from({ length: 30 }, (_, i) => engine.issueTemplate({ q: 1, R_r: R(0x10 + i), R_b: R(0x60) }).then(() => (done += 1)));
  // A timer stands in for a socket read or a node answer: it must run while the burst is still being served.
  const seen = await new Promise<number>((resolve) => setTimeout(() => resolve(done), 0));
  await Promise.all(burst);
  assert.equal(done, 30);
  assert.ok(seen < 30, `the timer ran only after all ${seen} issuances`);
});

test("the feed is appended in place, byte for byte the document a whole rewrite would give; a torn tail is repaired only by the signer", async () => {
  const { engine, dir } = setup({ items: 20 });
  const path = join(dir, "feed.json");
  for (let i = 0; i < 6; i += 1) await engine.issueTemplate({ q: 1, R_r: R(0x20 + i), R_b: R(0x60) });
  const text = readFileSync(path, "utf8");
  const doc = JSON.parse(text);
  assert.equal(doc.entries.length, 7);
  assert.equal(text, `${JSON.stringify(doc, null, 1)}\n`, "the stored format is unchanged");
  assert.ok(text.endsWith(FEED_TAIL));
  const inode = statSync(path).ino;
  const store = FeedStore.open(path);
  store.append({ kind: "sale stopped", height: 200 });
  assert.equal(statSync(path).ino, inode, "appended in place, not renamed");
  assert.equal(readFileSync(path, "utf8"), `${JSON.stringify(store.document, null, 1)}\n`);
  // A refused entry changes neither the file nor the report.
  const size = statSync(path).size;
  assert.throws(() => store.append({ kind: "sale stopped", height: 201 }), /does not validate/);
  assert.equal(statSync(path).size, size);
  assert.equal(store.state.length, 8);
  // Another writer is still caught.
  const grown = FeedStore.open(path);
  const appendedByOther = readFileSync(path, "utf8");
  writeFileSync(path, `${appendedByOther} `);
  assert.throws(() => grown.append({ kind: "sale stopped", height: 300 }), FeedChanged);
  writeFileSync(path, appendedByOther);
  // A crash in the middle of an append: half an entry and no tail.
  const whole = readFileSync(path, "utf8");
  const torn = `${whole.slice(0, whole.length - FEED_TAIL.length)},\n  {\n   "seq": 8,\n   "pr`;
  writeFileSync(path, torn);
  assert.throws(() => FeedStore.open(path), /torn: start the signer once/);
  const told: string[] = [];
  const repaired = FeedStore.open(path, { repair: true, onRepair: (line) => told.push(line) });
  assert.equal(repaired.state.length, 8);
  assert.equal(readFileSync(path, "utf8"), whole, "cut back to the last complete entry");
  assert.match(told.join(), /torn last entry was dropped/);
  // A crash while writing the closing tail only: every entry is complete, so the log must not say an entry was dropped.
  for (const cut of [3, FEED_TAIL.length]) {
    writeFileSync(path, whole.slice(0, whole.length - cut));
    const said: string[] = [];
    const tail = FeedStore.open(path, { repair: true, onRepair: (line) => said.push(line) });
    assert.equal(tail.state.length, 8);
    assert.equal(readFileSync(path, "utf8"), whole, "the tail written again");
    assert.match(said.join(), /torn file tail was cut/);
    assert.doesNotMatch(said.join(), /entry was dropped/);
  }
  // Garbage is not repaired.
  writeFileSync(path, "{ not a feed");
  assert.throws(() => FeedStore.open(path, { repair: true }), /cannot be repaired/);
});

test("no template while the node is not fresh; calm busy, nothing written; issued again once it is fresh", async () => {
  let problem: string | null = "the node's tip is 4 hours old";
  let now = 1_000_000;
  const { engine, dir } = setup({ items: 10, engine: { health: async () => problem, now: () => now } });
  const entries = (): number => JSON.parse(readFileSync(join(dir, "feed.json"), "utf8")).entries.length;
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0x10), R_b: R(0x11) }), (e: SaleRefusal) => e.code === "busy" && e.message === CATCHING_UP_TEXT);
  assert.equal(entries(), 1, "nothing written to the feed");
  // The answer is cached for a few seconds, then asked again.
  problem = null;
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0x10), R_b: R(0x11) }), (e: SaleRefusal) => e.code === "busy");
  now += HEALTH_CACHE_MS;
  const t = await engine.issueTemplate({ q: 1, R_r: R(0x10), R_b: R(0x11) });
  assert.equal(t.q, 1);
  assert.equal(entries(), 2);
  // A sale with nothing left says sold out, not busy, even from a stale node.
  const empty = setup({ items: 0, engine: { health: async () => "no peers" } });
  await assert.rejects(empty.engine.issueTemplate({ q: 1, R_r: R(0x20), R_b: R(0x21) }), (e: SaleRefusal) => e.code === "sold-out");
});

test("no template while blocks at depth d are unread; the pass is asked for, and issuance resumes after it", async () => {
  let woken = 0;
  const { engine, chain } = setup({ items: 10, engine: { wake: () => (woken += 1) } });
  await engine.issueTemplate({ q: 1, R_r: R(0x30), R_b: R(0x31) });
  // New blocks reach depth d; the signer has not read them yet.
  chain.mineEmpty(TERMS.d + 2);
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0x32), R_b: R(0x33) }), (e: SaleRefusal) => e.code === "busy" && e.message === CATCHING_UP_TEXT);
  assert.equal(woken, 1, "a pass is asked for");
  await engine.tick();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0x32), R_b: R(0x33) });
  assert.equal(t.h_issue, chain.blocks.length - 1);
  assert.equal(woken, 1);
});

test("a refunded delivery is dead: its items are withdrawn and never offered again", async () => {
  const { engine, chain } = setup({ items: 4 });
  const t = await engine.issueTemplate({ q: 2, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  chain.mempool = [];
  chain.mine([{ hex: hexTx(refundTx(c.built, c.txid, "P_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c.txid)?.state, "dead");
  assert.deepEqual(engine.status().items, {
    total: 4,
    free: 2,
    held: 0,
    delivered: 0,
    withdrawn: 2,
  });
  const t2 = await engine.issueTemplate({ q: 2, R_r: R(0xc3), R_b: R(0xc4) });
  const c2 = commitmentFor(engine, t2.template_id);
  chain.mine([c2]);
  chain.mineEmpty(1);
  await engine.tick();
  const d = parseTx(chain.mempool[0]);
  assert.deepEqual(
    d.inputs.slice(1, 3).map((i) => i.vout),
    [2, 3],
    "the withdrawn items 0 and 1 are not reused",
  );
});

test("an item spent by anything but this signer's delivery halts the signer", async () => {
  const { engine, chain, items } = setup();
  const thief: Tx = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: items[3].txid, vout: items[3].vout, sequence: 0, witness: [bytes(1, 1)] }],
    outputs: [{ value: 1n, script: script(0x99) }],
  };
  chain.mine([{ hex: hexTx(thief) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.match(engine.status().halted ?? "", /leak/);
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) }), /paused/);
});

test("a reorganization deeper than d halts; a restart keeps every decision", async () => {
  const { engine, chain, open } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  const again = open();
  assert.equal(again.commitment(c.txid)?.state, "assigned");
  assert.equal(again.status().items.held, 1);
  const sentBefore = chain.sent.length;
  await again.tick();
  assert.equal(again.status().items.held, 1, "no second assignment after a restart");
  assert.ok(chain.sent.length >= sentBefore);
  chain.blocks[101] = { ...chain.blocks[101], hash: "other" };
  await again.tick();
  assert.match(again.status().halted ?? "", /reorganization/);
});

test("kill switch: after the sale stopped entry, open commitments are refunded now and nothing is signed", async () => {
  const { engine, chain, open, dir } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const t2 = await engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  FeedStore.open(join(dir, "feed.json")).append({ kind: "sale stopped", height: 103 });
  const stopped = open(true);
  const c2 = commitmentFor(stopped, t2.template_id);
  chain.mine([c2]);
  chain.mineEmpty(1);
  chain.sent = [];
  await stopped.tick();
  assert.equal(stopped.commitment(c.txid)?.state, "refund-now");
  assert.equal(stopped.commitment(c2.txid)?.state, "refund-now");
  assert.equal(
    chain.sent.filter((hex) => deliveryTierOf(c.built, parseTx(hex)) !== null).length,
    0,
  );
  await assert.rejects(stopped.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) }), /stopped/);
});

test("the journal keeps every complete line and drops only a torn last one", () => {
  const dir = mkdtempSync(join(tmpdir(), "journal-"));
  const path = join(dir, "j.jsonl");
  const first = Journal.open(path);
  first.journal.append({ kind: "block", height: 1, hash: "a" });
  first.journal.close();
  writeFileSync(path, `${readFileSync(path, "utf8")}{"kind":"blo`);
  const second = Journal.open(path);
  assert.deepEqual(second.records, [{ kind: "block", height: 1, hash: "a" }]);
  second.journal.append({ kind: "block", height: 2, hash: "b" });
  second.journal.close();
  assert.equal(Journal.open(path).records.length, 2);
  writeFileSync(path, `{"kind":"block"}\nnot json\n`);
  assert.throws(() => Journal.open(path), /does not parse/);
});

test("the unsold address is required, has no default, and must be of the network", () => {
  assert.match(unsoldAddressProblem(undefined, "regtest") ?? "", /required/);
  assert.match(unsoldAddressProblem("", "mainnet") ?? "", /required/);
  assert.match(unsoldAddressProblem("qbrt1notanaddress", "regtest") ?? "", /P2MR/);
  const base = {
    PINS_SALE_NETWORK: "regtest",
    PINS_SALE_STORE: "/s",
    PINS_SALE_SOCKET: "/s.sock",
    PINS_SALE_SCAN_FROM: "1",
  };
  assert.throws(() => signerConfig(base), /UNSOLD_ADDRESS is required/);
});

// ---------------------------------------------------------------------------------------------------------------
//

function junkDelivery(
  c: ReturnType<typeof commitmentFor>,
  inputs: { txid: string; vout: number }[],
): Tx {
  const d1 = deliveryTx(c.built, c.txid, inputs, 1);
  return {
    ...d1,
    inputs: [
      { txid: c.txid, vout: 0, sequence: 0, witness: [bytes(1, 1)] },
      ...inputs.map((i) => ({ ...i, sequence: 0, witness: [bytes(1, 1)] })),
      { txid: c.txid, vout: 1, sequence: 0, witness: [bytes(1, 1)] },
    ],
  };
}

test("a spend of C_p with a tier's outputs but other inputs is not a delivery; it halts and refunds go on", async () => {
  const { engine, chain } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  chain.mempool = [];
  const fake = junkDelivery(c, [{ txid: toHex(bytes(32, 0x99)), vout: 7 }]);
  assert.equal(deliveryTierOf(c.built, fake), 1, "the outputs alone look like D_1");
  chain.mine([{ hex: hexTx(fake) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.match(engine.status().halted ?? "", /neither its delivery nor a refund/);
  assert.notEqual(engine.commitment(c.txid)?.state, "delivered");
  assert.equal(engine.status().items.held, 1, "the items are still held, not marked delivered");
});

test("a refund of C_f while the delivery is out kills the delivery and withdraws its items", async () => {
  const { engine, chain } = setup({ items: 3 });
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  chain.mempool = [];
  chain.mine([{ hex: hexTx(refundTx(c.built, c.txid, "F_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c.txid)?.state, "dead");
  assert.equal(engine.status().items.withdrawn, 1);
  assert.equal(engine.status().halted, null);
  // The P side is refunded later by its own refund; that is not a halt.
  chain.mine([{ hex: hexTx(refundTx(c.built, c.txid, "P_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.status().halted, null);
});

test("after a leak halt, scanning and refunds go on, nothing is assigned or signed, and only a resume record clears it", async () => {
  const { engine, chain, items, open, dir } = setup();
  const thief: Tx = {
    version: 2,
    locktime: 0,
    inputs: [{ txid: items[9].txid, vout: items[9].vout, sequence: 0, witness: [bytes(1, 1)] }],
    outputs: [{ value: 1n, script: script(0x99) }],
  };
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const t2 = await engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) });
  chain.mine([{ hex: hexTx(thief) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.match(engine.status().halted ?? "", /leak/);
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  chain.sent = [];
  await engine.tick();
  assert.equal(
    engine.commitment(c.txid)?.state,
    "waiting",
    "found while halted: scanned, not assigned",
  );
  assert.equal(chain.sent.length, 0, "nothing signed or sent");
  // Restart in stopped mode (the kill switch) while halted: refunds go out.
  FeedStore.open(join(dir, "feed.json")).append({ kind: "sale stopped", height: 105 });
  const stopped = open(true);
  await stopped.tick();
  assert.equal(stopped.commitment(c.txid)?.state, "refund-now");
  assert.deepEqual(chain.sent.map((hex) => refundKindOf(c.built, parseTx(hex))).sort(), [
    "F_now",
    "P_now",
  ]);
  // A resume record clears the halt.
  const { journal } = Journal.open(join(dir, "journal.jsonl"));
  journal.append({ kind: "resume", reason: "reviewed: test theft", halt: "leak" });
  journal.close();
  assert.equal(open(true).status().halted, null);
  void t2;
});

test("a reorganization halt stops the scan; a resume with a height reads again from there and keeps decisions", async () => {
  const { engine, chain, dir, open } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  chain.blocks[101] = { ...chain.blocks[101], hash: "other" };
  await engine.tick();
  assert.match(engine.status().halted ?? "", /reorganization/);
  const scanned = engine.status().scanned;
  chain.mineEmpty(3);
  await engine.tick();
  assert.equal(engine.status().scanned, scanned, "no scan after a reorganization halt");
  const { journal } = Journal.open(join(dir, "journal.jsonl"));
  journal.append({ kind: "resume", reason: "reviewed", rescan_from: 101 });
  journal.close();
  const again = open();
  await again.tick();
  assert.equal(again.status().halted, null);
  assert.equal(again.commitment(c.txid)?.state, "assigned");
  assert.equal(again.status().items.held, 1, "no second assignment on the rescan");
  assert.ok((again.status().scanned ?? 0) > (scanned ?? 0));
});

test("a commitment journaled but not decided (crash) is decided on the next pass", async () => {
  const { engine, chain, dir, open } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  // Simulate the crash: the commitment and the block are journaled, the decision is not.
  const { journal } = Journal.open(join(dir, "journal.jsonl"));
  for (let h = 101; h <= 102; h += 1) {
    if (h === 101)
      journal.append({
        kind: "commitment",
        txid: c.txid,
        template_id: t.template_id,
        h_c: 101,
        index: 0,
        input_scripts: c.prevouts,
      });
    journal.append({ kind: "block", height: h, hash: chain.blocks[h].hash });
  }
  journal.close();
  void engine;
  const restarted = open();
  assert.equal(restarted.commitment(c.txid)?.state, "waiting");
  await restarted.tick();
  assert.equal(restarted.commitment(c.txid)?.state, "assigned");
});

test("sent only when accepted, the tip read again, and D_2 signed only when it is due", async () => {
  const { engine, chain, dir } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  const d1 = deliveryTxid(c);
  chain.refuse.add(d1);
  await engine.tick();
  const kinds = () =>
    readFileSync(join(dir, "journal.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  assert.equal(
    kinds().filter((r) => r.kind === "sent").length,
    0,
    "a rejected D_1 is not recorded as sent",
  );
  assert.deepEqual(
    kinds()
      .filter((r) => r.kind === "signed")
      .map((r) => r.tier),
    [1],
    "D_2 and D_4 are not signed ahead",
  );
  chain.refuse.delete(d1);
  await engine.tick();
  assert.deepEqual(
    kinds()
      .filter((r) => r.kind === "sent")
      .map((r) => r.tier),
    [1],
  );
  chain.mempool = [];
  chain.mineEmpty(3);
  await engine.tick();
  assert.deepEqual(
    kinds()
      .filter((r) => r.kind === "signed")
      .map((r) => r.tier),
    [1, 2],
    "D_2 signed when due",
  );
});

function deliveryTxid(c: ReturnType<typeof commitmentFor>): string {
  // D_1 of the first assignment: the first item of the fixture list (txid ignores witnesses).
  return txidOf(deliveryTx(c.built, c.txid, [{ txid: toHex(bytes(32, 0x40)), vout: 0 }], 1));
}

test("a template is refused when the fee estimate is above 20 times the relay floor", async () => {
  const { engine, chain } = setup();
  chain.feePerKb = async () => 250n * 21n;
  await assert.rejects(
    engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) }),
    /fees are unusually high/,
  );
  chain.feePerKb = async () => 250n * 20n;
  await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
});

test("assignments follow the §8.4 order of items.json, by item number, not the outpoints", async () => {
  const { engine, chain, items } = setup({ items: 4 });
  const t = await engine.issueTemplate({ q: 2, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  const d = parseTx(chain.mempool[0]);
  assert.deepEqual(
    d.inputs.slice(1, 3).map((i) => `${i.txid}:${i.vout}`),
    items.slice(0, 2).map((i) => `${i.txid}:${i.vout}`),
  );
  assert.deepEqual(
    engine.unassigned().map((i) => i.number),
    [1002, 1003],
  );
});

test("and the sale record: stop writes the feed entry and the journal; the record audits clean once all is decided", async () => {
  const { engine, chain, dir, open, items } = setup({ items: 4 });
  const files = { feed: join(dir, "feed.json"), journal: join(dir, "journal.jsonl") };
  assert.throws(() => resumeSale(files, "nothing to clear"), /not halted/);
  const t1 = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const t2 = await engine.issueTemplate({ q: 2, R_r: R(0xc3), R_b: R(0xc4) });
  const c1 = commitmentFor(engine, t1.template_id);
  const c2 = commitmentFor(engine, t2.template_id);
  chain.mine([c1, c2]);
  chain.mineEmpty(1);
  await engine.tick();
  // c1 delivered; c2 refunded while its delivery is out (dead: its two items are freed).
  const d1 = chain.mempool.find((hex) => parseTx(hex).inputs[0].txid === c1.txid) as string;
  chain.mempool = [];
  chain.mine([{ hex: d1 }, { hex: hexTx(refundTx(c2.built, c2.txid, "P_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c1.txid)?.state, "delivered");
  assert.equal(engine.commitment(c2.txid)?.state, "dead");
  const read = () => Journal.open(files.journal);
  // An unused template has not expired yet: the record is only a draft.
  await engine.issueTemplate({ q: 1, R_r: R(0xc5), R_b: R(0xc6) });
  let j = read();
  j.journal.close();
  assert.throws(() => saleRecordOf(j.records, FeedStore.open(files.feed), items), /not ready/);
  stopSale(files, await chain.tip());
  assert.throws(() => stopSale(files, 1), /already/);
  assert.ok(FeedStore.open(files.feed).state.stopped);
  const stopped = open(true);
  chain.mineEmpty(TERMS.E + 1);
  await stopped.tick();
  j = read();
  j.journal.close();
  assert.ok(j.records.some((r) => r.kind === "stopped"));
  const { record, problems } = saleRecordOf(j.records, FeedStore.open(files.feed), items);
  assert.deepEqual(problems, []);
  assert.deepEqual(record.assignments.map((a) => [a.items, a.outcome]), [
    [[1000], "delivered"],
    [[1001, 1002], "freed"],
  ]);
  assert.deepEqual(record.swept, [
    { item: 1001, status: "freed" },
    { item: 1002, status: "freed" },
    { item: 1003, status: "unsold" },
  ]);
  assert.equal(record.unconfirmed.length, 1, "the signed D_1 of the dead delivery did not confirm");
});

test("resume needs a halt and a reason, and records what it cleared", async () => {
  const { engine, chain, items, dir } = setup();
  const thief: Tx = { version: 2, locktime: 0, inputs: [{ txid: items[2].txid, vout: items[2].vout, sequence: 0, witness: [bytes(1, 1)] }], outputs: [{ value: 1n, script: script(0x99) }] };
  chain.mine([{ hex: hexTx(thief) }]);
  chain.mineEmpty(1);
  await engine.tick();
  const files = { journal: join(dir, "journal.jsonl") };
  assert.throws(() => resumeSale(files, "  "), /reason is required/);
  assert.match(resumeSale(files, "theft reviewed; item 2 written off"), /leak/);
  const { journal, records } = Journal.open(files.journal);
  journal.close();
  assert.equal(currentHalt(records), null);
  assert.equal(records.at(-1)?.kind, "resume");
});

test("a refund now the signer did not decide halts (server_secret may have leaked); after the kill switch it does not", async () => {
  const { engine, chain, dir, open } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const t2 = await engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  chain.mempool = [];
  const s_r = refundSecret(SECRET, Buffer.from(t.template_id, "hex"));
  chain.mine([{ hex: hexTx(refundTx(c.built, c.txid, "P_now", s_r)) }]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c.txid)?.state, "dead", "the outcome is still recorded");
  assert.match(engine.status().halted ?? "", /server_secret may have leaked/);
  // After the sale stopped entry, a refund now is expected and is not a leak.
  const fresh = setup();
  const u = await fresh.engine.issueTemplate({ q: 1, R_r: R(0xc5), R_b: R(0xc6) });
  const cu = commitmentFor(fresh.engine, u.template_id);
  fresh.chain.mine([cu]);
  fresh.chain.mineEmpty(1);
  await fresh.engine.tick();
  FeedStore.open(join(fresh.dir, "feed.json")).append({ kind: "sale stopped", height: 103 });
  const stopped = fresh.open(true);
  fresh.chain.mempool = [];
  fresh.chain.mine([{ hex: hexTx(refundTx(cu.built, cu.txid, "P_now", refundSecret(SECRET, Buffer.from(u.template_id, "hex")))) }]);
  fresh.chain.mineEmpty(1);
  await stopped.tick();
  assert.equal(stopped.status().halted, null);
  void dir;
  void open;
  void t2;
});

test("the cap counts a refund-now commitment that still holds items", async () => {
  const { engine, chain } = setup({ items: 30, cap: 21 });
  const a = await engine.issueTemplate({ q: 15, R_r: R(0xc1), R_b: R(0xc2) });
  const ca = commitmentFor(engine, a.template_id, script(0xe1));
  chain.mine([ca]);
  chain.mineEmpty(1);
  await engine.tick();
  // The kill switch is not set; the deadline passes with the delivery still in the mempool: refund now.
  const h_c = 101;
  while ((await chain.tip()) < h_c + TERMS.N - TERMS.M - 1) chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(ca.txid)?.state, "refund-now");
  const b = await engine.issueTemplate({ q: 7, R_r: R(0xc1), R_b: R(0xc2) });
  const cb = commitmentFor(engine, b.template_id, script(0xe2));
  chain.mine([cb]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(cb.txid)?.reason, "the buyer would pass the cap of 21", "15 still held by a delivery that may confirm, + 7 > 21");
});

test("a refund rejected on every pass is logged once per 10 minutes", async () => {
  const lines: string[] = [];
  let clock = 0;
  const { chain, dir } = setup();
  const { journal, records } = Journal.open(join(dir, "journal.jsonl"));
  const items: Item[] = Array.from({ length: 10 }, (_, i) => ({ txid: toHex(bytes(32, 0x40 + i)), vout: i, number: 1000 + i, cold: `${"ab".repeat(3680)}83` }));
  const engine = new Engine({ chain, journal, records, feed: FeedStore.open(join(dir, "feed.json")), items, signer: fakeSigner, serverSecret: SECRET, scanFrom: 101, verifyCold: () => true, log: (line) => lines.push(line), now: () => clock });
  const t1 = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const first = commitmentFor(engine, t1.template_id);
  const again = commitmentFor(engine, t1.template_id);
  const rejectAll = chain.send.bind(chain);
  chain.send = async (hex: string) => (refundKindOf(again.built, parseTx(hex)) ? { ok: false, error: "txn-mempool-conflict" } : rejectAll(hex));
  chain.mine([first, again]);
  chain.mineEmpty(1);
  await engine.tick();
  await engine.tick();
  await engine.tick();
  const count = () => lines.filter((l) => l.includes("not accepted")).length;
  assert.equal(count(), 2, "P_now and F_now once each");
  clock += LOG_EVERY_MS;
  await engine.tick();
  assert.equal(count(), 4);
});

test("a commitment refunded later, with no refund-now decision, is listed in refunded as a refund later", () => {
  const { dir, items } = setup();
  const feed = FeedStore.open(join(dir, "feed.json"));
  const txid = "7a".repeat(32);
  const records = [
    { kind: "commitment", txid, template_id: "00".repeat(32), h_c: 101, index: 0, input_scripts: [] },
    { kind: "block", height: 101, hash: "b1".repeat(32) },
    { kind: "outcome", txid, outcome: "refunded", spend: "9a".repeat(32), height: 250 },
  ];
  const { record, problems } = saleRecordOf(records, feed, items, true);
  assert.deepEqual(record.refunded, [{ commitment: txid, reason: "refund later" }]);
  assert.deepEqual(problems, []);
});

const journalKinds = (dir: string, kind: string): Record<string, unknown>[] =>
  readFileSync(join(dir, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.kind === kind);

test("a signature that keeps failing for one commitment does not starve the others' refunds", async () => {
  const { engine, chain } = setup();
  const lines: string[] = [];
  const o = (engine as unknown as { o: { signer: Signer; log: (l: string) => void } }).o;
  o.signer = { sign: async () => { throw new Error("worker lost"); }, close: async () => undefined };
  o.log = (line) => lines.push(line);
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const first = commitmentFor(engine, t.template_id, script(0xe1));
  const second = commitmentFor(engine, t.template_id, script(0xe2));
  chain.mine([first, second]);
  chain.mineEmpty(1);
  await engine.tick();
  await engine.tick();
  assert.equal(engine.commitment(first.txid)?.state, "assigned", "assigned, its signature failing");
  assert.equal(engine.commitment(second.txid)?.state, "refund-now");
  const refunds = chain.sent.map((h) => refundKindOf(second.built, parseTx(h))).filter(Boolean);
  assert.ok(refunds.includes("P_now") && refunds.includes("F_now"), "the other commitment's refund was sent");
  assert.ok(lines.some((l) => l.includes("worker lost; skipped this pass")));
});

test("when one refund confirms and the other drops out of the mempool, the other is sent again", async () => {
  const { engine, chain } = setup();
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const first = commitmentFor(engine, t.template_id, script(0xe1));
  const second = commitmentFor(engine, t.template_id, script(0xe2));
  chain.mine([first, second]);
  chain.mineEmpty(1);
  await engine.tick();
  const pNow = chain.mempool.find((h) => refundKindOf(second.built, parseTx(h)) === "P_now");
  assert.ok(pNow);
  chain.mempool = [];
  chain.mine([{ hex: pNow }]);
  chain.mineEmpty(1);
  chain.sent = [];
  await engine.tick();
  assert.ok(engine.commitment(second.txid)?.state === "refunded");
  assert.ok(chain.sent.some((h) => refundKindOf(second.built, parseTx(h)) === "F_now"), "F_now sent again");
});

test("only the node's exact already-known answers count as sent; 'unknown' does not", async () => {
  for (const [error, counted] of [["sendrawtransaction: unknown error", false], ["sendrawtransaction: txn-already-known", true]] as const) {
    const { engine, chain, dir } = setup();
    chain.send = async () => ({ ok: false, error });
    const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
    chain.mine([commitmentFor(engine, t.template_id)]);
    chain.mineEmpty(1);
    await engine.tick();
    assert.equal(journalKinds(dir, "sent").length > 0, counted, error);
  }
});

test("when another writer changed the feed, the signer issues nothing more and halts", async () => {
  const { engine, dir } = setup();
  FeedStore.open(join(dir, "feed.json")).append({ kind: "sale stopped", height: 101 });
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) }), (error: Error) => error instanceof SaleRefusal && error.code === "halted");
  assert.match(engine.status().halted ?? "", /changed by another writer/);
});

test("issuance is limited globally (token bucket) and per receive script", async () => {
  let clock = 0;
  const { engine } = setup({ items: 50 });
  const o = (engine as unknown as { o: { now: () => number; issueRate: { perSecond: number; burst: number } } }).o;
  o.now = () => clock;
  o.issueRate = { perSecond: 2, burst: 3 };
  for (let i = 0; i < 3; i += 1) await engine.issueTemplate({ q: 1, R_r: R(0x10 + i), R_b: R(0xc2) });
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0x20), R_b: R(0xc2) }), /busy/);
  clock += 500; // one token back
  await engine.issueTemplate({ q: 1, R_r: R(0x20), R_b: R(0xc2) });
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0x21), R_b: R(0xc2) }), /busy/);
  // Per script: at most MAX_OPEN_PER_SCRIPT open templates for one R_r.
  o.issueRate = { perSecond: 1_000, burst: 1_000 };
  clock += 10_000;
  for (let i = 0; i < MAX_OPEN_PER_SCRIPT - 1; i += 1) await engine.issueTemplate({ q: 1, R_r: R(0x20), R_b: R(0xc2) });
  await assert.rejects(engine.issueTemplate({ q: 1, R_r: R(0x20), R_b: R(0xc2) }), /already has open requests/);
  await engine.issueTemplate({ q: 1, R_r: R(0x30), R_b: R(0xc2) });
});

test("while the node is not fresh nothing is read or delivered, and known refunds still go out", async () => {
  const { engine, chain } = setup();
  let health: string | null = null;
  (engine as unknown as { o: { health: () => Promise<string | null> } }).o.health = async () => health;
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const first = commitmentFor(engine, t.template_id, script(0xe1));
  const second = commitmentFor(engine, t.template_id, script(0xe2));
  chain.mine([first, second]);
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(second.txid)?.state, "refund-now");
  const third = await engine.issueTemplate({ q: 1, R_r: R(0xc3), R_b: R(0xc4) });
  const c3 = commitmentFor(engine, third.template_id, script(0xe3));
  chain.mine([c3]);
  chain.mineEmpty(1);
  health = "the node is still in its initial block download";
  chain.sent = [];
  chain.mempool = [];
  await engine.tick();
  assert.equal(engine.commitment(c3.txid), null, "the new block was not read");
  assert.ok(chain.sent.some((h) => refundKindOf(second.built, parseTx(h)) === "P_now"), "the known refund was sent again");
  health = null;
  await engine.tick();
  assert.equal(engine.commitment(c3.txid)?.state, "assigned");
});

const settle = async (until: () => boolean): Promise<void> => {
  for (let i = 0; i < 1_000 && !until(); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(until(), "the expected state was not reached");
};

test("runLimited starts items in order and never runs more than the limit at once", async () => {
  const started: number[] = [];
  let running = 0;
  let most = 0;
  const gates = new Map<number, () => void>();
  const done = runLimited([0, 1, 2, 3, 4], 2, async (n) => {
    started.push(n);
    running += 1;
    most = Math.max(most, running);
    await new Promise<void>((resolve) => gates.set(n, resolve));
    running -= 1;
  });
  await settle(() => gates.size === 2);
  assert.deepEqual(started, [0, 1]);
  gates.get(1)?.();
  await settle(() => gates.size === 3);
  assert.deepEqual(started, [0, 1, 2], "the next item starts when a lane frees");
  for (const n of [0, 2, 3, 4]) {
    await settle(() => gates.has(n));
    gates.get(n)?.();
  }
  await done;
  assert.equal(most, 2);
});

test("commitments are signed in parallel across the pool, every assignment journaled before any signature", async () => {
  const { engine, chain, dir } = setup({ items: 20 });
  const pending: { messages: number; release: () => void }[] = [];
  let inFlight = 0;
  let most = 0;
  const o = (engine as unknown as { o: { signer: Signer; parallel: number } }).o;
  o.parallel = 2;
  o.signer = {
    sign: async (messages) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise<void>((resolve) => pending.push({ messages: messages.length, release: resolve }));
      inFlight -= 1;
      return messages.map(() => bytes(3680, 7));
    },
    close: async () => undefined,
  };
  const commitments = [];
  for (const [i, q] of [1, 2, 1, 3].entries()) {
    const t = await engine.issueTemplate({ q, R_r: R(0xd0 + i), R_b: R(0xc2) });
    commitments.push(commitmentFor(engine, t.template_id, script(0xe0 + i)));
  }
  chain.mine(commitments);
  chain.mineEmpty(1);
  const tick = engine.tick();
  await settle(() => pending.length === 2);
  // Journal-before-sign: all four assignments are durable, in block order, and nothing is signed yet.
  assert.deepEqual(journalKinds(dir, "assign").map((r) => r.txid), commitments.map((c) => c.txid));
  assert.equal(journalKinds(dir, "signed").length, 0);
  assert.deepEqual(pending.map((p) => p.messages), [3, 4], "the first two commitments sign at once (q + 2 each)");
  // The second finishes first: it is journaled and sent first, and the third starts in its lane.
  pending[1].release();
  await settle(() => pending.length === 3);
  assert.deepEqual(journalKinds(dir, "signed").map((r) => r.txid), [commitments[1].txid]);
  assert.equal(pending[2].messages, 3);
  pending[0].release();
  await settle(() => pending.length === 4);
  pending[2].release();
  pending[3].release();
  await tick;
  assert.equal(most, 2, "never more than `parallel` commitments signing");
  assert.deepEqual(
    new Set(journalKinds(dir, "signed").map((r) => r.txid)),
    new Set(commitments.map((c) => c.txid)),
  );
  assert.equal(chain.mempool.length, 4);
  for (const c of commitments) assert.equal(engine.commitment(c.txid)?.state, "assigned");
});

test("a halt during parallel signing stops the signatures not yet started", async () => {
  const { engine, chain, dir } = setup({ items: 20 });
  const pending: (() => void)[] = [];
  const o = (engine as unknown as { o: { signer: Signer; parallel: number } }).o;
  o.parallel = 2;
  o.signer = {
    sign: async (messages) => {
      await new Promise<void>((resolve) => pending.push(resolve));
      return messages.map(() => bytes(3680, 7));
    },
    close: async () => undefined,
  };
  const commitments = [];
  for (let i = 0; i < 3; i += 1) {
    const t = await engine.issueTemplate({ q: 1, R_r: R(0xd0 + i), R_b: R(0xc2) });
    commitments.push(commitmentFor(engine, t.template_id, script(0xe0 + i)));
  }
  chain.mine(commitments);
  chain.mineEmpty(1);
  const tick = engine.tick();
  await settle(() => pending.length === 2);
  (engine as unknown as { halt: (reason: string) => void }).halt("test halt");
  pending[0]();
  pending[1]();
  await tick;
  assert.equal(pending.length, 2, "the third commitment is not signed after the halt");
  assert.equal(chain.mempool.length, 0, "nothing is sent while halted");
  assert.equal(journalKinds(dir, "assign").length, 3);
});

test("admission control refuses a template the signing queue could not deliver before the deadline", async () => {
  let clock = 0;
  const { engine, chain } = setup({ items: 60 });
  const o = (engine as unknown as {
    o: { now: () => number; admission: { signaturesPerSecond: number; margin: number; blockSeconds: number }; signer: Signer };
  }).o;
  o.now = () => clock;
  o.admission = { signaturesPerSecond: 0.01, margin: 2, blockSeconds: 60 };
  const window = (TERMS.N - TERMS.M - TERMS.d - 1 - 2 * TERMS.B) * 60;
  // Each open q = 1 template is 3 signatures, 600 s at 0.01 per second with margin 2.
  const fits = Math.floor(window / 600);
  for (let i = 0; i < fits; i += 1) await engine.issueTemplate({ q: 1, R_r: R(0x10 + i), R_b: R(0xc2) });
  await assert.rejects(
    engine.issueTemplate({ q: 1, R_r: R(0x70), R_b: R(0xc2) }),
    (error: Error) => error instanceof SaleRefusal && error.code === "signing-busy",
  );
  assert.equal(engine.projectedQueue(100, 1)?.signatures, 3 * (fits + 1));
  // Templates that can no longer get a commitment (after h_issue + E) leave the queue.
  chain.mineEmpty(TERMS.E + 1);
  await engine.tick();
  await engine.issueTemplate({ q: 1, R_r: R(0x70), R_b: R(0xc2) });
  // Once it has signed 20 signatures or more, the engine uses the rate it measured (here 1 per second).
  o.signer = {
    sign: async (messages) => {
      clock += 1000 * messages.length;
      return messages.map(() => bytes(3680, 7));
    },
    close: async () => undefined,
  };
  const paid = [];
  for (let i = 0; i < 8; i += 1) {
    const t = await engine.issueTemplate({ q: 1, R_r: R(0x80 + i), R_b: R(0xc2) });
    paid.push(commitmentFor(engine, t.template_id, script(0x90 + i)));
  }
  chain.mine(paid);
  chain.mineEmpty(1);
  await engine.tick();
  assert.ok(Math.abs((engine.signingRate() ?? 0) - 1) < 1e-9, `measured ${engine.signingRate()}`);
});

test("without admission settings there is no admission check", async () => {
  const { engine } = setup({ items: 30 });
  assert.equal(engine.projectedQueue(100, 1), null);
  assert.equal(engine.signingRate(), null);
});

test("N = 1440, B = 30: the admission window is N − M − d − 1 − 2B = 1365 blocks, and delivery runs to h_c + 1427", async () => {
  const { engine, chain } = setup({ items: 20, N: 1440, terms: { B: 30 } });
  const o = (engine as unknown as { o: { admission: { signaturesPerSecond: number; margin: number; blockSeconds: number } } }).o;
  // One q = 1 template is 3 signatures, × margin 2: it fits when that takes 1,364.5 blocks, not 1,365.5.
  o.admission = { signaturesPerSecond: 6 / (1364.5 * 60), margin: 2, blockSeconds: 60 };
  assert.equal(engine.projectedQueue(100, 1)?.fits, true);
  o.admission.signaturesPerSecond = 6 / (1365.5 * 60);
  assert.equal(engine.projectedQueue(100, 1)?.fits, false);
  o.admission.signaturesPerSecond = 1_000;
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  const h_c = chain.blocks.length - 1;
  chain.mineEmpty(1);
  await engine.tick();
  assert.equal(engine.commitment(c.txid)?.state, "assigned", "assigned at depth d");
  const canDeliver = (engine as unknown as { canDeliver: (c: { h_c: number }, tip: number) => boolean }).canDeliver.bind(engine);
  assert.equal(canDeliver({ h_c }, h_c + 1426), true);
  assert.equal(canDeliver({ h_c }, h_c + 1427), false, "the last delivery tip is h_c + N − M − 2");
});

test("restart mid-pass: a signed delivery is not signed again, its stored hex is sent again, and the rest is signed once", async () => {
  const { engine, chain, dir, open } = setup({ items: 20 });
  const o = (engine as unknown as { o: { signer: Signer; parallel: number } }).o;
  o.parallel = 2;
  // The first commitment signs; the second hangs as if the process died during its signature.
  let calls = 0;
  o.signer = {
    sign: async (messages) => {
      calls += 1;
      if (calls === 2) await new Promise<void>(() => undefined);
      return messages.map(() => bytes(3680, 7));
    },
    close: async () => undefined,
  };
  const commitments: ReturnType<typeof commitmentFor>[] = [];
  for (let i = 0; i < 2; i += 1) {
    const t = await engine.issueTemplate({ q: 1, R_r: R(0xd0 + i), R_b: R(0xc2) });
    commitments.push(commitmentFor(engine, t.template_id, script(0xe0 + i)));
  }
  chain.mine(commitments);
  chain.mineEmpty(1);
  void engine.tick();
  await settle(() => journalKinds(dir, "signed").length === 1 && chain.mempool.length === 1);
  const firstHex = chain.mempool[0];
  // The crash: the mempool lost the first delivery (a node restart), and a new process opens the same store.
  chain.mempool.length = 0;
  chain.sent.length = 0;
  const restarted = open();
  const signed: number[] = [];
  (restarted as unknown as { o: { signer: Signer } }).o.signer = {
    sign: async (messages) => {
      signed.push(messages.length);
      return messages.map(() => bytes(3680, 7));
    },
    close: async () => undefined,
  };
  await restarted.tick();
  assert.deepEqual(signed, [3], "only the unsigned commitment is signed (q + 2 = 3), once");
  assert.ok(chain.sent.includes(firstHex), "the first delivery's stored hex is sent again, unchanged");
  assert.equal(journalKinds(dir, "assign").length, 2, "no second assignment");
  assert.equal(journalKinds(dir, "signed").filter((r) => r.txid === commitments[0].txid).length, 1, "no second signature journaled");
  assert.equal(chain.mempool.length, 2);
});

test("status: queue position, a conservative ETA, the deadlines, and items only once delivered", async () => {
  const { engine, chain } = setup({ items: 20 });
  const o = (engine as unknown as { o: { signer: Signer; parallel: number; admission: unknown } }).o;
  o.parallel = 1;
  o.admission = { signaturesPerSecond: 1, margin: 2, blockSeconds: 60 };
  const release: (() => void)[] = [];
  o.signer = {
    sign: async (messages) => {
      await new Promise<void>((resolve) => release.push(resolve));
      return messages.map(() => bytes(3680, 7));
    },
    close: async () => undefined,
  };
  const commitments = [];
  for (let i = 0; i < 3; i += 1) {
    const t = await engine.issueTemplate({ q: 1, R_r: R(0xd0 + i), R_b: R(0xc2) });
    commitments.push(commitmentFor(engine, t.template_id, script(0xe0 + i)));
  }
  chain.mine(commitments);
  chain.mineEmpty(1);
  const tick = engine.tick();
  await settle(() => release.length === 1);
  const h_c = 101;
  const second = engine.commitment(commitments[1].txid);
  assert.ok(second);
  assert.equal(second.h_c, h_c);
  assert.deepEqual(second.queue, { position: 2, ahead: 1, etaSeconds: 12 }, "6 signatures at 1/s, × margin 2");
  assert.equal(second.deliveryDeadline, h_c + 144 - 12 - 2);
  assert.equal(second.refundLaterFrom, h_c + 144);
  assert.deepEqual(second.items, [], "assigned items stay private until delivered");
  assert.equal(second.sent, false);
  assert.equal(second.txid, commitments[1].txid);
  const byTemplate = engine.commitment(toHex(commitments[1].built.template.template_id));
  assert.equal(byTemplate?.txid, commitments[1].txid, "found by its template id too");
  assert.equal(engine.commitment("00".repeat(32)), null);
  const status = engine.operatorStatus();
  assert.equal(status.tip, 102);
  assert.deepEqual(status.queue, { commitments: 3, signatures: 9, etaSeconds: 18 });
  assert.equal(status.oldest?.txid, commitments[0].txid);
  assert.equal(status.oldest?.blocksToDeadline, h_c + 144 - 12 - 2 - 102);
  assert.equal(status.pendingRefunds, 0);
  for (let i = 0; i < 3; i += 1) {
    if (i > 0) await settle(() => release.length === i + 1);
    release[i]();
  }
  await tick;
  assert.equal(engine.commitment(commitments[0].txid)?.queue, null, "signed: out of the queue");
  assert.equal(engine.commitment(commitments[0].txid)?.sent, true);
  chain.mine([], true);
  chain.mineEmpty(1);
  await engine.tick();
  const delivered = engine.commitment(commitments[0].txid);
  assert.equal(delivered?.state, "delivered");
  assert.equal(delivered?.items.length, 1);
  assert.ok(delivered?.items.every((n) => n >= 1000 && n < 1020));
  assert.equal(engine.operatorStatus().queue.commitments, 0);
});

test("status: the last error a pass logged is kept for the operator", async () => {
  const { engine, chain } = setup();
  const o = (engine as unknown as { o: { signer: Signer; now: () => number } }).o;
  o.now = () => 1_700_000_000_000;
  o.signer = { sign: async () => { throw new Error("worker lost"); }, close: async () => undefined };
  assert.equal(engine.operatorStatus().lastError, null);
  const t = await engine.issueTemplate({ q: 1, R_r: R(0xd0), R_b: R(0xc2) });
  const c = commitmentFor(engine, t.template_id);
  chain.mine([c]);
  chain.mineEmpty(1);
  await engine.tick();
  const error = engine.operatorStatus().lastError;
  assert.equal(error?.at, 1_700_000_000_000);
  assert.match(error?.text ?? "", new RegExp(`${c.txid}: worker lost`));
});

// ---------------------------------------------------------------------------------------------------------------
// The unsold sweep (sweep.ts, cli.ts sweep-check, scripts/sale-setup.ts sweep)

const sweepKey = (fill: number) => pqcKeygen(new Uint8Array(128).fill(fill));

/** A sale driven to its end on the in-memory chain: one item delivered, two freed by a dead delivery, one unsold. */
async function endedSale() {
  await pqcInit();
  const cold = sweepKey(0x31);
  const funding = sweepKey(0x32);
  const { engine, chain, dir, open, items } = setup({ items: 4, terms: { K_cold: cold.publicKey } });
  const files = { feed: join(dir, "feed.json"), journal: join(dir, "journal.jsonl") };
  const t1 = await engine.issueTemplate({ q: 1, R_r: R(0xc1), R_b: R(0xc2) });
  const t2 = await engine.issueTemplate({ q: 2, R_r: R(0xc3), R_b: R(0xc4) });
  const c1 = commitmentFor(engine, t1.template_id);
  const c2 = commitmentFor(engine, t2.template_id);
  chain.mine([c1, c2]);
  chain.mineEmpty(1);
  await engine.tick();
  const d1 = chain.mempool.find((hex) => parseTx(hex).inputs[0].txid === c1.txid) as string;
  chain.mempool = [];
  chain.mine([{ hex: d1 }, { hex: hexTx(refundTx(c2.built, c2.txid, "P_later")) }]);
  chain.mineEmpty(1);
  await engine.tick();
  stopSale(files, await chain.tip());
  const stopped = open(true);
  chain.mineEmpty(TERMS.E + 1);
  await stopped.tick();
  const feed = FeedStore.open(files.feed);
  const terms = termsOf(feed.state.terms as NonNullable<typeof feed.state.terms>);
  const S_item = toHex(itemScriptOf(terms.K_hot, terms.K_cold).script);
  const unsoldScript = p2mr(bytes(32, 0x5a));
  const unsoldAddress = encodeP2mrAddressOf(bytes(32, 0x5a), "regtest");
  assert.equal(toHex(unsoldScript), toHex(addressScriptOf(unsoldAddress)));
  const fundingOutpoint = `${"f1".repeat(32)}:0`;
  const fundingScript = toHex(keyScript(funding.publicKey));
  const recordFieldHex = toHex(recordFieldOf({ kind: "unsold-address", root: "cc".repeat(32), address: unsoldAddress, network: "regtest" }));
  const indexerHeight = { value: 0 };
  const inscribedOutpoints = new Set<string>(items.map((i) => `${i.txid}:${i.vout}`));
  const reads: SweepReads = {
    tip: () => chain.tip(),
    blockHash: (height) => chain.blockHash(height),
    txout: async (txid, vout) => {
      if (await chain.spentOnChain(txid, vout)) return null;
      const key = `${txid}:${vout}`;
      if (key === fundingOutpoint) return { value: "1.00000000", confirmations: 10, scriptPubKey: { hex: fundingScript } };
      if (inscribedOutpoints.has(key)) return { value: "0.00002855", confirmations: 60, scriptPubKey: { hex: S_item } };
      return { value: "0.00010000", confirmations: 10, scriptPubKey: { hex: "5220".padEnd(68, "0") } };
    },
    indexerOutput: async (outpoint) => ({ known: true, total: inscribedOutpoints.has(outpoint) ? 1 : 0, inscriptions: inscribedOutpoints.has(outpoint) ? [{ location: { state: "located", offset: "0" } }] : [], tip: { height: await chain.tip(), hash: await chain.blockHash(await chain.tip()) } }),
    indexerInscription: async () => ({
      row: { createdHeight: indexerHeight.value || 105, flags: [], fields: [{ tag: 5, value: recordFieldHex }] },
      tip: { height: await chain.tip(), hash: await chain.blockHash(await chain.tip()) },
    }),
  };
  const collect = async (over: { reads?: Partial<SweepReads>; unsoldAddress?: string; funding?: FundingRef[] } = {}) => {
    const { evidence, problems } = journalEvidence(readJournalStrict(files.journal), FeedStore.open(files.feed), items);
    assert.deepEqual(problems, []);
    return collectSweepBundle({
      evidence: evidence as NonNullable<typeof evidence>,
      feed: FeedStore.open(files.feed),
      feedSha256: fileSha256(files.feed),
      journal: journalMarker(files.journal),
      network: "regtest",
      unsoldAddress: over.unsoldAddress ?? unsoldAddress,
      unsoldInscription: `${"ab".repeat(32)}i0`,
      funding: over.funding ?? [{ outpoint: fundingOutpoint, value: "100000000" }],
      reads: { ...reads, ...over.reads },
      outputFacts,
    });
  };
  return { chain, files, items, terms, cold, funding, unsoldAddress, unsoldScript, fundingScript, collect, c1, c2, indexerHeight };
}

test("sweep-check: the inscribed-bit facts need an indexer on the node's chain at its tip; anything else is refused", async () => {
  const sale = await endedSale();
  const tip = await sale.chain.tip();
  const hash = await sale.chain.blockHash(tip);
  const answer = { known: true, total: 0, inscriptions: [] };
  const cases: [string, { height: number; hash: string } | null, RegExp][] = [
    ["no x-indexed-tip", null, /did not say which tip/],
    ["one block behind", { height: tip - 1, hash: await sale.chain.blockHash(tip - 1) }, /behind the node's tip/],
    ["another chain", { height: tip, hash: "ee".repeat(32) }, /not on the node's chain/],
    ["ahead of the node", { height: tip + 5, hash }, /no block at the indexer's tip|not on the node's chain/],
  ];
  for (const [what, at, refusal] of cases)
    await assert.rejects(sale.collect({ reads: { indexerOutput: async () => ({ ...answer, tip: at }) } }), refusal, what);
  // At the node's tip, on its chain: accepted.
  assert.equal(await indexerTipProblem({ height: tip, hash }, tip, (h) => sale.chain.blockHash(h)), null);
  await sale.collect();
});

test("sweep-check: the unsold-address record needs an indexer on the node's chain at its tip; anything else is refused", async () => {
  const sale = await endedSale();
  const tip = await sale.chain.tip();
  const record = { createdHeight: 105, flags: [], fields: [] as { tag: number; value: string }[] };
  const good = await sale.collect();
  const inscription = (at: { height: number; hash: string } | null) => async () => ({ row: { ...record, fields: good.unsoldAddress.record?.fields ?? [] }, tip: at });
  const cases: [string, { height: number; hash: string } | null, RegExp][] = [
    ["no x-indexed-tip", null, /pins-unsold-address\/1 record: the indexer did not say which tip/],
    ["one block behind", { height: tip - 1, hash: await sale.chain.blockHash(tip - 1) }, /pins-unsold-address\/1 record: the indexer is at block \d+, behind the node's tip/],
    ["another chain", { height: tip, hash: "ee".repeat(32) }, /pins-unsold-address\/1 record: the indexer is not on the node's chain/],
    ["ahead of the node", { height: tip + 5, hash: await sale.chain.blockHash(tip) }, /pins-unsold-address\/1 record: the node has no block at the indexer's tip/],
  ];
  for (const [what, at, refusal] of cases)
    await assert.rejects(sale.collect({ reads: { indexerInscription: inscription(at) } }), refusal, what);
  // At the node's tip, on its chain: accepted, and the bundle passes the offline check.
  const bundle = await sale.collect({ reads: { indexerInscription: inscription({ height: tip, hash: await sale.chain.blockHash(tip) }) } });
  assert.deepEqual(bundleProblems(bundle), []);
  // The offline step checks the same rule on the stored reads: a lagging indexer on the same chain is refused there too.
  const copy = () => JSON.parse(JSON.stringify(bundle)) as typeof bundle;
  let b = copy();
  b.unsoldAddress.indexerTip = { height: tip - 1, hash: await sale.chain.blockHash(tip - 1) };
  b.unsoldAddress.chainHashAtIndexerTip = await sale.chain.blockHash(tip - 1);
  assert.match(bundleProblems(b).join(" | "), /pins-unsold-address\/1 record: the indexer is at block \d+, behind the node's tip/);
  b = copy();
  b.unsoldAddress.indexerTip = null;
  assert.match(bundleProblems(b).join(" | "), /did not say which tip/);
  b = copy();
  b.unsoldAddress.indexerTip = { height: tip + 5, hash: "ee".repeat(32) };
  b.unsoldAddress.chainHashAtIndexerTip = null;
  assert.match(bundleProblems(b).join(" | "), /no block at the indexer's tip/);
  b = copy();
  b.unsoldAddress.chainHashAtIndexerTip = "ee".repeat(32);
  assert.match(bundleProblems(b).join(" | "), /not on the node's chain/);
});

test("sweep-check: the node's tip is read again before each indexer comparison", async () => {
  const sale = await endedSale();
  const tip = await sale.chain.tip();
  const outputs = Object.keys((await sale.collect()).facts).length;
  assert.ok(outputs >= 2, "several outputs, so a later comparison can see a newer node tip");
  // The indexer stays at `tip`. The node is read once at the start, once per output, then once for the record.
  // `advanceAfter` node reads, the node has moved on by one block.
  const nodeAfter = (advanceAfter: number) => {
    let nodeReads = 0;
    return async () => tip + (nodeReads++ >= advanceAfter ? 1 : 0);
  };
  await assert.rejects(sale.collect({ reads: { tip: nodeAfter(2) } }), /^Error: [0-9a-f]{64}:\d+: the indexer is at block \d+, behind the node's tip/, "a later output");
  await assert.rejects(sale.collect({ reads: { tip: nodeAfter(outputs + 1) } }), /pins-unsold-address\/1 record: the indexer is at block \d+, behind the node's tip/, "the record");
  // A node that stays at `tip` throughout: accepted.
  assert.deepEqual(bundleProblems(await sale.collect({ reads: { tip: nodeAfter(1_000) } })), []);
});

test("sweep: after the sale, the unsold and freed items go to the inscribed unsold address; the sold item is excluded; deterministic; signed and verified", async () => {
  const sale = await endedSale();
  const bundle = await sale.collect();
  assert.deepEqual(bundleProblems(bundle), []);
  assert.deepEqual(bundle.delivered.map((d) => [d.number, d.unspent]), [[1000, false]], "the sold item is spent by its delivery");
  assert.deepEqual(bundle.unsold.map((u) => [u.number, u.status]), [[1001, "freed"], [1002, "freed"], [1003, "unsold"]]);
  const plan = planSweep({ bundle, terms: sale.terms, fundingKey: sale.funding.publicKey, unsoldAddress: sale.unsoldAddress, feePerKb: 4_000n });
  const again = planSweep({ bundle: JSON.parse(JSON.stringify(bundle)), terms: sale.terms, fundingKey: sale.funding.publicKey, unsoldAddress: sale.unsoldAddress, feePerKb: 4_000n });
  assert.deepEqual(again.ledger, plan.ledger, "the same bundle gives the same ledger");
  assert.equal(hexTx(again.transactions[0].tx), hexTx(plan.transactions[0].tx));
  assert.equal(plan.transactions.length, 1);
  assert.deepEqual(plan.ledger.map((l) => [l.item, l.vout]), [[1001, 0], [1002, 1], [1003, 2]]);
  assert.ok(!plan.ledger.some((l) => l.item === 1000), "a sold item is never swept");
  const tx = plan.transactions[0].tx;
  // Item i at input i to output i (v_U, the unsold script); the funding coin last; the change back to the funding wallet.
  assert.deepEqual(tx.inputs.slice(0, 3).map((i) => `${i.txid}:${i.vout}`), bundle.unsold.map((u) => u.outpoint));
  assert.equal(`${tx.inputs[3].txid}:${tx.inputs[3].vout}`, bundle.funding[0].outpoint);
  for (let i = 0; i < 3; i += 1) assert.deepEqual([tx.outputs[i].value, toHex(tx.outputs[i].script)], [2_855n, toHex(sale.unsoldScript)]);
  assert.equal(toHex(tx.outputs[3].script), sale.fundingScript);
  assert.equal(tx.outputs[3].value, 100_000_000n - plan.fee, "the fee comes from the funding coin only");
  const coldPool = await signerPool(sale.cold.secretKey, 2);
  const fundingPool = await signerPool(sale.funding.secretKey, 1);
  try {
    const [signed] = await signSweep(plan, sale.terms, coldPool, fundingPool, sale.funding.publicKey, (key, m, sig) => pqcVerify(key, m, sig));
    const parsed = parseTx(signed);
    assert.equal(txidOf(parsed), plan.ledger[0].txid, "the ledger's txid is the signed transaction's");
    const item = itemScriptOf(sale.terms.K_hot, sale.terms.K_cold);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(parsed.inputs[i].witness[0].length, 3_680, "SIGHASH_DEFAULT: no type byte");
      assert.equal(toHex(parsed.inputs[i].witness[1]), toHex(item.L_sweep));
    }
  } finally {
    await coldPool.close();
    await fundingPool.close();
  }
});

test("sweep: refused on any doubt, from the journal, the chain, the record, the funding coin or the address", async () => {
  const sale = await endedSale();
  const good = await sale.collect();
  const refused = (b: typeof good, pattern: RegExp) => assert.ok(bundleProblems(b).some((p) => pattern.test(p)), `${pattern}: ${bundleProblems(b).join(" | ")}`);
  const copy = () => JSON.parse(JSON.stringify(good)) as typeof good;
  let b = copy();
  b.commitments[1].paymentSpent = false;
  b.commitments[1].feeSpent = null;
  refused(b, /neither C_p nor C_f/);
  b = copy();
  b.delivered[0].unspent = true;
  refused(b, /delivered by the journal but unspent/);
  b = copy();
  b.chainHashAtScanned = "00".repeat(32);
  refused(b, /reorganization/);
  b = copy();
  b.commitments[0].height = b.tip - 2;
  refused(b, /fewer than 6 confirmations/);
  b = copy();
  b.unsoldAddress.record = null;
  refused(b, /not indexed/);
  b = copy();
  (b.unsoldAddress as { record: { createdHeight: number } }).record.createdHeight = b.tip;
  refused(b, /record .* fewer than 6 confirmations/);
  b = copy();
  b.unsoldAddress.configured = encodeP2mrAddressOf(bytes(32, 0x5b), "regtest");
  refused(b, /names .* not the configured/);
  b = copy();
  b.collectionRoot = "dd".repeat(32);
  refused(b, /not the collection's/);
  b = copy();
  (b.unsoldAddress as { record: { flags: string[] } }).record.flags = ["reinscription"];
  refused(b, /not a pins-unsold-address\/1 record/);
  b = copy();
  b.facts[b.unsold[0].outpoint].offsets = ["0", "5"];
  refused(b, /exactly one inscribed bit/);
  // The offline step: another address than the inscribed one, or an inscribed funding coin.
  assert.throws(() => planSweep({ bundle: good, terms: sale.terms, fundingKey: sale.funding.publicKey, unsoldAddress: encodeP2mrAddressOf(bytes(32, 0x5b), "regtest"), feePerKb: 4_000n }), /--unsold-address is not the configured/);
  b = copy();
  b.facts[b.funding[0].outpoint].offsets = ["7"];
  assert.throws(() => planSweep({ bundle: b, terms: sale.terms, fundingKey: sale.funding.publicKey, unsoldAddress: sale.unsoldAddress, feePerKb: 4_000n }), /funding input carries an inscribed bit/);
  // The journal: no stop, an open halt, a torn line.
  const records = readJournalStrict(sale.files.journal);
  const feed = FeedStore.open(sale.files.feed);
  assert.match(journalEvidence(records.filter((r) => r.kind !== "stopped"), feed, sale.items).problems.join(" "), /no 'stopped' record/);
  assert.match(journalEvidence([...records, { kind: "halt", reason: "x" }], feed, sale.items).problems.join(" "), /halted/);
  assert.match(journalEvidence(records.filter((r) => r.kind !== "outcome" || r.txid !== sale.c1.txid), feed, sale.items).problems.join(" "), /not decided|no outcome/);
  writeFileSync(sale.files.journal, `${readFileSync(sale.files.journal, "utf8")}{"kind":"blo`);
  assert.throws(() => readJournalStrict(sale.files.journal), /torn/);
});

test("sweep: the bit preflight alone refuses a bit landing in the change or the fee", () => {
  const tx: Tx = { version: 2, locktime: 0, inputs: [], outputs: [{ value: 2_855n, script: script(1) }, { value: 1_000n, script: script(2) }] };
  assert.deepEqual(sweepBitPreflight(tx, 1, [2_855n, 2_000n], []), []);
  assert.match(sweepBitPreflight(tx, 1, [2_855n, 2_000n], ["0"]).join(), /funding coin carries an inscribed bit/);
  assert.match(sweepBitPreflight(tx, 1, [2_855n, 2_000n], null).join(), /unknown/);
  // Two items but one item output: the second item's bit falls into the last output, the change.
  const intoChange: Tx = { ...tx, outputs: [{ value: 2_855n, script: script(1) }, { value: 3_000n, script: script(2) }] };
  assert.match(sweepBitPreflight(intoChange, 2, [2_855n, 2_855n, 2_000n], []).join(), /item input 1 would land in the change/);
  const merged: Tx = { ...tx, outputs: [{ value: 5_710n, script: script(1) }, { value: 1_000n, script: script(3) }, { value: 1_000n, script: script(2) }] };
  assert.match(sweepBitPreflight(merged, 2, [2_855n, 2_855n, 2_000n], []).join(), /output 0 offset 2855, not output 1 offset 0/);
  // Outputs that end before the second item's bit: it would be paid as fee.
  const intoFee: Tx = { ...tx, outputs: [{ value: 2_855n, script: script(1) }, { value: 0n, script: script(2) }] };
  assert.match(sweepBitPreflight(intoFee, 2, [2_855n, 2_855n, 2_000n], []).join(), /item input 1 would land in the fee/);
});

test("sweep: nothing unsold after a sell-out passes the checks and plans no transaction", async () => {
  const sale = await endedSale();
  const b = await sale.collect();
  b.delivered.push(...b.unsold.map((u) => ({ number: u.number, outpoint: u.outpoint, unspent: false })));
  b.unsold = [];
  assert.deepEqual(bundleProblems(b), []);
  const plan = planSweep({ bundle: b, terms: sale.terms, fundingKey: sale.funding.publicKey, unsoldAddress: sale.unsoldAddress, feePerKb: 4_000n });
  assert.deepEqual([plan.transactions.length, plan.ledger.length], [0, 0]);
});

test("sweep CLI: --dry-run prints the ledger and writes nothing; the real run writes it 0600 and records it; tampering, binding, duplicate funding and replay are refused; nothing unsold writes nothing", async () => {
  const sale = await endedSale();
  const bundle = await sale.collect();
  const dir = mkdtempSync(join(tmpdir(), "sweep-cli-"));
  const keyFile = (name: string, secret: Uint8Array): string => {
    const path = join(dir, name);
    writeFileSync(path, toHex(secret), { mode: 0o600 });
    return path;
  };
  const save = (name: string, b: SweepBundle): { path: string; sha: string } => {
    const path = join(dir, name);
    const text = bundleText(b);
    writeFileSync(path, text);
    return { path, sha: sha256Hex(text) };
  };
  const good = save("bundle.json", bundle);
  const out = join(dir, "sweep.json");
  const ledger = join(dir, "sweep-ledger.json");
  const coldFile = keyFile("cold.key", sale.cold.secretKey);
  const fundingFile = keyFile("funding.key", sale.funding.secretKey);
  const run = (extra: string[], b = good, feed = sale.files.feed) => spawnSync(process.execPath, [
    "--experimental-strip-types", join(import.meta.dirname, "../setup/setup.ts"), "sweep",
    "--feed", feed, "--bundle", b.path, "--bundle-sha256", b.sha, "--ledger", ledger, "--cold-key-file", coldFile,
    "--funding-key-file", fundingFile, "--unsold-address", sale.unsoldAddress,
    "--fee-per-kb", "4000", "--out", out, "--workers", "1", ...extra,
  ], { encoding: "utf8" });
  // a missing ledger is refused unless --ledger-init starts one; --ledger-init is refused if it exists.
  const missing = run(["--dry-run"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no sweep ledger at .*--ledger-init/);
  const dry = run(["--dry-run", "--ledger-init"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /sweep: 1 transactions, 3 items/);
  assert.match(dry.stdout, /item 1001 .* -> [0-9a-f]{64}:0/);
  assert.match(dry.stdout, /dry run: preflight passed; nothing signed or written/);
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(ledger), false, "a dry run records nothing, not even a new ledger");
  assert.doesNotMatch(dry.stdout + dry.stderr, new RegExp(toHex(sale.cold.secretKey).slice(0, 32)), "no secret printed");
  // tampering: one byte changed, or the digest of another bundle.
  const tampered = save("tampered.json", { ...bundle, tip: bundle.tip + 1 });
  const t1 = run(["--dry-run", "--ledger-init"], { path: tampered.path, sha: good.sha });
  assert.notEqual(t1.status, 0);
  assert.match(t1.stderr, /sha256 is not --bundle-sha256/);
  // binding: a bundle for another network or root is refused even with its own (matching) digest.
  for (const [name, b, why] of [
    ["net.json", { ...bundle, network: "testnet4" as const }, /the bundle is for testnet4, the feed for regtest/],
    ["root.json", { ...bundle, collectionRoot: "ee".repeat(32) }, /collection root is not the feed's/],
  ] as const) {
    const r = run(["--dry-run", "--ledger-init"], save(name, b as SweepBundle));
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, why);
  }
  // duplicate funding: refused before anything is planned.
  const dupe = run(["--dry-run", "--ledger-init"], save("dupe.json", { ...bundle, funding: [bundle.funding[0], bundle.funding[0]] }));
  assert.notEqual(dupe.status, 0);
  assert.match(dupe.stderr, /funding coin .* is listed twice/);
  // The real run signs and records the sweep in the ledger.
  const real = run(["--ledger-init"]);
  assert.equal(real.status, 0, real.stderr);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(statSync(ledger).mode & 0o777, 0o600, "the ledger is 0600");
  const initExists = run(["--ledger-init"]);
  assert.notEqual(initExists.status, 0);
  assert.match(initExists.stderr, /already exists: --ledger-init/);
  const written = JSON.parse(readFileSync(out, "utf8")) as { transactions: string[]; ledger: { item: number; txid: string; vout: number }[] };
  assert.deepEqual(written.ledger.map((l) => l.item), [1001, 1002, 1003]);
  assert.equal(txidOf(parseTx(written.transactions[0])), written.ledger[0].txid);
  const recorded = JSON.parse(readFileSync(ledger, "utf8")) as SweepLedger;
  assert.deepEqual(recorded.sweeps.map((s) => [s.bundleSha256, s.items.map((i) => i.item)]), [[good.sha, [1001, 1002, 1003]]]);
  // Re-sign rule: a recorded bundle is regenerated only as the exact recorded plan, whether or not --out exists.
  const ledgerBefore = readFileSync(ledger, "utf8");
  const outBefore = readFileSync(out, "utf8");
  const present = run([]);
  assert.equal(present.status, 0, present.stderr);
  assert.match(present.stdout, /already recorded in the ledger and is being regenerated; broadcasting it again is a no-op if it already confirmed/);
  assert.equal(readFileSync(out, "utf8"), outBefore, "the existing output is identical");
  rmSync(out);
  const deleted = run([]);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.match(deleted.stdout, /is being regenerated/);
  assert.equal(readFileSync(out, "utf8"), outBefore, "the same signed transactions and txids come out");
  assert.equal(readFileSync(ledger, "utf8"), ledgerBefore, "the ledger is not changed by a re-sign");
  // Nothing new gets past the check: an output that is not this sweep, or a recorded plan that differs.
  writeFileSync(out, "{}\n");
  const foreign = run([]);
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /exists and is not this recorded sweep/);
  assert.equal(readFileSync(out, "utf8"), "{}\n");
  rmSync(out);
  const changed = JSON.parse(ledgerBefore) as SweepLedger;
  changed.sweeps[0].items[1].txid = "ab".repeat(32);
  writeFileSync(ledger, `${JSON.stringify(changed, null, 1)}\n`);
  const differs = run([]);
  assert.notEqual(differs.status, 0);
  assert.match(differs.stderr, /differs from the one planned now/);
  assert.equal(existsSync(out), false, "nothing written");
  const changedInput = JSON.parse(ledgerBefore) as SweepLedger;
  changedInput.sweeps[0].items[0].from = `${"cd".repeat(32)}:0`;
  writeFileSync(ledger, `${JSON.stringify(changedInput, null, 1)}\n`);
  const differsInput = run([]);
  assert.notEqual(differsInput.status, 0);
  assert.match(differsInput.stderr, /differs from the one planned now/);
  writeFileSync(ledger, ledgerBefore);
  // A fresh bundle that still lists the swept items is refused.
  const fresh = run(["--dry-run"], save("fresh.json", { ...bundle, tip: bundle.tip + 1, journal: { ...bundle.journal, records: bundle.journal.records + 3, sha256: "aa".repeat(32) } }));
  assert.notEqual(fresh.status, 0);
  assert.match(fresh.stderr, /item 1002 was already swept/);
  // stale and rewritten journals (the ledger rules on their own).
  const stale = { ...bundle, unsold: [], journal: { records: bundle.journal.records - 1, sha256: "bb".repeat(32) } };
  assert.match(ledgerProblems(recorded, stale, "cc".repeat(32)).join(), /older than one already swept from/);
  const rewritten = { ...bundle, unsold: [], journal: { records: bundle.journal.records, sha256: "dd".repeat(32) } };
  assert.match(ledgerProblems(recorded, rewritten, "cc".repeat(32)).join(), /journal was rewritten/);
  assert.match(ledgerProblems({ ...recorded, network: "mainnet" }, bundle, "cc".repeat(32)).join(), /another sale/);
  // Nothing unsold (a sell-out): nothing signed, nothing written (a new offline computer, so a new ledger).
  rmSync(ledger);
  rmSync(out, { force: true });
  const noLedger = run([]);
  assert.notEqual(noLedger.status, 0, "a deleted ledger does not silently reset replay protection");
  const soldOut = save("sold-out.json", { ...bundle, delivered: [...bundle.delivered, ...bundle.unsold.map((u) => ({ number: u.number, outpoint: u.outpoint, unspent: false }))], unsold: [] });
  const none = run(["--ledger-init"], soldOut);
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /nothing unsold/);
  assert.equal(existsSync(out), false);
  // A feed other than the bundle's is refused.
  const otherFeed = join(dir, "feed.json");
  writeFileSync(otherFeed, `${readFileSync(sale.files.feed, "utf8")} `);
  const wrong = run(["--dry-run"], good, otherFeed);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /not the feed the bundle was made from/);
});

test("the bundle is bound to the feed's network and root, carries the journal marker, and lists each funding coin once", async () => {
  const sale = await endedSale();
  const bundle = await sale.collect();
  const terms = JSON.parse(readFileSync(sale.files.feed, "utf8")).entries[0].terms;
  assert.deepEqual(bundleFeedProblems(bundle, terms), []);
  assert.match(bundleFeedProblems({ ...bundle, network: "mainnet" }, terms).join(), /for mainnet, the feed for regtest/);
  assert.match(bundleFeedProblems({ ...bundle, collectionRoot: "00".repeat(32) }, terms).join(), /collection root/);
  assert.deepEqual(bundle.journal, journalMarker(sale.files.journal));
  assert.ok(bundle.journal.records > 0);
  assert.match(bundleProblems({ ...bundle, journal: undefined as unknown as SweepBundle["journal"] }).join(), /no journal marker/);
  assert.match(bundleProblems({ ...bundle, funding: [...bundle.funding, bundle.funding[0]] }).join(), /listed twice/);
  // sweep-check reads outputs with the mempool included, so a spend in the mempool is a spend.
  assert.match(readFileSync(join(import.meta.dirname, "cli.ts"), "utf8"), /rpc\("gettxout", \[txid, vout, true\]\)/);
  // a funding coin under 6 confirmations is refused.
  const shallow = { ...bundle, facts: { ...bundle.facts, [bundle.funding[0].outpoint]: { ...bundle.facts[bundle.funding[0].outpoint], confirmations: 5 } } };
  assert.match(bundleProblems(shallow).join(), /funding coin .* has 5 confirmations, fewer than 6/);
  assert.doesNotMatch(bundleProblems(bundle).join(), /confirmations, fewer/);
  assert.equal(sha256Hex(bundleText(bundle)), sha256Hex(bundleText(JSON.parse(bundleText(bundle)) as SweepBundle)), "the bytes are reproducible");
});
