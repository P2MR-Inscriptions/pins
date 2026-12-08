// SPDX-License-Identifier: Apache-2.0

// The signer's start checks: its own node only (option B), the item order digest and the items on chain, the
// required settings, and the socket (mode, paging, limits, one signer at a time).
import assert from "node:assert/strict";
import { collectionConfig } from "../collection.ts";
const TAG = collectionConfig({ itemName: "Example Items", orderDigestTag: "example-items/sale-order/1" }).orderDigestTag;
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync as makeTempDir, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { p2mr, toHex } from "../../sale/committed.ts";
import { encodeP2mrAddress } from "@qbit-oss/protocol";
import { feedTermsOf } from "../../sale/feed.ts";
import { credential, DEFAULT_WORKERS, signerConfig } from "./config.ts";
import type { Engine } from "./engine.ts";
import { FeedChanged, FeedStore } from "./feed-store.ts";
import { Journal } from "./journal.ts";
import {
  itemProblems,
  MAX_TIP_AGE_S,
  MIN_PRUNE_BYTES,
  nodeHealthProblems,
  nodeIdentityProblems,
  signerNodeConfig,
  type NodeFacts,
  type NodeHealth,
} from "./node.ts";
import { handle, MAX_FEED_ENTRIES, serve, socketAnswers } from "./socket.ts";
import { loadItems, orderDigest, StoreLocked, StoreLockLost, takeStoreLock } from "./store.ts";

