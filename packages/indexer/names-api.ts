// SPDX-License-Identifier: Apache-2.0

/**
 * GET /names: read-only answers of the first-come, first-served collection names, at one tip.
 *
 * Exactly one of name, key, keyHash, genesis, or none (the paged list of first claimants) is given.
 * Unknown, repeated or malformed parameters are refused with 400.
 */
import { NAME_KEY_VERSION, NAME_RULE, UNICODE_VERSION, keyHash, nameKey } from "./name-key.ts";
import {
  confirmationsOf,
  isFinal,
  registryKeeper,
  type RegistryKeeper,
  statusOf,
  type NameGenesis,
  type NameRegistry,
} from "./names.ts";
import type { Store } from "./store.ts";

export const MAX_NAME_BYTES = 2048;
export const MAX_TARGET_BYTES = 8192;
export const DEFAULT_NAMES_LIMIT = 100;
export const MAX_NAMES_LIMIT = 500;
const CUT_POINTS = 64;
const TOO_LONG = "name too long for this route; use keyHash";
const ID = /^[0-9a-f]{64}i(0|[1-9][0-9]{0,9})$/;
const KEY_HASH = /^[0-9a-f]{64}$/;
const KNOWN = ["name", "key", "keyHash", "genesis", "offset", "limit", "laterOffset", "laterLimit"];

export type NamesAnswer = { status: number; body: unknown };

class BadRequest extends Error {}

function bad(message: string): never {
  throw new BadRequest(message);
}

/** Strict percent-decoding: a bad escape, invalid UTF-8 or an encoded surrogate is refused. `+` is a plus sign. */
function decodeComponent(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 0x25) {
      const hex = text.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) bad("bad percent escape or invalid UTF-8");
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      // The request target is ASCII; anything else is refused.
      if (ch > 0x7e || ch < 0x21) bad("bad percent escape or invalid UTF-8");
      bytes.push(ch);
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
  } catch {
    return bad("bad percent escape or invalid UTF-8");
  }
}

function parseQuery(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  if (raw === "") return out;
  for (const part of raw.split("&")) {
    if (part === "") bad("empty query parameter");
    const eq = part.indexOf("=");
    if (eq < 0) bad("query parameter without =");
    const name = decodeComponent(part.slice(0, eq));
    const value = decodeComponent(part.slice(eq + 1));
    // The error names no part of the request: a refused parameter is not repeated in the answer.
    if (!KNOWN.includes(name)) bad("unknown query parameter");
    if (out.has(name)) bad("repeated query parameter");
    out.set(name, value);
  }
  return out;
}

