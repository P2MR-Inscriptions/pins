// SPDX-License-Identifier: Apache-2.0

/**
 * Build and read transfer PSBTs. Shape (PINS-3 section 3, first in, first out): inputs `0 .. n-1` are the items, input
 * `n` is the one funding coin. Output `i` pays recipient `i` exactly the value of input `i`, and output `n` is the
 * change to the funding address. Every item keeps offset 0 in its own output, and no funding bit reaches an item output.
 * Self-spends (`release`, `cpfp`) have one funding input and one output to the funding address.
 * Every input carries its witness UTXO and the leaf derived from its key. No sighash type is set (SIGHASH_DEFAULT).
 */
import {
  addressToScriptPubKey,
  bytesToHex,
  createP2mrPsbt,
  decodePsbt,
  parsePsbt,
  psbtUnsignedTransaction,
  serializePsbt,
  type Psbt,
} from "@qbit-oss/protocol";
import { coinOfKey } from "./keys.ts";
import { DUST_BITS, feeFor, transferWeight, weight } from "./shape.ts";
import { witnessStack } from "./signatures.ts";
import { outpointOf, parseOutpoint, sha256Hex, txidBytes, txidOf } from "./tx.ts";
import type { FeeCaps, IndexedOutput, Problem, TransferRequest } from "./types.ts";

export const SEQUENCE = 0xfffffffd;
const FINAL_SCRIPTWITNESS = 0x08;
const PSBT_LIMITS = { maxBytes: 2_000_000, maxObjects: 20_000 };

export type BuiltTransfer = {
  psbt: Uint8Array;
  unsignedTxid: string;
  fee: bigint;
  weight: number;
  psbtSha256: string;
  /** SHA-256 of the ordered input outpoints, one per line. */
  inputListHash: string;
};

export function isSelfSpend(request: TransferRequest): boolean {
  return request.kind === "release" || request.kind === "cpfp";
}

/** True when `holderKey` and `fundingKey` derive the same address on `request.network`. */
export function isSingleAccountRequest(request: TransferRequest): boolean {
  return coinOfKey(request.holderKey, request.network).address === coinOfKey(request.fundingKey, request.network).address;
}

/** The weight of the signed transaction of `request`. */
export function requestWeight(request: TransferRequest): number {
  return isSelfSpend(request) ? weight(1, 1) : transferWeight(request.items.length);
}

export function inputListHash(outpoints: readonly string[]): string {
  return sha256Hex(new TextEncoder().encode(outpoints.join("\n")));
}

/** Values of the inputs, from facts the caller has checked (P6, P13). */
export type InputValues = { items: bigint[]; funding: bigint };

export function buildTransferPsbt(request: TransferRequest, values: InputValues): BuiltTransfer {
  const holder = coinOfKey(request.holderKey, request.network);
  const funding = coinOfKey(request.fundingKey, request.network);
  const fee = feeFor(requestWeight(request), request.feeRateMilli);
  const input = (outpoint: string, value: bigint, coin: typeof holder) => {
    const { txid, vout } = parseOutpoint(outpoint);
    return {
      prevout: { txid: txidBytes(txid), vout },
      sequence: SEQUENCE,
      witnessUtxo: { value, scriptPubKey: coin.script },
      leafScript: coin.leafScript,
      controlBlock: coin.controlBlock,
      merkleRoot: coin.leafHash,
    };
  };
  const items = isSelfSpend(request) ? [] : request.items;
  if (!isSelfSpend(request) && items.length !== values.items.length) throw new Error("one value per item is needed");
  if (items.some((item) => item.outpoint === request.funding)) throw new Error("funding outpoint must be distinct from every item outpoint");
  const change = values.funding - fee;
  if (change < DUST_BITS) throw new Error(`the change would be ${change} bits, below ${DUST_BITS}`);
  const psbt = createP2mrPsbt({
    version: 2,
    locktime: 0,
    inputs: [...items.map((item, i) => input(item.outpoint, values.items[i], holder)), input(request.funding, values.funding, funding)],
    outputs: [
      ...items.map((item, i) => ({ value: values.items[i], scriptPubKey: addressToScriptPubKey(item.recipient, request.network) })),
      { value: change, scriptPubKey: funding.script },
    ],
  });
  const bytes = serializePsbt(psbt);
  const tx = psbtUnsignedTransaction(psbt);
  return {
    psbt: bytes,
    unsignedTxid: txidOf(tx),
    fee,
    weight: requestWeight(request),
    psbtSha256: sha256Hex(bytes),
    inputListHash: inputListHash(tx.inputs.map((_, i) => outpointOf(tx, i))),
  };
}

