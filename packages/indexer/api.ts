// SPDX-License-Identifier: Apache-2.0

/**
 * Read-only HTTP API. It binds to loopback. Content responses send the
 * P2MR Inscription bytes with the recorded content type and headers that stop a
 * browser from treating those bytes as a script. The list endpoints take optional
 * `offset` and `limit`. Results that depend only on the indexed state are kept until
 * the tip changes. docs/indexer/API.md describes both.
 *
 * An answer is made by an `answerer` on one store and then written to the socket. On a read-only store every answer is
 * made in one snapshot, so its `x-indexed-tip` and its body are of the same committed tip. The indexer process
 * (`service.ts`) gives the routes that need the collection view to an answerer in another thread.
 */
import { createServer, type ServerResponse } from "node:http";
import { activityAnswer } from "./activity-api.ts";
import type { FollowNetwork } from "./chains.ts";
import { CLOSE_SCHEMA, LEAFLIST_SCHEMA, SALE_REVEAL_SCHEMA, collectItems, piecePage, pieceByNumber, publicLocation, viewOfItems, type CollectedItems, type PieceView } from "./collection.ts";
import { rpcChainName } from "./chains.ts";
import { contentTypeBytes } from "./pins.ts";
import { DEFAULT_PIECES_LIMIT, PAGE_ERROR, pageRequest, slicePage } from "./paging.ts";
import { answerNames } from "./names-api.ts";
import type { Store, Tip } from "./store.ts";
import { TipCache } from "./tip-cache.ts";
import { STANDARDS } from "../protocol/index.mjs";

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cache-control": "no-store",
};

/**
 * The standards this indexer implements, by id. PINS-6 describes trades between wallets and marketplaces.
 * The indexer reads no PSBT, so it is not listed.
 */
export const INDEXER_STANDARD_IDS: readonly string[] = ["PINS-1", "PINS-2", "PINS-3", "PINS-4", "PINS-5"];

/** Host names a client of the loopback listener may use. `allowedHosts` adds names, for a reverse proxy. */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/**
 * A page on another site can make a browser send requests to 127.0.0.1 under that site's own name
 * (DNS rebinding). Its Host header then is not a loopback name, and the request is refused.
 * A request with no Host header is HTTP/1.0 and cannot come from such a page.
 */
export function hostAllowed(header: string | undefined, allowedHosts: readonly string[] = []): boolean {
  if (header === undefined) return true;
  const name = header.toLowerCase().replace(/:\d+$/, "");
  return LOOPBACK_HOSTS.includes(name) || allowedHosts.some((host) => host.toLowerCase() === name);
}

/**
 * A recorded content type is whatever the inscriber wrote. One that is not a plain header value would make
 * `writeHead` throw, so the item could not be read. Such a value is served as bytes. `/inscription/{id}` still shows it.
 */
export function servedContentType(value: string): string {
  return value.length > 0 && /^[\x20-\x7e]+$/.test(value) ? value : "application/octet-stream";
}

/** `decodeURIComponent` throws on a bad escape such as `%zz`. That is a bad request, not a server error. */
function decodePath(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

export type ApiRequest = { method?: string; url?: string };
/**
 * An answer is either JSON or the bytes of one P2MR Inscription. The two are written by two separate functions, so a
 * JSON answer always leaves with the fixed JSON content type, whatever headers the answer carries.
 */
export type JsonAnswer = {
  kind: "json";
  status: number;
  headers: Record<string, string>;
  /** The JSON text, or its UTF-8 bytes when the answer came back from the collection thread. */
  body: string | Uint8Array;
};
export type ContentAnswer = { kind: "content"; status: number; headers: Record<string, string>; body: Uint8Array };
export type ApiAnswer = JsonAnswer | ContentAnswer;

function jsonText(value: unknown): string {
  return JSON.stringify(value, (_key, part) => typeof part === "bigint" ? part.toString() : part);
}

export function jsonAnswer(status: number, body: unknown, headers: Record<string, string> = HEADERS): JsonAnswer {
  return { kind: "json", status, headers, body: jsonText(body) };
}

/**
 * Write a JSON answer. The content type and the security headers are written here as fixed values, after the headers
 * of the answer (such as the indexed tip), so no answer can change them.
 */
function sendJson(response: ServerResponse, answer: JsonAnswer): void {
  response.writeHead(answer.status, {
    ...answer.headers,
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "no-store",
  });
  response.end(answer.body);
}

/** Write the stored bytes of one P2MR Inscription, with the content type and the security headers of the answer. */
function sendContent(response: ServerResponse, answer: ContentAnswer): void {
  response.writeHead(answer.status, answer.headers);
  response.end(answer.body);
}

function send(response: ServerResponse, answer: ApiAnswer): void {
  if (answer.kind === "content") sendContent(response, answer);
  else sendJson(response, answer);
}

/** What a malformed outpoint in `/output/{outpoint}` is refused with. */
const TXID = /^[0-9a-f]{64}$/;
const TXID_ERROR = "txid and locTxid must be 64 lowercase hex digits";
const OUTPOINT_ERROR = "outpoint must be <txid>:<vout>, with the txid as 64 lowercase hex digits and the vout as a whole number in digits, without a leading zero, from 0 to 4294967294";

/**
 * `<txid>:<vout>` in its one canonical form: 64 lowercase hex digits, a colon, and a vout in plain decimal (`0`, or
 * digits with no leading zero) of at most 4294967294. Anything else is refused, so two spellings never name the same
 * output and a malformed one is never read as an output that holds nothing.
 */
function parseOutpoint(text: string): { txid: string; vout: number } | null {
  const match = /^([0-9a-f]{64}):(0|[1-9][0-9]{0,9})$/.exec(text);
  if (!match) return null;
  const vout = Number(match[2]);
  if (vout > 0xfffffffe) return null;
  return { txid: match[1], vout };
}

type Row = NonNullable<ReturnType<typeof inscriptionJson>>;

function jsonRows(items: Iterable<ReturnType<Store["indexer"]["get"]>>): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    const row = inscriptionJson(item);
    if (row) rows.push(row);
  }
  return rows;
}

