// SPDX-License-Identifier: Apache-2.0

/**
 * Independent facts for `verify-psbt` on the operator's computer, behind one interface so the source can change.
 *
 * - `indexerIndependentFacts`: chain facts from an explorer, P2MR Inscription facts from a PINS indexer the operator
 *   names (testnet4 and regtest).
 * - `tracedIndependentFacts`: chain facts only, from the explorer's transaction API. Each item is traced from its reveal
 *   transaction (its id names it) through every spend to the current outpoint, by first-in-first-out offsets, and must
 *   sit at offset 0 there. The envelope is decoded from the reveal witness to confirm the item exists, its content
 *   type and its fields. The funding coin must trace back through funding-only ancestry (engine sends of the operator's
 *   copy of the ledger) to a coin on the operator's funding allow-list.
 *
 * Trace soundness: the allow-list snapshot (built at freeze and checked by the replay) states the reveal output held
 * only this item. After that, each hop keeps the invariant "the output that holds the item holds no other
 * P2MR Inscription" when the output's bit range overlaps only the input that carries the item. A hop where any
 * other input overlaps it fails closed.
 */
import { coinOfKey } from "./keys.ts";
import type { ExplorerTx, ExplorerTxReads } from "./explorer.ts";
import { PINS3 } from "./preflight.ts";
import type { ChainReads } from "./reads.ts";
import { gatherFacts, type IndexerReads } from "./reads.ts";
import type { AllowRow, InscriptionFact, Policy, TransferFacts, TransferRequest } from "./types.ts";

export interface IndependentFacts {
  /** A name for reports. */
  readonly source: string;
  facts(request: TransferRequest, policy: Policy): Promise<TransferFacts>;
}

/** Schema prefixes for record detection when no indexer reports `/status.schemas` (hex of a prefix is a prefix of the hex). */
export const SCHEMA_PREFIXES: Record<string, string> = {
  collection: "pins-collection/",
  leafList: "pins-leaflist/",
  price: "pins-price/",
  saleReveal: "pins-sale-reveal/",
  close: "pins-close/",
};

export function indexerIndependentFacts(chain: ChainReads, indexer: IndexerReads, network: string): IndependentFacts {
  return {
    source: `explorer + PINS indexer (${network})`,
    facts: (request, policy) => {
      const holder = coinOfKey(request.holderKey, request.network).address;
      const funding = coinOfKey(request.fundingKey, request.network).address;
      return gatherFacts(request, policy, { chain, indexer }, { holder, funding });
    },
  };
}

export type Envelope = { fields: { tag: number; value: Uint8Array }[]; body: Uint8Array };
export type EnvelopeDecoder = (leafScript: Uint8Array) => Envelope[];

export type TraceResult = { ok: true; outpoint: string; fact: InscriptionFact } | { ok: false; reason: string };

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const MAX_HOPS = 200;

function readPointer(value: Uint8Array): bigint | null {
  if (value.length === 0 || value.length > 8 || value[value.length - 1] === 0) return null;
  let n = 0n;
  for (let i = value.length - 1; i >= 0; i -= 1) n = (n << 8n) | BigInt(value[i]);
  return n;
}

/** Where `x` lands among `values`, or null when it is beyond them (fee). */
function landing(values: bigint[], x: bigint): { vout: number; offset: bigint } | null {
  let covered = 0n;
  for (let vout = 0; vout < values.length; vout += 1) {
    if (x < covered + values[vout]) return { vout, offset: x - covered };
    covered += values[vout];
  }
  return null;
}

/** The input ranges that overlap output `vout`'s bit range. */
function overlapping(inValues: bigint[], outValues: bigint[], vout: number): number[] {
  const start = outValues.slice(0, vout).reduce((a, b) => a + b, 0n);
  const end = start + outValues[vout];
  const out: number[] = [];
  let at = 0n;
  inValues.forEach((value, i) => {
    if (at < end && at + value > start) out.push(i);
    at += value;
  });
  return out;
}

function values(tx: ExplorerTx): { ins: bigint[]; outs: bigint[] } | null {
  if (tx.vin.some((v) => !v.prevout)) return null;
  return { ins: tx.vin.map((v) => BigInt(v.prevout!.value)), outs: tx.vout.map((v) => BigInt(v.value)) };
}

