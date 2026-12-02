// SPDX-License-Identifier: Apache-2.0

/**
 * A `pins-collection/2` collection from a folder of files (PINS-5 §3.1, §4, §5.4, §9.1).
 *
 * Every item keeps its own content type and its exact bytes: nothing is converted or canonicalized.
 * This module reads the folder, decides each content type, builds the item metadata, the leaves, the
 * root, the leaf list, the genesis map and `collection.json`, and splits the items into reveals. `plan`,
 * `sign` and `preflight` all call it with the same flags, so the three agree on every byte.
 *
 * The rules for the folder are those a browser inscriber that writes `pins-collection/2` also uses:
 *   <n>.<ext>        item n, any extension;
 *   <n>.json         the metadata of item n when item n has another file, or when it is in a json/
 *                    folder; otherwise it is item n itself, a JSON item;
 *   collection.json  optional, at any depth.
 * Names may have leading zeros. Hidden files and __MACOSX/ are skipped.
 *
 * The reference inscriber writes a `pins-collection/2` collection with no sale: no `sale_commitment`,
 * no reserve, no price. Wherever a value is in doubt (bytes that name no type, `--content-types` that
 * contradicts a known signature, a metadata name that does not match), it stops and says why instead of
 * guessing.
 */
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { hexToBytes } from "@qbit-oss/protocol";
import { canonicalCollectionJson, canonicalMetadataCbor, encodeCbor } from "../collection/canonical.mjs";
import { leafHashV2, merkleRoot } from "../protocol/merkle.mjs";
import { collectionView } from "../indexer/collection.ts";
import { parseTransaction, toChainBlock } from "../indexer/chain.ts";
import { Indexer } from "../indexer/pins.ts";
import { decodeCbor } from "../indexer/cbor.ts";
import { COLLECTION_SCHEMA_V2 } from "./price.ts";
import { assertContentType } from "./single.ts";
import { itemEnvelope, type RevealItem } from "./reveal.ts";
import { parseEnvelopes } from "./script.ts";
import { revealWeight } from "./weight.ts";
import { groupLeaf, revealGroups, type MintPlan, type PlanContent } from "./plan.ts";
import type { MintNetwork } from "./network.ts";
import type { Check } from "./preflight.ts";

export { COLLECTION_SCHEMA_V2 };

/** The largest reveal this module packs when the profile gives no batchSize: 2,000 bytes under the standard 400,000. */
export const REVEAL_MARGIN = 398_000;
/** The 32-byte key push and OP_CHECKSIGPQC at the start of every reveal leaf. */
const KEY_PUSH = 34;

// ---------------------------------------------------------------- profile

/** The profile of a `pins-collection/2` collection. It declares no sale. */
export type ProfileV2 = {
  schema: typeof COLLECTION_SCHEMA_V2;
  name: string;
  namePrefix: string;
  supply: number;
  first: number;
  root: string;
  sale: false;
  /** Items per reveal. Left out, the items are packed in order, as many per reveal as fit under REVEAL_MARGIN. */
  batchSize?: number;
};

const PROFILE_KEYS = new Set(["schema", "name", "namePrefix", "supply", "first", "root", "sale", "batchSize"]);

/** Whether a parsed profile file names the `pins-collection/2` schema. */
export function isProfileV2(value: unknown): boolean {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && (value as { schema?: unknown }).schema === COLLECTION_SCHEMA_V2;
}

/**
 * Reads a `pins-collection/2` profile. It is stricter than the `pins-collection/1` profile: an unknown key, an
 * `itemType` (the schema has none), reserve fields or `"sale": true` are refused, so a typo cannot be ignored.
 */
