// SPDX-License-Identifier: Apache-2.0

/**
 * The files of a plan folder: the manifest, the signed transactions, and how two manifests compare.
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST, PLAN_DIR_FORMAT, sha256, type PlanDir } from "./plan-dir-format.ts";

/** What the plan spends from the funding output: every fan-out fee and every commit output. */
export function requiredBitsDir(plan: Pick<PlanDir, "fanouts" | "reveals">): bigint {
  return plan.reveals.reduce((sum, reveal) => sum + BigInt(reveal.commitValue), 0n) + plan.fanouts.reduce((sum, fanout) => sum + BigInt(fanout.fee), 0n);
}

/** The fields of a manifest that do not depend on signing. */
function unsignedView(plan: PlanDir): PlanDir {
  return {
    ...plan,
    signed: false,
    fanouts: plan.fanouts.map(({ signedSha256: _s, ...fanout }) => fanout),
    reveals: plan.reveals.map(({ signedSha256: _s, ...reveal }) => reveal),
  };
}

/** The first place two manifests differ, for a message, or null when they are the same. */
export function manifestDifference(left: PlanDir, right: PlanDir): string | null {
  const a = unsignedView(left);
  const b = unsignedView(right);
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof PlanDir>) {
    if (key === "fanouts" || key === "reveals") continue;
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return key;
  }
  for (const key of ["fanouts", "reveals"] as const) {
    if (a[key].length !== b[key].length) return `${key}: ${a[key].length}, not ${b[key].length}`;
    for (let index = 0; index < a[key].length; index++) {
      const x = a[key][index] as Record<string, unknown>;
      const y = b[key][index] as Record<string, unknown>;
      for (const field of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (JSON.stringify(x[field]) !== JSON.stringify(y[field])) return `${key === "fanouts" ? "fan-out" : "reveal"} ${index} ${field}`;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- files

/** Write a file whole or not at all: a temporary file, flushed, then renamed over the name. */
export function writeAtomic(path: string, data: Uint8Array | string): void {
  const temp = `${path}.tmp`;
  const fd = openSync(temp, "w");
  try {
    const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(fd, buffer, offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

export const fanoutFile = (dir: string, index: number): string => join(dir, "tx", `fanout-${String(index).padStart(4, "0")}.tx`);
export const revealFile = (dir: string, index: number): string => join(dir, "tx", `reveal-${String(index).padStart(5, "0")}.tx`);

/** Write the manifest of an unsigned plan into a new or empty folder. */
export function writePlanDir(dir: string, plan: PlanDir): void {
  if (existsSync(dir)) {
    if (readdirSync(dir).length > 0) throw new Error(`${dir} is not empty: a plan is written into a new or empty folder`);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  writeAtomic(join(dir, MANIFEST), `${JSON.stringify(plan)}\n`);
}

/** The manifest of a plan folder. Refuses a path that is a plan file, or a folder that is not a plan. */
export function readPlanDir(dir: string): PlanDir {
  const path = join(dir, MANIFEST);
  if (!existsSync(path)) throw new Error(`${dir} is not a plan folder: it has no ${MANIFEST}`);
  const plan = JSON.parse(readFileSync(path, "utf8")) as PlanDir;
  if (plan.format !== PLAN_DIR_FORMAT) throw new Error(`${path} is not a ${PLAN_DIR_FORMAT} manifest`);
  if (!Array.isArray(plan.fanouts) || !Array.isArray(plan.reveals) || plan.fanouts.length === 0 || plan.reveals.length === 0) throw new Error(`${path} has no fan-out or no reveal`);
  return plan;
}

/** A signed transaction of a signed plan folder, read now and checked against the digest in the manifest. */
export function readSigned(dir: string, kind: "fanout" | "reveal", index: number, expectedSha256: string | undefined): Uint8Array {
  const path = kind === "fanout" ? fanoutFile(dir, index) : revealFile(dir, index);
  if (!existsSync(path)) throw new Error(`${path} is missing`);
  const raw = new Uint8Array(readFileSync(path));
  if (expectedSha256 === undefined || sha256(raw) !== expectedSha256) throw new Error(`${path} is not the file the signed manifest names`);
  return raw;
}

// ---------------------------------------------------------------- sign