/** Every temporary folder of this file, deleted when its tests end. */
const tempDirs: string[] = [];
const mkdtempSync = (prefix: string): string => {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const bytes = (n: number, fill: number): Uint8Array => new Uint8Array(n).fill(fill);

test("node option B: the signer refuses the site's node settings, the default port and a relative data directory", () => {
  const env = {
    PINS_SALE_NODE_PORT: "28452",
    PINS_SALE_NODE_DATADIR: "/var/lib/pins-sale-node",
  };
  const node = signerNodeConfig(env, "regtest");
  assert.equal(node.cookieFile, "/var/lib/pins-sale-node/regtest/.cookie");
  assert.equal(signerNodeConfig(env, "mainnet").cookieFile, "/var/lib/pins-sale-node/.cookie");
  assert.throws(
    () => signerNodeConfig({ ...env, PINS_RPC_COOKIE_FILE: "/x/.cookie" }, "regtest"),
    /site's node setting/,
  );
  assert.throws(
    () => signerNodeConfig({ ...env, PINS_RPC_URL: "http://127.0.0.1:8352/" }, "mainnet"),
    /site's node setting/,
  );
  assert.throws(
    () => signerNodeConfig({ ...env, PINS_SALE_NODE_PORT: "8352" }, "mainnet"),
    /default port/,
  );
  assert.throws(
    () => signerNodeConfig({ ...env, PINS_SALE_NODE_PORT: "48352" }, "testnet4"),
    /default port/,
  );
  assert.throws(
    () => signerNodeConfig({ ...env, PINS_SALE_NODE_DATADIR: "rel/dir" }, "regtest"),
    /absolute/,
  );
  assert.throws(() => signerNodeConfig({ PINS_SALE_NODE_DATADIR: "/d" }, "regtest"), /PORT/);
});

test("node option B: another node, a wallet, a readable cookie, another chain or a small prune target is refused", () => {
  const node = signerNodeConfig(
    { PINS_SALE_NODE_PORT: "28452", PINS_SALE_NODE_DATADIR: "/srv/sale-node" },
    "testnet4",
  );
  const good: NodeFacts = {
    chain: "testnet4",
    logpath: "/srv/sale-node/testnet4/debug.log",
    wallets: null,
    pruned: true,
    pruneTargetBytes: MIN_PRUNE_BYTES,
    cookie: { mode: 0o600, uid: 990, gid: 990 },
    uid: 990,
    groups: [990, 991],
  };
  assert.deepEqual(nodeIdentityProblems(node, good), []);
  assert.deepEqual(
    nodeIdentityProblems(node, { ...good, wallets: [] }),
    [],
    "a wallet-enabled node with nothing loaded passes",
  );
  const one = (facts: Partial<NodeFacts>, pattern: RegExp) => {
    const problems = nodeIdentityProblems(node, { ...good, ...facts });
    assert.ok(
      problems.some((p) => pattern.test(p)),
      `${pattern} in ${problems.join(" | ")}`,
    );
  };
  one({ logpath: "/var/lib/qbit/testnet4/debug.log" }, /not the signer's node/);
  one({ logpath: "/srv/sale-node-other/testnet4/debug.log" }, /not the signer's node/);
  one({ logpath: null }, /not the signer's node/);
  one({ wallets: ["funding"] }, /wallet loaded/);
  // the node as its own user (uid 980), the cookie readable through the shared group 991 (rpccookieperms=group).
  assert.deepEqual(nodeIdentityProblems(node, { ...good, cookie: { mode: 0o640, uid: 980, gid: 991 } }), []);
  assert.deepEqual(nodeIdentityProblems(node, { ...good, cookie: { mode: 0o640, uid: 990, gid: 991 } }), [], "signer-owned, group-readable");
  one({ cookie: { mode: 0o640, uid: 980, gid: 992 } }, /not owned by the signer's user and not readable/);
  one({ cookie: { mode: 0o600, uid: 980, gid: 991 } }, /not owned by the signer's user and not readable/);
  one({ cookie: { mode: 0o660, uid: 980, gid: 991 } }, /writable by its group/);
  one({ cookie: { mode: 0o644, uid: 990, gid: 990 } }, /readable by other users/);
  one({ cookie: { mode: 0o602, uid: 990, gid: 990 } }, /writable by its group or by everyone/);
  one({ cookie: null }, /no cookie/);
  one({ chain: "main" }, /chain main/);
  one({ pruned: false, pruneTargetBytes: null }, /prune=2000/);
  one({ pruneTargetBytes: 550 * 1024 * 1024 }, /prune=2000/);
});

test("items.json must match the order digest; unassigned items must be v_U bits at S_item", async () => {
  const dir = mkdtempSync(join(tmpdir(), "items-"));
  const list = [7, 3, 9].map((number, i) => ({
    number,
    outpoint: `${toHex(bytes(32, 0x40 + i))}:${i}`,
  }));
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items: list }));
  const digest = orderDigest(list, TAG);
  assert.equal(loadItems(dir, digest, false, TAG).length, 3);
  assert.throws(
    () => loadItems(dir, orderDigest([list[1], list[0], list[2]], TAG), false, TAG),
    /does not match PINS_SALE_ORDER_SHA256/,
  );
  assert.throws(() => loadItems(dir, digest, true, TAG), /no valid signature/);
  writeFileSync(
    join(dir, "items.json"),
    JSON.stringify({ items: [...list, { number: 7, outpoint: `${toHex(bytes(32, 0x50))}:0` }] }),
  );
  assert.throws(() => loadItems(dir, digest, false, TAG), /number 7 is listed twice/);
  const S_item = p2mr(bytes(32, 0x33));
  const utxos = new Map([
    [`${toHex(bytes(32, 0x40))}:0`, { value: 2_855n, script: toHex(S_item) }],
    [`${toHex(bytes(32, 0x41))}:1`, { value: 2_856n, script: toHex(S_item) }],
  ]);
  const problems = await itemProblems(
    list.map((e) => ({ txid: e.outpoint.slice(0, 64), vout: Number(e.outpoint.slice(65)) })),
    async (txid, vout) => utxos.get(`${txid}:${vout}`) ?? null,
    { v_U: 2_855n, S_item },
  );
  assert.equal(problems.length, 2);
  assert.match(problems[0], /not 2855 bits at S_item/);
  assert.match(problems[1], /not unspent/);
});

test("the order digest and the unsold address are required settings", () => {
  const base = {
    PINS_SALE_NETWORK: "regtest",
    PINS_SALE_STORE: "/s",
    PINS_SALE_SOCKET: "/s.sock",
    PINS_SALE_SCAN_FROM: "1",
    PINS_SALE_UNSOLD_ADDRESS: encodeP2mrAddress(bytes(32, 0x77), "regtest"),
  };
  assert.throws(() => signerConfig(base), /PINS_SALE_ORDER_SHA256 is required/);
  assert.throws(
    () => signerConfig({ ...base, PINS_SALE_ORDER_SHA256: "AB".repeat(32) }),
    /ORDER_SHA256/,
  );
  assert.equal(
    signerConfig({ ...base, PINS_SALE_ORDER_SHA256: "ab".repeat(32) }).orderSha256,
    "ab".repeat(32),
  );
  assert.throws(
    () =>
      signerConfig({
        ...base,
        PINS_SALE_ORDER_SHA256: "ab".repeat(32),
        PINS_SALE_UNSOLD_ADDRESS: "",
      }),
    /required and has no default/,
  );
});

function feedStore(): FeedStore {
  const dir = mkdtempSync(join(tmpdir(), "feed-"));
  const terms = {
    price_bits: 1n,
    v_U: 2_855n,
    R_v: p2mr(bytes(32, 1)),
    K_hot: bytes(32, 2),
    K_cold: bytes(32, 3),
    PAD: 3_000n,
    q_max: 21,
    cap: 21,
    d: 2,
    N: 144,
    M: 12,
    B: 3,
    E: 30,
  };
  return FeedStore.create(join(dir, "feed.json"), feedTermsOf(terms, "regtest", bytes(32, 4)));
}

const fakeEngine = { status: () => ({ halted: null }), operatorStatus: () => ({ tip: null }) } as unknown as Engine;

test("the feed is served by pages from an index, and status carries the unsold address", async () => {
  const feed = feedStore();
  const page = (await handle(
    fakeEngine,
    feed,
    { method: "feed", params: { from: 0 } },
    () => undefined,
  )) as { from: number; length: number; entries: unknown[]; head: string };
  assert.equal(page.length, 1);
  assert.equal(page.entries.length, 1);
  assert.equal(page.head, feed.state.head);
  const tail = (await handle(
    fakeEngine,
    feed,
    { method: "feed", params: { from: 1 } },
    () => undefined,
  )) as { entries: unknown[] };
  assert.equal(tail.entries.length, 0);
  await assert.rejects(
    handle(fakeEngine, feed, { method: "feed", params: { from: 2 } }, () => undefined),
    /entry index/,
  );
  assert.ok(MAX_FEED_ENTRIES >= 1_000);
  const status = (await handle(fakeEngine, feed, { method: "status" }, () => undefined, {
    unsoldAddress: "qbrt1x",
  })) as { unsoldAddress: string; operator: unknown };
  assert.equal(status.unsoldAddress, "qbrt1x");
  assert.deepEqual(status.operator, { tip: null }, "status carries the operator view (cli.ts status)");
});

test("the socket is created 0660 at most, caps connections, and a second signer sees the first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sock-"));
  const path = join(dir, "sale.sock");
  assert.equal(await socketAnswers(path), false);
  const server = serve(path, fakeEngine, feedStore(), () => undefined, { unsoldAddress: "qbrt1x" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  assert.equal(statSync(path).mode & 0o777, 0o660);
  assert.equal(server.maxConnections, 16, "at most 16 connections");
  assert.equal(await socketAnswers(path), true);
  const answer = await new Promise<string>((resolve) => {
    const socket = connect(path, () =>
      socket.write(`${JSON.stringify({ id: 1, method: "status" })}\n`),
    );
    socket.setEncoding("utf8");
    socket.once("data", (data: string) => {
      socket.destroy();
      resolve(data);
    });
  });
  assert.match(answer, /"ok":true/);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("takers racing for a stale lock: exactly one holds it; no lock file is ever half written", async () => {
  const { spawn } = await import("node:child_process");
  const store = join(import.meta.dirname, "store.ts");
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid as number;
  for (let round = 0; round < 5; round += 1) {
    const dir = mkdtempSync(join(tmpdir(), "lock-race-"));
    writeFileSync(join(dir, "store.lock"), `${dead}\n`);
    const child = `import { takeStoreLock } from ${JSON.stringify(store)};
      try { const release = takeStoreLock(${JSON.stringify(dir)}); process.stdout.write("held"); setTimeout(() => { release(); }, 1500); }
      catch (e) { process.stdout.write(/in use by process/.test(e.message) ? "locked" : "error " + e.message); }`;
    const answers = await Promise.all(
      Array.from({ length: 8 }, () => new Promise<string>((resolve) => {
        const p = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child], { stdio: ["ignore", "pipe", "pipe"] });
    p.stderr.on("data", (d) => (out += " ERR:" + d));
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.on("close", () => resolve(out));
      })),
    );
    assert.equal(answers.filter((a) => a === "held").length, 1, `round ${round}: ${answers.join(",")}`);
    assert.equal(answers.filter((a) => a === "locked").length, 7, `round ${round}: ${answers.join(",")}`);
    assert.deepEqual(readdirSync(dir), [], "no claim, temporary or lock file is left");
  }
});

/**
 * Child takers for the forced interleavings: each pauses at the named hook points until the test writes the matching
 * go file, then holds the lock (if it gets it) until `release-<role>` exists.
 */
function lockScenario(dir: string) {
  const store = join(import.meta.dirname, "store.ts");
  const child = (role: string, points: [string, string][]) => `import { existsSync, writeFileSync } from "node:fs";
    import { takeStoreLock, storeLockHooks } from ${JSON.stringify(store)};
    const dir = ${JSON.stringify(dir)};
    writeFileSync(dir + "/${role}.pid", String(process.pid));
    const waits = ${JSON.stringify(points)};
    const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const until = (file) => { const end = Date.now() + 30_000; while (!existsSync(dir + "/" + file) && Date.now() < end) sleep(5); };
    storeLockHooks.at = (at) => {
      writeFileSync(dir + "/${role}-at-" + at, "");
      for (const [point, file] of waits) if (at === point) until(file);
    };
    try {
      const release = takeStoreLock(dir);
      writeFileSync(dir + "/${role}-held", "");
      until("release-${role}");
      release.assertHeld();
      release();
      process.stdout.write("${role}:held");
    } catch (e) { process.stdout.write("${role}:" + (/in use by process/.test(e.message) ? "locked" : "error " + e.message)); }`;
  const start = (role: string, points: [string, string][] = []) => new Promise<string>((resolve) => {
    const p = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", child(role, points)], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => resolve(out));
  });
  const waitFor = async (name: string): Promise<void> => {
    for (let i = 0; i < 4000 && !existsSync(join(dir, name)); i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.ok(existsSync(join(dir, name)), `waiting for ${name}`);
  };
  const go = (name: string) => writeFileSync(join(dir, name), "");
  const lockPid = () => readFileSync(join(dir, "store.lock"), "utf8").trim().split(/\s+/)[0];
  const lockFiles = () => readdirSync(dir).filter((f) => f.startsWith("store.lock"));
  return { start, waitFor, go, lockPid, lockFiles };
}

const deadPid = (): number => spawnSync(process.execPath, ["-e", "0"]).pid as number;

test("A judged the lock stale and paused; B takes it over and returns as owner; A and C back off, B stays the only owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-ab-"));
  writeFileSync(join(dir, "store.lock"), `${deadPid()} stale-token\n`);
  const s = lockScenario(dir);
  const a = s.start("A", [["judged-stale", "go-A"]]);
  await s.waitFor("A-at-judged-stale");
  const b = s.start("B");
  await s.waitFor("B-held");
  // B has returned as owner. A resumes: under the takeover mutex it sees a lock that is not the one it judged.
  s.go("go-A");
  assert.equal(await a, "A:locked", "A must back off and never move B's live lock");
  assert.equal(await s.start("C"), "C:locked", "C must back off");
  assert.deepEqual(s.lockFiles(), ["store.lock"], "no mutex, claim or temporary file is left");
  assert.equal(s.lockPid(), readFileSync(join(dir, "B.pid"), "utf8"), "the lock in place is B's");
  s.go("release-B");
  assert.equal(await b, "B:held", "B still held the lock at its release (assertHeld passed)");
  assert.deepEqual(s.lockFiles(), []);
});

