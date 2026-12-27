// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { startApi } from "./api.ts";
import { keyHash, nameKey } from "./name-key.ts";
import { buildRegistry, registryOf, validGenesis } from "./names.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEY, T, block, cbor, genesisTx, multiGenesisTx, type Cbor } from "./names-fixture.ts";
import { Store } from "./store.ts";
import type { ChainBlock } from "./pins.ts";

const base = (over: Record<string, Cbor> = {}, v2 = false): [string, Cbor][] => {
  const entries: [string, Cbor][] = [
    ["schema", v2 ? "pins-collection/2" : "pins-collection/1"],
    ["name", "Flatbits"],
    ["supply", 10],
    ["first", 1],
    ["name_prefix", "Item#"],
    ["root", "ab".repeat(32)],
    ["issuer", Buffer.from(KEY).toString("hex")],
  ];
  if (!v2) entries.push(["item_type", "image/png"]);
  return entries.map(([k, v]) => [k, k in over ? over[k] : v]);
};

/** Commit a chain: each element is the list of transactions of one block, from height 1. */
function chain(blocks: Parameters<typeof genesisTx>[][] | unknown, store = new Store(":memory:")): Store {
  (blocks as ChainBlock["txs"][]).forEach((txs, i) => store.commit(block(i + 1, "a", txs)));
  return store;
}

const ids = (store: Store) => registryOf(store).geneses.map((g) => `${g.name}@${g.height}/${g.txIndex}/${g.inscriptionIndex}`);

test("valid geneses of both schemas are read, in chain order, and share one name space", () => {
  const store = chain([
    [genesisTx("g1", { name: "Flatbits" })],
    [genesisTx("g2", { name: "FLAT BITS", v2: true }), genesisTx("g3", { name: "Other" })],
  ]);
  const registry = registryOf(store);
  assert.deepEqual(ids(store), ["Flatbits@1/1/0", "FLAT BITS@2/1/0", "Other@2/2/0"]);
  const list = registry.byKey.get("flatbits") ?? [];
  assert.equal(list.length, 2);
  assert.equal(list[0].name, "Flatbits");
  assert.equal(list[1].schema, "pins-collection/2");
  assert.deepEqual(registry.firstClaimants.map((g) => g.name), ["Flatbits", "Other"]);
  store.close();
});

test("the lower transaction position wins, then the lower envelope index, not the txid order", () => {
  const store = chain([[genesisTx("zz-first-in-block", { name: "Same" }), genesisTx("aa-second", { name: "same" })]]);
  const list = registryOf(store).byKey.get("same") ?? [];
  assert.equal(list[0].genesisId, `${T("zz-first-in-block")}i0`);
  assert.equal(list[0].txIndex, 1);
  assert.equal(list[1].txIndex, 2);
  store.close();

  const multi = chain([[multiGenesisTx("two", [{ name: "Twin" }, { name: "twin" }])]]);
  const twins = registryOf(multi).byKey.get("twin") ?? [];
  assert.deepEqual(twins.map((g) => g.inscriptionIndex), [0, 1]);
  assert.equal(twins[0].genesisId.endsWith("i0"), true);
  multi.close();
});

