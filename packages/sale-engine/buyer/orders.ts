// SPDX-License-Identifier: Apache-2.0

/**
 * The purchases a browser remembers, and the ids and links of their status. A site keeps them under a storage key
 * of its own; nothing here is secret (an id is a public transaction or request id).
 */

/** A remembered purchase: its commitment txid and/or its request (template) id. */
export type StoredOrder = { txid: string; templateId: string; q: number; network: string; at: string };

const ID = /^[0-9a-f]{64}$/;

/** The remembered purchases, newest first; entries that keep the whole template are read too. Never throws. */
export function readOrders(storage: Pick<Storage, "getItem"> | null, key: string): StoredOrder[] {
  try {
    const list = JSON.parse(storage?.getItem(key) ?? "[]") as unknown;
    if (!Array.isArray(list)) return [];
    const out: StoredOrder[] = [];
    for (const raw of list as Record<string, unknown>[]) {
      const template = raw?.template as { template_id?: unknown; q?: unknown } | undefined;
      const txid = String(raw?.txid ?? "");
      const templateId = String(raw?.templateId ?? template?.template_id ?? "");
      if (!ID.test(txid) && !ID.test(templateId)) continue;
      out.push({ txid, templateId, q: Number(raw?.q ?? template?.q ?? 0), network: String(raw?.network ?? ""), at: String(raw?.at ?? "") });
    }
    return out.reverse();
  } catch {
    return [];
  }
}

/** The id from a link (`?order=<id>`), or null; ids are 64 lowercase hex characters. */
export function orderIdFromSearch(search: string): string | null {
  const id = new URLSearchParams(search).get("order")?.trim().toLowerCase() ?? "";
  return ID.test(id) ? id : null;
}

/** Whether a typed id has the shape of a transaction or request id. */
export function isOrderId(text: string): boolean {
  return ID.test(text.trim().toLowerCase());
}

/** The link to one purchase's status on the site. */
export function orderLink(origin: string, path: string, id: string): string {
  return `${origin}${path}?order=${id}`;
}
