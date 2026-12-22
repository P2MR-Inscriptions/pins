// SPDX-License-Identifier: Apache-2.0

/**
 * Preflight P1 to P16 (P17 and P18 are in `psbt.ts`, P19 and P20 in `signatures.ts`). A pure function of the request,
 * the facts, the policy and the ledger view, so the server, the browser and the operator's computer run the same
 * code on their own facts. Everything fails closed: a missing fact is a problem, never a pass.
 */
import { decodeP2mrAddress } from "@qbit-oss/protocol";
import { coinOfKey } from "./keys.ts";
import { isSelfSpend, requestWeight } from "./psbt.ts";
import { recordKindOf } from "./record-kind.ts";
import { DUST_BITS, feeFor, itemCap } from "./shape.ts";
import { parseOutpoint } from "./tx.ts";
import type { LedgerView, Policy, Problem, TransferFacts, TransferRequest } from "./types.ts";

export const PINS3 = "PINS-3";

export type PreflightOptions = {
  /** The operator's computer holds no ledger: P8 and P15 are skipped there. */
  ledger: LedgerView | null;
  label?: (index: number) => string;
};

/** P10: a lowercase P2MR address of `network` with a spendable program. Null when it is fine. */
export function recipientProblem(address: string, network: TransferRequest["network"]): string | null {
  if (address !== address.toLowerCase()) return `Recipient ${address} is not a valid address.`;
  let program: Uint8Array;
  try {
    program = decodeP2mrAddress(address, network).program;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "WRONG_HRP" || code === "INVALID_ADDRESS" || code === undefined
      ? `Recipient ${address} is not a valid address.`
      : `Recipient ${address} is not a P2MR address. Only P2MR addresses can receive P2MR Inscriptions.`;
  }
  if (program.length !== 32) return `Recipient ${address} is not a P2MR address. Only P2MR addresses can receive P2MR Inscriptions.`;
  if (program.every((b) => b === 0) || program.every((b) => b === 0xff)) return `Recipient ${address} has an unspendable program.`;
  return null;
}