test("validity: every refused case is not a genesis, and the accepted edge cases are", () => {
  const cases: { label: string; tx: ReturnType<typeof genesisTx>; valid: boolean }[] = [];
  const add = (label: string, tx: ReturnType<typeof genesisTx>, valid: boolean) => cases.push({ label, tx, valid });
  add("ok v1", genesisTx("ok1"), true);
  add("ok v2", genesisTx("ok2", { v2: true }), true);
  add("content type", genesisTx("ct", { contentType: "application/json;charset=utf-8" }), false);
  add("leaf with other code", genesisTx("leaf", { extraLeaf: Uint8Array.of(0x75, 0x51) }), false);
  add("wrong issuer", genesisTx("wi", { entries: base({ issuer: "cd".repeat(32) }) }), false);
  add("unknown schema", genesisTx("us", { entries: base({ schema: "pins-collection/3" }) }), false);
  add("rehearsal schema", genesisTx("rs", { entries: base({ schema: "c/1" }) }), false);
  add("empty name", genesisTx("en", { entries: base({ name: "" }) }), false);
  add("name not text", genesisTx("nn", { entries: base({ name: 5 }) }), false);
  add("name missing", genesisTx("nm", { entries: base().filter(([k]) => k !== "name") }), false);
  add("wrong key order", genesisTx("ko", { entries: (() => { const e = base(); [e[1], e[2]] = [e[2], e[1]]; return e; })() }), false);
  add("extra key", genesisTx("ek", { entries: [...base(), ["extra_key", 1]] }), false);
  add("price key", genesisTx("pk", { entries: [...base(), ["price_bits", 1]] }), false);
  add("bad root", genesisTx("br", { entries: base({ root: "AB".repeat(32) }) }), false);
  add("supply zero", genesisTx("s0", { entries: base({ supply: 0 }) }), false);
  add("supply max", genesisTx("sm", { entries: base({ supply: Math.floor(Number.MAX_SAFE_INTEGER / 32) }) }), true);
  add("supply above max", genesisTx("sx", { entries: base({ supply: Math.floor(Number.MAX_SAFE_INTEGER / 32) + 1 }) }), false);
  add("first negative", genesisTx("fn", { entries: base({ first: -1 }) }), false);
  add("not canonical cbor", genesisTx("nc", { rawMetadata: Buffer.concat([Buffer.from([0xb8, 0x08]), cbor({ map: base() }).subarray(1)]) }), false);
  add("invalid utf-8", genesisTx("iu", { rawMetadata: cbor({ map: base({ name: { bytes: Uint8Array.of(0xff) } }) }) }), false);
  add("encoded surrogate", genesisTx("es", { rawMetadata: cbor({ map: base({ name: { raw: Uint8Array.of(0x63, 0xed, 0xa0, 0x80) } }) }) }), false);
  add("field 5 not a map", genesisTx("fm", { rawMetadata: cbor([1, 2]) }), false);
  add("sale ok", genesisTx("so", { entries: [...base(), ["sale_commitment", "cd".repeat(32)]] }), true);
  add("sale malformed", genesisTx("sb", { entries: [...base(), ["sale_commitment", "zz"]] }), false);
  const reserve = (count: Cbor, extra: Cbor = 0): Cbor => ({ map: [["groups", [{ map: [["trait_type", "a"], ["value", "b"], ["count", count]] }]], ["extra", extra]] });
  add("reserve ok", genesisTx("ro", { entries: [...base(), ["reserve", reserve(1)]] }), true);
  add("reserve count 2^53-1", genesisTx("r1", { entries: [...base(), ["reserve", reserve(2n ** 53n - 1n)]] }), true);
  add("reserve count 2^53", genesisTx("r2", { entries: [...base(), ["reserve", reserve(2n ** 53n)]] }), false);
  add("reserve count -1", genesisTx("r3", { entries: [...base(), ["reserve", reserve(-1)]] }), true);
  add("reserve count -2^53", genesisTx("r4", { entries: [...base(), ["reserve", reserve(-(2n ** 53n))]] }), true);
  add("reserve count -2^53-1", genesisTx("r5", { entries: [...base(), ["reserve", reserve(-(2n ** 53n) - 1n)]] }), false);
  add("reserve extra 2^53", genesisTx("r6", { entries: [...base(), ["reserve", reserve(1, 2n ** 53n)]] }), false);
  add("reserve extra -2^53", genesisTx("r7", { entries: [...base(), ["reserve", reserve(1, -(2n ** 53n))]] }), true);
  add("reserve malformed", genesisTx("r8", { entries: [...base(), ["reserve", 3]] }), false);
  add("reserve not last", genesisTx("r9", { entries: [...base(), ["reserve", reserve(1)], ["sale_commitment", "cd".repeat(32)]] }), false);
  add("sale and reserve", genesisTx("sr", { entries: [...base(), ["sale_commitment", "cd".repeat(32)], ["reserve", reserve(1)]] }), true);
  add("repeated name: last wins", genesisTx("rn", { entries: [...base(), ["name", "Second"]] }), true);
  add("v2 with item_type", genesisTx("v2i", { entries: [...base({}, true), ["item_type", "x"]] }), false);
  add("v1 without item_type", genesisTx("v1n", { entries: base().filter(([k]) => k !== "item_type") }), false);
  add("v1 empty item_type", genesisTx("v1e", { entries: base({ item_type: "" }) }), false);

  const store = new Store(":memory:");
  cases.forEach((c, i) => store.commit(block(i + 1, "a", [c.tx])));
  const found = new Set(registryOf(store).geneses.map((g) => g.height));
  const wrong = cases.map((c, i) => ({ ...c, got: found.has(i + 1) })).filter((c) => c.got !== c.valid);
  assert.deepEqual(wrong.map((c) => c.label), []);
  const repeated = registryOf(store).geneses.find((g) => g.height === cases.findIndex((c) => c.label.startsWith("repeated")) + 1);
  assert.equal(repeated?.name, "Second");
  // Every stored row agrees with the predicate.
  for (const item of store.selectInscriptions({})) assert.equal(validGenesis(item) !== null, found.has(item.createdHeight), item.id);
  store.close();
});

