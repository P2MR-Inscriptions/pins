// SPDX-License-Identifier: Apache-2.0
// Reads the regtest record of PINS-6 §6.2 (procedure 2) and checks it against the text of §6.2 with
// code of its own: the item script, the migration, the template hashes, the leaves and trees, the
// delivery layout and FIFO, the cold and hot signatures, the refunds, the sweep and the refused attacks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { init, verify } from "@qbit-oss/pqc";

type Out = { value: bigint; script: Buffer };
type In = { txid: Buffer; vout: number; sequence: number; witness: Buffer[] };
type Tx = { version: number; locktime: number; vin: In[]; vout: Out[]; txid: string; size: number };
type Tree = { leaves: string[]; control_blocks: string[]; root: string };
type Template = { q: number; F_1: number; f_P: number; f_F: number; H_r: string; tier1_size: number; tier4_size: number; Cp: Tree; Cf: Tree };
type Step = { id: string; what: string; allowed?: boolean; reject?: string };

const record = JSON.parse(readFileSync(new URL("../../docs/specs/vectors/regtest/committed-purchase.json", import.meta.url), "utf8"));
const hex = (h: string): Buffer => Buffer.from(h, "hex");
const cat = (...parts: (Buffer | Uint8Array | number[])[]): Buffer => Buffer.concat(parts.map((p) => Buffer.from(p as Uint8Array)));
const sha = (...parts: (Buffer | Uint8Array | number[])[]): Buffer => createHash("sha256").update(cat(...parts)).digest();
const tagged = (tag: string, ...m: Buffer[]): Buffer => { const t = sha(Buffer.from(tag, "ascii")); return sha(t, t, ...m); };
const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const i64 = (n: bigint): Buffer => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return b; };
const cs = (n: number): Buffer => (n < 0xfd ? Buffer.from([n]) : n <= 0xffff ? cat([0xfd], [n & 0xff, n >> 8]) : cat([0xfe], u32(n)));
const out = (o: Out): Buffer => cat(i64(o.value), cs(o.script.length), o.script);
const leafHash = (s: Buffer): Buffer => tagged("P2MRLeaf", Buffer.from([0xc0]), cs(s.length), s);
const branch = (a: Buffer, b: Buffer): Buffer => (Buffer.compare(a, b) <= 0 ? tagged("P2MRBranch", a, b) : tagged("P2MRBranch", b, a));
const p2mr = (root: Buffer): Buffer => cat([0x52, 0x20], root);

function parse(h: string): Tx {
  const b = hex(h);
  let at = 0;
  const take = (n: number): Buffer => { const s = b.subarray(at, at + n); at += n; return s; };
  const varint = (): number => { const f = b[at++]; if (f < 0xfd) return f; if (f === 0xfd) return take(2).readUInt16LE(); return take(4).readUInt32LE(); };
  const version = take(4).readUInt32LE();
  assert.deepEqual([...b.subarray(at, at + 2)], [0, 1], "segwit marker");
  at += 2;
  const vin: In[] = [];
  for (let n = varint(), i = 0; i < n; i++) {
    const txid = take(32); const vout = take(4).readUInt32LE();
    assert.equal(varint(), 0, "empty scriptSig");
    vin.push({ txid, vout, sequence: take(4).readUInt32LE(), witness: [] });
  }
  const vout: Out[] = [];
  for (let n = varint(), i = 0; i < n; i++) { const value = take(8).readBigInt64LE(); vout.push({ value, script: take(varint()) }); }
  for (const input of vin) for (let n = varint(), i = 0; i < n; i++) input.witness.push(take(varint()));
  const locktime = take(4).readUInt32LE();
  assert.equal(at, b.length, "no trailing bytes");
  const strip = cat(u32(version), cs(vin.length), ...vin.map((x) => cat(x.txid, u32(x.vout), [0], u32(x.sequence))), cs(vout.length), ...vout.map(out), u32(locktime));
  return { version, locktime, vin, vout, txid: Buffer.from(sha(sha(strip))).reverse().toString("hex"), size: b.length };
}
const txidOf = (input: In): string => Buffer.from(input.txid).reverse().toString("hex");
const ctvh = (tx: Tx, i: number): Buffer =>
  sha(u32(tx.version), u32(tx.locktime), u32(tx.vin.length), sha(...tx.vin.map((x) => u32(x.sequence))), u32(tx.vout.length), sha(...tx.vout.map(out)), u32(i));
