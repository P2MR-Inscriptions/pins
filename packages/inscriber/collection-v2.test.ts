// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { p2mrAddressFromPubkey, p2mrLeafHash, p2mrScriptPubKey, P2MR_LEAF_VERSION_V1 } from "@qbit-oss/protocol";
import { init } from "@qbit-oss/pqc";
import { canonicalCollectionJson, canonicalMetadataCbor } from "../collection/canonical.mjs";
import { decodeCbor } from "../indexer/cbor.ts";
import { leafHashV2, merkleRoot } from "../protocol/merkle.mjs";
import {
  batchesV2,
  collectionJsonV2,
  contentTypeForItem,
  detectContentType,
  genesisChecksV2,
  genesisFieldV2,
  groupV2,
  loadCollectionV2,
  maxItemBody,
  parseContentTypes,
  parseProfileV2,
  REVEAL_MARGIN,
  sortFilesV2,
  typeFromBytes,
  type ProfileV2,
} from "./collection-v2.ts";
import { writeKeyfile, zeroSecrets } from "./keyfile.ts";
import { fastKeyfile } from "./keyfile-test-support.ts";
import { genesisFieldFromLeaf } from "./preflight.ts";
import { recoveryFor } from "./reveal.ts";
import { buildPlan } from "./plan.ts";
import { parseTransaction } from "../indexer/chain.ts";
import { GENESIS_DEPTH } from "./broadcast.ts";
import { broadcastPlanDir, buildPlanDir, indexerReplayV2, manifestDifference, readBackV2, readPlanDir, requiredBitsDir, signedReplay, signPlanDir, txidOfRaw, unsignedReplay, weightChecksDir, writePlanDir } from "./plan-dir.ts";

/** Every scratch folder of this file, removed when its tests are done. */
const scratchDirs: string[] = [];
const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Small files of three image types, 2 by 2 pixels, the same bytes as scripts/vectors-collection-v2.ts.
const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d240000001649444154780163bca3a1f19f01089840844f8f06030024c0032f85313c1d0000000049454e44ae426082", "hex");
const GIF = Buffer.from("47494638376102000200810000dc282828b4500000000000002c00000000020002000008060001080c1010003b", "hex");
const WEBP = Buffer.from("5249464622000000574542505650384c150000002f014000000f7014c633711765fec3c10844f43f0400", "hex");
const text = (value: string) => new TextEncoder().encode(value);
const PASS = "disposable-passphrase";