export function parseProfileV2(value: unknown): ProfileV2 {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("collection profile must be an object");
  const profile = value as Record<string, unknown>;
  if (profile.schema !== COLLECTION_SCHEMA_V2) throw new Error(`a folder collection needs a profile with schema ${COLLECTION_SCHEMA_V2}`);
  if ("itemType" in profile) throw new Error(`a ${COLLECTION_SCHEMA_V2} profile has no itemType: each item has its own content type`);
  for (const key of Object.keys(profile)) {
    if (!PROFILE_KEYS.has(key)) throw new Error(`the ${COLLECTION_SCHEMA_V2} profile has an unknown key ${key}`);
  }
  if (profile.sale !== false) throw new Error(`the reference inscriber writes a ${COLLECTION_SCHEMA_V2} collection with no sale: the profile needs "sale": false`);
  if (typeof profile.name !== "string" || profile.name.length === 0) throw new Error("collection profile needs a name");
  if (typeof profile.namePrefix !== "string") throw new Error("collection profile needs a namePrefix");
  if (!Number.isSafeInteger(profile.supply) || (profile.supply as number) < 1) throw new Error("collection profile supply must be a positive integer");
  if (!Number.isSafeInteger(profile.first) || (profile.first as number) < 0) throw new Error("collection profile first must be a non-negative integer");
  if ((profile.first as number) + (profile.supply as number) > 2 ** 32) throw new Error("the item numbers do not fit in 32 bits");
  if (typeof profile.root !== "string" || !/^[0-9a-f]{64}$/.test(profile.root)) throw new Error("collection profile root must be 64 lowercase hex characters");
  if (profile.batchSize !== undefined && (!Number.isSafeInteger(profile.batchSize) || (profile.batchSize as number) < 1)) throw new Error("collection profile batchSize must be a positive integer");
  return {
    schema: COLLECTION_SCHEMA_V2,
    name: profile.name,
    namePrefix: profile.namePrefix,
    supply: profile.supply as number,
    first: profile.first as number,
    root: profile.root,
    sale: false,
    ...(profile.batchSize === undefined ? {} : { batchSize: profile.batchSize as number }),
  };
}

// ---------------------------------------------------------------- content types

const MAGIC: [string, number[]][] = [
  ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["image/jpeg", [0xff, 0xd8, 0xff]],
  ["image/gif", [0x47, 0x49, 0x46, 0x38]],
  ["application/pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ["model/gltf-binary", [0x67, 0x6c, 0x54, 0x46]],
  ["audio/flac", [0x66, 0x4c, 0x61, 0x43]],
  ["font/woff2", [0x77, 0x4f, 0x46, 0x32]],
  ["font/woff", [0x77, 0x4f, 0x46, 0x46]],
];

const startsWith = (bytes: Uint8Array, signature: number[], at = 0): boolean => signature.every((value, index) => bytes[at + index] === value);

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function brandAt(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

const ISO_AVIF = new Set(["avif", "avis"]);
const ISO_HEIC = new Set(["heic", "heix"]);
const ISO_HEIF = new Set(["heif"]);
const ISO_MP4 = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "dash", "M4V", "M4V "]);

/**
 * The type of an ISO-BMFF file, from its `ftyp` major brand and compatible brands. Only an explicit
 * allowlist is mapped: AVIF, HEIC, HEIF, known MPEG-4 brands and QuickTime. An unknown brand, or a
 * generic brand such as `mif1` with no more specific companion, returns null. At most 32 brands are
 * read, and never past the end of the buffer, even when the box claims a huge size.
 */
function typeFromIsoBmff(bytes: Uint8Array): string | null {
  if (bytes.length < 12 || !startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) return null;
  const size = bytes.length >= 4 ? ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0 : 0;
  if (size === 1) return null;
  const declaredEnd = size === 0 ? bytes.length : size;
  const end = Math.min(bytes.length, declaredEnd, 16 + 4 * 32);
  const brands: string[] = [brandAt(bytes, 8)];
  for (let at = 16; at + 4 <= end; at += 4) brands.push(brandAt(bytes, at));
  if (brands.some((brand) => ISO_AVIF.has(brand))) return "image/avif";
  if (brands.some((brand) => ISO_HEIC.has(brand))) return "image/heic";
  if (brands.some((brand) => ISO_HEIF.has(brand))) return "image/heif";
  if (brands[0] === "qt  ") return "video/quicktime";
  if (brands.some((brand) => ISO_MP4.has(brand))) return "video/mp4";
  return null;
}

