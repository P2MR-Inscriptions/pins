// SPDX-License-Identifier: Apache-2.0

/**
 * Where one purchase stands, for the buyer (PINS-6 §6.2, committed purchase): derived from the sale's answer for its
 * commitment (the signer's `commitment` method, passed on by the site) and the chain tip. Pure, with no text: a site
 * maps each state to its own words (docs/INTEGRATION.md has a suggested wording). Every state ends in the buyer's
 * items or the buyer's money back.
 */

/** The sale's answer for one commitment (signer/engine.ts `commitment`), or null when it is not seen yet. */
export type OrderAnswer = {
  txid: string;
  state: "waiting" | "assigned" | "refund-now" | "delivered" | "refunded" | "dead";
  reason: string | null;
  delivery: string | null;
  refund: string | null;
  h_c: number;
  items: number[];
  queue: { position: number; ahead: number; etaSeconds: number | null } | null;
  sent: boolean;
  deliveryDeadline: number;
  refundLaterFrom: number;
};

/**
 * unseen    the payment is not in a block yet (or the id is wrong)
 * waiting    the payment is in a block, not yet d deep
 * queued    assigned items, waiting for the signer (queue position known)
 * sending    the delivery has been sent, not yet confirmed
 * delivered   the items are the buyer's
 * refunding   a refund now is on its way (sold out, cap, stopped, late, expired, second payment)
 * refunded   the money is back (a refund confirmed, or the commitment is spent otherwise)
 * refund-later the refund that needs no signature is valid; anyone, the buyer too, may send it
 */
export type OrderKind = "unseen" | "waiting" | "queued" | "sending" | "delivered" | "refunding" | "refunded" | "refund-later";

/** Why the sale refunded a purchase, from the signer's journaled reason. */
export type RefundReason =
  | { kind: "sold-out" }
  | { kind: "cap"; cap: number | null }
  | { kind: "stopped" }
  | { kind: "late" }
  | { kind: "expired" }
  | { kind: "second-payment" }
  | { kind: "other" };

/** The reason of a refund, classified from the signer's words. */
export function refundReason(reason: string | null | undefined): RefundReason {
  const r = (reason ?? "").toLowerCase();
  if (/sold out/.test(r)) return { kind: "sold-out" };
  const cap = /pass the cap of (\d+)/.exec(r);
  if (cap || /\bcap\b/.test(r)) return { kind: "cap", cap: cap ? Number(cap[1]) : null };
  if (/sale stopped|stopped/.test(r)) return { kind: "stopped" };
  if (/already has a commitment/.test(r)) return { kind: "second-payment" };
  if (/after h_issue|expired/.test(r)) return { kind: "expired" };
  if (/too late|deadline|in time/.test(r)) return { kind: "late" };
  return { kind: "other" };
}

export type OrderState = {
  kind: OrderKind;
  /** The transaction to show with the state: the delivery, the refund, or the buyer's own commitment. */
  tx: { kind: "delivery" | "refund" | "commitment"; txid: string } | null;
  /** From this block the refund that needs no signature is valid (null until the commitment is seen). */
  refundLaterFrom: number | null;
  /** True once the buyer may send the refund later themselves (tip + 1 ≥ h_c + N, nothing settled yet). */
  selfRefund: boolean;
  /** Progress through paid, confirmed, delivering, delivered (1 to 4); null for the refund states. */
  step: number | null;
  /** The delivered items' numbers. */
  items: number[];
  /** Why a refund, for the refund states; null otherwise. */
  reason: RefundReason | null;
};

/** The state of one purchase from the sale's answer and the chain tip (null when the tip is unknown). */
export function orderState(answer: OrderAnswer | null, tip: number | null): OrderState {
  if (!answer) return { kind: "unseen", tx: null, refundLaterFrom: null, selfRefund: false, step: 1, items: [], reason: null };
  const settled = answer.state === "delivered" || answer.state === "refunded" || answer.state === "dead";
  const refundLaterOpen = !settled && tip !== null && tip + 1 >= answer.refundLaterFrom;
  const base = { refundLaterFrom: answer.refundLaterFrom, selfRefund: refundLaterOpen, items: [] as number[], reason: null };
  const commitment = { kind: "commitment" as const, txid: answer.txid };
  if (answer.state === "delivered")
    return { ...base, kind: "delivered", tx: answer.delivery ? { kind: "delivery", txid: answer.delivery } : null, step: 4, items: answer.items };
  const reason = refundReason(answer.reason);
  if (answer.state === "refunded" || answer.state === "dead")
    return { ...base, kind: "refunded", tx: answer.refund ? { kind: "refund", txid: answer.refund } : null, step: null, reason };
  if (refundLaterOpen) return { ...base, kind: "refund-later", tx: commitment, step: null, reason };
  if (answer.state === "refund-now") return { ...base, kind: "refunding", tx: commitment, step: null, reason };
  if (answer.state === "waiting") return { ...base, kind: "waiting", tx: commitment, step: 2 };
  if (answer.queue) return { ...base, kind: "queued", tx: commitment, step: answer.queue.ahead === 0 ? 3 : 2 };
  return { ...base, kind: "sending", tx: commitment, step: 3 };
}

/** A conservative, rounded wait for people: "a minute or two", "about 15 minutes", "about 2 hours". */
export function etaText(seconds: number): string {
  if (seconds <= 120) return "a minute or two";
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `about ${Math.ceil(minutes / 5) * 5} minutes`;
  const hours = Math.ceil(minutes / 30) / 2;
  return `about ${hours.toLocaleString("en-US")} hour${hours === 1 ? "" : "s"}`;
}
