// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { broadcastPlan, confirmTimeoutMs, GENESIS_DEPTH, PUBLIC_CONFIRM_TIMEOUT_MS, REGTEST_CONFIRM_TIMEOUT_MS } from "./broadcast.ts";
import type { MintPlan } from "./plan.ts";
import type { Rpc } from "../indexer/follow.ts";

function plan(network: MintPlan["network"], marker = "70696e73"): MintPlan {
  const reveal = (name: string, txid: string) => ({
    name,
    txid,
    weight: 1,
    fee: "1",
    commitValue: "1",
    commitAddress: "x",
    leaf: "00",
    control: "00",
    spentScript: "00",
    raw: txid,
    outputs: [],
  });
  return {
    version: 1,
    network,
    feeRate: 1,
    issuerPublic: "11".repeat(32),
    recoveryPublic: "22".repeat(32),
    creator: "c",
    sale: "s",
    change: "change",
    marker,
    root: "00".repeat(32),
    fanout: { raw: "fan", txid: "fan", fee: "1", spentValue: "1", spentScript: "00", leaf: "00", control: "00" },
    reveals: [reveal("genesis", "genesis"), reveal("batch-0", "batch")],
    signed: true,
  };
}

function node(chain: string, mode: "confirm-on-send" | "mine", grow = false): { rpc: Rpc; events: string[] } {
  const mempool = new Set<string>();
  const confirmed = new Set<string>();
  const events: string[] = [];
  const reads = new Map<string, number>();
  const rpc: Rpc = {
    call: async <T>(method: string, params?: unknown[]): Promise<T> => {
      const first = String(params?.[0] ?? "");
      events.push(`${method}:${first}`);
      if (method === "getblockchaininfo") return { chain } as T;
      if (method === "getrawtransaction") {
        // With `grow`, each read of a confirmed transaction sees one more block on top of it.
        if (confirmed.has(first)) {
          const seen = grow ? (reads.get(first) ?? 0) + 1 : 6;
          reads.set(first, seen);
          return { blockhash: "bb", confirmations: seen } as T;
        }
        if (mempool.has(first)) return {} as T;
        throw new Error("No such mempool transaction");
      }
      if (method === "testmempoolaccept") return [{ allowed: true }] as T;
      if (method === "sendrawtransaction") {
        if (mode === "confirm-on-send") confirmed.add(first);
        else mempool.add(first);
        return first as T;
      }
      if (method === "getmempoolinfo") return { size: mode === "confirm-on-send" ? confirmed.size : mempool.size } as T;
      if (method === "prioritisetransaction") return true as T;
      if (method === "getnewaddress") return "qbrt1qmint" as T;
      if (method === "generatetoaddress") {
        for (const txid of mempool) confirmed.add(txid);
        mempool.clear();
        return ["cc"] as T;
      }
      throw new Error(method);
    },
  };
  return { rpc, events };
}

test("a public broadcast confirms genesis before it sends the next reveal", async () => {
  const { rpc, events } = node("testnet4", "confirm-on-send");
  await broadcastPlan(plan("testnet4", "aabbccdd"), rpc, { network: "testnet4", typed: "testnet4", log: () => undefined });
  const genesisSent = events.indexOf("sendrawtransaction:genesis");
  const batchSent = events.indexOf("sendrawtransaction:batch");
  const genesisConfirmed = events.findIndex((event, index) => index > genesisSent && event === "getrawtransaction:genesis");
  assert.ok(genesisSent > events.indexOf("sendrawtransaction:fan"));
  assert.ok(genesisConfirmed > genesisSent);
  assert.ok(batchSent > genesisConfirmed);
});

test("regtest mining submits every reveal before it prioritises one", async () => {
  const { rpc, events } = node("regtest", "mine");
  const result = await broadcastPlan(plan("regtest"), rpc, { network: "regtest", mine: true, log: () => undefined });
  const priority = events.indexOf("prioritisetransaction:genesis");
  assert.ok(events.indexOf("sendrawtransaction:batch") < priority);
  assert.equal(result.mempool, 2);
});

test("mainnet broadcast requires the node to report chain main", async () => {
  const wrong = node("mainnet", "confirm-on-send");
  await assert.rejects(
    () => broadcastPlan(plan("mainnet"), wrong.rpc, { network: "mainnet", typed: "mainnet" }),
    /node chain is mainnet, not main/,
  );
  const right = node("main", "confirm-on-send");
  const result = await broadcastPlan(plan("mainnet"), right.rpc, { network: "mainnet", typed: "mainnet", log: () => undefined });
  assert.equal(result.reveals.length, 2);
});

