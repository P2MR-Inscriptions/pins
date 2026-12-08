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
 * P2MR Inscription" when the output's bit range overlaps only the input that carries the item, and no input of the hop
 * reveals an envelope (read with the indexer's own leaf-script and pointer rules). Any other case fails closed.
 * Every transaction is read from raw bytes that hash to its txid, and every "spent by" answer is checked against the
 * spending transaction's own input.
 */
import { coinOfKey } from "./keys.ts";
import type { ExplorerTxReads } from "./explorer.ts";
import { initialOffset, isP2mrScript, leafScript } from "./indexer-rules.ts";
import type { RawTx } from "./rawtx.ts";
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
const MAX_HOPS = 200;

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

type Spent = { value: bigint; p2mr: boolean };

/** The value and P2MR-ness of every input, from the raw parent transactions. */
async function prevouts(tx: RawTx, txs: ExplorerTxReads): Promise<Spent[] | string> {
  const out: Spent[] = [];
  for (const input of tx.inputs) {
    const parent = await txs.raw(input.txid);
    const o = parent?.outputs[input.vout];
    if (!o) return `the explorer does not know ${input.txid}:${input.vout}`;
    out.push({ value: o.value, p2mr: isP2mrScript(o.script) });
  }
  return out;
}

/** The envelopes revealed by `tx`, in the indexer's order, with the input that reveals each. */
function envelopesOf(tx: RawTx, spent: Spent[], decode: EnvelopeDecoder): { envelope: Envelope; input: number }[] {
  const found: { envelope: Envelope; input: number }[] = [];
  tx.inputs.forEach((input, i) => {
    if (!spent[i].p2mr) return;
    const script = leafScript(input.witness);
    if (!script) return;
    for (const envelope of decode(script)) found.push({ envelope, input: i });
  });
  return found;
}

/** Follows a spend, checking the explorer's answer against the spending transaction's own input. */
async function spender(txid: string, vout: number, txs: ExplorerTxReads): Promise<{ spent: false } | { spent: true; tx: RawTx; vin: number } | string> {
  const spend = await txs.outspend(txid, vout);
  if (!spend.spent) return { spent: false };
  if (!spend.txid || !Number.isSafeInteger(spend.vin)) return `the explorer did not say which transaction spends ${txid}:${vout}`;
  const next = await txs.raw(spend.txid);
  if (!next) return `the explorer does not know ${spend.txid}`;
  const input = next.inputs[spend.vin as number];
  if (!input || input.txid !== txid || input.vout !== vout) return `the explorer says ${spend.txid} spends ${txid}:${vout}, but its input ${spend.vin} does not`;
  return { spent: true, tx: next, vin: spend.vin as number };
}

/** Trace one allow-list row from its reveal to its current outpoint. Pure chain logic over the explorer. */
export async function traceItem(row: AllowRow, txs: ExplorerTxReads, decode: EnvelopeDecoder): Promise<TraceResult> {
  const match = /^([0-9a-f]{64})i(0|[1-9][0-9]{0,5})$/.exec(row.inscription);
  if (!match) return { ok: false, reason: `${row.inscription} is not a P2MR Inscription id` };
  const reveal = await txs.raw(match[1]);
  if (!reveal) return { ok: false, reason: `the explorer does not know reveal ${match[1]}` };
  const spent = await prevouts(reveal, txs);
  if (typeof spent === "string") return { ok: false, reason: spent };
  const envelopes = envelopesOf(reveal, spent, decode);
  const index = Number(match[2]);
  const found = envelopes[index];
  if (!found) return { ok: false, reason: `the reveal ${match[1]} has no envelope ${match[2]}` };
  const content = found.envelope.fields.find((f) => f.tag === 1);
  const fact: InscriptionFact = {
    id: row.inscription,
    contentType: content ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(content.value) : "",
    fields: found.envelope.fields.map((f) => ({ tag: f.tag, value: hex(f.value) })),
    flags: [],
  };
  const ins = spent.map((s) => s.value);
  const outs = reveal.outputs.map((o) => o.value);
  const outTotal = outs.reduce((a, b) => a + b, 0n);
  const startOf = (e: { envelope: Envelope; input: number }) => initialOffset(e.envelope.fields.find((f) => f.tag === 2)?.value, ins.slice(0, e.input).reduce((a, b) => a + b, 0n), outTotal);
  let at = landing(outs, startOf(found));
  if (!at) return { ok: false, reason: `${row.inscription} was lost to the fee in its reveal` };
  const home = at.vout;
  if (envelopes.some((e, i) => i !== index && landing(outs, startOf(e))?.vout === home)) return { ok: false, reason: `another envelope of ${match[1]} lands in the same output as ${row.inscription}` };
  let txid = reveal.txid;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const s = await spender(txid, at.vout, txs);
    if (typeof s === "string") return { ok: false, reason: s };
    if (!s.spent) {
      const outpoint = `${txid}:${at.vout}`;
      if (outpoint !== row.outpoint) return { ok: false, reason: `${row.inscription} is at ${outpoint}, not ${row.outpoint}` };
      if (at.offset !== 0n) return { ok: false, reason: `${row.inscription} is at offset ${at.offset}, not 0` };
      return { ok: true, outpoint, fact };
    }
    const next = s.tx;
    const nSpent = await prevouts(next, txs);
    if (typeof nSpent === "string") return { ok: false, reason: nSpent };
    if (envelopesOf(next, nSpent, decode).length > 0) return { ok: false, reason: `${next.txid} reveals a P2MR Inscription; it cannot be shown to leave ${row.inscription} alone` };
    const nIns = nSpent.map((x) => x.value);
    const nOuts = next.outputs.map((o) => o.value);
    const landed = landing(nOuts, nIns.slice(0, s.vin).reduce((a, b) => a + b, 0n) + at.offset);
    if (!landed) return { ok: false, reason: `${row.inscription} was lost to the fee in ${next.txid}` };
    const others = overlapping(nIns, nOuts, landed.vout).filter((i) => i !== s.vin);
    if (others.length > 0) return { ok: false, reason: `in ${next.txid}, output ${landed.vout} also takes bits of input ${others[0]}; it cannot be shown to hold only ${row.inscription}` };
    txid = next.txid;
    at = landed;
  }
  return { ok: false, reason: `${row.inscription} moved more than ${MAX_HOPS} times` };
}