function folder(files: Record<string, Uint8Array | string>): string {
  const dir = scratch("pins-v2-");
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
  assert.deepEqual(Buffer.from(collection.bodyOf(collection.items[0])), GIF);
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

function ftyp(major: string, compatible: string[] = [], claimedSize?: number): Uint8Array {
  const size = 16 + 4 * compatible.length;
  const bytes = new Uint8Array(size);
  const write = (at: number, value: number) => {
    bytes[at] = (value >>> 24) & 0xff;
    bytes[at + 1] = (value >>> 16) & 0xff;
    bytes[at + 2] = (value >>> 8) & 0xff;
    bytes[at + 3] = value & 0xff;
  };
  write(0, claimedSize ?? size);
  bytes.set([0x66, 0x74, 0x79, 0x70], 4);
  bytes.set(Buffer.from(major.padEnd(4, " "), "ascii").subarray(0, 4), 8);
  compatible.forEach((brand, index) => bytes.set(Buffer.from(brand.padEnd(4, " "), "ascii").subarray(0, 4), 16 + 4 * index));
  return bytes;
}

test("content types come from an allowlisted byte signature, never from the extension", () => {
  assert.equal(detectContentType("a.gif", GIF), "image/gif");
  assert.equal(detectContentType("a.txt", PNG), "image/png");
  assert.equal(detectContentType("4.bin", text('{"item":4}\n')), "application/json");
  assert.equal(detectContentType("n.svg", text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), "image/svg+xml");
  assert.equal(detectContentType("n.html", text("<!DOCTYPE html><html></html>")), "text/html;charset=utf-8");
  assert.equal(detectContentType("n.gltf", text('{"asset":{"version":"2.0"}}')), "model/gltf+json");
  assert.throws(() => detectContentType("a.txt", text("hello")), /not known from its bytes; give its content type in --content-types/);
  assert.throws(() => detectContentType("a.xyz", text("hello")), /not known from its bytes/);
  assert.throws(() => detectContentType("a.txt", Uint8Array.of(0xc3, 0x28)), /not known from its bytes/);
  const dir = folder({ "1.gif": GIF, "2.bin": Uint8Array.of(1, 2, 3) });
  const profile = profileOf("00".repeat(32), { supply: 2 });
  assert.throws(() => loadCollectionV2(dir, profile, {}, false), /2\.bin: the file type is not known from its bytes/);
  const given = loadCollectionV2(dir, profile, { contentTypes: parseContentTypes({ 2: "application/octet-stream" }) }, false);
  assert.equal(given.items[1].contentType, "application/octet-stream");
  const textItem = loadCollectionV2(folder({ "1.gif": GIF, "2.txt": text("hello") }), profile, { contentTypes: parseContentTypes({ 2: "text/plain;charset=utf-8" }) }, false);
  assert.equal(textItem.items[1].contentType, "text/plain;charset=utf-8");
  assert.throws(() => parseContentTypes({ two: "image/png" }), /not an item number/);
  assert.throws(() => parseContentTypes({ 2: "not a type" }), /ASCII MIME type/);
  assert.equal(parseContentTypes({ 2: "text/plain; charset=utf-8" }).get(2), "text/plain; charset=utf-8");
});

test("ISO-BMFF brands: only an explicit allowlist is mapped, and an unknown brand is not video/mp4", () => {
  assert.equal(typeFromBytes(ftyp("avif")), "image/avif");
  assert.equal(typeFromBytes(ftyp("avis")), "image/avif");
  assert.equal(typeFromBytes(ftyp("mif1", ["avif", "miaf"])), "image/avif");
  assert.equal(typeFromBytes(ftyp("isom")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("iso2")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("mp41")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("mp42")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("avc1")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("dash")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("M4V ")), "video/mp4");
  assert.equal(typeFromBytes(ftyp("heic")), "image/heic");
  assert.equal(typeFromBytes(ftyp("heix")), "image/heic");
  assert.equal(typeFromBytes(ftyp("heif")), "image/heif");
  assert.equal(typeFromBytes(ftyp("qt  ")), "video/quicktime");
  assert.equal(typeFromBytes(ftyp("M4A ", ["M4A ", "mp42", "isom"])), "audio/mp4");
  assert.equal(typeFromBytes(ftyp("M4B ", ["M4B ", "mp42", "isom"])), "audio/mp4");
  assert.equal(typeFromBytes(ftyp("abcd")), null);
  assert.equal(typeFromBytes(ftyp("mif1")), null);
  assert.equal(typeFromBytes(ftyp("miaf")), null);
  assert.equal(detectContentType("1.heic", ftyp("heic")), "image/heic");
  assert.throws(() => detectContentType("1.mp4", ftyp("abcd")), /not known from its bytes/);
});

test("--content-types is refused only when it contradicts a known byte signature", () => {
  const profile = profileOf("00".repeat(32), { supply: 1 });
  assert.throws(
    () => loadCollectionV2(folder({ "1.png": PNG }), profile, { contentTypes: parseContentTypes({ 1: "image/gif" }) }, false),
    /1\.png: the bytes are image\/png but --content-types says image\/gif/,
  );
  assert.equal(contentTypeForItem("1.png", PNG, "image/png"), "image/png");
  assert.equal(contentTypeForItem("1.bin", Uint8Array.of(1, 2, 3), "application/octet-stream"), "application/octet-stream");
  assert.equal(contentTypeForItem("1.json", text('{"item":4}\n'), "application/json;charset=utf-8"), "application/json;charset=utf-8");
  assert.throws(() => contentTypeForItem("1.png", PNG, "application/octet-stream"), /bytes are image\/png but --content-types says application\/octet-stream/);
});

test("typeFromBytes stays bounded on a large ISO-BMFF header and classifies 10_000 items", () => {
  const huge = new Uint8Array(2_000_000);
  huge[0] = 0xff;
  huge[1] = 0xff;
  huge[2] = 0xff;
  huge[3] = 0xff;
  huge.set([0x66, 0x74, 0x79, 0x70], 4);
  huge.set([0x69, 0x73, 0x6f, 0x6d], 8);
  assert.equal(typeFromBytes(huge), "video/mp4");
  const unknown = new Uint8Array(2_000_000);
  unknown.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0);
  unknown.set(Buffer.from("abcd", "ascii"), 8);
  assert.equal(typeFromBytes(unknown), null);
  let png = 0;
  let gif = 0;
  for (let i = 0; i < 10_000; i++) {
    const type = typeFromBytes(i % 2 === 0 ? PNG : GIF);
    if (type === "image/png") png += 1;
    else if (type === "image/gif") gif += 1;
  }
  assert.equal(png, 5_000);
  assert.equal(gif, 5_000);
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

/** `count` MPEG-1 Layer III frames at 128 kbps and 44.1 kHz: a 4-byte header and 413 more bytes each, 417 in all. */
const mp3Frames = (count: number, header = [0xff, 0xfb, 0x90, 0x00]): Uint8Array => {
  const bytes = new Uint8Array(417 * count);
  for (let index = 0; index < count; index++) bytes.set(header, 417 * index);
  return bytes;
};
const joined = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part))));

test("MPEG audio needs a valid frame header and the next frame where the first ends; a stray sync is not MP3", () => {
  assert.equal(typeFromBytes(mp3Frames(2)), "audio/mpeg");
  assert.equal(typeFromBytes(mp3Frames(1)), "audio/mpeg");
  assert.equal(typeFromBytes(joined(mp3Frames(1), new Uint8Array(128))), null);
  // One header and then zeros, as a file of random bytes that starts with a sync would look.
  assert.equal(typeFromBytes(joined(Uint8Array.of(0xff, 0xfb, 0x90, 0x00), new Uint8Array(996))), null);
  // Reserved or free bitrate, reserved sampling rate, reserved version and layer 0 (an AAC ADTS header) are not frames.
  for (const header of [[0xff, 0xfb, 0xf0, 0x00], [0xff, 0xfb, 0x00, 0x00], [0xff, 0xfb, 0x9c, 0x00], [0xff, 0xeb, 0x90, 0x00], [0xff, 0xf1, 0x50, 0x80]]) {
    assert.equal(typeFromBytes(mp3Frames(2, header)), null, header.map((value) => value.toString(16)).join(" "));
  }
  // The second frame must have the version, layer and sampling rate of the first.
  assert.equal(typeFromBytes(joined(mp3Frames(1), mp3Frames(1, [0xff, 0xfb, 0x94, 0x00]))), null);
  // An ID3v2 tag of 10 bytes in front, an ID3v1 tag behind, and a tag with no frame after it.
  const id3 = Uint8Array.of(0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a, ...new Uint8Array(10));
  assert.equal(typeFromBytes(joined(id3, mp3Frames(2))), "audio/mpeg");
  assert.equal(typeFromBytes(joined(id3, mp3Frames(1), Uint8Array.of(0x54, 0x41, 0x47), new Uint8Array(125))), "audio/mpeg");
  assert.equal(typeFromBytes(joined(id3, new Uint8Array(900))), null);
  assert.equal(typeFromBytes(Uint8Array.of(0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x80, 0x00, 0x00, 0x0a)), null);
});

