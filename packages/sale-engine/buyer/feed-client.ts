// SPDX-License-Identifier: Apache-2.0

/**
 * Reads a site's public sale feed (pins-sale-feed/1) page by page, in the browser or anywhere `fetch` exists. The
 * site serves pages of `{ schema, from, length, entries }`; `endpoint` is the page URL without `from`, for example
 * "/api/sale?feed=1". Each page must continue where the last one stopped. Validate the result with
 * sale/feed.ts validateFeed before trusting anything in it.
 */
export async function readFeed(endpoint: string, fetcher: typeof fetch = fetch): Promise<{ schema: string; entries: unknown[] }> {
  const entries: unknown[] = [];
  let schema: string;
  const join = endpoint.includes("?") ? "&" : "?";
  for (let pages = 0; pages < 1_000; pages += 1) {
    const page = (await fetcher(`${endpoint}${join}from=${entries.length}`).then((response) => response.json())) as { schema: string; from: number; length: number; entries: unknown[] };
    if (page.from !== entries.length || !Array.isArray(page.entries)) throw new Error("The sale feed could not be read. Nothing was signed.");
    schema = page.schema;
    entries.push(...page.entries);
    if (entries.length >= page.length || page.entries.length === 0) return { schema, entries };
  }
  throw new Error("The sale feed is too long to read. Nothing was signed.");
}
