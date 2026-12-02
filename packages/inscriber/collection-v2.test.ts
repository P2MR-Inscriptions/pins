// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { p2mrAddressFromPubkey, p2mrLeafHash, p2mrScriptPubKey, P2MR_LEAF_VERSION_V1 } from "@qbit-oss/protocol";
import { init } from "@qbit-oss/pqc";
import { canonicalCollectionJson, canonicalMetadataCbor } from "../collection/canonical.mjs";
import { decodeCbor } from "../indexer/cbor.ts";
import { leafHashV2, merkleRoot } from "../protocol/merkle.mjs";
import {
  batchesV2,
  collectionJsonV2,
  contentChecksV2,
  detectContentType,
  genesisChecksV2,
  genesisFieldV2,
  indexerCheckV2,
  loadCollectionV2,
  parseContentTypes,
  parseProfileV2,
  REVEAL_MARGIN,
  sortFilesV2,
  type ProfileV2,
} from "./collection-v2.ts";
import { writeKeyfile, zeroSecrets } from "./keyfile.ts";
import { fastKeyfile } from "./keyfile-test-support.ts";
import { genesisFieldFromLeaf } from "./preflight.ts";
import { recoveryFor } from "./reveal.ts";
import type { MintPlan } from "./plan.ts";

// Small files of three image types, 2 by 2 pixels, the same bytes as scripts/vectors-collection-v2.ts.
const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d240000001649444154780163bca3a1f19f01089840844f8f06030024c0032f85313c1d0000000049454e44ae426082", "hex");
const GIF = Buffer.from("47494638376102000200810000dc282828b4500000000000002c00000000020002000008060001080c1010003b", "hex");
const WEBP = Buffer.from("5249464622000000574542505650384c150000002f014000000f7014c633711765fec3c10844f43f0400", "hex");
const text = (value: string) => new TextEncoder().encode(value);
const PASS = "disposable-passphrase";

function folder(files: Record<string, Uint8Array | string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pins-v2-"));
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), bytes);
  }
  return dir;
}

const SAMPLE = { "1.gif": GIF, "2.webp": WEBP, "3.png": PNG, "4.json": '{"item":4}\n' };
const profileOf = (root: string, over: Partial<ProfileV2> = {}): ProfileV2 => ({ schema: "pins-collection/2", name: "Mixed", namePrefix: "Mixed #", supply: 4, first: 1, root, sale: false, ...over });

function expectedRoot(): string {
  const types = ["image/gif", "image/webp", "image/png", "application/json"];
  const bodies = [GIF, WEBP, PNG, Buffer.from('{"item":4}\n')];
  return merkleRoot(bodies.map((body, index) => leafHashV2(index + 1, text(types[index]), body, canonicalMetadataCbor({ meta: { name: `Mixed #${index + 1}`, attributes: [] } })))) as string;
}

test("a folder of mixed files gives each item its own type, its exact bytes and the leaf of PINS-5 section 5.4", () => {
  const dir = folder(SAMPLE);
  const root = expectedRoot();
  const collection = loadCollectionV2(dir, profileOf(root));
  assert.deepEqual(collection.items.map((item) => item.contentType), ["image/gif", "image/webp", "image/png", "application/json"]);
  assert.deepEqual(Buffer.from(collection.items[0].body), GIF);
  assert.equal(collection.root, root);
  assert.equal(collection.leafList.length, 4 * 32);
  // Without a collection.json, the body is the name of the profile, and nothing else.
  assert.equal(Buffer.from(collection.collectionJson).toString(), '{"name":"Mixed"}\n');
  // A profile root that the folder does not give is refused.
  assert.throws(() => loadCollectionV2(dir, profileOf("00".repeat(32))), /is not the collection root/);
});

test("the genesis map has the seven keys of PINS-5 section 3.1 in order, and no item_type or sale_commitment", () => {
  const field = genesisFieldV2({ name: "Mixed", supply: 4, first: 1, namePrefix: "Mixed #", root: "aa".repeat(32), issuer: "bb".repeat(32) });
  const decoded = decodeCbor(field) as Record<string, unknown>;
  assert.equal(Object.keys(decoded).join(","), "schema,name,supply,first,name_prefix,root,issuer");
  assert.equal(decoded.schema, "pins-collection/2");
  const profile = profileOf("aa".repeat(32), { supply: 4 });
  assert.deepEqual(genesisChecksV2(decoded, profile, "bb".repeat(32)).map((check) => check.pass), [true]);
  assert.deepEqual(genesisChecksV2({ ...decoded, item_type: "image/png" }, profile, "bb".repeat(32)).map((check) => check.pass), [false]);
});