const pngOf = (size: number): Uint8Array => joined(PNG, new Uint8Array(size - PNG.length));

test("an item that cannot fit in one reveal is refused before planning, with its file, its size and the largest size", () => {
  const profile = profileOf("00".repeat(32), { supply: 1 });
  const max = maxItemBody("image/png", new Uint8Array(canonicalMetadataCbor({ meta: { name: "Mixed #1", attributes: [] } })));
  assert.ok(max > 391_000 && max < REVEAL_MARGIN, String(max));
  const ok = loadCollectionV2(folder({ "1.png": pngOf(max) }), profile, {}, false);
  assert.equal(ok.items[0].size, max);
  assert.throws(
    () => loadCollectionV2(folder({ "1.png": pngOf(max + 1) }), profile, {}, false),
    new RegExp(`1\\.png: ${max + 1} bytes is too large for one reveal.* the largest item is ${max} bytes`),
  );
  // A file far above any item is refused from its size alone, before it is read.
  assert.throws(
    () => loadCollectionV2(folder({ "1.png": pngOf(REVEAL_MARGIN + 5_000) }), profile, {}, false),
    /1\.png: 403000 bytes is more than one item can hold.* at most \d+ bytes/,
  );
  // The genesis reveal holds collection.json too.
  const big = text(`{"name":"Mixed","about":"${"a".repeat(400_000)}"}`);
  assert.throws(() => loadCollectionV2(folder({ "1.png": PNG }), profile, { collectionJson: big }, false), /genesis reveal would weigh/);
  // A fixed batch size must stay within the standard weight.
  const wide = [{ body: new Uint8Array(250_000), contentType: "image/png" }, { body: new Uint8Array(250_000), contentType: "image/png" }];
  assert.deepEqual(batchesV2(wide, 1), [{ start: 0, count: 1 }, { start: 1, count: 1 }]);
  assert.throws(() => batchesV2(wide, 2), /batch-0 \(2 items from position 1\) would weigh \d+ bytes, and the standard limit is 400000/);
});

test("the loader keeps no file bytes: a 2,000-item folder loads, every step reads the files again, and a change is caught", () => {
  const files: Record<string, Uint8Array | string> = {};
  const types = ["image/png", "image/gif", "application/json"];
  for (let n = 1; n <= 2_000; n++) {
    const r = n % 3;
    const tail = Buffer.alloc(100 + (n % 300), n & 0xff);
    if (r === 0) files[`part${n % 7}/${n}.png`] = joined(PNG, tail);
    else if (r === 1) files[`part${n % 7}/${n}.gif`] = joined(GIF, tail);
    else files[`part${n % 7}/${n}.json`] = `{"item":${n}}\n`;
  }
  const dir = folder(files);
  const profile = profileOf("00".repeat(32), { supply: 2_000 });
  const collection = loadCollectionV2(dir, profile, {}, false);
  assert.equal(collection.items.length, 2_000);
  assert.ok(collection.items.every((item) => !("body" in item) && item.size > 0 && item.bodySha256.length === 32));
  assert.deepEqual([collection.items[0].contentType, collection.items[1].contentType, collection.items[2].contentType], [types[1], types[2], types[0]]);
  const independent = merkleRoot(collection.items.map((item) => {
    const body = readFileSync(join(dir, item.file));
    return leafHashV2(item.number, text(item.contentType), body, canonicalMetadataCbor({ meta: { name: `Mixed #${item.number}`, attributes: [] } }));
  }));
  assert.equal(collection.root, independent);
  assert.equal(collection.batches.reduce((sum, batch) => sum + batch.count, 0), 2_000);
  // The same bytes come back through bodyOf; a file with other bytes, or another size, is refused.
  assert.deepEqual(Buffer.from(collection.bodyOf(collection.items[0])), readFileSync(join(dir, collection.items[0].file)));
  const target = join(dir, collection.items[1].file);
  const original = readFileSync(target);
  writeFileSync(target, Buffer.concat([original.subarray(0, original.length - 1), Buffer.of(original[original.length - 1] ^ 1)]));
  assert.throws(() => collection.bodyOf(collection.items[1]), /changed while the command was running/);
  writeFileSync(target, Buffer.concat([original, Buffer.of(0)]));
  assert.throws(() => collection.bodyOf(collection.items[1]), /changed while the command was running: it had \d+ bytes and now has \d+/);
});

function cli(args: string[], cwd: string) {
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(process.cwd(), "packages/inscriber/cli.ts"), ...args], { cwd, encoding: "utf8", env: { ...process.env, PINS_KEY_PASSPHRASE: PASS } });
}