/** What a list response says about the page it holds. `limit` is null when the request set none. */
function pageMeta(page: { total: number; offset: number; limit: number | null }): { total: number; offset: number; limit: number | null } {
  return { total: page.total, offset: page.offset, limit: page.limit };
}

function inscriptionJson(item: ReturnType<Store["indexer"]["get"]>) {
  if (!item) return null;
  // Same hex script as `/pieces/{n}`. Do not pass `item.location` through JSON.stringify.
  const location = publicLocation(item.location);
  return {
    id: item.id,
    txid: item.txid,
    n: item.n,
    number: item.number,
    contentType: item.contentType,
    contentTypeHex: contentTypeBytes(item).toString("hex"),
    bodySha256: item.bodySha256,
    bodyLength: item.bodyLength,
    fields: item.fields,
    createdHeight: item.createdHeight,
    createdIndex: item.createdIndex,
    locationHeight: item.locationHeight,
    location,
    ownerAddress: item.ownerAddress,
    ownerScript: item.ownerScript,
    leafIssuer: item.leafIssuer,
    flags: item.flags,
    burned: item.location.state === "burned",
    reinscription: item.flags.includes("reinscription"),
  };
}

/** The tip that a kept answer belongs to. The state hash is part of it, so it names the state and not only the block. */
function tipKey(store: Store): string {
  const tip = store.tip();
  return tip ? `${tip.height}:${tip.hash}:${tip.stateHash}` : "none";
}

/**
 * The items of the collection, read again only when a P2MR Inscription may have changed since the last read. Reading
 * them takes the time of thousands of rows, and most blocks change none.
 */
function itemsKeeper(store: Store): () => CollectedItems | null {
  let kept: { tip: Tip; items: CollectedItems | null } | null = null;
  return () => {
    const tip = store.tip();
    const items = kept && store.sameInscriptionsSince(kept.tip) ? kept.items : collectItems(store.indexer, store.profile);
    kept = tip ? { tip, items } : null;
    return items;
  };
}

/** What an answerer keeps from one request to the next. */
type Kept = { views: TipCache; lists: TipCache; items: () => CollectedItems | null };

/** Answers requests from one store. A failure is an answer too: a 500 with a JSON error. */
export type Answerer = {
  answer: (request: ApiRequest) => Promise<ApiAnswer>;
  cacheStats: () => { hits: number; misses: number };
};

export function createAnswerer(store: Store, network: FollowNetwork): Answerer {
  // The collection view is apart, so that no number of list requests can push it out.
  const views = new TipCache(() => tipKey(store));
  const lists = new TipCache(() => tipKey(store));
  const items = itemsKeeper(store);
  return {
    answer: (request) => store.snapshot(() => answerFrom(store, { views, lists, items }, request, network)).catch(failure),
    cacheStats: () => ({ hits: views.hits + lists.hits, misses: views.misses + lists.misses }),
  };
}

function failure(error: unknown): ApiAnswer {
  return jsonAnswer(500, { error: error instanceof Error ? error.message : "request failed" });
}

/** Whether the answer needs the collection view, which reads every item of the collection. */
export function needsCollectionView(request: ApiRequest): boolean {
  if (request.method !== "GET") return false;
  try {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    return path === "/collection" || path === "/pieces" || path.startsWith("/pieces/");
  } catch {
    return false;
  }
}