test("content types: bytes first, then the extension; a doubt stops, and --content-types settles it", () => {
  assert.equal(detectContentType("a.gif", GIF), "image/gif");
  assert.equal(detectContentType("a.txt", text("hello")), "text/plain;charset=utf-8");
  assert.throws(() => detectContentType("a.gif", PNG), /bytes are image\/png but the extension says image\/gif/);
  assert.throws(() => detectContentType("a.xyz", text("hello")), /not known/);
  assert.throws(() => detectContentType("a.txt", Uint8Array.of(0xc3, 0x28)), /not UTF-8/);
  const dir = folder({ "1.gif": GIF, "2.bin": Uint8Array.of(1, 2, 3) });
  const profile = profileOf("00".repeat(32), { supply: 2 });
  assert.throws(() => loadCollectionV2(dir, profile, {}, false), /2\.bin: the file type is not known/);
  const given = loadCollectionV2(dir, profile, { contentTypes: parseContentTypes({ 2: "application/octet-stream" }) }, false);
  assert.equal(given.items[1].contentType, "application/octet-stream");
  assert.throws(() => parseContentTypes({ two: "image/png" }), /not an item number/);
  assert.throws(() => parseContentTypes({ 2: "not a type" }), /ASCII MIME type/);
});

test("the folder rules: numbers without gaps, metadata for every item or none, names with the prefix", () => {
  assert.throws(() => sortFilesV2([{ path: "1.png", bytes: PNG }, { path: "3.png", bytes: PNG }]), /without gaps/);
  assert.throws(() => sortFilesV2([{ path: "1.png", bytes: PNG }, { path: "a/1.gif", bytes: GIF }]), /appears twice/);
  const meta = (n: number, name = `Mixed #${n}`) => JSON.stringify({ meta: { name, attributes: [{ trait_type: "Kind", value: "image" }] } });
  const sorted = sortFilesV2([{ path: "images/001.png", bytes: PNG }, { path: "json/1.json", bytes: text(meta(1)) }, { path: ".DS_Store", bytes: PNG }]);
  assert.deepEqual(sorted.numbers, [1]);
  assert.equal(sorted.metas.size, 1);
  assert.throws(() => sortFilesV2([{ path: "1.png", bytes: PNG }, { path: "2.png", bytes: PNG }, { path: "1.json", bytes: text(meta(1)) }]), /every item or none/);
  const dir = folder({ "1.png": PNG, "1.json": meta(1, "Other #1") });
  assert.throws(() => loadCollectionV2(dir, profileOf("00".repeat(32), { supply: 1 }), {}, false), /PINS needs "Mixed #1"/);
  const withMeta = loadCollectionV2(folder({ "1.png": PNG, "1.json": meta(1) }), profileOf("00".repeat(32), { supply: 1 }), {}, false);
  assert.deepEqual(Buffer.from(withMeta.items[0].metadata), Buffer.from(canonicalMetadataCbor(JSON.parse(meta(1)))));
  assert.throws(() => loadCollectionV2(folder(SAMPLE), profileOf("00".repeat(32), { first: 0 }), {}, false), /first item is 1/);
  assert.throws(() => loadCollectionV2(folder(SAMPLE), profileOf("00".repeat(32), { supply: 5 }), {}, false), /holds 4 items/);
});

test("collection.json: unchanged bytes without a cover, and \"cover\": n only when it is asked for", () => {
  const source = text('{"name":"Mixed", "description":"Four files", "largeImageFormat":"x"}');
  const range = { name: "Mixed", first: 1, supply: 4 };
  assert.deepEqual(Buffer.from(collectionJsonV2(source, range)), Buffer.from(canonicalCollectionJson(Buffer.from(source))));
  assert.equal(Buffer.from(collectionJsonV2(source, { ...range, cover: 3 })).toString(), '{"name":"Mixed","description":"Four files","cover":3}\n');
  // A cover already in the file keeps its place when --cover replaces it.
  assert.equal(Buffer.from(collectionJsonV2(text('{"cover":1,"name":"Mixed"}'), { ...range, cover: 2 })).toString(), '{"cover":2,"name":"Mixed"}\n');
  assert.throws(() => collectionJsonV2(source, { ...range, cover: 5 }), /from 1 to 4/);
  assert.throws(() => collectionJsonV2(text('{"cover":9}'), range), /not an item number/);
  assert.throws(() => collectionJsonV2(text("[1]"), range), /JSON object/);
});

