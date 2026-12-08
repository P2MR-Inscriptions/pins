// SPDX-License-Identifier: Apache-2.0

/**
 * A small, neutral test for PINS records. It needs no node module and no record parser.
 *
 * - A P2MR Inscription is a record when any of its field values contains one of the schema texts the indexer reports
 *   in `/status.schemas` (records with metadata carry their schema in field 5).
 * - The reference inscriber writes the leaf list with no field 5 (see `leafListOf` in `packages/indexer/collection.ts`):
 *   it is found by sharing the genesis reveal transaction. So every P2MR Inscription revealed in a transaction listed in
 *   `recordTxids` (the collection's genesis reveal) is a record too: the genesis by its schema, an
 *   `application/octet-stream` one as the leaf list, anything else as another record.
 */
import { bytesToHex } from "@qbit-oss/protocol";
import type { InscriptionFact } from "./types.ts";

function hexOf(text: string): string {
  return bytesToHex(new TextEncoder().encode(text));
}

/** The schema texts found in the fields of the P2MR Inscription. */
export function schemasIn(item: InscriptionFact, schemas: readonly string[]): string[] {
  const values = item.fields.map((field) => field.value.toLowerCase());
  return schemas.filter((schema) => schema.length > 0 && values.some((value) => value.includes(hexOf(schema))));
}

export function isPinsRecord(item: InscriptionFact, schemas: readonly string[], recordTxids: readonly string[] = []): boolean {
  return schemasIn(item, schemas).length > 0 || recordTxids.includes(item.id.split("i")[0]);
}

/** `genesis`, `leaf-list`, another record kind (`record`) or null for an ordinary P2MR Inscription. */
export function recordKindOf(item: InscriptionFact, schemas: Record<string, string>, recordTxids: readonly string[] = []): "genesis" | "leaf-list" | "record" | null {
  const found = schemasIn(item, Object.values(schemas));
  const inRecordTx = recordTxids.includes(item.id.slice(0, 64));
  if (found.length === 0) {
    if (!inRecordTx) return null;
    return item.contentType === "application/octet-stream" ? "leaf-list" : "record";
  }
  if (schemas.collection && found.includes(schemas.collection)) return "genesis";
  if (schemas.leafList && found.includes(schemas.leafList)) return "leaf-list";
  return "record";
}