test("a reinscription of a genesis, and an opaque genesis, are not geneses", () => {
  const store = new Store(":memory:");
  store.commit(block(1, "a", [genesisTx("orig", { name: "First" })]));
  // Spend the output that holds the first genesis and inscribe again on the same bit.
  store.commit(block(2, "a", [genesisTx("again", { name: "First" }, { txid: T("orig"), vout: 0 })]));
  store.commit(block(3, "a", [genesisTx("opq", { name: "Opaque", opaque: true })]));
  const rows = store.selectInscriptions({ order: "created" });
  assert.deepEqual(rows.map((row) => row.flags), [[], ["reinscription"], ["opaque"]]);
  assert.deepEqual(registryOf(store).geneses.map((g) => g.name), ["First"]);
  store.close();
});

test("a genesis below a non-zero activation height is not a claimant", () => {
  const store = chain([
    [genesisTx("early", { name: "Early" })],
    [genesisTx("late", { name: "Late" })],
    [genesisTx("early2", { name: "early" })],
  ]);
  const items = store.selectInscriptions({ hasMetadata: true });
  assert.deepEqual(buildRegistry(items, 0, null).geneses.map((g) => g.name), ["Early", "Late", "early"]);
  const registry = buildRegistry(items, 2, null);
  assert.deepEqual(registry.geneses.map((g) => g.name), ["Late", "early"]);
  assert.equal(registry.byKey.get("early")?.[0]?.name, "early");
  store.close();
});

test("downgrade and upgrade: the view adds no table, keeps schema 1, and an older database is read as it is", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-db-"));
  try {
    const path = join(dir, "index.sqlite");
    const store = new Store(path);
    store.commit(block(1, "a", [genesisTx("d1", { name: "Flatbits" })]));
    store.commit(block(2, "a", [genesisTx("d2", { name: "flatbits" })]));
    assert.equal(registryOf(store).byKey.get("flatbits")?.length, 2);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    const schema = (db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string }).value;
    db.close();
    assert.equal(schema, "1");
    assert.deepEqual(tables.filter((name) => !name.startsWith("sqlite_")), ["blocks", "inscriptions", "meta", "outputs", "undo"]);
    // Upgrade: opening the file again, for writing and read-only, gives the same view.
    const again = new Store(path);
    assert.equal(registryOf(again).byKey.get("flatbits")?.[0]?.genesisId, `${T("d1")}i0`);
    again.close();
    const reader = new Store(path, { readOnly: true });
    assert.equal(registryOf(reader).byKey.get("flatbits")?.length, 2);
    reader.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reorgs: the next genesis in chain order becomes the first claimant, and a restored one is first again", () => {
  const store = new Store(":memory:");
  store.commit(block(1, "a", [genesisTx("a1", { name: "Race" })]));
  store.commit(block(2, "a", [genesisTx("a2", { name: "race" })]));
  store.commit(block(3, "a", [genesisTx("a3", { name: "RACE" })]));
  const first = () => registryOf(store).byKey.get("race")?.[0]?.genesisId;
  assert.equal(first(), `${T("a1")}i0`);
  store.disconnect();
  store.disconnect();
  assert.equal(first(), `${T("a1")}i0`);
  store.disconnect();
  assert.equal(registryOf(store).byKey.get("race"), undefined);
  // New branch: the second and third claimants, without the first.
  store.commit(block(1, "b", [genesisTx("a2", { name: "race" })]));
  store.commit(block(2, "b", [genesisTx("a3", { name: "RACE" })]));
  assert.equal(first(), `${T("a2")}i0`);
  // A reorg that adds an earlier claimant.
  store.disconnect();
  store.disconnect();
  store.commit(block(1, "c", [genesisTx("a1", { name: "Race" })]));
  store.commit(block(2, "c", [genesisTx("a3", { name: "RACE" })]));
  assert.equal(first(), `${T("a1")}i0`);
  // Equal to a fresh index of the final chain.
  const fresh = new Store(":memory:");
  fresh.commit(block(1, "c", [genesisTx("a1", { name: "Race" })]));
  fresh.commit(block(2, "c", [genesisTx("a3", { name: "RACE" })]));
  assert.deepEqual(registryOf(store).geneses, registryOf(fresh).geneses);
  store.close();
  fresh.close();
});