export function readPsbt(bytes: Uint8Array): Psbt {
  return parsePsbt(bytes, PSBT_LIMITS);
}

export type VerifyExpect = {
  request: TransferRequest;
  values: InputValues;
  caps: FeeCaps;
  changeFloor: bigint;
  /**
   * Indexer rows per input outpoint, for the first-in-first-out map (P18). `"not-checked-here"` is an explicit opt-out
   * for a second, partial check (the browser panel); anything else missing fails closed.
   */
  indexed: Record<string, IndexedOutput> | "not-checked-here";
};

/** P17 and P18: shape, leaves, fee and change recomputed from the PSBT, and the first-in-first-out map. */
export function verifyTransferPsbt(value: Psbt | Uint8Array, expect: VerifyExpect): Problem[] {
  const problems: Problem[] = [];
  const add = (code: string, message: string, index?: number) => problems.push(index === undefined ? { code, message } : { code, message, index });
  let psbt: Psbt;
  let tx: ReturnType<typeof psbtUnsignedTransaction>;
  let summary: ReturnType<typeof decodePsbt>;
  try {
    psbt = value instanceof Uint8Array ? readPsbt(value) : value;
    tx = psbtUnsignedTransaction(psbt);
    summary = decodePsbt(psbt);
  } catch (error) {
    return [{ code: "psbt-unreadable", message: `The PSBT does not match the request: it cannot be read (${(error as Error).message}).` }];
  }
  const { request, values } = expect;
  const holder = coinOfKey(request.holderKey, request.network);
  const funding = coinOfKey(request.fundingKey, request.network);
  const items = isSelfSpend(request) ? [] : request.items;
  const n = items.length;
  const mismatch = (detail: string, index?: number) => add("psbt-mismatch", `The PSBT does not match the request: ${detail}.`, index);
  if (tx.inputs.length !== n + 1) mismatch(`it has ${tx.inputs.length} inputs, not ${n + 1}`);
  if (tx.outputs.length !== n + 1) mismatch(`it has ${tx.outputs.length} outputs, not ${n + 1}`);
  if (problems.length > 0) return problems;
  if (tx.version !== 2 || tx.locktime !== 0) mismatch("it is not version 2 with locktime 0");
  const expectedInputs = [...items.map((item) => item.outpoint), request.funding];
  const values2 = [...values.items, values.funding];
  const seenOutpoints = new Set<string>();
  tx.inputs.forEach((input, i) => {
    const op = outpointOf(tx, i);
    if (seenOutpoints.has(op)) mismatch(`input ${i} repeats outpoint ${op}`, i);
    seenOutpoints.add(op);
    if (op !== expectedInputs[i]) mismatch(`input ${i} spends ${op}, not ${expectedInputs[i]}`, i);
    if (input.sequence !== SEQUENCE) mismatch(`input ${i} has sequence ${input.sequence}`, i);
    const fields = summary.inputs[i];
    const coin = i < n ? holder : funding;
    const utxo = fields.witnessUtxo;
    if (!utxo) mismatch(`input ${i} has no witness UTXO`, i);
    else {
      if (utxo.value !== values2[i]) mismatch(`input ${i} says ${utxo.value} bits, the chain says ${values2[i]}`, i);
      if (bytesToHex(utxo.scriptPubKey) !== coin.scriptHex) mismatch(`input ${i} is not held by the ${i < n ? "holder" : "funding"} address`, i);
    }
    if (fields.sighashType !== undefined) mismatch(`input ${i} names a sighash type`, i);
    let leafOk = false;
    if (fields.finalized) {
      const entry = psbt.inputs[i].find((kv) => kv.key.length === 1 && kv.key[0] === FINAL_SCRIPTWITNESS);
      if (entry) {
        try {
          const stack = witnessStack(entry.value);
          leafOk = stack.length === 3 && bytesToHex(stack[1]) === bytesToHex(coin.leafScript) && bytesToHex(stack[2]) === bytesToHex(coin.controlBlock);
        } catch {
          leafOk = false;
        }
      }
    } else {
      const leaves = fields.leafScripts;
      leafOk = leaves.length === 1 && bytesToHex(leaves[0].script) === bytesToHex(coin.leafScript) && leaves[0].script.length === 34 && leaves[0].controlBlock.length === 1 && !leaves[0].hasDataBranches;
    }
    if (!leafOk) add("leaf", `Input ${i} has an unexpected leaf.`, i);
  });
  items.forEach((item, i) => {
    const out = tx.outputs[i];
    let script: Uint8Array | null;
    try {
      script = addressToScriptPubKey(item.recipient, request.network);
    } catch {
      script = null;
    }
    if (!script || bytesToHex(out.scriptPubKey) !== bytesToHex(script)) mismatch(`output ${i} does not pay ${item.recipient}`, i);
    if (out.value !== values.items[i]) mismatch(`output ${i} holds ${out.value} bits, input ${i} holds ${values.items[i]}`, i);
  });
  const change = tx.outputs[n];
  if (bytesToHex(change.scriptPubKey) !== funding.scriptHex) add("change-script", "The change does not go to the funding address.");
  const totalIn = values2.reduce((a, b) => a + b, 0n);
  const totalOut = tx.outputs.reduce((a, o) => a + o.value, 0n);
  const fee = totalIn - totalOut;
  const planned = feeFor(requestWeight(request), request.feeRateMilli);
  if (fee !== planned) add("fee-mismatch", `The PSBT fee ${fee} is not the planned fee ${planned}.`);
  if (expect.caps.maxFee !== "disabled" && fee > expect.caps.maxFee) add("fee-cap", `Fee ${fee} is above the cap ${expect.caps.maxFee}.`);
  const floor = expect.changeFloor < DUST_BITS ? DUST_BITS : expect.changeFloor;
  if (change.value < floor) add("change-dust", `The change of ${change.value} bits is below ${floor}.`);
  if (expect.indexed !== "not-checked-here") problems.push(...fifoProblems(tx.inputs.map((_, i) => outpointOf(tx, i)), values2, tx.outputs.map((o) => o.value), items.map((item) => item.inscription), expect.indexed));
  return problems;
}

