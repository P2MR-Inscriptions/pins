// SPDX-License-Identifier: Apache-2.0

/**
 * The transfer ledger `pins-transfer-ledger/2`: hash-chained JSON lines, one ledger per holder address, one writer.
 * This module is pure (the chain, the send states and the gates); `node/ledger-store.ts` keeps it on disk.
 *
 * Line: `{v, seq, prev, at, send, kind, ...}`. `prev` is the SHA-256 of the exact bytes of the previous line (without
 * its newline), 64 zeros for the first. `kind` is the event name; the kind of the send is `sendKind`.
 */
import { bytesToHex } from "@qbit-oss/protocol";
import { pendingParent } from "./pending-change.ts";
import { canonicalDigest, sha256 } from "./tx.ts";
import type { Kind, LedgerView, TransferItem } from "./types.ts";

export const LEDGER_VERSION = "pins-transfer-ledger/2";
export const ZERO_HASH = "0".repeat(64);
const encoder = new TextEncoder();

export type EventName =
  | "opened" | "planned" | "verified-a" | "signing" | "holder-signed" | "signed" | "verified-b" | "broadcast" | "seen"
  | "confirmed" | "final" | "reorged" | "conflicted" | "parent-missing" | "released" | "voided";

export type LedgerLine = { v: string; seq: number; prev: string; at: string; send: string; kind: EventName; [field: string]: unknown };

export type SendState =
  | "planned" | "signing-holder" | "holder-signed" | "signing-funding" | "signed" | "broadcast" | "seen" | "confirmed"
  | "final" | "reorged" | "conflicted" | "parent-missing" | "released" | "voided";

export type Send = {
  sendId: string;
  requestId: string;
  requestDigest: string;
  sendKind: Kind;
  /** The ledger line that planned it: a verdict must name this head or a later one. */
  plannedSeq: number;
  items: TransferItem[];
  funding: string;
  change: string;
  unsignedTxid: string;
  psbtSha256: string;
  fee: string;
  feeRateMilli: string;
  accelerates?: string;
  releases?: string;
  state: SendState;
  signingStarted: boolean;
  verifiedA: { verdict: string; psbtSha256: string }[];
  holderPsbtSha256?: string;
  txid?: string;
  rawtxSha256?: string;
  rawtx?: string;
  verifiedB: { verdict: string; txid: string; rawtxSha256: string }[];
  height?: number;
  blockHash?: string;
  events: number;
};

export function lineHash(line: string): string {
  return bytesToHex(sha256(encoder.encode(line)));
}

export function sendIdOf(requestId: string, unsignedTxid: string): string {
  return bytesToHex(sha256(encoder.encode(`${requestId}\n${unsignedTxid}`)));
}

/** Checks the chain of raw lines. Returns the head, or throws naming the first bad line. */
export function verifyChain(lines: readonly string[]): { seq: number; hash: string } {
  let prev = ZERO_HASH;
  lines.forEach((raw, i) => {
    let line: LedgerLine;
    try {
      line = JSON.parse(raw) as LedgerLine;
    } catch {
      throw new Error(`ledger line ${i} does not parse`);
    }
    if (line.v !== LEDGER_VERSION) throw new Error(`ledger line ${i} is not ${LEDGER_VERSION}`);
    if (line.seq !== i) throw new Error(`ledger line ${i} has seq ${line.seq}`);
    if (line.prev !== prev) throw new Error(`ledger line ${i} breaks the hash chain`);
    prev = lineHash(raw);
  });
  return { seq: lines.length - 1, hash: prev };
}

const TERMINAL: SendState[] = ["final", "released", "voided"];
const NETWORKS = ["mainnet", "testnet4", "regtest"];

/** The network a ledger belongs to: its first line, `opened`. A ledger without it is refused. */
export function ledgerNetwork(lines: readonly string[]): string | null {
  if (lines.length === 0) return null;
  const first = JSON.parse(lines[0]) as LedgerLine;
  if (first.kind !== "opened" || typeof first.network !== "string" || !NETWORKS.includes(first.network)) throw new Error("the ledger does not start with its network (opened)");
  return first.network;
}
export const isLive = (send: Send): boolean => !TERMINAL.includes(send.state);

function str(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`the event needs ${name}`);
  return value;
}

