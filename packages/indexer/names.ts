// SPDX-License-Identifier: Apache-2.0

/**
 * First-come, first-served collection names (pins-name-fcfs/1).
 *
 * A derived view over the valid collection geneses of the active chain, outside the state hash. Among the valid
 * geneses at or after the activation height, the first one in chain order (height, transaction position, envelope
 * index) whose name key equals a key K is the first claimant of K. Both collection schemas share one name space.
 *
 * The view is computed from the stored P2MR Inscriptions of the active chain, so a reorg that disconnects blocks
 * changes it exactly as a fresh index of the new chain would. It writes nothing to the database.
 */
import { CONFIRMATIONS_FINAL } from "../protocol/index.mjs";
import { decodeCbor } from "./cbor.ts";
import { keyHash, nameKey } from "./name-key.ts";
import { hasContentType, type Inscription } from "./pins.ts";
import type { Store } from "./store.ts";
import { TipCache } from "./tip-cache.ts";

export const COLLECTION_SCHEMA_1 = "pins-collection/1";
export const COLLECTION_SCHEMA_2 = "pins-collection/2";

/** The first block whose geneses can claim a name: 161,948 on mainnet, 0 on testnet4 and regtest (PINS-2 §3). */
export const NAME_ACTIVATION_HEIGHT: Record<"mainnet" | "testnet4" | "regtest", number> = {
  mainnet: 161948,
  testnet4: 0,
  regtest: 0,
};

const HEX32 = /^[0-9a-f]{64}$/;
const PRICE_KEYS = ["price_bits", "price_sources", "price_time"];
const KEYS_V1 = ["schema", "name", "supply", "first", "name_prefix", "root", "issuer", "item_type"];
const KEYS_V2 = ["schema", "name", "supply", "first", "name_prefix", "root", "issuer"];
/** The largest supply whose `supply * 32` is a safe integer. */
const MAX_SUPPLY = Math.floor(Number.MAX_SAFE_INTEGER / 32);

export type NameGenesis = {
  genesisId: string;
  name: string;
  schema: typeof COLLECTION_SCHEMA_1 | typeof COLLECTION_SCHEMA_2;
  issuer: string;
  number: number;
  height: number;
  txIndex: number;
  inscriptionIndex: number;
  /** The name key, or null when the name has no key (only White_Space). */
  key: string | null;
  keyHash: string | null;
};

export type GenesisNameStatus = "first" | "later" | "unkeyed";

function sameKeys(keys: readonly string[], want: readonly string[]): boolean {
  return keys.length === want.length && keys.every((key, index) => key === want[index]);
}

/** A reserve as the reference reader accepts it: groups of text trait_type, text value and integer count, and integer extra. */
function reserveOk(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as { groups?: unknown; extra?: unknown };
  if (!Array.isArray(record.groups) || typeof record.extra !== "number") return false;
  return record.groups.every((group) => {
    if (!group || typeof group !== "object") return false;
    const row = group as { trait_type?: unknown; value?: unknown; count?: unknown };
    return typeof row.trait_type === "string" && typeof row.value === "string" && typeof row.count === "number";
  });
}

/**
 * The valid collection genesis predicate, for both schemas. Returns the genesis without its key, or null.
 * The body is not read. A repeated key in field 5 takes its last value.
 */
export function validGenesis(item: Inscription): Omit<NameGenesis, "key" | "keyHash"> | null {
  if (!hasContentType(item, "application/json")) return null;
  if (item.flags.includes("reinscription") || item.flags.includes("opaque") || !item.metadata) return null;
  let field: Record<string, unknown>;
  try {
    const decoded = decodeCbor(item.metadata);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    field = decoded as Record<string, unknown>;
  } catch {
    return null;
  }
  const schema = field.schema;
  if (schema !== COLLECTION_SCHEMA_1 && schema !== COLLECTION_SCHEMA_2) return null;
  if (PRICE_KEYS.some((key) => field[key] !== undefined)) return null;
  const v2 = schema === COLLECTION_SCHEMA_2;
  const base = v2 ? KEYS_V2 : KEYS_V1;
  const keys = Object.keys(field);
  const withoutReserve = keys[keys.length - 1] === "reserve" ? keys.slice(0, -1) : keys;
  const withSale = withoutReserve.length === base.length + 1 && withoutReserve[withoutReserve.length - 1] === "sale_commitment";
  const declaresSale = withSale;
  if (!declaresSale && !sameKeys(withoutReserve, base)) return null;
  if (declaresSale && !sameKeys(withoutReserve.slice(0, -1), base)) return null;
  if (field.reserve !== undefined && keys[keys.length - 1] !== "reserve") return null;
  const { name, supply, first, root, issuer } = field;
  if (typeof name !== "string" || name.length === 0) return null;
  if (typeof supply !== "number" || !Number.isSafeInteger(supply) || supply < 1 || supply > MAX_SUPPLY) return null;
  if (typeof first !== "number" || !Number.isSafeInteger(first) || first < 0) return null;
  if (typeof field.name_prefix !== "string") return null;
  if (!v2 && (typeof field.item_type !== "string" || field.item_type.length === 0)) return null;
  if (typeof root !== "string" || !HEX32.test(root)) return null;
  // The reveal leaf binds the issuer (PINS-1 §4.5): leafIssuer is "" when the leaf binds no key.
  if (typeof issuer !== "string" || !HEX32.test(issuer) || issuer !== item.leafIssuer) return null;
  if (declaresSale && (typeof field.sale_commitment !== "string" || !HEX32.test(field.sale_commitment))) return null;
  if (field.reserve !== undefined && !reserveOk(field.reserve)) return null;
  return {
    genesisId: item.id,
    name,
    schema,
    issuer,
    number: item.number,
    height: item.createdHeight,
    txIndex: item.createdIndex,
    inscriptionIndex: item.n,
  };
}

