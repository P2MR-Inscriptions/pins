// SPDX-License-Identifier: Apache-2.0

// The offline sale setup (scripts/sale-setup.ts): secrets from 0600 files only, terms, the §6.2.4 migration
// preflight and grouping, SIGHASH_DEFAULT migration signatures, verified 0x83 cold signatures, and dry runs that
// sign and write nothing.
import assert from "node:assert/strict";
import { DEFAULT_SALE_PARAMETERS } from "../collection.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { encodeP2mrAddress } from "@qbit-oss/protocol";
import { init, keygen, verify } from "@qbit-oss/pqc";
import {
  buildCommitted,
  coldMessage,
  scriptNum,
  itemScript,
  migrationMessages,
  parseTx,
  p2mr,
  signatureMessage,
  toHex,
  txidOf,
} from "../../sale/committed.ts";
import { singleKeyLeafScript } from "@qbit-oss/protocol";
import { signerPool, type Signer } from "../signer/pool.ts";
import {
  coldSignatures,
  keyScript,
  outputFacts,
  MIGRATION_ITEMS_PER_TX,
  planMigration,
  publicOf,
  readSecretKeyFile,
  saleTerms,
  signMigration,
  type FactsFile,
} from "./setup.ts";

await init();
const dir = mkdtempSync(join(tmpdir(), "sale-setup-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const key = (fill: number) => keygen(new Uint8Array(128).fill(fill));
const hot = key(1);
const cold = key(2);
const sale = key(3);
const fund = key(4);
const root = new Uint8Array(32).fill(0xcc);
const R_v = p2mr(new Uint8Array(32).fill(0xa1));
const terms = saleTerms({ network: "regtest", K_hot: hot.publicKey, K_cold: cold.publicKey, R_v, price_bits: 500_000_000n, v_U: 10_000n, collectionRoot: root, parameters: DEFAULT_SALE_PARAMETERS });
const txid = (n: number) => n.toString(16).padStart(64, "0");
const keyFile = (name: string, secret: Uint8Array, mode = 0o600): string => {
  const path = join(dir, name);
  writeFileSync(path, `${toHex(secret)}\n`, { mode });
  chmodSync(path, mode);
  return path;
};

function factsFor(items: { outpoint: string }[], funding: { outpoint: string; value: string }[], change: Partial<Record<string, Partial<FactsFile[string]>>> = {}): FactsFile {
  const facts: FactsFile = {};
  for (const item of items)
    facts[item.outpoint] = { unspent: true, value: "10000", script: toHex(keyScript(sale.publicKey)), offsets: ["0"], confirmations: 10, ...change[item.outpoint] };
  for (const coin of funding)
    facts[coin.outpoint] = { unspent: true, value: coin.value, script: toHex(keyScript(fund.publicKey)), offsets: [], confirmations: 6, ...change[coin.outpoint] };
  return facts;
}

test("a secret key file must be 0600 and hold 128 hex characters; the public key is its last 32 bytes", () => {
  assert.deepEqual(readSecretKeyFile(keyFile("cold.key", cold.secretKey)), cold.secretKey);
  assert.deepEqual(publicOf(cold.secretKey), cold.publicKey);
  assert.throws(() => readSecretKeyFile(keyFile("open.key", cold.secretKey, 0o644)), /other users.*chmod 600/);
  const bad = join(dir, "bad.key");
  writeFileSync(bad, "zz", { mode: 0o600 });
  assert.throws(() => readSecretKeyFile(bad), /128 lowercase hex/);
});

test("the terms carry exactly the parameters and refuse one key for both roles", () => {
  assert.deepEqual([terms.PAD, terms.d, terms.N, terms.M, terms.B, terms.E, terms.q_max, terms.cap], [3_000n, 2, 1440, 12, 30, 30, 21, 21]);
  assert.throws(() => saleTerms({ network: "regtest", K_hot: hot.publicKey, K_cold: hot.publicKey, R_v, price_bits: 1n, v_U: 10_000n, collectionRoot: root, parameters: DEFAULT_SALE_PARAMETERS }), /different keys/);
});

test("saleTerms refuses parameters below the safety floors, even when a caller builds them in code", () => {
  const base = { network: "regtest" as const, K_hot: hot.publicKey, K_cold: cold.publicKey, R_v, price_bits: 500_000_000n, v_U: 10_000n, collectionRoot: root };
  const weak = { ...DEFAULT_SALE_PARAMETERS, d: 1, N: 5, M: 1, B: 1, E: 1, PAD: 1_000 };
  assert.throws(() => saleTerms({ ...base, parameters: weak }), /below its safety floor/);
  for (const key of ["d", "N", "M", "B", "E", "PAD"] as const) {
    const floor = { d: 2, N: 144, M: 6, B: 3, E: 6, PAD: 2_855 }[key];
    assert.throws(() => saleTerms({ ...base, parameters: { ...DEFAULT_SALE_PARAMETERS, [key]: floor - 1 } }), new RegExp(`${key} is ${floor - 1}, below its safety floor`), key);
  }
  assert.throws(() => saleTerms({ ...base, parameters: { ...DEFAULT_SALE_PARAMETERS, E: 200, N: 144 } }), /E must be smaller than N/);
  assert.throws(() => saleTerms({ ...base, parameters: { ...DEFAULT_SALE_PARAMETERS, q_max: 30, cap: 21 } }), /q_max must not be larger than cap/);
  assert.throws(() => saleTerms({ ...base, parameters: { ...DEFAULT_SALE_PARAMETERS, cap: null } }), /uncappedReason/);
  assert.equal(saleTerms({ ...base, parameters: { ...DEFAULT_SALE_PARAMETERS, cap: null }, uncappedReason: "one item per wallet is enforced by the allow list" }).cap, null);
  // The floors themselves are accepted.
  assert.equal(saleTerms({ ...base, parameters: { ...DEFAULT_SALE_PARAMETERS, d: 2, N: 144, M: 6, B: 3, E: 6, PAD: 2_855 } }).N, 144);
});

test("the migration groups by ascending item number, 100 a transaction, each with its own funding coin, and passes the preflight", () => {
  const items = Array.from({ length: 250 }, (_, i) => ({ number: 250 - i, outpoint: `${txid(1000 + i)}:0` }));
  const funding = [0, 1, 2].map((i) => ({ outpoint: `${txid(9000 + i)}:1`, value: "5000000" }));
  const change = keyScript(fund.publicKey);
  const plan = planMigration({ terms, saleKey: sale.publicKey, fundingKey: fund.publicKey, items, funding, facts: factsFor(items, funding), changeScript: change, feePerKb: 250n });
  assert.equal(MIGRATION_ITEMS_PER_TX, 100);
  assert.deepEqual(plan.transactions.map((t) => t.items.length), [100, 100, 50]);
  assert.deepEqual(plan.transactions.flatMap((t) => t.items.map((i) => i.number)), Array.from({ length: 250 }, (_, i) => i + 1));
  const S_item = toHex(itemScript(hot.publicKey, cold.publicKey).script);
  for (const [i, t] of plan.transactions.entries()) {
    assert.equal(`${t.funding.txid}:${t.funding.vout}`, funding[i].outpoint, "its own funding coin");
    assert.equal(t.tx.inputs.length, t.items.length + 1);
    t.items.forEach((item, k) => {
      assert.equal(`${t.tx.inputs[k].txid}:${t.tx.inputs[k].vout}`, item.outpoint, "item k at input k");
      assert.equal(toHex(t.tx.outputs[k].script), S_item, "item k to output k at S_item");
      assert.equal(t.tx.outputs[k].value, 10_000n);
    });
    assert.equal(toHex(t.tx.outputs.at(-1)?.script as Uint8Array), toHex(change), "change last");
    assert.equal(t.fee, (BigInt(t.size) * 250n + 999n) / 1000n);
    assert.ok(t.size <= 400_000);
  }
  assert.equal(plan.fee, plan.transactions.reduce((s, t) => s + t.fee, 0n));
});

test("the migration refuses a moved item, an item not at offset 0, an unconfirmed funding coin, and too few funding coins", () => {
  const items = [1, 2, 3].map((n) => ({ number: n, outpoint: `${txid(n)}:0` }));
  const funding = [{ outpoint: `${txid(99)}:0`, value: "5000000" }];
  const plan = (facts: FactsFile, coins = funding) =>
    planMigration({ terms, saleKey: sale.publicKey, fundingKey: fund.publicKey, items, funding: coins, facts, changeScript: keyScript(fund.publicKey), feePerKb: 250n });
  assert.throws(() => plan(factsFor(items, funding, { [items[0].outpoint]: { unspent: false } })), /not an unspent output/);
  assert.throws(() => plan(factsFor(items, funding, { [items[1].outpoint]: { offsets: ["5"] } })), /offset 0/);
  assert.throws(() => plan(factsFor(items, funding, { [funding[0].outpoint]: { confirmations: 0 } })), /not confirmed/);
  const facts = factsFor(items, funding);
  delete facts[items[2].outpoint];
  assert.throws(() => plan(facts), /unknown/);
  const many = Array.from({ length: 101 }, (_, i) => ({ number: i + 1, outpoint: `${txid(500 + i)}:0` }));
  assert.throws(
    () => planMigration({ terms, saleKey: sale.publicKey, fundingKey: fund.publicKey, items: many, funding, facts: factsFor(many, funding), changeScript: keyScript(fund.publicKey), feePerKb: 250n }),
    /2 migration transactions need 2 confirmed funding coins/,
  );
});

test("the migration is signed with SIGHASH_DEFAULT by K_sale and the funding key; the migrated items are txid:index", async () => {
  const items = [1, 2, 3].map((n) => ({ number: n, outpoint: `${txid(n)}:0` }));
  const funding = [0, 1].map((i) => ({ outpoint: `${txid(90 + i)}:0`, value: "5000000" }));
  const plan = planMigration({ terms, saleKey: sale.publicKey, fundingKey: fund.publicKey, items, funding, facts: factsFor(items, funding), changeScript: keyScript(fund.publicKey), feePerKb: 250n, perTx: 2 });
  const salePool = await signerPool(sale.secretKey, 2);
  const fundingPool = await signerPool(fund.secretKey, 1);
  try {
    const { hex, migrated } = await signMigration(plan, salePool, sale.publicKey, fundingPool, fund.publicKey, 10_000n);
    assert.equal(hex.length, 2);
    for (const [n, raw] of hex.entries()) {
      const tx = parseTx(raw);
      const t = plan.transactions[n];
      const spent = [...t.items.map(() => ({ value: 10_000n, script: keyScript(sale.publicKey) })), { value: t.funding.value, script: t.funding.script }];
      const messages = migrationMessages(tx, spent, sale.publicKey, t.items.length);
      t.items.forEach((_, i) => {
        assert.equal(tx.inputs[i].witness[0].length, 3680, "SIGHASH_DEFAULT: no type byte, never 0x83");
        assert.ok(verify(sale.publicKey, messages[i], tx.inputs[i].witness[0]));
      });
      const last = t.items.length;
      assert.ok(verify(fund.publicKey, signatureMessage(tx, last, spent, singleKeyLeafScript(fund.publicKey)), tx.inputs[last].witness[0]));
      t.items.forEach((item, i) => assert.deepEqual(migrated.find((m) => m.number === item.number), { number: item.number, outpoint: `${txidOf(tx)}:${i}` }));
    }
  } finally {
    await salePool.close();
    await fundingPool.close();
  }
});

test("cold signatures are 0x83, 3,681 bytes, each verified against K_cold; a bad one is refused", async () => {
  const items = [7, 8].map((n) => ({ number: n, outpoint: `${txid(700 + n)}:${n}` }));
  const pool = await signerPool(cold.secretKey, 2);
  try {
    const signatures = await coldSignatures(terms, items, pool, (m, s) => verify(cold.publicKey, m, s));
    for (const item of items) {
      const sig = Buffer.from(signatures[item.outpoint], "hex");
      assert.equal(sig.length, 3681);
      assert.equal(sig[3680], 0x83);
      const [t, v] = item.outpoint.split(":");
      assert.ok(verify(cold.publicKey, coldMessage(terms, { txid: t, vout: Number(v) }), sig.subarray(0, 3680)));
    }
  } finally {
    await pool.close();
  }
  const wrong: Signer = { sign: async (m) => m.map(() => new Uint8Array(3680)), close: async () => undefined };
  await assert.rejects(coldSignatures(terms, items, wrong, (m, s) => verify(cold.publicKey, m, s)), /does not verify/);
});

const run = (...args: string[]) =>
  spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "setup.ts"), ...args], { encoding: "utf8", env: { ...process.env, TMPDIR: tmpdir() } });