/** Trace one allow-list row from its reveal to its current outpoint. Pure chain logic over the explorer. */
export async function traceItem(row: AllowRow, txs: ExplorerTxReads, decode: EnvelopeDecoder): Promise<TraceResult> {
  const match = /^([0-9a-f]{64})i(0|[1-9][0-9]{0,5})$/.exec(row.inscription);
  if (!match) return { ok: false, reason: `${row.inscription} is not a P2MR Inscription id` };
  const reveal = await txs.tx(match[1]);
  if (!reveal) return { ok: false, reason: `the explorer does not know reveal ${match[1]}` };
  const v = values(reveal);
  if (!v) return { ok: false, reason: "the reveal has an input without a known value" };
  // Find envelope n, in input order, and where it starts.
  let n = 0;
  let found: { envelope: Envelope; input: number } | null = null;
  reveal.vin.forEach((input, i) => {
    const witness = input.witness ?? [];
    if (found || witness.length < 2) return;
    const leafScript = fromHex(witness[witness.length - 2]);
    for (const envelope of decode(leafScript)) {
      if (n === Number(match[2])) found = { envelope, input: i };
      n += 1;
    }
  });
  if (!found) return { ok: false, reason: `the reveal ${match[1]} has no envelope ${match[2]}` };
  const { envelope, input } = found as { envelope: Envelope; input: number };
  const content = envelope.fields.find((f) => f.tag === 1);
  const fact: InscriptionFact = {
    id: row.inscription,
    contentType: content ? new TextDecoder().decode(content.value) : "",
    fields: envelope.fields.map((f) => ({ tag: f.tag, value: hex(f.value) })),
    flags: [],
  };
  const pointer = envelope.fields.find((f) => f.tag === 2);
  const inputStart = v.ins.slice(0, input).reduce((a, b) => a + b, 0n);
  let x = pointer ? readPointer(pointer.value) ?? inputStart : inputStart;
  const outTotal = v.outs.reduce((a, b) => a + b, 0n);
  if (x >= outTotal) x = inputStart;
  let at = landing(v.outs, x);
  if (!at) return { ok: false, reason: `${row.inscription} was lost to the fee in its reveal` };
  let txid = reveal.txid;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const spend = await txs.outspend(txid, at.vout);
    if (!spend.spent) {
      const outpoint = `${txid}:${at.vout}`;
      if (outpoint !== row.outpoint) return { ok: false, reason: `${row.inscription} is at ${outpoint}, not ${row.outpoint}` };
      if (at.offset !== 0n) return { ok: false, reason: `${row.inscription} is at offset ${at.offset}, not 0` };
      return { ok: true, outpoint, fact };
    }
    if (!spend.txid || spend.vin === undefined) return { ok: false, reason: `the explorer did not say which transaction spends ${txid}:${at.vout}` };
    const next = await txs.tx(spend.txid);
    if (!next) return { ok: false, reason: `the explorer does not know ${spend.txid}` };
    const nv = values(next);
    if (!nv) return { ok: false, reason: `${spend.txid} has an input without a known value` };
    const position = nv.ins.slice(0, spend.vin).reduce((a, b) => a + b, 0n) + at.offset;
    const landed = landing(nv.outs, position);
    if (!landed) return { ok: false, reason: `${row.inscription} was lost to the fee in ${spend.txid}` };
    const others = overlapping(nv.ins, nv.outs, landed.vout).filter((i) => i !== spend.vin);
    if (others.length > 0) return { ok: false, reason: `in ${spend.txid}, output ${landed.vout} also takes bits of input ${others[0]}; it cannot be shown to hold only ${row.inscription}` };
    txid = next.txid;
    at = landed;
  }
  return { ok: false, reason: `${row.inscription} moved more than ${MAX_HOPS} times` };
}

/**
 * P14 without an indexer: the funding coin must be on the funding allow-list, or the change of an engine send (from
 * the operator's ledger copy) whose own funding input passes, recursively. Funding change overlaps only the funding
 * input (outputs 0..n-1 equal the item inputs exactly), so it carries nothing the allow-listed coin did not.
 */