test("public networks wait up to an hour and regtest keeps the short bound", () => {
  assert.equal(confirmTimeoutMs("regtest", false), REGTEST_CONFIRM_TIMEOUT_MS);
  assert.equal(confirmTimeoutMs("regtest", true), REGTEST_CONFIRM_TIMEOUT_MS);
  assert.equal(confirmTimeoutMs("testnet4", false), PUBLIC_CONFIRM_TIMEOUT_MS);
  assert.equal(confirmTimeoutMs("mainnet", false), PUBLIC_CONFIRM_TIMEOUT_MS);
  assert.equal(PUBLIC_CONFIRM_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(confirmTimeoutMs("testnet4", false, 120), 120_000);
  assert.throws(() => confirmTimeoutMs("testnet4", false, 0), /confirm-timeout/);
});

test("a public wait polls, prints progress, and stops at the timeout", async () => {
  const { rpc, events } = node("testnet4", "mine");
  const lines: string[] = [];
  const slept: number[] = [];
  await assert.rejects(
    () => broadcastPlan(plan("testnet4", "aabbccdd"), rpc, {
      network: "testnet4",
      typed: "testnet4",
      confirmTimeoutSeconds: 2,
      confirmPollMs: 1_000,
      sleep: async (ms) => { slept.push(ms); },
      log: (line) => lines.push(line),
    }),
    /fan was not confirmed within 2s/,
  );
  assert.deepEqual(slept, [1_000, 1_000]);
  assert.ok(lines.some((line) => line.includes("waiting fan") && line.includes("mempool")));
  assert.equal(events.some((event) => event.startsWith("sendrawtransaction:genesis")), false);
});

test("broadcast skips a transaction that is already in a block", async () => {
  const { rpc, events } = node("regtest", "confirm-on-send");
  await rpc.call("sendrawtransaction", ["fan"]);
  await rpc.call("sendrawtransaction", ["genesis"]);
  await rpc.call("sendrawtransaction", ["batch"]);
  events.length = 0;
  await broadcastPlan(plan("regtest"), rpc, { network: "regtest", log: () => undefined });
  assert.equal(events.some((event) => event.startsWith("sendrawtransaction:")), false);
  assert.equal(events.some((event) => event.startsWith("testmempoolaccept:")), false);
});

test("testnet4 takes the launch marker pins, as the indexer and PINS-2 (activation at height 0) do, once the name is typed", async () => {
  const { rpc, events } = node("testnet4", "confirm-on-send");
  await assert.rejects(broadcastPlan(plan("testnet4", "70696e73"), rpc, { network: "testnet4", log: () => undefined }), /until that name is typed/);
  assert.equal(events.filter((event) => event.startsWith("sendrawtransaction")).length, 0);
  await broadcastPlan(plan("testnet4", "70696e73"), rpc, { network: "testnet4", typed: "testnet4", log: () => undefined });
  assert.ok(events.includes("sendrawtransaction:genesis"));
});

test("a public broadcast sends no item before the genesis has GENESIS_DEPTH confirmations", async () => {
  const { rpc, events } = node("testnet4", "confirm-on-send", true);
  const slept: number[] = [];
  await broadcastPlan(plan("testnet4", "70696e73"), rpc, { network: "testnet4", typed: "testnet4", confirmPollMs: 1, sleep: async (ms) => { slept.push(ms); }, log: () => undefined });
  const genesisReads = events.filter((event) => event === "getrawtransaction:genesis").length;
  const batchSent = events.indexOf("sendrawtransaction:batch");
  const sixth = events.reduce((at, event, index) => (event === "getrawtransaction:genesis" ? [...at, index] : at), [] as number[])[GENESIS_DEPTH.testnet4 - 1];
  assert.ok(genesisReads >= GENESIS_DEPTH.testnet4);
  assert.ok(batchSent > sixth, "the batch was sent before the genesis had its confirmations");
  assert.ok(slept.length >= GENESIS_DEPTH.testnet4 - 2);
});

test("a public broadcast returns only once the last item has GENESIS_DEPTH confirmations, so a closing can follow", async () => {
  const { rpc, events } = node("testnet4", "confirm-on-send", true);
  const lines: string[] = [];
  await broadcastPlan(plan("testnet4", "70696e73"), rpc, { network: "testnet4", typed: "testnet4", confirmPollMs: 1, sleep: async () => undefined, log: (line) => { lines.push(line); } });
  // PINS-5 §7: anything after the closing in chain order is not an item, so the last item must be deep first.
  assert.ok(events.filter((event) => event === "getrawtransaction:batch").length >= GENESIS_DEPTH.testnet4);
  assert.ok(lines.some((line) => line.includes("confirmations of the last item before the closing can be sent")));
});

test("a public broadcast of a plan of one reveal does not wait for GENESIS_DEPTH", async () => {
  const { rpc, events } = node("testnet4", "confirm-on-send", true);
  const one = plan("testnet4", "70696e73");
  one.reveals = one.reveals.slice(0, 1);
  const slept: number[] = [];
  await broadcastPlan(one, rpc, { network: "testnet4", typed: "testnet4", confirmPollMs: 1, sleep: async (ms) => { slept.push(ms); }, log: () => undefined });
  assert.deepEqual(slept, []);
  assert.equal(events.filter((event) => event === "getrawtransaction:genesis").length < GENESIS_DEPTH.testnet4, true);
});