/**
 * P18: where every P2MR Inscription of every input lands (PINS-3 section 3). Each listed item must land at offset 0 of
 * its own output, and no other P2MR Inscription may be in any input.
 */
export function fifoProblems(inputs: string[], inValues: bigint[], outValues: bigint[], expectedIds: string[], indexed: Record<string, IndexedOutput>): Problem[] {
  const problems: Problem[] = [];
  const outStarts: bigint[] = [];
  let acc = 0n;
  for (const value of outValues) {
    outStarts.push(acc);
    acc += value;
  }
  let start = 0n;
  inputs.forEach((outpoint, i) => {
    const known = indexed[outpoint];
    if (!known || !known.known) {
      problems.push({ code: "fifo-no-data", message: `No index data for input ${outpoint}: where its P2MR Inscriptions land cannot be checked. Refusing.`, index: i });
      start += inValues[i];
      return;
    }
    const rows = known.rows;
    for (const row of rows) {
      const position = start + BigInt(row.offset);
      const k = outStarts.findIndex((s, j) => position >= s && position < s + outValues[j]);
      if (expectedIds[i] !== row.id) {
        problems.push({ code: "fifo-other", message: `Another P2MR Inscription ${row.id} would move.`, index: i });
      } else if (k !== i || position !== outStarts[i]) {
        problems.push({ code: "fifo-offset", message: `P2MR Inscription ${row.id} would land in output ${k} at offset ${k < 0 ? "fee" : position - outStarts[k]}.`, index: i });
      }
    }
    start += inValues[i];
  });
  return problems;
}
