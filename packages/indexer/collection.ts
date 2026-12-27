// SPDX-License-Identifier: Apache-2.0

/**
 * Collection view over a PINS indexer. Authenticity is PINS-5 §9.
 * The sale stays closed until a wallet can complete a pre-signed offer.
 * An online sale key is not read and not required.
 */
import { createHash } from "node:crypto";
import { COLLECTION_SCHEMA_V2, LAUNCH_PRICE_SCHEMA, priceBody } from "../inscriber/price.ts";
import { parsePrice, type PriceRecord } from "../inscriber/preflight.ts";
import { CONFIRMATIONS_FINAL } from "../protocol/index.mjs";
import { leafFromDigests, leafFromDigestsV2, leafListRoot } from "../protocol/merkle.mjs";
import { decodeCbor } from "./cbor.ts";
import { MAX_PAGE_LIMIT } from "./paging.ts";
import { contentTypeBytes, hasContentType, type Indexer, type Inscription } from "./pins.ts";

/** Field 5 schema texts of the records the indexer reads, defined once (PINS-5 §6, §8.5 and §7). The collection and price schemas are settings of the indexer. */
export const LEAFLIST_SCHEMA = "pins-leaflist/1";
export const SALE_REVEAL_SCHEMA = "pins-sale-reveal/1";
export const CLOSE_SCHEMA = "pins-close/1";

type ReserveModule = {
  selectReserve: (
    pieces: { id: number; attributes: { trait_type: string; value: string }[] }[],
    seed: Buffer,
    options?: { groups?: { trait_type: string; value: string; count: number }[]; extra?: number },
  ) => { reserve: number[]; sale: number[] };
  saleOrder: (ids: number[], mixedSeed: Buffer) => number[];
  saleSeed: (secret: Buffer, blockHash: Buffer) => Buffer;
};

async function reserveModule(): Promise<ReserveModule> {
  const specifier = "../protocol/reserve.mjs";
  return (await import(specifier)) as ReserveModule;
}

/**
 * The earliest valid price P2MR Inscription wins. A later one, even from the same issuer, is ignored.
 * Invalid field 5, the wrong genesis id, or any other signer is skipped.
 * `priceSchema` is the launch text unless the indexer was started with a rehearsal schema.
 */
export function firstValidPrice(
  items: readonly Inscription[],
  genesisId: string,
  issuer: string,
  priceSchema: string = LAUNCH_PRICE_SCHEMA,
): { id: string; price: PriceRecord } | null {
  const body = priceBody(priceSchema);
  const bodyDigest = createHash("sha256").update(body).digest("hex");
  const ordered = items
    .filter((item) => item.leafIssuer === issuer && !item.flags.includes("reinscription") && !item.flags.includes("opaque"))
    .sort((left, right) => left.createdHeight - right.createdHeight || left.createdIndex - right.createdIndex || left.n - right.n);
  for (const item of ordered) {
    if (!item.metadata) continue;
    let decoded: unknown;
    try {
      decoded = decodeCbor(item.metadata);
    } catch {
      continue;
    }
    // The body is the expected text when its length and its SHA-256 are the text's: no body is loaded to ask.
    if (!hasContentType(item, "text/plain") || item.bodyLength !== body.length || item.bodySha256 !== bodyDigest) continue;
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) continue;
    const record = decoded as Record<string, unknown>;
    if (record.schema !== priceSchema || record.genesis !== genesisId) continue;
    try {
      return { id: item.id, price: parsePrice(record) };
    } catch {
      continue;
    }
  }
  return null;
}

const PRICE_KEYS = ["price_bits", "price_sources", "price_time"] as const;

function carriesPrice(record: Record<string, unknown> | null | undefined): boolean {
  return Boolean(record && PRICE_KEYS.some((key) => record[key] !== undefined));
}