test("command line: terms --dry-run writes nothing; terms writes the feed; cold --dry-run checks the key and signs nothing", () => {
  const coldFile = keyFile("cli-cold.key", cold.secretKey);
  const feed = join(dir, "feed.json");
  const args = ["--network", "regtest", "--cold-key-file", coldFile, "--hot-public", toHex(hot.publicKey), "--revenue-address", encodeP2mrAddress(new Uint8Array(32).fill(0xa1), "regtest"), "--price-bits", "500000000", "--v-u", "10000", "--collection-root", toHex(root), "--out", feed];
  // Without a collection config the setup refuses.
  const bare = run("terms", ...args, "--dry-run");
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /PINS_SALE_COLLECTION must name the collection config file/);
  const collection = join(dir, "collection.json");
  writeFileSync(collection, JSON.stringify({ itemName: "Example Items", orderDigestTag: "example-items/sale-order/1" }));
  args.push("--collection", collection);
  const dry = run("terms", ...args, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run: no feed written/);
  assert.equal(existsSync(feed), false);
  const real = run("terms", ...args);
  assert.equal(real.status, 0, real.stderr);
  assert.match(real.stdout, /terms hash [0-9a-f]{64}/);
  assert.match(real.stdout, /next: pin these terms in the site \(packages\/sale-engine\/setup\/pin-terms\.ts --feed \S+feed\.json --network regtest --out pinned-terms\.json\)/);
  // --params is checked like the collection config's parameters, with a readable refusal.
  const weak = join(dir, "weak-params.json");
  writeFileSync(weak, JSON.stringify({ d: 1, M: 1, B: 1, E: 1, N: 5 }));
  const refused = run("terms", ...args, "--params", weak, "--dry-run");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /weak-params\.json: the parameters are not valid: .*d is 1, below its safety floor of 2/);
  const junk = join(dir, "junk-params.json");
  writeFileSync(junk, "{ not json");
  assert.match(run("terms", ...args, "--params", junk, "--dry-run").stderr, /junk-params\.json: /);
  assert.match(run().stderr, /usage: packages\/sale-engine\/setup\/setup\.ts terms \| facts/);
  assert.equal(JSON.parse(readFileSync(feed, "utf8")).entries[0].terms.K_cold, toHex(cold.publicKey));
  assert.doesNotMatch(real.stdout + real.stderr, new RegExp(toHex(cold.secretKey).slice(0, 32)), "the secret is never printed");
  const items = join(dir, "migrated.json");
  writeFileSync(items, JSON.stringify([{ number: 1, outpoint: `${txid(1)}:0` }]));
  const coldDry = run("cold", "--feed", feed, "--cold-key-file", coldFile, "--items", items, "--out", join(dir, "cold.json"), "--dry-run", "--workers", "1");
  assert.equal(coldDry.status, 0, coldDry.stderr);
  assert.match(coldDry.stdout, /dry run: 1 cold signatures/);
  assert.equal(existsSync(join(dir, "cold.json")), false);
  const other = run("cold", "--feed", feed, "--cold-key-file", keyFile("cli-hot.key", hot.secretKey), "--items", items, "--out", join(dir, "cold.json"), "--dry-run");
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /not the K_cold of the feed/);
  const open = run("terms", ...args.map((a) => (a === coldFile ? keyFile("cli-open.key", cold.secretKey, 0o640) : a)), "--dry-run");
  assert.notEqual(open.status, 0);
  assert.match(open.stderr, /chmod 600/);
});