/**
 * P14 without an indexer: the funding coin must be on the funding allow-list, or the change of an engine send (from
 * the operator's ledger copy) whose own funding input passes, recursively. Funding change overlaps only the funding
 * input (outputs 0..n-1 equal the item inputs exactly), so it carries nothing the allow-listed coin did not. No
 * transaction of the ancestry, nor the one that created the allow-listed root, may reveal an envelope. The root itself
 * is the operator's accepted starting point (it is on the operator's funding allow-list).
 */
export async function traceFunding(outpoint: string, fundingAllow: ReadonlySet<string>, engineChange: ReadonlyMap<string, { funding: string; items: number }>, txs: ExplorerTxReads, decode: EnvelopeDecoder): Promise<string | null> {
  let at = outpoint;
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const [txid, voutText] = at.split(":");
    const tx = await txs.raw(txid);
    if (!tx) return `the explorer does not know ${txid}`;
    const spent = await prevouts(tx, txs);
    if (typeof spent === "string") return spent;
    if (envelopesOf(tx, spent, decode).length > 0) return `${txid} in the funding ancestry reveals a P2MR Inscription`;
    if (fundingAllow.has(at)) return null;
    const send = engineChange.get(at);
    if (!send) return `funding coin ${at} is neither on the funding allow-list nor the change of a recorded send`;
    if (Number(voutText) !== send.items || tx.inputs.length !== send.items + 1 || tx.outputs.length !== send.items + 1) return `${txid} does not have the shape of the recorded send`;
    const fundingInput = `${tx.inputs[send.items].txid}:${tx.inputs[send.items].vout}`;
    if (fundingInput !== send.funding) return `${txid} spends another funding coin than the ledger records`;
    const others = overlapping(spent.map((s) => s.value), tx.outputs.map((o) => o.value), send.items).filter((i) => i !== send.items);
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
      for (const item of request.items) {
        items[item.outpoint] = await options.chain.output(item.outpoint);
        const row = options.allow.find((r) => r.inscription === item.inscription && r.outpoint === item.outpoint);
        if (!row) {
          itemsIndexed[item.outpoint] = { outpoint: item.outpoint, known: false, rows: [] };
          continue;
        }
        const traced = await traceItem(row, options.txs, options.decode);
        if (!traced.ok) throw new Error(`Could not check item ${item.label ?? `P2MR Inscription ${item.inscription}`}: ${traced.reason}.`);
        itemsIndexed[item.outpoint] = { outpoint: item.outpoint, known: true, rows: [{ id: item.inscription, offset: "0", state: "located" }] };
        inscriptions[item.inscription] = traced.fact;
      }
      // P3: the canaries are traced; the whole holder list is not observed here.
      const canaryAt: Record<string, string | null> = {};
      for (const canary of policy.canaries) {
        const row = options.allow.find((r) => r.inscription === canary.inscription) ?? { inscription: canary.inscription, outpoint: canary.outpoint, contentType: "", value: 0n };
        const traced = await traceItem(row, options.txs, options.decode);
        canaryAt[canary.inscription] = traced.ok ? traced.outpoint : null;
      }
      const funding = await options.chain.output(request.funding);
      const fundingProblem = await traceFunding(request.funding, new Set(options.fundingAllow), options.engineChange, options.txs, options.decode);
      if (fundingProblem !== null) throw new Error(`Could not check the funding coin: ${fundingProblem}.`);
      const tipHeight = await options.chain.tipHeight();
      const chain = await options.chain.chain();
      return {
        nodeChain: chain.chain,
        nodeSyncing: chain.syncing,
        indexerNetwork: options.network,
        // Not observed without an indexer: left failing, and named in notObserved.
        standards: [],
        schemas: SCHEMA_PREFIXES,
        tipProblem: Number.isSafeInteger(tipHeight) ? null : "the explorer did not give a tip",
        oneTip: false,
        items,
        itemsIndexed,
        inscriptions,
        funding,
        // Observed by the funding trace above (no envelope anywhere in its ancestry).
        fundingIndexed: { outpoint: request.funding, known: true, rows: [] },
        holderHeld: null,
        canaryAt,
        fundingAddressTotal: null,
        collection: policy.collection ?? null,
        notObserved: ["indexer-standards", "indexer-one-tip", "holder-list", "funding-address-total"],
      };
    },
  };
}
