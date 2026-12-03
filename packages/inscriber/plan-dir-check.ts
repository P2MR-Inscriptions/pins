// SPDX-License-Identifier: Apache-2.0

/**
 * The offline checks of a plan folder: weights, the read-back of every item and the replay through the reference indexer.
 */

import { parseTransaction, toChainBlock } from "../indexer/chain.ts";
import { collectionView } from "../indexer/collection.ts";
import { decodeCbor } from "../indexer/cbor.ts";
import { Indexer } from "../indexer/pins.ts";
import { leafHashV2 } from "../protocol/merkle.mjs";
import { groupLeaf } from "./plan.ts";
import { PINS_MARKER } from "./marker.ts";
import { STANDARD_WEIGHT } from "./weight.ts";
import { parseEnvelopes } from "./script.ts";
import { COLLECTION_SCHEMA_V2, groupV2, typeSummary, type CollectionV2 } from "./collection-v2.ts";
import type { Check } from "./preflight.ts";
import { readSigned } from "./plan-dir-files.ts";
import { bytes, hex, sha256, type DirReveal, type PlanDir } from "./plan-dir-format.ts";
import { signedProblem } from "./plan-dir-sign.ts";

/** Every transaction of a plan in the order broadcast sends it: each fan-out, then the reveals it pays. */
export function* broadcastOrder(plan: Pick<PlanDir, "fanouts">): Generator<{ kind: "fanout" | "reveal"; index: number }> {
  for (let k = 0; k < plan.fanouts.length; k++) {
    yield { kind: "fanout", index: k };
    for (let index = plan.fanouts[k].firstReveal; index < plan.fanouts[k].firstReveal + plan.fanouts[k].revealCount; index++) yield { kind: "reveal", index };
  }
}

/**
 * The fan-outs and the reveals within the standard weight, and the fan-outs chained in order, each reveal on
 * its own output. The descendant limit does not apply: broadcast sends a reveal only once its fan-out is
 * confirmed, and a fan-out only once the fan-out it spends is.
 */
export function weightChecksDir(plan: PlanDir, signedSize: (k: number) => number): Check[] {
  const heavy = plan.reveals.filter((reveal) => reveal.weight > STANDARD_WEIGHT);
  const problems: string[] = [];
  let next = 0;
  plan.fanouts.forEach((fanout, k) => {
    const size = signedSize(k);
    if (size > STANDARD_WEIGHT) problems.push(`fan-out ${k} ${size}`);
    if (fanout.firstReveal !== next) problems.push(`fan-out ${k} pays from reveal ${fanout.firstReveal}, not ${next}`);
    if (k > 0 && (fanout.spentTxid !== plan.fanouts[k - 1].txid || fanout.spentVout !== plan.fanouts[k - 1].revealCount)) problems.push(`fan-out ${k} does not spend the last output of fan-out ${k - 1}`);
    next = fanout.firstReveal + fanout.revealCount;
    for (let index = fanout.firstReveal; index < next; index++) {
      const reveal = plan.reveals[index];
      if (!reveal || reveal.fanout !== k || reveal.vout !== index - fanout.firstReveal) problems.push(`reveal ${index} is not output ${index - fanout.firstReveal} of fan-out ${k}`);
    }
  });
  if (next !== plan.reveals.length) problems.push(`the fan-outs pay ${next} reveals, not ${plan.reveals.length}`);
  return [
    { name: "reveal weight", pass: heavy.length === 0, detail: heavy.length === 0 ? `${plan.reveals.length} reveals at or under ${STANDARD_WEIGHT} bytes` : heavy.slice(0, 5).map((reveal) => `${reveal.name} ${reveal.weight}`).join(", ") },
    { name: "fan-outs", pass: problems.length === 0, detail: problems.length === 0 ? `${plan.fanouts.length} fan-out${plan.fanouts.length === 1 ? "" : "s"}, each at or under ${STANDARD_WEIGHT} bytes, chained in order, one output per reveal` : problems.slice(0, 5).join(", ") },
  ];
}