test("three takers; B holds the takeover mutex mid-takeover; A and C wait; exactly one of them ends up the owner, no live lock is moved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-abc-"));
  const stale = `${deadPid()} stale-token\n`;
  writeFileSync(join(dir, "store.lock"), stale);
  const s = lockScenario(dir);
  const a = s.start("A", [["judged-stale", "go-A"]]);
  await s.waitFor("A-at-judged-stale");
  // B judges the same lock stale, takes the mutex and pauses before removing it.
  const b = s.start("B", [["mutex-held", "go-B"]]);
  await s.waitFor("B-at-mutex-held");
  s.go("go-A");
  const c = s.start("C");
  await s.waitFor("C-at-judged-stale");
  // While B holds the mutex, A and C wait; nothing has been moved or removed, and no one holds the lock.
  assert.ok(existsSync(join(dir, "store.lock.takeover")));
  assert.equal(readFileSync(join(dir, "store.lock"), "utf8"), stale, "the stale lock is still in place");
  assert.ok(!existsSync(join(dir, "A-held")) && !existsSync(join(dir, "C-held")));
  s.go("go-B");
  // Which taker wins depends on scheduling: once B removed the stale lock, A or C may create the free lock before
  // B does, and B then backs off. Whoever wins, there is exactly one owner and every other taker backs off.
  const roles = ["A", "B", "C"] as const;
  const held = async (): Promise<string[]> => roles.filter((r) => existsSync(join(dir, `${r}-held`)));
  for (let i = 0; i < 4000 && (await held()).length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  const owners = await held();
  assert.equal(owners.length, 1, `exactly one owner: ${owners.join(", ")}`);
  const [winner] = owners;
  const results = new Map<string, Promise<string>>([["A", a], ["B", b], ["C", c]]);
  for (const r of roles.filter((x) => x !== winner)) assert.equal(await results.get(r), `${r}:locked`, `${r} must back off`);
  assert.deepEqual((await held()), [winner], "still exactly one owner after the others gave up");
  assert.deepEqual(s.lockFiles(), ["store.lock"], "no mutex, claim or temporary file is left");
  assert.equal(s.lockPid(), readFileSync(join(dir, `${winner}.pid`), "utf8"), "the lock in place is the winner's");
  s.go(`release-${winner}`);
  // The winner's lock was never moved or replaced: its assertHeld passes at release.
  assert.equal(await results.get(winner), `${winner}:held`);
  assert.deepEqual(s.lockFiles(), []);
});