export type Api = {
  url: string;
  /** Stop listening, and wait for the requests that are being answered. */
  close: () => Promise<void>;
  /** Stop listening and drop every connection at once. */
  abort: () => void;
  cacheStats: () => { hits: number; misses: number };
};

/**
 * Serve the API of `store` on 127.0.0.1. With `collection`, the requests that need the collection view are answered by
 * that function instead. That is only for a read-only store: a store that also writes can show blocks it has not
 * committed yet, and the two sources of answers would then not be of the same chain of committed tips.
 */
export function startApi(store: Store, port = 0, network: FollowNetwork = "regtest", options: { allowedHosts?: readonly string[]; collection?: (request: ApiRequest) => Promise<ApiAnswer> } = {}): Promise<Api> {
  const allowedHosts = options.allowedHosts ?? [];
  const collection = options.collection;
  if (collection && !store.readOnly) throw new Error("a separate collection view needs a read-only store");
  const answerer = createAnswerer(store, network);
  const server = createServer((request, response) => {
    if (!hostAllowed(request.headers.host, allowedHosts)) {
      send(response, jsonAnswer(403, { error: "host not allowed" }));
      return;
    }
    const answered = collection && needsCollectionView(request)
      ? collection({ method: request.method, url: request.url }).catch(failure)
      : answerer.answer(request);
    // An answer that cannot be written ends its own connection and nothing else.
    answered.then((answer) => send(response, answer)).catch(() => response.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      const chosen = address && typeof address === "object" ? address.port : port;
      resolve({
        url: `http://127.0.0.1:${chosen}`,
        close: () => new Promise((done, failed) => server.close((error) => error ? failed(error) : done())),
        abort: () => {
          server.close();
          server.closeAllConnections();
        },
        cacheStats: answerer.cacheStats,
      });
    });
  });
}