/** The P2MR output script that a leaf and its control block commit to. */
function scriptOf(leaf: Buffer, control: Buffer): Buffer {
  assert.equal(control[0], 0xc1);
  let node = leafHash(leaf);
  for (let at = 1; at < control.length; at += 32) node = branch(node, control.subarray(at, at + 32));
  return p2mr(node);
}
/** The P2MR signature message of §6.2.9 (DEFAULT) or of a 0x83 signature, both 212 bytes or less. */
function message(tx: Tx, i: number, spent: Out[], hashType: number, leaf: Buffer): Buffer {
  const parts: (Buffer | number[])[] = [[0x00, hashType], u32(tx.version), u32(tx.locktime)];
  if (hashType === 0x00) {
    parts.push(sha(...tx.vin.map((x) => cat(x.txid, u32(x.vout)))), sha(...spent.map((o) => i64(o.value))), sha(...spent.map((o) => cat(cs(o.script.length), o.script))),
      sha(...tx.vin.map((x) => u32(x.sequence))), sha(...tx.vout.map(out)), [0x02], u32(i));
  } else {
    assert.equal(hashType, 0x83);
    parts.push([0x02], tx.vin[i].txid, u32(tx.vin[i].vout), out(spent[i]), u32(tx.vin[i].sequence), sha(out(tx.vout[i])));
  }
  parts.push(leafHash(leaf), [0x00], u32(0xffffffff));
  const preimage = cat(...parts);
  if (hashType === 0x00) assert.equal(preimage.length, 212);
  return tagged("P2MRSighash", preimage);
}

const terms = record.terms;
const PAD = BigInt(terms.PAD), PRICE = BigInt(terms.price_bits), VU = BigInt(terms.v_U);
const S = record.item_script;
const K_hot = hex(S.K_hot), K_cold = hex(S.K_cold);
const L_sale = hex(S.leaf_2of2), L_sweep = hex(S.leaf_sweep), S_item = hex(S.script);
const R = { v: hex(record.scripts.R_v), b: hex(record.scripts.R_b), r: hex(record.scripts.R_r), u: hex(record.scripts.unsold) };
const stepsOf = (id: string): Step[] => record.steps.filter((s: Step) => s.id === id);
const PQC_FAIL = "mempool-script-verify-flag-failed (PQC signature verification failed)";
const STACK_FAIL = "mempool-script-verify-flag-failed (Operation not valid with the current stack size)";

const funding = parse(record.tv6_4.funding_hex), fanout = parse(record.tv6_4.fanout_hex);
const migrations: Tx[] = record.tv6_4.migration_hex.map(parse);
const PER = migrations[0].vout.length - 1;
/** Item n of the record: output n mod PER of migration transaction floor(n / PER). */
const itemAt = (n: number): [string, number] => [migrations[Math.floor(n / PER)].txid, n % PER];

test("§6.2.4: the item script is a 2-of-2 leaf and a cold sweep leaf", () => {
  assert.deepEqual(L_sale, cat([0x20], K_hot, [0xb3, 0x20], K_cold, [0xba, 0x52, 0x9c]));
  assert.equal(L_sale.length, 70);
  assert.deepEqual(L_sweep, cat([0x20], K_cold, [0xb3]));
  assert.deepEqual(S_item, p2mr(branch(leafHash(L_sale), leafHash(L_sweep))));
  assert.deepEqual(scriptOf(L_sale, hex(S.cb_2of2)), S_item);
  assert.deepEqual(scriptOf(L_sweep, hex(S.cb_sweep)), S_item);
});

