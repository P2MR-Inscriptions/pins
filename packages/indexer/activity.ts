// SPDX-License-Identifier: Apache-2.0

/**
 * Activity history of the indexer: the schema, the coverage rules, and the reads of the history routes.
 *
 * One row per displayed event. A bit paid as a fee and placed by the coinbase of the same block is one row.
 * Rows are written by the store that writes blocks, in the transaction of the block, and deleted by height when
 * the block is disconnected. Nothing here is read by the state hash.
 */
import { decodeP2mrAddress, p2mrAddressFromRoot } from "@qbit-oss/protocol";
import type { ActivityEvent } from "./pins.ts";

export const ACTIVITY_RULE = "pins-activity/1";

export const ACTIVITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS activity (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  height          INTEGER NOT NULL,
  event_index     INTEGER NOT NULL,
  inscription_id  TEXT    NOT NULL,
  number          INTEGER NOT NULL,
  kind            TEXT    NOT NULL,
  txid            TEXT    NOT NULL,
  tx_index        INTEGER NOT NULL,
  vin             INTEGER,
  from_state      TEXT,
  from_txid       TEXT, from_vout INTEGER, from_offset TEXT,
  from_address    TEXT NOT NULL DEFAULT '',
  from_script     TEXT NOT NULL DEFAULT '',
  to_state        TEXT NOT NULL,
  to_txid         TEXT, to_vout INTEGER, to_offset TEXT,
  to_address      TEXT NOT NULL DEFAULT '',
  to_script       TEXT NOT NULL DEFAULT '',
  via_fee         INTEGER NOT NULL DEFAULT 0,
  coinbase_txid   TEXT,
  tx_fee_offset   TEXT,
  coinbase_offset TEXT,
  from_direction  TEXT,
  to_direction    TEXT,
  UNIQUE (height, event_index)
);
CREATE INDEX IF NOT EXISTS activity_inscription ON activity (inscription_id, height, event_index);
CREATE INDEX IF NOT EXISTS activity_to          ON activity (to_address, height, event_index);
CREATE INDEX IF NOT EXISTS activity_from        ON activity (from_address, height, event_index);
`;

/** A prepared statement of the store. */
type Statement = {
  all: (...params: (string | number | bigint | null | Uint8Array)[]) => unknown[];
  get: (...params: (string | number | bigint | null | Uint8Array)[]) => unknown;
  run: (...params: (string | number | bigint | null | Uint8Array)[]) => unknown;
};

/** The open database of the store. Only the store opens it. */
type Database = { prepare: (sql: string) => Statement; exec: (sql: string) => void };

type Sql = (text: string) => Statement;

/** Add the history tables and columns to a file, and set the coverage of a file that gets them now. */
export function prepareActivity(db: Database, meta: (key: string) => string | null, setMeta: (key: string, value: string) => void): void {
  const columns = db.prepare("PRAGMA table_info(blocks)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "time")) db.exec("ALTER TABLE blocks ADD COLUMN time INTEGER");
  if (!columns.some((column) => column.name === "tx_count")) db.exec("ALTER TABLE blocks ADD COLUMN tx_count INTEGER");
  const had = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'activity'").get() !== undefined;
  db.exec(ACTIVITY_SCHEMA);
  const tip = db.prepare("SELECT height, hash, tx_count FROM blocks ORDER BY height DESC LIMIT 1").get() as
    | { height: number; hash: string; tx_count: number | null }
    | undefined;
  const tipText = tip ? `${tip.height}:${tip.hash}` : "none";
  if (!had) {
    setMeta("activity_rule", ACTIVITY_RULE);
    if (tip) {
      // A file written before the history existed: it covers the blocks after its tip only.
      setMeta("activity_complete", "0");
      setMeta("activity_from", String(tip.height + 1));
    } else {
      setMeta("activity_complete", "1");
      const activation = meta("activation_height");
      if (activation !== null) setMeta("activity_from", activation);
    }
    setMeta("activity_tip", tipText);
    return;
  }
  if (!tip) {
    // No blocks: a new file, or one after a resync. The history is built from activation.
    db.exec("DELETE FROM activity");
    setMeta("activity_complete", "1");
    setMeta("activity_tip", "none");
    const activation = meta("activation_height");
    if (activation !== null) setMeta("activity_from", activation);
    else db.exec("DELETE FROM meta WHERE key = 'activity_from'");
    return;
  }
  // Another version wrote the file when the recorded tip differs, when no tip was recorded, or when the tip block
  // has no transaction count although this code wrote it (an older version removed and re-added the same blocks).
  const recorded = meta("activity_tip");
  const from = meta("activity_from");
  const rewritten = tip.tx_count === null && from !== null && tip.height >= Number(from);
  if (recorded !== tipText || rewritten) {
    db.exec("DELETE FROM activity");
    setMeta("activity_complete", "0");
    setMeta("activity_from", String(tip.height + 1));
    setMeta("activity_tip", tipText);
  }
}

export type HistoryState = {
  /** False when the file has no history, an unknown history rule, or was written by another version since. */
  available: boolean;
  complete: boolean;
  coveredFrom: number | null;
};

/** The coverage of the history at the tip of the current snapshot. */
export function historyState(db: Database, sql: Sql, meta: (key: string) => string | null, readOnly: boolean, tip: { height: number; hash: string } | null): HistoryState {
  const unavailable = { available: false, complete: false, coveredFrom: null };
  const had = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'activity'").get() !== undefined;
  if (!had) return unavailable;
  if (meta("activity_rule") !== ACTIVITY_RULE) return unavailable;
  const tipText = tip ? `${tip.height}:${tip.hash}` : "none";
  const recorded = meta("activity_tip");
  if (recorded !== tipText) {
    // A read-only store cannot clear what another version wrote, so it serves no history until a writer opens the file.
    if (readOnly) return unavailable;
    return { available: true, complete: false, coveredFrom: null };
  }
  if (tip) {
    const row = sql("SELECT tx_count FROM blocks WHERE height = ?").get(tip.height) as { tx_count: number | null } | undefined;
    const from = meta("activity_from");
    if (row && row.tx_count === null && from !== null && tip.height >= Number(from)) {
      if (readOnly) return unavailable;
      return { available: true, complete: false, coveredFrom: null };
    }
  }
  const complete = meta("activity_complete") === "1";
  const fromText = meta("activity_from");
  let coveredFrom = fromText === null ? null : Number(fromText);
  if (!complete && coveredFrom !== null && tip !== null && coveredFrom > tip.height) coveredFrom = null;
  if (!complete && tip === null) coveredFrom = null;
  return { available: true, complete, coveredFrom };
}

function directions(event: ActivityEvent): { from: string | null; to: string | null } {
  const fromAddress = event.from?.state === "located" ? event.from.address : "";
  const toAddress = event.to.state === "located" ? event.to.address : "";
  const same = fromAddress !== "" && fromAddress === toAddress;
  const from = fromAddress === "" ? null : same ? "self" : "sent";
  let to: string | null = null;
  if (toAddress !== "") to = event.kind === "inscribed" ? "inscribed" : same ? "self" : "received";
  return { from, to };
}

export function insertActivity(sql: Sql, events: readonly ActivityEvent[]): void {
  const insert = sql(`INSERT INTO activity (
    height, event_index, inscription_id, number, kind, txid, tx_index, vin,
    from_state, from_txid, from_vout, from_offset, from_address, from_script,
    to_state, to_txid, to_vout, to_offset, to_address, to_script,
    via_fee, coinbase_txid, tx_fee_offset, coinbase_offset, from_direction, to_direction
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const event of events) {
    const side = directions(event);
    const from = event.from;
    insert.run(
      event.height, event.eventIndex, event.inscriptionId, event.number, event.kind, event.txid, event.txIndex, event.vin,
      from?.state ?? null, from?.txid ?? null, from?.vout ?? null, from?.offset ?? null, from?.address ?? "", from?.script ?? "",
      event.to.state, event.to.txid, event.to.vout, event.to.offset, event.to.address, event.to.script,
      event.viaFee ? 1 : 0, event.coinbaseTxid, event.txFeeOffset, event.coinbaseOffset, side.from, side.to,
    );
  }
}