test("root, plan and sign from a folder into plan folders; the signed plan reads back and the reference indexer finds every item", async (t) => {
  await init();
  const dir = folder(SAMPLE);
  const work = mkdtempSync(join(tmpdir(), "pins-v2-run-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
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
  const plan = cli(["plan", ...common, "--pub", "issuer.key.pub.json", "--fee-rate", "1", "--network", "regtest", "--out", "plan"], work);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /reference indexer: 4 of 4 items authentic/);
  assert.match(plan.stdout, /content types 1 image\/gif, 1 image\/webp, 1 image\/png, 1 application\/json/);
  assert.match(plan.stdout, /cover item 2/);
  assert.deepEqual(readdirSync(join(work, "plan")), ["plan.json"]);
  // A plan is written into a new or empty folder only.
  assert.match(cli(["plan", ...common, "--pub", "issuer.key.pub.json", "--fee-rate", "1", "--network", "regtest", "--out", "plan"], work).stderr, /must be a new or empty folder/);
  // Flags of the zip and the sale are refused with --dir.
  assert.match(cli(["plan", ...common, "--zip", "x.zip"], work).stderr, /--zip is not used with --dir/);
  assert.match(cli(["assign", "--dir", dir], work).stderr, /--dir applies to root, plan, sign and preflight/);
  // sign needs the same cover: another collection.json is another genesis leaf, so another plan.
  const signArgs = ["sign", "--dir", dir, "--collection", "profile.json", "--utxo", "utxo.json", "--creator", creator, "--change", change, "--key", "issuer.key", "--plan", "plan", "--out", "signed", "--jobs", "2"];
  assert.match(cli(signArgs, work).stderr, /is not what the folder, the keyfile and the funding make/);
  assert.equal(existsSync(join(work, "signed")), false);
  const signed = cli([...signArgs, "--cover", "2"], work);
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.stdout, /signed 3 transactions/);
  assert.deepEqual(readdirSync(join(work, "signed")).sort(), ["plan.json", "tx"]);
  assert.deepEqual(readdirSync(join(work, "signed", "tx")).sort(), ["fanout-0000.tx", "reveal-00000.tx", "reveal-00001.tx"]);
  const unsignedPlan = readPlanDir(join(work, "plan"));
  const signedPlan = readPlanDir(join(work, "signed"));
  assert.equal(signedPlan.signed, true);
  assert.equal(manifestDifference(unsignedPlan, signedPlan), null);
  const profile = profileOf(printed);
  const collection = loadCollectionV2(dir, profile, { cover: 2 });
  // The preflight reading: every file checked, the genesis identity, every item read back, and the indexer.
  const problems: string[] = [];
  const readBack = readBackV2(collection);
  let genesisLeaf = "";
  const indexed = await indexerReplayV2(signedPlan, collection, (function* () {
    for (const tx of signedReplay(join(work, "signed"), signedPlan, problems)) {
      if (tx.kind === "reveal" && tx.index === 0) genesisLeaf = Buffer.from(tx.leaf).toString("hex");
      else if (tx.kind === "reveal") readBack.reveal(signedPlan.reveals[tx.index].name, tx.leaf);
      yield tx;
    }
  })());
  assert.deepEqual(problems, []);
  assert.equal(indexed.pass, true, indexed.detail);
  assert.equal(readBack.check().pass, true, readBack.check().detail);
  assert.deepEqual(genesisChecksV2(genesisFieldFromLeaf(genesisLeaf, signedPlan.marker), profile, keys.secrets.issuerPublic).map((check) => check.pass), [true]);
  assert.equal(unsignedPlan.noSale, true);
  assert.deepEqual(unsignedPlan.reveals.map((reveal) => reveal.name), ["genesis", "batch-0"]);
  // Every item goes to the creator; the change of each reveal goes to the change address.
  assert.deepEqual(unsignedPlan.reveals[1].outputs.map((output) => [output.item, output.address]), [[1, creator], [2, creator], [3, creator], [4, creator], [null, change]]);
  // A tampered signed file is found.
  const tampered = join(work, "signed", "tx", "reveal-00001.tx");
  const good = readFileSync(tampered);
  writeFileSync(tampered, Buffer.concat([good.subarray(0, 200), Buffer.of(good[200] ^ 1), good.subarray(201)]));
  const found: string[] = [];
  for (const _ of signedReplay(join(work, "signed"), signedPlan, found)) void _;
  assert.match(found.join(";"), /reveal-00001.tx is not the file the signed manifest names/);
  writeFileSync(tampered, good);
  // A file changed after the plan is refused at sign.
  writeFileSync(join(dir, "3.png"), Buffer.concat([PNG, Buffer.of(0)]));
  assert.match(cli([...signArgs, "--cover", "2", "--out", "signed2"], work).stderr, /is not the collection root/);
  zeroSecrets(keys.secrets);
});

/** The plan of a collection the way the single plan file is built, for comparing bytes. */
function singleFilePlan(collection: ReturnType<typeof loadCollectionV2>, input: Omit<Parameters<typeof buildPlanDir>[0], "collection">) {
  const issuerHex = Buffer.from(input.issuerPublic).toString("hex");
  const groups = Array.from({ length: collection.batches.length + 1 }, (_, index) => groupV2(collection, issuerHex, index));
  const [genesis, ...batches] = groups;
  return buildPlan({
    ...input,
    sale: null,
    root: collection.root,
    reserve: new Set(),
    genesis: { body: genesis.items[0].body, leafList: genesis.items[1].body, field5: genesis.items[0].metadata },
    batches: batches.map((batch) => ({ name: batch.name, items: batch.items as never })),
  });
}

function planInput(issuer: Uint8Array, value = 100_000_000n) {
  return {
    network: "regtest" as const,
    feeRate: 1,
    issuerPublic: issuer,
    recoveryPublic: Buffer.alloc(32, 9),
    creator: p2mrAddressFromPubkey(Buffer.alloc(32, 2), "regtest"),
    change: p2mrAddressFromPubkey(Buffer.alloc(32, 3), "regtest"),
    utxo: { txid: "11".repeat(32), vout: 1, value, script: p2mrScriptPubKey(p2mrLeafHash(P2MR_LEAF_VERSION_V1, recoveryFor(issuer))) },
  };
}