test("TV6-4: the migration moves every item to S_item at offset 0, each transaction funded by its own confirmed coin", async () => {
  await init();
  const saleLeaf = hex(record.scripts.K_sale_leaf), K_sale = saleLeaf.subarray(1, 33);
  assert.equal(migrations.length, 2);
  let n = 0;
  for (const [g, m] of migrations.entries()) {
    assert.equal(m.vin.length, PER + 1, "one funding input after the items");
    assert.deepEqual([txidOf(m.vin[PER]), m.vin[PER].vout], [fanout.txid, g], "its own coin of the fan-out");
    const spent: Out[] = [...m.vin.slice(0, PER).map((x) => funding.vout[x.vout]), fanout.vout[g]];
    for (let i = 0; i < PER; i++, n++) {
      assert.deepEqual([txidOf(m.vin[i]), m.vin[i].vout], [funding.txid, n], "items in ascending number");
      assert.equal(spent[i].value, VU, "preflight: exactly v_U");
      assert.deepEqual([m.vout[i].value, m.vout[i].script], [VU, S_item]);
      assert.deepEqual(m.vin[i].witness.slice(1), [saleLeaf, Buffer.from([0xc1])]);
      assert.equal(m.vin[i].witness[0].length, 3680, "SIGHASH_DEFAULT: 3,680 bytes and no hash-type byte, never 0x83 (§6.2.4 item 1)");
      assert.ok(verify(K_sale, message(m, i, spent, 0x00, saleLeaf), m.vin[i].witness[0]), "K_sale signature");
    }
    assert.ok(m.size <= 400_000);
  }
  assert.equal(n, funding.vout.length - 1, "every item");
  assert.deepEqual(stepsOf("TV6-4").map((s) => [s.allowed ?? null, s.reject ?? null]), [[true, null], [null, null], [null, null], [true, null], [true, null], [null, null], [false, "missing-inputs"]]);
});

function checkTree(t: Tree, sizes: number[]) {
  const h = t.leaves.map((l) => leafHash(hex(l)));
  const n01 = branch(h[0], h[1]), n23 = branch(h[2], h[3]), n03 = branch(n01, n23);
  assert.equal(branch(n03, h[4]).toString("hex"), t.root);
  const expected = [cat([0xc1], h[1], n23, h[4]), cat([0xc1], h[0], n23, h[4]), cat([0xc1], h[3], n01, h[4]), cat([0xc1], h[2], n01, h[4]), cat([0xc1], n03)];
  assert.deepEqual(t.control_blocks, expected.map((c) => c.toString("hex")));
  assert.deepEqual(t.leaves.map((l) => hex(l).length), sizes);
}

