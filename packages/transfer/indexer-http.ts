// SPDX-License-Identifier: Apache-2.0

/** Reads from a PINS indexer over HTTP. Browser-safe: only `fetch`. Every answer must carry `x-indexed-tip`. */
import { parseIndexedTip } from "./fresh-indexer.ts";
import type { IndexerReads, Tip } from "./reads.ts";
import type { IndexedOutput, InscriptionFact } from "./types.ts";

export function checkIndexerUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("the indexer URL is not valid");
  }
  if (parsed.username || parsed.password) throw new Error("the indexer URL must not contain credentials");
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("the indexer URL must be http or https");
  return parsed.origin + parsed.pathname.replace(/\/$/, "");
}

export function httpIndexer(base: string, fetcher: typeof fetch = fetch): IndexerReads {
  const root = checkIndexerUrl(base);
  const get = async (path: string): Promise<{ body: unknown; tip: Tip; status: number }> => {
    const response = await fetcher(`${root}${path}`, { headers: { accept: "application/json" }, redirect: "error" });
    const tip = parseIndexedTip(response.headers.get("x-indexed-tip"));
    if (response.status === 404) return { body: null, tip, status: 404 };
    if (!response.ok) throw new Error(`the indexer answered ${response.status} for ${path}`);
    return { body: await response.json(), tip, status: response.status };
  };
  const all = async <T>(path: string, key: string): Promise<{ value: T[]; tip: Tip }> => {
    const out: T[] = [];
    let tip: Tip = null;
    let first = true;
    for (let offset = 0; ; ) {
      const sep = path.includes("?") ? "&" : "?";
      const page = await get(`${path}${sep}offset=${offset}&limit=500`);
      if (first) tip = page.tip;
      else if (!page.tip || !tip || page.tip.hash !== tip.hash) tip = null;
      first = false;
      const body = page.body as Record<string, unknown> | null;
      const rows = (body?.[key] as T[] | undefined) ?? [];
      out.push(...rows);
      const total = Number(body?.total ?? out.length);
      if (rows.length === 0 || out.length >= total) break;
      offset = out.length;
    }
    return { value: out, tip };
  };
  return {
    status: async () => {
      const { body, tip } = await get("/status");
      const s = body as { network: string; height: number; hash: string; standards: { id: string }[]; schemas: Record<string, string> };
      return { network: s.network, standards: (s.standards ?? []).map((x) => x.id), schemas: s.schemas ?? {}, tip: tip ?? (Number.isSafeInteger(s.height) ? { height: s.height, hash: s.hash } : null) };
    },
    output: async (outpoint) => {
      const { value, tip } = await all<{ id: string; location: { state: string; offset: string | number } }>(`/output/${outpoint}`, "inscriptions");
      const head = await get(`/output/${outpoint}?limit=1`);
      const known = (head.body as { known?: boolean } | null)?.known === true;
      const out: IndexedOutput = { outpoint, known, rows: value.map((r) => ({ id: r.id, offset: String(r.location?.offset), state: r.location?.state })) };
      return { value: out, tip: tip && head.tip && head.tip.hash === tip.hash ? tip : null };
    },
    inscription: async (id) => {
      const { body, tip } = await get(`/inscription/${id}`);
      if (!body) return { value: null, tip };
      const b = body as { id: string; contentType: string; fields?: { tag: number; value: string }[]; flags?: string[] };
      const fact: InscriptionFact = { id: b.id, contentType: b.contentType, fields: b.fields ?? [], flags: b.flags ?? [] };
      return { value: fact, tip };
    },
    held: async (address) => {
      const { value, tip } = await all<{ id: string; location: { txid: string; vout: number } }>(`/inscriptions?owner=${encodeURIComponent(address)}`, "inscriptions");
      return { value: value.map((r) => ({ inscription: r.id, outpoint: `${r.location.txid}:${r.location.vout}` })), tip };
    },
    location: async (id) => {
      const { body, tip } = await get(`/inscription/${id}`);
      const loc = (body as { location?: { txid: string; vout: number } } | null)?.location;
      return { value: loc ? `${loc.txid}:${loc.vout}` : null, tip };
    },
    collection: async () => {
      const { body, tip } = await get("/collection");
      const c = body as { root?: string; supply?: number; authentic?: number } | null;
      return { value: c && typeof c.root === "string" ? { root: c.root, supply: Number(c.supply), authentic: Number(c.authentic) } : null, tip };
    },
  };
}
