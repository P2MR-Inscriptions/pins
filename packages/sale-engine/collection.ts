// SPDX-License-Identifier: Apache-2.0

/**
 * What the sale engine needs to know about one collection's sale, and nothing else. A creator writes it once, as a
 * JSON file (see docs/CONFIG.md), and every tool of the engine reads the same file:
 *
 *  {
 *   "itemName": "Example Items",
 *   "orderDigestTag": "example-items/sale-order/1",
 *   "parameters": { "PAD": 3000, "d": 2, "N": 1440, "M": 12, "B": 30, "E": 30, "q_max": 21, "cap": 21 }
 *  }
 *
 * `parameters` may be left out, or given in part: what is missing comes from DEFAULT_SALE_PARAMETERS. The file is
 * validated as a whole and any problem stops the tool before it does anything.
 */
import { readFileSync } from "node:fs";
import { envName } from "./signer/env.ts";

/** The procedure-2 parameters of PINS-6 §6.2.2, as the creator chooses them (PAD in bits). */
export type SaleParameters = { PAD: number; d: number; N: number; M: number; B: number; E: number; q_max: number; cap: number | null };

export type SaleCollectionConfig = {
  /** What buyer-facing refusals call the items, e.g. "Example Items". */
  itemName: string;
  /**
   * The domain tag of the item-order digest. Pick a tag of your own (name/sale-order/version) and never change it
   * once the order is made: every order digest depends on it.
   */
  orderDigestTag: string;
  /** The procedure-2 parameters (PINS-6 §6.2.2). */
  parameters: SaleParameters;
};

/**
 * Reviewed defaults for a sale signed by one low-end signer host: a refund window N of 1,440 blocks (about a day),
 * a fee buffer B and a delivery tier spacing E of 30, M 12, d 2, a padding of 3,000 bits, and at most 21 items per
 * order and per buyer. A larger or faster collection may need other values; docs/CONFIG.md explains each one.
 */
export const DEFAULT_SALE_PARAMETERS: SaleParameters = Object.freeze({ PAD: 3_000, d: 2, N: 1_440, M: 12, B: 30, E: 30, q_max: 21, cap: 21 });

const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

/** Every problem of a collection config, in words; empty when it is valid. */
export function collectionProblems(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return ["the collection config must be a JSON object"];
  const config = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const key of Object.keys(config))
    if (!["itemName", "orderDigestTag", "parameters"].includes(key)) problems.push(`unknown setting "${key}"`);
  if (typeof config.itemName !== "string" || config.itemName.trim() === "" || config.itemName.length > 64)
    problems.push("itemName must be a name of 1 to 64 characters");
  if (typeof config.orderDigestTag !== "string" || !/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){1,3}$/.test(config.orderDigestTag))
    problems.push('orderDigestTag must look like "name/sale-order/1" (lowercase letters, digits, ".", "_", "-", 2 to 4 parts)');
  const parameters = config.parameters;
  if (parameters !== undefined) {
    if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) problems.push("parameters must be an object");
    else {
      const p = parameters as Record<string, unknown>;
      for (const key of Object.keys(p))
        if (!(key in DEFAULT_SALE_PARAMETERS)) problems.push(`unknown parameter "${key}"`);
      if (p.PAD !== undefined && !isInt(p.PAD, 0, 1_000_000_000)) problems.push("PAD must be a whole number of bits");
      for (const key of ["d", "N", "M", "B", "E"] as const)
        if (p[key] !== undefined && !isInt(p[key], 1, 65_535)) problems.push(`${key} must be an integer of 1 to 65,535`);
      if (p.q_max !== undefined && !isInt(p.q_max, 1, 10_000)) problems.push("q_max must be an integer of 1 to 10,000");
      if (p.cap !== undefined && p.cap !== null && !isInt(p.cap, 1, 1_000_000)) problems.push("cap must be a positive integer or null");
    }
  }
  return problems;
}

/** A validated collection config, with the default parameters filled in. Throws with every problem at once. */
export function collectionConfig(value: unknown): SaleCollectionConfig {
  const problems = collectionProblems(value);
  if (problems.length > 0) throw new Error(`the collection config is not valid: ${problems.join("; ")}`);
  const config = value as { itemName: string; orderDigestTag: string; parameters?: Partial<SaleParameters> };
  return {
    itemName: config.itemName.trim(),
    orderDigestTag: config.orderDigestTag,
    parameters: { ...DEFAULT_SALE_PARAMETERS, ...(config.parameters ?? {}) },
  };
}

/** Read and validate a collection config file. */
export function loadCollectionConfig(path: string): SaleCollectionConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : "cannot be read"}`, { cause: error });
  }
  return collectionConfig(parsed);
}

// ---------------------------------------------------------------------------------------------------------------
// The collection of this process

let active: SaleCollectionConfig | null = null;

/**
 * Give this process its collection config directly. A site that keeps its config in code calls this in its own
 * entry point before it imports signer/main.ts or signer/cli.ts; otherwise they read the file named by
 * <NAMESPACE>_SALE_COLLECTION.
 */
export function setCollection(config: SaleCollectionConfig): void {
  active = collectionConfig(config);
}

/** The collection config of this process: the one given with setCollection, or the file named in the environment. */
export function activeCollection(env: Record<string, string | undefined>): SaleCollectionConfig {
  if (active) return active;
  const file = env[envName("SALE_COLLECTION")]?.trim();
  if (!file) throw new Error(`${envName("SALE_COLLECTION")} must name the collection config file (docs/CONFIG.md)`);
  active = loadCollectionConfig(file);
  return active;
}