test("a taker that crashed holding the takeover mutex: the mutex counts as stale only once its pid is dead", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-crash-"));
  writeFileSync(join(dir, "store.lock"), `${deadPid()} stale-token\n`);
  // A live holder of the mutex (this test process) is waited for, then the taker gives up without touching anything.
  writeFileSync(join(dir, "store.lock.takeover"), `${process.pid} live-token\n`);
  const s = lockScenario(dir);
  const t0 = Date.now();
  const first = await s.start("A");
  assert.match(first, /^A:error could not take the sale store lock/, first);
  assert.ok(Date.now() - t0 >= 4_000, "it waited for the live takeover");
  assert.equal(readFileSync(join(dir, "store.lock.takeover"), "utf8"), `${process.pid} live-token\n`, "a live mutex is never moved");
  // The same mutex left by a dead taker is stale: the next taker removes it and takes the lock.
  writeFileSync(join(dir, "store.lock.takeover"), `${deadPid()} crashed-token\n`);
  const b = s.start("B");
  await s.waitFor("B-held");
  assert.deepEqual(s.lockFiles(), ["store.lock"], "the dead mutex is gone, nothing stray is left");
  assert.equal(s.lockPid(), readFileSync(join(dir, "B.pid"), "utf8"));
  s.go("release-B");
  assert.equal(await b, "B:held");
  assert.deepEqual(s.lockFiles(), []);
});

