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
 * validated as a whole and any problem stops the tool before it does anything. Besides the ranges of the format, the
 * parameters must meet the safety floors of SAFETY_FLOORS (docs/CONFIG.md says why each one is there); `cap: null`
 * (no per-buyer limit) is accepted only with an `uncappedReason` that says why.
 */
import { readFileSync } from "node:fs";
import { envName } from "./signer/env.ts";

/** The procedure-2 parameters of PINS-6 §6.2.2, as the creator chooses them (PAD in bits). */
export type SaleParameters = { PAD: number; d: number; N: number; M: number; B: number; E: number; q_max: number; cap: number | null };

export type SaleCollectionConfig = {
  /** What buyer-facing refusals call the items, e.g. "Example Items". */
  itemName: string;
  /** Required when `parameters.cap` is null: why this sale has no per-buyer limit. */
  uncappedReason?: string;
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

/**
 * The safety floors of the parameters. The format allows smaller values, but a sale below these floors puts the
 * creator's items or the buyers' wait at risk (docs/CONFIG.md, "Safety floors"). The defaults meet every floor with
 * room to spare.
 *  - d >= 2: confirmations before items are assigned; one confirmation lets a one-block reorganization undo a payment
 *    after its items were delivered.
 *  - N >= 144: the refund delay (about a day at 144; PINS-6 suggests 144). Shorter leaves too little time to deliver.
 *  - M >= 6: the margin before the refund-later deadline, so a delivery cannot race the buyer's own refund.
 *  - B >= 3: blocks between delivery fee tiers (PINS-6 suggests 3).
 *  - E >= 6: the lifetime of a template, long enough for a buyer's payment to confirm.
 *  - PAD >= 2,855: the padding output must not be dust.
 *  - q_max <= cap: one purchase may not ask for more than one buyer may get.
 */
export const SAFETY_FLOORS = Object.freeze({ d: 2, N: 144, M: 6, B: 3, E: 6, PAD: 2_855 });

const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const own = (object: object, key: string): boolean => Object.hasOwn(object, key);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Printable text only: no control, format (bidirectional) or line-break characters. */
const PRINTABLE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
const DIGEST_TAG = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){1,3}$/;

/**
 * Every problem of a set of parameters, in words; empty when they are valid. `partial` parameters (a collection
 * config's) are checked with the defaults filled in, so the floors and the cross rules apply to what the sale uses.
 */
export function parameterProblems(value: unknown, uncappedReason?: unknown): string[] {
  if (!isObject(value)) return ["parameters must be an object"];
  const problems: string[] = [];
  for (const key of Object.keys(value)) if (!own(DEFAULT_SALE_PARAMETERS, key)) problems.push(`unknown parameter "${key}"`);
  // A JSON "__proto__" key is an own key of the parsed object; Object.keys lists it, so it is refused above.
  const p = { ...DEFAULT_SALE_PARAMETERS } as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_SALE_PARAMETERS)) if (own(value, key)) p[key] = value[key];
  if (!isInt(p.PAD, 0, 1_000_000_000)) problems.push("PAD must be a whole number of bits");
  for (const key of ["d", "N", "M", "B", "E"] as const) if (!isInt(p[key], 1, 65_535)) problems.push(`${key} must be an integer of 1 to 65,535`);
  if (!isInt(p.q_max, 1, 10_000)) problems.push("q_max must be an integer of 1 to 10,000");
  if (p.cap !== null && !isInt(p.cap, 1, 1_000_000)) problems.push("cap must be a positive integer or null");
  if (problems.length > 0) return problems;
  for (const key of ["d", "N", "M", "B", "E", "PAD"] as const)
    if ((p[key] as number) < SAFETY_FLOORS[key]) problems.push(`${key} is ${p[key]}, below its safety floor of ${SAFETY_FLOORS[key]} (docs/CONFIG.md)`);
  if ((p.E as number) >= (p.N as number)) problems.push("E must be smaller than N");
  if (p.cap === null) {
    if (typeof uncappedReason !== "string" || uncappedReason.trim() === "")
      problems.push("cap is null (no per-buyer limit): set uncappedReason to say why, or give cap a number");
  } else if ((p.q_max as number) > (p.cap as number)) problems.push("q_max must not be larger than cap");
  return problems;
}

/** Every problem of a collection config, in words; empty when it is valid. */
export function collectionProblems(value: unknown): string[] {
  if (!isObject(value)) return ["the collection config must be a JSON object"];
  const config = value;
  const problems: string[] = [];
  for (const key of Object.keys(config))
    if (!["itemName", "orderDigestTag", "parameters", "uncappedReason"].includes(key)) problems.push(`unknown setting "${key}"`);
  const name = own(config, "itemName") ? config.itemName : undefined;
  if (typeof name !== "string" || name.trim() === "" || name.length > 64 || !PRINTABLE.test(name))
    problems.push("itemName must be a name of 1 to 64 printable characters (no line breaks or control characters)");
  const tag = own(config, "orderDigestTag") ? config.orderDigestTag : undefined;
  if (typeof tag !== "string" || tag.length > 128 || !DIGEST_TAG.test(tag))
    problems.push('orderDigestTag must look like "name/sale-order/1" (lowercase letters, digits, ".", "_", "-", 2 to 4 parts, at most 128 characters)');
  const reason = own(config, "uncappedReason") ? config.uncappedReason : undefined;
  if (reason !== undefined && (typeof reason !== "string" || reason.length > 500 || !PRINTABLE.test(reason)))
    problems.push("uncappedReason must be printable text of at most 500 characters");
  problems.push(...parameterProblems(own(config, "parameters") ? config.parameters : {}, reason));
  return problems;
}

/** Validated parameters (missing ones from the defaults). Throws with every problem at once. */
export function saleParameters(value: unknown, uncappedReason?: string): SaleParameters {
  const problems = parameterProblems(value, uncappedReason);
  if (problems.length > 0) throw new Error(`the parameters are not valid: ${problems.join("; ")}`);
  const v = value as Record<string, unknown>;
  const out = { ...DEFAULT_SALE_PARAMETERS } as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_SALE_PARAMETERS)) if (own(v, key)) out[key] = v[key];
  return out as SaleParameters;
}

/** Read and validate a `--params` file: the same rules as a collection config's parameters. */
export function loadParameters(path: string): SaleParameters {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : "cannot be read"}`, { cause: error });
  }
  try {
    return saleParameters(parsed);
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** A validated collection config, with the default parameters filled in. Throws with every problem at once. */
export function collectionConfig(value: unknown): SaleCollectionConfig {
  const problems = collectionProblems(value);
  if (problems.length > 0) throw new Error(`the collection config is not valid: ${problems.join("; ")}`);
  const config = value as { itemName: string; orderDigestTag: string; parameters?: Partial<SaleParameters>; uncappedReason?: string };
  return {
    itemName: config.itemName.trim(),
    orderDigestTag: config.orderDigestTag,
    ...(config.uncappedReason === undefined ? {} : { uncappedReason: config.uncappedReason }),
    parameters: saleParameters(config.parameters ?? {}, config.uncappedReason),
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
