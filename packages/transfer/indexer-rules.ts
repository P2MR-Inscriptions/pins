// SPDX-License-Identifier: Apache-2.0

/**
 * The indexer's own rules, copied byte for byte so the trace reads a witness and a pointer exactly as the indexer does
 * (`node/node.test.ts` checks the copies against `packages/indexer`). Browser-safe.
 */

// Copied from packages/indexer/chain.ts (leafScript).
/**
 * PINS-1 §4.2: the leaf script is the second-to-last witness item once an annex is removed,
 * and the control block, the last item, must carry leaf version 0xc0. A reserved version
 * is not a P2MR Inscription.
 */
function leafScript(witness: Uint8Array[]): Uint8Array | undefined {
  if (witness.length < 2) return undefined;
  const end = witness[witness.length - 1]?.[0] === 0x50 ? witness.length - 1 : witness.length;
  if (end < 2) return undefined;
  const control = witness[end - 1];
  if (control.length === 0 || (control[0] & 0xfe) !== 0xc0) return undefined;
  return witness[end - 2];
}
// End of copy.

// Copied from packages/indexer/pins.ts (readPointer).
function readPointer(value: Uint8Array): { ok: true; n: bigint } | { ok: false } {
  if (value.length > 8) return { ok: false };
  let n = 0n;
  for (let i = value.length - 1; i >= 0; i -= 1) n = (n << 8n) | BigInt(value[i]);
  return { ok: true, n };
}
// End of copy.

export { leafScript, readPointer };

/** The start offset of a new P2MR Inscription, as the indexer's `initialOffset` decides it. */
export function initialOffset(pointerField: Uint8Array | undefined, fallback: bigint, outputTotal: bigint): bigint {
  if (!pointerField) return fallback;
  const parsed = readPointer(pointerField);
  if (!parsed.ok || parsed.n >= outputTotal) return fallback;
  return parsed.n;
}

/** The P2MR output script shape: OP_2 followed by a 32-byte push (as `packages/indexer/address.ts` `isP2mr`). */
export function isP2mrScript(script: Uint8Array): boolean {
  return script.length === 34 && script[0] === 0x52 && script[1] === 0x20;
}