type Row = {
  height: number; event_index: number; inscription_id: string; number: number; kind: string; txid: string; tx_index: number; vin: number | null;
  from_state: string | null; from_txid: string | null; from_vout: number | null; from_offset: string | null; from_address: string; from_script: string;
  to_state: string; to_txid: string | null; to_vout: number | null; to_offset: string | null; to_address: string; to_script: string;
  via_fee: number; coinbase_txid: string | null; tx_fee_offset: string | null; coinbase_offset: string | null;
  block_hash: string; block_time: number | null; tx_count: number | null;
};

const SELECT = `SELECT a.*, b.hash AS block_hash, b.time AS block_time, b.tx_count AS tx_count
  FROM activity a JOIN blocks b ON b.height = a.height`;

export type Token = { height: number; eventIndex: number };

function place(state: string, txid: string | null, vout: number | null, offset: string | null, address: string, script: string): Record<string, unknown> {
  return { state, txid, vout, offset, address: address === "" ? null : address, script: script === "" ? null : script };
}

/** The label of an event on the page of its P2MR Inscription. */
function eventName(row: Row): string {
  if (row.kind === "inscribed") return "inscribed";
  if (row.to_state === "burned") return "burned";
  if (row.to_state === "lost") return "lost";
  if (row.to_state === "located" && row.from_address !== "" && row.from_address === row.to_address) return "self";
  return "transferred";
}

