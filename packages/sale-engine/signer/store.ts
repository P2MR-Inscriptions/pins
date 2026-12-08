// SPDX-License-Identifier: Apache-2.0

/**
 * The files of the signer's store (on the encrypted volume, owned by the signer's user, mode 0700):
 *   feed.json               the public sale feed, append-only (feed-store.ts)
 *   journal.jsonl           the durable record of every decision (journal.ts)
 *   items.json              { "items": [{ "number": n, "outpoint": "txid:vout" }, ...] } in the PINS-5 §8.4 order,
 *              written offline by setup/order.ts, which holds the sale secret
 *   cold-signatures.json    { "signatures": { "txid:vout": "<3,681 bytes hex, ending 83>" } }, made offline
 *
 * The signer does not hold the sale secret, so it cannot recompute the order. It checks instead that the order in
 * items.json (numbers and outpoints) hashes to PINS_SALE_ORDER_SHA256, the digest the offline tool printed (orderDigest), and main.ts
 * checks on its own node that every item not yet assigned is unspent, with v_U bits, at S_item.
 */
import { randomBytes } from "node:crypto";
import { envName } from "./env.ts";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, openSync, readSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { toHex } from "../../sale/committed.ts";
import { sha256 } from "../../sale/sha256.ts";
import type { Item } from "./engine.ts";

const OUTPOINT = /^([0-9a-f]{64}):(\d{1,6})$/;
const COLD = /^[0-9a-f]{7360}83$/;

export const storeFiles = (store: string) => ({
  feed: join(store, "feed.json"),
  journal: join(store, "journal.jsonl"),
  items: join(store, "items.json"),
  cold: join(store, "cold-signatures.json"),
});

/** One entry of the order: an item number and the outpoint that carries it, "txid:vout". */
export type OrderEntry = { number: number; outpoint: string };


/**
 * SHA-256 over the collection's digest tag (from the collection's config file) then, for each item in order, uint32be(number) || txid (32 bytes, as the
 * node prints it) || uint32be(vout). It binds each number to its outpoint, so the store cannot
 * swap which outpoint carries which number. The offline order tool prints it.
 */
export function orderDigest(entries: readonly OrderEntry[], tag: string): string {
  if (tag.length === 0) throw new Error("the order digest needs the collection's tag");
  const DIGEST_TAG = new TextEncoder().encode(tag);
  const bytes = new Uint8Array(DIGEST_TAG.length + entries.length * 40);
  bytes.set(DIGEST_TAG, 0);
  const view = new DataView(bytes.buffer);
  entries.forEach((entry, i) => {
    const match = OUTPOINT.exec(entry.outpoint);
    if (!match || !Number.isSafeInteger(entry.number) || entry.number < 0 || entry.number > 0xffffffff)
      throw new Error(`not an order entry: ${entry.number} ${entry.outpoint}`);
    const at = DIGEST_TAG.length + i * 40;
    view.setUint32(at, entry.number);
    bytes.set(Buffer.from(match[1], "hex"), at + 4);
    view.setUint32(at + 36, Number(match[2]));
  });
  return toHex(sha256(bytes));
}

