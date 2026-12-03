// SPDX-License-Identifier: Apache-2.0

/**
 * The plan of a `pins-collection/2` collection as a folder (PINS-5 §5.4, §6.1).
 *
 * A plan file holds every reveal as hex, and a signed reveal carries its items in its witness, so one file
 * for a large collection is several times the size of its items and cannot be read back as one string.
 * A plan folder holds instead:
 *
 *   plan.json             the manifest: every transaction without its witness, and the digest and the
 *                         length of each reveal leaf, never the leaf itself;
 *   tx/fanout-<k>.tx      in a signed plan, the signed fan-out k, as raw bytes;
 *   tx/reveal-<n>.tx      in a signed plan, the signed reveal n, as raw bytes.
 *
 * Every step rebuilds the reveal leaves from the collection folder one reveal at a time, and reads the
 * signed transactions one at a time, so what a step holds is the manifest and one reveal, whatever the size
 * of the collection.
 *
 * Fan-outs. Each reveal spends one output of a fan-out. When one fan-out cannot hold an output for every
 * reveal within the standard weight (about 9,200 reveals), the plan has a chain of fan-outs: each pays some
 * reveals, and its last output pays the next fan-out at the funding address. The last fan-out pays the
 * change. When one fan-out is enough, the plan has one, with the same bytes as the fan-out `buildPlan` makes
 * for the same reveals.
 */


export { MANIFEST, PLAN_DIR_FORMAT, txidOfRaw } from "./plan-dir-format.ts";
export type { DirFanout, DirReveal, PlanDir, PlanDirInput } from "./plan-dir-format.ts";
export { buildPlanDir } from "./plan-dir-build.ts";
export { fanoutFile, manifestDifference, readPlanDir, readSigned, requiredBitsDir, revealFile, writeAtomic, writePlanDir } from "./plan-dir-files.ts";
export { SignerPool, signPlanDir } from "./plan-dir-sign.ts";
export type { SignDirOptions } from "./plan-dir-sign.ts";
export { broadcastOrder, indexerReplayV2, readBackV2, signedReplay, unsignedReplay, weightChecksDir } from "./plan-dir-check.ts";
export type { ReplayTx } from "./plan-dir-check.ts";
export { BROADCAST_WINDOW_BYTES, broadcastPlanDir } from "./plan-dir-broadcast.ts";
export type { BroadcastDirOptions } from "./plan-dir-broadcast.ts";