function eventJson(row: Row, tipHeight: number): Record<string, unknown> {
  const name = eventName(row);
  const ended = row.to_state !== "located";
  const out: Record<string, unknown> = {
    height: row.height,
    eventIndex: row.event_index,
    event: name,
    kind: row.kind,
    blockHash: row.block_hash,
    time: row.block_time,
    confirmations: tipHeight - row.height + 1,
    txid: row.txid,
    txIndex: row.tx_index,
    txCount: row.tx_count,
    vin: row.vin,
    viaFee: row.via_fee === 1,
    endState: ended ? row.to_state : null,
    from: row.from_state === null ? null : place(row.from_state, row.from_txid, row.from_vout, row.from_offset, row.from_address, row.from_script),
    to: place(row.to_state, row.to_txid, row.to_vout, row.to_offset, row.to_address, row.to_script),
  };
  if (row.via_fee === 1) {
    out.coinbaseTxid = row.coinbase_txid;
    out.txFeeOffset = row.tx_fee_offset;
    out.coinbaseOffset = row.coinbase_offset;
  }
  return out;
}

function named(row: Row, tipHeight: number): Record<string, unknown> {
  return { ...eventJson(row, tipHeight), id: row.inscription_id, number: row.number };
}

// Row values, so that a later page seeks in the index instead of scanning it from the first event.
const OLDER = "(a.height, a.event_index) < (?, ?)";
const NEWER = "(a.height, a.event_index) > (?, ?)";
const START: Token = { height: Number.MAX_SAFE_INTEGER, eventIndex: Number.MAX_SAFE_INTEGER };
const BEGIN: Token = { height: -1, eventIndex: -1 };

