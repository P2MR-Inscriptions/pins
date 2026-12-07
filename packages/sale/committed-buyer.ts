// SPDX-License-Identifier: Apache-2.0

/**
 * The checks buyer software runs before the buyer signs a commitment (PINS-6 §6.2.13).
 *
 * Every byte is rebuilt here from the feed's terms (entry 0) and the buyer's template; nothing built by the server is
 * used. The report is fail-closed: `ok` is false when any check fails, and when a check could not run (`notChecked`)
 * unless the caller names that check in `verifiedElsewhere` because it verified the fact another way.
 */
import { QbitProtocolError, decodeP2mrAddress, isRestrictedOutputModeOutput } from "@qbit-oss/protocol";
import {
  DUST_BITS,
  TIERS,
  buildCommitted,
  checkCommitment,
  checkDeliveryFifo,
  isP2mrScript,
  p2mr,
  sameBytes,
  toHex,
  type Built,
  type Problem,
  type Tx,
} from "./committed.ts";
import { feedExtends, templateOf, termsOf, validateFeed, type FeedTemplate, type Network } from "./feed.ts";

/**
 * The checks that can be left undone when an input is missing. `expected-*`: the value was taken from the sale's own
 * feed, not from a source the buyer holds (§6.2.13 item 3); a rogue feed with its own keys and revenue script would
 * pass every other check.
 */
export type CheckName = "tip" | "commitment" | "indexer" | "expected-K_hot" | "expected-R_v" | "expected-N" | "expected-collection_root";

export type NotChecked = { check: CheckName; message: string };

export type BuyerCheckInput = {
  /** The feed document as fetched. */
  feed: unknown;
  /** The template the sale returned, by id (hex). It must be in the feed. */
  templateId: string;
  /** The network of the buyer's wallet. Testnet4 and signet share an address prefix, so the wallet's network decides. */
  network: Network;
  /** What the buyer asked for (§6.2.5): the template must carry exactly these. */
  requested: { q: number; receiveAddress: string; returnScript: string };
  /** Values the buyer software holds from another source than the feed; each one present must equal the feed's. */
  expected?: { collection_root?: string; K_hot?: string; K_cold?: string; R_v?: string; N?: number; price_bits?: string };
  /** Scripts that hold the unsold items (§4.3): the receive script must not be one. `S_item` is always added. */
  holdingScripts?: readonly string[];
  /** An earlier read of the feed; the new one must extend it. */
  previous?: { length: number; head: string | null };
  /** The chain tip. With it, a template that can no longer confirm a commitment in time is refused. */
  tip?: number;
  /** The unsigned commitment the wallet is about to sign. */
  commitment?: Tx;
  /** Offsets of inscribed bits at an output, from an indexer; undefined when it does not know the output. */
  heldAt?: (txid: string, vout: number) => readonly bigint[] | undefined;
  /** The checks the caller verified another way. A report is ok only if every entry of `notChecked` is named here. */
  verifiedElsewhere?: readonly CheckName[];
};

export type BuyerAmounts = {
  /** `q·price_bits + PAD + 4·F_1`, without the commitment's own fee. */
  locked: bigint;
  /** Fee of each tier, `t·F_1`. */
  deliveryFee: Record<(typeof TIERS)[number], bigint>;
  /** What the buyer gets back in bits when the delivery of tier t confirms: PAD and the unused fee reserve. */
  returnedOnDelivery: Record<(typeof TIERS)[number], bigint>;
  /** What the buyer gets back in bits from the two refunds (now or later): the whole lock minus `f_P` and `f_F`. */
  returnedOnRefund: bigint;
  /** The commitment must confirm at or before this height to be eligible (`h_issue + E`). */
  confirmBy: number;
};

export type BuyerReport = {
  ok: boolean;
  problems: Problem[];
  notChecked: NotChecked[];
  built: Built | null;
  amounts: BuyerAmounts | null;
  /** What the buyer software stores, on its own (§6.2.13 item 6): the template, the terms entry, and the feed head. */
  keep: { template: FeedTemplate; termsHash: string; feedLength: number; feedHead: string | null } | null;
};