type Signed = { hex: string; sigma_message?: string; sigma_f_message?: string };
/** One signed delivery of tier t (§6.2.7 to §6.2.9), checked byte by byte and signature by signature. */
function checkDelivery(T: Template, c: Tx, items: number[], t: number, signed: Signed) {
  const q = T.q, F1 = BigInt(T.F_1), i = [1, 2, 4].indexOf(t);
  const d = parse(signed.hex);
  assert.deepEqual([d.version, d.locktime, d.vin.length], [2, 0, q + 2]);
  assert.ok(d.vin.every((x) => x.sequence === 0xfffffffe));
  const outputs: [bigint, Buffer][] = [[PAD, R.b]];
  for (let k = 0; k < q; k++) outputs.push([PRICE, R.v]);
  for (let k = 0; k < q; k++) outputs.push([VU, R.r]);
  if (t !== 4) outputs.push([BigInt(4 - t) * F1, R.b]);
  assert.deepEqual(d.vout.map((o) => [o.value, o.script]), outputs);
  assert.deepEqual([txidOf(d.vin[0]), d.vin[0].vout, txidOf(d.vin[q + 1]), d.vin[q + 1].vout], [c.txid, 0, c.txid, 1]);
  const spent: Out[] = [c.vout[0], ...items.map(() => ({ value: VU, script: S_item })), c.vout[1]];
  // C_p and C_f: a hot signature over the template leaf of tier t
  for (const [j, tree, msg] of [[0, T.Cp, signed.sigma_message], [q + 1, T.Cf, signed.sigma_f_message]] as [number, Tree, string | undefined][]) {
    const w = d.vin[j].witness;
    assert.equal(w.length, 3);
    assert.deepEqual(w[1], cat([0x20], ctvh(d, j), [0xbb, 0x75, 0x20], K_hot, [0xb3]));
    assert.equal(w[1].toString("hex"), tree.leaves[i]);
    assert.deepEqual(scriptOf(w[1], w[2]), c.vout[j === 0 ? 0 : 1].script);
    const m = message(d, j, spent, 0x00, w[1]);
    if (msg !== undefined) assert.equal(m.toString("hex"), msg);
    assert.equal(w[0].length, 3680);
    assert.ok(verify(K_hot, m, w[0]), j === 0 ? "σ" : "σ_f");
  }
  // items: cold 0x83 and hot DEFAULT, then FIFO to offset 0 of output q+k
  for (let k = 1; k <= q; k++) {
    const w = d.vin[k].witness;
    assert.deepEqual([txidOf(d.vin[k]), d.vin[k].vout], itemAt(items[k - 1]));
    assert.deepEqual([w.length, w[0].length, w[0][3680], w[1].length, w[2], w[3]], [4, 3681, 0x83, 3680, L_sale, hex(S.cb_2of2)]);
    assert.ok(verify(K_cold, message(d, k, spent, 0x83, L_sale), w[0].subarray(0, 3680)), "cold 0x83, valid at this index and tier");
    assert.ok(verify(K_hot, message(d, k, spent, 0x00, L_sale), w[1]), "hot DEFAULT");
    assert.equal(d.vout.slice(0, q + k).reduce((a, o) => a + o.value, 0n), BigInt(q) * PRICE + PAD + BigInt(k - 1) * VU);
  }
  const inSum = c.vout[0].value + c.vout[1].value + BigInt(q) * VU;
  assert.equal(inSum - d.vout.reduce((a, o) => a + o.value, 0n), BigInt(t) * F1, "fee t·F_1");
  return d;
}
function checkCommitment(T: Template, c: Tx) {
  checkTree(T.Cp, [69, 69, 69, 69, 39]);
  checkTree(T.Cf, [69, 69, 69, 69, 39]);
  assert.deepEqual([c.vout[0].value, c.vout[0].script], [BigInt(T.q) * PRICE + PAD, p2mr(hex(T.Cp.root))]);
  assert.deepEqual([c.vout[1].value, c.vout[1].script], [4n * BigInt(T.F_1), p2mr(hex(T.Cf.root))]);
}
async function checkDeliveries(part: { template: Template; commitment_hex: string; items: number[]; deliveries: Record<string, Signed> }) {
  await init();
  const T = part.template, c = parse(part.commitment_hex);
  checkCommitment(T, c);
  const d1 = checkDelivery(T, c, part.items, 1, part.deliveries[1]);
  assert.equal(d1.size, T.tier1_size, "the size follows from q (§6.2.7)");
  assert.ok(T.F_1 >= Math.ceil((d1.size * 250) / 1000) && T.F_1 >= 1428);
  for (const t of [2, 4]) checkDelivery(T, c, part.items, t, part.deliveries[t]);
  assert.equal(parse(part.deliveries[4].hex).size, T.tier4_size, "S_4 follows from q too");
}

test("TV6-5: one item, three tiers, every signature checked", async () => checkDeliveries(record.tv6_5));
test("TV6-6: two items, three tiers, every signature checked", async () => checkDeliveries(record.tv6_6));

test("TV6-5 and TV6-6: the sizes, and the attacks are refused, and a stolen hot key buys only at the price", () => {
  assert.deepEqual([record.tv6_5.template.tier1_size, record.tv6_6.template.tier1_size], [15_484, 23_084]);
  assert.deepEqual([record.tv6_5.template.tier4_size, record.tv6_6.template.tier4_size], [15_441, 23_041]);
  assert.deepEqual([record.tv6_5.template.f_P, record.tv6_6.template.f_P], [299, 299]);
  const five = stepsOf("TV6-5");
  const refused = five.filter((s) => s.what.startsWith("attack:"));
  assert.equal(refused.length, 8);
  for (const s of [...refused, ...stepsOf("TV6-6").filter((x) => x.what.startsWith("attack:"))]) assert.deepEqual([s.allowed, s.reject], [false, PQC_FAIL], s.what);
  const stolen = five.filter((s) => s.what.startsWith("stolen hot key"));
  assert.deepEqual(stolen.map((s) => s.allowed), [true, false]);
  for (const id of ["TV6-5", "TV6-6"]) assert.deepEqual(stepsOf(id).filter((s) => / broadcast$/.test(s.what)).map((s) => s.allowed), [true, true, true]);
});