function wholeNumber(text: string): number | null {
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

function pageValue(params: Map<string, string>, name: string, fallback: number, min: number, max: number): number {
  const text = params.get(name);
  if (text === undefined) return fallback;
  const value = wholeNumber(text);
  if (value === null || value < min || value > max) bad(`${name} must be a whole number from ${min} to ${max}`);
  return value;
}

function offsetValue(params: Map<string, string>, name: string): number {
  const text = params.get(name);
  if (text === undefined) return 0;
  const value = wholeNumber(text);
  if (value === null) bad(`${name} must be a whole number from 0`);
  return value;
}

function cut(text: string): { text: string; cut: boolean } {
  const points = Array.from(text);
  if (points.length <= CUT_POINTS) return { text, cut: false };
  return { text: points.slice(0, CUT_POINTS).join(""), cut: true };
}

function claimantJson(registry: NameRegistry, genesis: NameGenesis, full: boolean) {
  const name = full ? { text: genesis.name, cut: false } : cut(genesis.name);
  const confirmations = confirmationsOf(registry, genesis);
  return {
    genesisId: genesis.genesisId,
    name: name.text,
    nameCut: name.cut,
    schema: genesis.schema,
    issuer: genesis.issuer,
    number: genesis.number,
    height: genesis.height,
    txIndex: genesis.txIndex,
    inscriptionIndex: genesis.inscriptionIndex,
    confirmations,
    final: isFinal(confirmations),
  };
}

function keyFields(key: string | null, full: boolean) {
  if (key === null) return { key: "", keyCut: false, keyHash: null };
  const shown = full ? { text: key, cut: false } : cut(key);
  return { key: shown.text, keyCut: shown.cut, keyHash: keyHash(key) };
}

function head(registry: NameRegistry) {
  return { rule: NAME_RULE, keyVersion: NAME_KEY_VERSION, unicodeVersion: UNICODE_VERSION, tip: registry.tip };
}

/** A lookup answer. `query` is the input as given: the name, the key, or the key hash. */
function lookupAnswer(registry: NameRegistry, query: string, key: string | null, laterOffset: number, laterLimit: number) {
  const list = key === null ? [] : registry.byKey.get(key) ?? [];
  const first = list[0] ?? null;
  const later = list.slice(1);
  return {
    ...head(registry),
    query,
    ...keyFields(key, false),
    status: key === null ? "unkeyed" : first ? "claimed" : "unclaimed",
    firstClaimant: first ? claimantJson(registry, first, false) : null,
    laterCount: later.length,
    laterOffset,
    laterLimit,
    later: later.slice(laterOffset, laterOffset + laterLimit).map((genesis) => claimantJson(registry, genesis, false)),
  };
}

type NamesRequest =
  | { kind: "list"; offset: number; limit: number }
  | { kind: "genesis"; id: string }
  | { kind: "lookup"; selector: "name" | "key" | "keyHash"; value: string; key: string | null; laterOffset: number; laterLimit: number };

/**
 * Read and check every query parameter of GET /names, without touching the store. Throws BadRequest for a request
 * that is refused with 400, so an invalid request is refused before the registry is read or computed.
 */
function parseNamesRequest(target: string): NamesRequest {
  if (Buffer.byteLength(target, "utf8") > MAX_TARGET_BYTES) bad(TOO_LONG);
  const q = target.indexOf("?");
  const params = parseQuery(q < 0 ? "" : target.slice(q + 1));
  const selectors = ["name", "key", "keyHash", "genesis"].filter((name) => params.has(name));
  if (selectors.length > 1) bad("give exactly one of name, key, keyHash or genesis");
  const selector = selectors[0];

  if (selector === undefined) {
    if (params.has("laterOffset") || params.has("laterLimit")) bad("laterOffset and laterLimit need name, key or keyHash");
    const offset = offsetValue(params, "offset");
    const limit = pageValue(params, "limit", DEFAULT_NAMES_LIMIT, 1, MAX_NAMES_LIMIT);
    return { kind: "list", offset, limit };
  }

  if (params.has("offset") || params.has("limit")) bad("offset and limit are only for the list of first claimants");

  if (selector === "genesis") {
    if (params.has("laterOffset") || params.has("laterLimit")) bad("laterOffset and laterLimit need name, key or keyHash");
    const id = params.get("genesis") as string;
    if (!ID.test(id)) bad("genesis must be a P2MR Inscription id, <txid>i<n>");
    return { kind: "genesis", id };
  }

  const laterOffset = offsetValue(params, "laterOffset");
  const laterLimit = pageValue(params, "laterLimit", DEFAULT_NAMES_LIMIT, 1, MAX_NAMES_LIMIT);
  const value = params.get(selector) as string;
  const which = selector as "name" | "key" | "keyHash";

  if (which === "keyHash") {
    if (!KEY_HASH.test(value)) bad("keyHash must be 64 lowercase hex digits");
    return { kind: "lookup", selector: which, value, key: null, laterOffset, laterLimit };
  }

  if (Buffer.byteLength(value, "utf8") > MAX_NAME_BYTES) bad(TOO_LONG);
  if (which === "key") {
    if (nameKey(value) !== value) bad("key must be canonical: applying pins-name-key/1 to it must give the same string");
    return { kind: "lookup", selector: which, value, key: value.length === 0 ? null : value, laterOffset, laterLimit };
  }
  const key = nameKey(value);
  return { kind: "lookup", selector: which, value, key: key.length === 0 ? null : key, laterOffset, laterLimit };
}

/** The answer of a checked request, from the registry of the tip. */
function answerRequest(registry: NameRegistry, request: NamesRequest): NamesAnswer {
  if (request.kind === "list") {
    const { offset, limit } = request;
    const all = registry.firstClaimants;
    return {
      status: 200,
      body: {
        ...head(registry),
        total: all.length,
        offset,
        limit,
        names: all.slice(offset, offset + limit).map((genesis) => {
          const list = registry.byKey.get(genesis.key as string) ?? [];
          return { ...keyFields(genesis.key, false), firstClaimant: claimantJson(registry, genesis, false), laterCount: list.length - 1 };
        }),
      },
    };
  }

  if (request.kind === "genesis") {
    const genesis = registry.byId.get(request.id);
    if (!genesis) return { status: 404, body: { error: "not a valid collection genesis at or after the activation height" } };
    const status = statusOf(registry, genesis);
    const first = genesis.key === null ? null : registry.byKey.get(genesis.key)?.[0] ?? null;
    return {
      status: 200,
      body: {
        ...head(registry),
        ...claimantJson(registry, genesis, true),
        ...keyFields(genesis.key, true),
        status,
        firstClaimant: status === "later" && first ? claimantJson(registry, first, true) : status === "first" ? claimantJson(registry, genesis, true) : null,
      },
    };
  }

  const { selector, value, laterOffset, laterLimit } = request;
  if (selector === "keyHash") {
    const list = registry.byKeyHash.get(value);
    if (!list) {
      // An unknown key hash: no key is known for it, and no genesis claims it.
      return {
        status: 200,
        body: { ...head(registry), query: value, keyHash: value, key: null, keyCut: false, status: "unclaimed", firstClaimant: null, laterCount: 0, laterOffset, laterLimit, later: [] },
      };
    }
    return { status: 200, body: lookupAnswer(registry, value, list[0].key, laterOffset, laterLimit) };
  }
  return { status: 200, body: lookupAnswer(registry, value, request.key, laterOffset, laterLimit) };
}

const keepers = new WeakMap<Store, RegistryKeeper>();

/** The registry keeper of a store, made on first use. */
export function namesKeeper(store: Store): RegistryKeeper {
  let keeper = keepers.get(store);
  if (!keeper) {
    keeper = registryKeeper(store);
    keepers.set(store, keeper);
  }
  return keeper;
}

/**
 * Answer GET /names. `target` is the raw request target (path and query). Every parameter is checked first; only a
 * valid request reads the registry, which is kept per tip (height, block hash and state hash).
 */
export async function answerNames(store: Store, target: string, keeper: RegistryKeeper = namesKeeper(store)): Promise<NamesAnswer> {
  let request: NamesRequest;
  try {
    request = parseNamesRequest(target);
  } catch (error) {
    if (error instanceof BadRequest) return { status: 400, body: { error: error.message } };
    throw error;
  }
  return answerRequest(await keeper.registry(), request);
}