test("the profile of pins-collection/2 is strict", () => {
  const base = { schema: "pins-collection/2", name: "Mixed", namePrefix: "Mixed #", supply: 4, first: 1, root: "aa".repeat(32), sale: false };
  assert.equal(parseProfileV2(base).supply, 4);
  assert.throws(() => parseProfileV2({ ...base, itemType: "image/png" }), /has no itemType/);
  assert.throws(() => parseProfileV2({ ...base, sale: true }), /with no sale/);
  assert.throws(() => parseProfileV2({ ...base, sale: undefined }), /with no sale/);
  assert.throws(() => parseProfileV2({ ...base, reserveExtra: 0 }), /unknown key reserveExtra/);
  assert.throws(() => parseProfileV2({ ...base, schema: "pins-collection/1" }), /schema pins-collection\/2/);
  assert.throws(() => parseProfileV2({ ...base, root: "AA".repeat(32) }), /lowercase hex/);
});

test("batches: a fixed batch size, or as many items as fit under the margin", () => {
  const items = Array.from({ length: 5 }, () => ({ body: new Uint8Array(150_000), contentType: "application/octet-stream" }));
  assert.deepEqual(batchesV2(items, 2), [{ start: 0, count: 2 }, { start: 2, count: 2 }, { start: 4, count: 1 }]);
  assert.deepEqual(batchesV2(items), [{ start: 0, count: 2 }, { start: 2, count: 2 }, { start: 4, count: 1 }]);
  assert.throws(() => batchesV2([{ body: new Uint8Array(REVEAL_MARGIN), contentType: "application/octet-stream" }]), /does not fit in one reveal/);
});

function cli(args: string[], cwd: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(process.cwd(), "packages/inscriber/cli.ts"), ...args], { cwd, encoding: "utf8", env: { ...process.env, PINS_KEY_PASSPHRASE: PASS } });
}

