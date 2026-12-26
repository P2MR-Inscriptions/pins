// SPDX-License-Identifier: Apache-2.0

/**
 * The activity history routes, or null when the path is not one of them.
 *
 *   GET /inscription/{id}/activity?limit=25&before=<token>
 *   GET /address/{address}/activity?limit=25&before=<token>&direction=all|received|sent
 *   GET /address/activity?address=<address>&limit=25&before=<token>&direction=all|received|sent
 *   GET /activity?limit=1000&after=<token>
 *
 * GET /activity returns the whole history and is meant for a local static export. It is not for a public
 * listener, proxy or worker.
 *
 * Every answer, errors included, uses the fixed JSON headers of the API, with cache-control: no-store.
 */
import type { FollowNetwork } from "./chains.ts";
import type { Store } from "./store.ts";
import {
  ActivityInputError,
  checkAddress,
  checkDirection,
  checkInscriptionId,
  checkLimit,
  checkParams,
  checkToken,
} from "./activity.ts";

export type ActivityReply = (status: number, body: unknown) => { status: number; headers: Record<string, string>; body: string | Uint8Array };

function decodePath(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

export function activityAnswer(store: Store, url: URL, network: FollowNetwork, reply: ActivityReply): ReturnType<ActivityReply> | null {
  const path = url.pathname;
  const item = /^\/inscription\/(.+)\/activity$/.exec(path);
  const addressPath = /^\/address\/(.+)\/activity$/.exec(path);
  const addressQuery = path === "/address/activity";
  const bulk = path === "/activity";
  if (!item && !addressPath && !addressQuery && !bulk) return null;
  const state = store.history();
  const tip = store.tip();
  const envelope = (limit: number, page: { events: Record<string, unknown>[]; next: string | null; total: number }) => ({
    tip: { height: tip?.height ?? -1, hash: tip?.hash ?? null },
    history: { complete: state.complete, coveredFrom: state.coveredFrom },
    total: state.complete ? page.total : null,
    limit,
    next: page.next,
    events: page.events,
  });
  try {
    if (!state.available) return reply(503, { error: "history not available" });
    if (item) {
      const id = decodePath(item[1]);
      if (id === null) return reply(400, { error: "bad escape in the path" });
      checkInscriptionId(id);
      const params = checkParams(url.searchParams, ["limit", "before"]);
      const limit = checkLimit(params.get("limit"), 100, 25);
      const before = checkToken(params.get("before"));
      const found = store.indexer.get(id);
      if (!found) return reply(404, { error: "not found" });
      const page = store.inscriptionActivity(id, { limit, before, after: null });
      return reply(200, { id, number: found.number, ...envelope(limit, page) });
    }
    if (bulk) {
      const params = checkParams(url.searchParams, ["limit", "after"]);
      const limit = checkLimit(params.get("limit"), 1000, 1000);
      const after = checkToken(params.get("after"));
      const page = store.bulkActivity({ limit, before: null, after });
      return reply(200, envelope(limit, page));
    }
    const params = checkParams(url.searchParams, addressQuery ? ["address", "limit", "before", "direction"] : ["limit", "before", "direction"]);
    let address: string;
    if (addressQuery) {
      const asked = params.get("address");
      if (asked === undefined) throw new ActivityInputError("address is required");
      address = checkAddress(asked, network);
    } else {
      if (url.searchParams.has("address")) throw new ActivityInputError("give the address in the path or with ?address=, not both");
      const decoded = decodePath(addressPath![1]);
      if (decoded === null) return reply(400, { error: "bad escape in the path" });
      address = checkAddress(decoded, network);
    }
    const limit = checkLimit(params.get("limit"), 100, 25);
    const before = checkToken(params.get("before"));
    const direction = checkDirection(params.get("direction"));
    const page = store.addressActivity(address, direction, { limit, before, after: null });
    return reply(200, { address, direction, ...envelope(limit, page) });
  } catch (error) {
    if (error instanceof ActivityInputError) return reply(400, { error: error.message });
    throw error;
  }
}