/** The holder of the store lock, or null. */
export class StoreLocked extends Error {
  readonly pid: number;
  constructor(pid: number) {
    super(`the sale store is in use by process ${pid}; stop the signer (or the other command) first`);
    this.pid = pid;
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Takes the store lock before any state is read: the signer for its whole life, each operator
 * command for its run. The lock file holds the pid and a token unique to this acquisition; one left by a process
 * that no longer exists is stale and taken over. Returns the release, which also runs at exit. The release carries
 * `assertHeld()`, which throws StoreLockLost when `store.lock` is no longer this acquisition's (inode and token);
 * the feed and the journal call it before every durable write (defense in depth).
 *
 * A taker never moves or removes a live lock. A free lock is created whole (written
 * to a private file and hard-linked into place, which fails if a lock exists). A stale lock is taken over only while
 * holding a separate takeover mutex, `store.lock.takeover`, created exclusively (O_EXCL) with the taker's pid and
 * token. While holding it, the taker re-reads `store.lock` and proceeds only if it is still the same inode and
 * content it judged stale and that holder pid is dead: it unlinks it, creates its own lock exclusively, confirms
 * inode and token, and releases the mutex. If anything differs, it backs off.
 *
 * Remaining narrow case: a mutex left by a taker that died while holding it is stale only when its pid is dead. It
 * is then removed by renaming it to a private name and checking inode and content. If another taker replaced the
 * dead mutex between that check and the rename, the moved (live) mutex is put back; if a third taker created one in
 * that gap, the restore fails and the private name is dropped. That needs a crashed taker plus two racing takers at
 * once, and even then the defense-in-depth check before durable writes stops a displaced holder from writing.
 */
/** The lock's content: the pid, and a token unique to this acquisition. */
type LockContent = { pid: number; token: string };
const sameLock = (a: LockContent, b: LockContent): boolean => a.pid === b.pid && a.token === b.token;
const deadHolder = (pid: number): boolean => !(Number.isSafeInteger(pid) && pid > 0 && alive(pid));

/** The store lock is no longer this process's: it writes nothing more. */
export class StoreLockLost extends Error {
  constructor(path: string) {
    super(`${path} is no longer held by this process (another process took the store); nothing was written; stop and check the store`);
  }
}

/** Checks that the store lock is still this process's. */
export type LockGuard = () => void;

export type StoreLockRelease = (() => void) & { assertHeld: LockGuard };

/**
 * Test hook: called at the named points so a test can force an interleaving of takers. Unset in
 * production.
 */
export const storeLockHooks: { at?: (point: "judged-stale" | "mutex-held" | "unlinked-stale" | "created", path: string) => void } = {};

type Held = { inode: number; token: string };

/** A short synchronous pause between attempts (the lock is taken once, at start). */
function sleepBriefly(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

/** Creates `path` exclusively, whole: written to a private file and hard-linked into place (fails if `path` exists),
 * so no reader sees an empty or half-written file. Returns its inode, or null if it exists. */
function createExclusive(path: string, token: string): number | null {
  return createLock(path, token);
}

function statLock(path: string): { inode: number; content: LockContent } | null {
  let fd: number;
  try {
    // O_NOFOLLOW: a symlink in place of the lock is never followed.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const inode = fstatSync(fd).ino;
    const buffer = Buffer.alloc(256);
    const n = readSync(fd, buffer, 0, buffer.length, 0);
    const [pid, token = ""] = buffer.subarray(0, n).toString("utf8").trim().split(/\s+/);
    return { inode, content: { pid: Number(pid), token } };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Removes `path` only if it is still `held` (inode and token). */
function removeIfHeld(path: string, held: Held): void {
  const now = statLock(path);
  if (now && now.inode === held.inode && now.content.token === held.token) {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  }
}

/**
 * Takes the takeover mutex. A mutex whose pid is dead (a taker crashed while holding it) is removed, by renaming it
 * to a private name and checking it is the one judged dead. Returns null if a live taker holds it.
 */
function takeMutex(mutex: string, unique: () => string): Held | null {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = unique();
    const made = createExclusive(mutex, token);
    if (made !== null) return { inode: made, token };
    const seen = statLock(mutex);
    if (!seen) continue;
    if (!deadHolder(seen.content.pid)) return null;
    const claim = `${mutex}.stale.${unique()}`;
    try {
      renameSync(mutex, claim);
    } catch {
      continue;
    }
    const moved = statLock(claim);
    if (!moved || moved.inode !== seen.inode || !sameLock(moved.content, seen.content)) {
      // A newer mutex was moved: put it back, and never delete it.
      try {
        linkSync(claim, mutex);
      } catch {
        // A third taker created one meanwhile; see "Remaining narrow case" above.
      }
    }
    try {
      unlinkSync(claim);
    } catch {
      // gone
    }
  }
  return null;
}

export function takeStoreLock(store: string): StoreLockRelease {
  const path = join(store, "store.lock");
  const mutex = join(store, "store.lock.takeover");
  const unique = (): string => `${process.pid}.${randomBytes(6).toString("hex")}`;
  // True when the lock in place is this acquisition's: same inode and same token.
  const holds = (held: Held): boolean => {
    const now = statLock(path);
    return now !== null && now.inode === held.inode && now.content.token === held.token;
  };
  const own = (held: Held): StoreLockRelease => {
    let released = false;
    const release = (() => {
      if (released) return;
      released = true;
      removeIfHeld(path, held);
    }) as StoreLockRelease;
    release.assertHeld = () => {
      if (!holds(held)) throw new StoreLockLost(path);
    };
    process.once("exit", release);
    return release;
  };
  const waitUntil = Date.now() + 5_000;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // A free lock: create it exclusively.
    const token = unique();
    const mine = createLock(path, token);
    if (mine !== null) {
      storeLockHooks.at?.("created", path);
      if (holds({ inode: mine, token })) return own({ inode: mine, token });
      continue;
    }
    // A lock exists: whose, and is its process alive?
    const seen = statLock(path);
    if (!seen) continue;
    const pid = seen.content.pid;
    if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) throw new StoreLocked(pid);
    storeLockHooks.at?.("judged-stale", path);
    // Stale: take it over only while holding the takeover mutex.
    const held = takeMutex(mutex, unique);
    if (!held) {
      // Another taker holds the takeover mutex (a live one, or it changed under us): look again.
      const now = statLock(path);
      if (now && Number.isSafeInteger(now.content.pid) && now.content.pid > 0 && alive(now.content.pid)) throw new StoreLocked(now.content.pid);
      // A live takeover finishes in milliseconds; wait for it (up to a few seconds) without spending an attempt.
      if (Date.now() < waitUntil) attempt -= 1;
      sleepBriefly();
      continue;
    }
    try {
      storeLockHooks.at?.("mutex-held", mutex);
      // Re-read: proceed only if it is still the lock judged stale, with a dead holder.
      const now = statLock(path);
      if (now && (now.inode !== seen.inode || !sameLock(now.content, seen.content) || !deadHolder(now.content.pid))) {
        if (now && Number.isSafeInteger(now.content.pid) && now.content.pid > 0 && alive(now.content.pid)) throw new StoreLocked(now.content.pid);
        continue;
      }
      if (now) {
        unlinkSync(path);
        storeLockHooks.at?.("unlinked-stale", path);
      }
      const ours = unique();
      const made = createLock(path, ours);
      if (made === null) continue;
      storeLockHooks.at?.("created", path);
      if (holds({ inode: made, token: ours })) {
        const release = own({ inode: made, token: ours });
        removeIfHeld(mutex, held);
        return release;
      }
    } finally {
      removeIfHeld(mutex, held);
    }
  }
  throw new Error("could not take the sale store lock");
}

/** Creates the lock with this pid, whole, or returns null if a lock exists. Returns the new lock's inode. */
function createLock(path: string, tag: string): number | null {
  const temp = `${path}.new.${tag}`;
  const fd = openSync(temp, "wx", 0o600);
  let inode: number;
  try {
    writeSync(fd, `${process.pid} ${tag}\n`);
    fsyncSync(fd);
    inode = fstatSync(fd).ino;
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temp, path);
    return inode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  } finally {
    unlinkSync(temp);
  }
}

/**
 * The items with their cold signatures, in order. Refuses a duplicate outpoint or number, a malformed entry, an item
 * with no signature (unless `needSignatures` is false), and an order whose digest is not `expectedDigest`.
 */
export function loadItems(store: string, expectedDigest: string, needSignatures: boolean, digestTag: string): Item[] {
  const files = storeFiles(store);
  if (!existsSync(files.items)) throw new Error(`no ${files.items}`);
  const list = (JSON.parse(readFileSync(files.items, "utf8")) as { items?: unknown }).items;
  if (!Array.isArray(list) || list.length === 0) throw new Error("items.json has no items");
  const signatures = existsSync(files.cold)
    ? ((JSON.parse(readFileSync(files.cold, "utf8")) as { signatures?: Record<string, string> })
        .signatures ?? {})
    : {};
  const seen = new Set<string>();
  const numbers = new Set<number>();
  const items = list.map((entry: unknown) => {
    const { number, outpoint } = (entry ?? {}) as { number?: unknown; outpoint?: unknown };
    const match = typeof outpoint === "string" ? OUTPOINT.exec(outpoint) : null;
    if (!match) throw new Error(`items.json: not an outpoint: ${String(outpoint)}`);
    if (!Number.isSafeInteger(number) || (number as number) < 0 || (number as number) > 0xffffffff)
      throw new Error(`items.json: ${outpoint} has no valid item number`);
    if (seen.has(outpoint as string)) throw new Error(`items.json: ${outpoint} is listed twice`);
    if (numbers.has(number as number))
      throw new Error(`items.json: item number ${number} is listed twice`);
    seen.add(outpoint as string);
    numbers.add(number as number);
    const cold = signatures[outpoint as string] ?? "";
    if (needSignatures && !COLD.test(cold))
      throw new Error(`cold-signatures.json: no valid signature for ${outpoint}`);
    return { txid: match[1], vout: Number(match[2]), number: number as number, cold };
  });
  const digest = orderDigest(items.map((item) => ({ number: item.number, outpoint: `${item.txid}:${item.vout}` })), digestTag);
  if (digest !== expectedDigest)
    throw new Error(
      `items.json: the order does not match ${envName("SALE_ORDER_SHA256")}; refusing to start`,
    );
  return items;
}