function page(rows: Row[], limit: number): { rows: Row[]; more: boolean } {
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

function tokenOf(row: Row): string {
  return `${row.height}.${row.event_index}`;
}

export type ActivityQuery = { limit: number; before: Token | null; after: Token | null };

export function inscriptionEvents(sql: Sql, id: string, query: ActivityQuery, tipHeight: number): { events: Record<string, unknown>[]; next: string | null; total: number } {
  const bound = query.before ?? START;
  const rows = sql(`${SELECT} WHERE a.inscription_id = ? AND ${OLDER} ORDER BY a.height DESC, a.event_index DESC LIMIT ?`)
    .all(id, bound.height, bound.eventIndex, query.limit + 1) as Row[];
  const { rows: shown, more } = page(rows, query.limit);
  const total = (sql("SELECT COUNT(*) AS n FROM activity WHERE inscription_id = ?").get(id) as { n: number }).n;
  return { events: shown.map((row) => eventJson(row, tipHeight)), next: more ? tokenOf(shown[shown.length - 1]) : null, total };
}

export type Direction = "all" | "received" | "sent";

function sideFilter(direction: Direction): { to: string | null; from: string | null } {
  if (direction === "received") return { to: "AND a.to_direction IN ('inscribed', 'received')", from: null };
  if (direction === "sent") return { to: null, from: "AND a.from_direction = 'sent'" };
  return { to: "", from: "" };
}

export function addressEvents(sql: Sql, address: string, direction: Direction, query: ActivityQuery, tipHeight: number): { events: Record<string, unknown>[]; next: string | null; total: number } {
  const bound = query.before ?? START;
  const filter = sideFilter(direction);
  const read = (column: "to_address" | "from_address", extra: string) =>
    sql(`${SELECT} WHERE a.${column} = ? ${extra} AND ${OLDER} ORDER BY a.height DESC, a.event_index DESC LIMIT ?`)
      .all(address, bound.height, bound.eventIndex, query.limit + 1) as Row[];
  const incoming = filter.to === null ? [] : read("to_address", filter.to);
  const outgoing = filter.from === null ? [] : read("from_address", filter.from);
  const merged: Row[] = [];
  let i = 0;
  let j = 0;
  while (merged.length <= query.limit && (i < incoming.length || j < outgoing.length)) {
    const a = incoming[i];
    const b = outgoing[j];
    let pick: Row;
    if (b === undefined || (a !== undefined && (a.height > b.height || (a.height === b.height && a.event_index >= b.event_index)))) {
      pick = a;
      i += 1;
      if (b !== undefined && b.height === a.height && b.event_index === a.event_index) j += 1;
    } else {
      pick = b;
      j += 1;
    }
    merged.push(pick);
  }
  const { rows: shown, more } = page(merged, query.limit);
  let total: number;
  if (direction === "received") {
    total = (sql("SELECT COUNT(*) AS n FROM activity WHERE to_address = ? AND to_direction IN ('inscribed', 'received')").get(address) as { n: number }).n;
  } else if (direction === "sent") {
    total = (sql("SELECT COUNT(*) AS n FROM activity WHERE from_address = ? AND from_direction = 'sent'").get(address) as { n: number }).n;
  } else {
    const arrived = (sql("SELECT COUNT(*) AS n FROM activity WHERE to_address = ?").get(address) as { n: number }).n;
    const left = (sql("SELECT COUNT(*) AS n FROM activity WHERE from_address = ? AND to_address <> ?").get(address, address) as { n: number }).n;
    total = arrived + left;
  }
  const events = shown.map((row) => {
    const fromHere = row.from_state === "located" && row.from_address === address;
    const toHere = row.to_state === "located" && row.to_address === address;
    let dir: string;
    if (fromHere && toHere) dir = "self";
    else if (toHere) dir = row.kind === "inscribed" ? "inscribed" : "received";
    else dir = "sent";
    const other = dir === "self" ? address : dir === "sent" ? (row.to_state === "located" && row.to_address !== "" ? row.to_address : null) : (row.from_state === "located" && row.from_address !== "" ? row.from_address : null);
    return { ...named(row, tipHeight), direction: dir, otherAddress: dir === "inscribed" ? null : other };
  });
  return { events, next: more ? tokenOf(shown[shown.length - 1]) : null, total };
}

export function bulkEvents(sql: Sql, query: ActivityQuery, tipHeight: number): { events: Record<string, unknown>[]; next: string | null; total: number } {
  const bound = query.after ?? BEGIN;
  const rows = sql(`${SELECT} WHERE ${NEWER} ORDER BY a.height ASC, a.event_index ASC LIMIT ?`)
    .all(bound.height, bound.eventIndex, query.limit + 1) as Row[];
  const { rows: shown, more } = page(rows, query.limit);
  const total = (sql("SELECT COUNT(*) AS n FROM activity").get() as { n: number }).n;
  return { events: shown.map((row) => named(row, tipHeight)), next: more ? tokenOf(shown[shown.length - 1]) : null, total };
}

// Input checks. Every check fails closed: a malformed value is a 400, never an answer that reads as "no activity".

const ID = /^[0-9a-f]{64}i(0|[1-9][0-9]{0,9})$/;
const LIMIT = /^\d{1,15}$/;
const PART = /^\d{1,15}$/;
const SCRIPT = /^script:([0-9a-f]*)$/;
const P2MR_SCRIPT = /^5220[0-9a-f]{64}$/;

export class ActivityInputError extends Error {
  readonly status = 400;
}

function bad(message: string): never {
  throw new ActivityInputError(message);
}

export function checkInscriptionId(id: string): string {
  if (id.length > 76 || !ID.test(id)) bad("not a P2MR Inscription id");
  return id;
}

const HEX_PAIRS: readonly string[] = Array.from({ length: 256 }, (_unused, byte) => byte.toString(16).padStart(2, "0"));

/** Lowercase hex of bytes, each byte looked up in a table of fixed strings. */
function lowerHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += HEX_PAIRS[byte];
  return text;
}