test("a reorg that changes the order inside a block changes the first claimant", () => {
  const store = new Store(":memory:");
  store.commit(block(1, "a", [genesisTx("x", { name: "Order" }), genesisTx("y", { name: "order" })]));
  assert.equal(registryOf(store).byKey.get("order")?.[0]?.genesisId, `${T("x")}i0`);
  store.disconnect();
  store.commit(block(1, "b", [genesisTx("y", { name: "order" }), genesisTx("x", { name: "Order" })]));
  assert.equal(registryOf(store).byKey.get("order")?.[0]?.genesisId, `${T("y")}i0`);
  store.close();
});

test("a genesis created and moved in one block leaves the registry when that block is dropped", () => {
  const store = new Store(":memory:");
  const moved = {
    txid: T("move"),
    inputs: [{ prevTxid: T("orig-move"), prevVout: 0, value: 10_000n }],
    outputs: [{ value: 10_000n, script: Uint8Array.of(0x52, 0x20, ...new Uint8Array(32).fill(5)) }],
  };
  store.commit(block(1, "a", [genesisTx("orig-move", { name: "Moved" }), moved]));
  assert.equal(registryOf(store).geneses.length, 1);
  store.commit(block(2, "a", [genesisTx("later-move", { name: "moved" })]));
  store.disconnect();
  store.disconnect();
  store.commit(block(1, "b", [genesisTx("later-move", { name: "moved" })]));
  const list = registryOf(store).byKey.get("moved") ?? [];
  assert.deepEqual(list.map((g) => g.genesisId), [`${T("later-move")}i0`]);
  store.close();
});

test("unkeyed names claim nothing; same issuer twice has no exception; names with invisible characters stay apart", () => {
  const store = chain([
    [genesisTx("u1", { name: " \u00a0 " })],
    [genesisTx("u2", { name: "Flat\u200bbits" })],
    [genesisTx("u3", { name: "Flatbits" })],
    [genesisTx("u4", { name: "flatbits" })],
  ]);
  const registry = registryOf(store);
  assert.equal(registry.geneses[0].key, null);
  assert.equal(registry.byKey.get("flatbits")?.length, 2);
  assert.equal(registry.byKey.get("flat\u200bbits")?.length, 1);
  assert.equal(registry.firstClaimants.length, 2);
  store.close();
});