/** WebM or Matroska, from the EBML DocType in the first 256 bytes. An EBML file with no DocType is unknown. */
function typeFromEbml(bytes: Uint8Array): string | null {
  if (!startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  const limit = Math.min(bytes.length, 256);
  for (let at = 4; at + 3 < limit; at++) {
    if (bytes[at] !== 0x42 || bytes[at + 1] !== 0x82) continue;
    const sizeByte = bytes[at + 2];
    if ((sizeByte & 0x80) === 0) continue;
    const length = sizeByte & 0x7f;
    if (length === 0 || at + 3 + length > bytes.length) continue;
    const name = String.fromCharCode(...bytes.subarray(at + 3, at + 3 + length));
    if (name === "webm") return "video/webm";
    if (name === "matroska") return "video/x-matroska";
  }
  return null;
}

function typeFromOgg(bytes: Uint8Array): string | null {
  if (!startsWith(bytes, [0x4f, 0x67, 0x67, 0x53]) || bytes.length < 27) return null;
  const segments = bytes[26];
  const start = 27 + segments;
  if (bytes.length < start + 5) return null;
  if (startsWith(bytes, [0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73], start)) return "audio/ogg";
  if (startsWith(bytes, [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], start)) return "audio/opus";
  if (startsWith(bytes, [0x80, 0x74, 0x68, 0x65, 0x6f, 0x72, 0x61], start)) return "video/ogg";
  if (startsWith(bytes, [0x7f, 0x46, 0x4c, 0x41, 0x43], start)) return "audio/ogg";
  return null;
}

function isMpegAudioFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 3 || bytes[0] !== 0xff || (bytes[1] & 0xe0) !== 0xe0) return false;
  const layer = (bytes[1] >> 1) & 0x3;
  const bitrate = (bytes[2] >> 4) & 0xf;
  const sampling = (bytes[2] >> 2) & 0x3;
  return layer !== 0 && bitrate !== 0xf && sampling !== 0x3;
}

const TEXT_SPACE = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x20]);

function skipMarkupPreamble(text: string): { rest: string; htmlDoctype: boolean } {
  let i = 0;
  let htmlDoctype = false;
  while (i < text.length) {
    while (i < text.length && " \t\r\n\f".includes(text[i] as string)) i += 1;
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end < 0) return { rest: text.slice(i), htmlDoctype };
      i = end + 2;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) return { rest: text.slice(i), htmlDoctype };
      i = end + 3;
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(text.slice(i))) {
      const end = text.indexOf(">", i);
      if (end < 0) return { rest: text.slice(i), htmlDoctype };
      htmlDoctype = /^<!DOCTYPE\s+html\b/i.test(text.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    break;
  }
  return { rest: text.slice(i), htmlDoctype };
}

/**
 * SVG, HTML, JSON and glTF from the text itself, only when the first non-space byte is `<`, `{` or
 * `[` and the whole file is UTF-8. Plain text, Markdown, CSS and JavaScript have no such signature.
 */
function typeFromText(bytes: Uint8Array): string | null {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  let i = start;
  while (i < bytes.length && TEXT_SPACE.has(bytes[i] as number)) i += 1;
  if (i >= bytes.length) return null;
  const first = bytes[i] as number;
  if (first !== 0x3c && first !== 0x7b && first !== 0x5b) return null;
  if (!isUtf8(bytes)) return null;
  const text = new TextDecoder("utf-8").decode(start === 0 ? bytes : bytes.subarray(start));
  if (first === 0x3c) {
    const { rest, htmlDoctype } = skipMarkupPreamble(text);
    if (/^<svg\b/i.test(rest)) return "image/svg+xml";
    if (htmlDoctype || /^<html\b/i.test(rest)) return "text/html;charset=utf-8";
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    if (!Array.isArray(parsed)) {
      const asset = (parsed as { asset?: unknown }).asset;
      if (asset && typeof asset === "object" && !Array.isArray(asset) && typeof (asset as { version?: unknown }).version === "string") {
        return "model/gltf+json";
      }
    }
    return "application/json";
  } catch {
    return null;
  }
}