/**
 * The ledger rules. Returns the send as it is after `line`, or throws with the reason the event is refused. `mainnet`
 * comes from the ledger's own first line (`opened`), never from a request or a flag.
 */
export function applyEvent(sends: Map<string, Send>, line: LedgerLine, mainnet: boolean): Send | null {
  const kind = line.kind;
  if (kind === "opened") {
    if (line.seq !== 0) throw new Error("opened is only the first line");
    return null;
  }
  if (line.seq === 0) throw new Error("the first line must be opened");
  if (kind === "planned") {
    if (sends.has(line.send)) throw new Error(`send ${line.send} is already planned`);
    const requestId = str(line.requestId, "requestId");
    for (const other of sends.values()) if (other.requestId === requestId) throw new Error(`request ${requestId} is already planned as send ${other.sendId}`);
    const unsignedTxid = str(line.unsignedTxid, "unsignedTxid");
    if (sendIdOf(requestId, unsignedTxid) !== line.send) throw new Error("the send id does not match the request and the transaction");
    const send: Send = {
      sendId: line.send,
      requestId,
      requestDigest: str(line.requestDigest, "requestDigest"),
      sendKind: str(line.sendKind, "sendKind") as Kind,
      plannedSeq: line.seq,
      items: (line.items as TransferItem[]) ?? [],
      funding: str(line.funding, "funding"),
      change: str(line.change, "change"),
      unsignedTxid,
      psbtSha256: str(line.psbtSha256, "psbtSha256"),
      fee: str(line.fee, "fee"),
      feeRateMilli: str(line.feeRateMilli, "feeRateMilli"),
      state: "planned",
      signingStarted: false,
      verifiedA: [],
      verifiedB: [],
      events: 1,
    };
    if (typeof line.accelerates === "string") {
      const target = sends.get(line.accelerates);
      if (send.sendKind !== "cpfp") throw new Error("only a cpfp send may accelerate another send");
      if (!target) throw new Error(`send ${line.accelerates} is not in the ledger`);
      if (target.change !== send.funding) throw new Error(`a cpfp of send ${target.sendId} must spend its change ${target.change}`);
      if (!["broadcast", "seen"].includes(target.state)) throw new Error(`send ${target.sendId} is ${target.state}, not waiting in the mempool`);
      send.accelerates = line.accelerates;
    }
    if (typeof line.releases === "string") {
      const target = sends.get(line.releases);
      if (send.sendKind !== "release") throw new Error("only a release send may release another send's coin");
      if (!target) throw new Error(`send ${line.releases} is not in the ledger`);
      if (target.funding !== send.funding) throw new Error(`a release of send ${target.sendId} must spend its funding coin ${target.funding}`);
      if (!["signing-holder", "holder-signed", "signing-funding", "signed", "broadcast", "seen", "reorged", "parent-missing"].includes(target.state)) throw new Error(`send ${target.sendId} is ${target.state}: nothing to release`);
      send.releases = line.releases;
    }
    // Nothing may be reserved twice.
    for (const other of sends.values()) {
      if (!isLive(other)) continue;
      for (const item of send.items) if (other.items.some((o) => o.outpoint === item.outpoint)) throw new Error(`item ${item.outpoint} is in send ${other.sendId}`);
      if (other.funding === send.funding && other.sendId !== send.releases) throw new Error(`funding coin ${send.funding} is reserved by send ${other.sendId}`);
    }
    sends.set(send.sendId, send);
    return send;
  }
  const send = sends.get(line.send);
  if (!send) throw new Error(`send ${line.send} is not planned`);
  const self = send.sendKind === "release" || send.sendKind === "cpfp";
  const from = (...states: SendState[]) => {
    if (!states.includes(send.state)) throw new Error(`a send in state ${send.state} cannot take ${kind}${kind === "signing" ? `(${String(line.pass)})` : ""}`);
  };
  send.events += 1;
  switch (kind) {
    case "voided":
      if (send.signingStarted) throw new Error("a send can be voided only before the first signing");
      from("planned");
      send.state = "voided";
      break;
    case "verified-a":
      from("planned", "signing-holder", "signing-funding");
      if (str(line.psbtSha256, "psbtSha256") !== send.psbtSha256) throw new Error("verified-a names another PSBT");
      send.verifiedA.push({ verdict: str(line.verdict, "verdict"), psbtSha256: send.psbtSha256 });
      break;
    case "signing": {
      const pass = line.pass;
      const gateA = () => {
        if (mainnet && !send.verifiedA.some((v) => v.psbtSha256 === send.psbtSha256)) throw new Error("on mainnet, signing needs verified-a for this PSBT");
      };
      if (pass === "holder") {
        if (self) throw new Error(`a ${send.sendKind} has no holder pass`);
        from("planned", "signing-holder");
        gateA();
        send.state = "signing-holder";
      } else if (pass === "funding") {
        if (self) {
          from("planned", "signing-funding");
          gateA();
        } else from("holder-signed", "signing-funding");
        send.state = "signing-funding";
      } else throw new Error("signing needs pass holder or funding");
      send.signingStarted = true;
      break;
    }
    case "holder-signed":
      from("signing-holder");
      send.holderPsbtSha256 = str(line.psbtSha256, "psbtSha256");
      send.state = "holder-signed";
      break;
    case "signed":
      from("signing-funding");
      if (str(line.txid, "txid") !== send.unsignedTxid) throw new Error("the signed transaction is not the planned one");
      send.txid = line.txid as string;
      send.rawtxSha256 = str(line.rawtxSha256, "rawtxSha256");
      send.rawtx = str(line.rawtx, "rawtx");
      if (lineHashHex(send.rawtx) !== send.rawtxSha256) throw new Error("rawtxSha256 does not match the raw transaction");
      send.state = "signed";
      break;
    case "verified-b":
      from("signed", "broadcast", "seen", "reorged");
      if (line.txid !== send.txid || line.rawtxSha256 !== send.rawtxSha256) throw new Error("verified-b names another transaction");
      send.verifiedB.push({ verdict: str(line.verdict, "verdict"), txid: send.txid!, rawtxSha256: send.rawtxSha256! });
      break;
    case "broadcast":
      from("signed", "broadcast", "reorged", "conflicted", "parent-missing");
      if (line.txid !== send.txid) throw new Error("broadcast names another transaction");
      if (mainnet && !send.verifiedB.some((v) => v.txid === send.txid && v.rawtxSha256 === send.rawtxSha256)) throw new Error("on mainnet, broadcast needs verified-b for this transaction");
      send.state = "broadcast";
      break;
    case "seen":
      from("signed", "broadcast", "seen", "reorged", "conflicted", "parent-missing");
      if (line.txid !== send.txid) throw new Error("seen names another transaction");
      send.state = "seen";
      break;
    case "confirmed": {
      from("signed", "broadcast", "seen", "reorged", "conflicted", "parent-missing");
      if (line.txid !== send.txid) throw new Error("confirmed names another transaction");
      const height = Number(line.height);
      if (!Number.isSafeInteger(height) || height < 0) throw new Error("confirmed needs the block height");
      send.height = height;
      send.blockHash = str(line.blockHash, "blockHash");
      send.state = "confirmed";
      break;
    }
    case "final":
      from("confirmed");
      // Evidence: the same block is still at that height, six deep.
      if (line.txid !== send.txid || line.blockHash !== send.blockHash || Number(line.height) !== send.height) throw new Error("final names another block than the confirmation");
      if (!Number.isSafeInteger(line.confirmations) || (line.confirmations as number) < 6) throw new Error("final needs 6 confirmations");
      send.state = "final";
      break;
    case "reorged":
      from("confirmed");
      if (line.blockHash !== send.blockHash) throw new Error("reorged names another block");
      delete send.height;
      delete send.blockHash;
      send.state = "reorged";
      break;
    case "conflicted":
      if (TERMINAL.includes(send.state)) throw new Error(`a send in state ${send.state} cannot take ${kind}`);
      if (typeof line.spentBy !== "string" || typeof line.input !== "string") throw new Error("conflicted needs the input and the transaction that spends it");
      send.state = kind;
      break;
    case "parent-missing":
      if (TERMINAL.includes(send.state)) throw new Error(`a send in state ${send.state} cannot take ${kind}`);
      if (typeof line.input !== "string") throw new Error("parent-missing needs the missing input");
      send.state = kind;
      break;
    case "released": {
      if (TERMINAL.includes(send.state)) throw new Error(`a send in state ${send.state} cannot be released`);
      const proof = line.proof as { input?: string; spentBy?: string; height?: number; confirmations?: number; parentReleased?: string } | undefined;
      // A cpfp whose parent send is released: the parent can never confirm (one of its inputs is spent six deep by another
      // transaction), so the change this cpfp spends can never exist.
      if (proof && typeof proof.parentReleased === "string") {
        const parent = sends.get(proof.parentReleased);
        if (send.sendKind !== "cpfp") throw new Error("only a cpfp is released through its parent");
        if (!parent || parent.change !== send.funding) throw new Error(`send ${proof.parentReleased} is not the parent whose change this cpfp spends`);
        if (parent.state !== "released") throw new Error(`send ${parent.sendId} is ${parent.state}, not released`);
        send.state = "released";
        break;
      }
      if (!proof || typeof proof.spentBy !== "string" || typeof proof.input !== "string" || !Number.isSafeInteger(proof.confirmations) || (proof.confirmations as number) < 6) {
        throw new Error("a release needs proof: a spend of one of its inputs with 6 confirmations");
      }
      if (proof.spentBy === send.txid) throw new Error("the send itself confirmed; it is final, not released");
      const inputs = [...send.items.map((i) => i.outpoint), send.funding];
      if (!inputs.includes(proof.input)) throw new Error("the proof names an input of another send");
      send.state = "released";
      break;
    }
    default:
      throw new Error(`unknown event ${String(kind)}`);
  }
  return send;
}