function readReserve(value: unknown): ReserveDecl {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("genesis reserve must be an object");
  const record = value as { groups?: unknown; extra?: unknown };
  if (!Array.isArray(record.groups) || typeof record.extra !== "number") throw new Error("genesis reserve must declare groups and extra");
  const groups = record.groups.map((group) => {
    if (!group || typeof group !== "object") throw new Error("genesis reserve group is not an object");
    const row = group as { trait_type?: unknown; value?: unknown; count?: unknown };
    if (typeof row.trait_type !== "string" || typeof row.value !== "string" || typeof row.count !== "number") {
      throw new Error("genesis reserve group must have trait_type, value, and count");
    }
    return { trait_type: row.trait_type, value: row.value, count: row.count };
  });
  return { groups, extra: record.extra };
}

export type CollectionProfile = {
  name: string;
  namePrefix: string;
  supply: number;
  first: number;
  itemType: string;
  root: string;
  reserveGroups: { trait_type: string; value: string; count: number }[];
  reserveExtra: number;
  reserveCount: number;
};

function matchesProfile(genesis: Genesis, profile: CollectionProfile | null | undefined): boolean {
  // A profile with no reserve groups is one with no sale. It configures no reserve.
  if (!profile || profile.reserveGroups.length === 0) return false;
  return genesis.name === profile.name
    && genesis.supply === profile.supply
    && genesis.first === profile.first
    && genesis.namePrefix === profile.namePrefix
    && genesis.itemType === profile.itemType
    && genesis.root === profile.root;
}

export type PieceStatus = "reserve" | "sale" | "unassigned";

export type CollectionView = {
  status: "absent" | "present";
  sale: "waiting_for_wallet";
  saleNote: string;
  genesisId?: string;
  name?: string;
  supply?: number;
  first?: number;
  namePrefix?: string;
  root?: string;
  issuer?: string;
  itemType?: string;
  /** Set only for a pins-collection/2 genesis (PINS-5 §3.1), which has no `itemType`: each piece has its own `contentType`. */
  schema?: string;
  leafListId?: string;
  /** The closing P2MR Inscription of PINS-5 §7. Items inscribed after it are not authentic. */
  closingId?: string;
  seedRevealed?: boolean;
  reserveMode?: "configured" | "declared" | "none";
  reserveVerified?: boolean | null;
  /** Set when reserve selection throws or the selected count is not the declared count. */
  reserveReason?: string;
  /** `pending` until the block at genesis height + 6 is indexed and has 6 confirmations. `failed` when reserve selection throws. */
  orderStatus?: "none" | "pending" | "ready" | "failed";
  orderPendingReason?: string;
  orderBlockHeight?: number;
  /** Display hash of that block. The mix uses the reversed internal bytes. */
  orderBlockHash?: string;
  order?: number[] | null;
  orderVerified?: boolean | null;
  /**
   * `none` when the genesis declares no sale: no price P2MR Inscription is read. Otherwise `pending` until the
   * first valid price P2MR Inscription by the genesis issuer, then `ready`. Later ones are ignored.
   */
  priceStatus?: "none" | "pending" | "ready";
  priceId?: string;
  priceBits?: number;
  priceSources?: string[];
  priceTime?: string;
  pieces?: PieceView[];
};

/**
 * Location as JSON. A `Uint8Array` script becomes `{"0":82,"1":32,…}` under
 * `JSON.stringify`. Callers that leave the indexer see lowercase hex instead.
 */
export type PublicLocation =
  | { state: "located"; txid: string; vout: number; offset: string; script: string }
  | { state: "unbound" }
  | { state: "burned" }
  | { state: "lost" };

/** Hex script and decimal offset. `null` when the piece has no P2MR Inscription yet. */
export function publicLocation(location: Inscription["location"] | null): PublicLocation | null {
  if (!location) return null;
  if (location.state !== "located") return { state: location.state };
  return {
    state: "located",
    txid: location.txid,
    vout: location.vout,
    offset: location.offset.toString(),
    script: Buffer.from(location.script).toString("hex"),
  };
}

export type PieceView = {
  number: number;
  inscriptionId: string | null;
  authentic: boolean;
  reason: string;
  status: PieceStatus;
  location: PublicLocation | null;
  ownerAddress: string;
  /** Output script that holds the piece, lowercase hex. Empty when there is no owner. */
  ownerScript: string;
  confirmations: number;
  final: boolean;
  /** Pieces of a pins-collection/2 genesis only: the content type of the authentic P2MR Inscription, as display text. */
  contentType?: string;
};

