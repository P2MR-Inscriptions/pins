// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { startApi } from "./api.ts";
import { answerNames } from "./names-api.ts";
import { keyHash, nameKey } from "./name-key.ts";
import { buildRegistry, registryKeeper, registryOf, statusOf, validGenesis, NAME_ACTIVATION_HEIGHT } from "./names.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEY, T, block, cbor, genesisMetadata, genesisTx, multiGenesisTx, type Cbor } from "./names-fixture.ts";
import { buildEnvelope, contentTypeField, metadataField } from "../inscriber/script.ts";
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
    // The activity history adds its own table; the names view adds none.
    assert.deepEqual(tables.filter((name) => !name.startsWith("sqlite_")), ["activity", "blocks", "inscriptions", "meta", "outputs", "undo"]);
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
  assert.equal(nameKey("Young"), "young");
});


test("validity: supply 1 and first 0 are valid; a null reserve, a null group and a null field 5 are not, and do not throw", () => {
  const reserve = (groups: Cbor): Cbor => ({ map: [["groups", groups], ["extra", 0]] });
  const cases: { label: string; tx: ReturnType<typeof genesisTx>; valid: boolean }[] = [
    { label: "supply 1", tx: genesisTx("b-s1", { entries: base({ supply: 1 }) }), valid: true },
    { label: "first 0", tx: genesisTx("b-f0", { entries: base({ first: 0 }) }), valid: true },
    { label: "reserve null", tx: genesisTx("b-rn", { entries: [...base(), ["reserve", { raw: Uint8Array.of(0xf6) }]] }), valid: false },
    { label: "reserve group null", tx: genesisTx("b-gn", { entries: [...base(), ["reserve", reserve([{ map: [["trait_type", "a"], ["value", "b"], ["count", 1]] }, { raw: Uint8Array.of(0xf6) }])]] }), valid: false },
    { label: "field 5 null", tx: genesisTx("b-mn", { rawMetadata: Uint8Array.of(0xf6) }), valid: false },
    { label: "ok", tx: genesisTx("b-ok"), valid: true },
  ];
  const store = new Store(":memory:");
  cases.forEach((c, i) => store.commit(block(i + 1, "a", [c.tx])));
  const found = new Set(registryOf(store).geneses.map((g) => g.height));
  assert.deepEqual(cases.map((c, i) => `${c.label}=${found.has(i + 1)}`), cases.map((c) => `${c.label}=${c.valid}`));
  store.close();
});

test("chain order compares the height first, then the transaction position, then the envelope index", () => {
  const plain = (n: number) => ({
    txid: T(`plain ${n}`),
    inputs: [{ prevTxid: T(`plain funding ${n}`), prevVout: 0, value: 1000n }],
    outputs: [{ value: 1000n, script: Uint8Array.of(0x51) }],
  });
  // Height decides even when the earlier block has the higher transaction position.
  const store = new Store(":memory:");
  store.commit(block(1, "a", [plain(1), genesisTx("o1", { name: "Seq" })]));
  store.commit(block(2, "a", [genesisTx("o2", { name: "seq" })]));
  store.commit(block(3, "a", [plain(3), genesisTx("o3", { name: "SEQ" })]));
  assert.deepEqual(registryOf(store).geneses.map((g) => `${g.height}/${g.txIndex}`), ["1/2", "2/1", "3/2"]);
  assert.equal(registryOf(store).byKey.get("seq")?.[0]?.genesisId, `${T("o1")}i0`);
  store.close();

  // In one block, the transaction position decides even when the earlier transaction has the higher envelope index.
  const same = new Store(":memory:");
  same.commit(block(1, "a", [multiGenesisTx("m1", [{ name: "Pos" }, { name: "other" }]), genesisTx("m2", { name: "pos" })]));
  const list = registryOf(same).geneses;
  assert.deepEqual(list.map((g) => `${g.txIndex}/${g.inscriptionIndex}`), ["1/0", "1/1", "2/0"]);
  assert.equal(registryOf(same).byKey.get("pos")?.[0]?.genesisId, `${T("m1")}i0`);
  same.close();
});