test("a plan folder with one fan-out has the bytes of the single plan file", () => {
  const issuer = Buffer.alloc(32, 5);
  const collection = loadCollectionV2(folder(SAMPLE), profileOf("00".repeat(32)), {}, false);
  const dirPlan = buildPlanDir({ ...planInput(issuer), collection });
  const filePlan = singleFilePlan(collection, planInput(issuer));
  assert.equal(dirPlan.fanouts.length, 1);
  assert.equal(dirPlan.fanouts[0].raw, filePlan.fanout.raw);
  assert.equal(dirPlan.fanouts[0].txid, filePlan.fanout.txid);
  assert.equal(dirPlan.fanouts[0].fee, filePlan.fanout.fee);
  assert.deepEqual(dirPlan.reveals.map((reveal) => [reveal.txid, reveal.raw, reveal.weight, reveal.fee, reveal.commitValue, reveal.control]), filePlan.reveals.map((reveal) => [reveal.txid, reveal.raw, reveal.weight, reveal.fee, reveal.commitValue, reveal.control]));
  assert.deepEqual(dirPlan.reveals.map((reveal) => reveal.leafSha256), filePlan.reveals.map((reveal) => createHash("sha256").update(Buffer.from(reveal.leaf, "hex")).digest("hex")));
  assert.equal(requiredBitsDir(dirPlan), filePlan.reveals.reduce((sum, reveal) => sum + BigInt(reveal.commitValue), 0n) + BigInt(filePlan.fanout.fee));
  // Too little funding is refused, as in the single file.
  assert.throws(() => buildPlanDir({ ...planInput(issuer, 1_000n), collection }), /funding utxo cannot cover the fan-out/);
});

test("more reveals than one fan-out can pay chain their fan-outs, each within the standard weight, and the indexer finds every item", async () => {
  // 9,400 small items with batchSize 1: 9,401 reveals, more outputs than one standard fan-out holds.
  const files: Record<string, Uint8Array> = {};
  for (let number = 1; number <= 9_400; number++) files[`${number}.png`] = Buffer.concat([PNG, Buffer.from(String(number))]);
  const collection = loadCollectionV2(folder(files), profileOf("00".repeat(32), { supply: 9_400, batchSize: 1 }), {}, false);
  const issuer = Buffer.alloc(32, 5);
  const plan = buildPlanDir({ ...planInput(issuer, 10_000_000_000n), collection });
  assert.equal(plan.reveals.length, 9_401);
  assert.equal(plan.fanouts.length, 2);
  // The second fan-out spends the last output of the first, at the funding script.
  assert.equal(plan.fanouts[1].spentTxid, plan.fanouts[0].txid);
  assert.equal(plan.fanouts[1].spentVout, plan.fanouts[0].revealCount);
  assert.equal(plan.fanouts[1].spentScript, plan.funding.script);
  const bound = (k: number) => plan.fanouts[k].raw.length / 2 + 3_800;
  assert.ok(bound(0) <= 400_000 && bound(0) > 390_000, `${bound(0)}`);
  assert.deepEqual(weightChecksDir(plan, bound).map((check) => [check.name, check.pass]), [["reveal weight", true], ["fan-outs", true]]);
  // One fan-out for every reveal would pass the standard weight.
  const one = { ...plan, fanouts: [{ ...plan.fanouts[0], firstReveal: 0, revealCount: 9_401 }], reveals: plan.reveals.map((reveal, index) => ({ ...reveal, fanout: 0, vout: index })) };
  assert.equal(weightChecksDir(one, () => 3_800 + 60 + 43 * 9_402)[1].pass, false);
  assert.ok(requiredBitsDir(plan) < 10_000_000_000n);
  const indexed = await indexerReplayV2(plan, collection, unsignedReplay(plan, collection));
  assert.equal(indexed.pass, true, indexed.detail);
  assert.match(indexed.detail, /9400 of 9400 items authentic/);
});