function checkRefund(part: { template: Template; commitment_hex: string }, name: string, h: string, s_r?: string) {
  const T = part.template, c = parse(part.commitment_hex), r = parse(h);
  const pay = name.startsWith("P"), later = name.endsWith("later");
  assert.deepEqual([r.version, r.locktime, r.vin.length, r.vout.length], [2, 0, 1, 1]);
  assert.deepEqual([txidOf(r.vin[0]), r.vin[0].vout], [c.txid, pay ? 0 : 1]);
  assert.equal(r.vin[0].sequence, later ? terms.N : 0xfffffffe);
  const fee = BigInt(pay ? T.f_P : T.f_F);
  assert.deepEqual([r.vout[0].value, r.vout[0].script], [c.vout[pay ? 0 : 1].value - fee, R.b]);
  assert.ok(Number(fee) * T.tier4_size >= 4 * T.F_1 * r.size, "at least the feerate of D_4, 4·F_1 / S_4");
  assert.equal(Number(fee), Math.ceil((4 * T.F_1 * 298) / T.tier4_size), "the least such fee for the larger refund form, 298 bytes");
  const w = r.vin[0].witness;
  const leaf = later ? w[0] : w[1], control = later ? w[1] : w[2];
  assert.equal(w.length, later ? 2 : 3);
  if (!later) assert.equal(sha(hex(s_r as string)).toString("hex"), T.H_r);
  assert.deepEqual(leaf, later ? cat([0x02, 0x90, 0x00, 0xb2, 0x75, 0x20], ctvh(r, 0), [0xbb]) : cat([0xa8, 0x20], hex(T.H_r), [0x88, 0x20], ctvh(r, 0), [0xbb]));
  assert.deepEqual(scriptOf(leaf, control), c.vout[pay ? 0 : 1].script);
  return r;
}

test("TV6-7: refund now kills the signed delivery, its item is withdrawn, and the next commitment takes the next item", async () => {
  await init();
  const p = record.tv6_7;
  const pn = checkRefund(p, "P_now", p.refunds.P_now, p.s_r);
  checkRefund(p, "F_now", p.refunds.F_now, p.s_r);
  const dead = parse(p.dead_delivery_hex);
  assert.deepEqual([txidOf(dead.vin[0]), dead.vin[0].vout], [txidOf(pn.vin[0]), pn.vin[0].vout], "the delivery spends what P_now spent");
  assert.deepEqual([txidOf(dead.vin[1]), dead.vin[1].vout], itemAt(p.dead_items[0]));
  const nx = p.next, c = parse(nx.commitment_hex);
  checkCommitment(nx.template, c);
  const d = checkDelivery(nx.template, c, nx.items, 1, { hex: nx.delivery_hex, sigma_message: nx.sigma_message, sigma_f_message: nx.sigma_f_message });
  assert.deepEqual(nx.items, [p.dead_items[0] + 1], "the next item of the order, not the withdrawn one");
  assert.notDeepEqual([txidOf(d.vin[1]), d.vin[1].vout], itemAt(p.dead_items[0]));
  const steps = stepsOf("TV6-7") as (Step & { unspent?: boolean })[];
  assert.deepEqual(steps.map((s) => [s.allowed ?? null, s.reject ?? null, s.unspent ?? null]), [[true, null, null], [true, null, null], [false, "missing-inputs", null], [null, null, true], [true, null, null]]);
});

test("TV6-8: refund later needs no secret and no signature, and waits N blocks", () => {
  const p = record.tv6_8;
  for (const k of ["P_later", "F_later"]) checkRefund(p, k, p.refunds[k]);
  const steps = stepsOf("TV6-8") as (Step & { tip: number; h_c: number })[];
  assert.deepEqual(steps.map((s) => [s.allowed, s.tip + 1 - s.h_c]), [[false, 143], [false, 143], [true, 144], [true, 144]]);
});