export function checkAddress(address: string, network: "regtest" | "testnet4" | "mainnet"): string {
  if (address.length === 0) bad("not an address");
  if (address.startsWith("script:")) {
    const hex = SCRIPT.exec(address)?.[1];
    if (hex === undefined || hex.length < 2 || hex.length % 2 !== 0 || hex.length > 20_000) bad("not a script address");
    if (P2MR_SCRIPT.test(hex)) bad("this script has a P2MR address: use that address");
    if (hex.startsWith("6a")) bad("this script can never be spent, so it never holds a P2MR Inscription");
    // The canonical text, built again from the decoded bytes, so the answer does not repeat the request text.
    return `script:${lowerHex(Buffer.from(hex, "hex"))}`;
  }
  if (address.length > 90) bad("not an address");
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) bad("not an address (mixed case)");
  const lower = address.toLowerCase();
  let program: Uint8Array;
  try {
    program = decodeP2mrAddress(lower, network).program;
  } catch {
    bad("not a P2MR address of this network");
  }
  // The canonical address, encoded again from the decoded program, so the answer does not repeat the request text.
  return p2mrAddressFromRoot(program, network);
}

export function checkLimit(text: string | undefined, max: number, fallback: number): number {
  if (text === undefined) return fallback;
  if (!LIMIT.test(text)) bad("limit must be digits");
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) bad(`limit must be from 1 to ${max}`);
  return n;
}

export function checkToken(text: string | undefined): Token | null {
  if (text === undefined) return null;
  const dot = text.indexOf(".");
  if (dot < 0 || text.indexOf(".", dot + 1) >= 0) bad("page token must be <height>.<event_index>");
  const h = text.slice(0, dot);
  const e = text.slice(dot + 1);
  if (!PART.test(h) || !PART.test(e)) bad("page token must be <height>.<event_index>, each part 1 to 15 digits");
  const height = Number(h);
  const eventIndex = Number(e);
  if (!Number.isSafeInteger(height) || !Number.isSafeInteger(eventIndex)) bad("page token is out of range");
  return { height, eventIndex };
}

export function checkDirection(text: string | undefined): Direction {
  if (text === undefined) return "all";
  // One of the three fixed words, so the answer does not repeat the request text.
  if (text === "all") return "all";
  if (text === "received") return "received";
  if (text === "sent") return "sent";
  return bad("direction must be all, received or sent");
}

/** Read the query parameters: only the allowed names, each at most once. */
export function checkParams(search: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, value] of search) {
    if (!allowed.includes(name) || out.has(name)) bad("unknown or repeated parameter");
    out.set(name, value);
  }
  return out;
}