export function preflight(request: TransferRequest, facts: TransferFacts, policy: Policy, options: PreflightOptions): Problem[] {
  const problems: Problem[] = [];
  const add = (code: string, message: string, index?: number, warning?: true) => {
    const problem: Problem = { code, message };
    if (index !== undefined) problem.index = index;
    if (warning) problem.warning = true;
    problems.push(problem);
  };
  const label = (i: number) => options.label?.(i) ?? request.items[i]?.label ?? request.items[i]?.inscription ?? `#${i}`;
  const network = request.network;
  const holder = coinOfKey(request.holderKey, network);
  const funding = coinOfKey(request.fundingKey, network);
  const sameAccount = holder.address === funding.address;
  const self = isSelfSpend(request);

  // Kind and request shape.
  if (sameAccount && policy.allowSameAccountFunding !== true) {
    add("P13", "Holder and funding keys are the same account. Use a separate funding account, or opt into single-account mode with allowSameAccountFunding in library policy.");
  }
  if (policy.mainnet !== (network === "mainnet")) add("network", `This send is on ${network}, but the configuration says ${policy.mainnet ? "mainnet" : "not mainnet"}.`);
  if (self && request.items.length > 0) add("kind", `A ${request.kind} moves no item.`);
  if (!self && request.items.length === 0) add("kind", "A send needs at least one item.");
  if (request.kind === "move") {
    if (!policy.coldAddress) add("kind", "A move needs the cold address.");
    else {
      if (recipientProblem(policy.coldAddress, network)) add("kind", "The cold address must be a P2MR address.");
      if (policy.coldAddress === holder.address || policy.coldAddress === funding.address) add("kind", "The cold address must differ from the holder and funding addresses.");
    }
    if (request.items.length !== 1) add("kind", "A move carries exactly one collection record.");
  }
  const unobserved = new Set(facts.notObserved ?? []);
  const notChecked = (code: string, what: string) => add(code, `Not checked by this source: ${what}. It is checked on the server.`, undefined, true);

  // P1 chain.
  const chainName = network === "mainnet" ? "main" : network === "testnet4" ? "testnet4" : "regtest";
  if (facts.nodeChain !== chainName && facts.nodeChain !== network) add("P1", `The node is on ${facts.nodeChain}, not ${network}.`);
  if (facts.nodeSyncing) add("P1", "The node is still syncing.");
  if (facts.indexerNetwork !== network) add("P1", `The indexer is not on ${network}.`);
  if (unobserved.has("indexer-standards")) notChecked("P1", "the indexer's standards");
  else if (!facts.standards.includes(PINS3)) add("P1", "The indexer does not apply PINS-3.");
  if (facts.walletNetwork !== undefined && facts.walletNetwork !== network) add("P1", `The wallet is on ${facts.walletNetwork}, but this send is on ${network}.`);

  // P2 freshness.
  if (facts.tipProblem) add("P2", facts.tipProblem);
  if (unobserved.has("indexer-one-tip")) notChecked("P2", "one indexer tip for every answer");
  else if (!facts.oneTip) add("P2", "The indexer moved to a new block while checking. Check again.");

  // P3 known answers: only missing ones block.
  if (unobserved.has("holder-list")) notChecked("P3", "the whole list held at the holder address (this send's items and the canaries are traced)");
  else if (facts.holderHeld === null) add("P3", "Could not check the holder address: it was not read.");
  else {
    const held = new Set(facts.holderHeld.map((row) => `${row.inscription}@${row.outpoint}`));
    const expected = new Map<string, string>();
    // Rows this ledger has already sent (final) are no longer expected at the holder address.
    for (const row of policy.expectedHeld) if (!options.ledger?.sentItem(row.outpoint)) expected.set(`${row.inscription}@${row.outpoint}`, row.inscription);
    request.items.forEach((item) => expected.set(`${item.inscription}@${item.outpoint}`, item.inscription));
    for (const [key, id] of expected) if (!held.has(key)) add("P3", `Known answer failed: ${id} is missing.`);
    const extra = facts.holderHeld.filter((row) => !expected.has(`${row.inscription}@${row.outpoint}`) && !policy.canaries.some((c) => c.inscription === row.inscription)).length;
    if (extra > 0) add("P3", `The holder address holds ${extra} extra P2MR Inscriptions (ignored).`, undefined, true);
  }
  for (const canary of policy.canaries) {
    const at = facts.canaryAt[canary.inscription];
    if (at !== canary.outpoint) add("P3", `Known answer failed: ${canary.inscription} is missing.`);
  }
  if (policy.collection) {
    const seen = facts.collection;
    if (!seen) add("P3", "The collection view changed: it could not be read.");
    else {
      if (seen.root !== policy.collection.root) add("P3", "The collection view changed: root.");
      if (seen.supply !== policy.collection.supply) add("P3", `The collection view changed: supply ${seen.supply}.`);
      if (seen.authentic !== policy.collection.authentic) add("P3", `The collection view changed: authentic ${seen.authentic}.`);
    }
  }

  // Items: P4 to P12.
  const seenItems = new Set<string>();
  const recipients = new Map<string, number>();
  request.items.forEach((item, i) => {
    try {
      parseOutpoint(item.outpoint);
    } catch {
      add("P4", `Item ${label(i)} has no valid outpoint.`, i);
      return;
    }
    // P9
    if (seenItems.has(item.outpoint) || seenItems.has(item.inscription)) add("P9", `Item ${label(i)} is queued twice.`, i);
    seenItems.add(item.outpoint);
    seenItems.add(item.inscription);
    // P4
    const row = policy.allow.find((r) => r.inscription === item.inscription && r.outpoint === item.outpoint);
    const fact = facts.inscriptions[item.inscription];
    if (!row) add("P4", `Item ${label(i)} is not on the allow-list.`, i);
    else if (!fact) add("P4", `Could not check item ${label(i)}: the indexer has no record of it.`, i);
    else if (fact.contentType !== row.contentType) add("P4", `Item ${label(i)} is not on the allow-list.`, i);
    // P5
    if (fact) {
      const kind = recordKindOf(fact, facts.schemas, policy.recordTxids ?? []);
      if (request.kind === "move") {
        if (!row || !row.recordKind || kind !== row.recordKind) add("P5", `In a move, item ${label(i)} must be exactly the listed record.`, i);
      } else if (kind !== null) add("P5", `P2MR Inscription ${item.inscription} is a collection record and is never sent.`, i);
      else if (row?.recordKind) add("P5", `P2MR Inscription ${item.inscription} is a collection record and is never sent.`, i);
    }
    // P6
    const out = facts.items[item.outpoint];
    if (!out) add("P6", `Could not check item ${label(i)}: output ${item.outpoint} was not read.`, i);
    else if (!out.exists || out.spent || out.mempoolSpent) add("P6", `Item ${label(i)}: output ${item.outpoint} is already spent.`, i);
    else {
      if (out.scriptHex !== holder.scriptHex) add("P6", `Item ${label(i)}: output ${item.outpoint} is not held by the holder address.`, i);
      if (row && out.value !== row.value) add("P6", `Item ${label(i)}: output ${item.outpoint} holds ${out.value} bits, not ${row.value}.`, i);
      if (out.value !== undefined && out.value < DUST_BITS) add("P6", `Item ${label(i)}: output ${item.outpoint} holds ${out.value} bits, below ${DUST_BITS}.`, i);
      if (out.confirmations < policy.itemConfirmations) add("P6", `Item ${label(i)}: output ${item.outpoint} has ${out.confirmations} confirmations; ${policy.itemConfirmations} are required.`, i);
      if (out.coinbaseImmature) add("P6", `Item ${label(i)}: output ${item.outpoint} is an immature coinbase.`, i);
    }
    // P7
    const indexed = facts.itemsIndexed[item.outpoint];
    if (!indexed || !indexed.known) add("P7", `Item ${label(i)}: the indexer does not know output ${item.outpoint}.`, i);
    else if (indexed.rows.length !== 1) add("P7", `Item ${label(i)}: output ${item.outpoint} holds ${indexed.rows.length} P2MR Inscriptions; only outputs with exactly one can be sent.`, i);
    else if (indexed.rows[0].offset !== "0") add("P7", `Item ${label(i)}: offset ${indexed.rows[0].offset}, not 0.`, i);
    else if (indexed.rows[0].id !== item.inscription) add("P7", `Item ${label(i)}: output ${item.outpoint} holds ${indexed.rows[0].id}, not ${item.inscription}.`, i);
    // P8
    if (options.ledger) {
      const sent = options.ledger.sentItem(item.outpoint);
      if (sent) add("P8", `Item ${label(i)} was already sent in ${sent}.`, i);
      const live = options.ledger.liveItem(item.outpoint);
      if (live) add("P8", `Item ${label(i)} is in send ${live.sendId} (${live.state}).`, i);
    }
    // P10, P11
    const bad = recipientProblem(item.recipient, network);
    if (bad) add("P10", bad, i);
    if (item.recipient === holder.address) add("P11", `Recipient ${item.recipient} is the holder address.`, i);
    else if (item.recipient === funding.address) add("P11", `Recipient ${item.recipient} is the funding address.`, i);
    if (policy.forbidRecipients.includes(item.recipient) && request.kind !== "move") add("P11", `Recipient ${item.recipient} may not receive transfers.`, i);
    if (request.kind === "move" && item.recipient !== policy.coldAddress) add("P11", `In a move, the recipient must be ${policy.coldAddress}.`, i);
    if (request.kind !== "move" && policy.coldAddress && item.recipient === policy.coldAddress) add("P11", `Recipient ${item.recipient} is the cold address.`, i);
    recipients.set(item.recipient, (recipients.get(item.recipient) ?? 0) + 1);
  });
  // P12
  if (request.kind !== "move" && !request.acceptDuplicateRecipients) {
    for (const [address, count] of recipients) if (count > 1) add("P12", `Recipient ${address} appears ${count} times. Tick the override to allow it.`);
  }

  // Funding: P13 to P15.
  const fee = request.feeRateMilli > 0n ? feeFor(requestWeight(request), request.feeRateMilli) : 0n;
  const f = facts.funding;
  const isItem = request.items.some((item) => item.outpoint === request.funding);
  if (isItem) add("P13", `Funding coin ${request.funding} is also an item.`);
  const knownInscriptionSources: string[] = [];
  if (policy.allow.some((row) => row.outpoint === request.funding)) knownInscriptionSources.push("policy.allow");
  if (policy.expectedHeld.some((row) => row.outpoint === request.funding)) knownInscriptionSources.push("policy.expectedHeld");
  if (policy.canaries.some((row) => row.outpoint === request.funding)) knownInscriptionSources.push("policy.canaries");
  if (facts.holderHeld?.some((row) => row.outpoint === request.funding)) knownInscriptionSources.push("facts.holderHeld");
  if (Object.values(facts.canaryAt).includes(request.funding)) knownInscriptionSources.push("facts.canaryAt");
  if (knownInscriptionSources.length > 0) {
    add("P14", `Funding coin ${request.funding} is a known P2MR Inscription output (${knownInscriptionSources.join(", ")}); it would be lost as fee or change. Refusing.`);
  }
  const waiting = facts.fundingReplaces ? options.ledger?.replaceable?.(request.funding) ?? null : null;
  const replacing = request.kind === "release" && !!f && f.exists && !f.spent && f.mempoolSpent && !!facts.fundingReplaces && waiting?.sendId === facts.fundingReplaces.parent;
  const replaceNote = facts.fundingReplaces && !replacing && request.kind === "release" ? ` Not a replaceable spend: the ledger does not show send ${facts.fundingReplaces.parent} waiting in the mempool with this coin.` : "";
  if (replacing) add("P13", `Funding coin ${request.funding} is spent in the mempool by send ${facts.fundingReplaces!.parent} (${facts.fundingReplaces!.spender}), which this release replaces.`, undefined, true);
  if (!f || !f.exists || f.spent || (f.mempoolSpent && !replacing)) add("P13", `Funding coin ${request.funding} is spent.${request.kind === "release" && facts.fundingReplacesRefused ? ` Not a replaceable spend: ${facts.fundingReplacesRefused}.` : replaceNote}`);
  else {
    if (request.kind !== "cpfp" && f.confirmations < policy.fundingConfirmations) add("P13", `Funding coin ${request.funding} is not confirmed.`);
    if (request.kind === "cpfp" && f.confirmations > 0) add("P13", `Funding coin ${request.funding} is already confirmed; no CPFP is needed.`);
    if (f.coinbaseImmature) add("P13", `Funding coin ${request.funding} is an immature coinbase.`);
    if (f.scriptHex !== funding.scriptHex) add("P13", `Funding coin ${request.funding} is not held by the funding address.`);
    const floor = policy.changeFloor < DUST_BITS ? DUST_BITS : policy.changeFloor;
    const need = fee + floor;
    if (f.value === undefined || f.value < need) add("P13", `The funding coin holds ${f.value ?? 0n} bits; the fee and change need ${need}.`);
  }
  // P14
  const parent = request.kind === "cpfp" ? options.ledger?.pendingChange?.(request.funding) ?? null : null;
  const pending = facts.fundingPendingChange;
  if ((!facts.fundingIndexed || !facts.fundingIndexed.known) && parent && pending && pending.parent === parent.sendId && pending.indexed.outpoint === request.funding && f?.value !== pending.value) {
    add("P14", `Funding coin ${request.funding} holds ${f?.value ?? "no"} bits on the node, but ${pending.value} in the verified parent ${parent.sendId}. Refusing.`);
  } else if ((!facts.fundingIndexed || !facts.fundingIndexed.known) && parent && pending && pending.parent === parent.sendId && pending.indexed.outpoint === request.funding) {
    // The change of a send this ledger verified (P17: every item bit lands in an item output), still in the mempool.
    add("P14", `Funding coin ${request.funding} is the unconfirmed change of send ${parent.sendId} (${parent.state}); the indexer cannot see it yet, and the node serves the verified parent from its mempool, so it holds no P2MR Inscription.`, undefined, true);
  } else if (!facts.fundingIndexed || !facts.fundingIndexed.known) add("P14", `The indexer does not know funding coin ${request.funding}.${request.kind === "cpfp" && facts.fundingPendingRefused ? ` Not a trusted pending change: ${facts.fundingPendingRefused}.` : ""}`);
  else if (facts.fundingIndexed.outpoint !== request.funding) add("P14", `Indexer data for funding coin is for ${facts.fundingIndexed.outpoint}, not ${request.funding}. Refusing.`);
  else if (facts.fundingIndexed.rows.length > 0) add("P14", `Funding coin ${request.funding} holds a P2MR Inscription; it would be lost as fee or change. Refusing.`);
  if (unobserved.has("funding-address-total")) notChecked("P14", "the other coins at the funding address");
  else if (facts.fundingAddressTotal === null) add("P14", "Could not check the funding address: it was not read.", undefined, true);
  else if (facts.fundingAddressTotal > 0) add("P14", `The funding address holds ${facts.fundingAddressTotal} P2MR Inscriptions; those coins are skipped.`, undefined, true);
  // P15
  if (options.ledger) {
    const live = options.ledger.liveFunding(request.funding);
    if (live) add("P15", `Funding coin ${request.funding} is reserved by send ${live.sendId}. If the send is still planned, void it and plan a new request; once it is signed, release it or wait for the chain.`);
  }

  // P16 fees.
  const max = policy.caps.maxFeeRateMilli;
  if (request.feeRateMilli < policy.minFeeRateMilli || (max !== "disabled" && request.feeRateMilli > max)) {
    add("P16", `Fee rate ${request.feeRateMilli} is outside ${policy.minFeeRateMilli}–${max === "disabled" ? "no cap" : max} milli-bits per weight unit.`);
  }
  if (policy.caps.maxFee !== "disabled" && fee > policy.caps.maxFee) add("P16", `Fee ${fee} is above the cap ${policy.caps.maxFee}.`);
  if (!self && f?.value !== undefined && request.feeRateMilli > 0n) {
    const floor = policy.changeFloor < DUST_BITS ? DUST_BITS : policy.changeFloor;
    const cap = itemCap(policy.caps, f.value, request.feeRateMilli, floor);
    if (request.items.length > cap) add("P16", `At most ${cap} items fit at this rate and fee cap (${request.items.length} requested). Plan a smaller send.`);
  }
  return problems;
}

/** Only the blocking problems. */
export function blocking(problems: readonly Problem[]): Problem[] {
  return problems.filter((p) => !p.warning);
}