test("a holder whose lock was replaced halts before any write: the feed and the journal are left as they were", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-guard-"));
  const release = takeStoreLock(dir);
  const feedPath = join(dir, "feed.json");
  const terms = feedTermsOf({ price_bits: 500_000_000n, v_U: 2_855n, R_v: p2mr(bytes(32, 0xa1)), K_hot: bytes(32, 0x11), K_cold: bytes(32, 0x22), PAD: 3_000n, q_max: 21, cap: 21, d: 2, N: 144, M: 12, B: 3, E: 30 }, "regtest", bytes(32, 0xcc));
  FeedStore.create(feedPath, terms);
  const feed = FeedStore.open(feedPath, { guard: release.assertHeld });
  const { journal } = Journal.open(join(dir, "journal.jsonl"), { guard: release.assertHeld });
  journal.append({ kind: "block", height: 1, hash: "00" });
  release.assertHeld();
  // Another process's lock now sits at the path (the race this guards against).
  rmSync(join(dir, "store.lock"));
  writeFileSync(join(dir, "store.lock"), `${deadPid()} other-token\n`);
  const feedBefore = readFileSync(feedPath, "utf8");
  const journalBefore = readFileSync(join(dir, "journal.jsonl"), "utf8");
  assert.throws(() => release.assertHeld(), StoreLockLost);
  assert.throws(() => feed.append({ kind: "sale stopped", height: 5 }), StoreLockLost);
  assert.throws(() => journal.append({ kind: "block", height: 2, hash: "01" }), StoreLockLost);
  assert.equal(readFileSync(feedPath, "utf8"), feedBefore, "nothing written to the feed");
  assert.equal(readFileSync(join(dir, "journal.jsonl"), "utf8"), journalBefore, "nothing written to the journal");
  journal.close();
  release();
  assert.ok(existsSync(join(dir, "store.lock")), "the release never removes another process's lock");
});