/** §6.2.13 item 2 and 3: every delivery pays exactly what it must, every refund pays `R_b` only. */
export function checkPayments(built: Built): Problem[] {
  const { terms, template } = built;
  const q = template.q;
  const problems: Problem[] = [];
  const pays = (output: { value: bigint; script: Uint8Array } | undefined, value: bigint, script: Uint8Array): boolean => !!output && output.value === value && sameBytes(output.script, script);
  for (const tier of TIERS) {
    const outputs = built.D[tier].outputs;
    const count = tier === 4 ? 2 * q + 1 : 2 * q + 2;
    if (outputs.length !== count) problems.push({ code: "delivery", message: `D_${tier} has ${outputs.length} outputs, not ${count}` });
    if (!pays(outputs[0], terms.PAD, template.R_b)) problems.push({ code: "delivery", message: `D_${tier} does not return PAD to R_b at output 0` });
    for (let i = 1; i <= q; i += 1) if (!pays(outputs[i], terms.price_bits, terms.R_v)) problems.push({ code: "delivery", message: `D_${tier} does not pay exactly price_bits to R_v at output ${i}` });
    for (let i = q + 1; i <= 2 * q; i += 1) if (!pays(outputs[i], terms.v_U, template.R_r)) problems.push({ code: "delivery", message: `D_${tier} does not pay v_U to R_r at output ${i}` });
    if (tier !== 4 && !pays(outputs[2 * q + 1], BigInt(4 - tier) * template.F_1, template.R_b)) problems.push({ code: "delivery", message: `D_${tier} does not return the unused fee reserve to R_b` });
    problems.push(...checkDeliveryFifo(built, tier));
  }
  for (const [name, tx] of [
    ["P_now", built.P_now],
    ["P_later", built.P_later],
    ["F_now", built.F_now],
    ["F_later", built.F_later],
  ] as const) {
    if (tx.outputs.length !== 1 || !sameBytes(tx.outputs[0].script, template.R_b)) problems.push({ code: "refund", message: `${name} does not pay R_b only` });
  }
  if (built.P_later.inputs[0].sequence !== terms.N || built.F_later.inputs[0].sequence !== terms.N) problems.push({ code: "refund", message: "a refund later does not wait N blocks" });
  return problems;
}

const OP_RETURN = 0x6a;
const PAY_TO_ANCHOR = Uint8Array.of(0x51, 0x02, 0x4e, 0x73);

/** §4.4 item 4 on one change output of a commitment: the same rule as `checkPurchasePsbt` (checks.ts) applies. */
export function changeOutputProblems(output: { value: bigint; script: Uint8Array }, index: number): Problem[] {
  const script = output.script;
  if (script.length > 0 && script[0] === OP_RETURN) {
    return isRestrictedOutputModeOutput(script) ? [] : [{ code: "output-script", message: `output ${index} is an OP_RETURN that restricted-output mode does not allow` }];
  }
  if (sameBytes(script, PAY_TO_ANCHOR)) return [];
  if (!isP2mrScript(script) || !isRestrictedOutputModeOutput(script)) return [{ code: "output-script", message: `output ${index} is not P2MR, OP_RETURN or PayToAnchor` }];
  if (output.value < DUST_BITS) return [{ code: "dust", message: `output ${index} is ${output.value} bits, below the dust threshold of ${DUST_BITS} bits` }];
  return [];
}