async function serve(store: Store) {
  const api = await startApi(store, 0, "regtest");
  const get = async (path: string) => {
    const response = await fetch(api.url + path);
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  return { api, get };
}

test("HTTP: lookups by name, key, keyHash and genesis, the list, paging of later geneses, and errors", async () => {
  const store = chain([
    [genesisTx("h1", { name: "Flatbits" })],
    [genesisTx("h2", { name: "flat bits", v2: true })],
    [genesisTx("h3", { name: "FLATBITS" })],
    [genesisTx("h4", { name: "Other" })],
    [genesisTx("h5", { name: "  " })],
    ...Array.from({ length: 6 }, () => []),
  ]);
  const { api, get } = await serve(store);
  try {
    const byName = await get("/names?name=FLATBITS");
    assert.equal(byName.status, 200);
    assert.equal(byName.headers.get("cache-control"), "no-store");
    assert.equal(byName.headers.get("x-indexed-tip")?.split(":")[0], "11");
    assert.equal(byName.body.rule, "pins-name-fcfs/1");
    assert.equal(byName.body.keyVersion, "pins-name-key/1");
    assert.equal(byName.body.unicodeVersion, "17.0.0");
    assert.equal(byName.body.key, "flatbits");
    assert.equal(byName.body.keyHash, "4f2a5faf0bf7fdfa79ea88923ba9330011e69918af8c97cb7644227fd7ecd5d8");
    assert.equal(byName.body.status, "claimed");
    assert.equal(byName.body.firstClaimant.genesisId, `${T("h1")}i0`);
    assert.equal(byName.body.firstClaimant.confirmations, 11);
    assert.equal(byName.body.firstClaimant.final, true);
    assert.equal(byName.body.laterCount, 2);
    assert.deepEqual(byName.body.later.map((g: { genesisId: string }) => g.genesisId), [`${T("h2")}i0`, `${T("h3")}i0`]);
    assert.equal(byName.body.tip.height, 11);

    const hash = keyHash("flatbits");
    for (const path of [`/names?key=flatbits`, `/names?keyHash=${hash}`]) {
      const answer = await get(path);
      assert.equal(answer.status, 200, path);
      assert.equal(answer.body.firstClaimant.genesisId, `${T("h1")}i0`, path);
      assert.equal(answer.body.laterCount, 2, path);
    }
    // Later geneses can be paged with name, key and keyHash.
    for (const selector of ["name=Flatbits", "key=flatbits", `keyHash=${hash}`]) {
      const page = await get(`/names?${selector}&laterOffset=1&laterLimit=1`);
      assert.equal(page.status, 200, selector);
      assert.deepEqual(page.body.later.map((g: { genesisId: string }) => g.genesisId), [`${T("h3")}i0`], selector);
      assert.equal(page.body.laterCount, 2);
    }
    assert.equal((await get("/names?key=FLATBITS")).status, 400);
    assert.equal((await get("/names?key=flat%20bits")).status, 400);
    assert.equal((await get(`/names?keyHash=${hash.toUpperCase()}`)).status, 400);
    assert.equal((await get("/names?keyHash=abc")).status, 400);

    const unclaimed = await get("/names?name=Nobody");
    assert.equal(unclaimed.body.status, "unclaimed");
    assert.equal(unclaimed.body.firstClaimant, null);
    const unknownHash = await get(`/names?keyHash=${"0".repeat(64)}`);
    assert.equal(unknownHash.body.status, "unclaimed");
    const unkeyed = await get("/names?name=%20%C2%A0");
    assert.equal(unkeyed.body.status, "unkeyed");

    const first = await get(`/names?genesis=${T("h1")}i0`);
    assert.equal(first.status, 200);
    assert.equal(first.body.status, "first");
    assert.equal(first.body.name, "Flatbits");
    const later = await get(`/names?genesis=${T("h2")}i0`);
    assert.equal(later.body.status, "later");
    assert.equal(later.body.firstClaimant.genesisId, `${T("h1")}i0`);
    const blank = await get(`/names?genesis=${T("h5")}i0`);
    assert.equal(blank.body.status, "unkeyed");
    assert.equal((await get(`/names?genesis=${"1".repeat(64)}i0`)).status, 404);
    assert.equal((await get("/names?genesis=bad")).status, 400);

    const list = await get("/names");
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    assert.deepEqual(list.body.names.map((n: { key: string; laterCount: number }) => [n.key, n.laterCount]), [["flatbits", 2], ["other", 0]]);
    const paged = await get("/names?offset=1&limit=1");
    assert.deepEqual(paged.body.names.map((n: { key: string }) => n.key), ["other"]);

    for (const path of [
      "/names?foo=1", "/names?name=a&key=a", "/names?name=a&name=b", "/names?limit=0", "/names?limit=501", "/names?offset=-1",
      "/names?name=a&offset=1", "/names?laterOffset=1", "/names?name=%zz", "/names?name=%C3%28", "/names?name=%ED%A0%80",
      "/names?genesis=" + T("h1") + "i0&laterLimit=1", "/names?name=a&laterLimit=0", "/names?name=",
    ]) {
      if (path === "/names?name=") continue;
      assert.equal((await get(path)).status, 400, path);
    }
    const long = await get(`/names?name=${"a".repeat(2049)}`);
    assert.equal(long.status, 400);
    assert.match(long.body.error, /keyHash/);
    assert.equal((await get(`/names?name=${"a".repeat(2048)}`)).status, 200);
  } finally {
    await api.close();
    store.close();
  }
});

test("HTTP: finality needs 6 confirmations, and long names are cut in list answers", async () => {
  const longName = "L".repeat(70);
  const store = chain([[genesisTx("f1", { name: "Young" })], [genesisTx("f2", { name: longName })]]);
  const { api, get } = await serve(store);
  try {
    const young = await get("/names?name=young");
    assert.equal(young.body.firstClaimant.confirmations, 2);
    assert.equal(young.body.firstClaimant.final, false);
    const list = await get("/names");
    const row = list.body.names.find((n: { key: string }) => n.key.startsWith("l"));
    assert.equal(row.firstClaimant.name.length, 64);
    assert.equal(row.firstClaimant.nameCut, true);
    assert.equal(row.keyCut, true);
    const one = await get(`/names?genesis=${T("f2")}i0`);
    assert.equal(one.body.name.length, 70);
    assert.equal(one.body.key.length, 70);
  } finally {
    await api.close();
    store.close();
  }
  for (let extra = 0; extra < 4; extra += 1) void extra;
  assert.equal(nameKey("Young"), "young");
});