test("forced stale mutex: a takeover mutex and a lock both left by dead processes are cleared in one take, and a live lock is never touched", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-forced-"));
  const files = () => readdirSync(dir).filter((name) => name.startsWith("store.lock")).sort();
  // A taker crashed while holding the mutex, after judging a lock whose holder also died.
  writeFileSync(join(dir, "store.lock"), `${deadPid()} dead-holder\n`);
  writeFileSync(join(dir, "store.lock.takeover"), `${deadPid()} dead-taker\n`);
  const release = takeStoreLock(dir);
  assert.deepEqual(files(), ["store.lock"], "the dead mutex and the stale lock are gone; no claim or temporary file is left");
  assert.equal(readFileSync(join(dir, "store.lock"), "utf8").split(/\s+/)[0], String(process.pid));
  release.assertHeld();
  release();
  assert.deepEqual(files(), []);
  // A dead mutex next to a LIVE lock: the lock is not stale, so the taker is refused and moves nothing.
  writeFileSync(join(dir, "store.lock"), `${process.pid} live-holder\n`);
  writeFileSync(join(dir, "store.lock.takeover"), `${deadPid()} dead-taker\n`);
  assert.throws(() => takeStoreLock(dir), StoreLocked);
  assert.equal(readFileSync(join(dir, "store.lock"), "utf8"), `${process.pid} live-holder\n`, "a live lock is never moved");
  rmSync(dir, { recursive: true, force: true });
});

test("the store lock is exclusive, a stale one is taken over, and a feed changed under the store is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  const release = takeStoreLock(dir);
  // A second taker in this process is refused (the pid in the lock is alive).
  assert.throws(() => takeStoreLock(dir), StoreLocked);
  release();
  // A lock left by a process that no longer exists is stale.
  writeFileSync(join(dir, "store.lock"), "2147483646\n");
  const again = takeStoreLock(dir);
  again();
  // The CLI's stop writes the feed while a stale store is still open: its next append is refused.
  const feedPath = join(dir, "feed.json");
  const terms = feedTermsOf({ price_bits: 500_000_000n, v_U: 2_855n, R_v: p2mr(bytes(32, 0xa1)), K_hot: bytes(32, 0x11), K_cold: bytes(32, 0x22), PAD: 3_000n, q_max: 21, cap: 21, d: 2, N: 144, M: 12, B: 3, E: 30 }, "regtest", bytes(32, 0xcc));
  const signerView = FeedStore.create(feedPath, terms);
  FeedStore.open(feedPath).append({ kind: "sale stopped", height: 120 });
  assert.throws(() => signerView.append({ kind: "sale stopped", height: 121 }), FeedChanged);
  assert.equal(FeedStore.open(feedPath).state.stopped?.height, 120, "the stop entry is kept");
});

test("a client that floods requests and never reads is paused, and cut off past the hard limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sock-"));
  const flood = `${JSON.stringify({ id: 1, method: "feed" })}\n`.repeat(20_000);
  const run = async (limits: { pauseBytes: number; hardBytes: number }) => {
    const path = join(dir, `p${limits.hardBytes}.sock`);
    let answered = 0;
    const real = feedStore();
    const counting = { get document() { answered += 1; return real.document; }, get state() { return real.state; } } as unknown as FeedStore;
    const server = serve(path, fakeEngine, counting, () => undefined, { unsoldAddress: "" }, limits);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const closed = await new Promise<boolean>((resolve) => {
      const socket = connect(path, () => {
        socket.pause(); // never read
        socket.write(flood);
      });
      socket.on("error", () => undefined);
      socket.once("close", () => resolve(true));
      setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 1_500);
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return { answered, closed };
  };
  const paused = await run({ pauseBytes: 64 * 1024, hardBytes: 1024 * 1024 * 1024 });
  assert.ok(paused.answered > 0, "the first answers were sent");
  assert.ok(paused.answered < 2_000, `paused: ${paused.answered} of 20,000 requests answered`);
  assert.equal(paused.closed, false, "a paused client is not cut off below the hard limit");
  const cut = await run({ pauseBytes: 1024 * 1024 * 1024, hardBytes: 64 * 1024 });
  assert.equal(cut.closed, true, "the connection was closed past the hard limit");
});