type ReserveDecl = { groups: { trait_type: string; value: string; count: number }[]; extra: number };

type Genesis = {
  inscription: Inscription;
  name: string;
  supply: number;
  first: number;
  namePrefix: string;
  root: string;
  issuer: string;
  itemType: string;
  saleCommitment: string;
  reserve?: ReserveDecl;
  /** 2 for a pins-collection/2 genesis (PINS-5 §3.1). Absent for pins-collection/1. */
  version?: 2;
};

export type ChainCursor = {
  tipHeight: number;
  /** Display block hash, or null when that height is not in the index. */
  blockHash: (height: number) => string | null;
};

/** PINS-5 §8.2: internal header hash, not the reversed display hex. */
export function internalBlockHash(displayHex: string): Buffer {
  const raw = Buffer.from(displayHex, "hex");
  if (raw.length !== 32) throw new Error("block hash must be 32 bytes");
  return Buffer.from(raw).reverse();
}

const SALE_NOTE = "The sale waits until Qbit Wallet can complete a pre-signed SIGHASH 0x83 offer. No online sale key is used.";

function sha256(bytes: Uint8Array): Buffer {
  return createHash("sha256").update(bytes).digest();
}

const HEX32 = /^[0-9a-f]{64}$/;
/** The keys every genesis has, in order. `sale_commitment` and then `reserve` may follow, each optional. */
const GENESIS_KEYS = ["schema", "name", "supply", "first", "name_prefix", "root", "issuer", "item_type"];
const GENESIS_KEYS_WITH_SALE = [...GENESIS_KEYS, "sale_commitment"];


/** The keys of a pins-collection/2 genesis, in order (PINS-5 §3.1): those of pins-collection/1 without `item_type`. */
const GENESIS_KEYS_V2 = ["schema", "name", "supply", "first", "name_prefix", "root", "issuer"];
const GENESIS_KEYS_V2_WITH_SALE = [...GENESIS_KEYS_V2, "sale_commitment"];

/**
 * Genesis parameters come only from field 5. A JSON body, earlier or not, is not a source.
 * The base keys come first, in order. `sale_commitment` is optional, and so is `reserve`,
 * which comes last. A genesis without `sale_commitment` declares no sale. The issuer text must
 * be the reveal key.
 *
 * pins-collection/1 (and a rehearsal schema): eight base keys, ending with a non-empty `item_type`.
 * pins-collection/2 (PINS-5 §3.1): the seven base keys without `item_type`; a map with one is not a
 * pins-collection/2 genesis, and a pins-collection/1 genesis is never read under that schema.
 */