test("root, plan and sign from a folder; the signed plan reads back and the reference indexer finds every item", async () => {
  await init();
  const dir = folder(SAMPLE);
  const work = mkdtempSync(join(tmpdir(), "pins-v2-run-"));
  const keys = fastKeyfile(Buffer.from(PASS), undefined, false);
  writeKeyfile(join(work, "issuer.key"), keys.body, { issuerPublic: keys.secrets.issuerPublic, recoveryPublic: keys.secrets.recoveryPublic });
  const issuer = Buffer.from(keys.secrets.issuerPublic, "hex");
  const funding = p2mrScriptPubKey(p2mrLeafHash(P2MR_LEAF_VERSION_V1, recoveryFor(issuer)));
  writeFileSync(join(work, "utxo.json"), JSON.stringify({ txid: "11".repeat(32), vout: 0, value: "100000000", script: Buffer.from(funding).toString("hex") }));
  const creator = p2mrAddressFromPubkey(Buffer.alloc(32, 2), "regtest");
  const change = p2mrAddressFromPubkey(Buffer.alloc(32, 3), "regtest");
  writeFileSync(join(work, "profile.json"), JSON.stringify(profileOf("00".repeat(32))));
  const root = cli(["root", "--dir", dir, "--collection", "profile.json"], work);
  assert.equal(root.status, 0, root.stderr);
  assert.match(root.stdout, /Put this value in the profile's root/);
  const printed = /merkle root ([0-9a-f]{64})/.exec(root.stdout)?.[1] ?? "";
  assert.equal(printed, expectedRoot());
  writeFileSync(join(work, "profile.json"), JSON.stringify(profileOf(printed)));
  const common = ["--dir", dir, "--collection", "profile.json", "--utxo", "utxo.json", "--creator", creator, "--change", change, "--cover", "2"];
  const plan = cli(["plan", ...common, "--pub", "issuer.key.pub.json", "--fee-rate", "1", "--network", "regtest", "--out", "plan.json"], work);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /reference indexer: 4 of 4 items authentic/);
  assert.match(plan.stdout, /content types 1 image\/gif, 1 image\/webp, 1 image\/png, 1 application\/json/);
  assert.match(plan.stdout, /cover item 2/);
  // Flags of the zip and the sale are refused with --dir.
  assert.match(cli(["plan", ...common, "--zip", "x.zip"], work).stderr, /--zip is not used with --dir/);
  assert.match(cli(["assign", "--dir", dir], work).stderr, /--dir applies to root, plan, sign and preflight/);
  // sign needs the same cover: another collection.json is another genesis leaf.
  const signArgs = ["sign", "--dir", dir, "--collection", "profile.json", "--utxo", "utxo.json", "--creator", creator, "--change", change, "--key", "issuer.key", "--plan", "plan.json", "--out", "plan.signed.json"];
  assert.match(cli(signArgs, work).stderr, /genesis leaf does not match/);
  const signed = cli([...signArgs, "--cover", "2"], work);
  assert.equal(signed.status, 0, signed.stderr);
  const unsignedPlan = JSON.parse(readFileSync(join(work, "plan.json"), "utf8")) as MintPlan;
  const signedPlan = JSON.parse(readFileSync(join(work, "plan.signed.json"), "utf8")) as MintPlan;
  const profile = profileOf(printed);
  const collection = loadCollectionV2(dir, profile, { cover: 2 });
  assert.deepEqual(contentChecksV2(signedPlan, collection).map((check) => [check.name, check.pass]), [["collection content", true]]);
  assert.deepEqual(genesisChecksV2(genesisFieldFromLeaf(signedPlan.reveals[0].leaf, signedPlan.marker), profile, keys.secrets.issuerPublic).map((check) => check.pass), [true]);
  const indexed = await indexerCheckV2(signedPlan, collection);
  assert.equal(indexed.pass, true, indexed.detail);
  assert.equal(unsignedPlan.noSale, true);
  assert.deepEqual(unsignedPlan.reveals.map((reveal) => reveal.name), ["genesis", "batch-0"]);
  // Every item goes to the creator; the change of each reveal goes to the change address.
  assert.deepEqual(unsignedPlan.reveals[1].outputs.map((output) => [output.item, output.address]), [[1, creator], [2, creator], [3, creator], [4, creator], [null, change]]);
  // A file changed after the plan is refused at sign.
  writeFileSync(join(dir, "3.png"), Buffer.concat([PNG, Buffer.of(0)]));
  assert.match(cli([...signArgs, "--cover", "2"], work).stderr, /is not the collection root/);
  // The folder check still finds the change when the profile follows it: the plan's leaf is not the folder's.
  const changed = loadCollectionV2(dir, profile, { cover: 2 }, false);
  assert.equal(contentChecksV2(signedPlan, changed)[0].pass, false);
  zeroSecrets(keys.secrets);
});

test("close takes a pins-collection/2 profile, and the records of a sale refuse it", () => {
  const work = mkdtempSync(join(tmpdir(), "pins-v2-close-"));
  writeFileSync(join(work, "profile.json"), JSON.stringify(profileOf("aa".repeat(32))));
  // No key file: the profile is read and checked before the keyfile is opened.
  const unsold = cli(["unsold-address", "--collection", "profile.json", "--unsold-address", "x"], work);
  assert.match(unsold.stderr, /declares no sale, so there is no pins-unsold-address\/1 record/);
  const close = cli(["close", "--collection", "profile.json"], work);
  assert.match(close.stderr, /missing --pub/);
});

test("the zip path refuses a pins-collection/2 profile instead of writing a genesis of neither schema", () => {
  const work = mkdtempSync(join(tmpdir(), "pins-v2-zip-"));
  // A profile that the pins-collection/1 parser accepts, with the schema of section 3.1.
  writeFileSync(join(work, "profile.json"), JSON.stringify({ name: "Mixed", namePrefix: "Mixed #", supply: 4, first: 1, schema: "pins-collection/2", itemType: "image/png", root: "aa".repeat(32), sale: false, batchSize: 4 }));
  for (const command of ["root", "assign", "plan"]) {
    assert.match(cli([command, "--collection", "profile.json", "--zip", "collection.zip"], work).stderr, /use --dir instead of --zip/, command);
  }
});
