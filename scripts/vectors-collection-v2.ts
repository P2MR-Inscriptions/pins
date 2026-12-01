// SPDX-License-Identifier: Apache-2.0

/**
 * Vectors for a pins-collection/2 genesis (PINS-5 §3.1, §5.4, §9.1): the leaf that commits the
 * content type, the genesis map, and the authenticity of items that each carry their own content
 * type. The item bodies are raw bytes and are hashed as they are inscribed.
 */
import { createHash } from "node:crypto";
import { canonicalMetadataCbor, encodeCbor } from "../packages/collection/canonical.mjs";
import { COLLECTION_SCHEMA_V2, LAUNCH_COLLECTION_SCHEMA } from "../packages/inscriber/price.ts";
import { collectionView } from "../packages/indexer/collection.ts";
import { Indexer, bodyFacts, type Inscription } from "../packages/indexer/pins.ts";
import { leafHash, leafHashV2, leafListRoot } from "../packages/protocol/merkle.mjs";

type Json = Record<string, unknown>;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha256 = (bytes: Uint8Array): Buffer => createHash("sha256").update(bytes).digest();
const u32 = (n: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};

const ISSUER = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const COMMITMENT = "ef".repeat(32);

// Small files of eight content types. The images are 2 by 2 pixels. The PNG is written with
// deflate level 1, so it is not the canonical PNG of PINS-4 §5: no rule here asks for one.
const ITEMS: { type: string; body: Uint8Array }[] = [
  { type: "image/png", body: Buffer.from("89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d240000001649444154780163bca3a1f19f01089840844f8f06030024c0032f85313c1d0000000049454e44ae426082", "hex") },
  { type: "image/jpeg", body: Buffer.from("ffd8ffe000104a46494600010100000100010000ffdb004300100b0c0e0c0a100e0d0e1211101318281a181616183123251d283a333d3c3933383740485c4e404457453738506d51575f626768673e4d71797064785c656763ffdb0043011112121815182f1a1a2f634238426363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363636363ffc00011080002000203012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffda000c03010002110311003f008e34431a92abd076a28a2b88e99fc4cfffd9", "hex") },
  { type: "image/gif", body: Buffer.from("47494638376102000200810000dc282828b4500000000000002c00000000020002000008060001080c1010003b", "hex") },
  { type: "image/webp", body: Buffer.from("5249464622000000574542505650384c150000002f014000000f7014c633711765fec3c10844f43f0400", "hex") },
  { type: "image/svg+xml", body: text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect width="2" height="2" fill="#dc2828"/></svg>\n') },
  { type: "text/plain;charset=utf-8", body: text("Item six is a line of text.\n") },
  { type: "application/json", body: text('{"item":7}\n') },
  { type: "text/html;charset=utf-8", body: text("<!doctype html><title>8</title><p>Item eight</p>\n") },
];
const SUPPLY = ITEMS.length;

const metadataOf = (number: number): Uint8Array =>
  canonicalMetadataCbor({ meta: { name: `Item#${number}`, attributes: [{ trait_type: "Kind", value: ITEMS[number - 1].type.split("/")[0] }] } });
const leafOf = (number: number): Buffer => leafHashV2(number, text(ITEMS[number - 1].type), ITEMS[number - 1].body, metadataOf(number));

const LEAF_LIST = Buffer.concat(ITEMS.map((_, index) => leafOf(index + 1)));
const ROOT = leafListRoot(LEAF_LIST) as string;
// The same items folded with the pins-collection/1 leaf: a leaf list of the other kind.
const LEAF_LIST_V1 = Buffer.concat(ITEMS.map((entry, index) => leafHash(index + 1, entry.body, metadataOf(index + 1))));
const ROOT_V1 = leafListRoot(LEAF_LIST_V1) as string;

const baseGenesis = { schema: COLLECTION_SCHEMA_V2, name: "Example", supply: SUPPLY, first: 1, name_prefix: "Item#", root: ROOT, issuer: ISSUER };

// ---------------------------------------------------------------- TV5-8: the leaf

function leafVectors(): Json {
  const metadata = metadataOf(1);
  const ok = (name: string, number: number, contentType: Uint8Array, body: Uint8Array, meta: Uint8Array) => ({
    name,
    number,
    content_type_hex: hex(contentType),
    body_hex: hex(body),
    metadata_hex: hex(meta),
    content_type_sha256: hex(sha256(contentType)),
    body_sha256: hex(sha256(body)),
    metadata_sha256: hex(sha256(meta)),
    preimage_hex: hex(Buffer.concat([u32(number), sha256(contentType), sha256(body), sha256(meta)])),
    leaf: hex(leafHashV2(number, contentType, body, meta)),
    leaf_pins_collection_1: hex(leafHash(number, body, meta)),
  });
  const rejected = (name: string, number: number) => {
    let refused = false;
    try {
      leafHashV2(number, new Uint8Array(), new Uint8Array(), new Uint8Array());
    } catch {
      refused = true;
    }
    if (!refused) throw new Error(`leaf of number ${number} was not refused`);
    return { name, number, error: true };
  };
  const cases = [
    ok("PNG item", 1, text("image/png"), ITEMS[0].body, metadata),
    ok("the same bytes as text: another leaf", 1, text("text/plain"), ITEMS[0].body, metadata),
    ok("a content type with parameters", 6, text(ITEMS[5].type), ITEMS[5].body, metadataOf(6)),
    ok("content type bytes that are not UTF-8", 2, Uint8Array.of(0x69, 0x6d, 0x61, 0x67, 0x65, 0x2f, 0xff), Uint8Array.of(0x42), new Uint8Array()),
    ok("empty content type, empty body, empty metadata", 0, new Uint8Array(), new Uint8Array(), new Uint8Array()),
    ok("largest number", 4294967295, text("image/gif"), ITEMS[2].body, metadata),
    rejected("number -1", -1),
    rejected("number 4294967296", 4294967296),
  ];
  for (const entry of cases) {
    if ("leaf_pins_collection_1" in entry && entry.leaf === entry.leaf_pins_collection_1) throw new Error("a pins-collection/2 leaf equals a pins-collection/1 leaf");
  }
  return {
    description: "Leaf of one item of a pins-collection/2 genesis, PINS-5 §5.4: SHA256(u32be(number) || SHA256(content_type) || SHA256(body) || SHA256(metadata)), a 100-byte preimage. `content_type` is the raw bytes of the first field 1 value, `body` the inscribed body and `metadata` the inscribed field 5 bytes, each exactly as inscribed. `leaf_pins_collection_1` is the leaf of PINS-5 §5.1 over the same body and metadata, for comparison: the two never match, and a 100-byte leaf preimage is never a 68-byte leaf preimage or a 64-byte node preimage. The empty content type has a leaf, but such an item is never authentic (PINS-5 §9.1). A number outside 0 to 4294967295 has no leaf.",
    spec: "PINS-5 §5.4",
    cases,
  };
}

// ---------------------------------------------------------------- shared chain building

type Spec = {
  label: string; height: number; index?: number; n?: number; txid?: string; issuer?: string;
  fields?: { tag: number; value: Uint8Array }[]; contentType?: string; body: Uint8Array; metadata: Uint8Array | null; flags?: string[];
};

const idOf = (label: string): string => `${createHash("sha256").update(label).digest("hex")}i0`;
const genesisTx = "aa".repeat(32);

function inscription(spec: Spec, number: number): Inscription {
  const fields = spec.fields ?? [
    ...(spec.contentType !== undefined ? [{ tag: 1, value: text(spec.contentType) }] : []),
    ...(spec.metadata ? [{ tag: 5, value: spec.metadata }] : []),
  ];
  const first = fields.find((entry) => entry.tag === 1);
  return {
    id: idOf(spec.label), txid: spec.txid ?? idOf(spec.label).slice(0, 64), n: spec.n ?? 0, number,
    location: { state: "unbound" }, flags: spec.flags ?? [],
    contentType: first ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(first.value) : "",
    ...bodyFacts(spec.body), metadata: spec.metadata, fields: fields.map((entry) => ({ tag: entry.tag, value: hex(entry.value) })),
    createdHeight: spec.height, createdIndex: spec.index ?? 0, locationHeight: spec.height,
    leafIssuer: spec.issuer ?? ISSUER, ownerScript: "", ownerAddress: "",
  };
}

function genesisSpec(map: Record<string, unknown>, extra: Partial<Spec> = {}): Spec {
  return { label: "genesis", height: 10, index: 1, txid: genesisTx, contentType: "application/json", body: text("{}\n"), metadata: encodeCbor(map), ...extra };
}
const listSpec = (body: Buffer = LEAF_LIST): Spec => ({ label: "leaf list", height: 10, index: 1, n: 1, txid: genesisTx, contentType: "application/octet-stream", body, metadata: null });
const item = (number: number, height = 11, extra: Partial<Spec> = {}): Spec => ({
  label: `item ${number}${extra.label ?? ""}`, height, contentType: ITEMS[number - 1].type, body: ITEMS[number - 1].body, metadata: metadataOf(number), ...extra,
});
const allItems = (): Spec[] => ITEMS.map((_, index) => item(index + 1, 11 + Math.floor(index / 4)));

function closingField(): Uint8Array {
  return Buffer.concat([
    Buffer.from([0xa3]), encodeCbor("schema"), encodeCbor("pins-close/1"),
    encodeCbor("root"), Buffer.from([0x58, 0x20]), Buffer.from(ROOT, "hex"),
    encodeCbor("count"), encodeCbor(SUPPLY),
  ]);
}

async function view(specs: Spec[], schema: string) {
  const indexer = new Indexer("mainnet", { schema });
  specs.forEach((spec, index) => indexer.inscriptions.set(idOf(spec.label), inscription(spec, index)));
  return collectionView(indexer, { tipHeight: 30, blockHash: () => null });
}

const specJson = (spec: Spec, index: number) => {
  const built = inscription(spec, index);
  return {
    label: spec.label,
    id: built.id,
    order: index,
    created_height: spec.height,
    created_index: spec.index ?? 0,
    reveal_key: spec.issuer ?? ISSUER,
    fields: built.fields,
    flags: built.flags,
    body_hex: hex(spec.body),
  };
};

// ---------------------------------------------------------------- TV5-9: the genesis

async function genesisVectors(): Promise<Json> {
  const read = async (name: string, map: Record<string, unknown>, expected: { v2: boolean; v1: boolean }) => {
    const specs = [genesisSpec(map), listSpec()];
    const v2 = (await view(specs, COLLECTION_SCHEMA_V2)).status === "present";
    const v1 = (await view(specs, LAUNCH_COLLECTION_SCHEMA)).status === "present";
    if (v2 !== expected.v2 || v1 !== expected.v1) throw new Error(`${name}: read as v2 ${v2}, as v1 ${v1}`);
    return { name, field5_hex: hex(encodeCbor(map)), genesis_pins_collection_2: v2, genesis_pins_collection_1: v1 };
  };
  const without = (key: string) => Object.fromEntries(Object.entries(baseGenesis).filter(([name]) => name !== key));
  const reserve = { groups: [{ trait_type: "Kind", value: "image", count: 1 }], extra: 1 };
  const v1Map = { schema: LAUNCH_COLLECTION_SCHEMA, name: "Example", supply: SUPPLY, first: 1, name_prefix: "Item#", root: ROOT, issuer: ISSUER, item_type: "image/png" };
  return {
    description: "Genesis of a pins-collection/2 collection, PINS-5 §3.1. Field 5 is a CBOR map with the keys schema, name, supply, first, name_prefix, root, issuer, in this order, then sale_commitment when the collection declares a sale, then reserve when it declares one. There is no item_type. `genesis_pins_collection_2` says whether a reader of pins-collection/2 takes the P2MR Inscription as the genesis, and `genesis_pins_collection_1` whether a reader of pins-collection/1 does: no map is a genesis for both.",
    spec: "PINS-5 §3.1",
    cases: [
      await read("no sale, seven keys", baseGenesis, { v2: true, v1: false }),
      await read("with a sale", { ...baseGenesis, sale_commitment: COMMITMENT }, { v2: true, v1: false }),
      await read("with a sale and a declared reserve", { ...baseGenesis, sale_commitment: COMMITMENT, reserve }, { v2: true, v1: false }),
      await read("an item_type key", { ...baseGenesis, item_type: "image/png" }, { v2: false, v1: false }),
      await read("the pins-collection/1 map", v1Map, { v2: false, v1: true }),
      await read("pins-collection/1 key set under the pins-collection/2 schema", { ...v1Map, schema: COLLECTION_SCHEMA_V2 }, { v2: false, v1: false }),
      await read("pins-collection/2 key set under the pins-collection/1 schema", { ...baseGenesis, schema: LAUNCH_COLLECTION_SCHEMA }, { v2: false, v1: false }),
      await read("issuer missing", without("issuer"), { v2: false, v1: false }),
      await read("name and supply swapped", { schema: COLLECTION_SCHEMA_V2, supply: SUPPLY, name: "Example", first: 1, name_prefix: "Item#", root: ROOT, issuer: ISSUER }, { v2: false, v1: false }),
      await read("empty name", { ...baseGenesis, name: "" }, { v2: false, v1: false }),
      await read("a price key", { ...baseGenesis, price_bits: 1000 }, { v2: false, v1: false }),
    ],
  };
}

// ---------------------------------------------------------------- TV5-10: authenticity

async function authenticityVectors(): Promise<Json> {
  const genesis = genesisSpec(baseGenesis);
  type Want = Record<number, string | null>;
  const control: Want = Object.fromEntries(ITEMS.map((_, index) => [index + 1, `item ${index + 1}`]));
  const authCase = async (name: string, description: string, specs: Spec[], want: Want, schema = COLLECTION_SCHEMA_V2) => {
    const result = await view(specs, schema);
    const pieces = result.status === "present" ? result.pieces ?? [] : [];
    for (let number = 1; number <= SUPPLY; number += 1) {
      const piece = pieces.find((entry) => entry.number === number);
      const expected = want[number] ?? null;
      const got = piece?.inscriptionId ? specs.find((spec) => idOf(spec.label) === piece.inscriptionId)?.label ?? "?" : null;
      if (got !== expected) throw new Error(`${name}: piece ${number} is ${got ?? "empty"}, expected ${expected ?? "empty"}`);
      if (piece?.inscriptionId && piece.contentType !== ITEMS[number - 1].type) throw new Error(`${name}: piece ${number} content type ${piece.contentType}`);
    }
    return {
      name,
      description,
      reader_schema: schema,
      genesis_found: result.status === "present",
      items: specs.map(specJson),
      expected_pieces: Array.from({ length: SUPPLY }, (_, index) => ({ number: index + 1, item: want[index + 1] ?? null, content_type: want[index + 1] ? ITEMS[index].type : null })),
    };
  };
  const swap = (number: number, extra: Partial<Spec>): Spec[] => [genesis, listSpec(), ...allItems().map((spec, index) => (index + 1 === number ? { ...spec, ...extra } : spec))];
  const emptied = (number: number): Want => ({ ...control, [number]: null });
  return {
    item_set_root: {
      name: "TV5-10 item set",
      description: "The eight items of the cases below, numbers 1 to 8, one content type each. `leaf` is the leaf of PINS-5 §5.4. The root is their fold in number order (PINS-5 §5.1), and `leaf_list_hex` is the body of the leaf list (PINS-5 §6).",
      items: ITEMS.map((entry, index) => ({ number: index + 1, content_type: entry.type, body_hex: hex(entry.body), metadata_hex: hex(metadataOf(index + 1)), leaf: hex(leafOf(index + 1)) })),
      leaf_list_hex: hex(LEAF_LIST),
      root: ROOT,
      genesis_field5_hex: hex(encodeCbor(baseGenesis)),
    },
    description: "Authenticity of items of a pins-collection/2 genesis, PINS-5 §9.1. Each item carries its own content type in field 1, and the leaf commits it. The chain is a genesis, its leaf list and the listed P2MR Inscriptions, in the order given. `expected_pieces` is what the reference indexer reports.",
    spec: "PINS-5 §9.1",
    cases: [
      await authCase("TV5-10 eight content types", "Every item is authentic, each with its own content type: PNG, JPEG, GIF, WebP, SVG, plain text, JSON and HTML.", [genesis, listSpec(), ...allItems()], control),
      await authCase("TV5-10 wrong content type", "Item 3 is the GIF bytes with field 1 `image/png`. The leaf commits the content type, so it differs and piece 3 stays empty.", swap(3, { contentType: "image/png", label: " as image/png" }), emptied(3)),
      await authCase("TV5-10 wrong content type, then the right one", "The issuer inscribes item 3 with the wrong content type, then again with `image/gif`. The second one takes the piece.", [genesis, listSpec(), ...allItems().filter((spec) => spec.label !== "item 3"), item(3, 11, { contentType: "image/png", label: " as image/png" }), item(3, 14)], control),
      await authCase("TV5-10 content_encoding", "Item 6 carries field 9 `br` next to the right content type and body. The leaf does not commit an encoding, so the item is not authentic.", swap(6, { label: " with content_encoding", fields: [{ tag: 1, value: text(ITEMS[5].type) }, { tag: 9, value: text("br") }, { tag: 5, value: metadataOf(6) }] }), emptied(6)),
      await authCase("TV5-10 delegate", "Item 2 carries field 11 that names item 1. The leaf does not commit what a delegate shows, so the item is not authentic.", swap(2, { label: " with delegate", fields: [{ tag: 1, value: text(ITEMS[1].type) }, { tag: 11, value: Buffer.from(idOf("item 1").slice(0, 64), "hex").reverse() }, { tag: 5, value: metadataOf(2) }] }), emptied(2)),
      await authCase("TV5-10 repeated content type", "Item 4 carries field 1 twice, the right value first, and has the `duplicate_field` flag. It is not authentic.", swap(4, { label: " with field 1 twice", flags: ["duplicate_field"], fields: [{ tag: 1, value: text(ITEMS[3].type) }, { tag: 1, value: text("image/png") }, { tag: 5, value: metadataOf(4) }] }), emptied(4)),
      await authCase("TV5-10 no content type", "Item 5 has no field 1. It is not authentic, even though the leaf of an empty content type exists.", swap(5, { label: " without field 1", fields: [{ tag: 5, value: metadataOf(5) }] }), emptied(5)),
      await authCase("TV5-10 empty content type", "Item 7 has field 1 once, with an empty value. It is not authentic, even though the leaf of an empty content type exists.", swap(7, { label: " with empty field 1", fields: [{ tag: 1, value: new Uint8Array() }, { tag: 5, value: metadataOf(7) }] }), emptied(7)),
      await authCase("TV5-10 another key", "Another key inscribes a byte-for-byte copy of item 1 first. It is not an item. The issuer's own item 1 still takes the piece.", [genesis, listSpec(), item(1, 11, { issuer: OTHER, label: " by another key" }), ...allItems()], control),
      await authCase("TV5-10 after closing", "Items 1 to 4 are inscribed, then the closing, then items 5 to 8. Items 5 to 8 are not authentic.", [genesis, listSpec(), ...allItems().slice(0, 4), { label: "closing", height: 13, contentType: "text/plain", body: new Uint8Array(), metadata: closingField() }, ...allItems().slice(4).map((spec) => ({ ...spec, height: 14 }))], { 1: "item 1", 2: "item 2", 3: "item 3", 4: "item 4" }),
      await authCase("TV5-10 leaf list of pins-collection/1 leaves", `The genesis names the root of the pins-collection/1 leaves of the same items (${ROOT_V1.slice(0, 8)}…) and the leaf list holds those leaves. A pins-collection/2 reader computes the PINS-5 §5.4 leaf, so no item is authentic.`, [genesisSpec({ ...baseGenesis, root: ROOT_V1 }), listSpec(LEAF_LIST_V1), ...allItems()], {}),
      await authCase("TV5-10 read by a pins-collection/1 reader", "The same chain as the first case, read with the pins-collection/1 schema. That reader finds no genesis, so it reports no collection at all.", [genesis, listSpec(), ...allItems()], {}, LAUNCH_COLLECTION_SCHEMA),
    ],
  };
}

export async function collectionV2VectorFiles(): Promise<Record<string, Json>> {
  return {
    "merkle-leaf-v2.json": leafVectors(),
    "genesis-v2.json": await genesisVectors(),
    "authenticity-v2.json": await authenticityVectors(),
  };
}