test("facts: offsets come from location.offset of a real indexer /output answer (pins indexer api.ts and collection.ts)", async () => {
  const { createHash } = await import("node:crypto");
  const { itemsLeaf } = await import("../../inscriber/reveal.ts");
  const { startApi } = await import("../../indexer/api.ts");
  const { Store } = await import("../../indexer/store.ts");
  const T = (name: string): string => createHash("sha256").update(name).digest("hex");
  const OWNER = Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(4));
  const store = new Store(join(dir, "indexer.sqlite"), { network: "regtest" });
  store.bindActivation(1);
  store.commit({
    hash: "a",
    height: 1,
    subsidy: 50n,
    txs: [
      { txid: T("cb1"), inputs: [{ coinbase: true, value: 50n }], outputs: [{ value: 50n, script: OWNER }] },
      {
        txid: T("reveal"),
        inputs: [{ prevTxid: T("funding"), prevVout: 0, value: 20_000n, leafScript: itemsLeaf(new Uint8Array(32).fill(9), [{ body: Uint8Array.of(1), contentType: "application/octet-stream" }]) }],
        outputs: [{ value: 10_000n, script: OWNER }, { value: 5_000n, script: OWNER }],
      },
    ],
  });
  const api = await startApi(store, 0, "regtest");
  try {
    const read = async (outpoint: string) => (await (await fetch(`${api.url}/output/${outpoint}`)).json()) as Parameters<typeof outputFacts>[1];
    const held = await read(`${T("reveal")}:0`);
    assert.equal(held?.inscriptions?.[0].location?.offset, "0", "the real field is location.offset, a decimal string");
    const txout = { value: 0.0001, confirmations: 3, scriptPubKey: { hex: toHex(OWNER) } };
    assert.deepEqual(outputFacts(txout, held), { unspent: true, value: "10000", script: toHex(OWNER), offsets: ["0"], confirmations: 3 });
    // Known and holding nothing: no offsets, which the funding check needs.
    assert.deepEqual(outputFacts(txout, await read(`${T("reveal")}:1`)).offsets, []);
    // Unknown to the indexer: null, which the preflight refuses.
    assert.equal(outputFacts(txout, await read(`${T("other")}:0`)).offsets, null);
    // A page that does not list every row, or a row not located, is unknown too.
    assert.equal(outputFacts(txout, { ...held, total: 2 }).offsets, null);
    assert.equal(outputFacts(txout, { known: true, inscriptions: [{ location: { state: "burned" } }] }).offsets, null);
    assert.deepEqual(outputFacts(null, held), { unspent: false, value: null, script: null, offsets: ["0"], confirmations: null });
  } finally {
    await api.close();
    store.close();
  }
});