/** A raw HTTP/1.1 GET over a socket, so that bytes that fetch or node:http would refuse or encode are sent as they are. */
async function rawGet(base: string, path: string): Promise<{ status: number; body: any }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(Buffer.from(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`, "latin1"));
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf("\r\n\r\n");
      const headers = raw.subarray(0, split).toString("latin1");
      let body = raw.subarray(split + 4);
      if (/transfer-encoding:\s*chunked/i.test(headers)) {
        const parts: Buffer[] = [];
        let at = 0;
        for (;;) {
          const end = body.indexOf("\r\n", at);
          const size = parseInt(body.subarray(at, end).toString("latin1"), 16);
          if (!size) break;
          parts.push(body.subarray(end + 2, end + 2 + size));
          at = end + 2 + size + 2;
        }
        body = Buffer.concat(parts);
      }
      const text = body.toString("utf8");
      resolve({ status: Number(headers.split(" ")[1]), body: text ? JSON.parse(text) : null });
    });
  });
}

test("HTTP: boundaries of finality, cutting, limits, target size, and the accepted ASCII bytes", async () => {
  const exact = "E".repeat(64);
  const over = "F".repeat(65);
  // Height 1 holds the genesis, so at tip height h it has h confirmations.
  const store = chain([[genesisTx("c1", { name: "Six" })], [genesisTx("c2", { name: exact })], [genesisTx("c3", { name: over })], [], []]);
  const { api, get } = await serve(store);
  try {
    const five = await get("/names?name=six");
    assert.equal(five.body.firstClaimant.confirmations, 5);
    assert.equal(five.body.firstClaimant.final, false);
    store.commit(block(6, "a", []));
    const six = await get("/names?name=six");
    assert.equal(six.body.firstClaimant.confirmations, 6);
    assert.equal(six.body.firstClaimant.final, true);

    const list = await get("/names");
    const rowE = list.body.names.find((n: { key: string }) => n.key === exact.toLowerCase());
    assert.equal(rowE.firstClaimant.name.length, 64);
    assert.equal(rowE.firstClaimant.nameCut, false);
    assert.equal(rowE.keyCut, false);
    const rowF = list.body.names.find((n: { key: string }) => n.key === over.toLowerCase().slice(0, 64));
    assert.equal(rowF.firstClaimant.name.length, 64);
    assert.equal(rowF.firstClaimant.nameCut, true);

    assert.equal((await get("/names?limit=500")).status, 200);
    assert.equal((await get("/names?limit=1")).status, 200);
    assert.equal((await get("/names?name=six&laterLimit=500")).status, 200);
    assert.equal((await get("/names?name=six&laterLimit=501")).status, 400);

    // "!" (0x21) and "~" (0x7E) are printable ASCII and are accepted as they are.
    for (const path of ["/names?name=!", "/names?name=~", "/names?name=a!b~c"]) {
      const answer = await rawGet(api.url, path);
      assert.equal(answer.status, 200, path);
    }
    // A space (0x20), DEL (0x7F) and a raw non-ASCII byte are refused.
    for (const path of ["/names?name=a b", "/names?name=a\x7fb", "/names?name=\xe9"]) {
      const answer = await rawGet(api.url, path);
      assert.equal(answer.status, 400, JSON.stringify(path));
    }

    // The request target may be exactly 8,192 bytes, and not one more.
    // A target of exactly 8,192 bytes is not refused for its size: an unknown parameter of that length is refused as unknown.
    const unknownAt = (bytes: number) => `/names?${"z".repeat(bytes - "/names?=".length)}=`;
    const atLimit = await get(unknownAt(8192));
    assert.equal(atLimit.status, 400);
    assert.match(atLimit.body.error, /^unknown query parameter/);
    const prefix = "/names?name=";
    const tooLong = await get(prefix + "a".repeat(8193 - prefix.length));
    assert.equal(tooLong.status, 400);
    assert.match(tooLong.body.error, /keyHash/);

    // Only the path /names is the names route.
    assert.equal((await get("/namesx")).status, 404);
    assert.equal((await get("/names/")).status, 404);

    // A genesis that is the first claimant names itself; an unkeyed genesis names no first claimant.
    const first = await get(`/names?genesis=${T("c1")}i0`);
    assert.equal(first.body.status, "first");
  } finally {
    await api.close();
    store.close();
  }
});

test("HTTP: firstClaimant of a genesis is itself when first, the first claimant when later, and null when unkeyed", async () => {
  const store = chain([
    [genesisTx("p1", { name: "Peer" })],
    [genesisTx("p2", { name: "peer", v2: true })],
    [genesisTx("p3", { name: " " })],
  ]);
  const { api, get } = await serve(store);
  try {
    const first = await get(`/names?genesis=${T("p1")}i0`);
    assert.equal(first.body.status, "first");
    assert.equal(first.body.firstClaimant.genesisId, `${T("p1")}i0`);
    const later = await get(`/names?genesis=${T("p2")}i0`);
    assert.equal(later.body.status, "later");
    assert.equal(later.body.firstClaimant.genesisId, `${T("p1")}i0`);
    const blank = await get(`/names?genesis=${T("p3")}i0`);
    assert.equal(blank.body.status, "unkeyed");
    assert.equal(blank.body.firstClaimant, null);
  } finally {
    await api.close();
    store.close();
  }
});

test("a request target with a raw space, DEL or non-ASCII byte is refused with 400 by the names route itself", async () => {
  const store = chain([[genesisTx("raw1", { name: "Raw" })]]);
  try {
    assert.equal((await answerNames(store, "/names?name=!")).status, 200);
    assert.equal((await answerNames(store, "/names?name=~")).status, 200);
    for (const target of ["/names?name=a b", "/names?name=a\x7fb", "/names?name=\xe9", "/names?name=a\tb"]) {
      const answer = await answerNames(store, target);
      assert.equal(answer.status, 400, JSON.stringify(target));
    }
  } finally {
    store.close();
  }
});

test("HTTP: a query parameter without = is refused with 400 and no-store", async () => {
  const store = chain([[genesisTx("noeq", { name: "NoEquals" })]]);
  const { api, get } = await serve(store);
  try {
    const bare = await get("/names?name");
    assert.equal(bare.status, 400);
    assert.equal(bare.headers.get("cache-control"), "no-store");
    assert.match(bare.body.error, /without =/);
    for (const path of ["/names?foo", "/names?limit", "/names?offset", "/names?key", "/names?keyHash", "/names?genesis", "/names?name&key=a", "/names?name=a&laterLimit"]) {
      const answer = await get(path);
      assert.equal(answer.status, 400, path);
      assert.equal(answer.headers.get("cache-control"), "no-store", path);
    }
    // The same parameter with "=" and an empty value is a lookup of the empty name, not a missing "=".
    const empty = await get("/names?name=");
    assert.equal(empty.status, 200);
    assert.equal(empty.body.status, "unkeyed");
  } finally {
    await api.close();
    store.close();
  }
});

// ---- Chain vectors, cache, edge cases ----

type JsonBlock = { height: number; hash: string; subsidy: string; txs: { txid: string; inputs: Record<string, unknown>[]; outputs: { value: string; script_hex: string }[] }[] };
type VectorCase = {
  name: string;
  network: "regtest" | "mainnet";
  blocks: Record<string, JsonBlock>;
  mempool?: Record<string, unknown>;
  steps: ({ connect: string } | { disconnect: true } | { mempool: string })[];
  expected: { tip: unknown; geneses: { genesisId: string; name: string; status: string; location: string | null }[]; firstClaimants: string[] };
};
const fromHexBytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "hex"));
function vectorBlock(b: JsonBlock): ChainBlock {
  return {
    height: b.height,
    hash: b.hash,
    subsidy: BigInt(b.subsidy),
    txs: b.txs.map((tx) => ({
      txid: tx.txid,
      inputs: tx.inputs.map((input) => {
        if (input.coinbase) return { coinbase: true, value: 0n };
        const [prevTxid, vout] = String(input.prevout).split(":");
        return { prevTxid, prevVout: Number(vout), value: BigInt(String(input.value)), ...(input.leaf_script_hex ? { leafScript: fromHexBytes(String(input.leaf_script_hex)) } : {}) };
      }),
      outputs: tx.outputs.map((o) => ({ value: BigInt(o.value), script: fromHexBytes(o.script_hex) })),
    })),
  };
}

test("chain vectors: every case of docs/specs/vectors/regtest/name-claims.json gives its expected registry", async () => {
  const file = JSON.parse(readFileSync(new URL("../../docs/specs/vectors/regtest/name-claims.json", import.meta.url), "utf8")) as { cases: VectorCase[] };
  assert.ok(file.cases.length >= 16, "cases: " + file.cases.length);
  const { collectionView } = await import("./collection.ts");
  for (const c of file.cases) {
    const store = new Store(":memory:", { network: c.network });
    try {
      for (const step of c.steps) {
        if ("connect" in step) store.commit(vectorBlock(c.blocks[step.connect]));
        else if ("disconnect" in step) store.disconnect();
        // A mempool transaction is never committed: the registry reads only the active chain.
      }
      const registry = registryOf(store);
      const places = new Map(store.selectInscriptions({}).map((item) => [item.id, item.location.state as string]));
      const got = registry.geneses.map((gn) => ({ genesisId: gn.genesisId, name: gn.name, status: statusOf(registry, gn), location: places.get(gn.genesisId) ?? null }));
      assert.deepEqual(got, c.expected.geneses.map((e) => ({ genesisId: e.genesisId, name: e.name, status: e.status, location: e.location })), c.name);
      assert.deepEqual(registry.firstClaimants.map((gn) => gn.genesisId), c.expected.firstClaimants, c.name);
      assert.deepEqual(registry.tip, c.expected.tip, c.name);
      for (const tx of Object.values(c.mempool ?? {})) {
        const id = (tx as { txid: string }).txid + "i0";
        assert.equal(registry.byId.has(id), false, c.name + ": mempool genesis " + id);
      }
      if (c.name.startsWith("closed")) {
        const tip = store.tip()!;
        const view = await collectionView(store.indexer, { tipHeight: tip.height, blockHash: () => null });
        const closedId = c.expected.geneses.find((e) => e.name === "Closed")!.genesisId;
        assert.equal(view.genesisId, closedId);
        assert.ok(view.closingId, "the closing P2MR Inscription is recognized");
        const locations = Object.fromEntries(c.expected.geneses.map((e) => [e.name, e.location]));
        assert.equal(locations.Burned, "burned");
        assert.equal(locations.Lost, "lost");
        assert.equal(locations.Unbound, "unbound");
      }
    } finally {
      store.close();
    }
  }
});

test("closed, burned, lost, unbound and transferred geneses stay first claimants", async () => {
  const file = JSON.parse(readFileSync(new URL("../../docs/specs/vectors/regtest/name-claims.json", import.meta.url), "utf8")) as { cases: VectorCase[] };
  const c = file.cases.find((x) => x.name.startsWith("closed"))!;
  const store = new Store(":memory:");
  try {
    for (const step of c.steps) if ("connect" in step) store.commit(vectorBlock(c.blocks[step.connect]));
    const registry = registryOf(store);
    for (const name of ["Closed", "Burned", "Lost", "Unbound", "Moved2"]) {
      const list = registry.byKey.get(nameKey(name)) ?? [];
      assert.equal(list.length, 2, name);
      assert.equal(list[0].name, name);
      assert.equal(statusOf(registry, list[0]), "first", name);
      assert.equal(statusOf(registry, list[1]), "later", name);
    }
    const { api, get } = await serve(store);
    try {
      for (const name of ["closed", "burned", "lost", "unbound", "moved2"]) {
        const answer = await get("/names?name=" + name);
        assert.equal(answer.body.status, "claimed", name);
        assert.equal(answer.body.laterCount, 1, name);
      }
    } finally {
      await api.close();
    }
  } finally {
    store.close();
  }
});

test("a genesis only in the mempool makes no claim", () => {
  // The store holds only committed blocks. A reveal that is not in a committed block is not stored, so it is not in the registry.
  const store = chain([[genesisTx("mp1", { name: "Pool" })]]);
  const unconfirmed = genesisTx("mp2", { name: "pool" });
  assert.equal(store.selectInscriptions({}).some((item) => item.txid === unconfirmed.txid), false);
  assert.deepEqual(registryOf(store).geneses.map((gn) => gn.name), ["Pool"]);
  // Once it is confirmed in the next block, it is a later genesis.
  store.commit(block(2, "a", [unconfirmed]));
  const list = registryOf(store).byKey.get("pool") ?? [];
  assert.deepEqual(list.map((gn) => gn.name), ["Pool", "pool"]);
  store.close();
});

test("1,000 geneses with one name: the first is the first claimant, 999 are later, and later geneses are paged", async () => {
  const store = new Store(":memory:");
  for (let b = 0; b < 10; b += 1) {
    store.commit(block(b + 1, "a", Array.from({ length: 100 }, (_, i) => genesisTx("k" + (b * 100 + i), { name: (b * 100 + i) % 2 ? "MANY" : "many" }))));
  }
  const registry = registryOf(store);
  const list = registry.byKey.get("many") ?? [];
  assert.equal(list.length, 1000);
  assert.equal(list[0].genesisId, T("k0") + "i0");
  assert.equal(registry.firstClaimants.length, 1);
  const { api, get } = await serve(store);
  try {
    const first = await get("/names?name=Many");
    assert.equal(first.body.laterCount, 999);
    assert.equal(first.body.later.length, 100);
    // The later geneses start after the first claimant, so laterOffset 998 is the last of the 999.
    const page = await get("/names?key=many&laterOffset=998&laterLimit=5");
    assert.deepEqual(page.body.later.map((gn: { genesisId: string }) => gn.genesisId), [T("k999") + "i0"]);
    const all = await get("/names?keyHash=" + keyHash("many") + "&laterOffset=0&laterLimit=500");
    assert.equal(all.body.later.length, 500);
    const names = await get("/names");
    assert.equal(names.body.total, 1);
  } finally {
    await api.close();
    store.close();
  }
});

test("a very long name with a long run of combining marks in descending class order is keyed correctly and quickly", async () => {
  const long = "a" + "\u0300".repeat(64000) + "\u0316".repeat(64000);
  const swapped = "a" + "\u0316".repeat(64000) + "\u0300".repeat(64000);
  const started = performance.now();
  const key = nameKey(long);
  const elapsed = performance.now() - started;
  console.log("# long combining-mark name: " + long.length + " code points, nameKey " + elapsed.toFixed(1) + " ms");
  assert.ok(elapsed < 2000, "nameKey took " + elapsed.toFixed(1) + " ms");
  assert.equal(key, nameKey(swapped));
  assert.equal(nameKey(key), key);
  const store = chain([[genesisTx("lm1", { name: long })], [genesisTx("lm2", { name: swapped })]]);
  const { api, get } = await serve(store);
  try {
    const t0 = performance.now();
    const answer = await get("/names?keyHash=" + keyHash(key));
    const ms = performance.now() - t0;
    console.log("# GET /names with the long combining-mark genesis: " + ms.toFixed(1) + " ms");
    assert.equal(answer.status, 200);
    assert.equal(answer.body.status, "claimed");
    assert.equal(answer.body.laterCount, 1);
    assert.ok(ms < 5000, "GET /names took " + ms.toFixed(1) + " ms");
  } finally {
    await api.close();
    store.close();
  }
});

test("validity: an empty issuer text with a reveal leaf that binds no key is refused", () => {
  const entries = base({ issuer: "" });
  const noKey = genesisTx("nk", { entries });
  // The leaf is the envelope alone, without the key push and its check.
  const envelopeOnly = { ...noKey, inputs: noKey.inputs.map((input) => ({ ...input, leafScript: buildEnvelope(
    [contentTypeField("application/json"), metadataField(genesisMetadata({ entries }))],
    new TextEncoder().encode("{marker}\n"),
  ) })) };
  const good = genesisTx("nk-ok", { entries: base({ issuer: "" }), key: KEY });
  const store = chain([[envelopeOnly], [good], [genesisTx("nk-ok2", { name: "Other" })]]);
  const rows = store.selectInscriptions({ order: "created" });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].leafIssuer, "");
  assert.equal(validGenesis(rows[0]), null);
  assert.equal(validGenesis(rows[1]), null, "an empty issuer is refused even when the leaf binds a key");
  assert.deepEqual(registryOf(store).geneses.map((gn) => gn.name), ["Other"]);
  store.close();
});

test("activation heights: 161,948 on mainnet, 0 on testnet4 and regtest; mainnet geneses at 161,947 and 161,948", () => {
  assert.deepEqual({ ...NAME_ACTIVATION_HEIGHT }, { mainnet: 161948, testnet4: 0, regtest: 0 });
  const store = new Store(":memory:", { network: "mainnet" });
  store.commit(block(161947, "a", [genesisTx("mh1", { name: "Before" })]));
  store.commit(block(161948, "a", [genesisTx("mh2", { name: "before" }), genesisTx("mh3", { name: "At" })]));
  const registry = registryOf(store);
  assert.equal(registry.activationHeight, 161948);
  assert.deepEqual(registry.geneses.map((gn) => gn.name + "@" + gn.height), ["before@161948", "At@161948"]);
  assert.equal(registry.byKey.get("before")?.[0]?.genesisId, T("mh2") + "i0");
  store.close();
  for (const network of ["testnet4", "regtest"] as const) {
    const other = new Store(":memory:", { network });
    other.commit(block(1, "a", [genesisTx("th1", { name: "Early" })]));
    assert.deepEqual(registryOf(other).geneses.map((gn) => gn.name), ["Early"], network);
    other.close();
  }
});

test("GET /names: the registry is kept per tip, a reorg to the same height drops it, and invalid parameters do not build it", async () => {
  const store = new Store(":memory:");
  store.commit(block(1, "a", [genesisTx("cc1", { name: "Cache" })]));
  store.commit(block(2, "a", [genesisTx("cc2", { name: "Second" })]));
  const keeper = registryKeeper(store);
  try {
    // Invalid requests are refused before the registry is built.
    for (const target of ["/names?limit=0", "/names?foo=1", "/names?name", "/names?key=CACHE", "/names?name=a&key=a", "/names?genesis=bad", "/names?offset=-1", "/names?laterLimit=1"]) {
      const answer = await answerNames(store, target, keeper);
      assert.equal(answer.status, 400, target);
    }
    assert.equal(keeper.builds(), 0);
    const a = await answerNames(store, "/names", keeper);
    assert.equal(a.status, 200);
    assert.equal(keeper.builds(), 1);
    for (let i = 0; i < 5; i += 1) await answerNames(store, "/names?name=cache", keeper);
    await answerNames(store, "/names?genesis=" + T("cc1") + "i0", keeper);
    assert.equal(keeper.builds(), 1, "repeated requests at the same tip hit the cache");
    // A new block is a new tip.
    store.commit(block(3, "a", [genesisTx("cc3", { name: "Third" })]));
    const b = await answerNames(store, "/names", keeper);
    assert.equal((b.body as { total: number }).total, 3);
    assert.equal(keeper.builds(), 2);
    // A reorg to the same height, with another block hash: branch b has "cache" (v2) first, then "Cache".
    store.disconnect();
    store.disconnect();
    store.disconnect();
    store.commit(block(1, "b", [genesisTx("cc4", { name: "cache", v2: true })]));
    store.commit(block(2, "b", [genesisTx("cc5", { name: "Cache" })]));
    store.commit(block(3, "b", []));
    assert.equal(store.tip()!.height, 3);
    const c = await answerNames(store, "/names?name=CACHE", keeper);
    assert.equal(keeper.builds(), 3, "a reorg to the same height invalidates the cache");
    const body = c.body as { firstClaimant: { genesisId: string }; laterCount: number; tip: { hash: string } };
    assert.equal(body.firstClaimant.genesisId, T("cc4") + "i0");
    assert.equal(body.laterCount, 1);
    assert.equal(body.tip.hash, store.tip()!.hash);
    const list = await answerNames(store, "/names", keeper);
    assert.equal((list.body as { total: number }).total, 1);
    // The same through HTTP, on the server's own keeper.
    const { api, get } = await serve(store);
    try {
      assert.equal((await get("/names?name=cache")).body.firstClaimant.genesisId, T("cc4") + "i0");
      store.disconnect();
      store.disconnect();
      store.disconnect();
      store.commit(block(1, "c", [genesisTx("cc6", { name: "CACHE" })]));
      store.commit(block(2, "c", []));
      store.commit(block(3, "c", []));
      const again = await get("/names?name=cache");
      assert.equal(again.body.firstClaimant.genesisId, T("cc6") + "i0");
      assert.equal(again.body.laterCount, 0);
    } finally {
      await api.close();
    }
  } finally {
    store.close();
  }
});

test("GET /names: a lookup returns the input as given in query", async () => {
  const store = chain([[genesisTx("q1", { name: "Flatbits" })], [genesisTx("q2", { name: "Q".repeat(70) })]]);
  const { api, get } = await serve(store);
  try {
    const byName = await get("/names?name=FLATBITS");
    assert.equal(byName.body.query, "FLATBITS");
    assert.equal(byName.body.name, undefined);
    const byKey = await get("/names?key=" + "q".repeat(70));
    assert.equal(byKey.body.query, "q".repeat(70), "the echo is not replaced by the cut key");
    assert.equal(byKey.body.key.length, 64);
    assert.equal(byKey.body.keyCut, true);
    const byHash = await get("/names?keyHash=" + keyHash("flatbits"));
    assert.equal(byHash.body.query, keyHash("flatbits"));
    const unknown = await get("/names?keyHash=" + "0".repeat(64));
    assert.equal(unknown.body.query, "0".repeat(64));
    const list = await get("/names");
    assert.equal(list.body.query, undefined);
  } finally {
    await api.close();
    store.close();
  }
});

test("the registry reads the same geneses from application/json rows as from every row with metadata", () => {
  const store = chain([
    [genesisTx("f1", { name: "Filter" }), genesisTx("f2", { name: "Text", contentType: "text/plain" })],
    [genesisTx("f3", { name: "filter", contentType: "application/json;charset=utf-8" }), genesisTx("f4", { name: "filter", v2: true })],
  ]);
  const all = store.selectInscriptions({ hasMetadata: true });
  const tip = store.tip()!;
  const reference = buildRegistry(all, 0, { height: tip.height, hash: tip.hash });
  assert.deepEqual(registryOf(store).geneses, reference.geneses);
  assert.deepEqual(registryOf(store).geneses.map((gn) => gn.name), ["Filter", "filter"]);
  store.close();
});