test("a node in initial download, behind on headers, without peers or with a stale tip is not fresh", () => {
  const now = 1_800_000_000;
  const fresh: NodeHealth = { initialBlockDownload: false, blocks: 100, headers: 100, peers: 8, tipTime: now - 120 };
  assert.deepEqual(nodeHealthProblems(fresh, now, "testnet4"), []);
  assert.match(nodeHealthProblems({ ...fresh, initialBlockDownload: true }, now, "testnet4").join(), /initial block download/);
  assert.match(nodeHealthProblems({ ...fresh, headers: 150 }, now, "testnet4").join(), /headers/);
  assert.match(nodeHealthProblems({ ...fresh, peers: 0 }, now, "mainnet").join(), /no peers/);
  assert.match(nodeHealthProblems({ ...fresh, tipTime: now - MAX_TIP_AGE_S - 60 }, now, "mainnet").join(), /minutes old/);
  assert.deepEqual(nodeHealthProblems({ ...fresh, peers: 0, tipTime: 0 }, now, "regtest"), [], "regtest has no peers by design");
});

test("a credential is decoded from bytes, with or without a final newline, and a bad one is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "cred-"));
  writeFileSync(join(dir, "sale-server-secret"), `${"ab".repeat(32)}\n`);
  assert.deepEqual([...credential({ CREDENTIALS_DIRECTORY: dir }, "sale-server-secret", 32)], new Array(32).fill(0xab));
  writeFileSync(join(dir, "sale-server-secret"), "AB".repeat(32));
  assert.throws(() => credential({ CREDENTIALS_DIRECTORY: dir }, "sale-server-secret", 32), /lowercase hex/);
  writeFileSync(join(dir, "sale-server-secret"), "ab".repeat(31));
  assert.throws(() => credential({ CREDENTIALS_DIRECTORY: dir }, "sale-server-secret", 32), /lowercase hex/);
});

test(`the cookie of a node running as its own user can be named with PINS_SALE_NODE_COOKIE (absolute only)`, () => {
  const base = { PINS_SALE_NODE_PORT: "28452", PINS_SALE_NODE_DATADIR: "/srv/sale-node" };
  assert.equal(signerNodeConfig(base, "testnet4").cookieFile, "/srv/sale-node/testnet4/.cookie");
  assert.equal(signerNodeConfig({ ...base, PINS_SALE_NODE_COOKIE: "/run/qbit-sale-node/cookie" }, "testnet4").cookieFile, "/run/qbit-sale-node/cookie");
  assert.throws(() => signerNodeConfig({ ...base, PINS_SALE_NODE_COOKIE: "cookie" }, "testnet4"), /absolute/);
});

test("the signer unit keeps its hardening, and the node config is pruned, walletless, loopback and group cookie", () => {
  const unit = readFileSync(join(import.meta.dirname, "../deploy/systemd/pins-sale-signer.service"), "utf8");
  for (const line of [
    "LoadCredential=sale-hot-key:", "LoadCredential=sale-server-secret:", "UMask=0117", "RuntimeDirectoryMode=2750",
    "LimitCORE=0", "MemorySwapMax=0", "MemoryMax=", "NoNewPrivileges=yes", "CapabilityBoundingSet=\n",
    "ProtectSystem=strict", "IPAddressDeny=any", "IPAddressAllow=localhost", "SystemCallFilter=~@privileged @resources",
    `PINS_SALE_NODE_COOKIE=/run/qbit-sale-node/cookie`, "SupplementaryGroups=qbit-sale-cookie",
  ]) assert.ok(unit.includes(line), `signer unit: ${line.trim()}`);
  assert.doesNotMatch(unit, /^Environment=.*(KEY|SECRET)/m, "no key in the environment");
  const conf = readFileSync(join(import.meta.dirname, "../deploy/qbit/sale-node.conf"), "utf8");
  for (const line of ["disablewallet=1", "prune=2000", "rpccookieperms=group", "rpcbind=127.0.0.1", "rpcallowip=127.0.0.1", "rpccookiefile=/run/qbit-sale-node/cookie"])
    assert.ok(conf.includes(line), `node conf: ${line}`);
  assert.doesNotMatch(conf, /rpcpassword|rpcuser|rpcauth/);
});