test("sign into a plan folder resumes after a stop, keeps what is signed, and stops on a file that is not this plan's", async (t) => {
  await init();
  const keys = fastKeyfile(Buffer.from(PASS), undefined, false);
  const issuer = Buffer.from(keys.secrets.issuerPublic, "hex");
  const collection = loadCollectionV2(folder(SAMPLE), profileOf(expectedRoot()), {}, true);
  const work = mkdtempSync(join(tmpdir(), "pins-v2-resume-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const input = { ...planInput(issuer), recoveryPublic: Buffer.from(keys.secrets.recoveryPublic, "hex") };
  writePlanDir(join(work, "plan"), buildPlanDir({ ...input, collection }));
  assert.throws(() => writePlanDir(join(work, "plan"), buildPlanDir({ ...input, collection })), /is not empty/);
  const options = {
    issuerSecret: keys.secrets.issuerSecret,
    issuerPublic: keys.secrets.issuerPublic,
    recoveryPublic: keys.secrets.recoveryPublic,
    expected: { fundingTxid: input.utxo.txid, fundingVout: input.utxo.vout, creator: input.creator, sale: null, holder: null, change: input.change },
    jobs: 2,
  };
  // The funding of --utxo, the creator and the change must be the plan's.
  await assert.rejects(signPlanDir(join(work, "plan"), join(work, "x"), collection, { ...options, expected: { ...options.expected, fundingVout: 0 } }), /does not spend the funding output/);
  await assert.rejects(signPlanDir(join(work, "plan"), join(work, "x"), collection, { ...options, expected: { ...options.expected, change: input.creator } }), /change is not --change/);
  const out = join(work, "signed");
  const first = await signPlanDir(join(work, "plan"), out, collection, options);
  assert.deepEqual([first.signed, first.kept], [3, 0]);
  const reveal1 = readFileSync(join(out, "tx", "reveal-00001.tx"));
  // A stop before the manifest: the signing record is there, one reveal is missing, one was being written.
  rmSync(join(out, "plan.json"));
  writeFileSync(join(out, "signing.json"), `${JSON.stringify({ plan: createHash("sha256").update(readFileSync(join(work, "plan", "plan.json"))).digest("hex") })}\n`);
  rmSync(join(out, "tx", "reveal-00001.tx"));
  writeFileSync(join(out, "tx", "reveal-00001.tx.tmp"), "partial");
  const second = await signPlanDir(join(work, "plan"), out, collection, options);
  assert.deepEqual([second.signed, second.kept], [1, 2]);
  assert.deepEqual(readdirSync(join(out, "tx")).sort(), ["fanout-0000.tx", "reveal-00000.tx", "reveal-00001.tx"]);
  assert.equal(readFileSync(join(out, "tx", "reveal-00001.tx")).length, reveal1.length);
  assert.equal(existsSync(join(out, "signing.json")), false);
  const problems: string[] = [];
  for (const _ of signedReplay(out, readPlanDir(out), problems)) void _;
  assert.deepEqual(problems, []);
  // A finished signed plan is not signed over.
  await assert.rejects(signPlanDir(join(work, "plan"), out, collection, options), /already holds a plan/);
  // A stopped signing with a file that is not what this plan signs stops the run and names the file.
  rmSync(join(out, "plan.json"));
  writeFileSync(join(out, "signing.json"), `${JSON.stringify({ plan: createHash("sha256").update(readFileSync(join(work, "plan", "plan.json"))).digest("hex") })}\n`);
  writeFileSync(join(out, "tx", "reveal-00000.tx"), reveal1);
  await assert.rejects(signPlanDir(join(work, "plan"), out, collection, options), /reveal-00000.tx is in the way: it is not the planned transaction/);
  // The folder of another plan's signing, or any other folder that is not empty, is refused.
  writeFileSync(join(out, "signing.json"), `${JSON.stringify({ plan: "00".repeat(32) })}\n`);
  await assert.rejects(signPlanDir(join(work, "plan"), out, collection, options), /the signing of another plan/);
  mkdirSync(join(work, "other"));
  writeFileSync(join(work, "other", "notes.txt"), "x");
  await assert.rejects(signPlanDir(join(work, "plan"), join(work, "other"), collection, options), /is not empty and is not the signing of this plan/);
  zeroSecrets(keys.secrets);
});

/** A node for broadcast tests: blocks of at most `perBlock` transactions, mined when broadcast sleeps or mines. */
function fakeNode(chain: string, options: { perBlock?: number; spentByOther?: string[]; stopAfterSends?: number; rename?: string } = {}) {
  const blocks: string[][] = [[]];
  const mempool: string[] = [];
  const spent = new Map<string, string>((options.spentByOther ?? []).map((outpoint) => [outpoint, "ee".repeat(32)]));
  const confirmed = new Set<string>();
  const sent: string[] = [];
  let forkFrom = Number.POSITIVE_INFINITY;
  let forks = 0;
  /** The last block leaves the active chain: its transactions go back to the mempool, and a new block takes its place. */
  const reorg = () => {
    const dropped = blocks.pop() ?? [];
    dropped.forEach((txid) => confirmed.delete(txid));
    mempool.unshift(...dropped);
    forkFrom = blocks.length;
    forks += 1;
    blocks.push([]);
  };
  const mine = () => {
    const take = mempool.splice(0, options.perBlock ?? 1_000);
    take.forEach((txid) => confirmed.add(txid));
    blocks.push(take);
  };
  const rpc = {
    async call<T>(method: string, params: unknown[] = []): Promise<T> {
      switch (method) {
        case "getblockchaininfo": return { chain } as T;
        case "gettxout": return (spent.has(`${params[0]}:${params[1]}`) ? null : { value: 1 }) as T;
        case "getrawtransaction": {
          const txid = params[0] as string;
          if (confirmed.has(txid)) return { blockhash: "aa", confirmations: blocks.length - blocks.findIndex((block) => block.includes(txid)) } as T;
          if (mempool.includes(txid)) return {} as T;
          throw new Error("No such mempool or blockchain transaction");
        }
        case "testmempoolaccept": return [{ allowed: true }] as T;
        case "sendrawtransaction": {
          if (options.stopAfterSends !== undefined && sent.length >= options.stopAfterSends) throw new Error("connection refused");
          const raw = Buffer.from(params[0] as string, "hex");
          const input = parseTransaction(raw).inputs[0];
          const txid = txidOfRaw(raw);
          if (spent.has(`${input.prevTxid}:${input.prevVout}`)) throw new Error("txn-mempool-conflict");
          spent.set(`${input.prevTxid}:${input.prevVout}`, txid);
          mempool.push(txid);
          sent.push(txid);
          return (options.rename ?? txid) as T;
        }
        case "prioritisetransaction": return true as T;
        case "getnewaddress": return "addr" as T;
        case "generatetoaddress": mine(); return [] as T;
        case "getblockcount": return (blocks.length - 1) as T;
        case "getblockhash": return `h${params[0]}${Number(params[0]) >= forkFrom ? `x${forks}` : ""}` as T;
        case "getblock": return { tx: blocks[Number.parseInt(String(params[0]).slice(1), 10)] } as T;
        default: throw new Error(`unexpected ${method}`);
      }
    },
  };
  return { rpc: rpc as never, sent, blocks, mine, reorg, confirmed, setStop: (n: number | undefined) => { options.stopAfterSends = n; } };
}

/** A signed plan folder of the sample, one item per reveal: a fan-out, the genesis and four item reveals. */
async function signedSample(network: "regtest" | "testnet4") {
  await init();
  const keys = fastKeyfile(Buffer.from(PASS), undefined, false);
  const issuer = Buffer.from(keys.secrets.issuerPublic, "hex");
  const collection = loadCollectionV2(folder(SAMPLE), profileOf(expectedRoot(), { batchSize: 1 }), {}, true);
  const work = scratch("pins-v2-broadcast-");
  const base = planInput(issuer);
  const input = {
    ...base,
    network,
    creator: p2mrAddressFromPubkey(Buffer.alloc(32, 2), network),
    change: p2mrAddressFromPubkey(Buffer.alloc(32, 3), network),
    recoveryPublic: Buffer.from(keys.secrets.recoveryPublic, "hex"),
  };
  writePlanDir(join(work, "plan"), buildPlanDir({ ...input, collection }));
  const out = join(work, "signed");
  const { plan } = await signPlanDir(join(work, "plan"), out, collection, {
    issuerSecret: keys.secrets.issuerSecret,
    issuerPublic: keys.secrets.issuerPublic,
    recoveryPublic: keys.secrets.recoveryPublic,
    expected: { fundingTxid: input.utxo.txid, fundingVout: input.utxo.vout, creator: input.creator, sale: null, holder: null, change: input.change },
    jobs: 3,
  });
  zeroSecrets(keys.secrets);
  return { work, out, plan };
}

test("broadcast of a plan folder puts many reveals in a block, the genesis first, and resumes without sending twice", async () => {
  const { work, out, plan } = await signedSample("regtest");
  assert.equal(plan.reveals.length, 5);
  const all = [plan.fanouts[0].txid, ...plan.reveals.map((reveal) => reveal.txid)];
  const quiet = { network: "regtest" as const, confirmPollMs: 1, log: () => {} };
  // A fresh run: the fan-out, then the genesis alone, then every item reveal in one block.
  const fresh = fakeNode("regtest");
  const result = await broadcastPlanDir(out, fresh.rpc, { ...quiet, sleep: async () => fresh.mine() });
  assert.deepEqual(fresh.sent, all);
  assert.deepEqual(fresh.blocks.slice(1), [[all[0]], [all[1]], all.slice(2)]);
  assert.equal(result.blocks, 3);
  // The window: with room for one reveal at a time, each item has a block of its own, still in order.
  const narrow = fakeNode("regtest");
  await broadcastPlanDir(out, narrow.rpc, { ...quiet, windowBytes: 1, sleep: async () => narrow.mine() });
  assert.deepEqual(narrow.blocks.slice(1), all.map((txid) => [txid]));
  // Stopped after three sends (the node went away), then run again on the same node: nothing is sent twice.
  const stopped = fakeNode("regtest", { stopAfterSends: 3 });
  await assert.rejects(broadcastPlanDir(out, stopped.rpc, { ...quiet, sleep: async () => stopped.mine() }), /connection refused/);
  assert.equal(stopped.sent.length, 3);
  stopped.setStop(undefined);
  const again = await broadcastPlanDir(out, stopped.rpc, { ...quiet, sleep: async () => stopped.mine() });
  assert.deepEqual(stopped.sent, all);
  assert.equal(new Set(stopped.sent).size, all.length);
  assert.ok(again.skipped >= 2);
  // Everything confirmed: a rerun sends nothing.
  const before = stopped.sent.length;
  await broadcastPlanDir(out, stopped.rpc, { ...quiet, sleep: async () => stopped.mine() });
  assert.equal(stopped.sent.length, before);
  // With --mine the blocks are mined by broadcast itself.
  const mined = fakeNode("regtest");
  await broadcastPlanDir(out, mined.rpc, { ...quiet, mine: true });
  assert.deepEqual(mined.blocks.slice(1), [[all[0]], [all[1]], all.slice(2)]);
  // The output a reveal spends is spent by another transaction: stop there, and send nothing after it.
  const conflict = fakeNode("regtest", { spentByOther: [`${plan.fanouts[0].txid}:2`] });
  await assert.rejects(broadcastPlanDir(out, conflict.rpc, { ...quiet, sleep: async () => conflict.mine() }), /batch-1: the output it spends, .* is spent by another transaction/);
  assert.deepEqual(conflict.sent, all.slice(0, 3));
  // The node answers with another txid: stop.
  const renamed = fakeNode("regtest", { rename: "ff".repeat(32) });
  await assert.rejects(broadcastPlanDir(out, renamed.rpc, { ...quiet, sleep: async () => renamed.mine() }), /the node took it as f+, not/);
  assert.equal(renamed.sent.length, 1);
  // A file that is not the one the manifest names is never sent.
  const file = join(out, "tx", "reveal-00001.tx");
  const good = readFileSync(file);
  writeFileSync(file, Buffer.concat([good, Buffer.of(0)]));
  const wrong = fakeNode("regtest");
  await assert.rejects(broadcastPlanDir(out, wrong.rpc, { ...quiet, sleep: async () => wrong.mine() }), /reveal-00001.tx is not the file the signed manifest names/);
  assert.deepEqual(wrong.sent, all.slice(0, 2));
  writeFileSync(file, good);
  // An unsigned plan folder, or a plan of another network, is refused.
  await assert.rejects(broadcastPlanDir(join(work, "plan"), fresh.rpc, quiet), /is not a signed plan/);
  await assert.rejects(broadcastPlanDir(out, fresh.rpc, { ...quiet, network: "mainnet", typed: "mainnet" }), /the plan is for regtest, not mainnet/);
});

test("broadcast of a plan folder stops when a block it read leaves the active chain, and a new run finishes", async () => {
  const { out, plan } = await signedSample("regtest");
  const node = fakeNode("regtest");
  let sleeps = 0;
  const quiet = { network: "regtest" as const, confirmPollMs: 1, log: () => {} };
  // The fan-out is mined, then the block that holds the genesis is replaced by an empty one.
  await assert.rejects(broadcastPlanDir(out, node.rpc, { ...quiet, sleep: async () => { sleeps += 1; if (sleeps === 3) node.reorg(); else node.mine(); } }), /the chain reorganized: block 2 is no longer h2\. Stopped/);
  assert.equal(node.sent.length, 2 + plan.reveals.length - 1);
  const again = await broadcastPlanDir(out, node.rpc, { ...quiet, sleep: async () => node.mine() });
  assert.equal(new Set(node.sent).size, node.sent.length, "nothing was sent twice");
  assert.equal(again.reveals.length, plan.reveals.length);
  assert.equal(node.confirmed.size, 1 + plan.reveals.length);
});

test("a pins-collection/2 plan folder broadcasts on testnet4 with the pins marker, once the network name is typed", async () => {
  const { out, plan } = await signedSample("testnet4");
  assert.equal(plan.marker, "70696e73");
  const node = fakeNode("testnet4");
  const quiet = { network: "testnet4" as const, confirmPollMs: 1, log: () => {}, sleep: async () => node.mine() };
  await assert.rejects(broadcastPlanDir(out, node.rpc, quiet), /refusing to broadcast on testnet4 until that name is typed/);
  await assert.rejects(broadcastPlanDir(out, node.rpc, { ...quiet, typed: "mainnet" }), /refusing to broadcast on testnet4 until that name is typed/);
  assert.deepEqual(node.sent, []);
  await broadcastPlanDir(out, node.rpc, { ...quiet, typed: "testnet4" });
  assert.equal(node.sent.length, 6);
  // On a public network the items wait until the genesis has GENESIS_DEPTH confirmations.
  const genesisBlock = node.blocks.findIndex((block) => block.includes(plan.reveals[0].txid));
  const firstItemBlock = node.blocks.findIndex((block) => block.includes(plan.reveals[1].txid));
  assert.equal(firstItemBlock - genesisBlock, GENESIS_DEPTH.testnet4);
  // Mining from the tool stays regtest only.
  await assert.rejects(broadcastPlanDir(out, fakeNode("testnet4").rpc, { ...quiet, typed: "testnet4", mine: true }), /regtest only/);
});

test("broadcast of a plan folder returns once every item has GENESIS_DEPTH confirmations, stops on a reorganization, and resumes", async () => {
  const { out, plan } = await signedSample("testnet4");
  const quiet = { network: "testnet4" as const, typed: "testnet4", confirmPollMs: 1, log: () => {} };
  const items = plan.reveals.slice(1).map((reveal) => reveal.txid);
  const depthOf = (node: ReturnType<typeof fakeNode>, txid: string) => node.blocks.length - node.blocks.findIndex((block) => block.includes(txid));
  // PINS-5 §7: anything after the closing in chain order is not an item, so a closing must not follow shallow items.
  const node = fakeNode("testnet4");
  await broadcastPlanDir(out, node.rpc, { ...quiet, sleep: async () => node.mine() });
  for (const txid of items) assert.ok(depthOf(node, txid) >= GENESIS_DEPTH.testnet4, "broadcast returned before every item had its depth");
  // The block of the items leaves the active chain while broadcast waits for their depth: it stops, and a new run
  // sends nothing twice and returns once every item is deep again.
  const forked = fakeNode("testnet4");
  let reorged = false;
  const sleep = async () => {
    if (!reorged && items.every((txid) => forked.blocks.at(-1)?.includes(txid))) {
      reorged = true;
      forked.reorg();
    } else forked.mine();
  };
  await assert.rejects(broadcastPlanDir(out, forked.rpc, { ...quiet, sleep }), /the chain reorganized/);
  const sentBefore = forked.sent.length;
  await broadcastPlanDir(out, forked.rpc, { ...quiet, sleep: async () => forked.mine() });
  assert.equal(forked.sent.length, sentBefore, "nothing was sent twice");
  assert.equal(new Set(forked.sent).size, forked.sent.length);
  for (const txid of items) assert.ok(depthOf(forked, txid) >= GENESIS_DEPTH.testnet4);
});

test("close takes a pins-collection/2 profile, and the records of a sale refuse it", (t) => {
  const work = mkdtempSync(join(tmpdir(), "pins-v2-close-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "profile.json"), JSON.stringify(profileOf("aa".repeat(32))));
  // No key file: the profile is read and checked before the keyfile is opened.
  const unsold = cli(["unsold-address", "--collection", "profile.json", "--unsold-address", "x"], work);
  assert.match(unsold.stderr, /declares no sale, so there is no pins-unsold-address\/1 record/);
  const close = cli(["close", "--collection", "profile.json"], work);
  assert.match(close.stderr, /missing --pub/);
});

test("the zip path refuses a pins-collection/2 profile instead of writing a genesis of neither schema", (t) => {
  const work = mkdtempSync(join(tmpdir(), "pins-v2-zip-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  // A profile that the pins-collection/1 parser accepts, with the schema of section 3.1.
  writeFileSync(join(work, "profile.json"), JSON.stringify({ name: "Mixed", namePrefix: "Mixed #", supply: 4, first: 1, schema: "pins-collection/2", itemType: "image/png", root: "aa".repeat(32), sale: false, batchSize: 4 }));
  for (const command of ["root", "assign", "plan"]) {
    assert.match(cli([command, "--collection", "profile.json", "--zip", "collection.zip"], work).stderr, /use --dir instead of --zip/, command);
  }
});
