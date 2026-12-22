// SPDX-License-Identifier: Apache-2.0

/**
 * The steps every place shares: plan (preflight, build, P17 and P18 on the built PSBT), check the holder pass (P19),
 * finish (P20), and the verify printout. Pure: facts and the ledger view come in, nothing is fetched or written.
 */
import { SIGHASH_DEFAULT, decodeP2mrWitnessSignature, decodePsbt, extractP2mrTransaction, finalizeP2mrPsbt, p2mrSighash, psbtUnsignedTransaction, serializePsbt, bytesToHex, type Psbt } from "@qbit-oss/protocol";
import { coinOfKey } from "./keys.ts";
import { sendIdOf } from "./ledger.ts";
import { blocking, preflight } from "./preflight.ts";
import { buildTransferPsbt, isSelfSpend, isSingleAccountRequest, readPsbt, verifyTransferPsbt, type BuiltTransfer, type InputValues, type VerifyExpect } from "./psbt.ts";
import { feeFor } from "./shape.ts";
import { signatureProblems, type SignerPlan, type Verify } from "./signatures.ts";
import { parseRawTx } from "./rawtx.ts";
import { maxFeeRateQbtPerKvb } from "./shape.ts";
import { sha256Hex, txidOf } from "./tx.ts";
import type { FeeCaps, LedgerView, Policy, Problem, TransferFacts, TransferRequest } from "./types.ts";

export type PlanResult = { ok: false; problems: Problem[] } | { ok: true; problems: Problem[]; built: BuiltTransfer; values: InputValues; sendId: string; change: string };

export function inputValues(request: TransferRequest, facts: TransferFacts): InputValues | null {
  const items = isSelfSpend(request) ? [] : request.items.map((item) => facts.items[item.outpoint]?.value);
  // A CPFP of a checked pending change takes the value from the parent's verified raw bytes (P14 refused a difference).
  const pending = request.kind === "cpfp" && facts.fundingPendingChange?.indexed.outpoint === request.funding ? facts.fundingPendingChange : null;
  const funding = pending ? pending.value : facts.funding?.value;
  if (funding === undefined || items.some((v) => v === undefined)) return null;
  return { items: items as bigint[], funding };
}

/** P18's index data: the indexer's, or for a CPFP the parent's change once `pending-change.ts` checked it. */
export function indexedInputs(request: TransferRequest, facts: TransferFacts, ledger: LedgerView | null) {
  const pending = facts.fundingPendingChange;
  const parent = ledger?.pendingChange?.(request.funding) ?? null;
  const trusted = (!facts.fundingIndexed || !facts.fundingIndexed.known) && request.kind === "cpfp" && pending && parent && pending.parent === parent.sendId && pending.indexed.outpoint === request.funding;
  const funding = trusted ? pending.indexed : facts.fundingIndexed;
  return { ...facts.itemsIndexed, [request.funding]: funding };
}