/** The type that a precise, allowlisted signature in the bytes shows, or null when none does. The file name is not used. */
export function typeFromBytes(bytes: Uint8Array): string | null {
  for (const [type, signature] of MAGIC) if (startsWith(bytes, signature)) return type;
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8)) return "audio/wav";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x41, 0x56, 0x49, 0x20], 8)) return "video/x-msvideo";
  const iso = typeFromIsoBmff(bytes);
  if (iso || (bytes.length >= 8 && startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4))) return iso;
  const ebml = typeFromEbml(bytes);
  if (ebml || startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return ebml;
  const ogg = typeFromOgg(bytes);
  if (ogg || startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return ogg;
  if (startsWith(bytes, [0x49, 0x44, 0x33]) || isMpegAudioFrame(bytes)) return "audio/mpeg";
  if (bytes.length >= 6 && startsWith(bytes, [0x00, 0x00, 0x01, 0x00]) && (bytes[4] !== 0 || bytes[5] !== 0)) return "image/x-icon";
  if (startsWith(bytes, [0x00, 0x01, 0x00, 0x00]) || startsWith(bytes, [0x74, 0x72, 0x75, 0x65])) return "font/ttf";
  if (startsWith(bytes, [0x4f, 0x54, 0x54, 0x4f])) return "font/otf";
  if (startsWith(bytes, [0x42, 0x4d])) return "image/bmp";
  return typeFromText(bytes);
}

function mimeEssence(value: string): string {
  return value.split(";")[0].trim().toLowerCase();
}

/**
 * The content type of one item file, from a precise signature in its bytes. The file name and its
 * extension are never used. Throws when the bytes name no type: pass the type yourself with
 * `--content-types`.
 */
export function detectContentType(fileName: string, bytes: Uint8Array): string {
  const fromBytes = typeFromBytes(bytes);
  if (fromBytes) return fromBytes;
  throw new Error(`${fileName}: the file type is not known from its bytes; give its content type in --content-types`);
}

/** `--content-types`: a JSON object from item number to a well-formed MIME type, for files whose bytes name no type. */
export function parseContentTypes(value: unknown): Map<number, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("--content-types must be a JSON object from item number to content type");
  const out = new Map<number, string>();
  for (const [key, type] of Object.entries(value as Record<string, unknown>)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error(`--content-types key ${key} is not an item number`);
    if (typeof type !== "string") throw new Error(`--content-types value of item ${key} is not text`);
    out.set(Number(key), assertContentType(type));
  }
  return out;
}

/** Refuse `--content-types` only when it names a different type than a known byte signature. Parameters such as charset are ignored in the comparison. */
export function contentTypeForItem(fileName: string, bytes: Uint8Array, given?: string): string {
  const fromBytes = typeFromBytes(bytes);
  if (given !== undefined) {
    if (fromBytes && mimeEssence(given) !== mimeEssence(fromBytes)) {
      throw new Error(`${fileName}: the bytes are ${fromBytes} but --content-types says ${given}`);
    }
    return given;
  }
  if (fromBytes) return fromBytes;
  throw new Error(`${fileName}: the file type is not known from its bytes; give its content type in --content-types`);
}

// ---------------------------------------------------------------- the folder

type FolderFile = { path: string; bytes: Uint8Array; isJson: boolean };

/** What a folder holds, sorted by the rules at the top of this module. */
export type FolderV2 = {
  first: number;
  numbers: number[];
  items: Map<number, FolderFile>;
  metas: Map<number, Uint8Array>;
  collection: { path: string; bytes: Uint8Array } | null;
  skipped: string[];
};

function walk(dir: string, root: string, out: { path: string; bytes: Uint8Array }[], skipped: string[]): void {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const rel = relative(root, full).split(sep).join("/");
    if (entry.startsWith(".") || entry === "__MACOSX") {
      skipped.push(rel);
      continue;
    }
    const info = lstatSync(full);
    if (info.isSymbolicLink()) throw new Error(`${rel} is a symbolic link; copy the file into the folder instead`);
    if (info.isDirectory()) walk(full, root, out, skipped);
    else if (info.isFile()) out.push({ path: rel, bytes: new Uint8Array(readFileSync(full)) });
    else skipped.push(rel);
  }
}

