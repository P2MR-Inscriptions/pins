// SPDX-License-Identifier: Apache-2.0

/**
 * The signer's only interface: a Unix socket, one JSON object per line each way. Methods:
 *   status                   counts and flags, the unsold address; no keys, no secrets
 *   feed {from?}             the public feed entries from index `from` (default 0), with its length and head
 *   template {q, R_r, R_b}   issue a template (scripts as hex); written to the feed before it is returned
 *   commitment {txid}        what happened to one commitment; also a hint to read the chain now
 *   commitments {...}        read-only lists of commitments, outcomes or items (pins-sale-commitments/1); it
 *                            writes nothing and does not wake the scan (commitments.ts)
 * There is no method that signs, and none that takes a transaction.
 *
 * A request is a JSON object with an `id` (a string of at most MAX_ID_LENGTH characters, a finite number or null), a
 * `method` and optional `params`; the answer echoes the id. A line that does not parse gets code `json`; any other
 * value, or an object without such an id, gets code `params` with id null. Neither closes the connection, and no
 * request, however malformed, can make the reply path throw. A line in which any object repeats a key also gets
 * code `params` with id null, because JSON.parse would silently keep only the last of the repeated keys.
 *
 * Limits: a line over MAX_LINE (16 KiB, counted in bytes of its UTF-8 text without the newline) closes the connection,
 * whether it arrives whole or in pieces; at most MAX_CONNECTIONS connections at once, MAX_IN_FLIGHT requests per
 * connection; an idle connection closes after IDLE_MS and any connection after
 * MAX_LIFETIME_MS, however busy. A feed answer carries at most MAX_FEED_ENTRIES entries (about 1.5 MB); the site reads
 * the rest with `from`. Back-pressure: while more than PAUSE_BYTES of answers wait for the client to read them, no
 * new request is read from it; past HARD_BYTES the connection is closed, so a client that never reads cannot grow
 * the signer's memory (the unit also sets MemoryMax=).
 *
 * The socket is created under a umask of 0117, so it is never wider than 0660, not even for an instant. The unit
 * puts it in a 0750 runtime directory shared only with the site's group.
 */
import { existsSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { SaleRefusal, type Engine } from "./engine.ts";
import type { FeedStore } from "./feed-store.ts";

/** The longest line, in bytes of its UTF-8 text, without its newline. */
export const MAX_LINE = 16 * 1024;
/** The longest string id, in characters (UTF-16 code units, `String.length`). */
export const MAX_ID_LENGTH = 256;
/** Read but not yet handled characters while a connection is paused: at most a few socket reads. */
const MAX_PENDING = 1024 * 1024;
export const MAX_CONNECTIONS = 16;
export const MAX_IN_FLIGHT = 4;
export const MAX_FEED_ENTRIES = 1_000;
const IDLE_MS = 30_000;
export const MAX_LIFETIME_MS = 5 * 60_000;
export const PAUSE_BYTES = 1024 * 1024;
export const HARD_BYTES = 8 * 1024 * 1024;
const TXID = /^[0-9a-f]{64}$/;

export type Request = { id?: unknown; method?: unknown; params?: Record<string, unknown> };
/** The id an answer echoes: only a string, a finite number or null. */
export type RequestId = string | number | null;
export type Parsed =
  | { ok: true; id: RequestId; request: Request }
  | { ok: false; id: null; code: "json" | "params"; error: string };

const NOT_JSON = "Send one JSON object per line.";
const NOT_OBJECT = "A request is a JSON object, not an array, a string, a number, true, false or null.";
const BAD_ID = "The id must be a string, a finite number or null.";
const LONG_ID = `The id must be at most ${MAX_ID_LENGTH} characters.`;
const INTERNAL = "The signer could not handle this request.";
const DUPLICATE_KEY = "A request must not repeat a key in the same object.";

/**
 * True when some object of the JSON text `line` (which JSON.parse accepted) has the same key twice. JSON.parse
 * keeps the last of repeated keys, so a repeated `method` or parameter would otherwise be read silently.
 * One linear pass: strings are skipped as wholes, and each open object or array gets a frame of its keys.
 */
export function hasDuplicateKeys(line: string): boolean {
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch === 0x22) {
      // a string: find its end, then see whether a ':' follows (a key) inside an object
      const start = i + 1;
      let j = start;
      while (j < line.length && line.charCodeAt(j) !== 0x22) {
        if (line.charCodeAt(j) === 0x5c) j += 1;
        j += 1;
      }
      let k = j + 1;
      while (k < line.length && (line[k] === " " || line[k] === "\t" || line[k] === "\n" || line[k] === "\r")) k += 1;
      const frame = stack[stack.length - 1];
      if (line[k] === ":" && frame) {
        const key = JSON.parse(line.slice(i, j + 1)) as string;
        if (frame.has(key)) return true;
        frame.add(key);
      }
      i = j;
    } else if (ch === 0x7b) stack.push(new Set());
    else if (ch === 0x5b) stack.push(null);
    else if (ch === 0x7d || ch === 0x5d) stack.pop();
  }
  return false;
}