async function answerFrom(store: Store, kept: Kept, request: ApiRequest, network: FollowNetwork): Promise<ApiAnswer> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const tip = store.tip();
  const tipHeight = tip?.height ?? -1;
  // The tip these results are for. A client that reads a list in several pages compares it between pages.
  const headers: Record<string, string> = tip ? { ...HEADERS, "x-indexed-tip": `${tip.height}:${tip.hash}` } : HEADERS;
  const reply = (status: number, body: unknown) => jsonAnswer(status, body, headers);
  const view = () => kept.views.get("view", async () => {
    const items = kept.items();
    const collection = await viewOfItems(items, { tipHeight, blockHash: (height) => store.hashAt(height) }, store.profile);
    return { collection, attributes: items?.attributes, authentic: collection.pieces?.filter((piece) => piece.authentic).length ?? 0 };
  });
  if (request.method !== "GET") return reply(405, { error: "read only" });
  if (url.pathname === "/status") {
    return reply(200, {
      network,
      chain: rpcChainName(network),
      height: tipHeight,
      hash: tip?.hash ?? null,
      stateHash: tip?.stateHash ?? null,
      inscriptions: store.indexer.size,
      undoBlocks: store.undoCount(),
      activationHeight: store.activationHeight(),
      history: (() => {
        const state = store.history();
        return { available: state.available, complete: state.available && state.complete, coveredFrom: state.available ? state.coveredFrom : null };
      })(),
      standards: STANDARDS.filter((standard) => INDEXER_STANDARD_IDS.includes(standard.id)).map((standard) => ({ id: standard.id, version: standard.version })),
      schemas: {
        collection: store.indexer.collectionSchema,
        price: store.indexer.priceSchema,
        leafList: LEAFLIST_SCHEMA,
        saleReveal: SALE_REVEAL_SCHEMA,
        close: CLOSE_SCHEMA,
      },
    });
  }
  if (url.pathname === "/collection") {
    const { collection: { pieces: _pieces, ...rest }, authentic } = await view();
    return reply(200, { ...rest, authentic, supply: rest.supply ?? 0 });
  }
  if (url.pathname === "/names") {
    const answer = await answerNames(store, request.url ?? "/names");
    return reply(answer.status, answer.body);
  }
  if (url.pathname === "/inscriptions") {
    const page = pageRequest(url.searchParams, null);
    if (!page) return reply(400, { error: PAGE_ERROR });
    const owner = url.searchParams.get("owner") ?? undefined;
    const txid = url.searchParams.get("txid") ?? undefined;
    const locTxid = url.searchParams.get("locTxid") ?? undefined;
    const createdText = url.searchParams.get("createdHeight");
    const numberText = url.searchParams.get("number");
    const createdHeight = createdText === null ? undefined : (/^\d{1,15}$/.test(createdText) ? Number(createdText) : null);
    const number = numberText === null ? undefined : (/^\d{1,15}$/.test(numberText) ? Number(numberText) : null);
    if (createdHeight === null || number === null) return reply(400, { error: PAGE_ERROR });
    // Checked here so a txid filter is an exact match: no SQL wildcard, and no other spelling of the same txid.
    if ((txid !== undefined && !TXID.test(txid)) || (locTxid !== undefined && !TXID.test(locTxid))) return reply(400, { error: TXID_ERROR });
    const order = url.searchParams.get("sort") === "latest" ? "latest" as const : "number" as const;
    const filter = { owner, txid, locTxid, createdHeight, number };
    const cacheKey = `inscriptions:${owner ?? ""}:${txid ?? ""}:${locTxid ?? ""}:${createdHeight ?? ""}:${number ?? ""}:${order}:${page.offset}:${page.limit}`;
    // Kept as the text of the answer, which is the smallest form and the one whose size is known.
    const body = await kept.lists.get(cacheKey, () => {
      const total = store.countInscriptions(filter);
      const shown = jsonRows(store.selectInscriptions({ ...filter, order, offset: page.offset, limit: page.limit }));
      return jsonText({ ...pageMeta({ total, offset: page.offset, limit: page.limit }), inscriptions: shown });
    }, (text) => text.length);
    return { kind: "json", status: 200, headers, body };
  }
  const activityRoute = activityAnswer(store, url, network, reply);
  if (activityRoute) return activityRoute;
  if (url.pathname.startsWith("/inscription/")) {
    const id = decodePath(url.pathname.slice("/inscription/".length));
    if (id === null) return reply(400, { error: "bad escape in the path" });
    const item = store.indexer.get(id);
    if (!item) return reply(404, { error: "not found" });
    return reply(200, inscriptionJson(item));
  }
  if (url.pathname.startsWith("/content/")) {
    const id = decodePath(url.pathname.slice("/content/".length));
    if (id === null) return reply(400, { error: "bad escape in the path" });
    const item = store.indexer.get(id);
    if (!item) return reply(404, { error: "not found" });
    const body = store.indexer.bodyOf(item.id);
    if (!body) throw new Error(`the body of ${item.id} is not stored`);
    return { kind: "content", status: 200, headers: { ...headers, "content-type": servedContentType(item.contentType) }, body };
  }
  if (url.pathname.startsWith("/output/")) {
    const outpoint = decodePath(url.pathname.slice("/output/".length));
    if (outpoint === null) return reply(400, { error: "bad escape in the path" });
    const page = pageRequest(url.searchParams, null);
    if (!page) return reply(400, { error: PAGE_ERROR });
    const parsed = parseOutpoint(outpoint);
    if (!parsed) return reply(400, { error: OUTPOINT_ERROR });
    const canonical = `${parsed.txid}:${parsed.vout}`;
    const state = store.outputState(parsed.txid, parsed.vout);
    const held = await kept.lists.get(
      `output:${canonical}`,
      () => jsonRows(store.selectInscriptions({ locTxid: parsed.txid, locVout: parsed.vout, order: "number" })),
      (rows) => jsonText(rows).length,
    );
    const shown = slicePage(held, page);
    // An output that holds a P2MR Inscription is known whatever the table says (it was created in an indexed block).
    const known = state !== undefined || held.length > 0;
    const spent = state ? state.spent : held.length > 0 ? false : null;
    return reply(200, { outpoint: canonical, known, spent, ...pageMeta(shown), inscriptions: shown.shown });
  }
  if (url.pathname === "/pieces" || url.pathname.startsWith("/pieces/")) {
    const { collection, attributes } = await view();
    // No row is read here: the attributes are of the same items as the view.
    const withTraits = (piece: PieceView) => ({ ...piece, attributes: (piece.inscriptionId ? attributes?.get(piece.inscriptionId) : undefined) ?? [] });
    if (url.pathname === "/pieces") {
      const asked = pageRequest(url.searchParams, DEFAULT_PIECES_LIMIT);
      const authenticOnly = url.searchParams.get("authentic") === "1";
      const page = asked && asked.limit !== null ? piecePage(collection.pieces ?? [], asked.offset, asked.limit, authenticOnly) : null;
      if (!page) return reply(400, { error: PAGE_ERROR });
      return reply(200, { ...page, pieces: page.pieces.map((piece) => withTraits(piece)) });
    }
    const number = Number(url.pathname.slice("/pieces/".length));
    const piece = pieceByNumber(collection, number);
    if (!piece) return reply(404, { error: "not found" });
    return reply(200, withTraits(piece));
  }
  return reply(404, { error: "not found" });
}
