// SPDX-License-Identifier: Apache-2.0

/**
 * A small, neutral test for PINS records. It needs no node module and no record parser: a P2MR Inscription is a record
 * when any of its field values contains one of the schema texts the indexer reports in `/status.schemas` (records carry
 * their schema in field 5). Collection genesis and leaf-list records are told apart by their schema prefix. Schema
 * texts come from the indexer, so a rehearsal collection with its own schema texts is recognized too.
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

export function isPinsRecord(item: InscriptionFact, schemas: readonly string[]): boolean {
  return schemasIn(item, schemas).length > 0;
}

/** `genesis`, `leaf-list`, another record kind (`record`) or null for an ordinary P2MR Inscription. */
export function recordKindOf(item: InscriptionFact, schemas: Record<string, string>): "genesis" | "leaf-list" | "record" | null {
  const found = schemasIn(item, Object.values(schemas));
  if (found.length === 0) return null;
  if (schemas.collection && found.includes(schemas.collection)) return "genesis";
  if (schemas.leafList && found.includes(schemas.leafList)) return "leaf-list";
  return "record";
}
