// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { readFeed } from "./feed-client.ts";

/** A fake site that serves `entries` in pages of `size`, optionally answering one page from the wrong place. */
function site(entries: unknown[], size: number, wrongFrom = -1): typeof fetch {
  return (async (url: string) => {
    const from = Number(new URL(url, "https://example.org").searchParams.get("from"));
    const page = { schema: "pins-sale-feed/1", from: from === wrongFrom ? from + 1 : from, length: entries.length, entries: entries.slice(from, from + size) };
    return { json: async () => page } as Response;
  }) as typeof fetch;
}

test("the feed is read page by page, each page continuing where the last stopped", async () => {
  const entries = Array.from({ length: 7 }, (_, i) => ({ n: i }));
  const seen: string[] = [];
  const fetcher = site(entries, 3);
  const feed = await readFeed("/api/sale?feed=1", ((url: string) => (seen.push(url), fetcher(url))) as typeof fetch);
  assert.deepEqual(feed, { schema: "pins-sale-feed/1", entries });
  assert.deepEqual(seen, ["/api/sale?feed=1&from=0", "/api/sale?feed=1&from=3", "/api/sale?feed=1&from=6"]);
  assert.equal((await readFeed("/feed", site([], 3))).entries.length, 0);
});

test("a page that does not continue the last one is refused, and nothing is signed", async () => {
  await assert.rejects(readFeed("/feed", site([1, 2, 3, 4], 2, 2)), /could not be read\. Nothing was signed/);
});