/**
 * Parses one line into a request. A property is read only once the value is known to be a non-null, non-array object
 * (JSON.parse makes only plain objects, with own properties: a "__proto__" key is an ordinary key, not a prototype).
 * Anything else is refused here, before any handler sees it, so no later step reads a property of null.
 */
export function parseRequest(line: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, id: null, code: "json", error: NOT_JSON };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, id: null, code: "params", error: NOT_OBJECT };
  if (hasDuplicateKeys(line)) return { ok: false, id: null, code: "params", error: DUPLICATE_KEY };
  const id = (value as Request).id;
  if (id !== null && typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id)))
    return { ok: false, id: null, code: "params", error: BAD_ID };
  if (typeof id === "string" && id.length > MAX_ID_LENGTH)
    return { ok: false, id: null, code: "params", error: LONG_ID };
  return { ok: true, id, request: value as Request };
}

/** The error answer for a rejected handler. Never throws, whatever was thrown. */
function failure(error: unknown): { ok: false; code: string; error: string } {
  try {
    if (error instanceof SaleRefusal) return { ok: false, code: error.code, error: error.message };
    process.stderr.write(`request failed: ${error instanceof Error ? error.message : "unknown"}\n`);
  } catch {
    // a hostile or broken error value, or a closed stderr: the answer below needs neither.
  }
  return { ok: false, code: "internal", error: INTERNAL };
}

/** One answer line. An answer that cannot be serialized becomes the internal error for the same id. */
export function answerLine(id: RequestId, body: Record<string, unknown>): string {
  try {
    return `${JSON.stringify({ id, ...body })}\n`;
  } catch (error) {
    failure(error);
    return `${JSON.stringify({ id, ok: false, code: "internal", error: INTERNAL })}\n`;
  }
}
export type Extra = { unsoldAddress: string };

export async function handle(
  engine: Engine,
  feed: FeedStore,
  request: Request,
  wake: () => void,
  extra: Extra = { unsoldAddress: "" },
): Promise<unknown> {
  const params = request.params && typeof request.params === "object" ? request.params : {};
  switch (request.method) {
    case "status":
      return { ...engine.status(), operator: engine.operatorStatus(), unsoldAddress: extra.unsoldAddress };
    case "feed": {
      const from = params.from === undefined ? 0 : Number(params.from);
      const doc = feed.document;
      if (!Number.isInteger(from) || from < 0 || from > doc.entries.length)
        throw new SaleRefusal("from", "from must be an entry index of the feed.");
      return {
        schema: doc.schema,
        from,
        length: doc.entries.length,
        head: feed.state.head,
        entries: doc.entries.slice(from, from + MAX_FEED_ENTRIES),
      };
    }
    case "template":
      return engine.issueTemplate({
        q: Number(params.q),
        R_r: String(params.R_r ?? ""),
        R_b: String(params.R_b ?? ""),
      });
    case "commitments":
      // Strict: params must be absent or a plain object; commitments.ts checks every parameter.
      return engine.listCommitments(request.params);
    case "commitment": {
      // The commitment's txid or its template id: both are 64 hex characters.
      const txid = String(params.txid ?? "").toLowerCase();
      if (!TXID.test(txid)) throw new SaleRefusal("txid", "Not a transaction or request id.");
      wake();
      return engine.commitment(txid);
    }
    default:
      throw new SaleRefusal("method", "Unknown method.");
  }
}