function chainOrder(left: NameGenesis, right: NameGenesis): number {
  return left.height - right.height || left.txIndex - right.txIndex || left.inscriptionIndex - right.inscriptionIndex;
}

export type NameRegistry = {
  activationHeight: number;
  tip: { height: number; hash: string } | null;
  /** Every valid genesis at or after the activation height, in chain order. */
  geneses: NameGenesis[];
  byId: Map<string, NameGenesis>;
  /** Keyed geneses by key, in chain order. The first of each list is the first claimant. */
  byKey: Map<string, NameGenesis[]>;
  byKeyHash: Map<string, NameGenesis[]>;
  /** First claimants, in chain order. */
  firstClaimants: NameGenesis[];
};

export function buildRegistry(items: Iterable<Inscription>, activationHeight: number, tip: { height: number; hash: string } | null): NameRegistry {
  const geneses: NameGenesis[] = [];
  for (const item of items) {
    if (item.createdHeight < activationHeight) continue;
    const genesis = validGenesis(item);
    if (!genesis) continue;
    const key = nameKey(genesis.name);
    geneses.push({ ...genesis, key: key.length === 0 ? null : key, keyHash: key.length === 0 ? null : keyHash(key) });
  }
  geneses.sort(chainOrder);
  const byId = new Map<string, NameGenesis>();
  const byKey = new Map<string, NameGenesis[]>();
  const byKeyHash = new Map<string, NameGenesis[]>();
  const firstClaimants: NameGenesis[] = [];
  for (const genesis of geneses) {
    byId.set(genesis.genesisId, genesis);
    if (genesis.key === null || genesis.keyHash === null) continue;
    let list = byKey.get(genesis.key);
    if (!list) {
      list = [];
      byKey.set(genesis.key, list);
      byKeyHash.set(genesis.keyHash, list);
      firstClaimants.push(genesis);
    }
    list.push(genesis);
  }
  return { activationHeight, tip, geneses, byId, byKey, byKeyHash, firstClaimants };
}

/**
 * The registry of the store at its tip, computed from the stored P2MR Inscriptions. Only rows with the content type
 * `application/json` and a field 5 are read: a valid genesis has both (a row whose content type is not exactly
 * `application/json` is refused by `validGenesis`), so the result is the same as reading every row with a field 5.
 */
export function registryOf(store: Store): NameRegistry {
  const tip = store.tip();
  const activation = NAME_ACTIVATION_HEIGHT[store.indexer.network];
  const rows = store.selectInscriptions({ hasMetadata: true, contentType: "application/json" });
  return buildRegistry(rows, activation, tip ? { height: tip.height, hash: tip.hash } : null);
}

/** The tip that a kept registry belongs to: height, block hash and state hash, so a reorg to the same height is a new tip. */
export function namesTipKey(store: Store): string {
  const tip = store.tip();
  return tip ? `${tip.height}:${tip.hash}:${tip.stateHash}` : "none";
}

/** A registry kept from one request to the next while the tip stays the same. `builds` counts the computations. */
export type RegistryKeeper = {
  registry: () => Promise<NameRegistry>;
  builds: () => number;
};

/**
 * Keep the registry of `store` per tip in a `TipCache`, whose key names the height, the block hash and the state hash.
 * A new block, or a reorg to a branch of the same height, changes that key and the registry is computed again.
 */
export function registryKeeper(store: Store, cache: TipCache = new TipCache(() => namesTipKey(store))): RegistryKeeper {
  let builds = 0;
  return {
    registry: () => cache.get("names-registry", () => {
      builds += 1;
      return registryOf(store);
    }),
    builds: () => builds,
  };
}

export function statusOf(registry: NameRegistry, genesis: NameGenesis): GenesisNameStatus {
  if (genesis.key === null) return "unkeyed";
  return registry.byKey.get(genesis.key)?.[0] === genesis ? "first" : "later";
}

export function confirmationsOf(registry: NameRegistry, genesis: NameGenesis): number {
  if (!registry.tip) return 0;
  return Math.max(0, registry.tip.height - genesis.height + 1);
}

export function isFinal(confirmations: number): boolean {
  return confirmations >= CONFIRMATIONS_FINAL;
}