function genesisOf(indexer: Indexer): Genesis | null {
  const v2 = indexer.collectionSchema === COLLECTION_SCHEMA_V2;
  const baseKeys = v2 ? GENESIS_KEYS_V2 : GENESIS_KEYS;
  const saleKeys = v2 ? GENESIS_KEYS_V2_WITH_SALE : GENESIS_KEYS_WITH_SALE;
  const found = indexer.select({ hasMetadata: true, contentType: "application/json", order: "created" })
    .filter((item) => hasContentType(item, "application/json"));
  for (const item of found) {
    if (indexer.genesisId && item.id !== indexer.genesisId) continue;
    if (item.flags.includes("reinscription") || item.flags.includes("opaque") || !item.metadata) continue;
    let field: Record<string, unknown>;
    try {
      const decoded = decodeCbor(item.metadata);
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) continue;
      field = decoded as Record<string, unknown>;
    } catch {
      continue;
    }
    if (field.schema !== indexer.collectionSchema || carriesPrice(field)) continue;
    const keys = Object.keys(field);
    const withoutReserve = keys.filter((key) => key !== "reserve").join(",");
    const declaresSale = withoutReserve === saleKeys.join(",");
    if (!declaresSale && withoutReserve !== baseKeys.join(",")) continue;
    if (field.reserve !== undefined && keys[keys.length - 1] !== "reserve") continue;
    const { name, supply, first, root, issuer } = field;
    const namePrefix = field.name_prefix;
    const itemType = v2 ? "" : field.item_type;
    if (typeof name !== "string" || name.length === 0) continue;
    if (typeof supply !== "number" || !Number.isSafeInteger(supply) || supply < 1 || !Number.isSafeInteger(supply * 32)) continue;
    if (typeof first !== "number" || !Number.isSafeInteger(first) || first < 0) continue;
    if (typeof namePrefix !== "string") continue;
    if (!v2 && (typeof itemType !== "string" || itemType.length === 0)) continue;
    if (typeof root !== "string" || !HEX32.test(root)) continue;
    if (typeof issuer !== "string" || !HEX32.test(issuer) || issuer !== item.leafIssuer) continue;
    let saleCommitment = "";
    if (declaresSale) {
      if (typeof field.sale_commitment !== "string" || !HEX32.test(field.sale_commitment)) continue;
      saleCommitment = field.sale_commitment;
    }
    let reserve: ReserveDecl | undefined;
    if (field.reserve !== undefined) {
      try {
        reserve = readReserve(field.reserve);
      } catch {
        continue;
      }
    }
    return {
      inscription: item,
      name,
      supply,
      first,
      namePrefix,
      root,
      issuer,
      itemType: itemType as string,
      saleCommitment,
      reserve,
      ...(v2 ? { version: 2 as const } : {}),
    };
  }
  return null;
}

/**
 * The reference inscriber writes the leaf list with no field 5. A list is accepted when
 * it shares the genesis transaction and issuer, has `supply * 32` bytes, and those
 * leaves fold to `root`. Field 5, when present, must be `pins-leaflist/1` with that
 * root as 32 bytes. A wrong field 5 drops that candidate.
 */
function leafListOf(indexer: Indexer, genesis: Genesis): Inscription | undefined {
  const want = genesis.supply * 32;
  const candidates = indexer.select({ txid: genesis.inscription.txid, leafIssuer: genesis.issuer, order: "created" })
    .filter((item) => item !== genesis.inscription
      && hasContentType(item, "application/octet-stream")
      && item.bodyLength === want
      && !item.flags.includes("reinscription")
      && !item.flags.includes("opaque"));
  for (const item of candidates) {
    if (item.metadata) {
      let decoded: Record<string, unknown>;
      try {
        const value = decodeCbor(item.metadata);
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        decoded = value as Record<string, unknown>;
      } catch {
        continue;
      }
      if (Object.keys(decoded).join(",") !== "schema,root" || decoded.schema !== LEAFLIST_SCHEMA) continue;
      const root = decoded.root;
      if (!(root instanceof Uint8Array) || root.length !== 32 || Buffer.from(root).toString("hex") !== genesis.root) continue;
    }
    const body = indexer.bodyOf(item.id);
    if (!body || leafListRoot(body) !== genesis.root) continue;
    return item;
  }
  return undefined;
}