/** Sort a list of files (path relative to the folder, bytes). Throws on the first problem. */
export function sortFilesV2(files: { path: string; bytes: Uint8Array }[], skipped: string[] = []): FolderV2 {
  const byNumber = new Map<number, FolderFile[]>();
  const metas = new Map<number, Uint8Array>();
  let collection: FolderV2["collection"] = null;
  const ignored = [...skipped];
  for (const { path, bytes } of files) {
    const base = path.split("/").pop() ?? path;
    if (base.toLowerCase() === "collection.json") {
      if (collection) throw new Error(`there is more than one collection.json (${collection.path}, ${path})`);
      collection = { path, bytes };
      continue;
    }
    const match = /^0*(\d+)\.([A-Za-z0-9]+)$/.exec(base);
    if (!match) {
      ignored.push(path);
      continue;
    }
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number)) throw new Error(`${path}: the item number is too large`);
    const isJson = match[2].toLowerCase() === "json";
    if (isJson && /(^|\/)json\//i.test(path)) {
      if (metas.has(number)) throw new Error(`metadata ${number} appears twice`);
      metas.set(number, bytes);
      continue;
    }
    if (!byNumber.has(number)) byNumber.set(number, []);
    byNumber.get(number)?.push({ path, bytes, isJson });
  }
  const items = new Map<number, FolderFile>();
  for (const [number, list] of byNumber) {
    const others = list.filter((file) => !file.isJson);
    const jsons = list.filter((file) => file.isJson);
    if (others.length > 1) throw new Error(`item ${number} appears twice (${others.map((file) => file.path).join(", ")})`);
    if (jsons.length > 1) throw new Error(`item ${number} has two JSON files (${jsons.map((file) => file.path).join(", ")})`);
    if (others.length === 1) {
      items.set(number, others[0]);
      if (jsons.length === 1) {
        if (metas.has(number)) throw new Error(`metadata ${number} appears twice`);
        metas.set(number, jsons[0].bytes);
      }
    } else items.set(number, jsons[0]);
  }
  const numbers = [...items.keys()].sort((a, b) => a - b);
  if (numbers.length === 0) throw new Error("no items found: name them 1.png, 2.gif, 3.webp, ... (any type)");
  const first = numbers[0];
  const gap = numbers.find((number, index) => number !== first + index);
  if (gap !== undefined) throw new Error(`item numbers must run without gaps from ${first}: found ${gap} where ${first + numbers.indexOf(gap)} was expected`);
  if (metas.size > 0) {
    const missing = numbers.filter((number) => !metas.has(number));
    if (missing.length) throw new Error(`metadata must cover every item or none: ${missing.slice(0, 5).join(", ")} has no .json file`);
    const extra = [...metas.keys()].filter((number) => !items.has(number));
    if (extra.length) throw new Error(`metadata ${extra.slice(0, 5).join(", ")} has no item`);
  }
  return { first, numbers, items, metas, collection, skipped: ignored };
}

/** Read and sort a folder. Symbolic links are refused, so the files read are the files in the folder. */
export function readFolderV2(dir: string): FolderV2 {
  const files: { path: string; bytes: Uint8Array }[] = [];
  const skipped: string[] = [];
  walk(dir, dir, files, skipped);
  return sortFilesV2(files, skipped);
}

// ---------------------------------------------------------------- the collection

/** One item as it is inscribed: its number, its file, its exact body, content type and field 5. */
export type ItemV2 = { number: number; file: string; body: Uint8Array; contentType: string; metadata: Uint8Array };

/** The whole collection as it is inscribed, before the issuer key is known. */
export type CollectionV2 = {
  profile: ProfileV2;
  items: ItemV2[];
  leaves: Uint8Array[];
  leafList: Uint8Array;
  root: string;
  collectionJson: Uint8Array;
  /** `[start, count]` of each reveal after the genesis, as indexes into `items`. */
  batches: { start: number; count: number }[];
  skipped: string[];
};

export type LoadOptions = {
  /** `--content-types`: the content type of items whose bytes name no type. Refused when it contradicts a known signature. */
  contentTypes?: Map<number, string>;
  /** `--collection-json`: the collection.json to inscribe, when the folder has none. */
  collectionJson?: Uint8Array;
  /** `--cover`: an item number written as `"cover"` in collection.json. Left out, collection.json is not changed. */
  cover?: number;
};

/** The `pins-item/1` field 5 of an item (PINS-4 §3). Without a metadata file it is the name and no attributes. */
function metadataOf(folder: FolderV2, number: number, namePrefix: string): Uint8Array {
  const want = `${namePrefix}${number}`;
  const source = folder.metas.get(number);
  let record: unknown = { meta: { name: want, attributes: [] } };
  if (source) {
    try {
      record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source));
    } catch {
      throw new Error(`metadata ${number} is not valid UTF-8 JSON`);
    }
  }
  const bytes = new Uint8Array(canonicalMetadataCbor(record));
  const name = (decodeCbor(bytes) as { meta?: { name?: unknown } }).meta?.name;
  if (name !== want) throw new Error(`item ${number} is named ${JSON.stringify(name)}; PINS needs ${JSON.stringify(want)}, the name prefix and then the number`);
  return bytes;
}

/**
 * collection.json as it is inscribed (PINS-4 §6): compact JSON, source key order, `largeImageFormat` removed,
 * one newline. Without a source it is `{"name": <name>}`. A cover adds `"cover": N` (a later one replaces an
 * earlier one and keeps its place). It is a display hint for explorers, not PINS data: nothing in the genesis
 * map or in which items are authentic depends on it. Without a cover nothing is added.
 */