function lineHashHex(hex: string): string {
  if (!/^([0-9a-f]{2})+$/.test(hex)) throw new Error("rawtx is not hex");
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytesToHex(sha256(bytes));
}

/** Replays a whole ledger. Throws if any line breaks the chain or a rule. */
export function replay(lines: readonly string[]): { sends: Map<string, Send>; head: { seq: number; hash: string }; network: string | null } {
  const head = verifyChain(lines);
  const network = ledgerNetwork(lines);
  const mainnet = network === "mainnet";
  const sends = new Map<string, Send>();
  lines.forEach((raw, i) => {
    try {
      applyEvent(sends, JSON.parse(raw) as LedgerLine, mainnet);
    } catch (error) {
      throw new Error(`ledger line ${i}: ${(error as Error).message}`, { cause: error });
    }
  });
  return { sends, head, network };
}

/** What preflight needs from the ledger. `except` leaves out sends (a release plan spends the coin of the send it replaces). */
export function viewOf(sends: Map<string, Send>, except?: string | readonly string[]): LedgerView {
  const left = typeof except === "string" ? [except] : except ?? [];
  const all = [...sends.values()].filter((s) => !left.includes(s.sendId));
  return {
    sentItem: (outpoint) => all.find((s) => s.state === "final" && s.items.some((i) => i.outpoint === outpoint))?.txid ?? null,
    liveItem: (outpoint) => {
      const s = all.find((x) => isLive(x) && x.items.some((i) => i.outpoint === outpoint));
      return s ? { sendId: s.sendId, state: s.state } : null;
    },
    liveFunding: (outpoint) => {
      const s = all.find((x) => isLive(x) && x.funding === outpoint);
      return s ? { sendId: s.sendId, state: s.state } : null;
    },
    replaceable: (outpoint) => {
      // Over every send, the one a release plan leaves out included: it is the send being replaced.
      const found = [...sends.values()].filter((s) => (s.state === "broadcast" || s.state === "seen") && s.funding === outpoint && typeof s.txid === "string");
      return found.length === 1 ? { sendId: found[0].sendId, state: found[0].state, txid: found[0].txid as string } : null;
    },
    pendingChange: (outpoint) => {
      const s = pendingParent(all, outpoint);
      return s ? { sendId: s.sendId, state: s.state } : null;
    },
  };
}

/**
 * The view for planning a request again whose send is `send`: the send itself and, for a release that replaces a send,
 * that one replaced send are left out (the first plan left the replaced send out too). Every other send stays: a
 * different live send on the same coin or item still refuses.
 */
export function replanView(sends: Map<string, Send>, send: Send): LedgerView {
  return viewOf(sends, send.releases === undefined ? [send.sendId] : [send.sendId, send.releases]);
}

/** The canonical digest of a request, which binds a request id to its content. */
export function requestDigest(request: { [key: string]: unknown }): string {
  return canonicalDigest(request);
}