export function planTransfer(request: TransferRequest, facts: TransferFacts, policy: Policy, ledger: LedgerView | null): PlanResult {
  const problems = preflight(request, facts, policy, { ledger });
  if (blocking(problems).length > 0) return { ok: false, problems };
  const values = inputValues(request, facts);
  if (!values) return { ok: false, problems: [...problems, { code: "facts", message: "Could not check the input values: a value is missing." }] };
  const built = buildTransferPsbt(request, values);
  const shape = verifyTransferPsbt(built.psbt, { request, values, caps: policy.caps, changeFloor: policy.changeFloor, indexed: indexedInputs(request, facts, ledger) });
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

export type HolderPassOptions = {
  /**
   * Explicit opt-in for one-pass single-account transfers where `holderKey` and `fundingKey` derive the same address.
   * Default (`false` or omitted): two-pass P19 requires the funding input to remain unsigned after pass 1.
   * When `true`: fails closed if the keys differ, and requires every input `0..n` (items and funding) to carry a valid
   * signature under that single key.
   */
  singleAccount?: boolean;
};

/**
 * P19, after the holder pass. In two-account mode (default), requires the same unsigned transaction, valid signatures
 * on item inputs `0..n-1`, and an unsigned funding input `n`. With `{ singleAccount: true }`, requires the same
 * account for holder and funding and valid signatures on all `n+1` inputs.
 */
export function checkHolderPass(
  bytes: Uint8Array,
  request: TransferRequest,
  unsignedTxid: string,
  verify: Verify,
  options?: HolderPassOptions,
): Problem[] {
  const singleAccount = options?.singleAccount === true;
  if (singleAccount && !isSingleAccountRequest(request)) {
    return [{ code: "P19", message: "Single-account verification requires holderKey and fundingKey to be the same account." }];
  }
  let psbt: Psbt;
  try {
    psbt = readPsbt(bytes);
  } catch (error) {
    return [{ code: "P19", message: `The wallet returned an unreadable PSBT (${(error as Error).message}).` }];
  }
  if (txidOf(psbtUnsignedTransaction(psbt)) !== unsignedTxid) return [{ code: "P19", message: "The wallet changed the transaction." }];
  const n = isSelfSpend(request) ? 0 : request.items.length;
  if (singleAccount) {
    return signatureProblems(psbt, signerPlan(request), verify, () => true);
  }
  const problems = signatureProblems(psbt, signerPlan(request), verify, (i) => i < n);
  const summary = decodePsbt(psbt);
  if (summary.inputs[n].scriptSigs.length > 0 || summary.inputs[n].finalized) problems.push({ code: "P19", message: `Input ${n}: the funding input was signed in the holder pass.` });
  return problems;
}

export type SingleAccountVerifyExpect = VerifyExpect & {
  unsignedTxid: string;
};

/**
 * One-pass verification for explicit single-account transfers: confirms `holderKey` and `fundingKey` derive the same
 * account, checks the PSBT for any transaction, witness UTXO, leaf-script, fee, fee-cap, dust-floor, outpoint
 * disjointness, or FIFO P2MR Inscription routing mutation (`verifyTransferPsbt`), and verifies every PQC signature across
 * inputs `0..n` (items and funding) under the single key.
 */
export function verifySingleAccountPsbt(bytes: Uint8Array, expect: SingleAccountVerifyExpect, verify: Verify): Problem[] {
  const { request, unsignedTxid } = expect;
  if (!isSingleAccountRequest(request)) {
    return [{ code: "P19", message: "Single-account verification requires holderKey and fundingKey to be the same account." }];
  }
  let psbt: Psbt;
  try {
    psbt = readPsbt(bytes);
  } catch (error) {
    return [{ code: "psbt-unreadable", message: `The wallet returned an unreadable PSBT (${(error as Error).message}).` }];
  }
  if (txidOf(psbtUnsignedTransaction(psbt)) !== unsignedTxid) {
    return [{ code: "P19", message: "The wallet changed the transaction." }];
  }
  const shape = verifyTransferPsbt(psbt, expect);
  if (shape.length > 0) return shape;
  return signatureProblems(psbt, signerPlan(request), verify, () => true);
}

/**
 * One-pass verification and finalization for explicit single-account transfers: runs `verifySingleAccountPsbt`, then
 * finalizes (when not already finalized), extracts the raw transaction, re-verifies every final witness stack, and
 * checks the signed byte length against `minFeeRateMilli`.
 */
export function finishSingleAccountTransfer(
  bytes: Uint8Array,
  expect: SingleAccountVerifyExpect,
  fee: bigint,
  minFeeRateMilli: bigint,
  verify: Verify,
): Finished {
  const problems = verifySingleAccountPsbt(bytes, expect, verify);
  if (problems.length > 0) return { ok: false, problems };
  return finishTransfer(bytes, expect.request, expect.unsignedTxid, fee, minFeeRateMilli, verify);
}

export type Finished = { ok: false; problems: Problem[] } | { ok: true; rawtx: Uint8Array; rawtxHex: string; txid: string; rawtxSha256: string; psbt: Uint8Array };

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
  return { ok: true, rawtx, rawtxHex: bytesToHex(rawtx), txid: unsignedTxid, rawtxSha256: sha256Hex(rawtx), psbt: serializePsbt(final) };
}

/**
 * Stage B on the operator's computer: the signed transaction (raw bytes) must be exactly the transaction rebuilt from
 * the request and the chain's values (same txid, so the same inputs, outputs, version, sequences and locktime), and
 * every input's witness must be exactly [signature, expected leaf script, expected control block] with a valid
 * SIGHASH_DEFAULT signature by the expected key.
 */