test("TV6-9: the cold key alone sweeps the withdrawn and the unsold items to offset 0 of their outputs", async () => {
  await init();
  const p = record.tv6_9, sweep = parse(p.sweep_hex), fund = parse(p.funding_hex);
  const list: { item: number; status: string }[] = p.items;
  assert.deepEqual(list.map((x) => x.status), ["freed", "unsold", "unsold"]);
  assert.equal(list[0].item, record.tv6_7.dead_items[0]);
  const n = list.length;
  assert.deepEqual([txidOf(sweep.vin[n]), sweep.vin[n].vout], [fund.txid, 0]);
  const spent: Out[] = [...list.map(() => ({ value: VU, script: S_item })), fund.vout[0]];
  for (let i = 0; i < n; i++) {
    assert.deepEqual([txidOf(sweep.vin[i]), sweep.vin[i].vout], itemAt(list[i].item));
    assert.deepEqual([sweep.vin[i].witness.length, sweep.vin[i].witness[1], sweep.vin[i].witness[2]], [3, L_sweep, hex(S.cb_sweep)]);
    assert.equal(sweep.vin[i].witness[0].length, 3680, "SIGHASH_DEFAULT: 3,680 bytes and no hash-type byte, never 0x83 (§6.2.4 item 8)");
    assert.ok(verify(K_cold, message(sweep, i, spent, 0x00, L_sweep), sweep.vin[i].witness[0]), "cold DEFAULT");
    assert.deepEqual([sweep.vout[i].value, sweep.vout[i].script], [VU, R.u]);
  }
  assert.deepEqual(stepsOf("TV6-9").map((s) => s.allowed), [true]);
});

test("TV6-10: a third party cannot spend the fee reserve to kill a pending delivery", async () => {
  await init();
  const p = record.tv6_10, T: Template = p.template, c = parse(p.commitment_hex);
  checkCommitment(T, c);
  const d = checkDelivery(T, c, p.items, 1, { hex: p.delivery_hex });
  const fund = parse(p.attack_funding_hex);
  for (const [h, tier] of [[p.attack_unsigned_hex, 4], [p.attack_copied_hex, 1]] as [string, number][]) {
    const a = parse(h);
    assert.equal(a.vin.length, 3);
    assert.deepEqual([0, 1].map((k) => [txidOf(a.vin[k]), a.vin[k].vout]), [[fund.txid, 0], [fund.txid, 1]], "the third party's own coins");
    assert.deepEqual([fund.vout[0].value, fund.vout[1].value], [PAD + PRICE, VU]);
    assert.deepEqual([txidOf(a.vin[2]), a.vin[2].vout], [c.txid, 1], "C_f at input q+1");
    const want = parse(p.delivery_hex).vout.slice(0, 2 * T.q + 1).map((o) => [o.value, o.script]);
    assert.deepEqual(a.vout.slice(0, 2 * T.q + 1).map((o) => [o.value, o.script]), want, "the outputs of a delivery");
    assert.equal(a.vout.length, tier === 4 ? 2 * T.q + 1 : 2 * T.q + 2);
    assert.deepEqual(a.vin[2].witness.slice(-2).map((x) => x.toString("hex")), [T.Cf.leaves[[1, 2, 4].indexOf(tier)], T.Cf.control_blocks[[1, 2, 4].indexOf(tier)]]);
  }
  assert.equal(parse(p.attack_unsigned_hex).vin[2].witness.length, 2, "no signature");
  assert.deepEqual(parse(p.attack_copied_hex).vin[2].witness, d.vin[T.q + 1].witness, "the witness of the signed D_1, copied");
  const steps = stepsOf("TV6-10");
  assert.deepEqual(steps.filter((s) => s.what.startsWith("attack:")).map((s) => s.reject), [STACK_FAIL, PQC_FAIL, STACK_FAIL]);
  assert.ok(steps.filter((s) => s.what.startsWith("attack:")).every((s) => s.allowed === false));
});