/** Runs every check of §6.2.13 that the input allows. */
export function checkCommittedPurchase(input: BuyerCheckInput): BuyerReport {
  const problems: Problem[] = [];
  const notChecked: NotChecked[] = [];
  const skip = (check: CheckName, message: string): void => {
    notChecked.push({ check, message });
  };
  const done = (built: Built | null, amounts: BuyerAmounts | null, keep: BuyerReport["keep"]): BuyerReport => {
    const accepted = new Set(input.verifiedElsewhere ?? []);
    const ok = problems.length === 0 && notChecked.every((entry) => accepted.has(entry.check));
    return { ok, problems, notChecked, built, amounts, keep };
  };
  // Item 5: the feed, its terms, the template in it, and no "sale stopped".
  const feed = validateFeed(input.feed);
  if (!feed.ok || !feed.terms) {
    problems.push({ code: "feed", message: "the template feed is not valid" }, ...feed.problems);
    return done(null, null, null);
  }
  if (feed.stopped) problems.push({ code: "sale-stopped", message: "the feed has a sale stopped entry: do not sign" });
  if (input.previous) problems.push(...feedExtends(input.previous, input.feed));
  if (feed.terms.network !== input.network) problems.push({ code: "network", message: `the sale is on ${feed.terms.network}, the wallet on ${input.network}` });
  const entry = feed.templates.get(input.templateId);
  if (!entry) {
    problems.push({ code: "not-in-feed", message: "the template is not in the sale's public feed" });
    return done(null, null, null);
  }
  const terms = termsOf(feed.terms);
  const template = templateOf(entry.template);
  // Item 3: the terms equal the values held from elsewhere.
  const expected = input.expected ?? {};
  const termsHex = feed.terms;
  for (const key of ["collection_root", "K_hot", "K_cold", "R_v", "price_bits"] as const) {
    if (expected[key] !== undefined && expected[key] !== termsHex[key]) problems.push({ code: "terms", message: `${key} of the feed is not the expected one` });
  }
  if (expected.N !== undefined && expected.N !== terms.N) problems.push({ code: "terms", message: "N of the feed is not the expected one" });
  // A value not held from elsewhere is only the feed's word for it (M-1).
  for (const key of ["K_hot", "R_v", "N", "collection_root"] as const) {
    if (expected[key] === undefined) skip(`expected-${key}`, `${key} was not given from a source other than the feed, so the feed's value was not checked`);
  }
  // The template echoes the request.
  if (template.q !== input.requested.q) problems.push({ code: "request", message: "the template is not for the quantity asked" });
  if (toHex(template.R_b) !== input.requested.returnScript) problems.push({ code: "request", message: "the template does not return to the script asked" });
  // Item 4: the receive address (§4.3).
  let receiveScript: Uint8Array | null = null;
  try {
    const decoded = decodeP2mrAddress(input.requested.receiveAddress, input.network);
    receiveScript = p2mr(decoded.program);
  } catch (error) {
    const reason = error instanceof QbitProtocolError ? error.message : "not a P2MR address";
    problems.push({ code: "receive", message: `the receive address is not a P2MR address of ${input.network}: ${reason}` });
  }
  if (receiveScript && !sameBytes(receiveScript, template.R_r)) problems.push({ code: "receive", message: "the template does not pay the receive address asked" });
  // Item 1: rebuild everything, then item 2 and 3.
  let built: Built;
  try {
    built = buildCommitted(terms, template);
  } catch (error) {
    problems.push({ code: "template", message: (error as Error).message });
    return done(null, null, null);
  }
  const holding = [toHex(built.item.script), ...(input.holdingScripts ?? [])];
  if (holding.includes(toHex(template.R_r))) problems.push({ code: "receive", message: "the receive script holds the unsold items" });
  problems.push(...checkPayments(built));
  // Expiry: the commitment must confirm at a height ≤ h_issue + E (§6.2.11 item 2).
  const confirmBy = template.h_issue + terms.E;
  if (input.tip === undefined) skip("tip", "the chain tip was not given, so the template's expiry was not checked");
  else if (input.tip + 1 > confirmBy) problems.push({ code: "expired", message: `the template expired: a commitment must confirm by block ${confirmBy}` });
  // The commitment itself (§6.2.6) and its inputs (§4.4 item 3).
  if (!input.commitment) skip("commitment", "no commitment was given, so its outputs and inputs were not checked");
  else {
    problems.push(...checkCommitment(built, input.commitment));
    if (input.commitment.inputs.some((txInput) => (txInput.scriptSig?.length ?? 0) > 0)) problems.push({ code: "commitment", message: "a commitment input has a scriptSig" });
    for (const [index, output] of input.commitment.outputs.entries()) {
      if (index > 1 && (sameBytes(output.script, built.Cp.script) || sameBytes(output.script, built.Cf.script))) problems.push({ code: "commitment", message: `output ${index} pays a commitment script again` });
      // §4.4 item 4: every output is P2MR, OP_RETURN or PayToAnchor (restricted-output mode) and not dust.
      if (index > 1) problems.push(...changeOutputProblems(output, index));
    }
    if (!input.heldAt) skip("indexer", "no indexer was given, so the commitment inputs were not checked for inscribed bits");
    else {
      for (const [index, txInput] of input.commitment.inputs.entries()) {
        const held = input.heldAt(txInput.txid, txInput.vout);
        if (held === undefined) skip("indexer", `the indexer does not know commitment input ${index}`);
        else if (held.length > 0) problems.push({ code: "inscribed-input", message: `commitment input ${index} carries a P2MR Inscription: do not spend it` });
      }
    }
  }
  // Item 7: the amounts to show.
  const F_1 = template.F_1;
  const amounts: BuyerAmounts = {
    locked: built.V_p + built.V_f,
    deliveryFee: { 1: F_1, 2: 2n * F_1, 4: 4n * F_1 },
    returnedOnDelivery: { 1: terms.PAD + 3n * F_1, 2: terms.PAD + 2n * F_1, 4: terms.PAD },
    returnedOnRefund: built.V_p - template.f_P + built.V_f - template.f_F,
    confirmBy,
  };
  return done(built, amounts, { template: entry.template, termsHash: (input.feed as { entries: { hash: string }[] }).entries[0].hash, feedLength: feed.length, feedHead: feed.head });
}
