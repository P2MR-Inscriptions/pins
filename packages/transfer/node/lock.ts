// SPDX-License-Identifier: Apache-2.0

/**
 * The directory lock of the transfer ledger: a verbatim copy of the store lock of
 * `packages/sale-engine/signer/store.ts` (`StoreLocked` to `createLock`), so this package needs nothing of the sale
 * engine. A parity test keeps the copy byte-equal to the original.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

// ---- copied from packages/sale-engine/signer/store.ts (begin) ----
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
// ---- copied from packages/sale-engine/signer/store.ts (end) ----
