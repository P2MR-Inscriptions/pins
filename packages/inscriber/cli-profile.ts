// SPDX-License-Identifier: Apache-2.0

/**
 * The collection profile of a `pins-collection/1` zip, and what the CLI derives from it.
 */

import { existsSync, readFileSync } from "node:fs";
import { decodeCbor } from "../indexer/cbor.ts";
import { COLLECTION_SCHEMA_V2 } from "./price.ts";
import type { PlanContent } from "./plan.ts";
import { groupsOf, loadCanonical, type MintShape } from "../../scripts/canonical-batch.ts";

export type CollectionProfile = {
  name: string;
  namePrefix: string;
  supply: number;
  first: number;
  schema: string;
  itemType: string;
  root: string;
  /** False when the profile declares no sale. It then has no reserve. */
  sale: boolean;
  reserveGroups: { trait_type: string; value: string; count: number }[];
  reserveExtra: number;
  reserveCount: number;
  /** Items per reveal. An operator setting with no default; `plan` asks for it. */
  batchSize?: number;
};

/** What the loader needs from the profile: how many items the zip holds. The inscriber numbers items from 1. */
export function shapeOf(profile: CollectionProfile | null): MintShape {
  if (!profile) throw new Error("missing --collection");
  // A pins-collection/2 genesis has no item_type, so the zip path would write a map that is neither schema.
  if (profile.schema === COLLECTION_SCHEMA_V2) throw new Error("a pins-collection/2 collection is read from a folder of files: use --dir instead of --zip");
  if (profile.first !== 1) throw new Error(`the reference inscriber numbers the items from 1, but the collection profile says first ${profile.first}`);
  return { supply: profile.supply };
}

export function batchSizeOf(profile: CollectionProfile): number {
  if (profile.batchSize === undefined) throw new Error("the collection profile needs batchSize, the number of items in each reveal");
  return profile.batchSize;
}

/** The genesis and the batches of a launch, from the canonical zip. `plan` and `sign` both use this. */
export function planContent(canonical: Awaited<ReturnType<typeof loadCanonical>>, batchSize: number, field5: Uint8Array): PlanContent {
  return {
    genesis: { body: canonical.collectionJson, leafList: canonical.leafList, field5 },
    batches: groupsOf(canonical.items, batchSize).map((group, index) => ({
      name: `batch-${index}`,
      items: canonical.items.slice(group.start, group.start + group.count).map((item, offset) => ({
        ...item,
        number: group.start + offset + 1,
      })),
    })),
  };
}

export async function readProfile(flag: Record<string, string | boolean>, required: true): Promise<CollectionProfile>;
export async function readProfile(flag: Record<string, string | boolean>, required: false): Promise<CollectionProfile | null>;
export async function readProfile(flag: Record<string, string | boolean>, required: boolean): Promise<CollectionProfile | null> {
  if (typeof flag.collection !== "string") {
    if (required) throw new Error("missing --collection");
    return null;
  }
  if (!existsSync(flag.collection)) throw new Error(`missing collection profile ${flag.collection}`);
  const specifier = "../protocol/profile.mjs";
  const parsed = JSON.parse(readFileSync(flag.collection, "utf8")) as unknown;
  const loaded = await import(specifier) as { parseCollectionProfile: (value: unknown) => CollectionProfile };
  return loaded.parseCollectionProfile(parsed);
}

export async function attributesOf(metadata: Uint8Array): Promise<{ trait_type: string; value: string }[]> {
  const decoded = decodeCbor(metadata) as { meta?: { attributes?: { trait_type: string; value: string }[] } };
  return decoded.meta?.attributes ?? [];
}

/** The sale secret of the keyfile. A keyfile made with `keygen --no-sale` has none. */
export function saleSecretOf(secrets: { saleSecret: Uint8Array | null }): Uint8Array {
  if (!secrets.saleSecret) throw new Error("this keyfile has no sale secret (it was made with --no-sale), but the collection declares a sale");
  return secrets.saleSecret;
}

/** A collection with no sale has no reserve and no commitment. An assignment file that says otherwise is refused. */
export function assertNoSaleAssignment(assignment: { reserve?: number[]; sale?: number[]; saleCommitment?: string }): void {
  if ((assignment.reserve?.length ?? 0) > 0 || (assignment.sale?.length ?? 0) > 0 || assignment.saleCommitment !== undefined) {
    throw new Error("the assignment has a reserve, sale ids, or a sale commitment, but the collection profile declares no sale");
  }
}