export function collectionJsonV2(source: Uint8Array | null, input: { name: string; first: number; supply: number; cover?: number }): Uint8Array {
  const text = source === null ? JSON.stringify({ name: input.name }) : new TextDecoder("utf-8", { fatal: true }).decode(source);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("collection.json is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("collection.json must be a JSON object");
  const doc = parsed as Record<string, unknown>;
  const inRange = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= input.first && (value as number) < input.first + input.supply;
  if (input.cover !== undefined) {
    if (!inRange(input.cover)) throw new Error(`--cover must be an item number, from ${input.first} to ${input.first + input.supply - 1}`);
    doc.cover = input.cover;
  } else if ("cover" in doc && !inRange(doc.cover)) {
    throw new Error(`collection.json has a cover that is not an item number from ${input.first} to ${input.first + input.supply - 1}`);
  }
  return new Uint8Array(canonicalCollectionJson(Buffer.from(JSON.stringify(doc))));
}

/** Field 5 of the genesis (PINS-5 §3.1): the seven keys in their order, and no sale_commitment, reserve or item_type. */
export function genesisFieldV2(input: { name: string; supply: number; first: number; namePrefix: string; root: string; issuer: string }): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(input.root)) throw new Error("the root must be 64 lowercase hex characters");
  if (!/^[0-9a-f]{64}$/.test(input.issuer)) throw new Error("the issuer must be 64 lowercase hex characters");
  return new Uint8Array(encodeCbor({
    schema: COLLECTION_SCHEMA_V2,
    name: input.name,
    supply: input.supply,
    first: input.first,
    name_prefix: input.namePrefix,
    root: input.root,
    issuer: input.issuer,
  }));
}

/** The leaf of PINS-5 §5.4: number, the raw content type bytes, the body and field 5. */
export function leafOfItem(item: Pick<ItemV2, "number" | "contentType" | "body" | "metadata">): Uint8Array {
  return new Uint8Array(leafHashV2(item.number, new TextEncoder().encode(item.contentType), item.body, item.metadata));
}

/**
 * The reveals after the genesis, in item order. With a batch size, every reveal has that many items and the
 * last has the rest. Without one, each reveal takes items while it stays at or under REVEAL_MARGIN.
 */
export function batchesV2(items: RevealItem[], batchSize?: number): { start: number; count: number }[] {
  const out: { start: number; count: number }[] = [];
  if (batchSize !== undefined) {
    for (let start = 0; start < items.length; start += batchSize) out.push({ start, count: Math.min(batchSize, items.length - start) });
    return out;
  }
  let start = 0;
  let count = 0;
  let leafLength = KEY_PUSH;
  items.forEach((item, index) => {
    const grown = leafLength + itemEnvelope(item, count).length;
    if (count > 0 && revealWeight(grown, count + 1) <= REVEAL_MARGIN) {
      leafLength = grown;
      count += 1;
      return;
    }
    if (count > 0) out.push({ start, count });
    start = index;
    count = 1;
    leafLength = KEY_PUSH + itemEnvelope(item, 0).length;
    if (revealWeight(leafLength, 1) > REVEAL_MARGIN) throw new Error(`the item at position ${index + 1} does not fit in one reveal: its envelope is ${leafLength - KEY_PUSH} bytes`);
  });
  if (count > 0) out.push({ start, count });
  return out;
}

/**
 * The collection from the folder and the profile. Throws on anything in doubt: the folder must hold exactly
 * the profile's items, from `first`, and their leaves must fold to the profile's root (when `checkRoot`).
 */
export function loadCollectionV2(dir: string, profile: ProfileV2, options: LoadOptions = {}, checkRoot = true): CollectionV2 {
  const folder = readFolderV2(dir);
  if (folder.first !== profile.first) throw new Error(`the folder's first item is ${folder.first}, but the collection profile says first ${profile.first}`);
  if (folder.numbers.length !== profile.supply) throw new Error(`the folder holds ${folder.numbers.length} items, but the collection profile says supply ${profile.supply}`);
  for (const number of options.contentTypes?.keys() ?? []) {
    if (!folder.items.has(number)) throw new Error(`--content-types names item ${number}, which is not in the folder`);
  }
  if (folder.collection && options.collectionJson) throw new Error(`the folder has ${folder.collection.path}; leave out --collection-json, or remove the file`);
  const items: ItemV2[] = folder.numbers.map((number) => {
    const file = folder.items.get(number) as FolderFile;
    if (file.bytes.length === 0) throw new Error(`item ${number} (${file.path}) is empty`);
    const contentType = contentTypeForItem(file.path, file.bytes, options.contentTypes?.get(number));
    return { number, file: file.path, body: file.bytes, contentType: assertContentType(contentType), metadata: metadataOf(folder, number, profile.namePrefix) };
  });
  const leaves = items.map(leafOfItem);
  const root = merkleRoot(leaves) as string;
  if (checkRoot && root !== profile.root) throw new Error(`merkle root ${root} is not the collection root`);
  const collectionJson = collectionJsonV2(options.collectionJson ?? folder.collection?.bytes ?? null, { name: profile.name, first: profile.first, supply: profile.supply, cover: options.cover });
  const batches = batchesV2(items.map((item) => ({ body: item.body, contentType: item.contentType, metadata: item.metadata })), profile.batchSize);
  return { profile, items, leaves, leafList: concat(leaves), root, collectionJson, batches, skipped: folder.skipped };
}