export async function traceFunding(outpoint: string, fundingAllow: ReadonlySet<string>, engineChange: ReadonlyMap<string, { funding: string; items: number }>, txs: ExplorerTxReads): Promise<string | null> {
  let at = outpoint;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (fundingAllow.has(at)) return null;
    const send = engineChange.get(at);
    if (!send) return `funding coin ${at} is neither on the funding allow-list nor the change of a recorded send`;
    const [txid, vout] = at.split(":");
    const tx = await txs.tx(txid);
    if (!tx) return `the explorer does not know ${txid}`;
    const v = values(tx);
    if (!v || Number(vout) !== send.items || tx.vin.length !== send.items + 1) return `${txid} does not have the shape of the recorded send`;
    const fundingInput = `${tx.vin[send.items].txid}:${tx.vin[send.items].vout}`;
    if (fundingInput !== send.funding) return `${txid} spends another funding coin than the ledger records`;
    const others = overlapping(v.ins, v.outs, send.items).filter((i) => i !== send.items);
    if (others.length > 0) return `the change of ${txid} takes bits of an item input`;
    at = fundingInput;
  }
  return "the funding ancestry is too long";
}

export function tracedIndependentFacts(options: {
  network: TransferRequest["network"];
  chain: ChainReads;
  txs: ExplorerTxReads;
  decode: EnvelopeDecoder;
  /** The operator's allow-list snapshot (items and records). */
  allow: AllowRow[];
  fundingAllow: string[];
  /** From the operator's ledger copy: change outpoint -> the send's funding input and item count. */
  engineChange: Map<string, { funding: string; items: number }>;
}): IndependentFacts {
  return {
    source: "official explorer (traced)",
    facts: async (request, policy) => {
      const items: TransferFacts["items"] = {};
      const itemsIndexed: TransferFacts["itemsIndexed"] = {};
      const inscriptions: TransferFacts["inscriptions"] = {};
      const held: { inscription: string; outpoint: string }[] = [];
      for (const item of request.items) {
        items[item.outpoint] = await options.chain.output(item.outpoint);
        const row = options.allow.find((r) => r.inscription === item.inscription && r.outpoint === item.outpoint);
        if (!row) {
          itemsIndexed[item.outpoint] = { outpoint: item.outpoint, known: false, rows: [] };
          continue;
        }
        const traced = await traceItem(row, options.txs, options.decode);
        if (traced.ok) {
          itemsIndexed[item.outpoint] = { outpoint: item.outpoint, known: true, rows: [{ id: item.inscription, offset: "0", state: "located" }] };
          inscriptions[item.inscription] = traced.fact;
          held.push({ inscription: item.inscription, outpoint: item.outpoint });
        } else {
          itemsIndexed[item.outpoint] = { outpoint: item.outpoint, known: false, rows: [] };
          throw new Error(`Could not check item ${item.label ?? item.inscription}: ${traced.reason}.`);
        }
      }
      // P3 rests on the snapshot: only this send's items and the canaries are traced here.
      const canaryAt: Record<string, string | null> = {};
      for (const canary of policy.canaries) {
        const row = options.allow.find((r) => r.inscription === canary.inscription) ?? { inscription: canary.inscription, outpoint: canary.outpoint, contentType: "", value: 0n };
        const traced = await traceItem(row, options.txs, options.decode);
        canaryAt[canary.inscription] = traced.ok ? traced.outpoint : null;
      }
      const funding = await options.chain.output(request.funding);
      const fundingProblem = await traceFunding(request.funding, new Set(options.fundingAllow), options.engineChange, options.txs);
      if (fundingProblem !== null) throw new Error(`Could not check the funding coin: ${fundingProblem}.`);
      const tipHeight = await options.chain.tipHeight();
      const chain = await options.chain.chain();
      return {
        nodeChain: chain.chain,
        nodeSyncing: chain.syncing,
        indexerNetwork: options.network,
        standards: [PINS3],
        schemas: SCHEMA_PREFIXES,
        tipProblem: Number.isSafeInteger(tipHeight) ? null : "the explorer did not give a tip",
        oneTip: true,
        items,
        itemsIndexed,
        inscriptions,
        funding,
        fundingIndexed: { outpoint: request.funding, known: true, rows: [] },
        holderHeld: [...held, ...policy.expectedHeld.filter((e) => !held.some((h) => h.inscription === e.inscription))],
        canaryAt,
        fundingAddressTotal: 0,
        collection: policy.collection ?? null,
      };
    },
  };
}
