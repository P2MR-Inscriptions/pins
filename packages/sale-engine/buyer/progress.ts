// SPDX-License-Identifier: Apache-2.0

/**
 * The sale's progress for a sale page: "X / supply sold". Pure and collection-agnostic.
 *
 * One count drives "left", the bar, the quantity picker and the sold-out state: the signer's `remaining`, what a new
 * purchase may still be promised (free items less open requests and undecided payments). Then sold = supply −
 * remaining, so the creator's reserve and delivered, held and withdrawn items all count as sold, consistently.
 * Without the signer's count (an older status), it falls back to the pool less `sold`. The bar shows full when
 * nothing is left. "Sold out" is only the signer's `soldOut` (no item is free); when nothing can be promised but items
 * are still free (open requests hold them), the sale is "reserved": full bar, not sold out.
 */
export type SaleProgress = {
  sold: number;
  total: number;
  /** Items the sale can still give. */
  left: number;
  /** 0 to 100, rounded down to one decimal, and 100 only when nothing is left. */
  percent: number;
  /** Truly sold out: no item is free. */
  soldOut: boolean;
  /** Nothing can be promised right now, but items are still free: open requests or undecided payments hold them. */
  reserved: boolean;
  /** Few items left (5% of the sale's pool or less), but not sold out. */
  almostSoldOut: boolean;
};

/** The counts of the sale's public status that the progress needs. */
export type CountStatus = { sold: number; salePieces: number; soldOut: boolean; remaining?: number | null };

/** What the sale can still give: the signer's `remaining` when known, else the pool less `sold`; 0 when sold out. */
export function leftOf(status: CountStatus | null, supply = Number.MAX_SAFE_INTEGER): number {
  if (!status || status.soldOut) return 0;
  const pool = status.salePieces > 0 ? Math.min(status.salePieces, supply) : supply;
  if (typeof status.remaining === "number" && Number.isFinite(status.remaining)) return Math.min(pool, Math.max(0, Math.floor(status.remaining)));
  return Math.max(0, pool - Math.min(Math.max(0, Math.floor(status.sold)), pool));
}

/** The progress of a sale of `supply` items from its public status (null before the first status). */
export function saleProgress(status: CountStatus | null, supply: number): SaleProgress {
  const total = supply;
  const pool = status && status.salePieces > 0 ? Math.min(status.salePieces, supply) : null;
  const left = status ? leftOf(status, supply) : supply;
  const soldOut = Boolean(status?.soldOut);
  // Nothing promisable: the bar is full either way, but only a truly sold-out sale says so.
  const noneLeft = soldOut || (status !== null && pool !== null && left === 0);
  const reserved = noneLeft && !soldOut;
  const sold = noneLeft ? total : total - left;
  const exact = total > 0 ? (sold * 100) / total : 0;
  const percent = noneLeft ? 100 : Math.min(99.9, Math.floor(exact * 10) / 10);
  return { sold, total, left, percent, soldOut, reserved, almostSoldOut: !noneLeft && left > 0 && left <= Math.max(1, Math.ceil((pool ?? supply) * 0.05)) };
}

/** The most items one purchase may ask for: the order limit, the buyer limit and what is left, and at least 1. */
export function maxQuantity(qMax: number, cap: number, left: number): number {
  return Math.max(1, Math.min(qMax, cap, left));
}