function concat(parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(part))));
}

/** The genesis and the batches as the plan holds them, for one issuer key. `plan` and `sign` both use this. */
export function planContentV2(collection: CollectionV2, issuer: string): PlanContent {
  const { profile } = collection;
  const field5 = genesisFieldV2({ name: profile.name, supply: profile.supply, first: profile.first, namePrefix: profile.namePrefix, root: collection.root, issuer });
  return {
    genesis: { body: collection.collectionJson, leafList: collection.leafList, field5 },
    batches: collection.batches.map((batch, index) => ({
      name: `batch-${index}`,
      items: collection.items.slice(batch.start, batch.start + batch.count).map((item) => ({ body: item.body, contentType: item.contentType, metadata: item.metadata, number: item.number })),
    })),
  };
}

/** The content types of a collection and how many items have each, for the summary. */
export function typeSummary(items: ItemV2[]): string {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.contentType, (counts.get(item.contentType) ?? 0) + 1);
  return [...counts].map(([type, count]) => `${count} ${type}`).join(", ");
}

// ---------------------------------------------------------------- checks

/** The genesis map read from a plan must have exactly the keys of PINS-5 §3.1, in order, with the profile's values. */
export function genesisChecksV2(field: Record<string, unknown> | null, profile: ProfileV2, issuer: string): Check[] {
  if (!field) return [{ name: "genesis field 5", pass: false, detail: "missing" }];
  const keys = Object.keys(field).join(",");
  const want = "schema,name,supply,first,name_prefix,root,issuer";
  const same = keys === want
    && field.schema === COLLECTION_SCHEMA_V2
    && field.name === profile.name
    && field.supply === profile.supply
    && field.first === profile.first
    && field.name_prefix === profile.namePrefix
    && field.root === profile.root
    && field.issuer === issuer;
  return [{
    name: "genesis identity",
    pass: same,
    detail: same ? `${COLLECTION_SCHEMA_V2}, seven keys in order, no sale, root ${profile.root}` : `keys ${keys}, schema ${String(field.schema)}, root ${String(field.root)}`,
  }];
}

/**
 * Every reveal of the plan rebuilt from the folder, byte for byte, and every item envelope read back as an
 * indexer reads it (PINS-5 §9.1): field 1 once and not empty, no field 9 or 11, and the §5.4 leaf of what is
 * written equal to its place in the leaf list.
 */
export function contentChecksV2(plan: MintPlan, collection: CollectionV2): Check[] {
  const content = planContentV2(collection, plan.issuerPublic);
  const groups = revealGroups(content);
  const issuer = Buffer.from(plan.issuerPublic, "hex");
  const problems: string[] = [];
  if (groups.length !== plan.reveals.length) problems.push(`the plan has ${plan.reveals.length} reveals, the folder makes ${groups.length}`);
  groups.forEach((group, index) => {
    const reveal = plan.reveals[index];
    if (!reveal) return;
    if (reveal.name !== group.name) problems.push(`reveal ${index} is ${reveal.name}, the folder makes ${group.name}`);
    if (Buffer.from(groupLeaf(issuer, group)).toString("hex") !== reveal.leaf) problems.push(`${reveal.name} leaf is not the leaf of the folder`);
  });
  let items = 0;
  const first = collection.profile.first;
  plan.reveals.slice(1).forEach((reveal) => {
    for (const envelope of parseEnvelopes(Buffer.from(reveal.leaf, "hex"))) {
      const types = envelope.fields.filter((field) => field.tag === 1);
      const meta = envelope.fields.filter((field) => field.tag === 5);
      const name = meta.length === 1 ? (decodeCbor(meta[0].value) as { meta?: { name?: string } }).meta?.name : undefined;
      const number = typeof name === "string" && name.startsWith(collection.profile.namePrefix) ? Number(name.slice(collection.profile.namePrefix.length)) : NaN;
      if (types.length !== 1 || types[0].value.length === 0) problems.push(`${reveal.name}: an item has field 1 ${types.length} times`);
      else if (envelope.fields.some((field) => field.tag === 9 || field.tag === 11)) problems.push(`${reveal.name}: an item carries content_encoding or delegate`);
      else if (!Number.isSafeInteger(number) || number < first || number >= first + collection.profile.supply) problems.push(`${reveal.name}: an item is named ${String(name)}`);
      else {
        const leaf = leafHashV2(number, types[0].value, envelope.body, meta[0].value);
        if (Buffer.compare(leaf, Buffer.from(collection.leaves[number - first])) !== 0) problems.push(`item ${number}: what is written is not its leaf`);
        else items += 1;
      }
    }
  });
  if (items !== collection.profile.supply && problems.length === 0) problems.push(`${items} items read back, not ${collection.profile.supply}`);
  return [{
    name: "collection content",
    pass: problems.length === 0,
    detail: problems.length === 0 ? `${items} items rebuilt from the folder and read back (${typeSummary(collection.items)})` : problems.slice(0, 5).join("; "),
  }];
}