test("N = 1440: num(N) is the 2-byte minimal push 02 a0 05 of the public library, in the refund-later leaf and P_later", () => {
  assert.equal(terms.N, 1440);
  assert.equal(toHex(scriptNum(1440)), "02a005");
  // Library vectors unchanged: 144 is 02 90 00 (PINS-6 §6.2.3), 16 is OP_16, 17 is 01 11.
  assert.equal(toHex(scriptNum(144)), "029000");
  assert.equal(toHex(scriptNum(16)), "60");
  assert.equal(toHex(scriptNum(17)), "0111");
  const built = buildCommitted(terms, {
    template_id: new Uint8Array(32).fill(5),
    q: 1,
    R_r: p2mr(new Uint8Array(32).fill(0xb1)),
    R_b: p2mr(new Uint8Array(32).fill(0xb2)),
    h_issue: 100,
    F_1: 50_000n,
    f_P: 20_000n,
    f_F: 20_000n,
    H_r: new Uint8Array(32).fill(6),
  });
  for (const tree of [built.Cp, built.Cf]) {
    const later = tree.leaves.filter((leaf) => toHex(leaf).startsWith("02a005b275"));
    assert.equal(later.length, 1, "one refund-later leaf: num(1440) OP_CHECKSEQUENCEVERIFY OP_DROP");
  }
  assert.equal(built.P_later.inputs[0].sequence, 1440);
  assert.equal(built.F_later.inputs[0].sequence, 1440);
});