export function checkSignedTransaction(rawtx: Uint8Array, request: TransferRequest, values: InputValues, minFeeRateMilli: bigint, verify: Verify): { ok: false; problems: Problem[] } | { ok: true; txid: string; rawtxSha256: string } {
  const bad = (message: string): { ok: false; problems: Problem[] } => ({ ok: false, problems: [{ code: "signed-tx", message }] });
  let raw;
  try {
    raw = parseRawTx(rawtx);
  } catch (error) {
    return bad(`The signed transaction cannot be read (${(error as Error).message}).`);
  }
  const built = buildTransferPsbt(request, values);
  if (raw.txid !== built.unsignedTxid) return bad(`The signed transaction ${raw.txid} is not the planned transaction ${built.unsignedTxid}.`);
  const psbt = readPsbt(built.psbt);
  const tx = psbtUnsignedTransaction(psbt);
  const spentOutputs = decodePsbt(psbt).inputs.map((input) => ({ value: input.witnessUtxo!.value, scriptPubKey: input.witnessUtxo!.scriptPubKey }));
  const plan = signerPlan(request);
  const problems: Problem[] = [];
  raw.inputs.forEach((input, i) => {
    const { coin, name } = plan[i];
    const fail = (detail: string) => problems.push({ code: "signature", message: `Input ${i} (${name}): ${detail}.`, index: i });
    const w = input.witness;
    if (input.script.length !== 0) return fail("it has a script signature");
    if (w.length !== 3 || bytesToHex(w[1]) !== bytesToHex(coin.leafScript) || bytesToHex(w[2]) !== bytesToHex(coin.controlBlock)) return fail("the witness does not spend the expected leaf");
    let signature;
    try {
      signature = decodeP2mrWitnessSignature(w[0]);
    } catch {
      return fail("the signature cannot be read");
    }
    if (signature.explicitHashType || signature.hashType !== SIGHASH_DEFAULT) return fail("the signature names a sighash type");
    const digest = p2mrSighash({ tx, inputIndex: i, spentOutputs, leafHash: coin.leafHash, hashType: SIGHASH_DEFAULT });
    if (!verify(coin.key, digest, signature.signature)) fail("the signature does not verify");
  });
  if (feeFor(rawtx.length, minFeeRateMilli) > built.fee) problems.push({ code: "P20", message: "The fee does not cover the signed size at the minimum rate." });
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, txid: raw.txid, rawtxSha256: sha256Hex(rawtx) };
}

const fmtRate = (milli: bigint) => `${Number(milli) / 1000} bits/WU`;

/**
 * Everything the operator compares with the wallet approval and with their own record: the digests, every input with
 * its role, every output, the fee and its rate, the caps in effect, and any override, prominently.
 */
export function printout(bytes: Uint8Array, request: TransferRequest, fee: bigint, info: { caps: FeeCaps; policyDigest?: string; requestDigest?: string; weight?: number }): string[] {
  const tx = psbtUnsignedTransaction(readPsbt(bytes));
  const lines: string[] = [];
  const overrides: string[] = [];
  if (request.acceptDuplicateRecipients) overrides.push("DUPLICATE RECIPIENTS ALLOWED");
  if (request.kind === "move") overrides.push("MOVE OF A COLLECTION RECORD TO THE COLD ADDRESS");
  if (isSingleAccountRequest(request)) overrides.push("SINGLE-ACCOUNT MODE (ONE-PASS SIGNING)");
  for (const o of overrides) lines.push(`!!! OVERRIDE: ${o} !!!`);
  lines.push(`kind ${request.kind} on ${request.network}`);
  if (info.policyDigest) lines.push(`policy digest  ${info.policyDigest}`);
  if (info.requestDigest) lines.push(`request digest ${info.requestDigest}`);
  const n = tx.inputs.length - 1;
  tx.inputs.forEach((_, i) => {
    const item = isSelfSpend(request) ? undefined : request.items[i];
    lines.push(`input ${i}  ${request.items[i]?.outpoint ?? request.funding}  ${i < n && item ? `item ${item.label ?? `P2MR Inscription ${item.inscription}`}` : "funding"}`);
  });
  if (!isSelfSpend(request)) request.items.forEach((item, i) => lines.push(`output ${i}  ${item.label ?? `P2MR Inscription ${item.inscription}`}  ->  ${item.recipient}  (${tx.outputs[i].value} bits)`));
  lines.push(`output ${tx.outputs.length - 1}  change  ->  ${coinOfKey(request.fundingKey, request.network).address}  (${tx.outputs[tx.outputs.length - 1].value} bits)`);
  lines.push(`fee ${fee} bits at ${fmtRate(request.feeRateMilli)}${info.weight ? ` (${info.weight} WU)` : ""}`);
  const rateCap = info.caps.maxFeeRateMilli === "disabled" ? "DISABLED" : fmtRate(info.caps.maxFeeRateMilli);
  lines.push(`caps: fee ${info.caps.maxFee === "disabled" ? "DISABLED" : `${info.caps.maxFee} bits`}, rate ${rateCap}, node maxfeerate ${maxFeeRateQbtPerKvb(info.caps) ?? "none"}`);
  lines.push(`txid ${txidOf(tx)}`);
  return lines;
}