test("restarts: both units restart on failure and stop after 5 restarts; the status unit and CLI wrapper use the signer's settings", () => {
  const read = (path: string): string => readFileSync(join(import.meta.dirname, "..", path), "utf8");
  const signer = read("deploy/systemd/pins-sale-signer.service");
  const node = read("deploy/systemd/pins-sale-node.service");
  for (const [name, unit, interval] of [["signer", signer, "600"], ["node", node, "900"]] as const) {
    assert.match(unit, /^Restart=on-failure$/m, `${name}: Restart=on-failure`);
    assert.match(unit, /^RestartSec=\d+$/m, `${name}: RestartSec`);
    // Start limits belong in [Unit]; in [Service] systemd ignores them.
    const unitSection = unit.slice(unit.indexOf("[Unit]"), unit.indexOf("[Service]"));
    assert.ok(unitSection.includes(`StartLimitIntervalSec=${interval}`) && unitSection.includes("StartLimitBurst=5"), `${name}: start limits in [Unit]`);
  }
  const status = read("deploy/systemd/pins-sale-status.service");
  const wrapper = read("deploy/bin/pins-sale");
  const settings = [...signer.matchAll(/^Environment=(.+)$/gm)].map((m) => m[1]);
  assert.ok(settings.length >= 4);
  for (const setting of settings) {
    assert.ok(status.includes(`Environment=${setting}`), `status unit: ${setting}`);
    assert.ok(wrapper.includes(`-p Environment=${setting}`), `wrapper: ${setting}`);
  }
  for (const text of [status, wrapper]) {
    assert.ok(text.includes("EnvironmentFile=/etc/pins-sale/sale-signer.env"));
    assert.ok(text.includes("User=pins-sale") && text.includes("SupplementaryGroups=qbit-sale-cookie"));
    assert.doesNotMatch(text, /LoadCredential/, "the status check reads no key");
  }
  assert.match(status, /cli\.ts status$/m);
  // every hardening line of the signer unit is in the status unit too (and the status unit stays read-only).
  const hardening = /^(NoNewPrivileges|CapabilityBoundingSet|PrivateTmp|PrivateDevices|Protect\w+|ProcSubset|Restrict\w+|LockPersonality|RemoveIPC|IPAddress\w+|SystemCall\w+|LimitCORE)=.*$/gm;
  for (const [line] of signer.matchAll(hardening)) assert.ok(status.split("\n").includes(line), `status unit: ${line}`);
  assert.match(status, /^ReadOnlyPaths=\/$/m);
  assert.match(read("deploy/systemd/pins-sale-status.timer"), /^OnUnitActiveSec=5min$/m);
});

test("3 workers by default, parallel commitments follow the workers, and the margin can only be 1 or more", () => {
  const base = {
    PINS_SALE_NETWORK: "regtest",
    PINS_SALE_STORE: "/s",
    PINS_SALE_SOCKET: "/s.sock",
    PINS_SALE_SCAN_FROM: "1",
    PINS_SALE_UNSOLD_ADDRESS: encodeP2mrAddress(bytes(32, 0x77), "regtest"),
    PINS_SALE_ORDER_SHA256: "ab".repeat(32),
  };
  const plain = signerConfig(base);
  assert.equal(plain.workers, DEFAULT_WORKERS);
  assert.equal(DEFAULT_WORKERS, 3);
  assert.equal(plain.parallel, 3);
  assert.equal(plain.admissionMargin, 2);
  const tuned = signerConfig({ ...base, PINS_SALE_WORKERS: "8", PINS_SALE_PARALLEL: "6", PINS_SALE_ADMISSION_MARGIN: "1.5" });
  assert.deepEqual([tuned.workers, tuned.parallel, tuned.admissionMargin], [8, 6, 1.5]);
  assert.equal(signerConfig({ ...base, PINS_SALE_WORKERS: "2" }).parallel, 2);
  assert.throws(() => signerConfig({ ...base, PINS_SALE_PARALLEL: "0" }), /PARALLEL/);
  assert.throws(() => signerConfig({ ...base, PINS_SALE_ADMISSION_MARGIN: "0.5" }), /MARGIN/);
});

test("collection-agnostic: the signer's logic names no collection; the digest tag and item name come from the collection's config", () => {
  const files = ["engine.ts", "journal.ts", "pool.ts", "socket.ts", "node.ts", "chain.ts", "store.ts", "feed-store.ts", "operator.ts"];
  for (const file of files) {
    const text = readFileSync(join(import.meta.dirname, file), "utf8");
    // No digest tag, setting name or unit name is written into the logic: they come from collection.ts and env.ts.
    assert.doesNotMatch(text, /sale-order\/\d|"[A-Z]+_SALE_[A-Z_]+"|[a-z]+-sale-signer/, `${file} names a collection or a deployment`);
    assert.doesNotMatch(text, /from "\.\.\/\.\.\/\.\.\//, `${file} imports from outside the repository`);
  }
  assert.notEqual(orderDigest([{ number: 1, outpoint: `${"aa".repeat(32)}:0` }], "other/sale-order/1"), orderDigest([{ number: 1, outpoint: `${"aa".repeat(32)}:0` }], TAG));
  assert.throws(() => orderDigest([], ""), /tag/);
});