/** True when something accepts connections at `path` (a live signer). */
export function socketAnswers(path: string): Promise<boolean> {
  if (!existsSync(path)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

export function serve(
  path: string,
  engine: Engine,
  feed: FeedStore,
  wake: () => void,
  extra: Extra,
  limits: { pauseBytes: number; hardBytes: number } = { pauseBytes: PAUSE_BYTES, hardBytes: HARD_BYTES },
): Server {
  if (existsSync(path)) unlinkSync(path);
  const server = createServer((socket: Socket) => {
    let buffer = "";
    let inFlight = 0;
    socket.setEncoding("utf8");
    socket.setTimeout(IDLE_MS, () => socket.destroy());
    const lifetime = setTimeout(() => socket.destroy(), MAX_LIFETIME_MS);
    lifetime.unref();
    socket.once("close", () => clearTimeout(lifetime));
    const reply = (id: RequestId, body: Record<string, unknown>): void => {
      if (socket.destroyed) return;
      // A write on a connection the client already closed fails through the "error" listener below, never by throwing.
      socket.write(answerLine(id, body));
      // a client that does not read its answers is paused, then cut off.
      if (socket.writableLength > limits.hardBytes) socket.destroy();
      else if (socket.writableLength > limits.pauseBytes && !socket.isPaused()) {
        socket.pause();
        socket.once("drain", () => {
          if (socket.destroyed) return;
          socket.resume();
          pump();
        });
      }
    };
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      pump();
      // An unfinished line over MAX_LINE bytes closes the connection (a complete line is counted in pump()). So does
      // more than MAX_PENDING characters of lines waiting while paused; that buffer holds at most a few socket reads
      // of 64 KiB, so this second limit is a backstop and is not reached.
      const open = buffer.slice(buffer.lastIndexOf("\n") + 1);
      if (Buffer.byteLength(open) > MAX_LINE || buffer.length > MAX_PENDING) socket.destroy();
    });
    // Lines already read wait while the connection is paused.
    function pump(): void {
      let newline: number;
      while (!socket.isPaused() && !socket.destroyed && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        // A line that arrived whole is held to the same limit as one that arrives in pieces.
        if (Buffer.byteLength(line) > MAX_LINE) {
          socket.destroy();
          return;
        }
        const parsed = parseRequest(line);
        if (!parsed.ok) {
          reply(parsed.id, { ok: false, code: parsed.code, error: parsed.error });
          continue;
        }
        const { id, request } = parsed;
        if (inFlight >= MAX_IN_FLIGHT) {
          reply(id, {
            ok: false,
            code: "busy",
            error: "Too many requests on this connection.",
          });
          continue;
        }
        inFlight += 1;
        handle(engine, feed, request, wake, extra)
          .then(
            (result) => reply(id, { ok: true, result }),
            (error: unknown) => reply(id, failure(error)),
          )
          .finally(() => {
            inFlight -= 1;
          });
      }
    }
    socket.on("error", () => undefined);
  });
  server.maxConnections = MAX_CONNECTIONS;
  const previous = process.umask(0o117);
  try {
    server.listen(path);
  } finally {
    process.umask(previous);
  }
  return server;
}