/** Reads every item envelope as an indexer reads it (PINS-5 §9.1), one reveal leaf at a time. */
export function readBackV2(collection: CollectionV2): { reveal: (name: string, leaf: Uint8Array) => void; check: () => Check } {
  const problems: string[] = [];
  let items = 0;
  const { first, supply, namePrefix } = collection.profile;
  return {
    reveal(name, leaf) {
      for (const envelope of parseEnvelopes(leaf)) {
        const types = envelope.fields.filter((field) => field.tag === 1);
        const meta = envelope.fields.filter((field) => field.tag === 5);
        let itemName: unknown;
        try {
          itemName = meta.length === 1 ? (decodeCbor(meta[0].value) as { meta?: { name?: unknown } } | null)?.meta?.name : undefined;
        } catch (error) {
          problems.push(`${name}: an item has metadata that is not valid CBOR (${error instanceof Error ? error.message : "unreadable"})`);
          continue;
        }
        const number = typeof itemName === "string" && itemName.startsWith(namePrefix) ? Number(itemName.slice(namePrefix.length)) : NaN;
        if (types.length !== 1 || types[0].value.length === 0) problems.push(`${name}: an item has field 1 ${types.length} times`);
        else if (envelope.fields.some((field) => field.tag === 9 || field.tag === 11)) problems.push(`${name}: an item carries content_encoding or delegate`);
        else if (!Number.isSafeInteger(number) || number < first || number >= first + supply) problems.push(`${name}: an item is named ${String(itemName)}`);
        else if (Buffer.compare(leafHashV2(number, types[0].value, envelope.body, meta[0].value), Buffer.from(collection.leaves[number - first])) !== 0) problems.push(`item ${number}: what is written is not its leaf`);
        else items += 1;
      }
    },
    check() {
      if (items !== supply && problems.length === 0) problems.push(`${items} items read back, not ${supply}`);
      return {
        name: "collection content",
        pass: problems.length === 0,
        detail: problems.length === 0 ? `${items} items rebuilt from the folder and read back (${typeSummary(collection.items)})` : problems.slice(0, 5).join("; "),
      };
    },
  };
}

export type ReplayTx = { kind: "fanout" | "reveal"; index: number; txid: string; raw: Uint8Array; leaf: Uint8Array; control: Uint8Array };

/**
 * The plan run, offline, through the reference indexer: one block of a private chain per transaction, in
 * broadcast order, then the collection view of the genesis with the `pins-collection/2` schema. Every piece
 * must be authentic, with the content type of its file. The bodies of the items are dropped after each block
 * (the view checks an item by the digest of its body); the genesis bodies stay, since the view reads the
 * leaf list. An unsigned transaction gets a placeholder signature: the indexer reads the leaf, not the signature.
 */
export async function indexerReplayV2(plan: PlanDir, collection: CollectionV2, txs: Iterable<ReplayTx>): Promise<Check> {
  try {
    const genesisTxid = plan.reveals[0].txid;
    const genesisId = `${genesisTxid}i0`;
    const indexer = new Indexer(plan.network, { schema: COLLECTION_SCHEMA_V2, genesisId });
    // The values of the outputs this plan spends: the funding output, then the fan-out outputs as they are made.
    const values = new Map<string, bigint>([[`${plan.funding.txid}:${plan.funding.vout}`, BigInt(plan.funding.value)]]);
    let height = 1200;
    for (const tx of txs) {
      const parsed = parseTransaction(tx.raw);
      const signedWitness = parsed.inputs[0]?.witness.length === 3;
      const rpcTx = {
        txid: tx.txid,
        hex: hex(tx.raw),
        vin: parsed.inputs.map((input) => ({ txid: input.prevTxid, vout: input.prevVout, txinwitness: signedWitness ? undefined : ["00".repeat(64), hex(tx.leaf), hex(tx.control)] })),
        vout: parsed.outputs.map((output) => ({ scriptPubKey: { hex: hex(output.script) } })),
      };
      const block = toChainBlock({ hash: height.toString(16).padStart(64, "0"), height, tx: [rpcTx] } as never, (txid, vout) => values.get(`${txid}:${vout}`), plan.network, () => true);
      block.txs.unshift({ txid: (height + 1).toString(16).padStart(64, "e"), inputs: [{ coinbase: true, value: 0n }], outputs: [{ value: block.subsidy, script: Uint8Array.from([0x52, 0x20, ...new Uint8Array(32).fill(7)]) }] });
      // The indexer keeps the output scripts (an owner's location) and the metadata of what it reads. Both are
      // views into the transaction bytes, so copies are given and kept, and the bytes of each reveal can be freed.
      for (const chainTx of block.txs) for (const output of chainTx.outputs) output.script = Uint8Array.from(output.script);
      indexer.applyBlock(block);
      if (tx.kind === "fanout") parsed.outputs.forEach((output, vout) => values.set(`${tx.txid}:${vout}`, output.value));
      else if (tx.txid !== genesisTxid) {
        for (let n = 0; n < parsed.outputs.length; n++) {
          const id = `${tx.txid}i${n}`;
          indexer.releaseBody(id);
          const item = indexer.get(id);
          if (item?.metadata) item.metadata = Uint8Array.from(item.metadata);
        }
      }
      height += 1;
    }
    const view = await collectionView(indexer, { tipHeight: height, blockHash: () => null });
    const pieces = view.pieces ?? [];
    const authentic = pieces.filter((piece) => piece.authentic);
    const typesMatch = authentic.every((piece) => piece.contentType === collection.items[piece.number - collection.profile.first]?.contentType);
    const pass = view.status === "present" && view.genesisId === genesisId && view.schema === COLLECTION_SCHEMA_V2 && view.root === collection.root
      && view.leafListId === `${genesisTxid}i1` && authentic.length === collection.profile.supply && typesMatch;
    return {
      name: "reference indexer",
      pass,
      detail: pass ? `${authentic.length} of ${collection.profile.supply} items authentic under genesis ${genesisId}` : `status ${view.status}, ${authentic.length} of ${collection.profile.supply} authentic${typesMatch ? "" : ", content types differ"}`,
    };
  } catch (error) {
    return { name: "reference indexer", pass: false, detail: error instanceof Error ? error.message : "the offline indexer run failed" };
  }
}