/** Field 5 of a P2MR Inscription that is not a reinscription or opaque, as a map. Other values are not records of the collection. */
function recordOf(item: Inscription): Record<string, unknown> | null {
  if (!item.metadata || item.flags.includes("reinscription") || item.flags.includes("opaque")) return null;
  try {
    const decoded = decodeCbor(item.metadata);
    return isRecord(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * The issuer's P2MR Inscriptions after the genesis, in chain order. In a store this reads and parses every item of the
 * collection, so a view asks for it once and each of its parts uses that one list.
 */
function issuedAfter(indexer: Indexer, genesis: Genesis): Inscription[] {
  return indexer.select({
    leafIssuer: genesis.issuer,
    after: { createdHeight: genesis.inscription.createdHeight, createdIndex: genesis.inscription.createdIndex, n: genesis.inscription.n },
    order: "created",
  });
}

/** Those whose field 5 is a map of three keys (`0xa3`). */
function recordCandidates(issued: readonly Inscription[]): Inscription[] {
  return issued.filter((item) => item.metadata?.[0] === 0xa3);
}

function bytes32(value: unknown): Buffer | null {
  return value instanceof Uint8Array && value.length === 32 ? Buffer.from(value) : null;
}

/**
 * PINS-5 §8.5: the sale reveal is signed by the issuer key, comes after the genesis, and has
 * field 5 `{ schema: "pins-sale-reveal/1", root, sale_secret }` with `root` the genesis root
 * and `SHA256(sale_secret)` equal to `sale_commitment`. The first one in chain order counts.
 */
function saleRevealOf(records: readonly Inscription[], genesis: Genesis): { inscription: Inscription; secret: Buffer } | null {
  if (!genesis.saleCommitment) return null;
  for (const item of records) {
    const record = recordOf(item);
    if (!record || Object.keys(record).join(",") !== "schema,root,sale_secret" || record.schema !== SALE_REVEAL_SCHEMA) continue;
    const root = bytes32(record.root);
    const secret = bytes32(record.sale_secret);
    if (!root || root.toString("hex") !== genesis.root || !secret || sha256(secret).toString("hex") !== genesis.saleCommitment) continue;
    return { inscription: item, secret };
  }
  return null;
}

/**
 * PINS-5 §7: the closing P2MR Inscription is signed by the issuer key, comes after the genesis, and
 * has field 5 `{ schema: "pins-close/1", root, count }` with `root` the genesis root and `count`
 * the supply. The first one in chain order counts. No P2MR Inscription after it is an item.
 */
function closingOf(records: readonly Inscription[], genesis: Genesis): Inscription | null {
  for (const item of records) {
    const record = recordOf(item);
    if (!record || Object.keys(record).join(",") !== "schema,root,count" || record.schema !== CLOSE_SCHEMA) continue;
    const root = bytes32(record.root);
    if (!root || root.toString("hex") !== genesis.root || record.count !== genesis.supply) continue;
    return item;
  }
  return null;
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type Trait = { trait_type: string; value: string };

function isTrait(value: unknown): value is Trait {
  return isRecord(value) && typeof value.trait_type === "string" && typeof value.value === "string";
}

/**
 * Field 5 can come from any P2MR Inscription, so each value is checked before it is used.
 * PINS-5 §9 rule 4 needs a text `meta.name`, and PINS-4 §3 gives attributes as text pairs.
 * A P2MR Inscription without them is not an item of the collection and affects no other one.
 */
function metaOf(item: Inscription): { name?: string; attributes?: Trait[]; traits: Trait[] } | null {
  if (!item.metadata) return null;
  let decoded: unknown;
  try {
    decoded = decodeCbor(item.metadata);
  } catch {
    return null;
  }
  const meta = isRecord(decoded) ? decoded.meta : undefined;
  if (!isRecord(meta)) return null;
  return {
    name: typeof meta.name === "string" ? meta.name : undefined,
    attributes: Array.isArray(meta.attributes) && meta.attributes.every(isTrait) ? meta.attributes : undefined,
    traits: traitsOf(decoded),
  };
}

/** An item of the collection, or its empty place. What the height of the tip decides is not here. */
type CollectedPiece = Pick<PieceView, "number" | "inscriptionId" | "location" | "ownerAddress" | "ownerScript" | "contentType"> & { locationHeight: number };

/**
 * All that a view takes from the P2MR Inscriptions. It is the same at every tip that has the same ones in the same
 * places, so it can be kept while the chain grows without touching them.
 */
export type CollectedItems = {
  genesis: Genesis;
  leafListId: string | undefined;
  closingId: string | undefined;
  secret: Buffer | null;
  price: ReturnType<typeof firstValidPrice>;
  pieces: CollectedPiece[];
  /** The attributes that `/pieces` shows, by P2MR Inscription. They come from field 5, which never changes. */
  attributes: ReadonlyMap<string, readonly Trait[]>;
  /** Read only for a reserve that can be selected. */
  traits: { id: number; attributes: Trait[] }[];
};

function reserveModeOf(genesis: Genesis, profile?: CollectionProfile | null): "none" | "declared" | "configured" {
  return genesis.reserve ? "declared" : matchesProfile(genesis, profile) ? "configured" : "none";
}

/** Read and check every P2MR Inscription of the collection. Null when there is no genesis. */
export function collectItems(indexer: Indexer, profile?: CollectionProfile | null): CollectedItems | null {
  const genesis = genesisOf(indexer);
  if (!genesis) return null;
  const leafList = leafListOf(indexer, genesis);
  const issued = issuedAfter(indexer, genesis);
  const records = recordCandidates(issued);
  const seed = saleRevealOf(records, genesis);
  const closing = closingOf(records, genesis);
  // The leaf list is the one body this reads. An item is checked by the digest of its body, not by the body.
  const leafListBytes = leafList ? indexer.bodyOf(leafList.id) : undefined;
  const claimed = new Map<number, { item: Inscription; meta: NonNullable<ReturnType<typeof metaOf>> }>();
  // The list is in chain order, so what comes before the closing one is what was made before it.
  const candidates = (closing ? issued.slice(0, issued.indexOf(closing)) : issued)
    .filter((item) => item !== genesis.inscription && item !== leafList);
  for (const item of candidates) {
    const meta = metaOf(item);
    if (!meta?.name?.startsWith(genesis.namePrefix)) continue;
    const number = Number(meta.name.slice(genesis.namePrefix.length));
    if (!Number.isInteger(number) || claimed.has(number)) continue;
    if (!(genesis.version === 2 ? authenticV2 : authentic)(genesis, leafListBytes, item, meta.name, number)) continue;
    claimed.set(number, { item, meta });
  }
  const readTraits = seed !== null && reserveModeOf(genesis, profile) !== "none";
  const pieces: CollectedPiece[] = [];
  const attributes = new Map<string, readonly Trait[]>();
  const traits: CollectedItems["traits"] = [];
  for (let number = genesis.first; number < genesis.first + genesis.supply; number += 1) {
    const found = claimed.get(number);
    const match = found?.item;
    pieces.push({
      number,
      inscriptionId: match?.id ?? null,
      location: publicLocation(match?.location ?? null),
      ownerAddress: match?.ownerAddress ?? "",
      ownerScript: match?.ownerScript ?? "",
      locationHeight: match?.locationHeight ?? 0,
      ...(genesis.version === 2 && match ? { contentType: match.contentType } : {}),
    });
    if (found) attributes.set(found.item.id, found.meta.traits);
    if (readTraits && found?.meta.attributes) traits.push({ id: number, attributes: found.meta.attributes });
  }
  return {
    genesis,
    leafListId: leafList?.id,
    closingId: closing?.id,
    secret: seed?.secret ?? null,
    // A price opens a sale. A genesis that declares none has nothing to open, so none is read.
    price: genesis.saleCommitment ? firstValidPrice(issued, genesis.inscription.id, genesis.issuer, indexer.priceSchema) : null,
    pieces,
    attributes,
    traits,
  };
}

export async function collectionView(indexer: Indexer, chainTip: ChainCursor, profile?: CollectionProfile | null): Promise<CollectionView> {
  return viewOfItems(collectItems(indexer, profile), chainTip, profile);
}

/** The view of collected items at a tip. The items are not changed: they can be of an earlier tip and serve a later one. */
export async function viewOfItems(items: CollectedItems | null, chainTip: ChainCursor, profile?: CollectionProfile | null): Promise<CollectionView> {
  const base = { sale: "waiting_for_wallet" as const, saleNote: SALE_NOTE };
  if (!items) return { status: "absent", ...base };
  const { genesis, secret, price, traits } = items;
  const pieces = items.pieces.map((piece): PieceView => {
    const present = piece.inscriptionId !== null;
    const confirmations = present ? Math.max(0, chainTip.tipHeight - piece.locationHeight + 1) : 0;
    return {
      number: piece.number,
      inscriptionId: piece.inscriptionId,
      authentic: present,
      reason: present ? "ok" : "no authentic P2MR Inscription",
      status: "unassigned",
      location: piece.location,
      ownerAddress: piece.ownerAddress,
      ownerScript: piece.ownerScript,
      confirmations,
      final: confirmations >= CONFIRMATIONS_FINAL,
      ...(piece.contentType === undefined ? {} : { contentType: piece.contentType }),
    };
  });
  const reserveMode = reserveModeOf(genesis, profile);
  let reserveVerified: boolean | null = null;
  let reserveReason: string | undefined;
  let order: number[] | null = null;
  let orderVerified: boolean | null = null;
  let orderStatus: "none" | "pending" | "ready" | "failed" = genesis.saleCommitment ? "pending" : "none";
  let orderPendingReason: string | undefined = genesis.saleCommitment ? "sale secret is not revealed" : "genesis declares no sale";
  // PINS-5 §8.2: H_seed is the height of the genesis block plus 6. Finality is separate.
  const orderBlockHeight = genesis.inscription.createdHeight + 6;
  const orderBlockHash = chainTip.blockHash(orderBlockHeight) ?? undefined;
  let saleIds: number[] | null;
  if (!genesis.saleCommitment) {
    saleIds = null;
  } else if (!secret) {
    saleIds = null;
  } else if (reserveMode === "none") {
    saleIds = pieces.map((piece) => piece.number);
    reserveVerified = null;
  } else {
    const reserve = await reserveModule();
    // A short quota must not make /collection fail (HTTP 500). The genesis is
    // still valid. Report the failure on the view and keep serving pieces.
    const groups = reserveMode === "declared" && genesis.reserve
      ? { groups: genesis.reserve.groups, extra: genesis.reserve.extra }
      : { groups: profile!.reserveGroups, extra: profile!.reserveExtra };
    try {
      const selected = reserve.selectReserve(traits, secret, groups);
      const expectedCount = reserveMode === "configured"
        ? profile!.reserveCount
        : genesis.reserve!.groups.reduce((sum, group) => sum + group.count, 0) + genesis.reserve!.extra;
      reserveVerified = selected.reserve.length === expectedCount;
      if (!reserveVerified) reserveReason = `reserve selection returned ${selected.reserve.length} ids, expected ${expectedCount}`;
      saleIds = selected.sale;
      const reserved = new Set(selected.reserve);
      for (const piece of pieces) piece.status = reserved.has(piece.number) ? "reserve" : "sale";
    } catch (error) {
      reserveVerified = false;
      reserveReason = error instanceof Error ? error.message : "reserve selection failed";
      orderStatus = "failed";
      orderVerified = false;
      orderPendingReason = reserveReason;
      saleIds = null;
    }
  }
  if (genesis.saleCommitment && secret && saleIds) {
    if (!orderBlockHash) {
      orderPendingReason = `block ${orderBlockHeight} (genesis height + 6) is not indexed`;
    } else if (chainTip.tipHeight - orderBlockHeight + 1 < CONFIRMATIONS_FINAL) {
      orderPendingReason = `block ${orderBlockHeight} is indexed but not final`;
    } else {
      const reserve = await reserveModule();
      const mixed = reserve.saleSeed(secret, internalBlockHash(orderBlockHash));
      order = reserve.saleOrder(saleIds, mixed);
      orderVerified = true;
      orderStatus = "ready";
      orderPendingReason = undefined;
      if (reserveMode === "none") for (const piece of pieces) piece.status = "sale";
    }
  }
  return {
    status: "present",
    ...base,
    genesisId: genesis.inscription.id,
    priceStatus: !genesis.saleCommitment ? "none" : price ? "ready" : "pending",
    priceId: price?.id,
    priceBits: price?.price.price_bits,
    priceSources: price?.price.price_sources,
    priceTime: price?.price.price_time,
    name: genesis.name,
    supply: genesis.supply,
    first: genesis.first,
    namePrefix: genesis.namePrefix,
    root: genesis.root,
    issuer: genesis.issuer,
    ...(genesis.version === 2 ? { schema: COLLECTION_SCHEMA_V2 } : { itemType: genesis.itemType }),
    leafListId: items.leafListId,
    closingId: items.closingId,
    seedRevealed: Boolean(secret),
    reserveMode,
    reserveVerified,
    reserveReason,
    orderStatus,
    orderPendingReason,
    orderBlockHeight,
    orderBlockHash,
    order,
    orderVerified,
    pieces,
  };
}

function authentic(genesis: Genesis, leafList: Uint8Array | undefined, item: Inscription, name: string, number: number): boolean {
  if (item.leafIssuer !== genesis.issuer) return false;
  if (!hasContentType(item, genesis.itemType)) return false;
  if (item.flags.includes("reinscription") || item.flags.includes("opaque")) return false;
  if (name !== `${genesis.namePrefix}${number}`) return false;
  if (!item.metadata || !leafList) return false;
  // leaf = SHA256(u32be(number) || SHA256(body) || SHA256(field 5)): the stored body digest is the middle term.
  const leaf = leafFromDigests(number, Buffer.from(item.bodySha256, "hex"), createHash("sha256").update(item.metadata).digest());
  const offset = (number - genesis.first) * 32;
  if (offset < 0 || offset + 32 > leafList.length) return false;
  return Buffer.from(leafList.subarray(offset, offset + 32)).equals(leaf);
}

/**
 * PINS-5 §9 for a pins-collection/2 genesis. Rules 1 to 3 and 5 to 7 are those of `authentic`. Rule 4:
 * field 1 is present, not empty and not repeated (no `duplicate_field`), and the envelope has no
 * `content_encoding` (tag 9) and no `delegate` (tag 11), because the leaf does not commit them. The
 * leaf commits the raw bytes of field 1 (PINS-5 §5.4), so no content type is compared with a setting.
 */
function authenticV2(genesis: Genesis, leafList: Uint8Array | undefined, item: Inscription, name: string, number: number): boolean {
  if (item.leafIssuer !== genesis.issuer) return false;
  if (item.flags.includes("reinscription") || item.flags.includes("opaque") || item.flags.includes("duplicate_field")) return false;
  if (!item.fields.some((entry) => entry.tag === 1)) return false;
  if (item.fields.some((entry) => entry.tag === 9 || entry.tag === 11)) return false;
  const contentType = contentTypeBytes(item);
  if (contentType.length === 0) return false;
  if (name !== `${genesis.namePrefix}${number}`) return false;
  if (!item.metadata || !leafList) return false;
  const offset = (number - genesis.first) * 32;
  if (number > 0xffffffff || offset < 0 || offset + 32 > leafList.length) return false;
  const leaf = leafFromDigestsV2(
    number,
    createHash("sha256").update(contentType).digest(),
    Buffer.from(item.bodySha256, "hex"),
    createHash("sha256").update(item.metadata).digest(),
  );
  return Buffer.from(leafList.subarray(offset, offset + 32)).equals(leaf);
}

export function pieceByNumber(view: CollectionView, number: number): PieceView | null {
  return view.pieces?.find((piece) => piece.number === number) ?? null;
}

/** One page of pieces for a gallery. `limit` is capped (`MAX_PAGE_LIMIT`) so a client cannot ask for the whole supply at once. */
export function piecePage(pieces: PieceView[], offset: number, limit: number, authenticOnly = false): { total: number; offset: number; limit: number; pieces: PieceView[] } | null {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) return null;
  const source = authenticOnly ? pieces.filter((piece) => piece.authentic) : pieces;
  return { total: source.length, offset, limit, pieces: source.slice(offset, offset + limit) };
}

/** The attributes in a decoded field 5. A row that is not a pair of texts is left out, and any other shape has none. */
function traitsOf(decoded: unknown): Trait[] {
  const rows = isRecord(decoded) && isRecord(decoded.meta) ? decoded.meta.attributes : undefined;
  return Array.isArray(rows) ? rows.filter(isTrait) : [];
}

export function traitsFromMetadata(metadata: Uint8Array | undefined): Trait[] {
  if (!metadata) return [];
  try {
    return traitsOf(decodeCbor(metadata));
  } catch {
    return [];
  }
}