/**
 * The plan run, offline, through the reference indexer: the fan-out and every reveal in one block of a
 * private chain, then the collection view of the genesis with the `pins-collection/2` schema. Every piece
 * must be authentic, with the content type of its file. An unsigned plan gets a placeholder signature: the
 * indexer reads the leaf, not the signature, so the answer is the same.
 */
export async function indexerCheckV2(plan: MintPlan, collection: CollectionV2): Promise<Check> {
  try {
    const genesisId = `${plan.reveals[0].txid}i0`;
    const witness = (leaf: string, control: string) => ["00".repeat(64), leaf, control];
    const tx = (raw: string, leaf: string, control: string) => {
      const parsed = parseTransaction(hexToBytes(raw));
      return {
        txid: "",
        hex: raw,
        vin: parsed.inputs.map((input) => ({ txid: input.prevTxid, vout: input.prevVout, txinwitness: witness(leaf, control) })),
        vout: parsed.outputs.map((output) => ({ scriptPubKey: { hex: Buffer.from(output.script).toString("hex") } })),
      };
    };
    const txs = [
      { ...tx(plan.fanout.raw, plan.fanout.leaf, plan.fanout.control), txid: plan.fanout.txid },
      ...plan.reveals.map((reveal) => ({ ...tx(reveal.raw, reveal.leaf, reveal.control), txid: reveal.txid })),
    ];
    const network: MintNetwork = plan.network;
    const height = 1200;
    const block = toChainBlock(
      { hash: "11".repeat(32), height, tx: txs } as never,
      (txid, vout) => (txid === parseTransaction(hexToBytes(plan.fanout.raw)).inputs[0].prevTxid && vout === parseTransaction(hexToBytes(plan.fanout.raw)).inputs[0].prevVout ? BigInt(plan.fanout.spentValue) : undefined),
      network,
      () => true,
    );
    block.txs.unshift({ txid: "ee".repeat(32), inputs: [{ coinbase: true, value: 0n }], outputs: [{ value: block.subsidy, script: Uint8Array.from([0x52, 0x20, ...new Uint8Array(32).fill(7)]) }] });
    const indexer = new Indexer(network, { schema: COLLECTION_SCHEMA_V2, genesisId });
    indexer.applyBlock(block);
    const view = await collectionView(indexer, { tipHeight: height, blockHash: () => null });
    const pieces = view.pieces ?? [];
    const authentic = pieces.filter((piece) => piece.authentic);
    const typesMatch = authentic.every((piece) => piece.contentType === collection.items[piece.number - collection.profile.first]?.contentType);
    const pass = view.status === "present" && view.genesisId === genesisId && view.schema === COLLECTION_SCHEMA_V2 && view.root === collection.root
      && view.leafListId === `${plan.reveals[0].txid}i1` && authentic.length === collection.profile.supply && typesMatch;
    return {
      name: "reference indexer",
      pass,
      detail: pass ? `${authentic.length} of ${collection.profile.supply} items authentic under genesis ${genesisId}` : `status ${view.status}, ${authentic.length} of ${collection.profile.supply} authentic${typesMatch ? "" : ", content types differ"}`,
    };
  } catch (error) {
    return { name: "reference indexer", pass: false, detail: error instanceof Error ? error.message : "the offline indexer run failed" };
  }
}