/** The transactions of an unsigned plan for the replay, each reveal leaf rebuilt from the folder now. */
export function* unsignedReplay(plan: PlanDir, collection: CollectionV2): Generator<ReplayTx> {
  const issuer = bytes(plan.issuerPublic);
  for (const { kind, index } of broadcastOrder(plan)) {
    if (kind === "fanout") {
      const fanout = plan.fanouts[index];
      yield { kind, index, txid: fanout.txid, raw: bytes(fanout.raw), leaf: bytes(fanout.leaf), control: bytes(fanout.control) };
    } else {
      const reveal = plan.reveals[index];
      const leaf = groupLeaf(issuer, groupV2(collection, plan.issuerPublic, index), PINS_MARKER);
      if (sha256(leaf) !== reveal.leafSha256) throw new Error(`${reveal.name}: the folder changed while the plan was checked`);
      yield { kind, index, txid: reveal.txid, raw: bytes(reveal.raw), leaf, control: bytes(reveal.control) };
    }
  }
}

/**
 * The signed transactions of a signed plan folder, in broadcast order, each read now and checked: its file
 * digest is the manifest's, it is the planned transaction, its leaf and control block are the planned ones,
 * and its signature verifies. `problems` collects what is wrong; a transaction with a problem is not yielded.
 */
export function* signedReplay(dir: string, plan: PlanDir, problems: string[]): Generator<ReplayTx> {
  const issuer = bytes(plan.issuerPublic);
  for (const { kind, index } of broadcastOrder(plan)) {
    const entry = kind === "fanout" ? plan.fanouts[index] : plan.reveals[index];
    let raw: Uint8Array;
    try {
      raw = readSigned(dir, kind, index, entry.signedSha256);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : `${kind} ${index} unreadable`);
      continue;
    }
    const fanout = kind === "fanout" ? plan.fanouts[index] : undefined;
    const reveal = kind === "reveal" ? plan.reveals[index] : undefined;
    const leafWant = fanout ? bytes(fanout.leaf) : { sha256: (reveal as DirReveal).leafSha256, length: (reveal as DirReveal).leafLength };
    const spentValue = BigInt(fanout ? fanout.spentValue : (reveal as DirReveal).commitValue);
    const problem = signedProblem(raw, entry.raw, leafWant, entry.control, spentValue, fanout ? fanout.spentScript : (reveal as DirReveal).spentScript, issuer);
    if (problem !== null) {
      problems.push(`${kind} ${index}: ${problem}`);
      continue;
    }
    const witness = parseTransaction(raw).inputs[0].witness;
    yield { kind, index, txid: entry.txid, raw, leaf: witness[1], control: witness[2] };
  }
}

// ---------------------------------------------------------------- broadcast
