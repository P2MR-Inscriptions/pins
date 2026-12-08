// SPDX-License-Identifier: Apache-2.0

/**
 * The steps every place shares: plan (preflight, build, P17 and P18 on the built PSBT), check the holder pass (P19),
 * finish (P20), and the verify printout. Pure: facts and the ledger view come in, nothing is fetched or written.
 */
import { decodePsbt, extractP2mrTransaction, finalizeP2mrPsbt, psbtUnsignedTransaction, serializePsbt, bytesToHex, type Psbt } from "@qbit-oss/protocol";
import { coinOfKey } from "./keys.ts";
import { sendIdOf } from "./ledger.ts";
import { blocking, preflight } from "./preflight.ts";
import { buildTransferPsbt, isSelfSpend, readPsbt, verifyTransferPsbt, type BuiltTransfer, type InputValues } from "./psbt.ts";
import { feeFor } from "./shape.ts";
import { signatureProblems, type SignerPlan, type Verify } from "./signatures.ts";
import { groupCode, sha256Hex, txidOf, unsignedTxBytes, verifyCode } from "./tx.ts";
import type { LedgerView, Policy, Problem, TransferFacts, TransferRequest } from "./types.ts";

export type PlanResult = { ok: false; problems: Problem[] } | { ok: true; problems: Problem[]; built: BuiltTransfer; values: InputValues; sendId: string; change: string };

export function inputValues(request: TransferRequest, facts: TransferFacts): InputValues | null {
  const items = isSelfSpend(request) ? [] : request.items.map((item) => facts.items[item.outpoint]?.value);
  const funding = facts.funding?.value;
  if (funding === undefined || items.some((v) => v === undefined)) return null;
  return { items: items as bigint[], funding };
}

export function planTransfer(request: TransferRequest, facts: TransferFacts, policy: Policy, ledger: LedgerView | null): PlanResult {
  const problems = preflight(request, facts, policy, { ledger });
  if (blocking(problems).length > 0) return { ok: false, problems };
  const values = inputValues(request, facts);
  if (!values) return { ok: false, problems: [...problems, { code: "facts", message: "Could not check the input values: a value is missing." }] };
  const built = buildTransferPsbt(request, values);
  const shape = verifyTransferPsbt(built.psbt, { request, values, caps: policy.caps, changeFloor: policy.changeFloor, indexed: { ...facts.itemsIndexed, [request.funding]: facts.fundingIndexed } });
  if (shape.length > 0) return { ok: false, problems: [...problems, ...shape] };
  const n = isSelfSpend(request) ? 0 : request.items.length;
  return { ok: true, problems, built, values, sendId: sendIdOf(request.requestId, built.unsignedTxid), change: `${built.unsignedTxid}:${n}` };
}

export function signerPlan(request: TransferRequest): SignerPlan {
  const holder = { coin: coinOfKey(request.holderKey, request.network), name: "holder" };
  const funding = { coin: coinOfKey(request.fundingKey, request.network), name: "funding" };
  const n = isSelfSpend(request) ? 0 : request.items.length;
  return [...Array.from({ length: n }, () => holder), funding];
}

/** P19, after the holder pass: same transaction, signatures on exactly the item inputs, each valid. */
export function checkHolderPass(bytes: Uint8Array, request: TransferRequest, unsignedTxid: string, verify: Verify): Problem[] {
  let psbt: Psbt;
  try {
    psbt = readPsbt(bytes);
  } catch (error) {
    return [{ code: "P19", message: `The wallet returned an unreadable PSBT (${(error as Error).message}).` }];
  }
  if (txidOf(psbtUnsignedTransaction(psbt)) !== unsignedTxid) return [{ code: "P19", message: "The wallet changed the transaction." }];
  const n = isSelfSpend(request) ? 0 : request.items.length;
  const problems = signatureProblems(psbt, signerPlan(request), verify, (i) => i < n);
  const summary = decodePsbt(psbt);
  if (summary.inputs[n].scriptSigs.length > 0 || summary.inputs[n].finalized) problems.push({ code: "P19", message: `Input ${n}: the funding input was signed in the holder pass.` });
  return problems;
}

export type Finished = { ok: false; problems: Problem[] } | { ok: true; rawtx: Uint8Array; rawtxHex: string; txid: string; rawtxSha256: string; codeB: string; psbt: Uint8Array };

/** P20: every signature present and valid, finalized, and the signed size at the minimum rate within the fee. */
export function finishTransfer(bytes: Uint8Array, request: TransferRequest, unsignedTxid: string, fee: bigint, minFeeRateMilli: bigint, verify: Verify): Finished {
  let psbt: Psbt;
  try {
    psbt = readPsbt(bytes);
  } catch (error) {
    return { ok: false, problems: [{ code: "P20", message: `The PSBT cannot be read (${(error as Error).message}).` }] };
  }
  if (txidOf(psbtUnsignedTransaction(psbt)) !== unsignedTxid) return { ok: false, problems: [{ code: "P20", message: "The wallet changed the transaction." }] };
  const problems = signatureProblems(psbt, signerPlan(request), verify, () => true);
  if (problems.length > 0) return { ok: false, problems };
  let final: Psbt;
  let rawtx: Uint8Array;
  try {
    final = decodePsbt(psbt).inputs.every((i) => i.finalized) ? psbt : finalizeP2mrPsbt(psbt);
    rawtx = extractP2mrTransaction(final);
  } catch (error) {
    return { ok: false, problems: [{ code: "P20", message: `The transaction cannot be finalized (${(error as Error).message}).` }] };
  }
  const again = signatureProblems(final, signerPlan(request), verify, () => true);
  if (again.length > 0) return { ok: false, problems: again };
  if (feeFor(rawtx.length, minFeeRateMilli) > fee) return { ok: false, problems: [{ code: "P20", message: "The fee does not cover the signed size at the minimum rate." }] };
  return { ok: true, rawtx, rawtxHex: bytesToHex(rawtx), txid: unsignedTxid, rawtxSha256: sha256Hex(rawtx), codeB: verifyCode("b", rawtx), psbt: serializePsbt(final) };
}

/** The stage A code of a PSBT, from its unsigned transaction only. */
export function codeOfPsbt(bytes: Uint8Array): string {
  return verifyCode("a", unsignedTxBytes(psbtUnsignedTransaction(readPsbt(bytes))));
}

/** The lines the operator compares with the wallet approval: one per output, then fee, txid and code. */
export function printout(bytes: Uint8Array, request: TransferRequest, fee: bigint, code: string): string[] {
  const tx = psbtUnsignedTransaction(readPsbt(bytes));
  const lines = request.items.map((item, i) => `${item.label ?? item.inscription}  ->  ${item.recipient}  (${tx.outputs[i].value} bits)`);
  lines.push(`change  ->  ${coinOfKey(request.fundingKey, request.network).address}  (${tx.outputs[tx.outputs.length - 1].value} bits)`);
  lines.push(`fee ${fee} bits`, `txid ${txidOf(tx)}`, `code ${groupCode(code)}`);
  return lines;
}
